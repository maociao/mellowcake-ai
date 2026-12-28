/**
 * Time limits for calls to the local services (Ollama, Hindsight, ComfyUI, voice). A service
 * that is busy or hung otherwise holds a chat reply or a status check for minutes.
 */
export const LIMITS = {
    /** Status questions and other small requests. */
    quick: 15_000,
    /** Uploading or downloading a picture or clip. */
    transfer: 120_000,
    /** Speaking or transcribing one piece of text. */
    speech: 120_000,
    /** Memories for a reply: better to answer without them than to keep the user waiting. */
    recall: 20_000,
    /** A helper-model job, including the time to load the model. */
    model: 300_000,
    /** Silence allowed between two pieces of a streamed reply. */
    streamGap: 120_000,
};

export class TimeoutError extends Error {
    constructor(what: string, ms: number) {
        super(`${what} did not answer within ${Math.round(ms / 1000)} seconds`);
        this.name = 'TimeoutError';
    }
}

/** fetch that gives up, body included, after `ms`. */
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms: number = LIMITS.quick): Promise<Response> {
    try {
        return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    } catch (error) {
        if ((error as Error)?.name === 'TimeoutError' || (error as Error)?.name === 'AbortError') throw new TimeoutError(new URL(url).host, ms);
        throw error;
    }
}

/**
 * Stops waiting for a promise after `ms`. The work behind it is not cancelled; this is for
 * clients that offer no way to do that.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
        timer.unref?.();
    });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
