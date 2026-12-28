import { describe, expect, it, vi } from 'vitest';
import { isAbort, waitForImage } from '@/lib/image-job';

const answers = (...list: unknown[]) => {
    let i = 0;
    return vi.fn(async () => {
        const body = list[Math.min(i++, list.length - 1)];
        if (body instanceof Error) throw body;
        return { ok: true, json: async () => body } as Response;
    }) as unknown as typeof fetch;
};
const fast = { intervalMs: 1 };

describe('waitForImage', () => {
    it('resolves with the picture once it is ready', async () => {
        const fetcher = answers({ status: 'processing' }, { status: 'processing' }, { status: 'completed', imagePath: '/api/avatars/a.png' });
        expect(await waitForImage('p1', { ...fast, fetcher })).toBe('/api/avatars/a.png');
        expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it('stops with the reason when the job fails', async () => {
        const fetcher = answers({ status: 'failed', error: 'out of memory' });
        await expect(waitForImage('p1', { ...fast, fetcher })).rejects.toThrow('out of memory');
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('gives up on a job the server has lost, but forgives a single miss', async () => {
        const lost = answers({ status: 'unknown' });
        await expect(waitForImage('p1', { ...fast, fetcher: lost })).rejects.toThrow(/lost/);
        expect(lost).toHaveBeenCalledTimes(3);

        const hiccup = answers({ status: 'unknown' }, new Error('network'), { status: 'processing' }, { status: 'completed', imagePath: '/x.png' });
        expect(await waitForImage('p1', { ...fast, fetcher: hiccup })).toBe('/x.png');
    });

    it('gives up after the time allowed', async () => {
        await expect(waitForImage('p1', { intervalMs: 5, maxMs: 12, fetcher: answers({ status: 'processing' }) })).rejects.toThrow(/too long/);
    });

    it('stops at once when told to', async () => {
        const stop = new AbortController();
        const waiting = waitForImage('p1', { intervalMs: 10_000, signal: stop.signal, fetcher: answers({ status: 'processing' }) });
        stop.abort();
        const error = await waiting.catch(e => e);
        expect(isAbort(error)).toBe(true);
    });
});
