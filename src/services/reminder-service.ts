import { and, desc, eq, inArray, isNotNull, lte, or } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters, chatSessions, reminderRuns, reminders } from '@/lib/db/schema';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { getSetting, setSetting } from '@/lib/app-settings';
import { DEFAULT_LEAD_MINUTES, describeLead, eventTime, leadMinutes, withLead, DEFAULT_QUIET_HOURS, MAX_REMINDER_TEXT, MAX_UNANSWERED, describeSchedule, inQuietHours, isCheckIn, nextDue, validTime, type QuietHours, type Schedule } from '@/lib/reminder-schedule';
import { isRelative, claimsReminderSet, mentionsReminder, parseWhen, plainStopRequest } from '@/lib/reminder-when';
import { scheduleOf } from './reminder-prompt';
import { characterService } from './character-service';
import { personaService } from './persona-service';
import { chatService } from './chat-service';
import { llmService, type ChatMessage } from './llm-service';
import { pushService } from './push-service';
import { chatBusy, finalizeResponse, fitToWindow, lastChatActivity, noteChatActivity, prepareContext, resolveLorebookNames } from './chat-pipeline';

type ReminderRow = typeof reminders.$inferSelect;

/** Something a reply did to the ledger, shown under that reply. */
export type ChatNote = {
    /** set: a reminder was added. stopped: one was paused. untimed: asked for without a time, so not set. unclear: could not be acted on. full: the ledger is full. claimed: the reply says one was set, and nothing was. */
    action: 'set' | 'stopped' | 'untimed' | 'unclear' | 'full' | 'claimed';
    reminderId?: number;
    text: string;
    when: string;
};

/** What a chat turn agreed on, as the model reported it. */
export type Found = { set: { when: string; what: string; notify?: string }[]; untimed: string[]; stop: string[] };

const FOUND_SCHEMA = {
    type: 'object',
    properties: {
        set: { type: 'array', items: { type: 'object', properties: { when: { type: 'string' }, what: { type: 'string' }, notify: { type: 'string' } }, required: ['when', 'what', 'notify'] } },
        checkins: { type: 'array', items: { type: 'object', properties: { how: { type: 'string' }, what: { type: 'string' } }, required: ['how', 'what'] } },
        untimed: { type: 'array', items: { type: 'string' } },
        stop: { type: 'array', items: { type: 'string' } },
    },
    required: ['set', 'checkins', 'untimed', 'stop'],
};

const MAX_PER_REPLY = 3;
/** Words too common to tell one reminder from another. */
// The user or the reply has to have said that the reminder should come early; a number from the model alone is not enough.
const SAID_AHEAD = /\b(?:before|beforehand|early|earlier|ahead|prior|in advance|notice|heads[- ]up|warning)\b/i;
// Asked for notice in so many words: an amount of time ahead ("half an hour before", "an hour's notice",
// "ten minutes early") or a heads-up. Stricter than SAID_AHEAD because it switches the usual lead off:
// a reply that merely contained "before" ("talk to me before 2 PM") once left a reminder without one.
const AMOUNT = String.raw`(?:\d+|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty[- ]five|half an?|a few|a couple(?: of)?|several)`;
const AHEAD_WORD = String.raw`(?:before|beforehand|early|earlier|ahead|prior|in advance|notice|warning|heads[- ]up)`;
const ASKED_NOTICE = new RegExp([
    String.raw`\b${AMOUNT}[ -]?(?:minutes?|mins?|hours?|hrs?|days?)(?:'s|s'|’s|s’)? (?:or so )?(?:of )?${AHEAD_WORD}\b`,
    String.raw`\b(?:beforehand|ahead of time|in advance|heads[- ]up)\b`,
    String.raw`\b(?:a (?:little|bit)|shortly|slightly) (?:before|early|earlier|ahead)\b`,
    String.raw`\bthe (?:day|night|evening|morning) before\b`,
    String.raw`\b(?:some|advance|enough|more|a) (?:notice|warning)\b`,
].join('|'), 'i');
/** Whether one of them asked, in words, for the reminder to come ahead of the time. */
export function askedForNotice(said: string): boolean {
    return ASKED_NOTICE.test(said || '');
}
/** Minutes between the time of the thing and the earlier time the message should come; 0 when the two do not fit. */
function gapBefore(event: Schedule, notify: Schedule | null): number {
    if (!notify) return 0;
    let minutes = 0;
    if (event.kind === 'once' && notify.kind === 'once') minutes = Math.round((new Date(event.at).getTime() - new Date(notify.at).getTime()) / 60_000);
    else if (event.kind === 'fixed' && notify.kind === 'fixed' && event.days.join() === notify.days.join()) {
        const of = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
        minutes = of(event.time) - of(notify.time);
    }
    return leadMinutes(minutes) || 0;
}

// "At seven sharp", "not early": the user wants it at the time itself.
const SAID_EXACT = /\b(?:on the dot|sharp|not (?:early|before|ahead)|exactly at|right at|at the time itself|no (?:heads[- ]up|warning|notice))\b/i;
const COMMON_WORDS = new Set(['your', 'the', 'and', 'for', 'you', 'reminder', 'reminders', 'remind', 'reminding', 'about', 'that', 'this', 'with', 'take', 'make', 'have', 'get', 'matt', 'more', 'some', 'stop', 'please']);
/** A runaway model must not fill the ledger. */
const MAX_PER_PERSONA = 25;

/** Nothing is sent while a chat request arrived within this time: the user is in a conversation. */
const CHAT_QUIET_MS = 90_000;
/** A reminder this late has lost its point; it is skipped and waits for its next turn. */
const TOO_LATE_MS = 24 * 60 * 60 * 1000;
/** Later than this and the character is told, so the message fits the actual time. */
const LATE_MS = 20 * 60 * 1000;
const TICK_MS = 60_000;
/** A one-off that failed to go out is tried again this much later, for this long. */
const RETRY_ONCE_MS = 10 * 60_000;
const RETRY_ONCE_FOR_MS = 60 * 60_000;
/** A check-in held back this long (quiet hours, the computer was off) is given a new moment instead of going out at once. */
const STALE_CHECK_IN_MS = 30 * 60_000;
/** A check-in planned this soon after the user wrote is moved on: they are talking already. */
const JUST_TALKED_MS = 60 * 60_000;

const PASS_SCHEMA = {
    type: 'object',
    properties: { availability: { type: 'string' }, send: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['availability', 'send', 'reason'],
};

/** The columns that hold a schedule. */
/** Whether a one-off has had its message. */
async function sentOnce(row: ReminderRow): Promise<boolean> {
    if (row.kind !== 'once' || row.nextDueAt) return false;
    const [run] = await db.select({ id: reminderRuns.id }).from(reminderRuns).where(and(eq(reminderRuns.reminderId, row.id), isNotNull(reminderRuns.messageId))).limit(1);
    return !!run;
}

function columnsOf(schedule: Schedule) {
    return {
        kind: schedule.kind,
        days: schedule.kind === 'fixed' ? JSON.stringify(schedule.days) : null,
        time: schedule.kind === 'fixed' ? schedule.time : schedule.kind === 'loose' ? schedule.from : null,
        at: schedule.kind === 'once' ? schedule.at : null,
        until: schedule.kind === 'loose' ? schedule.to : null,
        perDay: schedule.kind === 'loose' ? schedule.perDay : null,
        hours: schedule.kind === 'silence' ? schedule.hours : null,
        leadMinutes: (schedule.kind === 'fixed' || schedule.kind === 'once') && schedule.lead ? schedule.lead : null,
    };
}

/** The notes under the given messages that these rows stand for: set by that reply, or paused by it. */
function notesOf(rows: ReminderRow[], ids: number[]): (ChatNote & { messageId: number })[] {
    const notes: (ChatNote & { messageId: number })[] = [];
    for (const row of rows) {
        const schedule = scheduleOf(row);
        const when = schedule ? describeSchedule(schedule) : '';
        if (row.sourceMessageId && ids.includes(row.sourceMessageId)) notes.push({ messageId: row.sourceMessageId, action: 'set', reminderId: row.id, text: row.text, when });
        if (!row.enabled && row.stoppedMessageId && ids.includes(row.stoppedMessageId)) notes.push({ messageId: row.stoppedMessageId, action: 'stopped', reminderId: row.id, text: row.text, when });
    }
    return notes;
}

/** When a check-in last went out or was let pass. */
async function lastRunAt(reminderId: number): Promise<Date | null> {
    const [run] = await db.select({ sentAt: reminderRuns.sentAt }).from(reminderRuns).where(eq(reminderRuns.reminderId, reminderId)).orderBy(desc(reminderRuns.id)).limit(1);
    return run ? new Date(run.sentAt) : null;
}

/** "about 5 hours ago", for the notes the character is given. */
function ago(ms: number): string {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 90) return `about ${Math.max(minutes, 1)} minute${minutes === 1 ? '' : 's'} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 36) return `about ${hours} hours ago`;
    return `about ${Math.round(hours / 24)} days ago`;
}

/** What the character is told when it checks in unprompted. Prompt only, never saved. */
export function checkInNote(args: { charName: string; userName: string; text: string; schedule: Schedule; now: Date; sinceUserMs: number | null; unanswered: number }): string {
    const { charName, userName, text, schedule, now, sinceUserMs, unanswered } = args;
    const lines = [
        `${userName} has not written just now. ${charName} is sending ${userName} a message on their own, which arrives on ${userName}'s phone.`,
        `It is ${now.toLocaleDateString('en-US', { weekday: 'long' })}, ${clock(now)}.${sinceUserMs !== null ? ` ${userName} last wrote ${ago(sinceUserMs)}.` : ''}`,
        `Reason: ${userName} asked ${charName} to check in ${describeSchedule(schedule)}: "${text}". The moment was not planned; ${charName} simply thought of ${userName} now.`,
    ];
    if (unanswered > 0) {
        lines.push(`${charName}'s last ${unanswered === 1 ? 'check-in' : `${unanswered} check-ins`} got no reply. Do not mention that, complain or ask why; keep this one light and easy to leave unanswered.`);
    }
    lines.push(`Write the message ${charName} sends now: one to three sentences in ${charName}'s own voice. Pick up something specific from the recent conversation or from ${userName}'s life where it fits, rather than a bare "just checking in". It is a text message, so no narration or actions between asterisks, and do not speak for ${userName}.`);
    return lines.join('\n');
}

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
    const event = eventTime(schedule, due);
    const ahead = Math.round((event.getTime() - now.getTime()) / 60_000);
    if (event.getTime() !== due.getTime()) {
        // Sent ahead of time: the character has to know when it actually is.
        const day = sameDay(event, now) ? '' : `${event.toLocaleDateString('en-US', { weekday: 'long' })} at `;
        lines.push(ahead > 0
            ? `This is the heads-up before it: it is at ${day}${clock(event)}, ${describeLead(ahead)} from now. Say how long ${userName} still has.`
            : `It was for ${day}${clock(event)}${ahead < -LATE_MS / 60_000 ? `, ${describeLead(-ahead)} ago, and could not be sent before, so word it for the present moment` : ', which is now'}.`);
    } else if (now.getTime() - due.getTime() > LATE_MS) {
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

    /** How many minutes before its time a new one-off reminder goes out, unless it says otherwise. */
    async defaultLead(): Promise<number> {
        return leadMinutes((await getSetting<{ minutes?: unknown }>('reminder_lead', {})).minutes) ?? DEFAULT_LEAD_MINUTES;
    },

    async setDefaultLead(minutes: number) {
        await setSetting('reminder_lead', { minutes });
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
                perDay: row.perDay,
                from: row.kind === 'loose' ? row.time : null,
                to: row.until,
                hours: row.hours,
                lead: row.leadMinutes || 0,
                // A check-in that went unanswered too often waits for the user to write.
                waiting: !!row.enabled && isCheckIn(row.kind) && !row.nextDueAt,
                enabled: !!row.enabled,
                createdBy: row.createdBy,
                nextDueAt: row.enabled ? row.nextDueAt : null,
                when: schedule ? describeSchedule(schedule) : '',
                recent: runs.filter(run => run.reminderId === row.id).slice(0, 7).map(run => ({ id: run.id, sentAt: run.sentAt, doneAt: run.doneAt, passed: run.passedReason })),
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
            ...columnsOf(schedule),
            text: data.text,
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
        // A one-off that went out ahead of its time is finished, although that time is still to
        // come: only a new time or notice starts it again, not a change of text or a pause.
        const finished = !data.schedule && await sentOnce(row);
        const [updated] = await db.update(reminders).set({
            personaId: data.personaId ?? row.personaId,
            text: data.text ?? row.text,
            ...(schedule ? columnsOf(schedule) : {}),
            unanswered: 0,
            enabled,
            stoppedMessageId: enabled ? null : row.stoppedMessageId,
            nextDueAt: schedule && enabled && !finished ? nextDue(schedule, now)?.toISOString() ?? null : null,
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
            await db.update(reminders).set({ unanswered: 0, nextDueAt: schedule && row.enabled && !(await sentOnce(row)) ? nextDue(schedule, now)?.toISOString() ?? null : null }).where(eq(reminders.id, row.id));
        }
    },

    /**
     * The user wrote to this character: check-ins that went unanswered count from nothing again,
     * the clock of "after N hours without a message" restarts, and a check-in that was about
     * to go out is moved on, since they are talking already.
     */
    async userWrote(characterId: number, personaId: number, now = new Date()) {
        const rows = (await db.select().from(reminders).where(and(eq(reminders.characterId, characterId), eq(reminders.personaId, personaId || 0))))
            .filter(row => isCheckIn(row.kind));
        for (const row of rows) {
            const schedule = scheduleOf(row);
            let next = row.nextDueAt;
            if (schedule && row.enabled) {
                const soon = !!next && new Date(next).getTime() - now.getTime() < JUST_TALKED_MS;
                if (schedule.kind === 'silence') next = nextDue(schedule, now)?.toISOString() ?? null;
                else if (!next || row.unanswered > 0 || soon) next = nextDue(schedule, new Date(now.getTime() + (soon ? JUST_TALKED_MS : 0)), { usedAt: await lastRunAt(row.id) })?.toISOString() ?? null;
            }
            if (next !== row.nextDueAt || row.unanswered !== 0) await db.update(reminders).set({ unanswered: 0, nextDueAt: next }).where(eq(reminders.id, row.id));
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
    async detect(args: { model: string; messages: ChatMessage[]; reply: string; userName: string; charName: string; numCtx: number; again?: boolean }, now = new Date()): Promise<Found> {
        const { userName, charName } = args;
        const today = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const question = `[Out of the story. Answer as a careful assistant, not as ${charName}.]
Look only at ${userName}'s last message and ${charName}'s reply to it, just above. Decide whether a reminder was agreed in them.
"set": each reminder that ${userName} asked for, or that ${charName} promised, in those two messages, with a time that one of them actually named there. Never choose a time yourself. "After the interview at 2 pm" may be worked out as an hour later, 15:00; picking a time nobody mentioned is not allowed.
  "when" is one of these forms, in 24-hour time: "every day 07:30", "every weekday 07:30", "every mon,wed,fri 18:00", "today 15:00", "tomorrow 15:00", "thursday 14:30", "in 2 hours", "in 30 minutes".
"checkins": only when ${userName}'s last message itself asks ${charName} to check in on them regularly, or when they go quiet, without a clock time. Each has "how" and "what".
  "how" is "N times a day" when ${userName} says how often ("once or twice a day" is "2 times a day", "every day" or "daily" is "1 times a day"), or "after N hours quiet" when ${userName} names a stretch of silence ("if you have not heard from me in 6 hours" is "after 6 hours quiet").
  "what" is a few words on what it is about, such as "see how you are doing".
  Leave it empty when ${userName} gives neither ("check in on me sometime"; that goes in "untimed"), and when only ${charName} offers to check in.
  "what" is a few words telling ${userName} what it is about, such as "do your squats".
  "notify" is filled in only when one of them said in those two messages how long ahead of that time the message should come ("remind me half an hour before", "give me an hour's notice"): it is the time the message should arrive, in the same forms, while "when" stays the time of the thing itself. A dentist appointment on Friday at 2 pm with half an hour's notice is "when": "friday 14:00", "notify": "friday 13:30". Otherwise "notify" is "".
"untimed": what ${userName} asked to be reminded of without naming any time, a few words each. These are not set.
"stop": each reminder from the list of reminders ${charName} keeps that ${userName}'s last message asks to stop, cancel or drop, in the words of that list. It counts even if ${charName} hesitated, teased, or said they would still check in.
Leave a list empty when it does not apply. A reminder that was only talked about, or is already on the list, goes in no list.
It is now ${today}, ${clock(now)}.
Answer with JSON only.`;
        const messages = fitToWindow([...args.messages, { role: 'assistant', content: args.reply }, { role: 'user', content: question }], args.numCtx, 200);
        // Asked a second time, the same question at temperature 0 would only get the same answer.
        const raw = await llmService.chat(args.model, messages, { temperature: args.again ? 0.5 : 0, num_predict: 220, num_ctx: args.numCtx, format: FOUND_SCHEMA });
        try {
            const data = JSON.parse(raw);
            const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
            // Check-ins come in their own list (the model keeps them apart from timed reminders
            // far better that way) and join the others here, if they read as a check-in.
            const checkIns: { when: string; what: string }[] = (Array.isArray(data.checkins) ? data.checkins : [])
                .map((item: { how?: unknown; what?: unknown }) => ({ when: text(item?.how), what: text(item?.what) || 'check in' }))
                .filter((item: { when: string }) => isCheckIn(parseWhen(item.when, now)?.kind || ''));
            return {
                set: [...(Array.isArray(data.set) ? data.set : []).map((item: { when?: unknown; what?: unknown; notify?: unknown }) => ({ when: text(item?.when), what: text(item?.what), notify: text(item?.notify) }))
                    .filter((item: { when: string; what: string }) => item.when && item.what), ...checkIns].slice(0, MAX_PER_REPLY),
                untimed: checkIns.length > 0 ? [] : (Array.isArray(data.untimed) ? data.untimed : []).map(text).filter(Boolean).slice(0, MAX_PER_REPLY),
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
    async apply(found: Found, context: { characterId: number; personaId: number; messageId: number; userText?: string; said?: string }, now = new Date()): Promise<ChatNote[]> {
        const notes: ChatNote[] = [];
        if (found.set.length === 0 && found.stop.length === 0 && found.untimed.length === 0) return notes;
        const mine = (await db.select().from(reminders).where(eq(reminders.characterId, context.characterId)))
            .filter(row => row.personaId === context.personaId);
        const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
        // Words are compared by their first letters, so "stretching" finds "stretches".
        const words = (value: string) => new Set((plain(value).match(/[a-z0-9]{3,}/g) || []).filter(word => !COMMON_WORDS.has(word)).map(word => word.slice(0, 5)));
        const shares = (a: Set<string>, b: Set<string>) => [...a].filter(word => b.has(word)).length;
        // A one-off that has been sent is history: it neither fills the list nor can be stopped.
        const live = (row: ReminderRow) => !!row.enabled && (row.kind !== 'once' || !!row.nextDueAt);
        // What the two people actually wrote. Nothing is set or stopped that neither of them named,
        // whatever else was in the prompt (search results, a picture's description).
        const said = context.said === undefined ? null : words(context.said);
        const asked = context.userText === undefined ? null : words(context.userText);

        for (const item of found.set) {
            const text = item.what.slice(0, MAX_REMINDER_TEXT).trim();
            const read = parseWhen(item.when, now);
            // How long before. Said in so many words: the gap between the time of the thing and the
            // time the message was asked for. Otherwise the usual lead for something at a set date
            // and time; "in two hours" means in two hours, and a repeating reminder comes on the dot.
            const saidAhead = !!context.said && SAID_AHEAD.test(context.said);
            const exact = !!context.said && SAID_EXACT.test(context.said);
            const named = saidAhead && read && item.notify ? gapBefore(read, parseWhen(item.notify, now)) : 0;
            // Asked for ahead of time but with one time only: the model has usually worked the
            // earlier time out itself ("an hour's notice for the haircut at 10" comes as 9:00).
            const usual = read?.kind === 'once' && !isRelative(item.when) && !(context.said && askedForNotice(context.said)) ? await this.defaultLead() : 0;
            const schedule = read && !isCheckIn(read.kind) ? withLead(read, exact ? 0 : named || usual) : read;
            if (!text || !schedule) {
                notes.push({ action: 'unclear', text: text || item.when, when: item.when });
                continue;
            }
            const when = describeSchedule(schedule);
            // A check-in is the model's summary of a request, so its words need not match; the user must have asked.
            if (isCheckIn(schedule.kind) ? context.userText !== undefined && !mentionsReminder(context.userText, '') : said && shares(words(text), said) === 0) {
                notes.push({ action: 'unclear', text, when: item.when });
                continue;
            }
            // Asked twice: the reminder is already there.
            const same = mine.find(row => { const own = scheduleOf(row); return live(row) && plain(row.text) === plain(text) && !!own && JSON.stringify(withLead(own, 0)) === JSON.stringify(withLead(schedule, 0)); });
            if (same) {
                // Asked again with a different notice: the reminder that is there gets it, not a second one.
                const wanted = 'lead' in schedule ? schedule.lead || 0 : 0;
                if ((named || exact) && wanted !== (same.leadMinutes || 0)) {
                    await this.update(same.id, { schedule }, now);
                    notes.push({ action: 'set', reminderId: same.id, text: same.text, when });
                }
                continue;
            }
            if (mine.filter(live).length + notes.filter(note => note.action === 'set').length >= MAX_PER_PERSONA) {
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
            // At least half of what was named has to be in the reminder ("take things less seriously"
            // is not "take your vitamins"), and the user has to have named it themselves.
            const matches = mine.filter(row => {
                const own = words(row.text);
                return live(row) && wanted.size > 0 && shares(wanted, own) * 2 >= wanted.size && (!asked || shares(own, asked) > 0);
            });
            // Only when it is clear which one is meant; pausing the wrong reminder is worse than pausing none.
            if (matches.length !== 1) {
                if (mine.some(live)) notes.push({ action: 'unclear', text: what, when: '' });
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
    async fromChatTurn(args: { userText: string; reply: string; model: string; messages: ChatMessage[]; userName: string; charName: string; numCtx: number; characterId: number; personaId: number; messageId: number; regenerated?: boolean }): Promise<(ChatNote & { messageId: number })[]> {
        if (!mentionsReminder(args.userText, args.reply)) return [];
        try {
            if (args.regenerated) {
                // The first version of this reply already set or stopped something: a new wording
                // of the reply does not do it a second time. Undo is how it is taken back.
                const before = await db.select().from(reminders).where(or(eq(reminders.sourceMessageId, args.messageId), eq(reminders.stoppedMessageId, args.messageId)));
                if (before.length > 0) return notesOf(before, [args.messageId]);
            }
            let found = await this.detect(args);
            const nothing = (f: Found) => f.set.length === 0 && f.untimed.length === 0 && f.stop.length === 0;
            // The reply says a reminder was set and the model reports none: on a muddled turn it
            // sometimes answers with empty lists, so it is asked once more.
            const claimed = claimsReminderSet(args.reply);
            const first = found;
            if (claimed && nothing(found)) found = await this.detect({ ...args, again: true });
            Logger.info(`[Reminders] Chat turn in message ${args.messageId}: the model reported ${JSON.stringify(first)}${found === first ? '' : `, asked again: ${JSON.stringify(found)}`}`);
            const empty = nothing(found);
            // Only what this message asked for: the model sometimes reports a request from an earlier turn.
            const said = args.userText.toLowerCase();
            found.untimed = found.untimed.filter(what => (what.toLowerCase().match(/[a-z0-9]{3,}/g) || []).some(word => said.includes(word)));
            const asked = plainStopRequest(args.userText);
            if (asked && found.stop.length === 0) found.stop.push(asked);
            const notes = await this.apply(found, { ...args, said: `${args.userText} ${args.reply}` });
            // Still nothing: the user is told, so the character's word is never all there is. Not when
            // the reply names a reminder that already exists ("I've already set one for the squats").
            if (claimed && empty && notes.length === 0) {
                const words = (value: string) => (value.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(word => !COMMON_WORDS.has(word)).map(word => word.slice(0, 5));
                const inReply = new Set(words(args.reply));
                const kept = (await db.select().from(reminders).where(and(eq(reminders.characterId, args.characterId), eq(reminders.personaId, args.personaId), eq(reminders.enabled, true))))
                    .filter(row => row.kind !== 'once' || !!row.nextDueAt);
                const named = (row: ReminderRow) => { const own = words(row.text); return own.length > 0 && own.filter(word => inReply.has(word)).length * 2 >= own.length; };
                if (!kept.some(named)) notes.push({ action: 'claimed', text: '', when: '' });
            }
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
        return notesOf(await db.select().from(reminders).where(or(inArray(reminders.sourceMessageId, ids), inArray(reminders.stoppedMessageId, ids))), ids);
    },

    /** The reminder messages in a chat, so the page can show what each was for and a Done button. */
    async runsForSession(sessionId: number) {
        return await db.select({ runId: reminderRuns.id, messageId: reminderRuns.messageId, doneAt: reminderRuns.doneAt, text: reminders.text, kind: reminders.kind })
            .from(reminderRuns).innerJoin(reminders, eq(reminders.id, reminderRuns.reminderId))
            .where(and(eq(reminderRuns.sessionId, sessionId), isNotNull(reminderRuns.messageId)));
    },

    /**
     * Sends at most one due reminder. Returns what happened, for the log and the tests:
     * 'none' nothing is due, 'quiet' inside quiet hours, 'busy' a chat or another send is going on,
     * 'skipped' the reminder was too late to be worth sending or was moved on, 'passed' the
     * character decided against a check-in, 'sent' a message went out.
     */
    async tick(now = new Date()): Promise<'off' | 'none' | 'quiet' | 'busy' | 'skipped' | 'passed' | 'sent'> {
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
        } catch (error) {
            // One reminder that cannot be sent must not hold up all the others, nor go out again
            // every minute: it moves on to its next turn (a one-off gets one more try, later).
            const row = due.reminder;
            const schedule = scheduleOf(row);
            const [sent] = await db.select({ id: reminderRuns.id }).from(reminderRuns).where(and(eq(reminderRuns.reminderId, row.id), eq(reminderRuns.dueAt, row.nextDueAt || ''))).limit(1);
            // Counted from the time it was for: each retry moves next_due_at, so that cannot be the measure.
            const retry = row.kind === 'once' && !sent && now.getTime() - new Date(row.at || row.nextDueAt || now).getTime() < RETRY_ONCE_FOR_MS;
            const next = retry ? new Date(now.getTime() + RETRY_ONCE_MS)
                : schedule && row.kind !== 'once' ? nextDue(schedule, now, { unanswered: row.unanswered, usedAt: now }) : null;
            await db.update(reminders).set({ nextDueAt: next?.toISOString() ?? null }).where(eq(reminders.id, row.id));
            Logger.error(`[Reminders] Reminder ${row.id} could not be sent; ${next ? 'it will be tried again at its next time' : 'it has been given up'}:`, error);
            return 'skipped';
        } finally {
            state.running = false;
        }
    },

    async deliver(row: ReminderRow, now: Date): Promise<'skipped' | 'passed' | 'busy' | 'sent'> {
        const schedule = scheduleOf(row);
        const due = new Date(row.nextDueAt || now.toISOString());
        const checkIn = isCheckIn(row.kind);
        // For a check-in, what comes next depends on whether this one goes out; worked out below.
        // A one-off is over once it has gone out, also when that was ahead of its time.
        const next = schedule && !checkIn && schedule.kind !== 'once' ? nextDue(schedule, now)?.toISOString() ?? null : null;
        if (schedule && checkIn && (row.unanswered >= MAX_UNANSWERED || now.getTime() - due.getTime() > STALE_CHECK_IN_MS)) {
            // Unanswered too often: wait for the user. Held back (quiet hours, computer off): a
            // new moment rather than a burst of messages the minute quiet hours end.
            const again = row.unanswered >= MAX_UNANSWERED ? null
                : schedule.kind === 'silence' ? new Date(now.getTime() + (5 + Math.floor(Math.random() * 40)) * 60_000)
                    : nextDue(schedule, now, { usedAt: await lastRunAt(row.id) });
            await db.update(reminders).set({ nextDueAt: again?.toISOString() ?? null }).where(eq(reminders.id, row.id));
            return 'skipped';
        }
        const character = await characterService.getById(row.characterId);
        if (!schedule || !character || now.getTime() - due.getTime() > TOO_LATE_MS) {
            await db.update(reminders).set({ nextDueAt: next }).where(eq(reminders.id, row.id));
            Logger.info(`[Reminders] Skipped reminder ${row.id}: ${!schedule || !character ? 'it is incomplete' : 'more than a day late'}`);
            return 'skipped';
        }
        // Turns that went by unsent (the computer was off, or quiet hours) are covered by this one message.
        let missed = 1;
        for (let at = schedule.kind === 'fixed' ? nextDue(schedule, due) : null; at && at.getTime() <= now.getTime() && missed < 30; at = nextDue(schedule, at)) missed++;

        const persona = row.personaId ? await personaService.getById(row.personaId) : null;
        if (row.personaId && !persona) {
            // The persona it was for is gone; there is nobody to send it to.
            await db.update(reminders).set({ enabled: false, nextDueAt: null }).where(eq(reminders.id, row.id));
            Logger.info(`[Reminders] Paused reminder ${row.id}: its persona no longer exists`);
            return 'skipped';
        }
        const userName = persona?.name || 'User';

        // The most recent chat between this character and this persona; a new one if there is none.
        // Never a meeting: a reminder is between the character and the user.
        const sessions = (await db.select().from(chatSessions).where(and(eq(chatSessions.characterId, row.characterId), eq(chatSessions.kind, 'chat'))).orderBy(desc(chatSessions.updatedAt)))
            .filter(session => (session.personaId || 0) === (row.personaId || 0));
        const session = sessions[0] || (await chatService.createSession(row.characterId, row.personaId || undefined, undefined, undefined, false))[0];
        const history = await chatService.getMessages(session.id);

        const recent = await db.select({ doneAt: reminderRuns.doneAt }).from(reminderRuns)
            .where(eq(reminderRuns.reminderId, row.id)).orderBy(desc(reminderRuns.id)).limit(5);
        const lastUser = [...history].reverse().find(message => message.role === 'user');
        const sinceUser = lastUser?.createdAt ? now.getTime() - new Date(`${lastUser.createdAt.replace(' ', 'T')}Z`).getTime() : NaN;
        const sinceUserMs = Number.isFinite(sinceUser) && sinceUser >= 0 ? sinceUser : null;
        const note = checkIn
            ? checkInNote({ charName: character.name, userName, text: row.text, schedule, now, sinceUserMs, unanswered: row.unanswered })
            : reachOutNote({ charName: character.name, userName, text: row.text, schedule, due, now, missed, recent });

        let content = '';
        let promptUsed: string | undefined;
        // Building the prompt counts as chat activity itself; anything after this mark is the user's.
        let marked: number | null = null;
        try {
            const built = await prepareContext({
                mode: 'chat', session, character, persona, history,
                lorebookNames: resolveLorebookNames(undefined, session, character),
                numPredict: 120, model: CONFIG.OLLAMA_CHAT_MODEL, webSearch: false, reachOut: note,
            });
            marked = lastChatActivity();
            if (checkIn) {
                const reason = await this.passes({ messages: built.messages, numCtx: built.numCtx, charName: character.name, userName, now, sinceUserMs, lastSaid: lastUser?.content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 400) });
                if (reason !== null) {
                    await db.insert(reminderRuns).values({ reminderId: row.id, dueAt: due.toISOString(), sentAt: now.toISOString(), sessionId: session.id, passedReason: reason });
                    await db.update(reminders).set({ nextDueAt: nextDue(schedule, now, { unanswered: row.unanswered, usedAt: now })?.toISOString() ?? null }).where(eq(reminders.id, row.id));
                    Logger.info(`[Reminders] ${character.name.trim()} let check-in ${row.id} pass: ${reason}`);
                    return 'passed';
                }
            }
            const raw = await llmService.chat(CONFIG.OLLAMA_CHAT_MODEL, built.messages, {
                temperature: session.longTemperature ?? 1.0, top_p: 0.9, top_k: 40, min_p: 0.05,
                num_predict: 120, num_ctx: built.numCtx, stop: [`\n${userName}:`],
            });
            // A picture tag would start an image job nobody asked for.
            // It is a text message: stage directions between asterisks, which the model adds anyway, are dropped.
            content = finalizeResponse(raw.replace(/\[GENERATE_IMAGE:[^\]]*\]?/g, ''), character.name, 400).replace(/\*[^*\n]{3,}\*/g, ' ').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
            promptUsed = JSON.stringify({ messages: built.messages, breakdown: built.breakdown, model: CONFIG.OLLAMA_CHAT_MODEL, contextLimit: built.numCtx });
        } catch (error) {
            Logger.warn(`[Reminders] The model could not write reminder ${row.id}; sending it plainly.`, error);
        }
        // A reminder the user asked for goes out even when the model is unavailable.
        if (!content && checkIn) {
            // Nobody is waiting for a check-in: without the model it simply moves on.
            await db.update(reminders).set({ nextDueAt: nextDue(schedule, now, { unanswered: row.unanswered, usedAt: now })?.toISOString() ?? null }).where(eq(reminders.id, row.id));
            return 'skipped';
        }
        if (!content) content = `Reminder: ${row.text}`;
        // Writing it took a while. If the user started talking meanwhile, it waits: the message
        // would land in the middle of their turn. It is written afresh once the chat is quiet.
        if (marked !== null && lastChatActivity() !== marked) return 'busy';
        if (checkIn) row.unanswered = (await this.get(row.id))?.unanswered ?? row.unanswered;
        noteChatActivity();

        const [message] = await chatService.addMessage(session.id, 'assistant', content, promptUsed, character.name);
        const [run] = await db.insert(reminderRuns).values({
            reminderId: row.id, dueAt: due.toISOString(), sentAt: now.toISOString(), sessionId: session.id, messageId: message.id,
        }).returning();
        if (checkIn) {
            // Every check-in of this character for this persona counts it, so two rules back off together.
            const unanswered = row.unanswered + 1;
            const pair = (await db.select().from(reminders).where(and(eq(reminders.characterId, row.characterId), eq(reminders.personaId, row.personaId))))
                .filter(other => isCheckIn(other.kind));
            for (const other of pair) await db.update(reminders).set({ unanswered: other.unanswered + 1 }).where(eq(reminders.id, other.id));
            await db.update(reminders).set({ nextDueAt: nextDue(schedule, now, { unanswered, usedAt: now })?.toISOString() ?? null }).where(eq(reminders.id, row.id));
        } else {
            await db.update(reminders).set({ nextDueAt: next }).where(eq(reminders.id, row.id));
        }

        const pushed = await pushService.send({
            // A check-in has nothing to mark as done, so its notification gets no Done button.
            title: character.name.trim(), body: preview(content), url: `/chat/${character.id}`, tag: `reminder-${row.id}`, ...(checkIn ? {} : { runId: run.id }), sessionId: session.id,
        });
        Logger.info(`[Reminders] ${character.name.trim()} sent ${checkIn ? 'check-in' : 'reminder'} ${row.id} to ${userName} (${pushed.sent} device${pushed.sent === 1 ? '' : 's'} notified)`);
        return 'sent';
    },

    /**
     * "She may pass": asks the model whether this check-in should go out now. Returns the reason
     * for letting it pass, or null to send. Sends when in doubt or when the answer cannot be read.
     */
    async passes(args: { messages: ChatMessage[]; numCtx: number; charName: string; userName: string; now: Date; sinceUserMs: number | null; lastSaid?: string }): Promise<string | null> {
        const { charName, userName, now } = args;
        const question = `[Out of the story. Answer as a careful assistant, not as ${charName}.]
${charName} is about to send ${userName} the unprompted check-in described above. It is ${now.toLocaleDateString('en-US', { weekday: 'long' })}, ${clock(now)}.${args.sinceUserMs !== null ? ` ${userName} last wrote ${ago(args.sinceUserMs)}.` : ''}${args.lastSaid ? `\n${userName}'s last message was: "${args.lastSaid}"` : ''}
Answer three things, in this order.
"availability": what ${userName} said, in the last messages of the conversation, about being busy, asleep, away, unreachable or wanting to be left alone, and until when. Write "nothing said" if there is nothing of the kind.
"send": false if, going by that, the present moment falls inside a time ${userName} said they are busy or away, or ${userName} asked for space and has not written since. true in every other case, also when what ${userName} mentioned is already over, and also when there is simply nothing new to say.
"reason": a few words, such as "said he is in meetings until five".
Answer with JSON only.`;
        try {
            const raw = await llmService.chat(CONFIG.OLLAMA_CHAT_MODEL, fitToWindow([...args.messages, { role: 'user', content: question }], args.numCtx, 140),
                { temperature: 0, num_predict: 140, num_ctx: args.numCtx, format: PASS_SCHEMA });
            const data = JSON.parse(raw);
            if (data.send !== false) return null;
            return (typeof data.reason === 'string' && data.reason.replace(/\s+/g, ' ').trim().slice(0, 200)) || 'no reason given';
        } catch {
            return null;
        }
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
