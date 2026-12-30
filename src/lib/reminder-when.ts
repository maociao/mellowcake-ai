/**
 * Reminders set in a chat. The chat model is not asked to write anything special in its reply
 * (it forgets to, in character); instead, when a turn looks like it was about a reminder, the
 * server asks the model a separate question with a fixed answer format (see
 * reminderService.detect). These helpers decide when to ask and read the "when" it answers.
 */
import type { Schedule } from './reminder-schedule';

const ASKED = /\bremind(?:er|ers|ing)?\b|\bcheck[- ]?in\b|\bcheck (?:on|up on|in on|with) me\b|\b(?:text|message|ping|nudge|wake|call|write) me\b|\bdon'?t let me forget\b|\bmake sure i\b|\bhold me (?:to|accountable)\b/i;
const PROMISED = /\bremind(?:er|ers|ing)?\b|\bi(?:'ll| will| am going to|'m going to) (?:check(?: in| on| up)?|text|message|ping|nudge|wake|ask you|make sure)\b/i;

/** Whether a turn is worth the extra question: the user asked for something, or the reply promised it. */
export function mentionsReminder(userText: string, reply: string): boolean {
    return ASKED.test(userText || '') || PROMISED.test(reply || '');
}

/**
 * What a plainly worded request names: "stop reminding me about the stretches" gives "the stretches".
 * Used when the model, swayed by a reply that argues back, does not report the request itself.
 */
export function plainStopRequest(userText: string): string | null {
    const text = (userText || '').replace(/\s+/g, ' ');
    const found = text.match(/\b(?:stop|quit) reminding me (?:about|of|to) ([^.,;!?]{3,60})/i)
        || text.match(/\b(?:cancel|drop|stop|delete|remove|turn off) (?:the|my|that|those) ([^.,;!?]{3,40}?) reminders?\b/i)
        || text.match(/\bno more ([^.,;!?]{3,40}?) reminders?\b/i);
    return found ? found[1].trim() : null;
}

/** Until this hour of the night, "tomorrow" is taken to mean the coming morning. */
const LATE_NIGHT_UNTIL = 4;

const DAY_WORDS: Record<string, number> = {
    sun: 0, sunday: 0, sundays: 0, mon: 1, monday: 1, mondays: 1, tue: 2, tues: 2, tuesday: 2, tuesdays: 2,
    wed: 3, weds: 3, wednesday: 3, wednesdays: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4,
    fri: 5, friday: 5, fridays: 5, sat: 6, saturday: 6, saturdays: 6,
};

/** "07:30", "7:30am", "7 pm", "noon" -> minutes after midnight. A bare "7" is too vague. */
function findTime(text: string): { minutes: number; rest: string } | null {
    const named = /\b(noon|midday|midnight)\b/.exec(text);
    if (named) return { minutes: named[1] === 'midnight' ? 0 : 12 * 60, rest: text.replace(named[0], ' ') };
    const match = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?![\d-])/g;
    for (let m = match.exec(text); m; m = match.exec(text)) {
        const half = m[3]?.replace(/\./g, '');
        if (m[2] === undefined && !half) continue;
        let hour = Number(m[1]);
        const minute = Number(m[2] || 0);
        if (half) {
            if (hour < 1 || hour > 12) continue;
            hour = (hour % 12) + (half === 'pm' ? 12 : 0);
        }
        if (hour > 23 || minute > 59) continue;
        return { minutes: hour * 60 + minute, rest: text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length) };
    }
    return null;
}

const pad = (n: number) => String(n).padStart(2, '0');
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * Reads the "when" part of a tag: "every weekday 07:30", "every mon,wed 6pm", "daily 21:00",
 * "once 2027-01-07 15:00", "tomorrow 9am", "thursday 15:00", "in 2 hours".
 * Returns null when no clear time can be made of it; a reminder is never guessed.
 */
export function parseWhen(input: string, now: Date): Schedule | null {
    const text = (input || '').toLowerCase().replace(/[,;/&]+/g, ' ').replace(/\band\b|\bat\b|\bon\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;

    // A stretch of time from now.
    const span = /\bin (\d{1,3}|an?) ?(minutes?|mins?|hours?|hrs?|days?)\b/.exec(text);
    if (span) {
        const count = /^an?$/.test(span[1]) ? 1 : Number(span[1]);
        const unit = span[2].startsWith('m') ? 60_000 : span[2].startsWith('h') ? 3_600_000 : 86_400_000;
        if (count < 1) return null;
        const at = new Date(now.getTime() + count * unit);
        at.setSeconds(0, 0);
        return { kind: 'once', at: at.toISOString() };
    }

    const date = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(text);
    const time = findTime(date ? text.replace(date[0], ' ') : text);
    if (!time) return null;
    const hours = Math.floor(time.minutes / 60);
    const mins = time.minutes % 60;
    const words = time.rest.split(' ').filter(Boolean);

    const repeating = words.some(w => ['every', 'each', 'daily', 'weekdays', 'weekends', 'everyday', 'nightly'].includes(w) || /s$/.test(w) && w in DAY_WORDS);
    if (repeating && !date) {
        const days = new Set<number>();
        for (const word of words) {
            if (['day', 'daily', 'everyday', 'night', 'nightly', 'morning', 'evening'].includes(word)) [0, 1, 2, 3, 4, 5, 6].forEach(d => days.add(d));
            else if (word === 'weekday' || word === 'weekdays') [1, 2, 3, 4, 5].forEach(d => days.add(d));
            else if (word === 'weekend' || word === 'weekends') [0, 6].forEach(d => days.add(d));
            else if (word in DAY_WORDS) days.add(DAY_WORDS[word]);
        }
        if (days.size === 0) return null;
        return { kind: 'fixed', days: [...days].sort(), time: `${pad(hours)}:${pad(mins)}` };
    }

    // A single time.
    let at: Date | null = null;
    if (date) {
        at = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), hours, mins, 0, 0);
        if (at.getMonth() !== Number(date[2]) - 1) return null; // no such day, e.g. February 30
    } else {
        const named = words.find(w => w in DAY_WORDS);
        const base = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hours, mins, 0, 0);
        if (words.includes('tomorrow')) {
            // Said after midnight, before going to bed, "tomorrow morning" means the day that has
            // already begun, not the one after it.
            const stillUp = now.getHours() < LATE_NIGHT_UNTIL && base(0).getTime() > now.getTime();
            at = base(stillUp ? 0 : 1);
        }
        else if (named !== undefined) {
            for (let offset = 0; offset <= 7 && !at; offset++) {
                const day = base(offset);
                if (day.getDay() === DAY_WORDS[named] && day.getTime() > now.getTime()) at = day;
            }
        } else if (words.includes('today') || words.includes('tonight') || words.includes('once') || words.length === 0 || words.every(w => ['later', 'this', 'morning', 'afternoon', 'evening'].includes(w))) {
            at = base(0);
        }
    }
    if (!at || isNaN(at.getTime()) || at.getTime() <= now.getTime() || at.getTime() - now.getTime() > YEAR_MS) return null;
    return { kind: 'once', at: at.toISOString() };
}
