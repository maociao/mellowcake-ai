/**
 * When a reminder is due. Everything here works in the server's local time, because that is
 * the clock the user set "7:30 on weekdays" against, and takes "now" as an argument so it can
 * be tested without waiting.
 */
export type QuietHours = { enabled: boolean; start: string; end: string };

export const DEFAULT_QUIET_HOURS: QuietHours = { enabled: true, start: '22:00', end: '07:00' };

export type Schedule =
    | { kind: 'fixed'; days: number[]; time: string }
    | { kind: 'once'; at: string };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validTime(value: unknown): value is string {
    return typeof value === 'string' && TIME.test(value);
}

function minutesOf(time: string): number {
    const match = TIME.exec(time);
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** Checks what a client sent and returns a clean schedule, or a message saying what is wrong. */
export function parseSchedule(input: { kind?: unknown; days?: unknown; time?: unknown; at?: unknown }): Schedule | string {
    if (input.kind === 'once') {
        const at = typeof input.at === 'string' ? new Date(input.at) : null;
        if (!at || isNaN(at.getTime())) return 'Pick a date and time.';
        return { kind: 'once', at: at.toISOString() };
    }
    if (input.kind !== 'fixed') return 'Unknown kind of reminder.';
    if (!validTime(input.time)) return 'Pick a time of day.';
    const days = Array.isArray(input.days)
        ? [...new Set(input.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
        : [];
    if (days.length === 0) return 'Pick at least one day.';
    return { kind: 'fixed', days, time: input.time };
}

/** The first moment after `after` at which the schedule fires, or null when there is none. */
export function nextDue(schedule: Schedule, after: Date): Date | null {
    if (schedule.kind === 'once') {
        const at = new Date(schedule.at);
        return at.getTime() > after.getTime() ? at : null;
    }
    const minutes = minutesOf(schedule.time);
    for (let offset = 0; offset <= 7; offset++) {
        // Built from local date parts, so a change to or from summer time keeps the wall-clock time.
        const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, Math.floor(minutes / 60), minutes % 60, 0, 0);
        if (day.getTime() > after.getTime() && schedule.days.includes(day.getDay())) return day;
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

/** "every weekday at 7:30 AM", for the ledger and for the note the character is given. */
export function describeSchedule(schedule: Schedule): string {
    if (schedule.kind === 'once') {
        return `once, on ${new Date(schedule.at).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
    }
    const minutes = minutesOf(schedule.time);
    const time = new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const key = schedule.days.join('');
    const days = key === '0123456' ? 'every day'
        : key === '12345' ? 'every weekday'
            : key === '06' ? 'every weekend day'
                : `every ${schedule.days.map(d => DAY_NAMES[d]).join(', ')}`;
    return `${days} at ${time}`;
}

export const MAX_REMINDER_TEXT = 300;

/** The text of a reminder, cleaned, or null when unusable. */
export function reminderText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.replace(/\s+/g, ' ').trim();
    return text && text.length <= MAX_REMINDER_TEXT ? text : null;
}
