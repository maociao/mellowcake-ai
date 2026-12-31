import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { chatMessages, chatSessions, personas, reminders } from '@/lib/db/schema';
import { POST as chat } from '@/app/api/chat/route';
import { POST as regenerate } from '@/app/api/chat/regenerate/route';
import { GET as getChat } from '@/app/api/chats/[id]/route';
import { DELETE as deleteReminder, PUT as updateReminder } from '@/app/api/reminders/[id]/route';
import { llmService } from '@/services/llm-service';
import { reminderService } from '@/services/reminder-service';
import { addCharacter, params, request } from '../helpers/fixtures';

// Monday, January 4, 2027, 10:00.
const now = new Date(2027, 0, 4, 10, 0);
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function newChat(canReachOut = true) {
    const character = await addCharacter('Zoe', { description: 'd', personality: 'p', canReachOut });
    const [persona] = await db.insert(personas).values({ name: 'Matt' } as typeof personas.$inferInsert).returning();
    const [session] = await db.insert(chatSessions).values({ characterId: character.id, personaId: persona.id }).returning();
    return { character, persona, session };
}

/**
 * The chat model writes `reply`; asked afterwards what was agreed, it answers `found`.
 * Returns the prompts of the replies and the questions it was asked.
 */
function chatModel(reply: string, found: { set?: { when: string; what: string; notify?: string }[]; checkins?: { how: string; what: string }[]; untimed?: string[]; stop?: string[] } = {}) {
    const prompts: string[] = [];
    const questions: string[] = [];
    vi.spyOn(llmService, 'chatStream').mockImplementation(async function* (_model, messages) {
        prompts.push(messages.map(m => m.content).join('\n'));
        yield reply;
    });
    vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages) => {
        questions.push(messages.map(m => m.content).join('\n'));
        return JSON.stringify({ set: [], checkins: [], untimed: [], stop: [], ...found });
    });
    return { prompts, questions };
}

const say = async (sessionId: number, personaId: number, content: string) =>
    (await chat(request('/api/chat', 'POST', { sessionId, personaId, content, stream: false }))).json();
const ledger = (characterId: number) => db.select().from(reminders).where(eq(reminders.characterId, characterId));

describe('setting a reminder by asking in a chat', () => {
    it('adds it to the ledger and notes it under the message', async () => {
        const { character, persona, session } = await newChat();
        const { prompts } = chatModel('Consider it done.', { set: [{ when: 'every weekday 07:30', what: 'do your squats' }] });

        const data = await say(session.id, persona.id, 'Remind me to do squats every weekday morning at 7:30');

        expect(prompts[0]).toContain('[Reminders]');
        expect(prompts[0]).toContain('Zoe keeps no reminders for Matt yet.');
        expect(data.assistantMessage.content).toBe('Consider it done.');

        const [row] = await ledger(character.id);
        expect(row).toMatchObject({ personaId: persona.id, kind: 'fixed', text: 'do your squats', days: '[1,2,3,4,5]', time: '07:30', createdBy: 'chat', enabled: true, sourceMessageId: data.assistantMessage.id });
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 5, 7, 30));
        const note = { messageId: data.assistantMessage.id, action: 'set', reminderId: row.id, text: 'do your squats', when: 'every weekday at 7:30 AM' };
        expect(data.reminderNotes).toEqual([note]);

        // The note is still there when the chat is opened again, and the next prompt lists the reminder.
        expect((await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json()).reminderNotes).toEqual([note]);
        const later = chatModel('Yes, squats.');
        await say(session.id, persona.id, 'What do you remind me of?');
        expect(later.prompts.at(-1)).toContain('- do your squats (every weekday at 7:30 AM)');

        // Undo is deleting it.
        await deleteReminder(request(`/api/reminders/${row.id}`, 'DELETE'), params(row.id));
        expect((await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json()).reminderNotes).toEqual([]);
    });

    it('sets a one-off from a relative time', async () => {
        const { character, persona, session } = await newChat();
        chatModel('I will check in and ask you how it went.', { set: [{ when: 'tomorrow 3pm', what: 'ask how the dentist went' }] });
        const data = await say(session.id, persona.id, 'Dentist tomorrow at 2, ugh.');
        const [row] = await ledger(character.id);
        expect(row).toMatchObject({ kind: 'once', text: 'ask how the dentist went' });
        expect(new Date(row.at!)).toEqual(new Date(2027, 0, 5, 15, 0));
        expect(data.reminderNotes[0].action).toBe('set');
    });

    it('sets nothing when no time was given, and says so', async () => {
        const { character, persona, session } = await newChat();
        chatModel('Sure, I will remind you!', { untimed: ['call mum'] });
        const data = await say(session.id, persona.id, 'Remind me to call mum.');
        expect(await ledger(character.id)).toEqual([]);
        expect(data.reminderNotes).toEqual([{ messageId: data.assistantMessage.id, action: 'untimed', text: 'call mum', when: '' }]);
    });

    it('ignores a request without a time that this message did not make', async () => {
        const { persona, session } = await newChat();
        chatModel('Fine, I will stop.', { untimed: ['call mum'] });
        const data = await say(session.id, persona.id, 'Stop reminding me about that.');
        expect(data.reminderNotes).toEqual([]);
    });

    it('sets up a check-in when asked how often or after how long', async () => {
        const { character, persona, session } = await newChat();
        chatModel('Of course I will check in on you.', { checkins: [{ how: '2 times a day', what: 'see how you are doing' }], untimed: ['check in on me'] });
        const first = await say(session.id, persona.id, 'Check in on me once or twice a day, would you?');
        expect(first.reminderNotes).toMatchObject([{ action: 'set', text: 'see how you are doing', when: 'about twice a day, at some point between 9:00 AM and 9:00 PM' }]);

        chatModel('I will check on you.', { checkins: [{ how: 'after 6 hours quiet', what: 'check on you' }, { how: 'whenever', what: 'ignored' }] });
        const second = await say(session.id, persona.id, 'If you have not heard from me in 6 hours, check on me.');
        expect(second.reminderNotes).toMatchObject([{ action: 'set', when: 'after 6 hours without a message' }]);

        const rows = await ledger(character.id);
        expect(rows.map(row => row.kind)).toEqual(['loose', 'silence']);
        expect(rows[0]).toMatchObject({ perDay: 2, time: '09:00', until: '21:00', createdBy: 'chat' });
        expect(rows[1].hours).toBe(6);
        expect(rows.every(row => row.nextDueAt)).toBe(true);
    });

    it('sets nothing when the time cannot be read, and says so', async () => {
        const { character, persona, session } = await newChat();
        chatModel('Sure!', { set: [{ when: 'sometime soon', what: 'call mum' }] });
        const data = await say(session.id, persona.id, 'Remind me to call mum soon.');
        expect(await ledger(character.id)).toEqual([]);
        expect(data.reminderNotes).toEqual([{ messageId: data.assistantMessage.id, action: 'unclear', text: 'call mum', when: 'sometime soon' }]);
    });

    it('does not add the same reminder twice', async () => {
        const { character, persona, session } = await newChat();
        chatModel('Done.', { set: [{ when: 'every day 21:00', what: 'Take your vitamins' }] });
        await say(session.id, persona.id, 'Remind me to take vitamins at 9pm daily');
        chatModel('Already on it.', { set: [{ when: 'daily at 9pm', what: 'take your vitamins!' }] });
        const data = await say(session.id, persona.id, 'You will remind me about the vitamins, right?');
        expect(await ledger(character.id)).toHaveLength(1);
        expect(data.reminderNotes).toEqual([]);
    });

    it('is not offered, and not acted on, for a character that may not write first', async () => {
        const { character, persona, session } = await newChat(false);
        const { prompts, questions } = chatModel('Ok.', { set: [{ when: 'every day 07:30', what: 'squats' }] });
        await say(session.id, persona.id, 'Remind me to do squats at 7:30');
        expect(prompts[0]).not.toContain('[Reminders]');
        expect(questions).toEqual([]);
        expect(await ledger(character.id)).toEqual([]);
    });

    it('works during a voice call, and the spoken reply does not wait for it', async () => {
        const { character, persona, session } = await newChat();
        const { prompts, questions } = chatModel('Sure, today at two for the squats.', { set: [{ when: 'today 14:00', what: 'do your squats' }] });

        const res = await chat(request('/api/chat', 'POST', { sessionId: session.id, personaId: persona.id, content: 'Remind me to do my squats this afternoon around two', callMode: true }));
        const events = (await res.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));

        expect(prompts[0]).toContain('[Reminders]');
        expect(prompts[0]).toContain('says the day and the time back');
        expect(questions).toHaveLength(1);
        const [row] = await ledger(character.id);
        expect(row).toMatchObject({ kind: 'once', text: 'do your squats', createdBy: 'chat' });
        expect(new Date(row.at!)).toEqual(new Date(2027, 0, 4, 14, 0));

        // The reply is handed over first; the note follows in its own event.
        const types = events.map(event => event.type);
        expect(types.indexOf('done')).toBeGreaterThan(-1);
        expect(types.indexOf('reminders')).toBeGreaterThan(types.indexOf('done'));
        const done = events.find(event => event.type === 'done');
        expect(done.reminderNotes).toEqual([]);
        expect(events.find(event => event.type === 'reminders').reminderNotes).toMatchObject([{ messageId: done.assistantMessage.id, action: 'set', reminderId: row.id, text: 'do your squats' }]);
        // Opening the chat after the call shows it under the message.
        expect((await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json()).reminderNotes).toMatchObject([{ action: 'set', reminderId: row.id }]);
    });

    it('sends no extra event in a call when nothing was asked for', async () => {
        const { persona, session } = await newChat();
        chatModel('Not much, you?');
        const res = await chat(request('/api/chat', 'POST', { sessionId: session.id, personaId: persona.id, content: 'What are you up to?', callMode: true }));
        const types = (await res.text()).split('\n').filter(Boolean).map(line => JSON.parse(line).type);
        expect(types.at(-1)).toBe('done');
        expect(types).not.toContain('reminders');
    });
});

describe('how long before a reminder set in a chat is sent', () => {
    const set = async (userText: string, reply: string, item: { when: string; what: string; notify?: string }) => {
        const { character, persona, session } = await newChat();
        chatModel(reply, { set: [item] });
        const data = await say(session.id, persona.id, userText);
        return { row: (await ledger(character.id))[0], note: data.reminderNotes[0] };
    };

    it('is 15 minutes for something at a set time', async () => {
        const { row, note } = await set('Remind me about dinner tonight at 7', 'Dinner at seven, got it.', { when: 'today 19:00', what: 'dinner', notify: '' });
        expect(row).toMatchObject({ kind: 'once', leadMinutes: 15 });
        expect(new Date(row.at!)).toEqual(new Date(2027, 0, 4, 19, 0));
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 4, 18, 45));
        expect(note.when).toBe('once, on Monday, January 4 at 7:00 PM, sent 15 minutes before');
    });

    it('is what the user said', async () => {
        const { row } = await set('Remind me half an hour before dinner tonight at 7', 'Half an hour before seven, done.', { when: 'today 19:00', what: 'dinner', notify: 'today 18:30' });
        expect(row.leadMinutes).toBe(30);
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 4, 18, 30));
    });

    it('is nothing when the user wants it on the dot', async () => {
        const { row } = await set('Remind me about dinner tonight at 7 sharp, not early', 'Seven sharp.', { when: 'today 19:00', what: 'dinner', notify: '' });
        expect(row.leadMinutes).toBeNull();
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 4, 19, 0));
    });

    it('is not a notice the model came up with on its own', async () => {
        const { row } = await set('Remind me about dinner tonight at 7', 'Dinner at seven, got it.', { when: 'today 19:00', what: 'dinner', notify: 'today 18:15' });
        expect(row.leadMinutes).toBe(15);
    });

    it('is not added on top when the model has already worked out the earlier time', async () => {
        // Measured: "give me an hour of notice" for a haircut at 10 comes back as 9:00 with nothing in "notify".
        const { row } = await set('I have a haircut tomorrow at 10, give me an hour of notice', 'Nine it is.', { when: 'tomorrow 09:00', what: 'haircut at 10', notify: '' });
        expect(row.leadMinutes).toBeNull();
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 5, 9, 0));
    });

    it('is still 15 minutes when "before" was said about something else', async () => {
        // Happened: the reply ended with "I'll be here if you want to talk before 2 PM" and the reminder got no lead.
        const { row } = await set('Remind me about the photo at 2 PM today', 'Two o\'clock, noted. I am around if you want to talk before then.', { when: 'today 14:00', what: 'photo', notify: '' });
        expect(row.leadMinutes).toBe(15);
        expect(new Date(row.nextDueAt!)).toEqual(new Date(2027, 0, 4, 13, 45));
    });

    it('knows a request for notice from a passing "before", "early" or "notice"', async () => {
        const { askedForNotice } = await import('@/services/reminder-service');
        for (const said of ['remind me half an hour before dinner', 'give me an hour of notice', "an hour's notice please", 'ten minutes early', '15 min ahead', 'a heads-up would be nice', 'tell me the day before', 'a little early is fine', 'let me know in advance']) {
            expect(askedForNotice(said), said).toBe(true);
        }
        for (const said of ['talk to me before 2 PM', 'I got up early today', 'I notice you are quiet', 'like before', 'go ahead', 'fair warning: I bite', 'the meeting is at 2']) {
            expect(askedForNotice(said), said).toBe(false);
        }
    });

    it('changes the reminder that is there when asked again with a different notice', async () => {
        const { character, persona, session } = await newChat();
        chatModel('Dinner at seven, got it.', { set: [{ when: 'today 19:00', what: 'dinner', notify: '' }] });
        await say(session.id, persona.id, 'Remind me about dinner tonight at 7');
        chatModel('Half an hour before, then.', { set: [{ when: 'today 19:00', what: 'dinner', notify: 'today 18:30' }] });
        const data = await say(session.id, persona.id, 'Actually remind me half an hour before dinner at 7');
        const rows = await ledger(character.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].leadMinutes).toBe(30);
        expect(new Date(rows[0].nextDueAt!)).toEqual(new Date(2027, 0, 4, 18, 30));
        expect(data.reminderNotes).toMatchObject([{ action: 'set', reminderId: rows[0].id }]);
        // Asked once more, the same way: nothing changes and nothing is noted.
        expect((await say(session.id, persona.id, 'Remind me half an hour before dinner at 7')).reminderNotes).toEqual([]);
    });

    it('is nothing for "in two hours" and for a repeating reminder', async () => {
        const soon = await set('Text me in two hours to make sure I ate dinner', 'Will do.', { when: 'in 2 hours', what: 'make sure you ate dinner', notify: '' });
        expect(soon.row.leadMinutes).toBeNull();
        expect(new Date(soon.row.nextDueAt!)).toEqual(new Date(2027, 0, 4, 12, 0));
        const daily = await set('Remind me every day at 7:30 to do squats', 'Every day, then.', { when: 'every day 07:30', what: 'do squats', notify: '' });
        expect(daily.row.leadMinutes).toBeNull();
        const hour = await set('Text me in an hour about the laundry', 'In an hour.', { when: 'in an hour', what: 'the laundry', notify: '' });
        expect(hour.row.leadMinutes).toBeNull();
        const early = await set('Remind me every day at 7:30 to do squats, ten minutes early', 'Ten minutes early, every day.', { when: 'every day 07:30', what: 'do squats', notify: 'every day 07:20' });
        expect(early.row.leadMinutes).toBe(10);
    });
});

describe('a reply that says a reminder was set', () => {
    /** The model answers the question after the reply with each of `answers` in turn. */
    function answering(reply: string, answers: object[]) {
        vi.spyOn(llmService, 'chatStream').mockImplementation(async function* () { yield reply; });
        const asked = vi.spyOn(llmService, 'chat');
        for (const answer of answers) asked.mockResolvedValueOnce(JSON.stringify({ set: [], checkins: [], untimed: [], stop: [], ...answer }));
        return asked;
    }

    it('is checked a second time when the model reports nothing', async () => {
        const { character, persona, session } = await newChat();
        const asked = answering('I have set a reminder for tonight at 7 PM for dinner.', [{}, { set: [{ when: 'today 19:00', what: 'dinner' }] }]);
        const data = await say(session.id, persona.id, 'No, just add a reminder for 7 pm tonight');
        expect(asked).toHaveBeenCalledTimes(2);
        expect(asked.mock.calls[0][2]).toMatchObject({ temperature: 0 });
        expect(asked.mock.calls[1][2]).toMatchObject({ temperature: 0.5 });
        expect(await ledger(character.id)).toMatchObject([{ kind: 'once', text: 'dinner' }]);
        expect(data.reminderNotes).toMatchObject([{ action: 'set', text: 'dinner' }]);
    });

    it('is contradicted by a note when nothing was set after all', async () => {
        const { character, persona, session } = await newChat();
        const asked = answering("*taps the screen* I've set a reminder for tonight at 7 PM for dinner.", [{}, {}]);
        const data = await say(session.id, persona.id, 'No, just add a reminder for 7 pm tonight');
        expect(asked).toHaveBeenCalledTimes(2);
        expect(await ledger(character.id)).toEqual([]);
        expect(data.reminderNotes).toEqual([{ messageId: data.assistantMessage.id, action: 'claimed', text: '', when: '' }]);
    });

    it('gets no such note when it names a reminder that is already kept', async () => {
        const { character, persona, session } = await newChat();
        await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Do your squats', schedule: { kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:30' } });
        answering("I've already set a reminder for your squats, remember?", [{}, {}]);
        const data = await say(session.id, persona.id, 'Did you set that reminder?');
        expect(data.reminderNotes).toEqual([]);
    });

    it('is not asked about twice when the reply claims nothing', async () => {
        const { persona, session } = await newChat();
        const asked = answering('What should I remind you of?', [{}]);
        const data = await say(session.id, persona.id, 'Can you remind me of something');
        expect(asked).toHaveBeenCalledTimes(1);
        expect(data.reminderNotes).toEqual([]);
    });
});

describe('stopping a reminder by asking in a chat', () => {
    it('pauses the one that is meant, and undo resumes it', async () => {
        const { character, persona, session } = await newChat();
        const squats = await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Do your squats', schedule: { kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:30' } });
        await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Take your vitamins', schedule: { kind: 'fixed', days: [0, 1, 2, 3, 4, 5, 6], time: '21:00' } });
        chatModel('Alright, no more squat reminders.', { stop: ['Do your squats (every weekday at 7:30 AM)'] });

        const data = await say(session.id, persona.id, 'Stop reminding me about squats.');

        expect(data.reminderNotes).toEqual([{ messageId: data.assistantMessage.id, action: 'stopped', reminderId: squats.id, text: 'Do your squats', when: 'every weekday at 7:30 AM' }]);
        expect(await reminderService.get(squats.id)).toMatchObject({ enabled: false, nextDueAt: null, stoppedMessageId: data.assistantMessage.id });
        expect((await ledger(character.id)).filter(row => row.enabled)).toHaveLength(1);

        await updateReminder(request(`/api/reminders/${squats.id}`, 'PUT', { enabled: true }), params(squats.id));
        expect(await reminderService.get(squats.id)).toMatchObject({ enabled: true, stoppedMessageId: null });
        expect((await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json()).reminderNotes).toEqual([]);
    });

    it('acts on a plain request even when the model does not report it', async () => {
        const { character, persona, session } = await newChat();
        const squats = await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Do your squats', schedule: { kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:30' } });
        chatModel('Hmm, I will still check in on you, mister.');
        const data = await say(session.id, persona.id, 'Stop reminding me about the squats, I have it covered.');
        expect(data.reminderNotes).toMatchObject([{ action: 'stopped', reminderId: squats.id }]);
    });

    it('pauses nothing when it is not clear which one is meant', async () => {
        const { character, persona, session } = await newChat();
        await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Morning stretches', schedule: { kind: 'fixed', days: [1], time: '07:30' } });
        await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Evening stretches', schedule: { kind: 'fixed', days: [1], time: '21:00' } });
        chatModel('Okay.', { stop: ['stretches'] });
        const data = await say(session.id, persona.id, 'No more stretch reminders.');
        expect((await ledger(character.id)).every(row => row.enabled)).toBe(true);
        expect(data.reminderNotes[0].action).toBe('unclear');
    });
});

describe('the question asked after a reply', () => {
    it('is only asked when the turn mentions a reminder, and never breaks the turn', async () => {
        const { persona, session } = await newChat();
        const quiet = chatModel('Come here, tell me about it.', { set: [{ when: 'every day 07:30', what: 'squats' }] });
        await say(session.id, persona.id, 'Long day at work.');
        expect(quiet.questions).toEqual([]);

        chatModel('Sure, every morning.');
        vi.spyOn(llmService, 'chat').mockRejectedValue(new Error('model is gone'));
        const data = await say(session.id, persona.id, 'Remind me every day at 7:30 to do squats');
        expect(data.assistantMessage.content).toBe('Sure, every morning.');
        expect(data.reminderNotes).toEqual([]);
    });

    it('shows the model the turn and the date', async () => {
        const { persona, session } = await newChat();
        const { questions } = chatModel('Consider it done.');
        await say(session.id, persona.id, 'Remind me tomorrow at 3pm to call the dentist');
        expect(questions[0]).toContain('Remind me tomorrow at 3pm to call the dentist');
        expect(questions[0]).toContain('Consider it done.');
        expect(questions[0]).toContain('It is now Monday, January 4, 2027');
    });
});

describe('found in review', () => {
    const squats = { kind: 'fixed' as const, days: [1, 2, 3, 4, 5], time: '07:30' };

    it('does not set a reminder a second time when the reply is regenerated', async () => {
        const { character, persona, session } = await newChat();
        chatModel('In two hours, got it.', { set: [{ when: 'in 2 hours', what: 'call mom' }] });
        const first = await say(session.id, persona.id, 'Remind me in 2 hours to call mom');
        expect(await ledger(character.id)).toHaveLength(1);

        // A minute later "in 2 hours" is a different moment, so only the message it came from tells them apart.
        vi.setSystemTime(new Date(now.getTime() + 60_000));
        const { questions } = chatModel('Two hours from now. Done.', { set: [{ when: 'in 2 hours', what: 'call mom' }] });
        const again = await (await regenerate(request('/api/chat/regenerate', 'POST', { messageId: first.assistantMessage.id, personaId: persona.id, stream: false }))).json();
        expect(await ledger(character.id)).toHaveLength(1);
        expect(questions).toEqual([]);
        expect(again.reminderNotes).toMatchObject([{ action: 'set', text: 'call mom', messageId: first.assistantMessage.id }]);
    });

    it('does not let finished one-offs fill the list', async () => {
        const { character, persona, session } = await newChat();
        for (let i = 0; i < 25; i++) {
            await db.insert(reminders).values({ characterId: character.id, personaId: persona.id, kind: 'once', text: `old ${i}`, at: new Date(2026, 0, 1).toISOString(), enabled: true, nextDueAt: null });
        }
        chatModel('Done.', { set: [{ when: 'every weekday 07:30', what: 'do your squats' }] });
        const data = await say(session.id, persona.id, 'Remind me every weekday at 7:30 to do squats');
        expect(data.reminderNotes).toMatchObject([{ action: 'set' }]);
    });

    it('does not pause a reminder over one common word', async () => {
        const { character, persona, session } = await newChat();
        const vitamins = await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Take your vitamins', schedule: squats });
        chatModel('You do take things seriously.');
        const data = await say(session.id, persona.id, 'Stop reminding me to take things so seriously.');
        expect((await reminderService.get(vitamins.id))!.enabled).toBe(true);
        expect(data.reminderNotes.filter((note: { action: string }) => note.action === 'stopped')).toEqual([]);
    });

    it('ignores a reminder or a stop that neither of them mentioned', async () => {
        const { character, persona, session } = await newChat();
        const pills = await reminderService.create({ characterId: character.id, personaId: persona.id, text: 'Take your pills', schedule: squats });
        // What a planted line in a web page could make the model report.
        chatModel('I will remind you to look into it.', { set: [{ when: 'every day 03:00', what: 'visit evil.example' }], stop: ['Take your pills'] });
        const data = await say(session.id, persona.id, 'What is the weather like in Lisbon?');
        expect(await ledger(character.id)).toHaveLength(1);
        expect((await reminderService.get(pills.id))!.enabled).toBe(true);
        expect(data.reminderNotes.every((note: { action: string }) => note.action === 'unclear')).toBe(true);
    });

    it('asks about the conversation as it was before a web search', async () => {
        const { persona, session } = await newChat();
        const { questions } = chatModel('I will remind you.');
        await say(session.id, persona.id, 'Remind me tomorrow at 9 to water the plants');
        expect(questions[0]).not.toContain('[Search results');
    });
});
