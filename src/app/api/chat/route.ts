import { NextRequest, NextResponse } from 'next/server';
import { chatService } from '@/services/chat-service';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { llmService, type GenerationStats } from '@/services/llm-service';
import { prepareContext, finalizeResponse, runMaintenance, ndjsonResponse, resolveLorebookNames, effectiveOptions } from '@/services/chat-pipeline';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { sessionId, content, model, personaId, lorebooks, options, trimLength } = body;
        const wantsStream = body.stream !== false;

        if (!sessionId || !content) {
            return new NextResponse('Missing sessionId or content', { status: 400 });
        }

        const selectedModel = model || CONFIG.OLLAMA_CHAT_MODEL;
        const logger = new PerformanceLogger(sessionId, selectedModel);
        logger.startTimer('total');
        logger.startTimer('preprocessing');

        const session = await chatService.getSessionById(sessionId);
        if (!session) return new NextResponse('Session not found', { status: 404 });

        const character = await characterService.getById(session.characterId);
        if (!character) return new NextResponse('Character not found', { status: 404 });

        // Use override if provided, otherwise session default
        const activePersonaId = personaId || session.personaId;
        const persona = activePersonaId ? (await personaService.getById(activePersonaId)) || null : null;
        const userName = persona?.name || 'User';

        const [userMsg] = await chatService.addMessage(sessionId, 'user', content, undefined, userName);
        const history = await chatService.getMessages(sessionId);
        logger.endTimer('preprocessing');

        const llmOptions = effectiveOptions(session, options);

        const generate = async (emit: (event: Record<string, unknown>) => void) => {
            emit({ type: 'user', message: userMsg });

            const built = await prepareContext({
                mode: 'chat',
                session,
                character,
                persona,
                history,
                lorebookNames: resolveLorebookNames(lorebooks, session, character),
                numPredict: llmOptions.num_predict || 200,
                model: selectedModel,
                logger,
            });

            Logger.info(`[Chat API] Generating with ${selectedModel} (~${built.estimatedTokens} prompt tokens, ${built.memoryCount} memories)`);
            logger.startTimer('llm_generation');
            const stats: GenerationStats = {};
            let raw = '';
            const params = { ...llmOptions, num_ctx: built.numCtx, stop: [`\n${userName}:`] };
            for await (const delta of llmService.chatStream(selectedModel, built.messages, params, stats)) {
                raw += delta;
                emit({ type: 'token', text: delta });
            }
            logger.endTimer('llm_generation');
            Logger.llm('chat', { messages: built.messages, response: raw, model: selectedModel, stats });

            if (stats.promptTokens && stats.promptTokens >= built.numCtx - 8) {
                Logger.warn(`[Chat API] Prompt filled the whole context window (${stats.promptTokens} tokens) - it was probably truncated. Raise OLLAMA_NUM_CTX.`);
            }

            logger.startTimer('postprocessing');
            const responseContent = finalizeResponse(raw, character.name, trimLength) || '...';
            const promptUsed = JSON.stringify({
                messages: built.messages,
                breakdown: built.breakdown,
                model: selectedModel,
                contextLimit: built.numCtx,
                promptTokens: stats.promptTokens,
            });
            const [assistantMsg] = await chatService.addMessage(sessionId, 'assistant', responseContent, promptUsed, character.name);
            logger.endTimer('postprocessing');
            logger.endTimer('total');
            logger.flush();

            emit({ type: 'done', userMessage: userMsg, assistantMessage: assistantMsg });
            runMaintenance({ sessionId, character, persona, built });
            return { userMessage: userMsg, assistantMessage: assistantMsg };
        };

        if (wantsStream) {
            return ndjsonResponse(async emit => {
                await generate(emit);
            });
        }
        return NextResponse.json(await generate(() => { }));
    } catch (error) {
        Logger.error('[Chat API] Error in chat endpoint:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
