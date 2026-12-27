import { describe, expect, it } from 'vitest';
import { readEventStream, visibleStreamText } from '@/lib/stream-client';

/** A response whose body arrives in the given pieces, to check lines split across network chunks. */
function streamed(pieces: string[], status = 200): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            pieces.forEach(piece => controller.enqueue(encoder.encode(piece)));
            controller.close();
        },
    });
    return new Response(body, { status });
}

describe('readEventStream', () => {
    it('reads events even when a line is split across chunks', async () => {
        const seen: string[] = [];
        const done = await readEventStream(
            streamed(['{"type":"token","text":"He', 'llo"}\n\n{"type":"done","id":7}']),
            event => seen.push(event.type),
        );
        expect(seen).toEqual(['token', 'done']);
        expect(done.id).toBe(7);
    });

    it('rejects on an error event', async () => {
        await expect(readEventStream(streamed(['{"type":"error","message":"boom"}\n']), () => {})).rejects.toThrow('boom');
    });

    it('rejects when the stream ends without a done event', async () => {
        await expect(readEventStream(streamed(['{"type":"token"}\n']), () => {})).rejects.toThrow('before the response was complete');
    });

    it('rejects a failed response', async () => {
        await expect(readEventStream(streamed([], 500), () => {})).rejects.toThrow('500');
    });
});

describe('visibleStreamText', () => {
    it('hides a partly written image tag', () => {
        expect(visibleStreamText('  Hello [GENERATE_IMAGE: a c')).toBe('Hello ');
        expect(visibleStreamText('Hello')).toBe('Hello');
    });
});
