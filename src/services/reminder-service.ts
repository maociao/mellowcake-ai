import { and, desc, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters, chatSessions, reminderRuns, reminders } from '@/lib/db/schema';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { getSetting, setSetting } from '@/lib/app-settings';
import { DEFAULT_QUIET_HOURS, describeSchedule, inQuietHours, nextDue, validTime, type QuietHours, type Schedule } from '@/lib/reminder-schedule';
import { characterService } from './character-service';
import { personaService } from './persona-service';
import { chatService } from './chat-service';
import { llmService } from './llm-service';
import { pushService } from './push-service';
import { chatBusy, finalizeResponse, noteChatActivity, prepareContext, resolveLorebookNames } from './chat-pipeline';

type ReminderRow = typeof reminders.$inferSelect;

/** Nothing is sent while a chat request arrived within this time: the user is in a conversation. */
const CHAT_QUIET_MS = 90_000;
/** A reminder this late has lost its point; it is skipped and waits for its next turn. */
const TOO_LATE_MS = 24 * 60 * 60 * 1000;
/** Later than this and the character is told, so the message fits the actual time. */
const LATE_MS = 20 * 60 * 1000;
const TICK_MS = 60_000;

// One scheduler per process, also across hot reloads and route bundles.
const state: { running: boolean; timer: ReturnType<typeof setInterval> | null } =
    ((globalThis as Record<string, unknown>).__mellowcakeReminders ??= { running: false, timer: null }) as never;

export function scheduleOf(row: Pick<ReminderRow, 'kind' | 'days' | 'time' | 'at'>): Schedule | null {
    if (row.kind === 'once') return row.at ? { kind: 'once', at: row.at } : null;
    let days: number[] = [];
    try { days = JSON.parse(row.days || '[]'); } catch { /* treated as no days */ }
    if (!validTime(row.time) || !Array.isArray(days) || days.length === 0) return null;
    return { kind: 'fixed', days, time: row.time };
}

const clock = (date: Date) => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** What the character is told when it writes because of a reminder. Prompt only, never saved. */
export function reachOutNote(args: {
    charName: string; userName: string; text: string; schedule: Schedule; due: Date; now: Date; missed: number;
    recent: { doneAt: string | null }[];
}): string {
    const { charName, userName, text, schedule, due, now, missed, recent } = args;
    const lines = [
        `${userName} has not written just now. ${charName} is sending ${userName} a message on their own, which arrives on ${userName}'s phone.`,
        `It is ${now.toLocaleDateString('en-US', { weekday: 'long' })}, ${clock(now)}.`,
        `Reason: ${charName} keeps a reminder for ${userName}: "${text}" (${describeSchedule(schedule)}).`,
    ];
    if (now.getTime() - due.getTime() > LATE_MS) {
        const when = sameDay(due, now) ? clock(due) : `${due.toLocaleDateString('en-US', { weekday: 'long' })} at ${clock(due)}`;
        lines.push(`It was due ${when} and could not be sent until now, so word it for the present moment.${missed > 1 ? ` (${missed} turns of this reminder went by unsent; this one message covers them.)` : ''}`);
    }
    if (recent.length > 0) {
        const done = recent.filter(run => run.doneAt).length;
        lines.push(`Of the last ${recent.length} time${recent.length === 1 ? '' : 's'} ${charName} sent this reminder, ${userName} marked ${done} as done; the most recent one was ${recent[0].doneAt ? 'done' : 'not marked done'}.`);
    }
    lines.push(`Write the message ${charName} sends now: one to three sentences in ${charName}'s own voice that get to the reminder naturally. It is a text message, so no narration or actions between asterisks, and do not speak for ${userName}.`);
    return lines.join('\n');
}

function preview(content: string): string {
    const text = content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
    return text.length > 180 ? `${text.slice(0, 177).trimEnd()}...` : text;
}

export const reminderService = {
    async quietHours(): Promise<QuietHours> {
        const saved = await getSetting<Partial<QuietHours>>('quiet_hours', {});
        return {
            enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_QUIET_HOURS.enabled,
            start: validTime(saved.start) ? saved.start : DEFAULT_QUIET_HOURS.start,
            end: validTime(saved.end) ? saved.end : DEFAULT_QUIET_HOURS.end,
        };
    },

    async setQuietHours(quiet: QuietHours) {
        await setSetting('quiet_hours', quiet);
    },

    /** The ledger of one character, each entry with its latest runs. */
    async list(characterId: number) {
        const rows = await db.select().from(reminders).where(eq(reminders.characterId, characterId)).orderBy(reminders.id);
        const runs = rows.length === 0 ? [] : await db.select().from(reminderRuns)
            .where(inArray(reminderRuns.reminderId, rows.map(row => row.id))).orderBy(desc(reminderRuns.id));
        return rows.map(row => {
            const schedule = scheduleOf(row);
            return {
                id: row.id,
                characterId: row.characterId,
                personaId: row.personaId,
                kind: row.kind,
                text: row.text,
                days: schedule?.kind === 'fixed' ? schedule.days : [],
                time: row.time,
                at: row.at,
                enabled: !!row.enabled,
                createdBy: row.createdBy,
                nextDueAt: row.enabled ? row.nextDueAt : null,
                when: schedule ? describeSchedule(schedule) : '',
                recent: runs.filter(run => run.reminderId === row.id).slice(0, 7).map(run => ({ id: run.id, sentAt: run.sentAt, doneAt: run.doneAt })),
            };
        });
    },

    async get(id: number) {
        return (await db.select().from(reminders).where(eq(reminders.id, id)))[0] || null;
    },

    async create(data: { characterId: number; personaId: number; text: string; schedule: Schedule; createdBy?: 'user' | 'character' }, now = new Date()) {
        const { schedule } = data;
        const [row] = await db.insert(reminders).values({
            characterId: data.characterId,
            personaId: data.personaId || 0,
            kind: schedule.kind,
            text: data.text,
            days: schedule.kind === 'fixed' ? JSON.stringify(schedule.days) : null,
            time: schedule.kind === 'fixed' ? schedule.time : null,
            at: schedule.kind === 'once' ? schedule.at : null,
            createdBy: data.createdBy || 'user',
            nextDueAt: nextDue(schedule, now)?.toISOString() ?? null,
        }).returning();
        return row;
    },

    /** Any change starts the schedule afresh from now, so nothing from before the change is sent late. */
    async update(id: number, data: { personaId?: number; text?: string; schedule?: Schedule; enabled?: boolean }, now = new Date()) {
        const row = await this.get(id);
        if (!row) return null;
        const schedule = data.schedule || scheduleOf(row);
        const enabled = data.enabled ?? !!row.enabled;
        const [updated] = await db.update(reminders).set({
            personaId: data.personaId ?? row.personaId,
            text: data.text ?? row.text,
            kind: schedule?.kind ?? row.kind,
            days: schedule?.kind === 'fixed' ? JSON.stringify(schedule.days) : null,
            time: schedule?.kind === 'fixed' ? schedule.time : null,
            at: schedule?.kind === 'once' ? schedule.at : null,
            enabled,
            nextDueAt: schedule && enabled ? nextDue(schedule, now)?.toISOString() ?? null : null,
        }).where(eq(reminders.id, id)).returning();
        return updated;
    },

    async remove(id: number) {
        await db.delete(reminderRuns).where(eq(reminderRuns.reminderId, id));
        await db.delete(reminders).where(eq(reminders.id, id));
    },

    /** Switches a character's permission to write unprompted. Switching it on starts every schedule afresh. */
    async setReachOut(characterId: number, on: boolean, now = new Date()) {
        await db.update(characters).set({ canReachOut: on }).where(eq(characters.id, characterId));
        if (!on) return;
        for (const row of await db.select().from(reminders).where(eq(reminders.characterId, characterId))) {
            const schedule = scheduleOf(row);
            await db.update(reminders).set({ nextDueAt: schedule && row.enabled ? nextDue(schedule, now)?.toISOString() ?? null : null }).where(eq(reminders.id, row.id));
        }
    },

    async markDone(runId: number, done: boolean) {
        const [run] = await db.update(reminderRuns).set({ doneAt: done ? new Date().toISOString() : null }).where(eq(reminderRuns.id, runId)).returning();
        return run || null;
    },

    /** The reminder messages in a chat, so the page can show what each was for and a Done button. */
    async runsForSession(sessionId: number) {
        return await db.select({ runId: reminderRuns.id, messageId: reminderRuns.messageId, doneAt: reminderRuns.doneAt, text: reminders.text })
            .from(reminderRuns).innerJoin(reminders, eq(reminders.id, reminderRuns.reminderId))
            .where(and(eq(reminderRuns.sessionId, sessionId), isNotNull(reminderRuns.messageId)));
    },

    /**
     * Sends at most one due reminder. Returns what happened, for the log and the tests:
     * 'none' nothing is due, 'quiet' inside quiet hours, 'busy' a chat or another send is going on,
     * 'skipped' the reminder was too late to be worth sending, 'sent' a message went out.
     */
    async tick(now = new Date()): Promise<'off' | 'none' | 'quiet' | 'busy' | 'skipped' | 'sent'> {
        if (!CONFIG.REMINDERS) return 'off';
        if (state.running) return 'busy';
        const [due] = await db.select({ reminder: reminders }).from(reminders)
            .innerJoin(characters, eq(characters.id, reminders.characterId))
            .where(and(eq(reminders.enabled, true), eq(characters.canReachOut, true), isNotNull(reminders.nextDueAt), lte(reminders.nextDueAt, now.toISOString())))
            .orderBy(reminders.nextDueAt).limit(1);
        if (!due) return 'none';
        if (inQuietHours(now, await this.quietHours())) return 'quiet';
        if (chatBusy(CHAT_QUIET_MS)) return 'busy';

        state.running = true;
        try {
            return await this.deliver(due.reminder, now);
        } finally {
            state.running = false;
        }
    },

    async deliver(row: ReminderRow, now: Date): Promise<'skipped' | 'sent'> {
        const schedule = scheduleOf(row);
        const due = new Date(row.nextDueAt || now.toISOString());
        const next = schedule ? nextDue(schedule, now)?.toISOString() ?? null : null;
        const character = await characterService.getById(row.characterId);
        if (!schedule || !character || now.getTime() - due.getTime() > TOO_LATE_MS) {
            await db.update(reminders).set({ nextDueAt: next }).where(eq(reminders.id, row.id));
            Logger.info(`[Reminders] Skipped reminder ${row.id}: ${!schedule || !character ? 'it is incomplete' : 'more than a day late'}`);
            return 'skipped';
        }
        // Turns that went by unsent (the computer was off, or quiet hours) are covered by this one message.
        let missed = 1;
        for (let at = nextDue(schedule, due); at && at.getTime() <= now.getTime() && missed < 30; at = nextDue(schedule, at)) missed++;

        const persona = row.personaId ? await personaService.getById(row.personaId) : null;
        const userName = persona?.name || 'User';

        // The most recent chat between this character and this persona; a new one if there is none.
        const sessions = (await db.select().from(chatSessions).where(eq(chatSessions.characterId, row.characterId)).orderBy(desc(chatSessions.updatedAt)))
            .filter(session => (session.personaId || 0) === (row.personaId || 0));
        const session = sessions[0] || (await chatService.createSession(row.characterId, row.personaId || undefined, undefined, undefined, false))[0];
        const history = await chatService.getMessages(session.id);

        const recent = await db.select({ doneAt: reminderRuns.doneAt }).from(reminderRuns)
            .where(eq(reminderRuns.reminderId, row.id)).orderBy(desc(reminderRuns.id)).limit(5);
        const note = reachOutNote({ charName: character.name, userName, text: row.text, schedule, due, now, missed, recent });

        let content = '';
        let promptUsed: string | undefined;
        try {
            const built = await prepareContext({
                mode: 'chat', session, character, persona, history,
                lorebookNames: resolveLorebookNames(undefined, session, character),
                numPredict: 120, model: CONFIG.OLLAMA_CHAT_MODEL, webSearch: false, reachOut: note,
            });
            const raw = await llmService.chat(CONFIG.OLLAMA_CHAT_MODEL, built.messages, {
                temperature: session.longTemperature ?? 1.0, top_p: 0.9, top_k: 40, min_p: 0.05,
                num_predict: 120, num_ctx: built.numCtx, stop: [`\n${userName}:`],
            });
            // A picture tag would start an image job nobody asked for.
            content = finalizeResponse(raw.replace(/\[GENERATE_IMAGE:[^\]]*\]?/g, ''), character.name, 400).trim();
            promptUsed = JSON.stringify({ messages: built.messages, breakdown: built.breakdown, model: CONFIG.OLLAMA_CHAT_MODEL, contextLimit: built.numCtx });
        } catch (error) {
            Logger.warn(`[Reminders] The model could not write reminder ${row.id}; sending it plainly.`, error);
        }
        // A reminder the user asked for goes out even when the model is unavailable.
        if (!content) content = `Reminder: ${row.text}`;
        noteChatActivity();

        const [message] = await chatService.addMessage(session.id, 'assistant', content, promptUsed, character.name);
        const [run] = await db.insert(reminderRuns).values({
            reminderId: row.id, dueAt: due.toISOString(), sentAt: now.toISOString(), sessionId: session.id, messageId: message.id,
        }).returning();
        await db.update(reminders).set({ nextDueAt: next }).where(eq(reminders.id, row.id));

        const pushed = await pushService.send({
            title: character.name.trim(), body: preview(content), url: `/chat/${character.id}`, tag: `reminder-${row.id}`, runId: run.id, sessionId: session.id,
        });
        Logger.info(`[Reminders] ${character.name.trim()} sent reminder ${row.id} to ${userName} (${pushed.sent} device${pushed.sent === 1 ? '' : 's'} notified)`);
        return 'sent';
    },

    /** Checks the ledgers once a minute. */
    start() {
        if (!CONFIG.REMINDERS || state.timer) return;
        state.timer = setInterval(() => {
            void this.tick().catch(error => Logger.error('[Reminders] Check failed:', error));
        }, TICK_MS);
        state.timer.unref?.();
    },
};
