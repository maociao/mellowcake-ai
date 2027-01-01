import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('web-push', () => ({
    default: {
        generateVAPIDKeys: () => ({ publicKey: 'test-public-key', privateKey: 'test-private-key' }),
        sendNotification: vi.fn(async () => ({ statusCode: 201 })),
    },
}));

import webpush from 'web-push';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { chatMessages, personas, pushSubscriptions, reminderRuns, reminders } from '@/lib/db/schema';
import { GET as listReminders, POST as createReminder } from '@/app/api/reminders/route';
import { PUT as setReachOut } from '@/app/api/reminders/reach-out/route';
import { POST as subscribe } from '@/app/api/push/route';
import { POST as chat } from '@/app/api/chat/route';
import { GET as getChat } from '@/app/api/chats/[id]/route';
import { chatService } from '@/services/chat-service';
import { llmService } from '@/services/llm-service';
import { reminderService } from '@/services/reminder-service';
import { addCharacter, params, request } from '../helpers/fixtures';

// January 4, 2027 is a Monday.
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute);
const send = vi.mocked(webpush.sendNotification);
const HOUR = 3_600_000;

/** A character that may write, a persona, a chat between them and one check-in. */
async function setUp(now: Date, schedule: Record<string, unknown>) {
    vi.setSystemTime(now);
    const character = await addCharacter('Zoe');
    const [persona] = await db.insert(personas).values({ name: 'Matt' } as typeof personas.$inferInsert).returning();
    const [session] = await chatService.createSession(character.id, persona.id, 'Chat', undefined, false);
    await chatService.addMessage(session.id, 'user', 'Morning!', undefined, 'Matt');
    await chatService.addMessage(session.id, 'assistant', 'Good morning.', undefined, 'Zoe');
    await setReachOut(request('/api/reminders/reach-out', 'PUT', { characterId: character.id, on: true }));
    const res = await createReminder(request('/api/reminders', 'POST', { characterId: character.id, personaId: persona.id, text: 'See how my day is going', ...schedule }));
    expect(res.status).toBe(200);
    const { reminders: list } = await res.json();
    return { character, persona, session, id: list[0].id as number, listed: list[0] };
}

/** The model lets the check-in go out (or not) and writes `message`. Returns the prompts it saw. */
function model(message = 'How is your day going?', decision: { send: boolean; reason: string } = { send: true, reason: 'nothing against it' }) {
    const prompts: string[] = [];
    vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages, options) => {
        prompts.push(messages.map(m => m.content).join('\n'));
        return options?.format ? JSON.stringify(decision) : message;
    });
    return prompts;
}

const row = async (id: number) => (await db.select().from(reminders).where(eq(reminders.id, id)))[0];
const due = async (id: number) => new Date((await row(id)).nextDueAt!);
const tickAt = (now: Date) => { vi.setSystemTime(now); return reminderService.tick(now); };
/** Runs the scheduler at the moment the check-in is due. */
const tickWhenDue = async (id: number) => tickAt(new Date((await due(id)).getTime() + 60_000));
const say = (sessionId: number, personaId: number, content: string) => chat(request('/api/chat', 'POST', { sessionId, personaId, content, stream: false }));

/** Background work a chat in an earlier test left waiting. It runs on the real clock, so it could start in the middle of a later test and make the scheduler answer 'busy'. */
function dropBackgroundWork() {
    const state = (globalThis as Record<string, unknown>).__mellowcakeMaintenance as
        { pending: Map<number, { timer: ReturnType<typeof setTimeout> | null }>; running: Set<number>; lastActivity: number } | undefined;
    if (!state) return;
    for (const entry of state.pending.values()) if (entry.timer) clearTimeout(entry.timer);
    state.pending.clear();
    state.running.clear();
    state.lastActivity = 0;
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dropBackgroundWork();
    send.mockClear();
    await db.delete(reminderRuns);
    await db.delete(reminders);
    await db.delete(pushSubscriptions);
    await reminderService.setQuietHours({ enabled: true, start: '22:00', end: '07:00' });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('a check-in during the day', () => {
    it('is planned at a moment of the app\'s choosing, inside the hours given', async () => {
        const { id, listed } = await setUp(at(4, 8), { kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        expect(listed.when).toBe('about twice a day, at some point between 9:00 AM and 9:00 PM');
        expect((await due(id)).getTime()).toBeGreaterThanOrEqual(at(4, 9).getTime());
        expect((await due(id)).getTime()).toBeLessThan(at(4, 15).getTime());
    });

    it('goes out as a message without a Done button, and the next one is in the next part of the day', async () => {
        const { id, character, session } = await setUp(at(4, 8), { kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        await subscribe(request('/api/push', 'POST', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: 'BPublicKeyOfTheDevice_abc-123', auth: 'authSecret_123' } }));
        // Stage directions do not belong in a text message.
        const prompts = model('*I think of him for a moment*\n\nDid the meeting go alright?\n\n*smiling*');

        expect(await tickWhenDue(id)).toBe('sent');

        expect(prompts.at(-1)).toContain('asked Zoe to check in about twice a day');
        expect(prompts.at(-1)).toContain('"See how my day is going"');
        const messages = await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id));
        expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Did the meeting go alright?' });
        const payload = JSON.parse(String(send.mock.calls[0][1]));
        expect(payload).toMatchObject({ title: 'Zoe', body: 'Did the meeting go alright?', url: `/chat/${character.id}` });
        expect(payload.runId).toBeUndefined();
        const opened = await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json();
        expect(opened.reminderRuns).toMatchObject([{ kind: 'loose', text: 'See how my day is going' }]);

        // One went unanswered: the next is not in the very next part of the day but the one after.
        expect((await row(id)).unanswered).toBe(1);
        const sent = (await db.select().from(reminderRuns))[0];
        const afternoon = new Date(sent.sentAt).getHours() >= 15;
        expect((await due(id)).getTime()).toBeGreaterThanOrEqual((afternoon ? at(5, 15) : at(5, 9)).getTime());
        expect((await due(id)).getTime()).toBeLessThan((afternoon ? at(5, 21) : at(5, 15)).getTime());
    });

    it('backs off when unanswered and stops after three, until the user writes', async () => {
        const { id, character, persona, session } = await setUp(at(4, 8), { kind: 'loose', perDay: 1, from: '09:00', to: '21:00' });
        model();
        const sentOn: number[] = [];
        for (let i = 0; i < 3; i++) {
            sentOn.push((await due(id)).getDate());
            expect(await tickWhenDue(id)).toBe('sent');
        }
        // Monday, then two days later, then four days after that.
        expect(sentOn).toEqual([4, 6, 10]);
        expect(await row(id)).toMatchObject({ unanswered: 3, nextDueAt: null });
        const listed = (await (await listReminders(request(`/api/reminders?characterId=${character.id}`))).json()).reminders[0];
        expect(listed).toMatchObject({ waiting: true, enabled: true });
        expect(await tickAt(at(20, 12))).toBe('none');

        // Writing to her starts it again.
        vi.spyOn(llmService, 'chatStream').mockImplementation(async function* () { yield 'There you are.'; });
        vi.setSystemTime(at(20, 13));
        await say(session.id, persona.id, 'Sorry, busy week!');
        await vi.waitFor(async () => expect((await row(id)).unanswered).toBe(0));
        expect((await due(id)).getTime()).toBeGreaterThan(at(20, 13).getTime());
        expect((await due(id)).getTime()).toBeLessThan(at(21, 21).getTime());

        // Answered, so the pace is back to normal: the next day, not two days on.
        model();
        const again = await due(id);
        expect(await tickWhenDue(id)).toBe('sent');
        vi.setSystemTime(new Date(again.getTime() + 5 * 60_000));
        await say(session.id, persona.id, 'All good here.');
        await vi.waitFor(async () => expect((await row(id)).unanswered).toBe(0));
        expect((await due(id)).getDate()).toBe(again.getDate() + 1);
        // Two chat turns and three deliveries: over four seconds alone, and past the usual five when the whole suite runs.
    }, 20_000);

    it('is moved on when the user has only just written', async () => {
        const { id, persona, session } = await setUp(at(4, 8), { kind: 'loose', perDay: 1, from: '09:00', to: '21:00' });
        const planned = await due(id);
        vi.spyOn(llmService, 'chatStream').mockImplementation(async function* () { yield 'Hello.'; });
        vi.setSystemTime(new Date(planned.getTime() - 10 * 60_000));
        await say(session.id, persona.id, 'Hi Zoe');
        await vi.waitFor(async () => expect((await due(id)).getTime()).not.toBe(planned.getTime()));
        expect((await due(id)).getTime()).toBeGreaterThanOrEqual(planned.getTime() + 50 * 60_000);
    });

    it('is given a new moment when it was held back, instead of going out the minute it can', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const { id } = await setUp(at(11, 8), { kind: 'loose', perDay: 1, from: '09:00', to: '21:00' });
        expect(await due(id)).toEqual(at(11, 9));
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const prompts = model();
        // The computer was off until eleven.
        expect(await tickAt(at(11, 11))).toBe('skipped');
        expect(prompts).toEqual([]);
        expect(await due(id)).toEqual(at(11, 16, 5));
        expect(await tickWhenDue(id)).toBe('sent');
    });
});

describe('letting a check-in pass', () => {
    it('sends nothing, notes why, and does not count as unanswered', async () => {
        const { id, character, session } = await setUp(at(4, 8), { kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        const prompts = model('never sent', { send: false, reason: 'said he is in meetings until five' });
        const before = (await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id))).length;

        expect(await tickWhenDue(id)).toBe('passed');

        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain('"availability"');
        expect(prompts[0]).toContain('Matt\'s last message was: "Morning!"');
        expect(await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id))).toHaveLength(before);
        expect(send).not.toHaveBeenCalled();
        expect(await row(id)).toMatchObject({ unanswered: 0 });
        expect(await due(id)).toBeInstanceOf(Date);
        const listed = (await (await listReminders(request(`/api/reminders?characterId=${character.id}`))).json()).reminders[0];
        expect(listed.recent).toMatchObject([{ passed: 'said he is in meetings until five' }]);
        // Nothing to show in the chat.
        expect((await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json()).reminderRuns).toEqual([]);
    });

    it('sends when the answer cannot be read', async () => {
        const { id } = await setUp(at(4, 8), { kind: 'loose', perDay: 2, from: '09:00', to: '21:00' });
        vi.spyOn(llmService, 'chat').mockImplementation(async (_model, _messages, options) => (options?.format ? 'not json' : 'Thinking of you.'));
        expect(await tickWhenDue(id)).toBe('sent');
    });
});

describe('a check-in after a stretch of quiet', () => {
    it('counts from the user\'s last message and doubles the wait each time it goes unanswered', async () => {
        const { id, persona, session, listed } = await setUp(at(4, 8), { kind: 'silence', hours: 6 });
        expect(listed.when).toBe('after 6 hours without a message');
        // Counted from when it was set up: between 6 hours and 6 hours 36 minutes later.
        expect((await due(id)).getTime()).toBeGreaterThanOrEqual(at(4, 14).getTime());
        expect((await due(id)).getTime()).toBeLessThanOrEqual(at(4, 14, 36).getTime());

        // The user writes at ten: the six hours start again.
        vi.spyOn(llmService, 'chatStream').mockImplementation(async function* () { yield 'Hello.'; });
        vi.setSystemTime(at(4, 10));
        await say(session.id, persona.id, 'Off to work.');
        await vi.waitFor(async () => expect((await due(id)).getTime()).toBeGreaterThanOrEqual(at(4, 16).getTime()));

        model('Still alive over there?');
        const first = await due(id);
        expect(await tickWhenDue(id)).toBe('sent');
        // Unanswered: the next comes after twelve hours, not six.
        expect((await due(id)).getTime() - first.getTime()).toBeGreaterThanOrEqual(12 * HOUR);
        expect((await due(id)).getTime() - first.getTime()).toBeLessThanOrEqual(13.3 * HOUR);
    });

    it('waits out the quiet hours and then picks a moment a little later', async () => {
        const { id } = await setUp(at(4, 19), { kind: 'silence', hours: 6 });
        const prompts = model();
        // Due around one at night: held.
        expect(await tickAt(at(5, 2))).toBe('quiet');
        // Quiet hours over: not sent on the dot of seven.
        expect(await tickAt(at(5, 7, 1))).toBe('skipped');
        expect(prompts).toEqual([]);
        expect((await due(id)).getTime()).toBeGreaterThan(at(5, 7, 5).getTime());
        expect((await due(id)).getTime()).toBeLessThan(at(5, 7, 50).getTime());
        expect(await tickWhenDue(id)).toBe('sent');
    });
});

describe('what the ledger accepts', () => {
    it('refuses check-ins it cannot plan', async () => {
        const character = await addCharacter();
        const post = (body: Record<string, unknown>) => createReminder(request('/api/reminders', 'POST', { characterId: character.id, text: 'Check in', ...body }));
        expect((await post({ kind: 'loose', perDay: 9, from: '09:00', to: '21:00' })).status).toBe(400);
        expect((await post({ kind: 'loose', perDay: 3, from: '09:00', to: '10:00' })).status).toBe(400);
        expect((await post({ kind: 'loose', perDay: 1, from: '21:00', to: '09:00' })).status).toBe(400);
        expect((await post({ kind: 'silence', hours: 0 })).status).toBe(400);
        expect((await post({ kind: 'silence', hours: 'soon' })).status).toBe(400);
        expect((await post({ kind: 'silence', hours: 8 })).status).toBe(200);
    });
});
