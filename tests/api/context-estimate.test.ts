import { describe, expect, it } from 'vitest';
import { db, rawSqlite } from '@/lib/db';
import { chatMessages, chatSessions } from '@/lib/db/schema';
import { charsPerTokenFrom, contextManager, DEFAULT_CHARS_PER_TOKEN, estimateTokens, type PromptSample } from '@/lib/context-manager';
import { measuredCharsPerToken } from '@/services/chat-pipeline';
import { addCharacter } from '../helpers/fixtures';

const sample = (extra: Partial<PromptSample> = {}): PromptSample => ({ chars: 22000, messages: 30, tokens: 5240, limit: 8192, ...extra });
const many = (n: number, extra: Partial<PromptSample> = {}) => Array.from({ length: n }, () => sample(extra));

describe('charsPerTokenFrom', () => {
    it('keeps the cautious default until enough prompts were measured', () => {
        expect(charsPerTokenFrom([])).toBe(DEFAULT_CHARS_PER_TOKEN);
        expect(charsPerTokenFrom(many(4))).toBe(DEFAULT_CHARS_PER_TOKEN);
    });

    it('uses what was measured, with room to spare', () => {
        const measured = charsPerTokenFrom(many(6));
        expect(measured).toBeGreaterThan(3.9);
        // The estimate for the measured prompt itself still comes out above its real size.
        expect(estimateTokens('x'.repeat(22000), measured) + 8 * 30).toBeGreaterThan(5240);
    });

    it('goes by the densest prompt of the lot', () => {
        const dense = sample({ chars: 20000, tokens: 5600 });
        expect(charsPerTokenFrom([...many(6), dense])).toBeLessThan(charsPerTokenFrom(many(6)));
    });

    it('falls back to the default when a prompt filled the window', () => {
        expect(charsPerTokenFrom([...many(6), sample({ tokens: 8190 })])).toBe(DEFAULT_CHARS_PER_TOKEN);
    });

    it('never goes below the default or above the ceiling, and ignores records it cannot use', () => {
        expect(charsPerTokenFrom(many(6, { chars: 9000, tokens: 5000 }))).toBe(DEFAULT_CHARS_PER_TOKEN);
        expect(charsPerTokenFrom(many(6, { chars: 25500, tokens: 5000 }))).toBe(4.6);
        expect(charsPerTokenFrom([...many(6), sample({ tokens: 900 })])).toBe(DEFAULT_CHARS_PER_TOKEN);
        expect(charsPerTokenFrom(many(6, { tokens: 100 }))).toBe(DEFAULT_CHARS_PER_TOKEN);
        expect(charsPerTokenFrom([...many(4), sample({ messages: NaN }), sample({ chars: NaN })])).toBe(DEFAULT_CHARS_PER_TOKEN);
    });
});

describe('the history window', () => {
    const history = Array.from({ length: 120 }, (_, i) => ({
        id: i + 1, role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(60), name: i % 2 ? 'Ann' : 'Sam', createdAt: new Date().toISOString(),
    }));
    const input = {
        mode: 'chat' as const,
        character: { id: 1, name: 'Ann', description: 'd', personality: 'p' },
        persona: { id: 2, name: 'Sam' },
        history, numCtx: 8192, numPredict: 600,
    } as unknown as Parameters<typeof contextManager.buildChatMessages>[0];

    it('holds more of the conversation when the measured figure allows it, and still fits', () => {
        const cautious = contextManager.buildChatMessages(input);
        const measured = contextManager.buildChatMessages({ ...input, charsPerToken: 4.1 });
        expect(measured.messages.length).toBeGreaterThan(cautious.messages.length);
        expect(measured.estimatedTokens).toBeLessThanOrEqual(8192 - 600);
        expect(cautious.estimatedTokens).toBeLessThanOrEqual(8192 - 600);
    });
});

describe('measuredCharsPerToken', () => {
    it('reads the counts kept with the latest replies of that model only', async () => {
        const character = await addCharacter('Ann');
        const [session] = await db.insert(chatSessions).values({ characterId: character.id, name: 's' }).returning();
        const used = (model: string, tokens: number | null) => JSON.stringify({
            model, contextLimit: 8192, promptTokens: tokens,
            messages: Array.from({ length: 10 }, () => ({ role: 'user', content: 'x'.repeat(2000) })),
        });
        const add = (promptUsed: string | null) => db.insert(chatMessages).values({ sessionId: session.id, role: 'assistant', content: 'r', promptUsed });

        expect(measuredCharsPerToken('model-a')).toBe(DEFAULT_CHARS_PER_TOKEN);
        for (let i = 0; i < 6; i++) await add(used('model-a', 4700));
        await add('not json');
        await add(null);
        await add(used('model-a', null));
        const measured = measuredCharsPerToken('model-a');
        expect(measured).toBeGreaterThan(3.8);
        expect(measured).toBeLessThan(4.3);
        expect(measuredCharsPerToken('model-b')).toBe(DEFAULT_CHARS_PER_TOKEN);

        await add(used('model-a', 8192));
        expect(measuredCharsPerToken('model-a')).toBe(DEFAULT_CHARS_PER_TOKEN);
        rawSqlite.prepare('delete from chat_messages where session_id = ?').run(session.id);
    });
});
