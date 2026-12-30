import { describe, expect, it } from 'vitest';
import { describeSchedule, inQuietHours, nextDue, parseSchedule, reminderText } from '@/lib/reminder-schedule';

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
