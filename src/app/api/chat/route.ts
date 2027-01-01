import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_REPLY_TOKENS } from '@/lib/reply-limits';
import { reminderService } from '@/services/reminder-service';
import { chatService } from '@/services/chat-service';
import { characterService } from '@/services/character-service';
import { personaService } from '@/services/persona-service';
import { type GenerationStats } from '@/services/llm-service';
import { prepareContext, finalizeResponse, removeEchoedSentences, streamReply, runMaintenance, ndjsonResponse, resolveLorebookNames, effectiveOptions } from '@/services/chat-pipeline';
import { PerformanceLogger } from '@/lib/performance-logger';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { callReply, CALL_REPLY_CHARS, CALL_REPLY_TOKENS } from '@/lib/call-speech';
import fs from 'fs';
import { llmService } from '@/services/llm-service';
import { MAX_PICTURES_PER_MESSAGE, sentPictureFile, withPictures } from '@/lib/sent-pictures';

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { sessionId, content, model, personaId, lorebooks, options, trimLength } = body;
        const wantsStream = body.stream !== false;

        // Pass turn: no user message; the character continues from its own last message.
        const passTurn = body.pass === true;
        // Voice call: short spoken replies, no pictures.
        const callMode = body.callMode === true;

        // Pictures sent with the message: addresses returned by /api/chat/pictures.
        const asked: unknown[] = Array.isArray(body.pictures) && !passTurn && !callMode ? body.pictures : [];
        const pictures = CONFIG.OLLAMA_VISION_MODEL
            ? asked.slice(0, MAX_PICTURES_PER_MESSAGE).filter((address): address is string => !!sentPictureFile(address))
            : [];
        if (asked.length > 0 && pictures.length === 0) {
            return new NextResponse('The picture could not be found; attach it again', { status: 400 });
        }
        const text = typeof content === 'string' ? content : '';

        if (!sessionId || (!text && pictures.length === 0 && !passTurn)) {
            return new NextResponse('Missing sessionId or content', { status: 400 });
        }

        const selectedModel = model || CONFIG.OLLAMA_CHAT_MODEL;
        const logger = new PerformanceLogger(sessionId, selectedModel);
        logger.startTimer('total');
        logger.startTimer('preprocessing');

        const session = await chatService.getSessionById(sessionId);
        if (!session) return new NextResponse('Session not found', { status: 404 });
        if (session.kind !== 'chat') return new NextResponse('That is a meeting, not a chat', { status: 400 });

        const character = await characterService.getById(session.characterId);
        if (!character) return new NextResponse('Character not found', { status: 404 });

        // Use override if provided, otherwise session default
        const activePersonaId = personaId || session.personaId;
        const persona = activePersonaId ? (await personaService.getById(activePersonaId)) || null : null;
        const userName = persona?.name || 'User';
        // The diary and the relationship notes are filed under the chat's persona, so a persona
        // picked on the page has to be recorded on the chat as well.
        if (persona && persona.id !== session.personaId) {
            await chatService.updateSession(sessionId, { personaId: persona.id });
            session.personaId = persona.id;
        }

        // Saved at once, pictures included, so nothing is lost if describing them fails or takes long.
        const undescribed = pictures.map(address => ({ address, description: '' }));
        let userMsg = passTurn ? null : (await chatService.addMessage(sessionId, 'user', withPictures(text, undescribed), undefined, userName, callMode))[0];
        // Writing to a character answers its check-ins: they stop backing off.
        if (userMsg) void reminderService.userWrote(character.id, persona?.id || 0).catch(error => Logger.warn('[Reminders] Could not note that the user wrote:', error));
        let history = await chatService.getMessages(sessionId);
        if (passTurn && history.length === 0) {
            return new NextResponse('Nothing to continue from', { status: 400 });
        }
        logger.endTimer('preprocessing');

        const llmOptions = effectiveOptions(session, options);
        // Spoken replies are mostly short, but a question may need a real answer. The limit is there
        // to stop a rambling reply from holding up the call, not to cut an explanation in half.
        if (callMode) llmOptions.num_predict = CALL_REPLY_TOKENS;

        const generate = async (emit: (event: Record<string, unknown>) => void) => {
            if (userMsg) emit({ type: 'user', message: userMsg });

            // The character cannot see pictures: a vision model writes down what each one shows,
            // and that description is what goes into this prompt and every later one.
            if (userMsg && pictures.length > 0) {
                emit({ type: 'viewing', count: pictures.length });
                const described: { address: string; description: string }[] = [];
                for (const address of pictures) {
                    let description = '';
                    try {
                        const started = Date.now();
                        description = await llmService.describePicture(fs.readFileSync(sentPictureFile(address)!).toString('base64'), text);
                        Logger.info(`[Chat API] Picture described in ${Date.now() - started} ms (${description.length} characters)`);
                    } catch (error) {
                        Logger.error('[Chat API] Could not describe a picture:', error);
                    }
                    described.push({ address, description });
                }
                const updated = await chatService.updateMessageContent(userMsg.id, withPictures(text, described));
                if (updated?.[0]) {
                    userMsg = updated[0];
                    history = await chatService.getMessages(sessionId);
                    emit({ type: 'user', message: userMsg });
                }
            }

            const built = await prepareContext({
                mode: 'chat',
                session,
                character,
                persona,
                history,
                lorebookNames: resolveLorebookNames(lorebooks, session, character),
                numPredict: llmOptions.num_predict || DEFAULT_REPLY_TOKENS,
                model: selectedModel,
                callMode,
                webSearch: body.webSearch,
                logger,
            });

            Logger.info(`[Chat API] ${passTurn ? 'Continuing' : 'Generating'} with ${selectedModel} (~${built.estimatedTokens} prompt tokens, ${built.memoryCount} memories; temperature ${llmOptions.temperature ?? 'default'}, top_p ${llmOptions.top_p ?? 'default'}, top_k ${llmOptions.top_k ?? 'default'}, min_p ${llmOptions.min_p ?? 'default'})`);
            logger.startTimer('llm_generation');
            const stats: GenerationStats = {};
            const params = { ...llmOptions, num_ctx: built.numCtx, stop: [`\n${userName}:`] };
            const { raw, messages: promptMessages, sources, searchQuery } = await streamReply(selectedModel, built, params, stats, emit);
            logger.endTimer('llm_generation');
            Logger.llm(passTurn ? 'chat-pass' : 'chat', { messages: promptMessages, response: raw, model: selectedModel, stats });

            if (stats.promptTokens && stats.promptTokens >= built.numCtx - 8) {
                Logger.warn(`[Chat API] Prompt filled the whole context window (${stats.promptTokens} tokens) - it was probably truncated. Raise OLLAMA_NUM_CTX.`);
            }

            logger.startTimer('postprocessing');
            const previous = history[history.length - 1];
            const echoFree = previous?.role === 'assistant' ? removeEchoedSentences(raw, previous.content) : raw;
            // A call has no pictures, and a reply that hit the length limit must not stop mid-sentence.
            const spoken = callMode ? callReply(echoFree) : echoFree;
            const responseContent = finalizeResponse(spoken, character.name, callMode ? CALL_REPLY_CHARS : trimLength) || '...';
            const promptUsed = JSON.stringify({
                messages: promptMessages,
                breakdown: built.breakdown,
                model: selectedModel,
                contextLimit: built.numCtx,
                promptTokens: stats.promptTokens,
                searchQuery,
            });
            const [assistantMsg] = await chatService.addMessage(sessionId, 'assistant', responseContent, promptUsed, character.name, callMode, sources);
            logger.endTimer('postprocessing');
            logger.endTimer('total');
            logger.flush();

            // A reminder asked for or promised in this turn goes into the character's ledger.
            const fromTurn = () => built.reminders
                ? reminderService.fromChatTurn({
                    // The prompt as it was before any web search: text from the web must not be able to set or stop a reminder.
                    userText: passTurn ? '' : text, reply: responseContent, model: selectedModel, messages: built.messages, userName, charName: character.name,
                    numCtx: built.numCtx, characterId: character.id, personaId: persona?.id || 0, messageId: assistantMsg.id,
                })
                : Promise.resolve([]);
            // In a call the reply is being spoken as it arrives: its last words must not wait for
            // this check, so the reply is handed over first and the notes follow in their own event.
            const late = callMode && wantsStream;
            if (late) emit({ type: 'done', userMessage: userMsg, assistantMessage: assistantMsg, reminderNotes: [] });
            const reminderNotes = await fromTurn();
            if (late) { if (reminderNotes.length > 0) emit({ type: 'reminders', reminderNotes }); }
            else emit({ type: 'done', userMessage: userMsg, assistantMessage: assistantMsg, reminderNotes });
            runMaintenance({ sessionId, character, persona, built });
            return { userMessage: userMsg, assistantMessage: assistantMsg, reminderNotes };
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
