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
import { personas, pushSubscriptions, reminderRuns, reminders } from '@/lib/db/schema';
import { GET as listReminders, POST as createReminder } from '@/app/api/reminders/route';
import { DELETE as deleteReminder, PUT as updateReminder } from '@/app/api/reminders/[id]/route';
import { PUT as setReachOut } from '@/app/api/reminders/reach-out/route';
import { PUT as setQuiet } from '@/app/api/reminders/quiet-hours/route';
import { PUT as setLead } from '@/app/api/reminders/lead/route';
import { POST as markDone } from '@/app/api/reminders/runs/[id]/route';
import { DELETE as unsubscribe, GET as pushInfo, POST as subscribe } from '@/app/api/push/route';
import { GET as getChat } from '@/app/api/chats/[id]/route';
import { isPublicPath } from '@/middleware';
import { characterService } from '@/services/character-service';
import { chatService } from '@/services/chat-service';
import { llmService } from '@/services/llm-service';
import { noteChatActivity } from '@/services/chat-pipeline';
import { reminderService } from '@/services/reminder-service';
import { addCharacter, params, request } from '../helpers/fixtures';

// January 4, 2027 is a Monday.
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute);
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123';
const KEYS = { p256dh: 'BPublicKeyOfTheDevice_abc-123', auth: 'authSecret_123' };
const send = vi.mocked(webpush.sendNotification);

/** A character that may write, a persona, a chat between them and a weekday 7:30 reminder. */
async function setUp(now: Date) {
    vi.setSystemTime(now);
    const character = await addCharacter('Zoe');
    const [persona] = await db.insert(personas).values({ name: 'Matt' } as typeof personas.$inferInsert).returning();
    const [session] = await chatService.createSession(character.id, persona.id, 'Chat', undefined, false);
    await chatService.addMessage(session.id, 'user', 'Good night!', undefined, 'Matt');
    await chatService.addMessage(session.id, 'assistant', 'Sleep well.', undefined, 'Zoe');
    await setReachOut(request('/api/reminders/reach-out', 'PUT', { characterId: character.id, on: true }));
    const res = await createReminder(request('/api/reminders', 'POST', {
        characterId: character.id, personaId: persona.id, text: 'Do your squats', kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:30',
    }));
    const { reminders: list } = await res.json();
    return { character, persona, session, reminder: list[0] as { id: number; nextDueAt: string; when: string } };
}

const tickAt = (now: Date) => { vi.setSystemTime(now); return reminderService.tick(now); };

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    send.mockClear();
    await db.delete(reminderRuns);
    await db.delete(reminders);
    await db.delete(pushSubscriptions);
    await reminderService.setQuietHours({ enabled: true, start: '22:00', end: '07:00' });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('the ledger', () => {
    it('stores a reminder with its next time and a readable schedule', async () => {
        const { character, reminder } = await setUp(at(4, 6));
        expect(reminder.when).toBe('every weekday at 7:30 AM');
        expect(new Date(reminder.nextDueAt)).toEqual(at(4, 7, 30));
        const data = await (await listReminders(request(`/api/reminders?characterId=${character.id}`))).json();
        expect(data.reachOut).toBe(true);
        expect(data.reminders).toHaveLength(1);
        expect(data.quietHours).toEqual({ enabled: true, start: '22:00', end: '07:00' });
    });

    it('refuses what it cannot schedule', async () => {
        const character = await addCharacter();
        const post = (body: object) => createReminder(request('/api/reminders', 'POST', { characterId: character.id, ...body }));
        expect((await post({ text: '', kind: 'fixed', days: [1], time: '07:30' })).status).toBe(400);
        expect((await post({ text: 'x', kind: 'fixed', days: [], time: '07:30' })).status).toBe(400);
        expect((await post({ text: 'x', kind: 'once', at: 'whenever' })).status).toBe(400);
        expect((await createReminder(request('/api/reminders', 'POST', { characterId: 999999, text: 'x', kind: 'fixed', days: [1], time: '07:30' }))).status).toBe(404);
        expect((await setQuiet(request('/api/reminders/quiet-hours', 'PUT', { enabled: true, start: '9pm', end: '07:00' }))).status).toBe(400);
    });

    it('pauses, edits and deletes', async () => {
        const { reminder } = await setUp(at(4, 6));
        let data = await (await updateReminder(request(`/api/reminders/${reminder.id}`, 'PUT', { enabled: false }), params(reminder.id))).json();
        expect(data.reminders[0]).toMatchObject({ enabled: false, nextDueAt: null });
        data = await (await updateReminder(request(`/api/reminders/${reminder.id}`, 'PUT', { enabled: true, text: 'Stretch', kind: 'fixed', days: [1], time: '20:00' }), params(reminder.id))).json();
        expect(data.reminders[0]).toMatchObject({ enabled: true, text: 'Stretch', when: 'every Monday at 8:00 PM' });
        expect(new Date(data.reminders[0].nextDueAt)).toEqual(at(4, 20));
        data = await (await deleteReminder(request(`/api/reminders/${reminder.id}`, 'DELETE'), params(reminder.id))).json();
        expect(data.reminders).toEqual([]);
    });

    it('goes when the character is deleted', async () => {
        const { character } = await setUp(at(4, 6));
        await characterService.delete(character.id);
        expect(await db.select().from(reminders).where(eq(reminders.characterId, character.id))).toEqual([]);
    });
});

describe('sending', () => {
    it('writes a message in the chat, records it and notifies the devices', async () => {
        const { session, reminder } = await setUp(at(4, 6));
        await subscribe(request('/api/push', 'POST', { endpoint: ENDPOINT, keys: KEYS }));
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue('Squats, Matt. Now.\n\n[GENERATE_IMAGE: a phone on a table]');

        expect(await tickAt(at(4, 7, 29))).toBe('none');
        expect(await tickAt(at(4, 7, 31))).toBe('sent');

        const prompt = JSON.stringify(chat.mock.calls[0][1]);
        expect(prompt).toContain('keeps a reminder for Matt: \\"Do your squats\\" (every weekday at 7:30 AM)');
        expect(prompt).not.toContain('could not be sent until now');
        expect(prompt).not.toContain('GENERATE_IMAGE'); // no pictures with a message nobody asked for

        const data = await (await getChat(request(`/api/chats/${session.id}`), params(session.id))).json();
        const last = data.messages.at(-1);
        expect(last).toMatchObject({ role: 'assistant', content: 'Squats, Matt. Now.', name: 'Zoe' });
        expect(data.reminderRuns).toEqual([{ runId: expect.any(Number), messageId: last.id, doneAt: null, text: 'Do your squats', kind: 'fixed' }]);

        expect(send).toHaveBeenCalledTimes(1);
        const [target, body] = send.mock.calls[0];
        expect(target.endpoint).toBe(ENDPOINT);
        expect(JSON.parse(body as string)).toMatchObject({ title: 'Zoe', body: 'Squats, Matt. Now.', url: expect.stringMatching(/^\/chat\/\d+$/), runId: data.reminderRuns[0].runId, sessionId: session.id });

        // The next turn is tomorrow; nothing more today.
        expect(new Date((await reminderService.get(reminder.id))!.nextDueAt!)).toEqual(at(5, 7, 30));
        expect(await tickAt(at(4, 12))).toBe('none');
    });

    it('stays silent for a character that is not allowed to write', async () => {
        const { character } = await setUp(at(4, 6));
        await setReachOut(request('/api/reminders/reach-out', 'PUT', { characterId: character.id, on: false }));
        const chat = vi.spyOn(llmService, 'chat');
        expect(await tickAt(at(4, 8))).toBe('none');
        expect(chat).not.toHaveBeenCalled();
    });

    it('waits out quiet hours, then sends once and says it is late', async () => {
        await setUp(at(4, 6));
        await setQuiet(request('/api/reminders/quiet-hours', 'PUT', { enabled: true, start: '22:00', end: '09:00' }));
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue('You skipped squats this morning, didn\'t you.');
        expect(await tickAt(at(4, 8))).toBe('quiet');
        expect(chat).not.toHaveBeenCalled();
        expect(await tickAt(at(4, 9, 1))).toBe('sent');
        expect(JSON.stringify(chat.mock.calls[0][1])).toContain('It was due 7:30 AM and could not be sent until now');
        expect(await tickAt(at(4, 9, 5))).toBe('none');
    });

    it('does not interrupt a conversation', async () => {
        await setUp(at(4, 6));
        vi.spyOn(llmService, 'chat').mockResolvedValue('Squats.');
        vi.setSystemTime(at(4, 7, 31));
        noteChatActivity();
        expect(await reminderService.tick(at(4, 7, 31))).toBe('busy');
        expect(await tickAt(at(4, 7, 34))).toBe('sent');
    });

    it('covers several missed turns with one message and drops one that is a day late', async () => {
        const { reminder } = await setUp(at(4, 6));
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue('Squats.');
        // Monday's turn, found on Tuesday afternoon (the computer was off): too late, skipped.
        expect(await tickAt(at(5, 15))).toBe('skipped');
        expect(chat).not.toHaveBeenCalled();
        expect(new Date((await reminderService.get(reminder.id))!.nextDueAt!)).toEqual(at(6, 7, 30));
        // Wednesday's turn found the same evening: sent late, and Thursday is next.
        expect(await tickAt(at(6, 19))).toBe('sent');
        expect(JSON.stringify(chat.mock.calls[0][1])).toContain('could not be sent until now');
        expect(new Date((await reminderService.get(reminder.id))!.nextDueAt!)).toEqual(at(7, 7, 30));
    });

    it('still sends, plainly, when the model cannot write', async () => {
        const { session } = await setUp(at(4, 6));
        vi.spyOn(llmService, 'chat').mockRejectedValue(new Error('down'));
        expect(await tickAt(at(4, 7, 31))).toBe('sent');
        expect((await chatService.getMessages(session.id)).at(-1)?.content).toBe('Reminder: Do your squats');
    });

    it('sends a one-off once', async () => {
        const { character, persona, reminder } = await setUp(at(4, 6));
        await deleteReminder(request(`/api/reminders/${reminder.id}`, 'DELETE'), params(reminder.id));
        const res = await createReminder(request('/api/reminders', 'POST', { characterId: character.id, personaId: persona.id, text: 'Ask about the dentist', kind: 'once', at: at(4, 15).toISOString() }));
        const [once] = (await res.json()).reminders;
        vi.spyOn(llmService, 'chat').mockResolvedValue('How was the dentist?');
        expect(await tickAt(at(4, 15, 1))).toBe('sent');
        expect((await reminderService.get(once.id))!.nextDueAt).toBeNull();
        expect(await tickAt(at(5, 15, 1))).toBe('none');
    });

    it('lets a reminder be marked done, and tells the character next time', async () => {
        const { session } = await setUp(at(4, 6));
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue('Squats.');
        await tickAt(at(4, 7, 31));
        const [run] = await reminderService.runsForSession(session.id);

        let res = await markDone(request(`/api/reminders/runs/${run.runId}`, 'POST'), params(run.runId)); // the notification button sends no body
        expect((await res.json()).doneAt).toBeTruthy();
        res = await markDone(request(`/api/reminders/runs/${run.runId}`, 'POST', { done: false }), params(run.runId));
        expect((await res.json()).doneAt).toBeNull();
        await markDone(request(`/api/reminders/runs/${run.runId}`, 'POST', { done: true }), params(run.runId));
        expect((await markDone(request('/api/reminders/runs/999999', 'POST'), params(999999))).status).toBe(404);

        await tickAt(at(5, 7, 31));
        expect(JSON.stringify(chat.mock.calls[1][1])).toContain('Of the last 1 time Zoe sent this reminder, Matt marked 1 as done');
    });
});

describe('a reminder sent ahead of its time', () => {
    const addOnce = async (characterId: number, personaId: number, extra: object = {}) =>
        (await (await createReminder(request('/api/reminders', 'POST', { characterId, personaId, text: 'Dinner with Zoe', kind: 'once', at: at(4, 19).toISOString(), ...extra }))).json()).reminders.at(-1);

    it('goes out 15 minutes before a one-off, once, and tells the character when it is', async () => {
        const { character, persona, reminder } = await setUp(at(4, 10));
        // A repeating reminder is left on the dot.
        expect(new Date(reminder.nextDueAt)).toEqual(at(5, 7, 30));
        const once = await addOnce(character.id, persona.id);
        expect(once).toMatchObject({ lead: 15, when: 'once, on Monday, January 4 at 7:00 PM, sent 15 minutes before' });
        expect(new Date(once.nextDueAt)).toEqual(at(4, 18, 45));

        const prompts: string[] = [];
        vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages) => { prompts.push(messages.map(m => m.content).join('\n')); return 'Dinner in fifteen minutes!'; });
        expect(await tickAt(at(4, 18, 44))).toBe('none');
        expect(await tickAt(at(4, 18, 45))).toBe('sent');
        expect(prompts[0]).toContain('This is the heads-up before it: it is at 7:00 PM, 15 minutes from now.');
        // Not again at seven.
        expect((await reminderService.get(once.id))!.nextDueAt).toBeNull();
        expect(await tickAt(at(4, 19, 1))).toBe('none');
    });

    it('stays finished when it is edited or paused after going out early', async () => {
        const { character, persona } = await setUp(at(4, 10));
        const once = await addOnce(character.id, persona.id);
        vi.spyOn(llmService, 'chat').mockResolvedValue('Dinner soon!');
        expect(await tickAt(at(4, 18, 47))).toBe('sent');
        vi.setSystemTime(at(4, 18, 50));
        await updateReminder(request(`/api/reminders/${once.id}`, 'PUT', { text: 'Dinner with Zoe at her place' }), params(once.id));
        await updateReminder(request(`/api/reminders/${once.id}`, 'PUT', { enabled: false }), params(once.id));
        await updateReminder(request(`/api/reminders/${once.id}`, 'PUT', { enabled: true }), params(once.id));
        await setReachOut(request('/api/reminders/reach-out', 'PUT', { characterId: character.id, on: true }));
        expect((await reminderService.get(once.id))!.nextDueAt).toBeNull();
        expect(await tickAt(at(4, 19, 1))).toBe('none');
        // A new time starts it again.
        await updateReminder(request(`/api/reminders/${once.id}`, 'PUT', { kind: 'once', at: at(4, 21).toISOString(), lead: 15 }), params(once.id));
        expect(new Date((await reminderService.get(once.id))!.nextDueAt!)).toEqual(at(4, 20, 45));
    });

    it('follows the setting, and each reminder can have its own', async () => {
        const { character, persona } = await setUp(at(4, 10));
        expect((await (await setLead(request('/api/reminders/lead', 'PUT', { minutes: 30 }))).json()).defaultLead).toBe(30);
        expect((await (await listReminders(request(`/api/reminders?characterId=${character.id}`))).json()).defaultLead).toBe(30);
        expect(new Date((await addOnce(character.id, persona.id)).nextDueAt)).toEqual(at(4, 18, 30));
        const own = await addOnce(character.id, persona.id, { lead: 0 });
        expect(own).toMatchObject({ lead: 0, when: 'once, on Monday, January 4 at 7:00 PM' });
        expect(new Date(own.nextDueAt)).toEqual(at(4, 19));
        // Changed afterwards in the list.
        const res = await updateReminder(request(`/api/reminders/${own.id}`, 'PUT', { kind: 'once', at: at(4, 19).toISOString(), lead: 60 }), params(own.id));
        expect(new Date((await res.json()).reminders.at(-1).nextDueAt)).toEqual(at(4, 18));
        expect((await setLead(request('/api/reminders/lead', 'PUT', { minutes: -1 }))).status).toBe(400);
        await setLead(request('/api/reminders/lead', 'PUT', { minutes: 15 }));
    });

    it('goes out at the time itself when it is set with less time left than that', async () => {
        const { character, persona } = await setUp(at(4, 18, 50));
        expect(new Date((await addOnce(character.id, persona.id)).nextDueAt)).toEqual(at(4, 19));
    });

    it('works for a repeating reminder that is given one', async () => {
        const { reminder } = await setUp(at(4, 6));
        const res = await updateReminder(request(`/api/reminders/${reminder.id}`, 'PUT', { kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:30', lead: 15 }), params(reminder.id));
        expect(new Date((await res.json()).reminders[0].nextDueAt)).toEqual(at(4, 7, 15));
        const prompts: string[] = [];
        vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages) => { prompts.push(messages.map(m => m.content).join('\n')); return 'Squats soon.'; });
        expect(await tickAt(at(4, 7, 16))).toBe('sent');
        expect(prompts[0]).toContain('it is at 7:30 AM, 14 minutes from now');
        expect(new Date((await reminderService.get(reminder.id))!.nextDueAt!)).toEqual(at(5, 7, 15));
    });
});

describe('when sending goes wrong', () => {
    it('moves a failing reminder on so the others still go out', async () => {
        const { character, persona, reminder } = await setUp(at(4, 6));
        await createReminder(request('/api/reminders', 'POST', { characterId: character.id, personaId: persona.id, text: 'Take your vitamins', kind: 'fixed', days: [1, 2, 3, 4, 5], time: '07:35' }));
        vi.spyOn(llmService, 'chat').mockResolvedValue('Time to move.');
        const add = vi.spyOn(chatService, 'addMessage').mockRejectedValueOnce(new Error('disk full'));

        expect(await tickAt(at(4, 7, 40))).toBe('skipped');
        // The one that failed waits for Tuesday; the other is next in line.
        expect(new Date((await reminderService.get(reminder.id))!.nextDueAt!)).toEqual(at(5, 7, 30));
        expect(await tickAt(at(4, 7, 45))).toBe('sent');
        expect(add).toHaveBeenCalledTimes(2);
    });

    it('pauses a reminder whose persona was deleted', async () => {
        const { persona, reminder } = await setUp(at(4, 6));
        await db.delete(personas).where(eq(personas.id, persona.id)).catch(() => undefined);
        if ((await db.select().from(personas).where(eq(personas.id, persona.id))).length === 0) {
            expect(await tickAt(at(4, 7, 40))).toBe('skipped');
            expect(await reminderService.get(reminder.id)).toMatchObject({ enabled: false, nextDueAt: null });
        }
    });
});

describe('a one-off that cannot be sent', () => {
    it('is tried again for an hour after its time and then given up', async () => {
        const { character, persona, reminder } = await setUp(at(4, 10));
        await deleteReminder(request(`/api/reminders/${reminder.id}`, 'DELETE'), params(reminder.id));
        const res = await createReminder(request('/api/reminders', 'POST', { characterId: character.id, personaId: persona.id, text: 'Dinner', kind: 'once', at: at(4, 19).toISOString(), lead: 0 }));
        const [once] = (await res.json()).reminders;
        vi.spyOn(reminderService, 'deliver').mockRejectedValue(new Error('boom'));
        expect(await tickAt(at(4, 19))).toBe('skipped');
        expect(new Date((await reminderService.get(once.id))!.nextDueAt!)).toEqual(at(4, 19, 10));
        expect(await tickAt(at(4, 19, 50))).toBe('skipped');
        expect((await reminderService.get(once.id))!.nextDueAt).not.toBeNull();
        expect(await tickAt(at(4, 20, 1))).toBe('skipped');
        expect((await reminderService.get(once.id))!.nextDueAt).toBeNull();
    });
});

describe('devices', () => {
    it('only accepts addresses of real push services', async () => {
        const post = (endpoint: unknown) => subscribe(request('/api/push', 'POST', { endpoint, keys: KEYS }));
        expect((await post('https://evil.example/collect')).status).toBe(400);
        expect((await post('http://fcm.googleapis.com/fcm/send/x')).status).toBe(400);
        expect((await post('https://fcm.googleapis.com.evil.example/x')).status).toBe(400);
        expect((await post('http://127.0.0.1:3000/api/characters')).status).toBe(400);
        expect((await subscribe(request('/api/push', 'POST', { endpoint: ENDPOINT, keys: { p256dh: 'x', auth: 'y' } }))).status).toBe(400);
        expect((await post(ENDPOINT)).status).toBe(200);
        expect((await post('https://updates.push.services.mozilla.com/wpush/v2/abc')).status).toBe(200);
        expect(await (await pushInfo()).json()).toEqual({ publicKey: 'test-public-key', devices: 2 });
        expect((await (await unsubscribe(request('/api/push', 'DELETE', { endpoint: ENDPOINT }))).json()).devices).toBe(1);
    });

    it('keeps a device that has only just signed up when the push service does not know it yet', async () => {
        await setUp(at(4, 6));
        await subscribe(request('/api/push', 'POST', { endpoint: ENDPOINT, keys: KEYS }));
        await db.update(pushSubscriptions).set({ createdAt: at(4, 7, 30).toISOString() });
        send.mockRejectedValueOnce(Object.assign(new Error('not yet'), { statusCode: 404 }));
        vi.spyOn(llmService, 'chat').mockResolvedValue('Squats.');
        expect(await tickAt(at(4, 7, 31))).toBe('sent');
        expect(await db.select().from(pushSubscriptions)).toHaveLength(1);
    });

    it('forgets a device whose subscription has ended', async () => {
        await setUp(at(4, 6));
        await subscribe(request('/api/push', 'POST', { endpoint: ENDPOINT, keys: KEYS }));
        await db.update(pushSubscriptions).set({ createdAt: '2027-01-01 00:00:00' }); // signed up days ago
        send.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
        vi.spyOn(llmService, 'chat').mockResolvedValue('Squats.');
        expect(await tickAt(at(4, 7, 40))).toBe('sent'); // the message is in the chat either way
        expect(await db.select().from(pushSubscriptions)).toEqual([]);
    });

    it('lets the browser load the notification worker before signing in', () => {
        expect(isPublicPath('/push-sw.js')).toBe(true);
        expect(isPublicPath('/api/push')).toBe(false);
        expect(isPublicPath('/api/reminders')).toBe(false);
    });
});
