import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '@/config';
import { eq } from 'drizzle-orm';
import { HindsightClient } from '@vectorize-io/hindsight-client';
import { db } from '@/lib/db';
import { chatMessages, chatSessions } from '@/lib/db/schema';
import { retainNewMessages, retainSlice } from '@/services/chat-pipeline';
import { addCharacter } from '../helpers/fixtures';
import { llmService } from '@/services/llm-service';
import { memoryService } from '@/services/memory-service';

afterEach(() => { vi.restoreAllMocks(); (CONFIG as { MEMORY_DIGEST: boolean }).MEMORY_DIGEST = true; });

const character = { id: 7, name: 'Zoe' } as Parameters<typeof retainSlice>[0];
const slice = [
    { id: 1, role: 'user', content: 'Is it alive?', createdAt: '2026-12-30 19:00:00' },
    { id: 2, role: 'assistant', content: 'No.', createdAt: '2026-12-30 19:00:10' },
] as Parameters<typeof retainSlice>[3];

describe('retainSlice', () => {
    it('stores the notes, not the transcript', async () => {
        vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: [], plans: [], changes: [], pastime: 'Zoe and Matt played 20 Questions on December 30, 2026.' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        expect(await retainSlice(character, null, 5, slice, 'Matt')).toBe(true);
        expect(retain).toHaveBeenCalledTimes(1);
        expect(retain.mock.calls[0][5]).toBe('Zoe and Matt played 20 Questions on December 30, 2026.');
    });

    it('stores nothing and is done when nothing is worth keeping', async () => {
        vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: [], plans: [], changes: [], pastime: '' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        expect(await retainSlice(character, null, 5, slice, 'Matt')).toBe(true);
        expect(retain).not.toHaveBeenCalled();
    });

    it('stores nothing and asks to be tried again when the model fails', async () => {
        vi.spyOn(llmService, 'chat').mockRejectedValue(new Error('down'));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        expect(await retainSlice(character, null, 5, slice, 'Matt')).toBe(false);
        expect(retain).not.toHaveBeenCalled();
    });

    it('gives the same notes to the persona\'s own character', async () => {
        vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: ['Matt likes word games.'], plans: [], changes: [], pastime: '' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        const persona = { id: 2, name: 'Matt', characterId: 9 } as Parameters<typeof retainSlice>[1];
        await retainSlice(character, persona, 5, slice, 'Matt');
        expect(retain.mock.calls.map(call => [call[0], call[5]])).toEqual([[7, 'Matt likes word games.'], [9, 'Matt likes word games.']]);
    });

    it('sends the transcript as before when the digest is switched off', async () => {
        (CONFIG as { MEMORY_DIGEST: boolean }).MEMORY_DIGEST = false;
        const chat = vi.spyOn(llmService, 'chat');
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        expect(await retainSlice(character, null, 5, slice, 'Matt')).toBe(true);
        expect(chat).not.toHaveBeenCalled();
        expect(retain.mock.calls[0][5]).toBeUndefined();
    });

    it('falls back to the transcript for a long slice whose notes keep failing', async () => {
        vi.spyOn(llmService, 'chat').mockResolvedValue('{"people":["cut o');
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        const long = Array.from({ length: 41 }, (_, i) => ({ ...slice[i % 2], id: i + 1 })) as typeof slice;
        expect(await retainSlice(character, null, 5, long, 'Matt')).toBe(true);
        expect(retain).toHaveBeenCalledTimes(1);
        expect(retain.mock.calls[0][5]).toBeUndefined();
    });
});

describe('retainTranscript with notes', () => {
    it('stores the notes under the id of the slice', async () => {
        const retain = vi.spyOn(HindsightClient.prototype, 'retain').mockResolvedValue({ success: true } as never);
        expect(await memoryService.retainTranscript(7, 5, slice, 'Matt', 'Zoe', 'Matt likes word games.')).toBe(true);
        const [bank, text, options] = retain.mock.calls[0];
        expect(bank).toBe('character_7');
        expect(text).toBe('Matt likes word games.');
        expect(options).toMatchObject({ context: 'Notes on a conversation between Zoe and Matt', documentId: 'session-5-msgs-1-2' });
    });

    it('stores the transcript when there are no notes', async () => {
        const retain = vi.spyOn(HindsightClient.prototype, 'retain').mockResolvedValue({ success: true } as never);
        await memoryService.retainTranscript(7, 5, slice, 'Matt', 'Zoe');
        expect(retain.mock.calls[0][1]).toBe('Matt: Is it alive?\nZoe: No.');
        expect(retain.mock.calls[0][2]).toMatchObject({ context: 'Conversation between Zoe and Matt' });
    });
});

describe('the mark of what has been retained', () => {
    async function chatOf(count: number) {
        const zoe = await addCharacter('Zoe', { description: 'd', personality: 'p' });
        const [session] = await db.insert(chatSessions).values({ characterId: zoe.id }).returning();
        for (let i = 0; i < count; i++) {
            await db.insert(chatMessages).values({ sessionId: session.id, role: i % 2 === 0 ? 'user' : 'assistant', content: `message ${i}` } as typeof chatMessages.$inferInsert);
        }
        const all = await db.select().from(chatMessages).where(eq(chatMessages.sessionId, session.id)).orderBy(chatMessages.id);
        const mark = async () => (await db.select().from(chatSessions).where(eq(chatSessions.id, session.id)))[0].lastRetainedMessageId;
        return { zoe, session, all, mark };
    }
    const empty = JSON.stringify({ people: [], plans: [], changes: [], pastime: '' });

    it('moves on when nothing was worth keeping', async () => {
        const { zoe, session, all, mark } = await chatOf(7);
        vi.spyOn(llmService, 'chat').mockResolvedValue(empty);
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        await retainNewMessages(zoe, null, session.id, all, 0, 'Matt');
        expect(retain).not.toHaveBeenCalled();
        expect(await mark()).toBe(all[all.length - 1].id);
    });

    it('stays when the notes could not be written, and the next try covers the same messages', async () => {
        const { zoe, session, all, mark } = await chatOf(7);
        vi.spyOn(llmService, 'chat').mockRejectedValue(new Error('down'));
        vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        await retainNewMessages(zoe, null, session.id, all, 0, 'Matt');
        expect(await mark()).toBeNull();
    });

    it('waits for three messages from the user, and leaves the newest reply for next time', async () => {
        const { zoe, session, all, mark } = await chatOf(6);
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue(JSON.stringify({ people: ['Matt has a garden.'], plans: [], changes: [], pastime: '' }));
        const retain = vi.spyOn(memoryService, 'retainTranscript').mockResolvedValue(true);
        await retainNewMessages(zoe, null, session.id, all.slice(0, 4), 0, 'Matt');
        expect(chat).not.toHaveBeenCalled();
        await retainNewMessages(zoe, null, session.id, all, 0, 'Matt');
        expect(retain.mock.calls[0][2].map(m => m.id)).toEqual(all.slice(0, 5).map(m => m.id));
        expect(await mark()).toBe(all[4].id);
    });

    it('shows the model what came before the slice', async () => {
        const { zoe, session, all } = await chatOf(9);
        const chat = vi.spyOn(llmService, 'chat').mockResolvedValue(empty);
        await retainNewMessages(zoe, null, session.id, all, all[1].id, 'Matt');
        expect(chat.mock.calls[0][1][0].content).toMatch(/<earlier>[\s\S]*message 1\n<\/earlier>/);
    });
});
