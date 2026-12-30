import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters, chatMessages, chatSessions, diaryEntries, personas, relationshipProfiles, reminderRuns, reminders } from '@/lib/db/schema';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { chatService } from '@/services/chat-service';
import { lorebookService, LorebookNameTaken } from '@/services/lorebook-service';
import { memoryService } from '@/services/memory-service';
import { llmService } from '@/services/llm-service';
import { diaryService } from '@/services/diary-service';
import { addCharacter } from '../helpers/fixtures';

// Everything here runs against the temporary database that tests/helpers/setup.ts creates.
vi.spyOn(memoryService, 'deleteMemoryBank').mockResolvedValue(undefined as never);

const character = (name: string, extra: Partial<typeof characters.$inferInsert> = {}) =>
    addCharacter(name, { description: 'd', personality: 'p', ...extra });
const session = async (characterId: number, personaId?: number) =>
    (await db.insert(chatSessions).values({ characterId, personaId }).returning())[0];
const say = async (sessionId: number, role: 'user' | 'assistant', content: string) =>
    (await db.insert(chatMessages).values({ sessionId, role, content }).returning())[0];
const one = async <T>(rows: Promise<T[]>) => (await rows)[0];

describe('deleting a character', () => {
    it('goes through when its linked persona is used in a chat with someone else', async () => {
        const doomed = await character('Doomed');
        const other = await character('Other');
        const [persona] = await db.insert(personas).values({ name: 'Me', characterId: doomed.id }).returning();
        const own = await session(doomed.id, persona.id);
        await say(own.id, 'user', 'hello');
        const elsewhere = await session(other.id, persona.id);
        await say(elsewhere.id, 'user', 'hi there');
        await db.insert(relationshipProfiles).values({ characterId: doomed.id, personaId: persona.id, content: 'notes' });

        expect(await characterService.delete(doomed.id)).toBe(true);

        expect(await characterService.getById(doomed.id)).toBeFalsy();
        expect(await db.select().from(chatSessions).where(eq(chatSessions.characterId, doomed.id))).toHaveLength(0);
        expect(await db.select().from(chatMessages).where(eq(chatMessages.sessionId, own.id))).toHaveLength(0);
        // The persona and the other chat survive; the persona is no longer tied to the character.
        expect((await one(db.select().from(personas).where(eq(personas.id, persona.id)))).characterId).toBeNull();
        expect(await db.select().from(chatMessages).where(eq(chatMessages.sessionId, elsewhere.id))).toHaveLength(1);
    });

    it('reports a character that does not exist', async () => {
        expect(await characterService.delete(987654)).toBe(false);
    });

    it('takes its lorebooks along only when no other character uses them', async () => {
        await lorebookService.create({ name: 'Private lore' });
        await lorebookService.create({ name: 'Shared lore' });
        const doomed = await character('Bookish', { lorebooks: JSON.stringify(['Private lore', 'Shared lore']) });
        const keeper = await character('Keeper', { lorebooks: JSON.stringify(['Shared lore']) });

        await characterService.delete(doomed.id, true);

        expect(await lorebookService.getByName('Private lore')).toBeUndefined();
        expect(await lorebookService.getByName('Shared lore')).toBeDefined();
        expect((await characterService.getById(keeper.id))?.lorebooks).toBe(JSON.stringify(['Shared lore']));
    });
});

describe('deleting a persona', () => {
    it('works when chats use it, and those chats fall back to no persona', async () => {
        const c = await character('Host');
        const [persona] = await db.insert(personas).values({ name: 'Guest' }).returning();
        const chat = await session(c.id, persona.id);
        await db.insert(diaryEntries).values({ characterId: c.id, personaId: persona.id, content: 'x', entryDate: new Date().toISOString() });
        await db.insert(relationshipProfiles).values({ characterId: c.id, personaId: persona.id, content: 'notes' });
        const [reminder] = await db.insert(reminders).values({ characterId: c.id, personaId: persona.id, kind: 'fixed', text: 'squats', days: '[1]', time: '07:30' }).returning();
        await db.insert(reminderRuns).values({ reminderId: reminder.id, dueAt: new Date().toISOString(), sentAt: new Date().toISOString() });

        await personaService.delete(persona.id);

        expect(await personaService.getById(persona.id)).toBeNull();
        // Its reminders had nobody left to go to.
        expect(await db.select().from(reminders).where(eq(reminders.personaId, persona.id))).toHaveLength(0);
        expect(await db.select().from(reminderRuns).where(eq(reminderRuns.reminderId, reminder.id))).toHaveLength(0);
        expect((await one(db.select().from(chatSessions).where(eq(chatSessions.id, chat.id)))).personaId).toBeNull();
        // The diary is the character's own and outlives the persona.
        expect(await db.select().from(diaryEntries).where(eq(diaryEntries.personaId, persona.id))).toHaveLength(1);
        expect(await db.select().from(relationshipProfiles).where(eq(relationshipProfiles.personaId, persona.id))).toHaveLength(0);
    });
});

describe('lorebook names', () => {
    it('gives a second book of the same name a name of its own', async () => {
        const first = await lorebookService.create({ name: 'Twin' });
        const second = await lorebookService.create({ name: 'Twin' });
        expect(first.name).toBe('Twin');
        expect(second.name).toBe('Twin (2)');
    });

    it('refuses a rename onto a name that is taken', async () => {
        await lorebookService.create({ name: 'Taken' });
        const book = await lorebookService.create({ name: 'Mine' });
        await expect(lorebookService.update(book.id, { name: 'Taken' })).rejects.toBeInstanceOf(LorebookNameTaken);
    });

    it('carries a rename and a delete through to characters and chats', async () => {
        const book = await lorebookService.create({ name: 'Old name' });
        const c = await character('Reader', { lorebooks: JSON.stringify(['Old name', 'Other']) });
        const chat = (await db.insert(chatSessions).values({ characterId: c.id, lorebooks: JSON.stringify(['Old name']) }).returning())[0];

        await lorebookService.update(book.id, { name: 'New name' });
        expect((await characterService.getById(c.id))?.lorebooks).toBe(JSON.stringify(['New name', 'Other']));
        expect((await chatService.getSessionById(chat.id))?.lorebooks).toBe(JSON.stringify(['New name']));

        await lorebookService.delete(book.id);
        expect((await characterService.getById(c.id))?.lorebooks).toBe(JSON.stringify(['Other']));
        expect((await chatService.getSessionById(chat.id))?.lorebooks).toBe('[]');
    });
});

describe('deleting messages from a point', () => {
    it('takes back the summary and the marks that covered the erased part', async () => {
        const c = await character('Talker');
        const chat = await session(c.id);
        const ids: number[] = [];
        for (let i = 0; i < 6; i++) ids.push((await say(chat.id, i % 2 ? 'assistant' : 'user', `m${i}`)).id);
        await db.update(chatSessions).set({
            summary: 'covers everything', summarizedUpToMessageId: ids[3], contextStartMessageId: ids[4],
            lastRetainedMessageId: ids[5], lastProfiledMessageId: ids[1], lastDiaryMessageId: ids[5], userTurnCount: 3,
        }).where(eq(chatSessions.id, chat.id));
        await db.insert(diaryEntries).values([
            { characterId: c.id, sessionId: chat.id, content: 'early', fromMessageId: ids[0], toMessageId: ids[1], entryDate: 'x' },
            { characterId: c.id, sessionId: chat.id, content: 'erased', fromMessageId: ids[2], toMessageId: ids[5], entryDate: 'x' },
        ]);

        expect(await chatService.deleteMessageFrom(ids[2])).toBe(true);

        const after = (await chatService.getSessionById(chat.id))!;
        expect(await chatService.getMessages(chat.id)).toHaveLength(2);
        expect(after.summary).toBeNull();
        expect(after.summarizedUpToMessageId).toBeNull();
        expect(after.contextStartMessageId).toBeNull();
        expect(after.lastRetainedMessageId).toBe(ids[1]);
        expect(after.lastDiaryMessageId).toBe(ids[1]);
        expect(after.lastProfiledMessageId).toBe(ids[1]); // was before the cut: untouched
        expect(after.userTurnCount).toBe(1);
        expect((await db.select().from(diaryEntries).where(eq(diaryEntries.sessionId, chat.id))).map(d => d.content)).toEqual(['early']);
    });

    it('leaves a summary alone when only later messages go', async () => {
        const c = await character('Talker2');
        const chat = await session(c.id);
        const a = await say(chat.id, 'user', 'a');
        const b = await say(chat.id, 'assistant', 'b');
        const d = await say(chat.id, 'user', 'd');
        await db.update(chatSessions).set({ summary: 'early part', summarizedUpToMessageId: a.id, contextStartMessageId: b.id }).where(eq(chatSessions.id, chat.id));

        await chatService.deleteMessageFrom(d.id);

        const after = (await chatService.getSessionById(chat.id))!;
        expect(after.summary).toBe('early part');
        expect(after.contextStartMessageId).toBe(b.id);
    });
});

describe('summaries and reflections', () => {
    it('treats an empty summary from the model as a failure', async () => {
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue('   ');
        await expect(chatService.updateRollingSummary(null, [{ role: 'user', content: 'hello' }])).rejects.toThrow(/empty summary/);
        // Nothing worth summarising is not a failure.
        expect(await chatService.updateRollingSummary(null, [{ role: 'assistant', content: '[GENERATE_IMAGE: a cat]' }])).toBeNull();
        chat.mockRestore();
    });

    it('does not report success when no reflection was saved', async () => {
        const c = await character('Thinker', { lorebooks: JSON.stringify(['Thinker book']) });
        await lorebookService.create({ name: 'Thinker book' });
        const chat = await session(c.id);
        const reflect = vi.spyOn(memoryService, 'reflect').mockResolvedValue(null as never);
        expect((await chatService.generateSessionReflection(chat.id)).success).toBe(false);

        reflect.mockResolvedValue('I learned something' as never);
        const keywords = vi.spyOn(llmService, 'generate').mockResolvedValue('one, two');
        expect(await chatService.generateSessionReflection(chat.id)).toEqual({ success: true, lorebook: 'Thinker book' });
        expect((await lorebookService.getById((await lorebookService.getByName('Thinker book'))!.id))?.entries).toHaveLength(1);
        reflect.mockRestore();
        keywords.mockRestore();
    });
});

describe('the diary', () => {
    it('shows the character its recent entries whoever they were about', async () => {
        const c = await character('Diarist');
        await db.insert(diaryEntries).values([
            { characterId: c.id, personaId: 11, content: 'with Ann', entryDate: '2026-01-01T00:00:00Z' },
            { characterId: c.id, personaId: 22, content: 'with Bob', entryDate: '2026-01-02T00:00:00Z' },
            { characterId: c.id, personaId: 0, content: 'with User', entryDate: '2026-01-03T00:00:00Z' },
        ]);
        expect((await diaryService.recentForContext(c.id)).map(e => e.content)).toEqual(['with Ann', 'with Bob', 'with User']);
    });
});

describe('message order', () => {
    it('keeps messages saved within the same second in the order they were saved', async () => {
        const c = await character('Quick');
        const chat = await session(c.id);
        const stamp = '2026-01-01 00:00:00';
        const rows = await db.insert(chatMessages).values(
            ['first', 'second', 'third'].map(content => ({ sessionId: chat.id, role: 'user' as const, content, createdAt: stamp }))
        ).returning();
        expect((await chatService.getMessages(chat.id)).map(m => m.id)).toEqual(rows.map(r => r.id));
    });
});
