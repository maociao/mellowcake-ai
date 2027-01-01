import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characters, chatMessages, chatSessions, diaryEntries, personas, relationshipProfiles, reminders } from '@/lib/db/schema';
import { GET as listMeetings, POST as createMeeting } from '@/app/api/meetings/route';
import { DELETE as deleteMeeting, GET as getMeeting, PATCH as patchMeeting } from '@/app/api/meetings/[id]/route';
import { POST as turn } from '@/app/api/meetings/[id]/turn/route';
import { POST as chat } from '@/app/api/chat/route';
import { POST as regenerateChat } from '@/app/api/chat/regenerate/route';
import { PATCH as patchChat } from '@/app/api/chats/[id]/route';
import { POST as reflect } from '@/app/api/chats/[id]/reflect/route';
import { characterService } from '@/services/character-service';
import { chatService } from '@/services/chat-service';
import { diaryService } from '@/services/diary-service';
import { markOf } from '@/lib/meeting-context';
import { llmService } from '@/services/llm-service';
import { memoryService } from '@/services/memory-service';
import { meetingCast, retainMeeting, runMeetingMaintenance } from '@/services/meeting-memory';
import { meetingService } from '@/services/meeting-service';
import { reminderService } from '@/services/reminder-service';
import * as webSearch from '@/services/web-search';
import { addCharacter, params, request } from '../helpers/fixtures';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); (CONFIG as { MEMORY_DIGEST: boolean }).MEMORY_DIGEST = true; (CONFIG as { WEB_SEARCH: boolean }).WEB_SEARCH = false; });

async function cast() {
    const mara = await addCharacter('Mara', { description: 'Mara keeps bees. SECRET-MARA-CARD', personality: 'dry', appearance: 'tall, red scarf', systemPrompt: 'MARA-RULES' });
    const ines = await addCharacter('Ines', { description: 'Ines repairs clocks. SECRET-INES-CARD', personality: 'warm', appearance: 'short, grey coat', systemPrompt: 'INES-RULES' });
    const [sam] = await db.insert(personas).values({ name: 'Sam', description: 'Sam bakes bread.' } as typeof personas.$inferInsert).returning();
    await db.insert(relationshipProfiles).values([
        { characterId: mara.id, personaId: sam.id, content: 'MARA-NOTES: Sam is allergic to wasps.' },
        { characterId: ines.id, personaId: sam.id, content: 'INES-NOTES: Sam collects watches.' },
    ]);
    return { mara, ines, sam };
}

async function meeting(extra: Record<string, unknown> = {}) {
    const people = await cast();
    const res = await createMeeting(request('/api/meetings', 'POST', { characterIds: [people.mara.id, people.ines.id], personaId: people.sam.id, scenario: 'They meet at the market. {{user}} introduced them.', ...extra }));
    expect(res.status).toBe(201);
    return { ...people, session: await res.json() as typeof chatSessions.$inferSelect };
}

/** The chat model says `lines` in turn; returns the prompts it was given, as lists of messages. */
function model(...lines: string[]) {
    const prompts: { role: string; content: string }[][] = [];
    let next = 0;
    vi.spyOn(llmService, 'chatStream').mockImplementation(async function* (_model, messages) {
        prompts.push(messages.map(m => ({ role: m.role, content: m.content })));
        yield lines[Math.min(next++, lines.length - 1)];
    });
    vi.spyOn(memoryService, 'recallForContext').mockResolvedValue({ memories: [], total: 0 });
    return prompts;
}

const speak = async (id: number, body: Record<string, unknown>) => turn(request(`/api/meetings/${id}/turn`, 'POST', { stream: false, ...body }), params(id));
const text = (prompt: { content: string }[]) => prompt.map(m => m.content).join('\n');

describe('creating a meeting', () => {
    it('stores it as its own kind of session, with both characters', async () => {
        const { session, mara, ines, sam } = await meeting();
        expect(session).toMatchObject({ kind: 'meeting', characterId: mara.id, personaId: sam.id, userPresent: true });
        expect(JSON.parse(session.participants!)).toEqual([mara.id, ines.id]);
        expect(await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id))).toEqual([]);

        const { meetings: listed, lastPersonaId } = await (await listMeetings()).json();
        expect(lastPersonaId).toBe(sam.id);
        expect(listed.find((m: { id: number }) => m.id === session.id).cast.map((c: { name: string }) => c.name)).toEqual(['Mara', 'Ines']);
        const view = await (await getMeeting(request(`/api/meetings/${session.id}`), params(session.id))).json();
        expect(view.cast[0]).toEqual({ id: mara.id, name: 'Mara', avatarPath: null, appearance: 'tall, red scarf' });
    });

    it('refuses one character twice, a missing scene, an unknown character and a persona that is one of the two', async () => {
        const { mara, ines } = await cast();
        const make = (body: Record<string, unknown>) => createMeeting(request('/api/meetings', 'POST', body));
        expect((await make({ characterIds: [mara.id, mara.id], scenario: 'x' })).status).toBe(400);
        expect((await make({ characterIds: [mara.id], scenario: 'x' })).status).toBe(400);
        expect((await make({ characterIds: [mara.id, ines.id], scenario: '  ' })).status).toBe(400);
        expect((await make({ characterIds: [mara.id, 999999], scenario: 'x' })).status).toBe(404);
        const [asInes] = await db.insert(personas).values({ name: 'Ines', characterId: ines.id } as typeof personas.$inferInsert).returning();
        expect((await make({ characterIds: [mara.id, ines.id], personaId: asInes.id, scenario: 'x' })).status).toBe(400);
    });

    it('is not reachable as a meeting when it is an ordinary chat', async () => {
        const { mara } = await cast();
        const [plain] = await db.insert(chatSessions).values({ characterId: mara.id }).returning();
        expect((await getMeeting(request(`/api/meetings/${plain.id}`), params(plain.id))).status).toBe(404);
        expect((await deleteMeeting(request(`/api/meetings/${plain.id}`, 'DELETE'), params(plain.id))).status).toBe(404);
        expect((await speak(plain.id, { speakerId: mara.id })).status).toBe(404);
        expect(await chatService.getSessionById(plain.id)).not.toBeNull();
    });
});

describe('a line in a meeting', () => {
    it('is written from the speaker\'s side only', async () => {
        const { session, mara, ines } = await meeting();
        const prompts = model('Hello, I am Mara.', 'And I am Ines.');
        const recall = vi.mocked(memoryService.recallForContext);

        const first = await (await speak(session.id, { speakerId: mara.id })).json();
        expect(first.assistantMessage).toMatchObject({ role: 'assistant', content: 'Hello, I am Mara.', name: 'Mara', characterId: mara.id });
        const maraPrompt = text(prompts[0]);
        expect(maraPrompt).toContain('You are Mara');
        expect(maraPrompt).toContain('SECRET-MARA-CARD');
        expect(maraPrompt).toContain('MARA-NOTES');
        expect(maraPrompt).toContain('MARA-RULES');
        expect(maraPrompt).toContain('What Mara can see of Ines: short, grey coat');
        expect(maraPrompt).toContain('They meet at the market. Sam introduced them.');
        expect(maraPrompt).toContain('Sam bakes bread.');
        // Nothing of the other character's card, notes or rules.
        expect(maraPrompt).not.toContain('SECRET-INES-CARD');
        expect(maraPrompt).not.toContain('INES-NOTES');
        expect(maraPrompt).not.toContain('INES-RULES');
        expect(recall.mock.calls.map(call => call[0])).toEqual([mara.id]);

        await speak(session.id, { speakerId: ines.id });
        const inesPrompt = text(prompts[1]);
        expect(inesPrompt).toContain('You are Ines');
        expect(inesPrompt).toContain('INES-NOTES');
        expect(inesPrompt).not.toContain('SECRET-MARA-CARD');
        expect(inesPrompt).not.toContain('MARA-NOTES');
        expect(recall.mock.calls.map(call => call[0])).toEqual([mara.id, ines.id]);
        // What Mara said reaches Ines as someone else's line, with her name on it.
        expect(prompts[1][prompts[1].length - 1]).toEqual({ role: 'user', content: 'Mara: Hello, I am Mara.' });
    });

    it('gives each speaker their own lines as theirs and the rest as the others\'', async () => {
        const { session, mara, ines } = await meeting();
        const prompts = model('One.', 'Two.', 'Three.', 'Four.');
        await speak(session.id, { speakerId: mara.id });
        await speak(session.id, { speakerId: ines.id, say: 'Hi both.' });
        await speak(session.id, { speakerId: ines.id });
        await speak(session.id, { speakerId: mara.id });

        const last = prompts[3].filter(m => m.role !== 'system');
        expect(last).toEqual([
            { role: 'user', content: '(The scene is under way.)' },
            { role: 'assistant', content: 'One.' },
            { role: 'user', content: 'Sam: Hi both.\n\nInes: Two.\n\nInes: Three.' },
        ]);
        // Ines speaking twice in a row: her own last line is hers, and she is told to go on.
        expect(prompts[2].filter(m => m.role !== 'system').slice(-2)).toEqual([
            { role: 'assistant', content: 'Two.' },
            { role: 'user', content: '(Nobody else speaks. Ines goes on.)' },
        ]);
        // The first line of all has nothing before it.
        expect(prompts[0].filter(m => m.role !== 'system')).toEqual([{ role: 'user', content: '(The scene begins. Mara is the first to speak.)' }]);
    });

    it('keeps a direction out of the scene and uses it again when the line is rewritten', async () => {
        const { session, mara, ines } = await meeting();
        const prompts = model('How did you two meet?', 'Tell me, how did you meet him?', 'Fine.');
        const made = await (await speak(session.id, { speakerId: mara.id, direction: 'Mara asks how\nthey met' })).json();
        expect(made.assistantMessage.direction).toBe('Mara asks how they met');
        expect(made.userMessage).toBeNull();
        expect(text(prompts[0])).toContain('The author of the scene has decided what happens next: Mara asks how they met');
        // Said again under the last thing in the prompt, where the model starts writing.
        expect(prompts[0][prompts[0].length - 1].content).toContain('(What happens next, decided by the author of the scene: Mara asks how they met. Mara\'s reply plays this out now.)');

        const again = await (await speak(session.id, { regenerate: made.assistantMessage.id })).json();
        expect(again.message).toMatchObject({ id: made.assistantMessage.id, content: 'Tell me, how did you meet him?', currentIndex: 1 });
        expect(JSON.parse(again.message.swipes)).toEqual(['How did you two meet?', 'Tell me, how did you meet him?']);
        expect(text(prompts[1])).toContain('Mara asks how they met');

        await speak(session.id, { speakerId: ines.id });
        expect(text(prompts[2])).not.toContain('Mara asks how they met');
        expect((await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id))).map(m => m.role)).toEqual(['assistant', 'assistant']);
    });

    it('lets the user speak only when they are in the scene', async () => {
        const { session, mara } = await meeting({ userPresent: false });
        const prompts = model('Just us, then.');
        const refused = await speak(session.id, { speakerId: mara.id, say: 'Hello' });
        expect(refused.status).toBe(400);
        expect(await chatService.getMessages(session.id)).toEqual([]);

        await speak(session.id, { speakerId: mara.id });
        expect(text(prompts[0])).toContain('Sam is not there and hears none of it');
        expect(text(prompts[0])).toContain('Sam is not in this scene.');

        expect((await patchMeeting(request(`/api/meetings/${session.id}`, 'PATCH', { userPresent: true }), params(session.id))).status).toBe(200);
        const spoken = await (await speak(session.id, { speakerId: mara.id, say: 'Hello' })).json();
        expect(spoken.userMessage).toMatchObject({ role: 'user', content: 'Hello', name: 'Sam' });
        expect(text(prompts[1])).toContain('three people in the same conversation');
    });

    it('shows a picture one character made to the other as its description', async () => {
        const { session, mara, ines } = await meeting();
        const prompts = model('Look at this.\n\n[GENERATE_IMAGE: a jar of honey on a windowsill]', 'Lovely.', 'Yes.');
        const shown = await (await speak(session.id, { speakerId: mara.id })).json();
        await speak(session.id, { speakerId: ines.id });
        expect(prompts[1][prompts[1].length - 1].content).toBe('Mara: Look at this.\n\n(Shows a picture: a jar of honey on a windowsill)');

        // Once the picture exists, its tag has become a markdown image; the other still sees the description.
        await chatService.updateMessageContent(shown.assistantMessage.id, 'Look at this.\n\n![a jar of honey on a windowsill](/api/avatars/made_1.png)');
        await speak(session.id, { regenerate: (await chatService.getMessages(session.id))[1].id });
        expect(prompts[2][prompts[2].length - 1].content).toBe('Mara: Look at this.\n\n(Shows a picture: a jar of honey on a windowsill)');

        // A picture the user sent is described to both.
        await chatService.addMessage(session.id, 'user', 'See?\n\n![a loaf of bread on a board](/api/avatars/sent_abc.jpg)', undefined, 'Sam');
        await speak(session.id, { speakerId: mara.id });
        expect(text(prompts[3])).toContain('Sam: See?\n\n[Sent a picture. It shows: a loaf of bread on a board]');
    });

    it('does not hand one character\'s card to the other when the persona is linked to it afterwards', async () => {
        const { session, mara, ines, sam } = await meeting();
        const prompts = model('One.', 'Two.');
        await db.update(personas).set({ characterId: mara.id }).where(eq(personas.id, sam.id));
        await speak(session.id, { speakerId: ines.id });
        expect(text(prompts[0])).not.toContain('SECRET-MARA-CARD');
        await speak(session.id, { speakerId: mara.id });
        expect(text(prompts[1])).not.toContain('SECRET-INES-CARD');
    });

    it('releases the meeting after a request it refuses', async () => {
        const { session, mara } = await meeting({ userPresent: false });
        model('One.');
        expect((await speak(session.id, { speakerId: 999999 })).status).toBe(400);
        expect((await speak(session.id, { speakerId: mara.id, say: 'Hello' })).status).toBe(400);
        expect((await speak(session.id, { speakerId: mara.id })).status).toBe(200);
    });

    it('saves nothing when the model writes nothing', async () => {
        const { session, mara } = await meeting();
        model('   ');
        expect((await speak(session.id, { speakerId: mara.id })).status).toBe(500);
        expect(await chatService.getMessages(session.id)).toEqual([]);
        expect(meetingService.begin(session.id)).toBe(true);
        meetingService.end(session.id);
    });

    it('stops the model at another speaker\'s name, whole or first', async () => {
        const { session, mara, ines } = await meeting();
        await db.update(characters).set({ name: 'Ines  Vale ' }).where(eq(characters.id, ines.id));
        model('One.');
        const stream = vi.mocked(llmService.chatStream);
        await speak(session.id, { speakerId: mara.id });
        expect((stream.mock.calls[0][2] as { stop: string[] }).stop).toEqual(['\nInes Vale:', '\nInes:', '\nSam:']);
    });

    it('counts a line of the user as having written to both characters', async () => {
        const { session, mara, ines, sam } = await meeting();
        model('One.');
        const wrote = vi.spyOn(reminderService, 'userWrote').mockResolvedValue(undefined as never);
        await speak(session.id, { speakerId: mara.id });
        expect(wrote).not.toHaveBeenCalled();
        await speak(session.id, { speakerId: ines.id, say: 'Hello.' });
        expect(wrote.mock.calls).toEqual([[mara.id, sam.id], [ines.id, sam.id]]);
    });

    it('lets both characters search the internet only in a meeting that allows it', async () => {
        (CONFIG as { WEB_SEARCH: boolean }).WEB_SEARCH = true;
        const { session, mara, ines } = await meeting();
        const prompts = model('No search here.');
        await speak(session.id, { speakerId: mara.id });
        expect(text(prompts[0])).not.toContain('[SEARCH:');

        expect((await patchMeeting(request(`/api/meetings/${session.id}`, 'PATCH', { webSearch: true }), params(session.id))).status).toBe(200);
        const found = vi.spyOn(webSearch, 'research').mockResolvedValue({ query: 'honey prices', text: 'FOUND-ONLINE: honey is 9 a jar.', sources: [{ title: 'Prices', url: 'https://example.org/honey' }] });
        const asked: { role: string; content: string }[][] = [];
        let call = 0;
        vi.mocked(llmService.chatStream).mockImplementation(async function* (_model, messages) {
            asked.push(messages.map(m => ({ role: m.role, content: m.content })));
            yield call++ === 0 ? '[SEARCH: honey prices]' : 'A jar is nine now.';
        });
        const line = await (await speak(session.id, { speakerId: ines.id })).json();

        expect(found).toHaveBeenCalledWith('honey prices');
        expect(text(asked[0])).toContain('[Web Search]\nInes can look things up');
        expect(text(asked[0])).toContain('[Tools] Ines can search the web');
        // The findings ride on the last thing said, marked as reference material, and the reminder to search is gone.
        expect(asked[1][asked[1].length - 1].content).toContain('FOUND-ONLINE');
        expect(asked[1][asked[1].length - 1].content).toContain('Reply to Mara and Sam as Ines');
        expect(text(asked[1])).not.toContain('[Tools]');
        expect(line.assistantMessage.content).toBe('A jar is nine now.');
        expect(JSON.parse(line.assistantMessage.sources)).toEqual([[{ title: 'Prices', url: 'https://example.org/honey' }]]);

        // The other character gets what was said, never what was found.
        vi.mocked(llmService.chatStream).mockImplementation(async function* (_model, messages) {
            asked.push(messages.map(m => ({ role: m.role, content: m.content })));
            yield 'Good to know.';
        });
        await speak(session.id, { speakerId: mara.id });
        expect(text(asked[2])).toContain('Ines: A jar is nine now.');
        expect(text(asked[2])).not.toContain('FOUND-ONLINE');

        // Switched off on the server, the meeting's own switch does nothing.
        (CONFIG as { WEB_SEARCH: boolean }).WEB_SEARCH = false;
        await speak(session.id, { speakerId: ines.id });
        expect(text(asked[3])).not.toContain('[SEARCH:');
    });

    it('writes one line at a time', async () => {
        const { session, mara, ines } = await meeting();
        model('One.');
        expect(meetingService.begin(session.id)).toBe(true);
        expect((await speak(session.id, { speakerId: ines.id })).status).toBe(409);
        meetingService.end(session.id);
        expect((await speak(session.id, { speakerId: mara.id })).status).toBe(200);
        // Released again afterwards, also when the model fails.
        vi.mocked(llmService.chatStream).mockImplementation(async function* () { throw new Error('down'); });
        expect((await speak(session.id, { speakerId: ines.id })).status).toBe(500);
        expect(meetingService.begin(session.id)).toBe(true);
        meetingService.end(session.id);
    });

    it('refuses a speaker who is not in the meeting and a line that is not a character\'s', async () => {
        const { session, mara } = await meeting();
        model('One.');
        const stranger = await addCharacter('Otto', { description: 'd', personality: 'p' });
        expect((await speak(session.id, { speakerId: stranger.id })).status).toBe(400);
        expect((await speak(session.id, {})).status).toBe(400);
        const said = await (await speak(session.id, { speakerId: mara.id, say: 'Hi' })).json();
        expect((await speak(session.id, { regenerate: said.userMessage.id })).status).toBe(400);
        expect((await speak(session.id, { regenerate: 999999 })).status).toBe(400);
    });
});

describe('a meeting is not a chat', () => {
    it('is left out of the character\'s chats and refused by the chat routes', async () => {
        const { session, mara, ines } = await meeting();
        model('One.');
        const line = await (await speak(session.id, { speakerId: mara.id })).json();

        expect(await chatService.getSessionsByCharacterId(mara.id)).toEqual([]);
        expect(await chatService.getSessionsByCharacterId(ines.id)).toEqual([]);
        expect((await chat(request('/api/chat', 'POST', { sessionId: session.id, content: 'Hi', stream: false }))).status).toBe(400);
        expect((await regenerateChat(request('/api/chat/regenerate', 'POST', { messageId: line.assistantMessage.id, stream: false }))).status).toBe(400);
        expect((await chatService.getMessages(session.id)).length).toBe(1);
    });

    it('cannot be turned into one, or a chat into a meeting, through the chat settings', async () => {
        const { session, mara } = await meeting();
        const refused = await patchChat(request(`/api/chats/${session.id}`, 'PATCH', { kind: 'chat', participants: '[1]', name: 'Renamed', personaId: 999 }), params(session.id));
        expect(refused.status).toBe(400);
        expect(await chatService.getSessionById(session.id)).toMatchObject({ kind: 'meeting', participants: session.participants, name: null, personaId: session.personaId });
        expect((await reflect(request(`/api/chats/${session.id}/reflect`, 'POST'), params(session.id))).status).toBe(400);
        const [plain] = await db.insert(chatSessions).values({ characterId: mara.id }).returning();
        await patchChat(request(`/api/chats/${plain.id}`, 'PATCH', { kind: 'meeting', participants: '[1,2]' }), params(plain.id));
        expect(await chatService.getSessionById(plain.id)).toMatchObject({ kind: 'chat', participants: null });
    });

    it('never receives a reminder', async () => {
        const { session, mara, sam } = await meeting();
        await db.update(chatSessions).set({ updatedAt: '2999-01-01T00:00:00.000Z' }).where(eq(chatSessions.id, session.id));
        vi.spyOn(memoryService, 'recallForContext').mockResolvedValue({ memories: [], total: 0 });
        vi.spyOn(llmService, 'chat').mockResolvedValue('Time for your walk.');
        const now = new Date();
        const [row] = await db.insert(reminders).values({ characterId: mara.id, personaId: sam.id, kind: 'once', text: 'walk', at: now.toISOString(), nextDueAt: now.toISOString() } as typeof reminders.$inferInsert).returning();
        await db.update(characters).set({ canReachOut: true }).where(eq(characters.id, mara.id));

        expect(await reminderService.deliver(row, now)).toBe('sent');
        expect(await chatService.getMessages(session.id)).toEqual([]);
        const [own] = await chatService.getSessionsByCharacterId(mara.id);
        expect((await chatService.getMessages(own.id)).map(m => m.content)).toEqual(['Time for your walk.']);
    });

    it('goes when either of its characters is deleted', async () => {
        const { session, ines, mara } = await meeting();
        vi.spyOn(memoryService, 'deleteMemoryBank').mockResolvedValue(undefined as never);
        await characterService.delete(ines.id);
        expect(await chatService.getSessionById(session.id)).toBeNull();
        expect(await characterService.getById(mara.id)).toBeTruthy();
    });
});

describe('what each character remembers of a meeting', () => {
    async function played() {
        const made = await meeting();
        model('Line.');
        for (let i = 0; i < 3; i++) {
            await speak(made.session.id, { speakerId: made.mara.id });
            await speak(made.session.id, { speakerId: made.ines.id });
        }
        const session = (await chatService.getSessionById(made.session.id))!;
        return { ...made, session, all: await chatService.getMessages(session.id) };
    }

    it('is two sets of notes, each in its own memory', async () => {
        const { session, mara, ines, sam, all } = await played();
        const questions: string[] = [];
        vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages) => {
            questions.push(messages[0].content);
            const self = /a scene in which (\w+) met/.exec(messages[0].content)![1];
            return JSON.stringify({ people: [`${self} learned something.`], plans: [], changes: [], pastime: '' });
        });
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);

        await retainMeeting(session, await meetingCast(session), sam, all);

        expect(questions.length).toBe(2);
        expect(questions[0]).toContain('a scene in which Mara met Ines');
        expect(questions[0]).toContain('Sam, whom both of them know, was there too.');
        expect(questions[1]).toContain('a scene in which Ines met Mara');
        expect(retain.mock.calls.map(call => [call[0], call[5], call[6]])).toEqual([
            [mara.id, 'Mara learned something.', 'Notes on a scene in which Mara met Ines with Sam'],
            [ines.id, 'Ines learned something.', 'Notes on a scene in which Ines met Mara with Sam'],
        ]);
        // The newest line waits: it may still be rewritten.
        const after = (await chatService.getSessionById(session.id))!;
        expect([markOf(after, mara.id, 'retained'), markOf(after, ines.id, 'retained')]).toEqual([all[all.length - 2].id, all[all.length - 2].id]);
        // Both sets of notes were written before either was stored, so the two models are not swapped back and forth.
        expect(Math.max(...vi.mocked(llmService.chat).mock.invocationCallOrder)).toBeLessThan(Math.min(...retain.mock.invocationCallOrder));
    });

    it('is tried again only for the one whose notes failed', async () => {
        const { session, mara, ines, sam, all } = await played();
        vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: ['A fact.'], plans: [], changes: [], pastime: '' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true);
        await retainMeeting(session, await meetingCast(session), sam, all);
        const after = (await chatService.getSessionById(session.id))!;
        expect([markOf(after, mara.id, 'retained'), markOf(after, ines.id, 'retained')]).toEqual([all[all.length - 2].id, 0]);

        await retainMeeting(after, await meetingCast(after), sam, all);
        expect(retain.mock.calls.map(call => call[0])).toEqual([mara.id, ines.id, ines.id]);
        const done = (await chatService.getSessionById(session.id))!;
        expect(markOf(done, ines.id, 'retained')).toBe(all[all.length - 2].id);
    });

    it('moves on without storing anything when there was nothing worth keeping', async () => {
        const { session, mara, sam, all } = await played();
        vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: [], plans: [], changes: [], pastime: '' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        await retainMeeting(session, await meetingCast(session), sam, all);
        expect(retain).not.toHaveBeenCalled();
        expect(markOf((await chatService.getSessionById(session.id))!, mara.id, 'retained')).toBe(all[all.length - 2].id);
    });

    it('is taken back to the last line left when lines are deleted', async () => {
        const { session, mara, ines, all } = await played();
        chatService.setCharacterMark(session.id, mara.id, 'retained', all[4].id);
        chatService.setCharacterMark(session.id, mara.id, 'diary', all[1].id);
        chatService.setCharacterMark(session.id, ines.id, 'retained', all[5].id);
        await chatService.deleteMessageFrom(all[3].id);
        const after = (await chatService.getSessionById(session.id))!;
        expect([markOf(after, mara.id, 'retained'), markOf(after, mara.id, 'diary'), markOf(after, ines.id, 'retained')]).toEqual([all[2].id, all[1].id, all[2].id]);
    });

    it('waits until there is enough that is new', async () => {
        const { session, sam, all } = await played();
        const chatModel = vi.spyOn(llmService, 'chat');
        for (const c of await meetingCast(session)) chatService.setCharacterMark(session.id, c.id, 'retained', all[2].id);
        const marked = (await chatService.getSessionById(session.id))!;
        await retainMeeting(marked, await meetingCast(marked), sam, all);
        expect(chatModel).not.toHaveBeenCalled();
    });

    it('is a diary entry for each of them once the meeting has been quiet', async () => {
        const { session, mara, ines } = await played();
        await db.update(chatMessages).set({ createdAt: '2026-12-30 19:00:00' }).where(eq(chatMessages.sessionId, session.id));
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-31T09:00:00Z'));
        const asked: string[] = [];
        vi.spyOn(llmService, 'chat').mockImplementation(async (_model, messages) => {
            asked.push(messages[0].content);
            return 'I met someone new at the market today and we talked for a long while about Sam.';
        });
        vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        (CONFIG as { MEMORY_DIGEST: boolean }).MEMORY_DIGEST = false;

        await runMeetingMaintenance(session.id);

        const entries = await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, session.id));
        expect(entries.map(e => e.characterId).sort()).toEqual([mara.id, ines.id].sort());
        expect(asked.find(q => q.startsWith('You are Mara'))).toContain('Below is a scene in which you met Ines, with Sam there from');
        expect(asked.find(q => q.startsWith('You are Ines'))).toContain('Below is a scene in which you met Mara, with Sam there from');

        // Each has their own mark: a second pass writes nothing more.
        asked.length = 0;
        await diaryService.catchUp(mara.id);
        await diaryService.catchUp(ines.id);
        expect(asked).toEqual([]);
        expect((await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, session.id))).length).toBe(2);

        // An entry the user deletes stays deleted.
        await diaryService.remove(entries[0].id);
        await diaryService.catchUp(mara.id);
        await diaryService.catchUp(ines.id);
        expect(asked).toEqual([]);
        expect((await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, session.id))).length).toBe(1);
    });

    it('has no diary entry for a sitting that was too short, and still gets one for the next', async () => {
        const { session, mara, all } = await played();
        await db.update(chatMessages).set({ createdAt: '2026-12-29 08:00:00' }).where(eq(chatMessages.id, all[0].id));
        for (const m of all.slice(1)) await db.update(chatMessages).set({ createdAt: '2026-12-30 19:00:00' }).where(eq(chatMessages.id, m.id));
        await chatService.addMessage(session.id, 'assistant', 'One more.', undefined, 'Ines', false, null, { characterId: all[1].characterId! });
        const latest = (await chatService.getMessages(session.id)).at(-1)!;
        await db.update(chatMessages).set({ createdAt: '2026-12-30 19:05:00' }).where(eq(chatMessages.id, latest.id));
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-31T09:00:00Z'));
        vi.spyOn(llmService, 'chat').mockResolvedValue('We met again at the market and this time we talked for much longer.');

        await diaryService.catchUp(mara.id); // passes over the single line of the first day
        expect(await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, session.id))).toEqual([]);
        await diaryService.catchUp(mara.id);
        const [entry] = await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, session.id));
        expect(entry).toMatchObject({ characterId: mara.id, fromMessageId: all[1].id, toMessageId: latest.id });
    });
});
