import { briefDescription } from '@/lib/sent-pictures';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { fetchWithTimeout, withTimeout, LIMITS, TimeoutError } from '@/lib/timeout';

export interface LLMParams {
    temperature?: number;
    top_p?: number;
    top_k?: number;
    min_p?: number;
    repeat_penalty?: number;
    num_predict?: number;
    num_ctx?: number;
    stop?: string[];
    /** 'json', or a JSON schema the answer must follow. */
    format?: string | Record<string, unknown>;
}

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface GenerationStats {
    promptTokens?: number;
    completionTokens?: number;
}

const contextLimitCache = new Map<string, number>();

/**
 * The context window to plan for: OLLAMA_NUM_CTX, capped at what the model was trained with.
 * Ollama clamps num_ctx to the model's own limit (8192 for Llama 3 finetunes), so budgeting
 * for more than that would get the prompt truncated again.
 */
export async function getContextLimit(model: string): Promise<number> {
    const cached = contextLimitCache.get(model);
    if (cached) return cached;
    let limit = CONFIG.OLLAMA_NUM_CTX;
    try {
        const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/show`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, name: model }),
        });
        if (response.ok) {
            const info = (await response.json())?.model_info || {};
            const key = Object.keys(info).find(k => k.endsWith('.context_length'));
            const modelMax = key ? Number(info[key]) : NaN;
            if (Number.isFinite(modelMax) && modelMax > 0) limit = Math.min(limit, modelMax);
            contextLimitCache.set(model, limit); // only cache a real answer
        }
    } catch (error) {
        Logger.warn('[LLM] Could not read model context length; using OLLAMA_NUM_CTX', error);
    }
    return limit;
}

/** True when Ollama currently has this model in memory. */
export async function isModelLoaded(model: string): Promise<boolean> {
    try {
        const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/ps`);
        if (!response.ok) return false;
        const models: { name?: string; model?: string }[] = (await response.json())?.models || [];
        const bare = model.replace(/:latest$/, '');
        return models.some(m => [m.name, m.model].some(n => n && n.replace(/:latest$/, '') === bare));
    } catch {
        return false;
    }
}

/**
 * Loads a model into memory without generating anything, using the same context size the chat
 * requests use (a different num_ctx would make Ollama reload it on the next message).
 */
export async function warmModel(model: string): Promise<void> {
    try {
        if (await isModelLoaded(model)) return;
        const num_ctx = await getContextLimit(model);
        const started = Date.now();
        const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, prompt: '', keep_alive: CONFIG.OLLAMA_KEEP_ALIVE, options: loadOptions(num_ctx) }),
        }, LIMITS.model);
        await response.text();
        if (response.ok) Logger.info(`[LLM] Reloaded ${model} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        else Logger.warn(`[LLM] Could not reload ${model}: HTTP ${response.status}`);
    } catch (error) {
        Logger.warn(`[LLM] Could not reload ${model}`, error);
    }
}

/**
 * Options that decide how Ollama loads a model. They must be the same on every request: a
 * request that differs in one of them makes Ollama unload the model and load it again.
 */
export function loadOptions(num_ctx?: number) {
    return { num_ctx: num_ctx || CONFIG.OLLAMA_NUM_CTX, use_mmap: CONFIG.OLLAMA_USE_MMAP };
}

// Ollama applies its own (small) default context unless num_ctx is sent on every request.
export function buildOptions(params: LLMParams) {
    const options: Record<string, unknown> = {
        temperature: params.temperature,
        top_p: params.top_p,
        top_k: params.top_k,
        min_p: params.min_p,
        repeat_penalty: params.repeat_penalty,
        num_predict: params.num_predict,
        ...loadOptions(params.num_ctx),
        stop: params.stop,
    };
    for (const key of Object.keys(options)) {
        if (options[key] === undefined || options[key] === null) delete options[key];
    }
    return options;
}

/**
 * A reply that is not streamed has to arrive whole within the limit. A streamed one only has to
 * start within it; after that chatStream watches for silence between pieces.
 */
// Requests Ollama is working on right now, by start time. On globalThis: route bundles each get
// their own copy of this module, and the count has to be one for the whole server.
const flights = ((globalThis as unknown as { __mellowcakeGenerations?: Map<symbol, number> }).__mellowcakeGenerations ??= new Map<symbol, number>());
/** Nothing runs longer than this; an entry that old was never cleared (an abandoned stream). */
const FLIGHT_MAX_MS = 15 * 60_000;
const landings = new WeakMap<Response, () => void>();

/** How many requests to Ollama are being answered at this moment (replies, summaries, digests, pictures). */
export function generationsInFlight(now: number = Date.now()): number {
    for (const [key, started] of flights) if (now - started > FLIGHT_MAX_MS) flights.delete(key);
    return flights.size;
}

async function post(path: string, body: Record<string, unknown>) {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), LIMITS.model);
    const streaming = body.stream === true;
    const flight = Symbol(path);
    flights.set(flight, Date.now());
    let handedOver = false;
    try {
        const response = await fetch(`${CONFIG.OLLAMA_URL}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keep_alive: CONFIG.OLLAMA_KEEP_ALIVE, ...body }),
            signal: control.signal,
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`Ollama ${path} failed (${response.status}): ${detail.slice(0, 300)}`);
        }
        if (streaming) {
            // The generation goes on until the stream ends; chatStream lands it.
            landings.set(response, () => flights.delete(flight));
            handedOver = true;
            return response;
        }
        // Read the body here, while the limit still applies.
        return new Response(await response.arrayBuffer(), { status: response.status, headers: { 'Content-Type': 'application/json' } });
    } catch (error) {
        if (control.signal.aborted) throw new TimeoutError('Ollama', LIMITS.model);
        throw error;
    } finally {
        clearTimeout(timer);
        if (!handedOver) flights.delete(flight);
    }
}

export const llmService = {
    async getModelInfo(model: string) {
        try {
            const response = await fetchWithTimeout(`${CONFIG.OLLAMA_URL}/api/show`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: model }),
            });
            if (!response.ok) return null;
            return await response.json();
        } catch (error) {
            Logger.error('Error fetching model info:', error);
            return null;
        }
    },

    /**
     * Chat completion. Ollama applies the model's own prompt template, so this
     * works for any model family (Llama 3, Mistral, ChatML, Gemma...).
     */
    async chat(model: string, messages: ChatMessage[], params: LLMParams = {}): Promise<string> {
        try {
            const response = await post('/api/chat', {
                model,
                messages,
                stream: false,
                format: params.format,
                options: buildOptions(params),
            });
            const data = await response.json();
            return data.message?.content ?? '';
        } catch (error) {
            Logger.error('Error calling Ollama:', error);
            throw error;
        }
    },

    /**
     * What a picture shows, in a few sentences, from the vision model. `note` is what the sender
     * wrote with it, so the description covers what they are asking about.
     */
    async describePicture(imageBase64: string, note: string = ''): Promise<string> {
        const asked = note.trim().slice(0, 300);
        const response = await post('/api/chat', {
            model: CONFIG.OLLAMA_VISION_MODEL,
            stream: false,
            // Short-lived: it is only needed while pictures are being sent.
            keep_alive: '5m',
            messages: [{
                role: 'user',
                content: 'Describe this picture factually in 3 to 5 sentences: the people (appearance, clothing, expression, pose), animals, objects, the setting, and any readable text, quoted exactly. '
                    + 'Plain description only: no opinions about mood or atmosphere, no guesses about who the people are. Begin with the description itself, with no introduction.'
                    + (asked ? ` For context only, the message sent with it was: "${asked}". Make sure the description covers what that refers to, but do not repeat or answer the message.` : ''),
                images: [imageBase64],
            }],
            options: { num_ctx: 4096, num_predict: 180, temperature: 0.2, ...(CONFIG.VISION_ON_CPU ? { num_gpu: 0 } : {}) },
        });
        const data = await response.json();
        return briefDescription(data.message?.content ?? '');
    },

    /**
     * Streaming chat completion. Yields text deltas; `stats` is filled in once the stream ends.
     */
    async *chatStream(model: string, messages: ChatMessage[], params: LLMParams = {}, stats: GenerationStats = {}): AsyncGenerator<string> {
        const response = await post('/api/chat', {
            model,
            messages,
            stream: true,
            options: buildOptions(params),
        });
        const land = landings.get(response) ?? (() => { });
        if (!response.body) {
            land();
            throw new Error('Ollama returned no body');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finished = false;
        try {
        while (true) {
            let piece: Awaited<ReturnType<typeof reader.read>>;
            try {
                piece = await withTimeout(reader.read(), LIMITS.streamGap, 'Ollama');
            } catch (error) {
                void reader.cancel().catch(() => { });
                throw error;
            }
            const { done, value } = piece;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline: number;
            while ((newline = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                if (!line) continue;
                let data: any;
                try {
                    data = JSON.parse(line);
                } catch {
                    continue;
                }
                if (data.error) throw new Error(`Ollama stream error: ${data.error}`);
                if (data.message?.content) yield data.message.content as string;
                if (data.done) {
                    finished = true;
                    stats.promptTokens = data.prompt_eval_count;
                    stats.completionTokens = data.eval_count;
                }
            }
        }
        } finally {
            // A consumer that stops early (a search tag was found) ends the generation here.
            if (!finished) void reader.cancel().catch(() => { });
            land();
        }
        // Ollama ends every reply with a "done" line. Without it the model process died or the
        // connection dropped, and what arrived is a fragment, not a reply to save.
        if (!finished) throw new Error('Ollama stream ended before the reply was complete');
    },

    /** Single-prompt completion for utility tasks (the prompt is wrapped as a user turn by Ollama). */
    async generate(model: string, prompt: string, params: LLMParams = {}): Promise<string> {
        try {
            const response = await post('/api/generate', {
                model,
                prompt,
                stream: false,
                format: params.format,
                options: buildOptions(params),
            });
            const data = await response.json();
            return data.response ?? '';
        } catch (error) {
            Logger.error('Error calling Ollama generate:', error);
            throw error;
        }
    },
};
