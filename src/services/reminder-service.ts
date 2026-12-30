import { and, desc, eq, inArray, isNotNull, lte, or } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters, chatSessions, reminderRuns, reminders } from '@/lib/db/schema';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { getSetting, setSetting } from '@/lib/app-settings';
import { DEFAULT_QUIET_HOURS, MAX_REMINDER_TEXT, describeSchedule, inQuietHours, nextDue, validTime, type QuietHours, type Schedule } from '@/lib/reminder-schedule';
import { mentionsReminder, parseWhen, plainStopRequest } from '@/lib/reminder-when';
import { scheduleOf } from './reminder-prompt';
import { characterService } from './character-service';
import { personaService } from './persona-service';
import { chatService } from './chat-service';
import { llmService, type ChatMessage } from './llm-service';
import { pushService } from './push-service';
import { chatBusy, finalizeResponse, fitToWindow, noteChatActivity, prepareContext, resolveLorebookNames } from './chat-pipeline';

type ReminderRow = typeof reminders.$inferSelect;

/** Something a reply did to the ledger, shown under that reply. */
export type ChatNote = {
    /** set: a reminder was added. stopped: one was paused. untimed: asked for without a time, so not set. unclear: could not be acted on. full: the ledger is full. */
    action: 'set' | 'stopped' | 'untimed' | 'unclear' | 'full';
    reminderId?: number;
    text: string;
    when: string;
};

/** What a chat turn agreed on, as the model reported it. */
export type Found = { set: { when: string; what: string }[]; untimed: string[]; stop: string[] };

const FOUND_SCHEMA = {
    type: 'object',
    properties: {
        set: { type: 'array', items: { type: 'object', properties: { when: { type: 'string' }, what: { type: 'string' } }, required: ['when', 'what'] } },
        untimed: { type: 'array', items: { type: 'string' } },
        stop: { type: 'array', items: { type: 'string' } },
    },
    required: ['set', 'untimed', 'stop'],
};

const MAX_PER_REPLY = 3;
/** A runaway model must not fill the ledger. */
const MAX_PER_PERSONA = 25;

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

    async create(data: { characterId: number; personaId: number; text: string; schedule: Schedule; createdBy?: 'user' | 'chat'; sourceMessageId?: number }, now = new Date()) {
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
            sourceMessageId: data.sourceMessageId ?? null,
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
            stoppedMessageId: enabled ? null : row.stoppedMessageId,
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

    /**
     * Asks the chat model, right after a reply, whether a reminder was agreed in that turn.
     * The question is added to the very prompt the reply came from, so the model still has the
     * conversation (and the date) in view and only the few new lines cost time. The answer has
     * to follow a fixed JSON shape, which the model keeps to far better than to a tag it is
     * supposed to slip into a reply written in character.
     */
    async detect(args: { model: string; messages: ChatMessage[]; reply: string; userName: string; charName: string; numCtx: number }, now = new Date()): Promise<Found> {
        const { userName, charName } = args;
        const today = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const question = `[Out of the story. Answer as a careful assistant, not as ${charName}.]
Look only at ${userName}'s last message and ${charName}'s reply to it, just above. Decide whether a reminder was agreed in them.
"set": each reminder that ${userName} asked for, or that ${charName} promised, in those two messages, with a time that one of them actually named there. Never choose a time yourself. "After the interview at 2 pm" may be worked out as an hour later, 15:00; picking a time nobody mentioned is not allowed.
  "when" is one of these forms, in 24-hour time: "every day 07:30", "every weekday 07:30", "every mon,wed,fri 18:00", "today 15:00", "tomorrow 15:00", "thursday 14:30", "in 2 hours", "in 30 minutes".
  "what" is a few words telling ${userName} what it is about, such as "do your squats".
"untimed": what ${userName} asked to be reminded of without naming any time, a few words each. These are not set.
"stop": each reminder from the list of reminders ${charName} keeps that ${userName}'s last message asks to stop, cancel or drop, in the words of that list. It counts even if ${charName} hesitated, teased, or said they would still check in.
Leave a list empty when it does not apply. A reminder that was only talked about, or is already on the list, goes in no list.
It is now ${today}, ${clock(now)}.
Answer with JSON only.`;
        const messages = fitToWindow([...args.messages, { role: 'assistant', content: args.reply }, { role: 'user', content: question }], args.numCtx, 200);
        const raw = await llmService.chat(args.model, messages, { temperature: 0, num_predict: 220, num_ctx: args.numCtx, format: FOUND_SCHEMA });
        try {
            const data = JSON.parse(raw);
            const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
            return {
                set: (Array.isArray(data.set) ? data.set : []).map((item: { when?: unknown; what?: unknown }) => ({ when: text(item?.when), what: text(item?.what) }))
                    .filter((item: { when: string; what: string }) => item.when && item.what).slice(0, MAX_PER_REPLY),
                untimed: (Array.isArray(data.untimed) ? data.untimed : []).map(text).filter(Boolean).slice(0, MAX_PER_REPLY),
                // The model may quote a line of the list whole: "Do your squats (every weekday at 7:30 AM)".
                stop: (Array.isArray(data.stop) ? data.stop : []).map(text).map((line: string) => line.replace(/\s*\([^)]*\)\s*$/, '')).filter(Boolean).slice(0, MAX_PER_REPLY),
            };
        } catch {
            Logger.warn('[Reminders] The answer about reminders in a chat turn could not be read; nothing was set.');
            return { set: [], untimed: [], stop: [] };
        }
    },

    /**
     * Writes what was agreed in a chat turn to the ledger and returns a note for each thing
     * that happened (shown under the reply). A "when" that cannot be read sets nothing: the
     * note says so instead of guessing.
     */
    async apply(found: Found, context: { characterId: number; personaId: number; messageId: number }, now = new Date()): Promise<ChatNote[]> {
        const notes: ChatNote[] = [];
        if (found.set.length === 0 && found.stop.length === 0 && found.untimed.length === 0) return notes;
        const mine = (await db.select().from(reminders).where(eq(reminders.characterId, context.characterId)))
            .filter(row => row.personaId === context.personaId);
        const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
        const words = (value: string) => new Set((plain(value).match(/[a-z0-9]{3,}/g) || []).filter(word => !['your', 'the', 'and', 'for', 'you', 'reminder', 'reminders'].includes(word)));

        for (const item of found.set) {
            const text = item.what.slice(0, MAX_REMINDER_TEXT).trim();
            const schedule = parseWhen(item.when, now);
            if (!text || !schedule) {
                notes.push({ action: 'unclear', text: text || item.when, when: item.when });
                continue;
            }
            const when = describeSchedule(schedule);
            // Asked twice, or a regenerated reply: the reminder is already there.
            if (mine.some(row => row.enabled && plain(row.text) === plain(text) && JSON.stringify(scheduleOf(row)) === JSON.stringify(schedule))) continue;
            if (mine.filter(row => row.enabled).length + notes.filter(note => note.action === 'set').length >= MAX_PER_PERSONA) {
                notes.push({ action: 'full', text, when });
                continue;
            }
            const row = await this.create({ characterId: context.characterId, personaId: context.personaId, text, schedule, createdBy: 'chat', sourceMessageId: context.messageId }, now);
            notes.push({ action: 'set', reminderId: row.id, text, when });
        }

        // Asked for without a time: nothing is set, and the user is told so, whatever the character claimed.
        if (found.set.length === 0) {
            for (const what of found.untimed) {
                if (mine.some(row => plain(row.text) === plain(what))) continue;
                notes.push({ action: 'untimed', text: what.slice(0, MAX_REMINDER_TEXT), when: '' });
            }
        }

        for (const what of found.stop) {
            const wanted = words(what);
            const matches = mine.filter(row => row.enabled && (row.kind !== 'once' || row.nextDueAt) && [...wanted].some(word => words(row.text).has(word)));
            // Only when it is clear which one is meant; pausing the wrong reminder is worse than pausing none.
            if (matches.length !== 1) {
                if (mine.some(row => row.enabled)) notes.push({ action: 'unclear', text: what, when: '' });
                continue;
            }
            const [row] = matches;
            await db.update(reminders).set({ enabled: false, nextDueAt: null, stoppedMessageId: context.messageId }).where(eq(reminders.id, row.id));
            row.enabled = false;
            const schedule = scheduleOf(row);
            notes.push({ action: 'stopped', reminderId: row.id, text: row.text, when: schedule ? describeSchedule(schedule) : '' });
        }
        return notes;
    },

    /**
     * For the chat routes: checks a finished turn for reminders and acts on them. Never throws;
     * a turn must not fail because of this.
     */
    async fromChatTurn(args: { userText: string; reply: string; model: string; messages: ChatMessage[]; userName: string; charName: string; numCtx: number; characterId: number; personaId: number; messageId: number }): Promise<(ChatNote & { messageId: number })[]> {
        if (!mentionsReminder(args.userText, args.reply)) return [];
        try {
            const found = await this.detect(args);
            // Only what this message asked for: the model sometimes reports a request from an earlier turn.
            const said = args.userText.toLowerCase();
            found.untimed = found.untimed.filter(what => (what.toLowerCase().match(/[a-z0-9]{3,}/g) || []).some(word => said.includes(word)));
            const asked = plainStopRequest(args.userText);
            if (asked && found.stop.length === 0) found.stop.push(asked);
            const notes = await this.apply(found, args);
            if (notes.length > 0) Logger.info(`[Reminders] Chat turn in message ${args.messageId}: ${notes.map(note => `${note.action} "${note.text}"`).join(', ')}`);
            return notes.map(note => ({ ...note, messageId: args.messageId }));
        } catch (error) {
            Logger.warn('[Reminders] Checking a chat turn for reminders failed:', error);
            return [];
        }
    },

    /** The notes to show under the messages of a chat: reminders set or paused there that still stand. */
    async notesForSession(sessionId: number): Promise<(ChatNote & { messageId: number })[]> {
        const ids = (await chatService.getMessages(sessionId)).map(message => message.id);
        if (ids.length === 0) return [];
        const rows = await db.select().from(reminders).where(or(inArray(reminders.sourceMessageId, ids), inArray(reminders.stoppedMessageId, ids)));
        const notes: (ChatNote & { messageId: number })[] = [];
        for (const row of rows) {
            const schedule = scheduleOf(row);
            const when = schedule ? describeSchedule(schedule) : '';
            if (row.sourceMessageId && ids.includes(row.sourceMessageId)) notes.push({ messageId: row.sourceMessageId, action: 'set', reminderId: row.id, text: row.text, when });
            if (!row.enabled && row.stoppedMessageId && ids.includes(row.stoppedMessageId)) notes.push({ messageId: row.stoppedMessageId, action: 'stopped', reminderId: row.id, text: row.text, when });
        }
        return notes;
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
