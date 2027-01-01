import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_REPLY_TOKENS } from '@/lib/reply-limits';
import { chatService } from '@/services/chat-service';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { getContextLimit, llmService, type GenerationStats } from '@/services/llm-service';
import { prepareContext, finalizeResponse, ndjsonResponse, noteChatActivity, resolveLorebookNames, effectiveOptions } from '@/services/chat-pipeline';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { cleanMessageContent } from '@/lib/context-manager';
import { MAX_DRAFT_CHARS, REWRITE_SCHEMA, readRewrite, rewritePrompt, rewriteTokens, usableDraft } from '@/lib/rewrite-draft';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { sessionId, personaId, options, trimLength } = body;
        const wantsStream = body.stream !== false;

        if (!sessionId) {
            return new NextResponse('Missing sessionId', { status: 400 });
        }
        // With a draft, the persona's next message is not invented: what the user typed is reworded in the persona's voice.
        const draft = body.draft === undefined ? null : usableDraft(body.draft);
        if (body.draft !== undefined && !draft) {
            return new NextResponse(`Nothing to rewrite, or more than ${MAX_DRAFT_CHARS} characters`, { status: 400 });
        }

        const model = CONFIG.OLLAMA_CHAT_MODEL;
        const logger = new PerformanceLogger(sessionId, model);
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

        const history = await chatService.getMessages(sessionId);
        logger.endTimer('preprocessing');

        if (draft) {
            // A persona can be a character card of its own; that card then says who the user is.
            const linked = persona?.characterId && persona.characterId !== character.id ? await characterService.getById(persona.characterId) : null;
            // As in the chat prompt: in the persona's own text {{user}} is the user; in a card used as the user, {{char}} is.
            const own = (persona?.description || '').replace(/{{char}}/gi, () => character.name).replace(/{{user}}/gi, () => userName);
            const card = [linked?.description, linked?.personality].filter(Boolean).join('\n\n').replace(/{{char}}/gi, () => userName).replace(/{{user}}/gi, () => character.name);
            const about = [own, card].filter(Boolean).join('\n\n');
            // The user is writing: reminders and maintenance wait, as they do for a chat message.
            noteChatActivity();
            const messages = rewritePrompt({
                userName,
                charName: character.name.trim(),
                persona: about,
                recent: history.slice(-8).map(m => ({ fromUser: m.role === 'user', text: cleanMessageContent(m.content) })),
                draft,
            });
            Logger.info(`[Impersonate API] Rewording a draft for persona ${userName}...`);
            logger.startTimer('llm_generation');
            // The chat model at the chat's own context size: it is the one in memory, and another size would make Ollama reload it.
            const raw = await llmService.chat(model, messages, { temperature: 0.4, num_predict: rewriteTokens(draft), num_ctx: await getContextLimit(model), format: REWRITE_SCHEMA });
            Logger.llm('rewrite-draft', { messages, response: raw, model });
            logger.endTimer('llm_generation');
            logger.endTimer('total');
            logger.flush();
            // An answer that cannot be read leaves the user's own words as they are.
            const reworded = readRewrite(raw, draft);
            const answer = { content: reworded || draft, rewritten: !!reworded };
            if (wantsStream) return ndjsonResponse(async emit => { emit({ type: 'done', ...answer }); });
            return NextResponse.json(answer);
        }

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
