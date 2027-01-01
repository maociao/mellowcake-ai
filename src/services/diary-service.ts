import { db } from '@/lib/db';
import { diaryEntries, chatSessions, chatMessages, characters, personas } from '@/lib/db/schema';
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm';
import { llmService } from './llm-service';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { cleanMessageContent, parseDbDate } from '@/lib/context-manager';
import { markOf, oneLine, participantIds } from '@/lib/meeting-context';
import { chatService } from './chat-service';

const SITTING_GAP_MS = 3 * 60 * 60 * 1000; // a conversation "sitting" ends after 3h of silence
const MIN_MESSAGES = 6;
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000; // never back-fill conversations older than this
const MAX_TRANSCRIPT_CHARS = 16000;

let running = false; // one diary job at a time; they share the GPU with the chat

/** "a scene in which you met Mara, with Sam there". */
async function meetingLabel(session: typeof chatSessions.$inferSelect, characterId: number, userName: string): Promise<string> {
    const otherIds = participantIds(session).filter(id => id !== characterId);
    const others = otherIds.length > 0 ? await db.select({ name: characters.name }).from(characters).where(inArray(characters.id, otherIds)) : [];
    const names = others.map(o => oneLine(o.name, 80)).filter(Boolean).join(' and ') || 'someone';
    const user = oneLine(userName, 80) || 'User';
    return `a scene in which you met ${names}${session.userPresent === false ? `; ${user} was not there` : `, with ${user} there`}`;
}

export const diaryService = {
    async list(characterId: number, personaId?: number | null, limit: number = 50) {
        const where = personaId != null
            ? and(eq(diaryEntries.characterId, characterId), eq(diaryEntries.personaId, personaId || 0))
            : eq(diaryEntries.characterId, characterId);
        return await db.select().from(diaryEntries).where(where).orderBy(desc(diaryEntries.entryDate)).limit(limit);
    },

    /**
     * Most recent entries for the prompt, returned oldest first. The diary is the character's
     * own record, so it is the same whoever the character is talking to; each entry names the
     * person it was about. (Entries still record their persona, for reference.)
     */
    async recentForContext(characterId: number, limit: number = 3) {
        if (!CONFIG.DIARY) return [];
        const rows = await this.list(characterId, null, limit);
        return rows.reverse();
    },

    async update(id: number, content: string) {
        const [row] = await db.update(diaryEntries).set({ content }).where(eq(diaryEntries.id, id)).returning();
        return row;
    },

    async remove(id: number) {
        await db.delete(diaryEntries).where(eq(diaryEntries.id, id));
    },

    /**
     * Writes diary entries for finished conversation sittings of this character.
     * Called after a chat with the character and by the hourly sweep in chat-pipeline;
     * "finished" means "quiet for a few hours".
     */
    async catchUp(characterId: number) {
        if (!CONFIG.DIARY || running) return;
        running = true;
        try {
            const character = (await db.select().from(characters).where(eq(characters.id, characterId)))[0];
            if (!character) return;

            const now = Date.now();
            const chats = await db.select().from(chatSessions)
                .where(and(eq(chatSessions.characterId, characterId), eq(chatSessions.kind, 'chat')))
                .orderBy(desc(chatSessions.updatedAt))
                .limit(5);
            // Meetings this character was in: each of the two writes an entry of their own.
            const meetings = (await db.select().from(chatSessions)
                .where(eq(chatSessions.kind, 'meeting'))
                .orderBy(desc(chatSessions.updatedAt)))
                .filter(session => participantIds(session).includes(characterId))
                .slice(0, 5);

            let written = 0;
            for (const session of [...chats, ...meetings]) {
                if (written >= 2) break; // keep each pass short
                const meeting = session.kind === 'meeting';
                // A chat keeps one mark. A meeting has two diarists, so each has their own; it is not
                // read off the entries, or deleting an entry would have it written again.
                const mark = meeting ? markOf(session, characterId, 'diary') : session.lastDiaryMessageId || 0;
                const pending = await db.select().from(chatMessages)
                    .where(and(
                        eq(chatMessages.sessionId, session.id),
                        gt(chatMessages.id, mark)
                    ))
                    .orderBy(asc(chatMessages.id));
                if (pending.length < MIN_MESSAGES) continue;

                // Take the first finished sitting: messages up to the first long silence.
                let end = pending.length; // exclusive
                for (let i = 1; i < pending.length; i++) {
                    const prev = parseDbDate(pending[i - 1].createdAt)?.getTime() || 0;
                    const cur = parseDbDate(pending[i].createdAt)?.getTime() || 0;
                    if (cur - prev > SITTING_GAP_MS) {
                        end = i;
                        break;
                    }
                }
                const sitting = pending.slice(0, end);
                const lastTime = parseDbDate(sitting[sitting.length - 1].createdAt)?.getTime() || 0;
                const stillActive = end === pending.length && now - lastTime < SITTING_GAP_MS;
                if (stillActive) continue;

                const markDone = async () => {
                    if (meeting) return chatService.setCharacterMark(session.id, characterId, 'diary', sitting[sitting.length - 1].id);
                    await db.update(chatSessions)
                        .set({ lastDiaryMessageId: sitting[sitting.length - 1].id })
                        .where(eq(chatSessions.id, session.id));
                };

                if (sitting.length < MIN_MESSAGES || now - lastTime > LOOKBACK_MS) {
                    await markDone(); // too short or too old to be worth an entry
                    continue;
                }

                let userName = 'User';
                if (session.personaId) {
                    const persona = (await db.select().from(personas).where(eq(personas.id, session.personaId)))[0];
                    if (persona) userName = persona.name;
                }

                const content = await this.writeEntry(character, userName, sitting, new Date(lastTime), meeting ? await meetingLabel(session, characterId, userName) : undefined);
                if (content) {
                    await db.insert(diaryEntries).values({
                        characterId,
                        personaId: session.personaId || 0,
                        sessionId: session.id,
                        content,
                        fromMessageId: sitting[0].id,
                        toMessageId: sitting[sitting.length - 1].id,
                        entryDate: new Date(lastTime).toISOString(),
                    });
                    written++;
                    Logger.info(`[Diary] Wrote entry for ${character.name} (session ${session.id}, ${sitting.length} messages)`);
                    await markDone();
                }
                // On failure leave the marker alone so a later pass retries.
            }
        } catch (error) {
            Logger.error('[Diary] catchUp failed:', error);
        } finally {
            running = false;
        }
    },

    async writeEntry(
        character: { name: string; personality: string },
        userName: string,
        messages: { role: string; content: string; name?: string | null }[],
        date: Date,
        /** What the transcript is, when it is not a conversation with the user ("a scene in which you met ..."). */
        occasion?: string
    ): Promise<string | null> {
        let transcript = messages
            .map(m => `${m.name || (m.role === 'user' ? userName : character.name)}: ${cleanMessageContent(m.content)}`)
            .join('\n');
        if (transcript.length > MAX_TRANSCRIPT_CHARS) {
            // Keep the beginning and the end; the middle of a very long sitting matters least.
            const half = MAX_TRANSCRIPT_CHARS / 2;
            transcript = `${transcript.slice(0, half)}\n[...]\n${transcript.slice(-half)}`;
        }
        const dateLabel = date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

        const prompt = `You are ${character.name}. Personality: ${character.personality}

Below is ${occasion || `your conversation with ${userName}`} from ${dateLabel}. Write a short private diary entry about it in first person, in your own voice.
- 3 to 5 sentences.
- Say what actually happened and what you talked about, how it made you feel, and anything you want to remember or follow up on next time.
- Only mention things that are in the conversation. Do not invent events.
- Output only the diary entry text. No date line, no title, no quotation marks.

CONVERSATION:
${transcript}

DIARY ENTRY:`;

        try {
            const raw = await llmService.chat(CONFIG.OLLAMA_UTILITY_MODEL, [{ role: 'user', content: prompt }], {
                temperature: 0.6,
                num_predict: 220,
            });
            let text = raw.trim().replace(/^["']|["']$/g, '').replace(/\s*\n+\s*/g, ' ').trim();
            // Roleplay models tend to overrun the requested length; keep the first few sentences.
            const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g);
            if (sentences && sentences.length > 5) text = sentences.slice(0, 5).join('').trim();
            return text.length >= 40 ? text : null;
        } catch (error) {
            Logger.error('[Diary] Failed to write entry:', error);
            return null;
        }
    },
};
