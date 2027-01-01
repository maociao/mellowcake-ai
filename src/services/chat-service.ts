import { sentPicturesAsText } from '@/lib/sent-pictures';
import { db } from '@/lib/db';
import { chatSessions, chatMessages, characters, personas, diaryEntries } from '@/lib/db/schema';
import { llmService } from './llm-service';
import { characterService } from './character-service';
import { eq, desc, asc, gte, and, sql } from 'drizzle-orm';
import { memoryService } from './memory-service';
import { lorebookService } from './lorebook-service';
import { personaService } from './persona-service';
import { profileService } from './profile-service';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { readMarks, rewindMarks, type MeetingMark } from '@/lib/meeting-context';

export const chatService = {
    async createSession(characterId: number, personaId?: number, name?: string, lorebooks?: string[], includeFirstMessage: boolean = true) {
        const [session] = await db.insert(chatSessions).values({
            characterId,
            personaId,
            name,
            lorebooks: lorebooks ? JSON.stringify(lorebooks) : undefined,
        }).returning();

        if (includeFirstMessage) {
            const character = await characterService.getById(characterId);
            if (character) {
                let initialMessage = character.firstMessage;

                if ((character as any).autoGenerateIntro) { // Cast as any until types are fully updated everywhere
                    initialMessage = await this.generateIntroMessage(character, personaId);
                }

                if (initialMessage) {
                    await this.addMessage(session.id, 'assistant', initialMessage, undefined, character.name);
                }
            }
        }

        return [session];
    },

    async generateIntroMessage(character: any, personaId?: number): Promise<string> {
        try {
            let userName = 'User';
            let contextMemories = '';

            if (personaId) {
                const persona = await personaService.getById(personaId);
                if (persona) {
                    userName = persona.name;
                    // Fetch memories relevant to this persona
                    const searchResult = await memoryService.searchMemories(character.id, userName, 5);
                    if (searchResult && searchResult.memories.length > 0) {
                        contextMemories = searchResult.memories.map((m: any) => `- ${m.content}`).join('\n');
                    }
                }
            }

            const profile = await profileService.getContent(character.id, personaId);

            const prompt = `You are ${character.name}.
Description: ${character.description}
Personality: ${character.personality}
Scenario: ${character.scenario || 'You are starting a conversation.'}

You are beginning a new chat with ${userName}.
${profile ? `What you know about ${userName} and your relationship:\n${profile}\n` : ''}${contextMemories ? `Here are some things you remember about ${userName}:\n${contextMemories}` : ''}

Task: Write an engaging opening message to start this conversation. Be true to your personality and the current scenario. Use ${userName}'s name if appropriate. Keep it to 1-2 sentences.`;

            const response = await llmService.chat(CONFIG.OLLAMA_CHAT_MODEL, [{ role: 'user', content: prompt }], { num_predict: 200 });
            return response || character.firstMessage || `Hello ${userName}.`; // Fallback

        } catch (error) {
            Logger.error('Failed to auto-generate intro message:', error);
            return character.firstMessage || 'Hello.';
        }
    },

    async updateSession(id: number, data: { name?: string; personaId?: number; lorebooks?: string[]; responseStyle?: 'short' | 'long'; shortTemperature?: number; longTemperature?: number; autoplay?: boolean }) {
        const updateData: any = { ...data, updatedAt: new Date().toISOString() };
        if (data.lorebooks) {
            updateData.lorebooks = JSON.stringify(data.lorebooks);
        }
        return await db.update(chatSessions)
            .set(updateData)
            .where(eq(chatSessions.id, id))
            .returning();
    },

    async getSessionById(id: number) {
        const result = await db.select().from(chatSessions).where(eq(chatSessions.id, id));
        return result[0] || null;
    },

    async getSessionsByCharacterId(characterId: number) {
        return await db.select()
            .from(chatSessions)
            // A meeting this character is in is not one of its chats.
            .where(and(eq(chatSessions.characterId, characterId), eq(chatSessions.kind, 'chat')))
            .orderBy(desc(chatSessions.updatedAt));
    },

    async addMessage(sessionId: number, role: 'user' | 'assistant' | 'system', content: string, promptUsed?: string, name?: string, viaCall = false, sources: unknown[] | null = null, meeting: { characterId?: number; direction?: string } = {}) {
        // Update session timestamp & increment user turn count
        const updateData: any = { updatedAt: new Date().toISOString() };

        if (role === 'user') {
            updateData.userTurnCount = sql`${chatSessions.userTurnCount} + 1`;
        }

        await db.update(chatSessions)
            .set(updateData)
            .where(eq(chatSessions.id, sessionId));

        return await db.insert(chatMessages).values({
            sessionId,
            role,
            content,
            promptUsed,
            name,
            viaCall,
            swipes: JSON.stringify([content]),
            currentIndex: 0,
            sources: sources ? JSON.stringify([sources]) : null,
            characterId: meeting.characterId ?? null,
            direction: meeting.direction || null,
        }).returning();
    },

    async addSwipe(messageId: number, content: string, promptUsed?: string, sources: unknown[] | null = null) {
        const msg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!msg) return null;

        const swipes = msg.swipes ? JSON.parse(msg.swipes) : [msg.content];
        swipes.push(content);
        const newIndex = swipes.length - 1;

        // One entry per swipe, like the audio paths.
        let allSources: unknown[] = [];
        try { allSources = msg.sources ? JSON.parse(msg.sources) : []; } catch { /* start again */ }
        if (sources || allSources.length > 0) {
            for (let i = 0; i < newIndex; i++) allSources[i] = allSources[i] ?? null;
            allSources[newIndex] = sources;
        }

        return await db.update(chatMessages)
            .set({
                swipes: JSON.stringify(swipes),
                currentIndex: newIndex,
                sources: allSources.length > 0 ? JSON.stringify(allSources) : null,
                content: content, // Set current content to the new swipe
                promptUsed: promptUsed || msg.promptUsed
            })
            .where(eq(chatMessages.id, messageId))
            .returning();
    },

    async updateMessageContent(messageId: number, newContent: string) {
        const msg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!msg) return null;

        const swipes = msg.swipes ? JSON.parse(msg.swipes) : [msg.content];
        const currentIndex = msg.currentIndex || 0;

        // Update the specific swipe if index is valid
        if (currentIndex >= 0 && currentIndex < swipes.length) {
            swipes[currentIndex] = newContent;
        } else {
            // Fallback: If index is weird, just push or reset? 
            // Better to assume if we are updating content, we update the active one.
            // If empty, init it.
            if (swipes.length === 0) swipes.push(newContent);
            else swipes[0] = newContent;
        }

        return await db.update(chatMessages)
            .set({
                content: newContent,
                swipes: JSON.stringify(swipes),
            })
            .where(eq(chatMessages.id, messageId))
            .returning();
    },

    async navigateSwipe(messageId: number, direction: 'left' | 'right') {
        const msg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!msg) return null;

        const swipes = msg.swipes ? JSON.parse(msg.swipes) : [msg.content];
        if (swipes.length <= 1) return [msg];

        let newIndex = (msg.currentIndex || 0) + (direction === 'left' ? -1 : 1);

        // Wrap around
        if (newIndex < 0) newIndex = swipes.length - 1;
        if (newIndex >= swipes.length) newIndex = 0;

        return await db.update(chatMessages)
            .set({
                currentIndex: newIndex,
                content: swipes[newIndex]
            })
            .where(eq(chatMessages.id, messageId))
            .returning();
    },

    async deleteSwipe(messageId: number, swipeIndex: number) {
        const msg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!msg) return { success: false, deletedMessage: false };

        const swipes = msg.swipes ? JSON.parse(msg.swipes) : [msg.content];

        // If it's the only swipe, delete the message completely
        if (swipes.length <= 1) {
            await this.deleteMessageFrom(messageId);
            return { success: true, deletedMessage: true };
        }

        // Validate index
        if (swipeIndex < 0 || swipeIndex >= swipes.length) {
            return { success: false, error: 'Invalid swipe index' };
        }

        // Remove the swipe at index
        swipes.splice(swipeIndex, 1);

        // Handle Audio Paths
        let audioPaths: string[] = [];
        if (msg.audioPaths) {
            try {
                audioPaths = JSON.parse(msg.audioPaths);
                if (Array.isArray(audioPaths)) {
                    // Remove the corresponding audio path if it exists
                    // Note: audioPaths array might be sparse or shorter than swipes if generation failed
                    if (swipeIndex < audioPaths.length) {
                        audioPaths.splice(swipeIndex, 1);
                    }
                }
            } catch (e) {
                Logger.error('Error parsing audioPaths during swipe delete:', e);
            }
        }

        // Sources are kept per swipe as well.
        let sources: unknown[] | null = null;
        try {
            const parsed = msg.sources ? JSON.parse(msg.sources) : null;
            if (Array.isArray(parsed)) {
                if (swipeIndex < parsed.length) parsed.splice(swipeIndex, 1);
                sources = parsed.some(Boolean) ? parsed : null;
            }
        } catch { /* drop unreadable sources */ }

        // Determine new Current Index
        let newIndex = msg.currentIndex || 0;
        // If we deleted the current or a previous item, we need to adjust or clamp the index
        if (swipeIndex === newIndex) {
            // If we deleted the active one, show the previous one, or 0
            newIndex = Math.max(0, newIndex - 1);
        } else if (swipeIndex < newIndex) {
            // If we deleted one before the current, shift index down
            newIndex--;
        }
        // If we deleted one after, newIndex stays same unless it was out of bounds (handled by clamp logic implicitly if we were careful, but max(0, length-1) is safer)
        if (newIndex >= swipes.length) newIndex = swipes.length - 1;


        const updatedMsg = await db.update(chatMessages)
            .set({
                swipes: JSON.stringify(swipes),
                currentIndex: newIndex,
                content: swipes[newIndex],
                audioPaths: JSON.stringify(audioPaths),
                sources: sources ? JSON.stringify(sources) : null
            })
            .where(eq(chatMessages.id, messageId))
            .returning();

        return { success: true, deletedMessage: false, message: updatedMsg[0] };
    },

    async getMessages(sessionId: number) {
        return await db.select()
            .from(chatMessages)
            .where(eq(chatMessages.sessionId, sessionId))
            // Oldest first. The time has one-second precision, so the id settles ties.
            .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
    },

    async deleteSession(id: number) {
        return await db.delete(chatSessions).where(eq(chatSessions.id, id));
    },



    /**
     * Deletes a message and everything after it in its chat, and takes back what was derived
     * from the erased part: the turn count, the running summary and the bookkeeping marks.
     * Facts already sent to long-term memory cannot be taken back.
     */
    async deleteMessageFrom(messageId: number) {
        const targetMsg = await db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
        if (!targetMsg) return false;
        const sessionId = targetMsg.sessionId;
        const doomed = and(eq(chatMessages.sessionId, sessionId), gte(chatMessages.id, messageId));

        db.transaction(tx => {
            const session = tx.select().from(chatSessions).where(eq(chatSessions.id, sessionId)).get();
            const userMessagesDeleted = tx.select({ id: chatMessages.id }).from(chatMessages)
                .where(and(doomed, eq(chatMessages.role, 'user'))).all().length;
            tx.delete(chatMessages).where(doomed).run();
            if (!session) return;

            const lastLeft = tx.select({ id: chatMessages.id }).from(chatMessages)
                .where(eq(chatMessages.sessionId, sessionId)).orderBy(desc(chatMessages.id)).limit(1).get()?.id ?? null;
            const reaches = (mark: number | null) => mark != null && mark >= messageId;
            const changes: Partial<typeof chatSessions.$inferInsert> = {
                userTurnCount: Math.max(0, (session.userTurnCount || 0) - userMessagesDeleted),
            };
            // A summary cannot be partly undone. Drop it; the next reply rebuilds it from the
            // messages that are left.
            if (reaches(session.summarizedUpToMessageId)) {
                changes.summary = null;
                changes.summarizedUpToMessageId = null;
            }
            if (reaches(session.contextStartMessageId)) changes.contextStartMessageId = null;
            if (reaches(session.lastRetainedMessageId)) changes.lastRetainedMessageId = lastLeft;
            if (reaches(session.lastProfiledMessageId)) changes.lastProfiledMessageId = lastLeft;
            if (reaches(session.lastDiaryMessageId)) changes.lastDiaryMessageId = lastLeft;
            if (session.characterMarks) changes.characterMarks = rewindMarks(session, messageId, lastLeft);
            tx.update(chatSessions).set(changes).where(eq(chatSessions.id, sessionId)).run();
            // Diary entries written wholly about the erased part.
            tx.delete(diaryEntries).where(and(eq(diaryEntries.sessionId, sessionId), gte(diaryEntries.fromMessageId, messageId))).run();

            if (userMessagesDeleted > 0) Logger.info(`[Chat Service] Rewound ${userMessagesDeleted} user turns in chat ${sessionId}.`);
        });

        return true;
    },

    async updateSummary(sessionId: number, summary: string) {
        return await db.update(chatSessions)
            .set({ summary, updatedAt: new Date().toISOString() })
            .where(eq(chatSessions.id, sessionId));
    },

    /**
     * Folds messages that are leaving the prompt window into the session's rolling summary.
     * The summary is rewritten as a whole each time so it stays bounded; the messages
     * themselves are never deleted.
     */
    async updateRollingSummary(existingSummary: string | null, messagesToSummarize: { role: string, content: string, name?: string | null }[]) {
        if (messagesToSummarize.length === 0) return null;

        const text = messagesToSummarize.map(m => {
            const cleanedContent = sentPicturesAsText(m.content)
                .replace(/\[GENERATE_IMAGE:.*?\]/g, '')
                .replace(/!\[.*?\]\(.*?\)/g, '')
                .trim();
            if (!cleanedContent) return null; // e.g. the message was only an image
            return `${m.name || m.role}: ${cleanedContent}`;
        }).filter(Boolean).join('\n');

        if (!text) return null;

        const prompt = existingSummary
            ? `Below is the summary of a conversation so far, followed by the next part of the conversation. Write an updated summary that covers both.

Rules: keep it a concise narrative of at most 300 words. Keep names, decisions, promises, important facts and the current situation. Compress older events more than recent ones. Do not add anything that did not happen. Output only the summary.

SUMMARY SO FAR:
${existingSummary}

NEXT PART OF THE CONVERSATION:
${text}

UPDATED SUMMARY:`
            : `Summarize the following conversation into a concise narrative of at most 200 words. Keep names, decisions, promises, important facts and the current situation. Do not add anything that did not happen. Output only the summary.

CONVERSATION:
${text}

SUMMARY:`;

        const summary = (await llmService.chat(CONFIG.OLLAMA_UTILITY_MODEL, [{ role: 'user', content: prompt }], { temperature: 0.3, num_predict: 420 }))?.trim();
        // Null means "nothing to add". An empty answer is a failure: the caller must not
        // mark these messages as summarised.
        if (!summary) throw new Error('The model returned an empty summary');
        return summary;
    },

    async updateSessionMarkers(sessionId: number, markers: { contextStartMessageId?: number; summarizedUpToMessageId?: number; lastRetainedMessageId?: number; lastProfiledMessageId?: number; summary?: string }) {
        return await db.update(chatSessions).set(markers).where(eq(chatSessions.id, sessionId));
    },

    /** Moves one character's mark in a meeting (see `character_marks`). */
    setCharacterMark(sessionId: number, characterId: number, mark: MeetingMark, messageId: number) {
        db.transaction(tx => {
            const session = tx.select({ characterMarks: chatSessions.characterMarks }).from(chatSessions).where(eq(chatSessions.id, sessionId)).get();
            if (!session) return;
            const marks = readMarks(session);
            marks[String(characterId)] = { ...marks[String(characterId)], [mark]: messageId };
            tx.update(chatSessions).set({ characterMarks: JSON.stringify(marks) }).where(eq(chatSessions.id, sessionId)).run();
        });
    },

    /** Timestamp of the most recent message exchanged with this character outside the given session. */
    async getLastMessageTimeElsewhere(characterId: number, personaId: number | null | undefined, excludeSessionId: number): Promise<string | null> {
        const rows = await db.select({ createdAt: chatMessages.createdAt })
            .from(chatMessages)
            .innerJoin(chatSessions, eq(chatMessages.sessionId, chatSessions.id))
            .where(and(
                eq(chatSessions.characterId, characterId),
                eq(chatSessions.kind, 'chat'),
                sql`${chatSessions.id} != ${excludeSessionId}`,
                personaId ? eq(chatSessions.personaId, personaId) : sql`1 = 1`
            ))
            .orderBy(desc(chatMessages.id))
            .limit(1);
        return rows[0]?.createdAt || null;
    },

    /**
     * Helper to generate a reflection via Hindsight and save it to the Lorebook.
     */
    async generateSessionReflection(sessionId: number) {
        try {
            const session = await this.getSessionById(sessionId);
            if (!session) throw new Error('Session not found');

            const character = await characterService.getById(session.characterId);
            if (!character) throw new Error('Character not found');

            let userName = 'User';
            let linkedCharacter = null;

            if (session.personaId) {
                const persona = await personaService.getById(session.personaId);
                if (persona) {
                    userName = persona.name;
                    // Check for Linked Character
                    if ((persona as any).characterId && (persona as any).characterId !== character.id) {
                        linkedCharacter = await characterService.getById((persona as any).characterId);
                    }
                }
            }

            // --- 1. Assistant Reflection ---
            const lorebook = await this.performReflection(character, userName, session.lorebooks || undefined);

            // --- 2. Linked Character (Impersonated) Reflection ---
            if (linkedCharacter) {
                Logger.info(`[Chat Service] Triggering Linked Character Reflection for ${linkedCharacter.name} (Impersonating User)...`);
                // For the linked character, the "User" they are talking to is the Assistant (character.name)
                // And their "lorebooks" are their own defaults (since session lorebooks usually belong to the assistant/world)
                await this.performReflection(linkedCharacter, character.name, undefined);
            }

            // Only a reflection that was actually written down counts.
            if (!lorebook) return { success: false, error: 'Nothing was saved. The character needs a lorebook, and the memory service has to return a reflection.' };
            return { success: true, lorebook };

        } catch (err: any) {
            Logger.error(`[Chat Service] Failed to generate/save reflection:`, err);
            return { success: false, error: err.message };
        }
    },

    /**
     * Private helper to execute the reflection logic for a single entity.
     * Returns the name of the lorebook the reflection was saved to, or null when nothing was saved.
     */
    async performReflection(subjectCharacter: any, counterpartyName: string, overrideLorebooks?: string): Promise<string | null> {
        try {
            // Determine lorebooks
            let lorebooks: string[] = [];
            if (overrideLorebooks) {
                try {
                    lorebooks = JSON.parse(overrideLorebooks);
                } catch (e) {
                    Logger.error('[Chat Service] Failed to parse override lorebooks', e);
                }
            } else if (subjectCharacter.lorebooks) {
                try {
                    lorebooks = JSON.parse(subjectCharacter.lorebooks);
                } catch (e) {
                    Logger.error('[Chat Service] Failed to parse character lorebooks', e);
                }
            }

            if (!lorebooks || lorebooks.length === 0) {
                Logger.info(`[Chat Service] No lorebooks linked to ${subjectCharacter.name}. Skipping reflection.`);
                return null;
            }

            Logger.info(`[Chat Service] Generating reflection for ${subjectCharacter.name} (Counterparty: ${counterpartyName})...`);

            const reflectionQuery = `Based on the recent interaction with ${counterpartyName}, reflect on any changes in my opinions about people, places, or perspectives. Have I learned anything new that changes my worldview or relationships? Summarize these insights specifically for my long-term memory using third person perspective.`;

            const reflection = await memoryService.reflect(subjectCharacter.id, reflectionQuery);

            let reflectionText: string | null = null;
            if (reflection) {
                if (typeof reflection === 'string') reflectionText = reflection;
                else if (typeof reflection === 'object') {
                    if ('content' in reflection) reflectionText = (reflection as any).content;
                    else if ('text' in reflection) reflectionText = (reflection as any).text;
                    else reflectionText = JSON.stringify(reflection);
                }
            }

            if (reflectionText) {
                Logger.info(`[Chat Service] Reflection generated for ${subjectCharacter.name}. Extracting keywords...`);

                // Separate Low-Temp Call for Keywords
                let keywords: string[] = ['summary', 'reflection', 'memory'];
                try {
                    const keywordPrompt = `Analyze the following text and extract 3-5 relevant keywords or tags. Return ONLY the keywords as a comma-separated list, nothing else. Do not number them.
                    
    Text:
    "${reflectionText}"`;

                    const keywordRaw = await llmService.generate(
                        CONFIG.OLLAMA_UTILITY_MODEL,
                        keywordPrompt,
                        { temperature: 0.1, stop: ['\n'] }
                    );

                    const extracted = keywordRaw.split(',').map((s: string) => s.trim()).filter((s: string) => s.length > 0);
                    if (extracted.length > 0) {
                        keywords = [...keywords, ...extracted];
                    }
                } catch (tagErr) {
                    Logger.warn(`[Chat Service] Failed to extract keywords, using defaults.`, tagErr);
                }

                // Target the first available Lorebook (usually the primary one)
                // Use the FIRST lorebook in the list.
                const targetBookName = lorebooks[0];
                const targetBook = await lorebookService.getByName(targetBookName);

                if (targetBook) {
                    await lorebookService.addEntry(targetBook.id, {
                        label: 'Periodic Reflection',
                        content: reflectionText,
                        keywords: JSON.stringify(keywords),
                        weight: 5,
                        enabled: true,
                        isAlwaysIncluded: false // Let it be dynamic
                    });
                    Logger.info(`[Chat Service] Saved reflection to Lorebook "${targetBookName}" for ${subjectCharacter.name}`);
                    return targetBookName;
                } else {
                    Logger.warn(`[Chat Service] Could not find Lorebook "${targetBookName}" to save reflection.`);
                }
            } else {
                Logger.info(`[Chat Service] No reflection generated for ${subjectCharacter.name}.`);
            }
        } catch (err) {
            Logger.error(`[Chat Service] Error reflecting for ${subjectCharacter.name}:`, err);
        }
        return null;
    }
};
