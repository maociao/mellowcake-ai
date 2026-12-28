import { db } from '@/lib/db';
import { relationshipProfiles } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { llmService } from './llm-service';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { cleanMessageContent } from '@/lib/context-manager';

const MAX_PROFILE_CHARS = 2400;

type TranscriptMessage = { role: string; content: string; name?: string | null };

/**
 * The relationship profile is the character's always-in-context "core memory" of one
 * user persona: stable facts, the state of the relationship, and open threads to follow up on.
 * It is small, human-readable and user-editable; the LLM only ever rewrites it as a whole.
 */
export const profileService = {
    async get(characterId: number, personaId: number | null | undefined) {
        const rows = await db.select().from(relationshipProfiles).where(and(
            eq(relationshipProfiles.characterId, characterId),
            eq(relationshipProfiles.personaId, personaId || 0)
        ));
        return rows[0] || null;
    },

    async getContent(characterId: number, personaId: number | null | undefined): Promise<string> {
        if (!CONFIG.RELATIONSHIP_PROFILE) return '';
        return (await this.get(characterId, personaId))?.content || '';
    },

    async set(characterId: number, personaId: number | null | undefined, content: string) {
        const existing = await this.get(characterId, personaId);
        const now = new Date().toISOString();
        if (existing) {
            const [row] = await db.update(relationshipProfiles)
                .set({ content, updatedAt: now })
                .where(eq(relationshipProfiles.id, existing.id))
                .returning();
            return row;
        }
        const [row] = await db.insert(relationshipProfiles)
            .values({ characterId, personaId: personaId || 0, content, updatedAt: now })
            .returning();
        return row;
    },

    /** Folds a new slice of conversation into the profile. Keeps the old profile on any doubt. */
    /** Returns false when the notes could not be brought up to date and the messages should be tried again. */
    async updateFromTranscript(
        characterId: number,
        personaId: number | null | undefined,
        characterName: string,
        userName: string,
        messages: TranscriptMessage[]
    ) {
        if (!CONFIG.RELATIONSHIP_PROFILE || messages.length === 0) return true;

        const transcript = messages
            .map(m => `${m.name || (m.role === 'user' ? userName : characterName)}: ${cleanMessageContent(m.content)}`)
            .filter(line => !line.endsWith(': '))
            .join('\n');
        if (!transcript.trim()) return true;

        const current = await this.getContent(characterId, personaId);
        const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

        const prompt = `You maintain ${characterName}'s long-term notes about ${userName}. Update the notes using the new conversation below.

Rules:
- Keep every existing note that is still true. Add new lasting information. If something changed, replace the old note with the new one.
- Only record things actually stated or clearly shown in the conversation. Never guess or invent.
- Ignore small talk and momentary details that will not matter next week.
- Write short bullet points in third person. Keep the whole document under 250 words; merge or drop the least important notes if needed.
- Under "Open threads" list things worth following up on later (plans, worries, promises, upcoming events) with the date they came up. Remove threads that were resolved.
- Output ONLY the updated notes in exactly this format, nothing before or after:

## About ${userName}
- ...

## Relationship
- ...

## Open threads
- ...

Today's date: ${today}

CURRENT NOTES:
${current || '(none yet)'}

NEW CONVERSATION:
${transcript}

UPDATED NOTES:`;

        try {
            const raw = await llmService.chat(CONFIG.OLLAMA_UTILITY_MODEL, [{ role: 'user', content: prompt }], {
                temperature: 0.2,
                num_predict: 700,
            });
            const start = raw.indexOf('## About');
            if (start === -1 || !raw.includes('## Relationship')) {
                Logger.warn('[Profile] Model output did not match the expected format; keeping previous profile.');
                return false;
            }
            let updated = raw.slice(start).trim();
            // A collapse to almost nothing is a failed rewrite, not new information.
            if (current.length > 400 && updated.length < current.length * 0.4) {
                Logger.warn('[Profile] Rewrite lost most of the profile; keeping previous profile.');
                return false;
            }
            if (updated.length > MAX_PROFILE_CHARS) {
                updated = updated.slice(0, updated.lastIndexOf('\n', MAX_PROFILE_CHARS)).trim();
            }
            Logger.info(`[Profile] Updated profile for character ${characterId} / persona ${personaId || 0} (${updated.length} chars)`);
            await this.set(characterId, personaId, updated);
            return true;
        } catch (error) {
            Logger.error('[Profile] Failed to update profile:', error);
            return false;
        }
    },
};
