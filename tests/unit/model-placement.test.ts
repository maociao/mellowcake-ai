import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '@/config';
import * as pipeline from '@/services/chat-pipeline';
import * as llm from '@/services/llm-service';
import { MAX_USELESS_RELOADS, RETRY_AFTER_MS, placementBusy, resetPlacementState, restoreChatModel, settle } from '@/services/model-placement';

const GB = 1024 ** 3;

/**
 * A stand-in for Ollama: `shares` is the share of the chat model in VRAM after each load, in
 * order. Unloading takes it out of the list of loaded models; warming loads it again.
 */
function ollama(shares: number[], other: { comfyBusy?: boolean; keepsModel?: boolean } = {}) {
    let loaded = true;
    let load = 0;
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/ps')) {
            const share = shares[Math.min(load, shares.length - 1)];
            return Response.json({ models: loaded ? [{ name: CONFIG.OLLAMA_CHAT_MODEL, size: 16 * GB, size_vram: share * 16 * GB }] : [] });
        }
        if (url.endsWith('/api/generate')) {
            const body = JSON.parse(String(init?.body));
            if (body.keep_alive === 0) { calls.push('unload'); loaded = !!other.keepsModel; }
            return Response.json({});
        }
        if (url.endsWith('/queue')) return Response.json({ queue_running: other.comfyBusy ? [1] : [], queue_pending: [] });
        throw new Error(`unexpected ${url}`);
    });
    vi.spyOn(llm, 'warmModel').mockImplementation(async () => { calls.push('load'); loaded = true; load++; });
    return calls;
}

beforeEach(() => { resetPlacementState(); settle.pollMs = 0; settle.afterMs = 0; vi.spyOn(pipeline, 'chatActive').mockReturnValue(false); vi.spyOn(llm, 'generationsInFlight').mockReturnValue(0); });
afterEach(() => { vi.restoreAllMocks(); (CONFIG as { OLLAMA_KEEP_ON_GPU: boolean }).OLLAMA_KEEP_ON_GPU = true; });

describe('restoreChatModel', () => {
    it('leaves a model that is on the card alone', async () => {
        const calls = ollama([1]);
        expect(await restoreChatModel('test')).toBe('fine');
        expect(calls).toEqual([]);
    });

    it('unloads a model that sits on the CPU and loads it again', async () => {
        const calls = ollama([0.02, 1]);
        expect(await restoreChatModel('test')).toBe('reloaded');
        expect(calls).toEqual(['unload', 'load']);
    });

    it('does nothing when the model is not loaded', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ models: [] }));
        expect(await restoreChatModel('test')).toBe('not-loaded');
    });

    it('waits while a conversation is going on, unless a message is waiting for it', async () => {
        const calls = ollama([0.02, 1]);
        vi.spyOn(pipeline, 'chatActive').mockReturnValue(true);
        expect(await restoreChatModel('test')).toBe('busy');
        expect(calls).toEqual([]);
        expect(await restoreChatModel('test', { messageWaiting: true })).toBe('reloaded');
    });

    it('waits while a ComfyUI on this machine is generating', async () => {
        const before = CONFIG.COMFY_URL;
        (CONFIG as { COMFY_URL: string }).COMFY_URL = 'http://127.0.0.1:8188';
        try {
            const calls = ollama([0.02, 1], { comfyBusy: true });
            expect(await restoreChatModel('test', { messageWaiting: true })).toBe('busy');
            expect(calls).toEqual([]);
        } finally {
            (CONFIG as { COMFY_URL: string }).COMFY_URL = before;
        }
    });

    it('does not reload over and over a model that cannot fit', async () => {
        const calls = ollama([0.5]);
        const start = Date.now();
        expect(await restoreChatModel('test', { now: start })).toBe('no-better');
        // A minute later: nothing has changed, so nothing is tried.
        expect(await restoreChatModel('test', { now: start + 60_000 })).toBe('waiting');
        expect(calls).toEqual(['unload', 'load']);
        for (let i = 1; i < MAX_USELESS_RELOADS; i++) {
            expect(await restoreChatModel('test', { now: start + i * RETRY_AFTER_MS })).toBe('no-better');
        }
        // Tried often enough: it stays as it is.
        expect(await restoreChatModel('test', { now: start + 10 * RETRY_AFTER_MS })).toBe('waiting');
        expect(calls.filter(call => call === 'unload')).toHaveLength(MAX_USELESS_RELOADS);
    });

    it('acts again when a model that was back on the card is pushed off once more', async () => {
        const calls = ollama([0.02, 1, 0.02, 1]);
        expect(await restoreChatModel('test')).toBe('reloaded');
        expect(await restoreChatModel('test')).toBe('fine');
        // Something else reloads it onto the CPU.
        await llm.warmModel(CONFIG.OLLAMA_CHAT_MODEL);
        expect(await restoreChatModel('test')).toBe('reloaded');
        expect(calls.filter(call => call === 'unload')).toHaveLength(2);
    });

    it('can be switched off', async () => {
        (CONFIG as { OLLAMA_KEEP_ON_GPU: boolean }).OLLAMA_KEEP_ON_GPU = false;
        const calls = ollama([0.02, 1]);
        expect(await restoreChatModel('test')).toBe('off');
        expect(calls).toEqual([]);
    });

    it('does not unload while Ollama is answering something, even with a message waiting', async () => {
        const calls = ollama([0.02, 1]);
        vi.spyOn(llm, 'generationsInFlight').mockReturnValue(1);
        expect(await restoreChatModel('test', { messageWaiting: true })).toBe('busy');
        expect(calls).toEqual([]);
    });

    it('does not count an unload that Ollama put off as a reload that did not help', async () => {
        const calls = ollama([0.02, 1], { keepsModel: true });
        for (let i = 0; i < MAX_USELESS_RELOADS + 2; i++) expect(await restoreChatModel('test')).toBe('busy');
        expect(calls).not.toContain('load');
    });

    it('runs once for callers that arrive together, and counts as busy meanwhile', async () => {
        const calls = ollama([0.02, 1]);
        const both = Promise.all([restoreChatModel('one'), restoreChatModel('two', { messageWaiting: true })]);
        expect(placementBusy()).toBe(true);
        expect(pipeline.chatBusy(0)).toBe(true);
        expect(await both).toEqual(['reloaded', 'reloaded']);
        expect(calls).toEqual(['unload', 'load']);
        expect(placementBusy()).toBe(false);
    });

    it('tries again at once when the card has just been freed, but not for ever', async () => {
        const calls = ollama([0.5]);
        const start = Date.now();
        expect(await restoreChatModel('a message', { now: start, messageWaiting: true })).toBe('no-better');
        expect(await restoreChatModel('timer', { now: start + 5000 })).toBe('waiting');
        for (let i = 1; i < MAX_USELESS_RELOADS; i++) {
            expect(await restoreChatModel('comfy', { now: start + 6000 + i, cardFreed: true })).toBe('no-better');
        }
        expect(await restoreChatModel('comfy', { now: start + 9000, cardFreed: true })).toBe('waiting');
        expect(calls.filter(call => call === 'unload')).toHaveLength(MAX_USELESS_RELOADS);
    });

    it('reports failure, and does not repeat a refused unload every minute', async () => {
        const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => String(input).endsWith('/api/ps')
            ? Response.json({ models: [{ name: CONFIG.OLLAMA_CHAT_MODEL, size: GB, size_vram: 0 }] })
            : new Response('no', { status: 500 }));
        const start = Date.now();
        expect(await restoreChatModel('test', { now: start })).toBe('failed');
        expect(await restoreChatModel('test', { now: start + 60_000 })).toBe('waiting');
        expect(fetched.mock.calls.filter(call => String(call[0]).endsWith('/api/generate'))).toHaveLength(1);
    });
});

describe('generationsInFlight', () => {
    it('counts a request while Ollama is answering it, and a stream until it ends', async () => {
        vi.mocked(llm.generationsInFlight).mockRestore();
        const { llmService, generationsInFlight } = llm;
        let release: () => void = () => { };
        vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(Response.json({ message: { content: 'hi' } })); }));
        const answer = llmService.chat('m', [{ role: 'user', content: 'x' }]);
        expect(generationsInFlight()).toBe(1);
        release();
        await answer;
        expect(generationsInFlight()).toBe(0);

        const lines = ['{"message":{"content":"a"}}\n', '{"message":{"content":"b"},"done":true}\n'];
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new ReadableStream({
            pull(controller) {
                const line = lines.shift();
                if (line) controller.enqueue(new TextEncoder().encode(line));
                else controller.close();
            },
        })));
        const stream = llmService.chatStream('m', [{ role: 'user', content: 'x' }]);
        expect((await stream.next()).value).toBe('a');
        expect(generationsInFlight()).toBe(1);
        for await (const piece of stream) void piece;
        expect(generationsInFlight()).toBe(0);
    });

    it('forgets a request that was never finished', async () => {
        vi.mocked(llm.generationsInFlight).mockRestore();
        const { generationsInFlight } = llm;
        const flights = (globalThis as unknown as { __mellowcakeGenerations: Map<symbol, number> }).__mellowcakeGenerations;
        flights.set(Symbol('old'), Date.now() - 60 * 60_000);
        expect(generationsInFlight()).toBe(0);
    });
});
