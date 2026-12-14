import { chatService } from './chat-service';
import { getContextLimit } from './llm-service';
import { characterService } from './character-service';
import { memoryService } from './memory-service';
import { lorebookService } from './lorebook-service';
import { profileService } from './profile-service';
import { diaryService } from './diary-service';
import { excerptService } from './excerpt-service';
import { contextManager, formatTimeAgo, parseDbDate, cleanMessageContent, type BuildContextResult } from '@/lib/context-manager';
import { trimResponse, sanitizeQuotes } from '@/lib/text-utils';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { chatSessions, characters, personas, chatMessages } from '@/lib/db/schema';

type Session = typeof chatSessions.$inferSelect;
type Character = typeof characters.$inferSelect;
type Persona = typeof personas.$inferSelect;
type Message = typeof chatMessages.$inferSelect;

const RETAIN_EVERY_USER_TURNS = 3;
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
    logger?: PerformanceLogger;
}

export interface PreparedContext extends BuildContextResult {
    /** Context window the prompt was built for; send this as num_ctx. */
    numCtx: number;
    linkedCharacter: Character | null;
    memoryCount: number;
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
    const focus = mode === 'chat' ? lastUser : last;
    const counterpart = mode === 'chat' ? lastAssistant : lastUser;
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
        mode === 'chat' ? diaryService.recentForContext(character.id, persona?.id) : Promise.resolve([]),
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

    const numCtx = await getContextLimit(input.model);

    logger?.startTimer('context_construction');
    const built = contextManager.buildChatMessages({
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
        responseStyle: (session.responseStyle as 'short' | 'long') || 'long',
        numCtx,
        numPredict: input.numPredict,
    });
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

    return { ...built, numCtx, linkedCharacter, memoryCount: memories.length };
}

async function computeLastSeenGap(session: Session, character: Character, persona: Persona | null, history: Message[]): Promise<string | null> {
    try {
        const now = Date.now();
        const latest = history[history.length - 1];
        const previous = history[history.length - 2];
        const latestTime = parseDbDate(latest?.createdAt)?.getTime() || now;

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

/** Cleans up raw model output the same way for streamed and non-streamed replies. */
export function finalizeResponse(raw: string, speakerName: string, trimLength?: number): string {
    let text = (raw || '').trim();
    const prefix = `${speakerName}:`;
    if (text.startsWith(prefix)) text = text.substring(prefix.length).trim();
    text = trimResponse(text, trimLength || 800);
    if (CONFIG.SANITIZE_QUOTES) text = sanitizeQuotes(text);
    return text;
}

const maintenanceRunning = new Set<number>();

/**
 * Background work after a reply has been saved. Nothing here deletes messages:
 *  - persist the prompt window start when history overflowed, and fold the messages that
 *    left the window into the rolling summary
 *  - every few user turns, send the not-yet-retained slice of conversation to Hindsight
 *    and update the relationship profile from the same slice
 *  - periodic reflection, diary catch-up
 */
export function runMaintenance(args: {
    sessionId: number;
    character: Character;
    persona: Persona | null;
    built: BuildContextResult;
}) {
    const { sessionId, character, persona, built } = args;
    if (maintenanceRunning.has(sessionId)) return;
    maintenanceRunning.add(sessionId);

    (async () => {
        try {
            const userName = persona?.name || 'User';
            let session = await chatService.getSessionById(sessionId);
            if (!session) return;
            const all = await chatService.getMessages(sessionId);

            // --- 1. Prompt window + rolling summary ---
            if (built.newContextStartMessageId != null && built.newContextStartMessageId !== session.contextStartMessageId) {
                await chatService.updateSessionMarkers(sessionId, { contextStartMessageId: built.newContextStartMessageId });
                Logger.info(`[Chat Pipeline] Session ${sessionId}: prompt window now starts at message ${built.newContextStartMessageId}`);
            }
            const windowStart = built.newContextStartMessageId ?? session.contextStartMessageId;
            if (windowStart != null) {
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
                    const updated = await chatService.updateRollingSummary(summary, chunk);
                    covered = chunk[chunk.length - 1].id;
                    if (updated) summary = updated;
                    await chatService.updateSessionMarkers(sessionId, { summarizedUpToMessageId: covered, ...(updated ? { summary: updated } : {}) });
                    pending = pending.slice(chunk.length);
                }
            }

            // --- 2. Long-term memory + relationship profile ---
            // The newest assistant message is left for the next cycle: it may still be swiped or regenerated.
            const lastId = all[all.length - 1]?.id || 0;
            let retainedUpTo = session.lastRetainedMessageId;
            if (retainedUpTo == null) {
                // First run for this session: start counting from this turn. Anything older was
                // handled (or not) by the previous memory cycle; re-sending it would duplicate facts.
                retainedUpTo = all.length >= 3 ? all[all.length - 3].id : 0;
                await chatService.updateSessionMarkers(sessionId, { lastRetainedMessageId: retainedUpTo });
            }
            const slice = all.filter(m => m.id > (retainedUpTo as number) && !(m.id === lastId && m.role === 'assistant'));
            const userTurns = slice.filter(m => m.role === 'user').length;
            if (userTurns >= RETAIN_EVERY_USER_TURNS) {
                Logger.debug(`[Chat Pipeline] Retaining ${slice.length} messages for ${character.name}`);
                const ok = await memoryService.retainTranscript(character.id, sessionId, slice, userName, character.name);
                if (persona?.characterId && persona.characterId !== character.id) {
                    await memoryService.retainTranscript(persona.characterId, sessionId, slice, userName, character.name);
                }
                await profileService.updateFromTranscript(character.id, persona?.id, character.name, userName, slice);
                // If Hindsight was unreachable keep the slice for a retry, but never let it grow without bound.
                if (ok || slice.length > 40) {
                    await chatService.updateSessionMarkers(sessionId, { lastRetainedMessageId: slice[slice.length - 1].id });
                }
            }

            // --- 3. Periodic reflection into the lorebook ---
            session = await chatService.getSessionById(sessionId);
            const turnCount = session?.userTurnCount || 0;
            if (turnCount > 0 && turnCount % 13 === 0 && all[all.length - 1]?.role === 'assistant') {
                Logger.info(`[Chat Pipeline] Triggering periodic reflection (turn ${turnCount})`);
                await chatService.generateSessionReflection(sessionId);
            }

            // --- 4. Diary entries for finished sittings ---
            await diaryService.catchUp(character.id);
        } catch (err) {
            Logger.error('[Chat Pipeline] Background maintenance failed:', err);
        } finally {
            maintenanceRunning.delete(sessionId);
        }
    })();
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
