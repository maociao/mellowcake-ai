import { rawSqlite } from '@/lib/db';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { cleanMessageContent, parseDbDate, type ContextExcerpt } from '@/lib/context-manager';

const STOPWORDS = new Set(`about above after again against also although always among another anyone anything around because become before being below between both cannot could didn does doing done down during each either else even ever every everyone everything feel feels felt from further gets getting give gives going gonna good great have having hello here hers herself himself however into itself just know like little look looking looks make makes many maybe might mine more most much must myself need never nothing okay once only other ought ours ourselves over really right said same says seem seems shall should since some someone something sorry still such sure take tell than thank thanks that their theirs them themselves then there these they thing things think this those though thought through today together tonight tomorrow under until very want wants well were what when where which while will with within without would yeah yes yesterday your yours yourself`.split(/\s+/));

function searchTerms(text: string): string[] {
    const words = cleanMessageContent(text).match(/[A-Za-z][A-Za-z'-]{3,}/g) || [];
    const terms: string[] = [];
    for (const word of words) {
        const lower = word.toLowerCase().replace(/'s$/, '').replace(/[^a-z]/g, '');
        if (lower.length < 5 || STOPWORDS.has(lower) || terms.includes(lower)) continue;
        terms.push(lower);
    }
    return terms.slice(0, 10);
}

/**
 * Verbatim recall: finds old exchanges with this character (its own chats, not meetings) that share distinctive words
 * with the current message and are no longer in the prompt window. Deliberately strict
 * (needs two distinct matching terms) - an irrelevant excerpt is worse than none.
 */
export const excerptService = {
    search(characterId: number, query: string, excludeSessionId: number, excludeFromMessageId: number | null, limit: number = 2): ContextExcerpt[] {
        if (!CONFIG.PAST_EXCERPTS) return [];
        try {
            const terms = searchTerms(query);
            if (terms.length < 2) return [];

            const match = terms.map(t => `"${t}"`).join(' OR ');
            const rows = rawSqlite.prepare(`
                SELECT m.id, m.session_id AS sessionId, m.role, m.name, m.content, m.created_at AS createdAt
                FROM chat_messages_fts f
                JOIN chat_messages m ON m.id = f.rowid
                JOIN chat_sessions s ON s.id = m.session_id
                WHERE chat_messages_fts MATCH ? AND s.character_id = ? AND s.kind = 'chat'
                  AND NOT (m.session_id = ? AND m.id >= ?)
                ORDER BY bm25(chat_messages_fts)
                LIMIT 20
            `).all(match, characterId, excludeSessionId, excludeFromMessageId ?? 0) as any[];

            const neighbour = rawSqlite.prepare(`
                SELECT role, name, content FROM chat_messages
                WHERE session_id = ? AND id ${'>'} ? ORDER BY id ASC LIMIT 1
            `);

            const excerpts: ContextExcerpt[] = [];
            const usedSessions = new Set<number>();
            for (const row of rows) {
                if (excerpts.length >= limit) break;
                if (usedSessions.has(row.sessionId)) continue;
                const lower = String(row.content).toLowerCase();
                const hits = terms.filter(t => lower.includes(t)).length;
                if (hits < 2) continue;

                const clip = (text: string) => {
                    const clean = cleanMessageContent(text);
                    return clean.length > 320 ? clean.slice(0, 320).trimEnd() + '...' : clean;
                };
                const speaker = (r: any) => r.name || (r.role === 'user' ? 'User' : 'Character');
                const lines = [`${speaker(row)}: ${clip(row.content)}`];
                const next = neighbour.get(row.sessionId, row.id) as any;
                if (next) lines.push(`${speaker(next)}: ${clip(next.content)}`);

                const date = parseDbDate(row.createdAt);
                excerpts.push({
                    date: date ? date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : 'earlier',
                    text: lines.join('\n'),
                });
                usedSessions.add(row.sessionId);
            }
            return excerpts;
        } catch (error) {
            Logger.warn('[Excerpts] Search failed:', error);
            return [];
        }
    },
};
