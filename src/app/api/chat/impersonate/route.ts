import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_REPLY_TOKENS } from '@/lib/reply-limits';
import { chatService } from '@/services/chat-service';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { llmService, type GenerationStats } from '@/services/llm-service';
import { prepareContext, finalizeResponse, ndjsonResponse, resolveLorebookNames, effectiveOptions } from '@/services/chat-pipeline';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { sessionId, personaId, options, trimLength } = body;
        const wantsStream = body.stream !== false;

        if (!sessionId) {
            return new NextResponse('Missing sessionId', { status: 400 });
        }

        const model = CONFIG.OLLAMA_CHAT_MODEL;
        const logger = new PerformanceLogger(sessionId, model);
        logger.startTimer('total');
        logger.startTimer('preprocessing');

        const session = await chatService.getSessionById(sessionId);
        if (!session) return new NextResponse('Session not found', { status: 404 });

        const character = await characterService.getById(session.characterId);
        if (!character) return new NextResponse('Character not found', { status: 404 });

        const activePersonaId = personaId || session.personaId;
        const persona = activePersonaId ? (await personaService.getById(activePersonaId)) || null : null;
        const userName = persona?.name || 'User';

        const history = await chatService.getMessages(sessionId);
        logger.endTimer('preprocessing');

        const llmOptions = effectiveOptions(session, options);

        const generate = async (emit: (event: Record<string, unknown>) => void) => {
            // Memories are only used when the persona is linked to a character (handled in prepareContext):
            // for a plain persona, injecting the character's memories makes the "user" remember
            // things only the character knows.
            const built = await prepareContext({
                mode: 'impersonate',
                session,
                character,
                persona,
                history,
                lorebookNames: resolveLorebookNames(undefined, session, character),
                numPredict: llmOptions.num_predict || DEFAULT_REPLY_TOKENS,
                model,
                logger,
            });

            Logger.info(`[Impersonate API] Generating response for persona ${userName}...`);
            logger.startTimer('llm_generation');
            const stats: GenerationStats = {};
            let raw = '';
            // Stop if it starts writing the character's reply
            const params = { ...llmOptions, num_ctx: built.numCtx, stop: [`\n${character.name}:`] };
            for await (const delta of llmService.chatStream(model, built.messages, params, stats)) {
                raw += delta;
                emit({ type: 'token', text: delta });
            }
            logger.endTimer('llm_generation');
            Logger.llm('impersonate', { messages: built.messages, response: raw, model, stats });

            const cleaned = finalizeResponse(raw, userName, trimLength);
            logger.endTimer('total');
            logger.flush();

            emit({ type: 'done', content: cleaned });
            return { content: cleaned };
        };

        if (wantsStream) {
            return ndjsonResponse(async emit => {
                await generate(emit);
            });
        }
        return NextResponse.json(await generate(() => { }));
    } catch (error) {
        Logger.error('[Impersonate API] Error:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
