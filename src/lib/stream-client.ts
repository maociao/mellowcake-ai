export type StreamEvent = { type: string;[key: string]: any };

/**
 * Reads a newline-delimited JSON response from the chat endpoints, calling `onEvent`
 * for each event. Resolves with the final "done" event; rejects on an "error" event
 * or if the stream ends without one.
 */
export async function readEventStream(response: Response, onEvent: (event: StreamEvent) => void): Promise<StreamEvent> {
    if (!response.ok || !response.body) throw new Error(`Request failed (${response.status})`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done: StreamEvent | null = null;

    const handle = (line: string) => {
        if (!line.trim()) return;
        const event = JSON.parse(line) as StreamEvent;
        if (event.type === 'error') throw new Error(event.message || 'Generation failed');
        if (event.type === 'done') done = event;
        onEvent(event);
    };

    while (true) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
            handle(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
        }
    }
    handle(buffer);

    if (!done) throw new Error('Stream ended before the response was complete');
    return done;
}

/** Text that is safe to show while streaming: hides a partially written image tag. */
export function visibleStreamText(text: string): string {
    const tagStart = text.indexOf('[GENERATE_IMAGE');
    return (tagStart === -1 ? text : text.slice(0, tagStart)).trimStart();
}
