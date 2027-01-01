import { chatService } from './chat-service';
import { DEFAULT_REPLY_CHARS } from '@/lib/reply-limits';
import { keptReminders } from './reminder-prompt';
import { llmService, getContextLimit, warmModel, isModelLoaded, type ChatMessage, type GenerationStats } from './llm-service';
import { characterService } from './character-service';
import { digestTranscript } from '@/services/memory-digest';
import { memoryService } from './memory-service';
import { placementBusy, restoreChatModel } from '@/services/model-placement';
import { lorebookService } from './lorebook-service';
import { profileService } from './profile-service';
import { rawSqlite } from '@/lib/db';
import { diaryService } from './diary-service';
import { runMeetingMaintenance } from './meeting-memory';
import { participantIds } from '@/lib/meeting-context';
import { excerptService } from './excerpt-service';
import { contextManager, formatTimeAgo, parseDbDate, cleanMessageContent, estimateTokens, charsPerTokenFrom, withoutSearchReminders, type BuildContextResult, type PromptSample } from '@/lib/context-manager';
import { trimResponse, sanitizeQuotes } from '@/lib/text-utils';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { chatSessions, characters, personas, chatMessages } from '@/lib/db/schema';
import { sweepStorageDaily } from '@/lib/storage-cleanup';
import { scanForSearch, stripSearchTags } from '@/lib/search-tag';
import { research, searchResultsBlock, type SearchSource } from './web-search';

type Session = typeof chatSessions.$inferSelect;
type Character = typeof characters.$inferSelect;
type Persona = typeof personas.$inferSelect;
type Message = typeof chatMessages.$inferSelect;

const RETAIN_EVERY_USER_TURNS = 3;
const MAX_MIN_P = 0.3;
const SUMMARY_CHUNK_CHARS = 9000;
const LAST_SEEN_MIN_GAP_MS = 60 * 60 * 1000;

export interface PrepareInput {
    mode: 'chat' | 'impersonate';
    session: Session;
    character: Character;
    persona: Persona | null;
    /** Messages that precede the reply being generated, oldest first. */
    history: Message[];
    lorebookNames: string[];
    numPredict: number;
    /** Model that will generate the reply; its context limit caps the prompt budget. */
    model: string;
    /** Voice call: short spoken replies, no image generation. */
    callMode?: boolean;
    /** Let the character search the internet for this reply. */
    webSearch?: boolean;
    /** The character writes unprompted: the note that says why (see reminder-service). */
    reachOut?: string;
    logger?: PerformanceLogger;
}

export interface PreparedContext extends BuildContextResult {
    /** Context window the prompt was built for; send this as num_ctx. */
    numCtx: number;
    /** Characters per token the prompt was sized with. */
    charsPerToken: number;
    linkedCharacter: Character | null;
    memoryCount: number;
    /** Only on a pass turn: the prompt to use if continuing the last message yields nothing. */
    passFallbackMessages: ChatMessage[] | null;
    /** The search instruction is in the prompt, so a [SEARCH: ...] tag in the reply is acted on. */
    webSearch: boolean;
    /** The character keeps reminders, so a turn that mentions one is checked (reminderService.detect). */
    reminders: boolean;
    userName: string;
    selfName: string;
    numPredict: number;
}

function clip(text: string, max: number) {
    const clean = cleanMessageContent(text);
    return clean.length > max ? clean.slice(-max) : clean;
}

export function resolveLorebookNames(override: unknown, session: Session, character: Character): string[] {
    if (Array.isArray(override)) return override as string[];
    try {
        if (session.lorebooks) return JSON.parse(session.lorebooks);
        if (character.lorebooks) return JSON.parse(character.lorebooks);
    } catch (e) {
        Logger.error('[Chat Pipeline] Failed to parse lorebooks', e);
    }
    return [];
}

/** Applies per-style temperature overrides stored on the session. */
export function effectiveOptions(session: Session, options: Record<string, any> | undefined) {
    const result = { ...(options || {}) };
    // A device may still have a higher value saved from before the slider was capped; near 1 it
    // leaves the model a single choice per word, so every regeneration comes out the same.
    if (typeof result.min_p === 'number' && result.min_p > MAX_MIN_P) result.min_p = MAX_MIN_P;
    if (session.responseStyle === 'short' && session.shortTemperature != null) result.temperature = session.shortTemperature;
    else if (session.responseStyle === 'long' && session.longTemperature != null) result.temperature = session.longTemperature;
    return result;
}

/** Everything that happens between "we have the history" and "we can call the LLM". */
export async function prepareContext(input: PrepareInput): Promise<PreparedContext> {
    const { mode, session, character, persona, history, lorebookNames, logger } = input;

    let linkedCharacter: Character | null = null;
    if (persona?.characterId) {
        linkedCharacter = persona.characterId === character.id
            ? (mode === 'impersonate' ? character : null)
            : (await characterService.getById(persona.characterId)) || null;
    }

    const last = history[history.length - 1];
    const lastUser = [...history].reverse().find(m => m.role === 'user');
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');

    // Recall query: the message being answered, plus a little of what it responds to for
    // pronoun/topic resolution. Long concatenated queries blur retrieval and slow it down.
    // On a pass turn (the character continues without a new user message) the character's own
    // last message is the freshest signal of where the conversation is heading.
    const passTurn = mode === 'chat' && last?.role === 'assistant';
    const focus = mode === 'chat' && !passTurn ? lastUser : last;
    const counterpart = mode === 'chat' && !passTurn ? lastAssistant : lastUser;
    const query = [counterpart ? clip(counterpart.content, 300) : '', focus ? clip(focus.content, 600) : '']
        .filter(Boolean).join('\n');

    // In impersonation the model plays the user; the character's private memories must not leak
    // into the user's voice. Only a linked character has memories of its own to draw on.
    const memoryOwnerId = mode === 'chat' ? character.id : linkedCharacter?.id;

    logger?.startTimer('memory_search');
    const recallPromise = memoryOwnerId
        ? memoryService.recallForContext(memoryOwnerId, query)
        : Promise.resolve({ memories: [] as any[], total: 0 });

    const lorePromise = (async () => {
        if (lorebookNames.length === 0) return { staticLore: [], dynamicLore: [] };
        const scanText = history.slice(-4).map(m => m.content).join('\n');
        const [staticLore, dynamicLore] = await Promise.all([
            lorebookService.getAlwaysIncluded(lorebookNames),
            lorebookService.scan(scanText, lorebookNames),
        ]);
        return { staticLore, dynamicLore };
    })();

    const [recall, lore, profile, diary, lastSeenGap] = await Promise.all([
        recallPromise,
        lorePromise,
        mode === 'chat' ? profileService.getContent(character.id, persona?.id) : Promise.resolve(''),
        mode === 'chat' ? diaryService.recentForContext(character.id) : Promise.resolve([]),
        computeLastSeenGap(session, character, persona, history),
    ]);
    logger?.endTimer('memory_search');

    const { memories, total } = recall;
    if (logger) {
        logger.logMetric('context_memories_total', total);
        logger.logMetric('context_memories_dropped', total - memories.length);
        logger.logMetric('context_memories_dropped_pct', total > 0 ? ((total - memories.length) / total) * 100 : 0);
        if (memories.length > 0) {
            logger.calculateAgeStats(memories.map((m: any) => m.createdAt).filter(Boolean), 'memory');
            logger.calculateScoreStats(memories.map((m: any) => m.score), 'memory');
        }
        logger.logMetric('context_lore_total', lore.staticLore.length + lore.dynamicLore.length);
    }

    const excerpts = mode === 'chat' && focus
        ? excerptService.search(character.id, focus.content, session.id, session.contextStartMessageId ?? history[0]?.id ?? null)
        : [];

    // A character that may write to the user can also set reminders when asked in a chat.
    const reminderTool = CONFIG.REMINDERS && mode === 'chat' && !input.reachOut && character.canReachOut
        ? { kept: await keptReminders(character.id, persona?.id || 0) }
        : undefined;

    noteChatActivity();
    const numCtx = await getContextLimit(input.model);
    const charsPerToken = measuredCharsPerToken(input.model);

    logger?.startTimer('context_construction');
    const buildInput: Parameters<typeof contextManager.buildChatMessages>[0] = {
        mode,
        character,
        persona,
        linkedCharacter,
        history,
        contextStartMessageId: session.contextStartMessageId,
        summary: session.summary,
        memories,
        staticLore: lore.staticLore,
        dynamicLore: lore.dynamicLore,
        profile,
        diary,
        excerpts,
        lastSeenGap,
        reachOut: input.reachOut,
        reminderTool,
        responseStyle: (session.responseStyle as 'short' | 'long') || 'long',
        numCtx,
        charsPerToken,
        numPredict: input.numPredict,
        callMode: input.callMode,
        // Not on a pass turn: there is no question to look anything up for.
        webSearch: webSearchOn(input.webSearch) && mode === 'chat' && !passTurn,
    };
    const built = contextManager.buildChatMessages(buildInput);
    // Pass turn: keep a second prompt ready in case plain continuation produces nothing.
    const passFallbackMessages = passTurn
        ? contextManager.buildChatMessages({ ...buildInput, passStyle: 'nudge' }).messages
        : null;
    logger?.endTimer('context_construction');

    if (logger) {
        logger.logMetric('context_usage_system_chars', built.breakdown.system);
        logger.logMetric('context_usage_memories_chars', built.breakdown.memories);
        logger.logMetric('context_usage_lore_chars', built.breakdown.lorebook);
        logger.logMetric('context_usage_history_chars', built.breakdown.history);
        logger.logMetric('context_usage_summary_chars', built.breakdown.summary);
        logger.logMetric('context_usage_total_chars', built.breakdown.total);
        logger.logMetric('context_limit_chars', numCtx * 4);
        logger.logMetric('context_usage_pct', (built.estimatedTokens / numCtx) * 100);
    }

    return {
        ...built, numCtx, charsPerToken, linkedCharacter, memoryCount: memories.length, passFallbackMessages,
        webSearch: buildInput.webSearch === true,
        reminders: !!reminderTool,
        userName: persona?.name || 'User',
        selfName: character.name,
        numPredict: input.numPredict,
    };
}

async function computeLastSeenGap(session: Session, character: Character, persona: Persona | null, history: Message[]): Promise<string | null> {
    try {
        const now = Date.now();
        const latest = history[history.length - 1];
        const previous = history[history.length - 2];
        const latestTime = parseDbDate(latest?.createdAt)?.getTime() || now;

        // A pass turn after a pause: the latest message is the character's own, written back then.
        if (latest?.role === 'assistant' && now - latestTime >= LAST_SEEN_MIN_GAP_MS) {
            return formatTimeAgo(new Date(latestTime), new Date(now));
        }
        // A pause inside this chat.
        const previousTime = parseDbDate(previous?.createdAt)?.getTime();
        if (previousTime && latestTime - previousTime >= LAST_SEEN_MIN_GAP_MS) {
            return formatTimeAgo(new Date(previousTime), new Date(latestTime));
        }
        // A brand-new chat: how long since the last one with this character?
        if (history.length <= 3) {
            const elsewhere = parseDbDate(await chatService.getLastMessageTimeElsewhere(character.id, persona?.id, session.id))?.getTime();
            if (elsewhere && now - elsewhere >= LAST_SEEN_MIN_GAP_MS) return formatTimeAgo(new Date(elsewhere), new Date(now));
        }
    } catch (e) {
        Logger.warn('[Chat Pipeline] Failed to compute last-seen gap', e);
    }
    return null;
}

const echoKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * On a pass turn the model likes to re-enter by restating how its previous message ended.
 * Drops sentences of the reply that repeat a sentence of that message.
 */
export function removeEchoedSentences(reply: string, previous: string | undefined): string {
    if (!previous) return reply;
    const SENTENCE = /[^.!?\u2026\n*]+[.!?\u2026]+/g;
    const closing = new Set(
        (cleanMessageContent(previous).match(SENTENCE) || []).map(echoKey).filter(k => k.length >= 16)
    );
    if (closing.size === 0) return reply;
    // Split on single asterisks: odd pieces are *actions*, even pieces are speech. (Bold "**"
    // yields an empty piece between its two asterisks and is put back unchanged.)
    const pieces = reply.split('*').map(piece => piece.replace(SENTENCE, sentence => (closing.has(echoKey(sentence)) ? '' : sentence)));
    let cleaned = '';
    for (let i = 0; i < pieces.length; i++) {
        const isAction = i % 2 === 1 && i < pieces.length - 1;
        const emptied = isAction && pieces[i].trim() === '' && reply.split('*')[i].trim() !== '';
        if (isAction) cleaned += emptied ? '' : `*${pieces[i]}*`;
        else cleaned += (i % 2 === 1 ? '*' : '') + pieces[i]; // odd last piece: an unmatched asterisk
    }
    cleaned = cleaned
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/(^|\n)[ \t]+/g, '$1')
        .replace(/ {2,}/g, ' ')
        .trim();
    // If nearly everything was an echo, keep the original rather than an empty bubble.
    return cleaned.length >= 20 ? cleaned : reply;
}

const PASS_MIN_CHARS = 24;

/** Search is on when the server allows it and the request did not switch it off. */
export function webSearchOn(requested: boolean | undefined): boolean {
    return CONFIG.WEB_SEARCH && requested !== false;
}

const CALIBRATION_SAMPLES = 20;
const CALIBRATION_LOOKBACK = 400;

/**
 * How many characters of this model's prompts make one token, from the token counts Ollama
 * reported for its latest replies (kept with each reply in `prompt_used`). The fixed estimate
 * left about 30% of the window unused; see `charsPerTokenFrom` for when it is still used.
 */
export function measuredCharsPerToken(model: string): number {
    try {
        const rows = rawSqlite.prepare(`
            select json_extract(prompt_used, '$.promptTokens') as tokens,
                   json_extract(prompt_used, '$.contextLimit') as "limit",
                   json_array_length(prompt_used, '$.messages') as messages,
                   (select sum(length(json_extract(value, '$.content'))) from json_each(prompt_used, '$.messages')) as chars
            from chat_messages
            where id > (select coalesce(max(id), 0) from chat_messages) - ?
              and role = 'assistant' and prompt_used is not null and json_valid(prompt_used)
              and json_extract(prompt_used, '$.model') = ?
              and json_extract(prompt_used, '$.promptTokens') is not null
            order by id desc limit ?
        `).all(CALIBRATION_LOOKBACK, model, CALIBRATION_SAMPLES) as PromptSample[];
        return charsPerTokenFrom(rows.map(r => ({ tokens: Number(r.tokens), limit: Number(r.limit), messages: Number(r.messages), chars: Number(r.chars) })));
    } catch (error) {
        Logger.warn('[Chat Pipeline] Could not read measured prompt sizes; using the default estimate', error);
        return charsPerTokenFrom([]);
    }
}

/**
 * Makes room for the search findings: drops the oldest messages of the conversation (never the
 * instructions, never the last few turns) until the prompt fits the context window again.
 */
export function fitToWindow(messages: ChatMessage[], numCtx: number, numPredict: number): ChatMessage[] {
    // The cautious default on purpose, not the measured figure: text from the web is denser than chat.
    const size = (list: ChatMessage[]) => list.reduce((sum, m) => sum + estimateTokens(m.content) + 4, 0);
    const limit = numCtx - numPredict - 64;
    const out = [...messages];
    while (size(out) > limit) {
        const index = out.findIndex((m, i) => m.role !== 'system' && i < out.length - 4);
        if (index === -1) break;
        out.splice(index, 1);
    }
    return out;
}

export type StreamedReply = { raw: string; messages: ChatMessage[]; sources: SearchSource[] | null; searchQuery: string | null };

/**
 * Streams the reply to the client. When the model answers with a [SEARCH: ...] tag instead,
 * the search is run and the model is asked again with the findings; the client is told with a
 * "search" event (and a "reset" event if some text had already been shown).
 */
export async function streamReply(
    model: string,
    built: PreparedContext,
    params: Record<string, any>,
    stats: GenerationStats,
    emit: (event: Record<string, unknown>) => void,
): Promise<StreamedReply> {
    const fallback = built.passFallbackMessages;
    let raw = '';

    // A reply from a model that has been pushed onto the CPU takes minutes. Loading it again first costs seconds.
    if (model === CONFIG.OLLAMA_CHAT_MODEL) await restoreChatModel('a message is waiting', { messageWaiting: true });

    if (built.webSearch && !fallback) {
        let shown = 0;
        let query: string | null = null;
        for await (const delta of llmService.chatStream(model, built.messages, params, stats)) {
            raw += delta;
            const scan = scanForSearch(raw);
            if (scan.visible.length > shown) {
                emit({ type: 'token', text: scan.visible.slice(shown) });
                shown = scan.visible.length;
            }
            if (scan.query) {
                query = scan.query;
                break; // stops the generation; the rest would be thrown away anyway
            }
        }
        if (!query) return { raw, messages: built.messages, sources: null, searchQuery: null };

        if (shown > 0) emit({ type: 'reset' });
        emit({ type: 'search', query });
        Logger.info(`[Chat Pipeline] ${built.selfName} searches the web for "${query}"`);
        const found = await research(query);

        // The findings ride on the last message, the one being answered.
        const messages = withoutSearchReminders(built.messages);
        const last = messages[messages.length - 1];
        last.content = `${last.content}\n\n${searchResultsBlock(found, built.userName, built.selfName)}`;
        const fitted = fitToWindow(messages, built.numCtx, built.numPredict);

        // Two tries: a model that answers with nothing but another tag would leave an empty reply.
        for (let attempt = 0; attempt < 2; attempt++) {
            raw = '';
            shown = 0;
            for await (const delta of llmService.chatStream(model, fitted, params, stats)) {
                raw += delta;
                // One search per reply: a second tag is hidden and dropped.
                const visible = stripSearchTags(scanForSearch(raw).visible);
                if (visible.length > shown) {
                    emit({ type: 'token', text: visible.slice(shown) });
                    shown = visible.length;
                }
            }
            if (stripSearchTags(raw).trim()) break;
            Logger.warn('[Chat Pipeline] The answer after the search was empty; asking once more');
        }
        return { raw: stripSearchTags(raw), messages: fitted, sources: found.sources.length > 0 ? found.sources : null, searchQuery: query };
    }

    let released = !fallback;
    for await (const delta of llmService.chatStream(model, built.messages, params, stats)) {
        raw += delta;
        if (released) emit({ type: 'token', text: delta });
        else if (raw.trim().length >= PASS_MIN_CHARS) {
            released = true;
            emit({ type: 'token', text: raw });
        }
    }
    if (released || !fallback) return { raw, messages: built.messages, sources: null, searchQuery: null };

    Logger.info('[Chat Pipeline] Pass turn: nothing to continue, prompting for a reaction instead');
    raw = '';
    for await (const delta of llmService.chatStream(model, fallback, params, stats)) {
        raw += delta;
        emit({ type: 'token', text: delta });
    }
    return { raw, messages: fallback, sources: null, searchQuery: null };
}

/** Cleans up raw model output the same way for streamed and non-streamed replies. */
export function finalizeResponse(raw: string, speakerName: string, trimLength?: number): string {
    let text = stripSearchTags(raw || '');
    const prefix = `${speakerName}:`;
    if (text.startsWith(prefix)) text = text.substring(prefix.length).trim();
    text = trimResponse(text, trimLength || DEFAULT_REPLY_CHARS);
    if (CONFIG.SANITIZE_QUOTES) text = sanitizeQuotes(text);
    return text;
}

type MaintenanceArgs = {
    sessionId: number;
    character: Character;
    persona: Persona | null;
    built: BuildContextResult;
};
type PendingMaintenance = { args: MaintenanceArgs; reflectionDue: boolean; timer: ReturnType<typeof setTimeout> | null };

// Survive hot reloads / multiple route bundles: one scheduler per process.
const maintenanceState: {
    pending: Map<number, PendingMaintenance>;
    running: Set<number>;
    lastActivity: number;
} = ((globalThis as Record<string, unknown>).__mellowcakeMaintenance ??= { pending: new Map(), running: new Set(), lastActivity: 0 }) as never;

/** True while someone is chatting or background work is using the models. */
export function chatBusy(quietMs: number): boolean {
    // While the chat model is being moved back to the graphics card, nothing else should load a model.
    return chatActive(quietMs) || placementBusy();
}

/** A chat request arrived within `quietMs`, or background work for a chat is running. */
export function chatActive(quietMs: number): boolean {
    const since = Date.now() - maintenanceState.lastActivity;
    // A negative gap means the clock was set back; that is not a conversation.
    return (since >= 0 && since < quietMs) || maintenanceState.running.size > 0;
}

/** When a chat request last arrived; compare two readings to see whether one came in between. */
export function lastChatActivity(): number {
    return maintenanceState.lastActivity;
}

/** Call whenever a chat request arrives; background work waits for the chat to go quiet. */
export function noteChatActivity() {
    maintenanceState.lastActivity = Date.now();
}

/**
 * Background work after a reply has been saved. Nothing here deletes messages.
 *
 * Done at once (cheap, and the next prompt depends on it):
 *  - persist the prompt window start when history overflowed, and fold the messages that
 *    left the window into the rolling summary
 *
 * Deferred until no chat request has arrived for MAINTENANCE_IDLE_SECONDS, because these use the
 * utility model and Hindsight, which evict the chat model from VRAM on a single GPU:
 *  - send the not-yet-retained slice of conversation to Hindsight and update the relationship profile
 *  - periodic reflection, diary catch-up
 * Afterwards the chat model is loaded again so the next message does not wait for it.
 * Progress is tracked by markers in the database, so work lost to a restart is picked up later.
 */
export function runMaintenance(args: MaintenanceArgs): Promise<void> {
    const { sessionId, built } = args;
    noteChatActivity();

    // Resolves when the part done at once is finished; the deferred part is on its timer by then.
    return (async () => {
        const session = await chatService.getSessionById(sessionId);
        if (!session) return;
        const all = await chatService.getMessages(sessionId);
        const turnCount = session.userTurnCount || 0;
        const reflectionDue = CONFIG.PERIODIC_REFLECTION && session.kind === 'chat' && turnCount > 0 && turnCount % 13 === 0 && all[all.length - 1]?.role === 'assistant';

        const existing = maintenanceState.pending.get(sessionId);
        if (existing?.timer) clearTimeout(existing.timer);
        const entry: PendingMaintenance = { args, reflectionDue: reflectionDue || !!existing?.reflectionDue, timer: null };
        maintenanceState.pending.set(sessionId, entry);

        const summarized = await updateWindowAndSummary(sessionId, built);
        if (summarized && CONFIG.OLLAMA_UTILITY_MODEL !== CONFIG.OLLAMA_CHAT_MODEL) await warmModel(CONFIG.OLLAMA_CHAT_MODEL);

        // A newer reply may have replaced this entry while the summary was running.
        if (maintenanceState.pending.get(sessionId) === entry) armMaintenanceTimer(sessionId, entry);
    })().catch(err => Logger.error('[Chat Pipeline] Scheduling maintenance failed:', err));
}

function armMaintenanceTimer(sessionId: number, entry: PendingMaintenance) {
    const idleMs = CONFIG.MAINTENANCE_IDLE_SECONDS * 1000;
    const wait = Math.max(0, maintenanceState.lastActivity + idleMs - Date.now());
    entry.timer = setTimeout(() => {
        // Someone chatted in the meantime (possibly in another session): keep waiting.
        if (idleMs > 0 && Date.now() - maintenanceState.lastActivity < idleMs) return armMaintenanceTimer(sessionId, entry);
        if (maintenanceState.running.has(sessionId)) return armMaintenanceTimer(sessionId, entry);
        if (maintenanceState.pending.get(sessionId) !== entry) return;
        maintenanceState.pending.delete(sessionId);
        void runDeferredMaintenance(entry);
    }, idleMs > 0 ? Math.max(wait, 1000) : 0);
    entry.timer.unref?.();
}

/** Returns true when the utility model was used. */
async function updateWindowAndSummary(sessionId: number, built: BuildContextResult): Promise<boolean> {
    let usedModel = false;
    try {
        const session = await chatService.getSessionById(sessionId);
        if (!session) return false;
        if (built.newContextStartMessageId != null && built.newContextStartMessageId !== session.contextStartMessageId) {
            await chatService.updateSessionMarkers(sessionId, { contextStartMessageId: built.newContextStartMessageId });
            Logger.info(`[Chat Pipeline] Session ${sessionId}: prompt window now starts at message ${built.newContextStartMessageId}`);
        }
        const windowStart = built.newContextStartMessageId ?? session.contextStartMessageId;
        if (windowStart == null) return false;
        const all = await chatService.getMessages(sessionId);
        let summary = session.summary;
        let covered = session.summarizedUpToMessageId || 0;
        let pending = all.filter(m => m.id > covered && m.id < windowStart);
        while (pending.length > 0) {
            const chunk: Message[] = [];
            let size = 0;
            for (const m of pending) {
                if (chunk.length > 0 && size + m.content.length > SUMMARY_CHUNK_CHARS) break;
                chunk.push(m);
                size += m.content.length;
            }
            usedModel = true;
            // Throws when the model gives nothing back: the mark then stays where it is.
            const updated = await chatService.updateRollingSummary(summary, chunk);
            covered = chunk[chunk.length - 1].id;
            if (updated) summary = updated;
            await chatService.updateSessionMarkers(sessionId, { summarizedUpToMessageId: covered, ...(updated ? { summary: updated } : {}) });
            pending = pending.slice(chunk.length);
        }
    } catch (err) {
        Logger.error('[Chat Pipeline] Rolling summary failed:', err);
    }
    return usedModel;
}

/** A slice that keeps failing is given up on once it is this long, so it cannot grow without bound. */
const RETAIN_GIVE_UP_MESSAGES = 40;

/** Messages after `mark`. The newest assistant message waits for the next cycle: it may still be swiped or regenerated. */
function messagesSince(all: Message[], mark: number): Message[] {
    const lastId = all[all.length - 1]?.id || 0;
    return all.filter(m => m.id > mark && !(m.id === lastId && m.role === 'assistant'));
}

const sliceDue = (slice: Message[]) => slice.filter(m => m.role === 'user').length >= RETAIN_EVERY_USER_TURNS;

/**
 * Sends one slice of conversation to long-term memory: as notes on what is worth keeping when
 * MEMORY_DIGEST is on, as the transcript otherwise. `before` is the conversation ahead of the
 * slice. Returns false when it should be tried again.
 */
export async function retainSlice(character: MaintenanceArgs['character'], persona: MaintenanceArgs['persona'], sessionId: number, slice: Message[], userName: string, before: Message[] = []): Promise<boolean> {
    let notes: string | undefined;
    if (CONFIG.MEMORY_DIGEST) {
        try {
            notes = await digestTranscript(slice, userName, character.name, before.slice(-3));
            Logger.info(`[Chat Pipeline] Memory notes for session ${sessionId}, messages ${slice[0].id}-${slice[slice.length - 1].id}: ${notes ? `${notes.length} characters` : 'nothing worth keeping'}`);
            // Nothing worth keeping is a result, not a failure: the slice is done.
            if (!notes) return true;
        } catch (error) {
            Logger.warn(`[Chat Pipeline] Could not write memory notes for session ${sessionId}:`, error);
            // About to be given up on: better the conversation itself in memory than nothing of it.
            if (slice.length <= RETAIN_GIVE_UP_MESSAGES) return false;
            notes = undefined;
        }
    }
    const ok = await memoryService.retainTranscript(character.id, sessionId, slice, userName, character.name, notes);
    if (ok && persona?.characterId && persona.characterId !== character.id) {
        await memoryService.retainTranscript(persona.characterId, sessionId, slice, userName, character.name, notes);
    }
    return ok;
}

/**
 * Long-term memory for what has been said since the mark (`last_retained_message_id`). The mark
 * moves when the slice was handled, and also when a long slice keeps failing.
 */
export async function retainNewMessages(character: MaintenanceArgs['character'], persona: MaintenanceArgs['persona'], sessionId: number, all: Message[], retainedUpTo: number, userName: string): Promise<void> {
    const slice = messagesSince(all, retainedUpTo);
    if (!sliceDue(slice)) return;
    Logger.debug(`[Chat Pipeline] Retaining ${slice.length} messages for ${character.name}`);
    const ok = await retainSlice(character, persona, sessionId, slice, userName, all.filter(m => m.id < slice[0].id));
    if (ok || slice.length > RETAIN_GIVE_UP_MESSAGES) {
        await chatService.updateSessionMarkers(sessionId, { lastRetainedMessageId: slice[slice.length - 1].id });
    }
}

async function runDeferredMaintenance(entry: PendingMaintenance) {
    const { sessionId, character, persona } = entry.args;
    maintenanceState.running.add(sessionId);
    try {
        const userName = persona?.name || 'User';
        const session = await chatService.getSessionById(sessionId);
        if (!session) return;
        // A meeting is remembered by both of its characters, each from their own side.
        if (session.kind === 'meeting') return await runMeetingMaintenance(sessionId);
        const all = await chatService.getMessages(sessionId);

        // --- Long-term memory + relationship profile ---
        let retainedUpTo = session.lastRetainedMessageId;
        if (retainedUpTo == null) {
            // First run for this session: start counting from this turn. Anything older was
            // handled (or not) by the previous memory cycle; re-sending it would duplicate facts.
            retainedUpTo = all.length >= 3 ? all[all.length - 3].id : 0;
            await chatService.updateSessionMarkers(sessionId, { lastRetainedMessageId: retainedUpTo });
        }
        // Long-term memory and the relationship notes each keep their own mark, so one of them
        // failing neither repeats nor skips the other's work.
        await retainNewMessages(character, persona, sessionId, all, retainedUpTo, userName);

        const notesSlice = messagesSince(all, session.lastProfiledMessageId ?? retainedUpTo);
        if (sliceDue(notesSlice)) {
            const ok = await profileService.updateFromTranscript(character.id, persona?.id, character.name, userName, notesSlice);
            if (ok || notesSlice.length > RETAIN_GIVE_UP_MESSAGES) {
                await chatService.updateSessionMarkers(sessionId, { lastProfiledMessageId: notesSlice[notesSlice.length - 1].id });
            }
        }

        // --- Periodic reflection into the lorebook ---
        if (entry.reflectionDue) {
            Logger.info(`[Chat Pipeline] Running periodic reflection for session ${sessionId}`);
            await chatService.generateSessionReflection(sessionId);
        }

        // --- Diary entries for finished sittings ---
        await diaryService.catchUp(character.id);
    } catch (err) {
        Logger.error('[Chat Pipeline] Background maintenance failed:', err);
    } finally {
        maintenanceState.running.delete(sessionId);
        sweepStorageDaily();
        rewarmChatModel();
    }
}

/**
 * Puts the chat model back in VRAM once background work is done. Hindsight keeps consolidating
 * for a while after a retain and can evict it again, so check once more a little later.
 */
function rewarmChatModel() {
    if (CONFIG.MAINTENANCE_IDLE_SECONDS === 0) return;
    const attempt = () => {
        if (maintenanceState.running.size > 0) return;
        void warmModel(CONFIG.OLLAMA_CHAT_MODEL);
    };
    attempt();
    setTimeout(attempt, 90_000).unref?.();
}

const DIARY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Diary entries are written once a sitting has been quiet for a few hours, but the check above
 * only runs after a chat with that character - so an entry would wait for the next visit.
 * This hourly sweep writes them on their own. It stays out of the way of an active chat and
 * puts the chat model back if it had to borrow the GPU.
 */
async function diarySweep() {
    if (!CONFIG.DIARY) return;
    const idleMs = Math.max(CONFIG.MAINTENANCE_IDLE_SECONDS * 1000, 60_000);
    if (Date.now() - maintenanceState.lastActivity < idleMs) return;
    if (maintenanceState.running.size > 0 || maintenanceState.pending.size > 0) return;
    try {
        const recent = rawSqlite.prepare(
            `SELECT DISTINCT s.character_id AS id FROM chat_sessions s
             JOIN chat_messages m ON m.session_id = s.id
             WHERE m.created_at > datetime('now', '-14 days')`
        ).all() as { id: number }[];
        // A meeting is filed under its first character; the other one keeps a diary of it too.
        const meetings = rawSqlite.prepare(
            `SELECT s.kind, s.participants FROM chat_sessions s
             WHERE s.kind = 'meeting'
               AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = s.id AND m.created_at > datetime('now', '-14 days'))`
        ).all() as { kind: string; participants: string | null }[];
        for (const id of meetings.flatMap(participantIds)) if (!recent.some(r => r.id === id)) recent.push({ id });
        if (recent.length === 0) return;
        const countEntries = () => (rawSqlite.prepare('SELECT COUNT(*) AS n FROM diary_entries').get() as { n: number }).n;
        const before = countEntries();
        const chatModelWasLoaded = await isModelLoaded(CONFIG.OLLAMA_CHAT_MODEL);
        for (const { id } of recent) {
            if (Date.now() - maintenanceState.lastActivity < idleMs) break; // someone started chatting
            await diaryService.catchUp(id);
        }
        const written = countEntries() - before;
        if (written > 0) {
            Logger.info(`[Chat Pipeline] Diary sweep wrote ${written} entr${written === 1 ? 'y' : 'ies'}`);
            if (chatModelWasLoaded) rewarmChatModel();
        }
    } catch (err) {
        Logger.error('[Chat Pipeline] Diary sweep failed:', err);
    }
}

/** Starts the hourly diary sweep once per process (called from instrumentation at server start). */
export function startDiarySweep() {
    const g = globalThis as Record<string, unknown>;
    if (g.__mellowcakeDiarySweep) return;
    // First pass shortly after start, then hourly.
    setTimeout(() => void diarySweep(), 3 * 60 * 1000).unref?.();
    const timer = setInterval(() => void diarySweep(), DIARY_SWEEP_INTERVAL_MS);
    timer.unref?.();
    g.__mellowcakeDiarySweep = timer;
}

/**
 * Wraps an async token producer as an NDJSON response:
 *   {"type":"token","text":"..."}   zero or more
 *   {"type":"done", ...payload}     exactly one on success
 *   {"type":"error","message":"..."} on failure
 * Generation and saving continue even if the browser goes away (PWA backgrounded).
 */
export function ndjsonResponse(run: (emit: (event: Record<string, unknown>) => void) => Promise<void>): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        async start(controller) {
            let open = true;
            const emit = (event: Record<string, unknown>) => {
                if (!open) return;
                try {
                    controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
                } catch {
                    open = false;
                }
            };
            try {
                await run(emit);
            } catch (error) {
                Logger.error('[Chat Pipeline] Stream failed:', error);
                emit({ type: 'error', message: 'Failed to generate a response.' });
            } finally {
                try {
                    controller.close();
                } catch { /* already closed */ }
            }
        },
    });
    return new Response(stream, {
        headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
        },
    });
}
