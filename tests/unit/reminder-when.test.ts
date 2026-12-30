import { describe, expect, it } from 'vitest';
import { claimsReminderSet, mentionsReminder, parseWhen, plainStopRequest } from '@/lib/reminder-when';

// Monday, January 4, 2027, 10:00 in the morning.
const now = new Date(2027, 0, 4, 10, 0);
const once = (day: number, hour: number, minute = 0) => ({ kind: 'once', at: new Date(2027, 0, day, hour, minute).toISOString() });
const fixed = (days: number[], time: string) => ({ kind: 'fixed', days, time });

describe('parseWhen', () => {
    it('reads the formats the model is shown', () => {
        expect(parseWhen('every weekday 07:30', now)).toEqual(fixed([1, 2, 3, 4, 5], '07:30'));
        expect(parseWhen('every day 21:00', now)).toEqual(fixed([0, 1, 2, 3, 4, 5, 6], '21:00'));
        expect(parseWhen('every mon,wed,fri 18:00', now)).toEqual(fixed([1, 3, 5], '18:00'));
        expect(parseWhen('once 2027-01-07 15:00', now)).toEqual(once(7, 15));
    });

    it('copes with the ways a model drifts from them', () => {
        expect(parseWhen('Every weekday at 7:30 AM', now)).toEqual(fixed([1, 2, 3, 4, 5], '07:30'));
        expect(parseWhen('daily at 9pm', now)).toEqual(fixed([0, 1, 2, 3, 4, 5, 6], '21:00'));
        expect(parseWhen('every Tuesday and Thursday at 6 pm', now)).toEqual(fixed([2, 4], '18:00'));
        expect(parseWhen('weekends 10:00', now)).toEqual(fixed([0, 6], '10:00'));
        expect(parseWhen('Mondays 8am', now)).toEqual(fixed([1], '08:00'));
        expect(parseWhen('every morning at 7:00', now)).toEqual(fixed([0, 1, 2, 3, 4, 5, 6], '07:00'));
        expect(parseWhen('tomorrow 9am', now)).toEqual(once(5, 9));
        expect(parseWhen('today at 3:30pm', now)).toEqual(once(4, 15, 30));
        expect(parseWhen('tonight 20:00', now)).toEqual(once(4, 20));
        expect(parseWhen('Thursday 15:00', now)).toEqual(once(7, 15));
        expect(parseWhen('monday 9:00', now)).toEqual(once(11, 9)); // this Monday's 9:00 has passed
        expect(parseWhen('2027-01-07 at noon', now)).toEqual(once(7, 12));
        expect(parseWhen('in 2 hours', now)).toEqual(once(4, 12));
        expect(parseWhen('in 30 minutes', now)).toEqual(once(4, 10, 30));
        expect(parseWhen('in an hour', now)).toEqual(once(4, 11));
    });

    it('refuses to guess', () => {
        for (const vague of ['', 'later', 'soon', 'every weekday', 'tomorrow', 'every day 7', 'sometime next week', 'once 2027-02-30 10:00', 'every 25:00', 'once 2026-12-01 09:00', 'today 9:00', 'once 2029-01-01 09:00']) {
            expect(parseWhen(vague, now), vague).toBeNull();
        }
    });
});

describe('"tomorrow" said after midnight', () => {
    it('means the day that has already begun', () => {
        expect(parseWhen('tomorrow 08:00', new Date(2027, 0, 5, 0, 1))).toEqual(once(5, 8));
        expect(parseWhen('tomorrow 08:00', new Date(2027, 0, 5, 3, 59))).toEqual(once(5, 8));
        // By the early morning it means the next day again, and so does a time that has passed.
        expect(parseWhen('tomorrow 08:00', new Date(2027, 0, 5, 4, 0))).toEqual(once(6, 8));
        expect(parseWhen('tomorrow 01:00', new Date(2027, 0, 5, 2, 0))).toEqual(once(6, 1));
        expect(parseWhen('tomorrow 08:00', new Date(2027, 0, 4, 23, 59))).toEqual(once(5, 8));
    });
});

describe('check-ins without a clock time', () => {
    it('reads how often, or after how long', () => {
        expect(parseWhen('2 times a day', now)).toEqual({ kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        expect(parseWhen('1 times a day', now)).toEqual({ kind: 'loose', perDay: 1, from: '09:00', to: '21:00' });
        expect(parseWhen('twice a day', now)).toEqual({ kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        expect(parseWhen('once per day', now)).toEqual({ kind: 'loose', perDay: 1, from: '09:00', to: '21:00' });
        expect(parseWhen('after 6 hours quiet', now)).toEqual({ kind: 'silence', hours: 6 });
        expect(parseWhen('after 2 days of silence', now)).toEqual({ kind: 'silence', hours: 48 });
        expect(parseWhen('9 times a day', now)).toBeNull();
    });

    it('leaves the timed forms alone', () => {
        expect(parseWhen('every day 07:30', now)).toEqual(fixed([0, 1, 2, 3, 4, 5, 6], '07:30'));
        expect(parseWhen('in 2 hours', now)).toEqual(once(4, 12));
    });
});

describe('inputs found in review', () => {
    it('takes a short day name as one day, a plural as every week', () => {
        expect(parseWhen('thurs 14:30', now)).toEqual(once(7, 14, 30));
        expect(parseWhen('tues 3pm', now)).toEqual(once(5, 15));
        expect(parseWhen('mondays 9am', now)).toEqual(fixed([1], '09:00'));
    });

    it('refuses what it cannot hold rather than rounding it into something else', () => {
        expect(parseWhen('every other day 08:00', now)).toBeNull();
        expect(parseWhen('after 2.25 hours quiet', now)).toBeNull();
        expect(parseWhen('3 every day', now)).toBeNull();
        expect(parseWhen('after 1.5 hours quiet', now)).toEqual({ kind: 'silence', hours: 1.5 });
    });
});

describe('plainStopRequest', () => {
    it('finds what a plain request names', () => {
        expect(plainStopRequest('Stop reminding me about the stretches, I have got that covered now.')).toBe('the stretches');
        expect(plainStopRequest('Please cancel the stretching reminder.')).toBe('stretching');
        expect(plainStopRequest('No more water reminders please.')).toBe('water');
        expect(plainStopRequest('Ugh, do not remind me. Work was awful.')).toBeNull();
        expect(plainStopRequest('Remind me to stop at the store at 5pm')).toBeNull();
    });
});

describe('mentionsReminder', () => {
    it('notices a request or a promise', () => {
        expect(mentionsReminder('Remind me to do squats at 7:30', '')).toBe(true);
        expect(mentionsReminder('Can you check in with me after the interview?', '')).toBe(true);
        expect(mentionsReminder('text me in two hours', '')).toBe(true);
        expect(mentionsReminder("Don't let me forget the vitamins", '')).toBe(true);
        expect(mentionsReminder('stop reminding me about squats', '')).toBe(true);
        expect(mentionsReminder('Dentist tomorrow, ugh.', "I'll check in on you afterwards.")).toBe(true);
        expect(mentionsReminder('ok', "I'll text you at nine.")).toBe(true);
    });

    it('leaves ordinary talk alone', () => {
        expect(mentionsReminder('I had such a long day at work.', 'Come here. Tell me about it.')).toBe(false);
        expect(mentionsReminder('Do you remember what we talked about yesterday?', 'Of course I remember.')).toBe(false);
    });
});

describe('claimsReminderSet', () => {
    it('recognises a reply that says a reminder was set', () => {
        for (const reply of [
            "I've set a reminder for tonight at 7 PM for dinner.",
            "Hey Matt, I've got that set for you - reminder for 2 PM this afternoon.",
            'Sure, I have scheduled a reminder for tomorrow at nine.',
            'Your reminder is set for 2 PM.',
            'I set a reminder for you.',
        ]) expect(claimsReminderSet(reply), reply).toBe(true);
    });

    it('does not take a question, an offer or an action for it', () => {
        for (const reply of [
            'Do you want me to set a reminder for that?',
            'I can set a reminder if you like.',
            "I'll remind you. What time?",
            '*I set a reminder on my phone* What were you saying?',
            'Should I set it to alert you on your phone as well?',
        ]) expect(claimsReminderSet(reply), reply).toBe(false);
    });
});

describe('asking for notice', () => {
    it('is a request worth checking, and "in an hour" counts from now', async () => {
        const { isRelative } = await import('@/lib/reminder-when');
        expect(mentionsReminder('I have a haircut tomorrow at 10, give me an hour of notice', 'Nine it is.')).toBe(true);
        expect(mentionsReminder('Give me a heads-up before the call at 3', 'Sure.')).toBe(true);
        for (const when of ['in 2 hours', 'in an hour', 'today in 30 minutes']) expect(isRelative(when), when).toBe(true);
        for (const when of ['today 15:00', 'every day 07:30', 'thursday 14:30']) expect(isRelative(when), when).toBe(false);
    });
});
