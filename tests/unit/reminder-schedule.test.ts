import { describe, expect, it } from 'vitest';
import { describeLead, describeSchedule, eventTime, inQuietHours, nextDue, parseSchedule, reminderText, withLead } from '@/lib/reminder-schedule';

// January 4, 2027 is a Monday. Dates are built from local parts, like the code under test.
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute);
const weekdays = { kind: 'fixed' as const, days: [1, 2, 3, 4, 5], time: '07:30' };

describe('nextDue', () => {
    it('is later the same day when the time has not come yet', () => {
        expect(nextDue(weekdays, at(4, 6))).toEqual(at(4, 7, 30));
    });

    it('moves to the next day once the time has passed, and never returns the moment itself', () => {
        expect(nextDue(weekdays, at(4, 7, 30))).toEqual(at(5, 7, 30));
        expect(nextDue(weekdays, at(4, 9))).toEqual(at(5, 7, 30));
    });

    it('skips days that are not chosen', () => {
        expect(nextDue(weekdays, at(8, 8))).toEqual(at(11, 7, 30)); // Friday morning -> Monday
        expect(nextDue({ kind: 'fixed', days: [0], time: '20:00' }, at(10, 20))).toEqual(at(17, 20)); // only Sundays
    });

    it('fires a one-off once', () => {
        const once = { kind: 'once' as const, at: at(6, 15).toISOString() };
        expect(nextDue(once, at(4, 9))).toEqual(at(6, 15));
        expect(nextDue(once, at(6, 15))).toBeNull();
    });
});

describe('inQuietHours', () => {
    const night = { enabled: true, start: '22:00', end: '07:00' };

    it('covers a range that runs past midnight', () => {
        expect(inQuietHours(at(4, 23), night)).toBe(true);
        expect(inQuietHours(at(4, 6, 59), night)).toBe(true);
        expect(inQuietHours(at(4, 7), night)).toBe(false);
        expect(inQuietHours(at(4, 21, 59), night)).toBe(false);
    });

    it('covers a range inside one day, and nothing when off or empty', () => {
        const nap = { enabled: true, start: '13:00', end: '14:00' };
        expect(inQuietHours(at(4, 13, 30), nap)).toBe(true);
        expect(inQuietHours(at(4, 14), nap)).toBe(false);
        expect(inQuietHours(at(4, 23), { ...night, enabled: false })).toBe(false);
        expect(inQuietHours(at(4, 23), { enabled: true, start: '08:00', end: '08:00' })).toBe(false);
    });
});

describe('what a client may send', () => {
    it('accepts a clean schedule and tidies the days', () => {
        expect(parseSchedule({ kind: 'fixed', days: [5, 1, 1, 9, 'x'], time: '07:30' })).toEqual({ kind: 'fixed', days: [1, 5], time: '07:30' });
        expect(parseSchedule({ kind: 'once', at: at(6, 15).toISOString() })).toEqual({ kind: 'once', at: at(6, 15).toISOString() });
    });

    it('says what is wrong otherwise', () => {
        expect(parseSchedule({ kind: 'fixed', days: [], time: '07:30' })).toBe('Pick at least one day.');
        expect(parseSchedule({ kind: 'fixed', days: [1], time: '25:00' })).toBe('Pick a time of day.');
        expect(parseSchedule({ kind: 'once', at: 'soon' })).toBe('Pick a date and time.');
        expect(typeof parseSchedule({ kind: 'loose' })).toBe('string');
    });

    it('cleans the text and refuses none or too much', () => {
        expect(reminderText('  do   your\nsquats ')).toBe('do your squats');
        expect(reminderText('   ')).toBeNull();
        expect(reminderText('x'.repeat(301))).toBeNull();
        expect(reminderText(5)).toBeNull();
    });
});

describe('describeSchedule', () => {
    it('reads naturally', () => {
        expect(describeSchedule(weekdays)).toBe('every weekday at 7:30 AM');
        expect(describeSchedule({ kind: 'fixed', days: [0, 1, 2, 3, 4, 5, 6], time: '21:00' })).toBe('every day at 9:00 PM');
        expect(describeSchedule({ kind: 'fixed', days: [2, 4], time: '12:05' })).toBe('every Tuesday, Thursday at 12:05 PM');
    });
});

describe('check-ins', () => {
    const twice = { kind: 'loose' as const, perDay: 2, from: '09:00', to: '21:00' };
    const quiet = { kind: 'silence' as const, hours: 6 };

    it('places a check-in in the next part of the day, at the point the dice pick', () => {
        expect(nextDue(twice, at(4, 8), { random: () => 0 })).toEqual(at(4, 9));
        expect(nextDue(twice, at(4, 8), { random: () => 0.5 })).toEqual(at(4, 12));
        // Too little is left of the morning part: the afternoon one.
        expect(nextDue(twice, at(4, 14, 50), { random: () => 0 })).toEqual(at(4, 15));
        expect(nextDue(twice, at(4, 20, 55), { random: () => 0 })).toEqual(at(5, 9));
    });

    it('uses a part of the day once', () => {
        expect(nextDue(twice, at(4, 10), { random: () => 0, usedAt: at(4, 10) })).toEqual(at(4, 15));
        expect(nextDue(twice, at(4, 10), { random: () => 0 })).toEqual(at(4, 10, 10));
    });

    it('skips one part, then three, when check-ins go unanswered, and then stops', () => {
        const sent = { random: () => 0, usedAt: at(4, 10) };
        expect(nextDue(twice, at(4, 10), { ...sent, unanswered: 1 })).toEqual(at(5, 9));
        expect(nextDue(twice, at(4, 10), { ...sent, unanswered: 2 })).toEqual(at(6, 9));
        expect(nextDue(twice, at(4, 10), { ...sent, unanswered: 3 })).toBeNull();
    });

    it('waits the hours asked, doubling when unanswered', () => {
        expect(nextDue(quiet, at(4, 10), { random: () => 0 })).toEqual(at(4, 16));
        expect(nextDue(quiet, at(4, 10), { random: () => 1 })).toEqual(at(4, 16, 36));
        expect(nextDue(quiet, at(4, 10), { random: () => 0, unanswered: 1 })).toEqual(at(4, 22));
        expect(nextDue(quiet, at(4, 10), { random: () => 0, unanswered: 2 })).toEqual(at(5, 10));
        expect(nextDue(quiet, at(4, 10), { unanswered: 3 })).toBeNull();
    });

    it('describes and checks them', () => {
        expect(describeSchedule(twice)).toBe('about twice a day, at some point between 9:00 AM and 9:00 PM');
        expect(describeSchedule(quiet)).toBe('after 6 hours without a message');
        expect(parseSchedule({ kind: 'loose', perDay: 2, from: '09:00', to: '21:00' })).toEqual(twice);
        expect(parseSchedule({ kind: 'silence', hours: 6 })).toEqual(quiet);
        expect(typeof parseSchedule({ kind: 'loose', perDay: 0, from: '09:00', to: '21:00' })).toBe('string');
        expect(typeof parseSchedule({ kind: 'silence', hours: 1000 })).toBe('string');
    });
});

describe('a reminder sent ahead of its time', () => {
    const dinner = { kind: 'once' as const, at: at(4, 19).toISOString(), lead: 15 };

    it('goes out that many minutes before, once', () => {
        expect(nextDue(dinner, at(4, 10))).toEqual(at(4, 18, 45));
        expect(eventTime(dinner, at(4, 18, 45))).toEqual(at(4, 19));
    });

    it('goes out at the time itself when less than that is left', () => {
        expect(nextDue(dinner, at(4, 18, 50))).toEqual(at(4, 19));
        expect(nextDue(dinner, at(4, 19))).toBeNull();
    });

    it('moves a repeating reminder forward and never sends the same turn twice', () => {
        const squats = { ...weekdays, lead: 15 };
        expect(nextDue(squats, at(4, 6))).toEqual(at(4, 7, 15));
        // Sent at 7:15 (or a minute late): the next one is tomorrow's, not today's 7:30.
        expect(nextDue(squats, at(4, 7, 15))).toEqual(at(5, 7, 15));
        expect(nextDue(squats, at(4, 7, 16))).toEqual(at(5, 7, 15));
        expect(eventTime(squats, at(5, 7, 15))).toEqual(at(5, 7, 30));
        // A lead that reaches back over midnight.
        expect(nextDue({ kind: 'fixed', days: [1], time: '00:10', lead: 30 }, at(3, 12))).toEqual(at(3, 23, 40));
    });

    it('is described, and left out when there is none', () => {
        expect(describeSchedule(dinner)).toBe('once, on Monday, January 4 at 7:00 PM, sent 15 minutes before');
        expect(describeSchedule({ ...weekdays, lead: 90 })).toBe('every weekday at 7:30 AM, sent 1 hour 30 minutes before');
        expect(describeLead(60)).toBe('1 hour');
        expect(withLead(dinner, 0)).toEqual({ kind: 'once', at: dinner.at });
        expect(withLead({ kind: 'silence', hours: 6 }, 15)).toEqual({ kind: 'silence', hours: 6 });
    });

    it('is checked when it comes from a client', () => {
        expect(parseSchedule({ kind: 'once', at: dinner.at, lead: 30 })).toEqual({ ...dinner, lead: 30 });
        expect(parseSchedule({ kind: 'once', at: dinner.at, lead: 0 })).toEqual({ kind: 'once', at: dinner.at });
        expect(parseSchedule({ kind: 'fixed', days: [1], time: '07:30' })).toEqual({ kind: 'fixed', days: [1], time: '07:30' });
        for (const lead of [-5, 1.5, 100000, 'soon']) expect(typeof parseSchedule({ kind: 'once', at: dinner.at, lead })).toBe('string');
    });
});
