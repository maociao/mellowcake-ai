import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_REPLY_TOKENS } from '@/lib/reply-limits';
import { reminderService } from '@/services/reminder-service';
import { chatService } from '@/services/chat-service';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { type GenerationStats } from '@/services/llm-service';
import { prepareContext, finalizeResponse, removeEchoedSentences, streamReply, ndjsonResponse, resolveLorebookNames, effectiveOptions } from '@/services/chat-pipeline';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';

import { db } from '@/lib/db';
import { chatMessages } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { messageId, options, trimLength, personaId, lorebooks: lorebooksOverride } = body;
        const wantsStream = body.stream !== false;

        if (!messageId) {
            return new NextResponse('Missing messageId', { status: 400 });
        }

        const targetMsg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!targetMsg) return new NextResponse('Message not found', { status: 404 });

        const sessionId = targetMsg.sessionId;
        const selectedModel = CONFIG.OLLAMA_CHAT_MODEL;
        const logger = new PerformanceLogger(String(sessionId), selectedModel);
        logger.startTimer('total');
        logger.startTimer('preprocessing');

        const session = await chatService.getSessionById(sessionId);
        if (!session) return new NextResponse('Session not found', { status: 404 });
        if (session.kind !== 'chat') return new NextResponse('That is a meeting, not a chat', { status: 400 });

        const character = await characterService.getById(session.characterId);
        if (!character) return new NextResponse('Character not found', { status: 404 });

        const activePersonaId = personaId || session.personaId;
        const persona = activePersonaId ? (await personaService.getById(activePersonaId)) || null : null;
        const userName = persona?.name || 'User';

        const allMessages = await chatService.getMessages(sessionId);
        const targetIndex = allMessages.findIndex(m => m.id === messageId);
        if (targetIndex === -1) return new NextResponse('Message not in history', { status: 500 });

        // Special handling for First Message (Intro)
        if (targetIndex === 0 && character.autoGenerateIntro) {
            Logger.info(`[Regenerate API] Regenerating Intro Message for ${messageId}`);
            const newContent = await chatService.generateIntroMessage(character, activePersonaId);
            const updatedMessages = await chatService.addSwipe(messageId, newContent);
            if (!updatedMessages) return new NextResponse('Failed to update message', { status: 500 });
            if (wantsStream) return ndjsonResponse(async emit => emit({ type: 'done', message: updatedMessages[0] }));
            return NextResponse.json(updatedMessages[0]);
        }

        // Context is everything before the message being regenerated
        const history = allMessages.slice(0, targetIndex);
        logger.endTimer('preprocessing');

        const llmOptions = effectiveOptions(session, options);

        const generate = async (emit: (event: Record<string, unknown>) => void) => {
            const built = await prepareContext({
                mode: 'chat',
                session,
                character,
                persona,
                history,
                lorebookNames: resolveLorebookNames(lorebooksOverride, session, character),
                numPredict: llmOptions.num_predict || DEFAULT_REPLY_TOKENS,
                model: selectedModel,
                webSearch: body.webSearch,
                logger,
            });

            Logger.info(`[Regenerate API] Regenerating message ${messageId} with ${selectedModel} (~${built.estimatedTokens} prompt tokens; temperature ${llmOptions.temperature ?? 'default'}, top_p ${llmOptions.top_p ?? 'default'}, top_k ${llmOptions.top_k ?? 'default'}, min_p ${llmOptions.min_p ?? 'default'})`);
            logger.startTimer('llm_generation');
            const stats: GenerationStats = {};
            const params = { ...llmOptions, num_ctx: built.numCtx, stop: [`\n${userName}:`] };
            const { raw, messages: promptMessages, sources, searchQuery } = await streamReply(selectedModel, built, params, stats, emit);
            logger.endTimer('llm_generation');
            Logger.llm('regenerate', { messages: promptMessages, response: raw, model: selectedModel, stats });

            logger.startTimer('postprocessing');
            const previous = history[history.length - 1];
            const echoFree = previous?.role === 'assistant' ? removeEchoedSentences(raw, previous.content) : raw;
            const responseContent = finalizeResponse(echoFree, character.name, trimLength) || '...';
            const promptUsed = JSON.stringify({
                messages: promptMessages,
                breakdown: built.breakdown,
                model: selectedModel,
                contextLimit: built.numCtx,
                promptTokens: stats.promptTokens,
                searchQuery,
            });
            const updatedMessages = await chatService.addSwipe(messageId, responseContent, promptUsed, sources);
            if (!updatedMessages) throw new Error('Failed to update message');
            logger.endTimer('postprocessing');
            logger.endTimer('total');
            logger.flush();

            // Only a reply to something the user wrote can agree a reminder, and only what they typed
            // counts: not the description of a picture, and not text a web search brought in.
            const asked = history[history.length - 1];
            const reminderNotes = built.reminders && asked?.role === 'user'
                ? await reminderService.fromChatTurn({
                    userText: asked.content.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '), reply: responseContent, model: selectedModel, messages: built.messages,
                    userName, charName: character.name, numCtx: built.numCtx, characterId: character.id, personaId: persona?.id || 0, messageId, regenerated: true,
                })
                : [];
            emit({ type: 'done', message: updatedMessages[0], reminderNotes });
            return { ...updatedMessages[0], reminderNotes };
        };

        if (wantsStream) {
            return ndjsonResponse(async emit => {
                await generate(emit);
            });
        }
        return NextResponse.json(await generate(() => { }));
    } catch (error) {
        Logger.error('[Regenerate API] Error:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
