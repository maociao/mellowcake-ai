/**
 * When a reminder is due. Everything here works in the server's local time, because that is
 * the clock the user set "7:30 on weekdays" against, and takes "now" as an argument so it can
 * be tested without waiting.
 */
export type QuietHours = { enabled: boolean; start: string; end: string };

export const DEFAULT_QUIET_HOURS: QuietHours = { enabled: true, start: '22:00', end: '07:00' };

export type Schedule =
    // `lead`: the reminder goes out this many minutes before the time it is for (left out when 0).
    | { kind: 'fixed'; days: number[]; time: string; lead?: number }
    | { kind: 'once'; at: string; lead?: number }
    // A check-in a few times a day, at moments the app picks between two times of day.
    | { kind: 'loose'; perDay: number; from: string; to: string }
    // A check-in once the user has not written for this many hours.
    | { kind: 'silence'; hours: number };

/** The two kinds that are check-ins rather than reminders: no fixed time, and they back off when unanswered. */
export const isCheckIn = (kind: string) => kind === 'loose' || kind === 'silence';

export const MAX_PER_DAY = 4;
export const MAX_SILENCE_HOURS = 24 * 14;
/** After this many check-ins in a row without an answer, a character waits until the user writes. */
export const MAX_UNANSWERED = 3;
/** A check-in is never placed sooner than this after the moment it is planned. */
const LOOSE_LEAD_MS = 10 * 60_000;

/** How long before its time a one-off reminder goes out when nothing else was said. */
export const DEFAULT_LEAD_MINUTES = 15;
export const MAX_LEAD_MINUTES = 24 * 60;

/** A number of minutes to send ahead by, or null when the value is not one. */
export function leadMinutes(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const minutes = Number(value);
    return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_LEAD_MINUTES ? minutes : null;
}

/** The schedule with that lead time; check-ins have none. */
export function withLead<S extends Schedule>(schedule: S, minutes: number): S {
    if (schedule.kind !== 'fixed' && schedule.kind !== 'once') return schedule;
    const { lead: _lead, ...rest } = schedule;
    void _lead;
    return (minutes > 0 ? { ...rest, lead: minutes } : rest) as S;
}

/** The moment a reminder that is due at `due` is about: the time the user named, not the earlier time it is sent. */
export function eventTime(schedule: Schedule, due: Date): Date {
    if (schedule.kind === 'once') return new Date(schedule.at);
    return schedule.kind === 'fixed' && schedule.lead ? new Date(due.getTime() + schedule.lead * 60_000) : due;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validTime(value: unknown): value is string {
    return typeof value === 'string' && TIME.test(value);
}

function minutesOf(time: string): number {
    const match = TIME.exec(time);
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** Checks what a client sent and returns a clean schedule, or a message saying what is wrong. */
export function parseSchedule(input: { kind?: unknown; days?: unknown; time?: unknown; at?: unknown; perDay?: unknown; from?: unknown; to?: unknown; hours?: unknown; lead?: unknown }): Schedule | string {
    const lead = leadMinutes(input.lead);
    if (input.lead !== undefined && input.lead !== null && input.lead !== '' && lead === null) return `Pick how many minutes before to send it (0 to ${MAX_LEAD_MINUTES}).`;
    if (input.kind === 'once') {
        const at = typeof input.at === 'string' ? new Date(input.at) : null;
        if (!at || isNaN(at.getTime())) return 'Pick a date and time.';
        return withLead({ kind: 'once', at: at.toISOString() }, lead || 0);
    }
    if (input.kind === 'loose') {
        const perDay = Number(input.perDay);
        if (!Number.isInteger(perDay) || perDay < 1 || perDay > MAX_PER_DAY) return `Pick 1 to ${MAX_PER_DAY} check-ins a day.`;
        if (!validTime(input.from) || !validTime(input.to)) return 'Pick the hours between which to check in.';
        if (minutesOf(input.to) - minutesOf(input.from) < 60 * perDay) return 'The hours to check in between are too close together.';
        return { kind: 'loose', perDay, from: input.from, to: input.to };
    }
    if (input.kind === 'silence') {
        const hours = Number(input.hours);
        if (!Number.isFinite(hours) || hours < 1 || hours > MAX_SILENCE_HOURS) return 'Pick after how many hours of quiet to check in (1 or more).';
        return { kind: 'silence', hours: Math.round(hours * 2) / 2 };
    }
    if (input.kind !== 'fixed') return 'Unknown kind of reminder.';
    if (!validTime(input.time)) return 'Pick a time of day.';
    const days = Array.isArray(input.days)
        ? [...new Set(input.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
        : [];
    if (days.length === 0) return 'Pick at least one day.';
    return withLead({ kind: 'fixed', days, time: input.time }, lead || 0);
}

/**
 * The first moment after `after` at which the schedule fires, or null when there is none.
 *
 * For a check-in, `unanswered` is how many went out since the user last wrote: each one doubles
 * the wait, and after MAX_UNANSWERED there is no next time until the user writes. `usedAt` is
 * when the last one went out (or was let pass): that part of the day is not used twice.
 * `random` (0 to 1) picks the moment within the allowed stretch.
 */
export function nextDue(schedule: Schedule, after: Date, opts: { unanswered?: number; random?: () => number; usedAt?: Date | null } = {}): Date | null {
    const unanswered = opts.unanswered || 0;
    const random = opts.random || Math.random;
    if (schedule.kind === 'once') {
        const at = new Date(schedule.at);
        const early = new Date(at.getTime() - (schedule.lead || 0) * 60_000);
        // Less time left than the lead: it goes out at the time itself.
        return early.getTime() > after.getTime() ? early : at.getTime() > after.getTime() ? at : null;
    }
    if (schedule.kind === 'silence') {
        if (unanswered >= MAX_UNANSWERED) return null;
        // Up to a tenth later than asked, so it does not land on the dot.
        const wait = schedule.hours * 3_600_000 * 2 ** unanswered;
        const at = new Date(after.getTime() + wait * (1 + 0.1 * random()));
        at.setSeconds(0, 0);
        return at;
    }
    if (schedule.kind === 'loose') {
        if (unanswered >= MAX_UNANSWERED) return null;
        // The day's hours are cut into as many equal parts as there are check-ins, one in each.
        // Unanswered check-ins skip parts: one, then three (the wait doubles).
        const from = minutesOf(schedule.from);
        const part = (minutesOf(schedule.to) - from) / schedule.perDay;
        const earliest = after.getTime() + LOOSE_LEAD_MS;
        const used = opts.usedAt?.getTime();
        let skip = 2 ** unanswered - 1;
        for (let offset = 0; offset <= 16; offset++) {
            for (let index = 0; index < schedule.perDay; index++) {
                const at = (minutes: number) => new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, 0, Math.round(minutes), 0, 0).getTime();
                const begins = at(from + part * index);
                const start = Math.max(begins, earliest);
                const end = at(from + part * (index + 1));
                // What is left of this part must still be worth using, and a part is used once.
                if (end - start < Math.min(20, part / 2) * 60_000) continue;
                if (used !== undefined && used >= begins && used < end) continue;
                if (skip-- > 0) continue;
                const picked = new Date(start + (end - start) * random());
                picked.setSeconds(0, 0);
                return picked;
            }
        }
        return null;
    }
    const minutes = minutesOf(schedule.time);
    // Sent ahead of time: the next turn is the first whose moment of sending is still to come.
    const leadMs = (schedule.lead || 0) * 60_000;
    for (let offset = 0; offset <= 8; offset++) {
        // Built from local date parts, so a change to or from summer time keeps the wall-clock time.
        const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, Math.floor(minutes / 60), minutes % 60, 0, 0);
        if (day.getTime() - leadMs > after.getTime() && schedule.days.includes(day.getDay())) return new Date(day.getTime() - leadMs);
    }
    return null;
}

export function inQuietHours(now: Date, quiet: QuietHours): boolean {
    if (!quiet.enabled || !validTime(quiet.start) || !validTime(quiet.end)) return false;
    const start = minutesOf(quiet.start);
    const end = minutesOf(quiet.end);
    if (start === end) return false;
    const at = now.getHours() * 60 + now.getMinutes();
    // A range such as 22:00-07:00 runs past midnight.
    return start < end ? at >= start && at < end : at >= start || at < end;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "15 minutes", "1 hour", "1 hour 30 minutes". */
export function describeLead(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return [hours > 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : '', rest > 0 || hours === 0 ? `${rest} minute${rest === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ');
}

/** "every weekday at 7:30 AM", for the ledger and for the note the character is given. */
export function describeSchedule(schedule: Schedule): string {
    const ahead = (schedule.kind === 'fixed' || schedule.kind === 'once') && schedule.lead ? `, sent ${describeLead(schedule.lead)} before` : '';
    const clock = (time: string) => new Date(2000, 0, 1, Math.floor(minutesOf(time) / 60), minutesOf(time) % 60).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (schedule.kind === 'loose') {
        const often = ['', 'about once a day', 'about twice a day', 'about three times a day', 'about four times a day'][schedule.perDay] || `about ${schedule.perDay} times a day`;
        return `${often}, at some point between ${clock(schedule.from)} and ${clock(schedule.to)}`;
    }
    if (schedule.kind === 'silence') {
        return `after ${schedule.hours} hour${schedule.hours === 1 ? '' : 's'} without a message`;
    }
    if (schedule.kind === 'once') {
        return `once, on ${new Date(schedule.at).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${ahead}`;
    }
    const minutes = minutesOf(schedule.time);
    const time = new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const key = schedule.days.join('');
    const days = key === '0123456' ? 'every day'
        : key === '12345' ? 'every weekday'
            : key === '06' ? 'every weekend day'
                : `every ${schedule.days.map(d => DAY_NAMES[d]).join(', ')}`;
    return `${days} at ${time}${ahead}`;
}

export const MAX_REMINDER_TEXT = 300;

/** The text of a reminder, cleaned, or null when unusable. */
export function reminderText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.replace(/\s+/g, ' ').trim();
    return text && text.length <= MAX_REMINDER_TEXT ? text : null;
}
