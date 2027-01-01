import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { oneLine } from '@/lib/meeting-context';
import { DEFAULT_REPLY_TOKENS } from '@/lib/reply-limits';
import { MAX_PICTURES_PER_MESSAGE, sentPictureFile, withPictures } from '@/lib/sent-pictures';
import { chatService } from '@/services/chat-service';
import { effectiveOptions, finalizeResponse, ndjsonResponse, removeEchoedSentences, runMaintenance, streamReply } from '@/services/chat-pipeline';
import { llmService, type GenerationStats } from '@/services/llm-service';
import { meetingCast } from '@/services/meeting-memory';
import { meetingService } from '@/services/meeting-service';
import { personaService } from '@/services/persona-service';
import { reminderService } from '@/services/reminder-service';

const MAX_SAY_CHARS = 8000;

/**
 * One line of a meeting: the character named in `speakerId` speaks next. With `say` (and
 * `pictures`) the user's own line is saved first; with `direction` the line is steered without
 * anything being said; with `regenerate` (a message id) an existing line is written again.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
    const id = Number((await context.params).id);
    let held = false;
    try {
        const body = await request.json().catch(() => null);
        if (!Number.isInteger(id) || id <= 0 || !body || typeof body !== 'object') return new NextResponse('Invalid request', { status: 400 });
        const wantsStream = body.stream !== false;

        const session = await meetingService.get(id);
        if (!session) return new NextResponse('Meeting not found', { status: 404 });
        // Taken before the transcript is read, so a line is never written from a list another turn is changing.
        if (!meetingService.begin(id)) return new NextResponse('A line is being written in this meeting already', { status: 409 });
        held = true;
        const cast = await meetingCast(session);
        if (cast.length < 2) return new NextResponse('One of the characters of this meeting no longer exists', { status: 409 });

        const all = await chatService.getMessages(id);
        const regenerateId = body.regenerate == null ? null : Number(body.regenerate);
        const target = regenerateId == null ? null : all.find(m => m.id === regenerateId);
        if (regenerateId != null && (!target || target.role !== 'assistant' || !target.characterId)) {
            return new NextResponse('That line cannot be written again', { status: 400 });
        }

        const speaker = cast.find(c => c.id === (target ? target.characterId : Number(body.speakerId)));
        const other = cast.find(c => c.id !== speaker?.id);
        if (!speaker || !other) return new NextResponse('Pick one of the two characters to speak', { status: 400 });

        const persona = session.personaId ? (await personaService.getById(session.personaId)) || null : null;
        const userName = persona?.name || 'User';

        // What the user says in the scene, and the pictures sent with it.
        const say = !target && typeof body.say === 'string' ? body.say.trim() : '';
        const asked: unknown[] = !target && Array.isArray(body.pictures) ? body.pictures : [];
        const pictures = CONFIG.OLLAMA_VISION_MODEL
            ? asked.slice(0, MAX_PICTURES_PER_MESSAGE).filter((address): address is string => !!sentPictureFile(address))
            : [];
        if (asked.length > 0 && pictures.length === 0) return new NextResponse('The picture could not be found; attach it again', { status: 400 });
        if (say.length > MAX_SAY_CHARS) return new NextResponse('That is too long for one line', { status: 400 });
        if ((say || pictures.length > 0) && session.userPresent === false) {
            return new NextResponse(`${userName} is not in this scene; give a direction instead, or join the scene`, { status: 400 });
        }
        // A regenerated line is written to the direction it had, unless a new one is given.
        const direction = meetingService.direction(body.direction) || (target && body.direction === undefined ? target.direction || '' : '');

        const llmOptions = effectiveOptions(session, body.options && typeof body.options === 'object' ? body.options : undefined);
        const model = CONFIG.OLLAMA_CHAT_MODEL;

        const generate = async (emit: (event: Record<string, unknown>) => void) => {
            try {
                let userMsg = null;
                if (say || pictures.length > 0) {
                    // Saved at once, so nothing typed is lost if the rest fails.
                    userMsg = (await chatService.addMessage(id, 'user', withPictures(say, pictures.map(address => ({ address, description: '' }))), undefined, userName))[0];
                    emit({ type: 'user', message: userMsg });
                    // Both characters have heard from the user: their check-ins stop backing off.
                    for (const character of cast) void reminderService.userWrote(character.id, persona?.id || 0).catch(error => Logger.warn('[Reminders] Could not note that the user wrote:', error));
                    if (pictures.length > 0) {
                        // Neither character can see a picture: both get what the vision model saw in it.
                        emit({ type: 'viewing', count: pictures.length });
                        const described: { address: string; description: string }[] = [];
                        for (const address of pictures) {
                            let description = '';
                            try {
                                description = await llmService.describePicture(fs.readFileSync(sentPictureFile(address)!).toString('base64'), say);
                            } catch (error) {
                                Logger.error('[Meetings API] Could not describe a picture:', error);
                            }
                            described.push({ address, description });
                        }
                        const updated = await chatService.updateMessageContent(userMsg.id, withPictures(say, described));
                        if (updated?.[0]) {
                            userMsg = updated[0];
                            emit({ type: 'user', message: userMsg });
                        }
                    }
                }

                const history = target ? all.slice(0, all.findIndex(m => m.id === target.id)) : await chatService.getMessages(id);
                const built = await meetingService.prepare({
                    session, speaker, other, persona, history, direction,
                    numPredict: llmOptions.num_predict || DEFAULT_REPLY_TOKENS, model,
                });

                Logger.info(`[Meetings API] ${speaker.name} ${target ? 'speaks again' : 'speaks'} in meeting ${id} (~${built.estimatedTokens} prompt tokens, ${built.memoryCount} memories${direction ? ', directed' : ''})`);
                const stats: GenerationStats = {};
                // The model must stop where someone else's line would begin.
                // By the whole name and by the first: the model tends to write "\nMara:" for "Mara Lind".
                const speakerNames = [other.name, userName].map(name => oneLine(name, 80)).filter(Boolean);
                const stop = [...new Set(speakerNames.flatMap(name => [name, name.split(' ')[0]]))].map(name => `\n${name}:`);
                const params = { ...llmOptions, num_ctx: built.numCtx, stop };
                const { raw, messages: promptMessages, sources, searchQuery } = await streamReply(model, built, params, stats, emit);
                Logger.llm(target ? 'meeting-regenerate' : 'meeting', { messages: promptMessages, response: raw, model, stats });
                if (stats.promptTokens && stats.promptTokens >= built.numCtx - 8) {
                    Logger.warn(`[Meetings API] Prompt filled the whole context window (${stats.promptTokens} tokens) - it was probably truncated.`);
                }

                const previous = history[history.length - 1];
                const ownPrevious = previous?.role === 'assistant' && previous.characterId === speaker.id ? previous.content : undefined;
                const content = finalizeResponse(removeEchoedSentences(raw, ownPrevious), speaker.name.trim(), body.trimLength);
                // Nothing written (the model began with someone else's line and was stopped there). Saving
                // "..." would put empty lines into the scene, one after another when the two are left to talk.
                if (!content.trim()) throw new Error(`${speaker.name.trim()} wrote nothing`);
                const promptUsed = JSON.stringify({
                    messages: promptMessages, breakdown: built.breakdown, model,
                    contextLimit: built.numCtx, promptTokens: stats.promptTokens, searchQuery,
                });

                if (target) {
                    const updated = await chatService.addSwipe(target.id, content, promptUsed, sources);
                    if (!updated) throw new Error('The line is gone');
                    emit({ type: 'done', message: updated[0] });
                    return { message: updated[0] };
                }
                const [assistantMsg] = await chatService.addMessage(id, 'assistant', content, promptUsed, speaker.name, false, sources, { characterId: speaker.id, direction });
                // Awaited, and before the line is handed over: the next line may be asked for at once,
                // and it must find the window and summary settled and the utility model finished.
                await runMaintenance({ sessionId: id, character: speaker, persona, built });
                emit({ type: 'done', userMessage: userMsg, assistantMessage: assistantMsg });
                return { userMessage: userMsg, assistantMessage: assistantMsg };
            } finally {
                meetingService.end(id);
            }
        };

        // From here the turn is released by `generate` itself, which outlives this function when streaming.
        held = false;
        if (wantsStream) return ndjsonResponse(async emit => { await generate(emit); });
        return NextResponse.json(await generate(() => { }));
    } catch (error) {
        Logger.error('[Meetings API] A line could not be written:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    } finally {
        // Every refusal above, and anything thrown before the line was started.
        if (held) meetingService.end(id);
    }
}
