import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { TimeoutError, withTimeout } from '@/lib/timeout';
import { llmService } from '@/services/llm-service';
import { adoptAvatar } from '@/lib/avatar-files';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('withTimeout', () => {
    it('passes a quick result through and gives up on a slow one', async () => {
        expect(await withTimeout(Promise.resolve(7), 50, 'x')).toBe(7);
        await expect(withTimeout(new Promise(() => { }), 10, 'Memory recall')).rejects.toBeInstanceOf(TimeoutError);
        await expect(withTimeout(Promise.reject(new Error('boom')), 50, 'x')).rejects.toThrow('boom');
    });
});

describe('a streamed reply', () => {
    const stream = (lines: object[]) => ({
        ok: true,
        body: new Response(lines.map(l => JSON.stringify(l) + '\n').join('')).body,
    });
    const collect = async () => {
        let text = '';
        for await (const piece of llmService.chatStream('m', [{ role: 'user', content: 'hi' }])) text += piece;
        return text;
    };

    it('is complete when the model says it is done', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => stream([{ message: { content: 'Hel' } }, { message: { content: 'lo' } }, { done: true, eval_count: 2 }])));
        expect(await collect()).toBe('Hello');
    });

    it('is an error when it stops without the model saying so', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => stream([{ message: { content: 'Hel' } }])));
        await expect(collect()).rejects.toThrow(/before the reply was complete/);
    });
});

describe('adoptAvatar', () => {
    // A throwaway folder stands in for the app folder, so the real public folders are left alone.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mellowcake-avatar-'));
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
    const pub = (...parts: string[]) => path.join(root, 'public', ...parts);

    it('moves a generated picture into the characters folder', () => {
        vi.spyOn(process, 'cwd').mockReturnValue(root);
        fs.mkdirSync(pub('imagen-cache'), { recursive: true });
        fs.writeFileSync(pub('imagen-cache', 'img_1_test.png'), 'png');

        const stored = adoptAvatar('/api/avatars/img_1_test.png', 'Test Name!') as string;

        expect(stored).toMatch(/^\/api\/avatars\/test_name__\d+\.png$/);
        expect(fs.existsSync(pub('characters', path.basename(stored)))).toBe(true);
        expect(fs.existsSync(pub('imagen-cache', 'img_1_test.png'))).toBe(false);
        // Already settled: left as it is.
        expect(adoptAvatar(stored, 'Test Name!')).toBe(stored);
    });

    it('leaves other paths alone and refuses unsafe ones', () => {
        vi.spyOn(process, 'cwd').mockReturnValue(root);
        expect(adoptAvatar('/characters/card.png', 'x')).toBe('/characters/card.png');
        expect(adoptAvatar(undefined, 'x')).toBeUndefined();
        expect(adoptAvatar('/api/avatars/../../etc/passwd', 'x')).toBeNull();
    });
});
