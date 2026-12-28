export type ImageJobOptions = {
    /** Stops the wait, for example when the page is left. */
    signal?: AbortSignal;
    intervalMs?: number;
    /** Give up after this long. */
    maxMs?: number;
    fetcher?: typeof fetch;
};

/** How many checks in a row may fail, or find no trace of the job, before it counts as lost. */
const MAX_MISSES = 3;

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Stopped', 'AbortError'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')); };
    signal?.addEventListener('abort', stop, { once: true });
});

/**
 * Waits for a queued picture and resolves with its path. Rejects when the job fails, is lost,
 * takes too long, or the wait is stopped: it always ends, and one check finishes before the
 * next starts.
 */
export async function waitForImage(promptId: string, options: ImageJobOptions = {}): Promise<string> {
    const { signal, intervalMs = 3000, maxMs = 10 * 60_000, fetcher = fetch } = options;
    const deadline = Date.now() + maxMs;
    let misses = 0;

    for (;;) {
        await pause(intervalMs, signal);
        let data: { status?: string; imagePath?: string; error?: string } = {};
        try {
            const res = await fetcher(`/api/images/status?promptId=${encodeURIComponent(promptId)}`, { signal });
            data = res.ok ? await res.json() : {};
        } catch (error) {
            if (signal?.aborted) throw error;
        }

        if (data.status === 'completed' && data.imagePath) return data.imagePath;
        if (data.status === 'failed') throw new Error(data.error || 'The picture could not be made');
        if (data.status === 'processing') misses = 0;
        else if (++misses >= MAX_MISSES) throw new Error('The picture job was lost');
        if (Date.now() > deadline) throw new Error('The picture took too long');
    }
}

export const isAbort = (error: unknown) => (error as { name?: string })?.name === 'AbortError';
