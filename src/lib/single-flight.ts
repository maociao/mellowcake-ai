const running = new Map<string, Promise<unknown>>();

/**
 * Runs `work` once per key at a time: callers that arrive while it is still running get the same
 * result instead of starting it again. Used where a finished job is saved, so status checks that
 * pile up while the picture or video service is slow to answer cannot save the result several times.
 */
export function singleFlight<T>(key: string, work: () => Promise<T>): Promise<T> {
    const current = running.get(key) as Promise<T> | undefined;
    if (current) return current;
    const started = work().finally(() => running.delete(key));
    running.set(key, started);
    return started;
}
