import { db } from '@/lib/db';
import { relationshipProfiles } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { llmService } from './llm-service';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { cleanMessageContent } from '@/lib/context-manager';
import { SECTION_LIMITS, fitSection, formatProfile, overLimit, parseProfile, sectionLength, type SectionKey } from '@/lib/profile-sections';

const SECTION_NAMES: Record<SectionKey, string> = { about: 'facts', relationship: 'notes about the relationship', threads: 'open threads' };

/**
 * Asks the model to shorten one section that outgrew its room. A small, single task is
 * followed far more reliably than a word limit on the whole profile. Whatever comes back
 * is then cut to fit, so the section can never crowd out the ones after it.
 */
async function shorten(key: SectionKey, lines: string[], characterName: string, userName: string): Promise<string[]> {
    const limit = SECTION_LIMITS[key];
    try {
        const raw = await llmService.chat(CONFIG.OLLAMA_UTILITY_MODEL, [{
            role: 'user',
            content: `These are ${characterName}'s ${SECTION_NAMES[key]} about ${userName}. The list is too long.

Rewrite it as at most ${limit.bullets - 2} bullet points, each on one line of up to about ${Math.round(limit.chars / limit.bullets / 10) * 10 + 10} characters.
- Merge notes about the same subject into one bullet; a bullet may hold several related facts separated by semicolons.
- Keep what matters most in the long run; drop trivia and one-off details.
- Do not add or change any fact.
- Output ONLY the bullet points, each starting with "- ".

LIST:
${lines.join('\n')}

SHORTER LIST:`,
        }], { temperature: 0.2, num_predict: 500 });
        const shorter = raw.split('\n').map(line => line.trim()).filter(line => /^[-*]\s+\S/.test(line)).map(line => line.replace(/^\*\s+/, '- '));
        if (shorter.length >= 2 && sectionLength(shorter) < sectionLength(lines)) return fitSection(key, shorter);
        Logger.warn(`[Profile] Could not shorten the ${key} section; cutting it instead.`);
    } catch (error) {
        Logger.warn(`[Profile] Shortening the ${key} section failed; cutting it instead.`, error);
    }
    return fitSection(key, lines);
}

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
- Write short bullet points in third person, one line each.
- "About ${userName}" holds at most ${SECTION_LIMITS.about.bullets - 2} bullets and "Relationship" at most ${SECTION_LIMITS.relationship.bullets - 1}. When a section is full, merge related notes into one bullet or drop the least important one.
- Under "Open threads" list at most ${SECTION_LIMITS.threads.bullets - 1} things worth following up on later (plans, worries, promises, upcoming events) with the date they came up. Remove threads that were resolved. All three sections must always be present.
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
                num_predict: 900,
            });
            const start = raw.indexOf('## About');
            if (start === -1 || !raw.includes('## Relationship')) {
                Logger.warn('[Profile] Model output did not match the expected format; keeping previous profile.');
                return false;
            }
            const sections = parseProfile(raw.slice(start));
            // A reply that stops before the last section must not erase the threads already noted.
            if (!/^#{1,3}\s+open thread/im.test(raw)) sections.threads = parseProfile(current).threads;

            // A collapse to almost nothing is a failed rewrite, not new information.
            const written = sectionLength(sections.about) + sectionLength(sections.relationship) + sectionLength(sections.threads);
            if (current.length > 400 && written < current.length * 0.4) {
                Logger.warn('[Profile] Rewrite lost most of the profile; keeping previous profile.');
                return false;
            }
            for (const key of ['about', 'relationship', 'threads'] as SectionKey[]) {
                if (overLimit(key, sections[key])) sections[key] = await shorten(key, sections[key], characterName, userName);
            }
            const updated = formatProfile(sections, userName);
            Logger.info(`[Profile] Updated profile for character ${characterId} / persona ${personaId || 0} (${updated.length} chars)`);
            await this.set(characterId, personaId, updated);
            return true;
        } catch (error) {
            Logger.error('[Profile] Failed to update profile:', error);
            return false;
        }
    },
};
