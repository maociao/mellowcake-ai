import { db } from '@/lib/db';
import { memories } from '@/lib/db/schema';
import { eq, desc } from 'drizzle-orm';
import { Logger } from '@/lib/logger';
import { stripImageCommands } from '@/lib/text-utils';
import { HindsightClient } from '@vectorize-io/hindsight-client';
import { CONFIG } from '@/config';
import { fetchWithTimeout, withTimeout, LIMITS } from '@/lib/timeout';

const hindsightUrl = process.env.HINDSIGHT_API_URL || 'http://localhost:8888';
const client = new HindsightClient({ baseUrl: hindsightUrl });

export interface MemoryGroup {
    /** The Hindsight document id: one stretch of conversation, or one memory added by hand. */
    id: string;
    date: string | null;
    memories: { id: string; content: string; date: string | null; matched: boolean }[];
    /** False when not every memory of the document could be read; deleting is then not offered. */
    complete: boolean;
}

/** The document id inside a 0.2.1 chunk id (`<bank>_<document>_<index>`). */
function documentOfChunk(chunkId: unknown): string | undefined {
    if (typeof chunkId !== 'string') return undefined;
    const match = chunkId.match(/_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\d+$/) || chunkId.match(/_(session-\d+-msgs-\d+-\d+)_\d+$/);
    return match?.[1];
}

/** No group is expected to be larger; one that is counts as incomplete. */
const GROUP_MAX_MEMORIES = 500;

/**
 * Ids of documents and memories come from the browser and go into the path of a request to
 * Hindsight, so they may only be what such an id looks like: no slashes, no dots alone.
 */
export function validMemoryRef(id: unknown): id is string {
    return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:~-]{0,199}$/.test(id) && !id.includes('..');
}

export const memoryService = {
    async createMemory(characterId: number, content: string) {
        const bankId = `character_${characterId}`;
        try {
            Logger.info(`[Memory Service] Retaining content for bank ${bankId}...`);
            // We use fetch directly for now if client.retain doesn't return the created object with ID
            // But retain usually just accepts. We might need to list or rely on successful insertion.
            // Hindsight retain returns void or success status usually.
            // To get the "created" memory, we can construct a fake one or just return success.
            // However, the UI expects the returned memory to add to the list.
            // Let's assume we return a placeholder with a temporary ID or refetch.
            // BETTER: Return a standard structure.

            await client.retain(bankId, content);

            // Return a mock object so UI updates immediately (eventual consistency)
            return [{
                id: crypto.randomUUID(), // Temporary UUID
                characterId,
                content,

                importance: 1,
                createdAt: new Date().toISOString(),
                score: 1
            }];
        } catch (error) {
            Logger.error(`[Memory Service] Failed to retain memory in Hindsight:`, error);
            throw error;
        }
    },

    async getMemories(characterId: number) {
        return (await this.listMemories(characterId)).memories;
    },

    async listMemories(characterId: number, limit: number = 100, offset: number = 0) {
        const bankId = `character_${characterId}`;
        try {
            // Use fetch to call the list endpoint directly as we know it works
            const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/memories/list?limit=${limit}&offset=${offset}`, {}, LIMITS.quick * 2);
            if (!response.ok) {
                if (response.status === 404) return { memories: [], total: 0 }; // Bank might not exist yet
                throw new Error(`Failed to list memories: ${response.statusText}`);
            }
            const data = await response.json();

            // Transform to application Memory format
            // Hindsight list structure: { items: [{ id, text, date, ... }], total, ... }
            const items = data.items || [];
            const total = data.total || items.length;

            const mappedMemories = items.map((m: any) => {
                // Extract document ID from chunk_id if possible (format: bankId_docId_chunkIndex)
                // Newer Hindsight versions return the document id directly; older ones only via chunk_id.
                let documentId = m.document_id || undefined;
                if (!documentId && m.chunk_id) {
                    const parts = m.chunk_id.split('_');
                    if (parts.length >= 3) {
                        // The docId is the second to last part usually, but bankId helps split.
                        // Format: character_4_38caa76a-c982-4353-aa0c-b7bf6eb9593b_0
                        // Parts: "character", "4", "38caa76a-c982-4353-aa0c-b7bf6eb9593b", "0"
                        // Actually "character_4" is bankId.
                        // Let's rely on finding the UUID in the middle.
                        // Or simply use regex to capture the UUID before the final underscore.
                        const match = m.chunk_id.match(/_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\d+$/)
                            // Transcript documents use readable ids: session-<id>-msgs-<from>-<to>
                            || m.chunk_id.match(/_(session-\d+-msgs-\d+-\d+)_\d+$/);
                        if (match) {
                            documentId = match[1];
                        }
                    }
                }

                return {
                    id: m.id, // UUID string of the memory unit
                    documentId, // UUID string of the source document (for deletion)
                    characterId,
                    content: m.text || m.content,

                    importance: 1,
                    createdAt: m.created_at || m.date || new Date().toISOString(),
                    score: 1
                };
            });

            return { memories: mappedMemories, total };
        } catch (error) {
            Logger.error(`[Memory Service] Failed to list memories for ${bankId}:`, error);
            return { memories: [], total: 0 };
        }
    },

    async searchMemories(characterId: number, query: string, limit: number = 50) {
        const bankId = `character_${characterId}`;
        const MIN_SCORE = 0.25;

        try {
            Logger.debug(`[Memory Service] Recalling from bank ${bankId} with query: "${query}"`);
            const results = await withTimeout(client.recall(bankId, query), LIMITS.recall, 'Memory recall') as any;

            // Transform Hindsight results to match Application's memory structure
            // Hindsight result structure presumed: { text: string, score: number, metadata: any }
            // If results is an object with a property (e.g. data or memories), we handle it.
            let items: any[] = [];
            if (Array.isArray(results)) {
                items = results;
            } else if (results && Array.isArray(results.results)) {
                items = results.results;
            } else if (results && Array.isArray(results.memories)) {
                items = results.memories; // Possible fallback based on Hindsight API versions
            } else {
                Logger.warn(`[Memory Service] Unexpected recall format:`, results);
            }

            // Transform Hindsight results to match Application's memory structure
            const topItems = items.slice(0, limit);

            const mappedMemories = topItems
                .map((r: any) => ({
                    id: r.document_id || r.id || -1, // Use document_id for deletion if available
                    documentId: r.document_id,
                    characterId,
                    content: r.text || r.content, // Handle potential API variations

                    importance: Math.round((r.score || 0) * 10), // Scale 0-1 to 0-10
                    createdAt: r.mentioned_at || r.date || r.created_at || new Date().toISOString(),
                    score: r.score || 0
                }))
                .filter(m => m.score >= MIN_SCORE);

            return {
                memories: mappedMemories,
                total: items.length // Total found before trimming
            };

        } catch (error) {
            Logger.error(`[Memory Service] Hindsight recall failed, returning empty:`, error);
            return { memories: [], total: 0 };
        }
    },

    /**
     * Recall for prompt injection: a short query, a small recall budget, and only the
     * handful of best-scoring facts. A few relevant memories beat dozens of marginal ones.
     */
    async recallForContext(characterId: number, query: string, maxResults: number = CONFIG.MEMORY_MAX_RESULTS) {
        const bankId = `character_${characterId}`;
        const trimmedQuery = (query || '').trim();
        if (!trimmedQuery) return { memories: [], total: 0 };

        try {
            const results = await withTimeout(client.recall(bankId, trimmedQuery, {
                budget: CONFIG.MEMORY_RECALL_BUDGET,
                maxTokens: 2048,
            }), LIMITS.recall, 'Memory recall') as any;

            const items: any[] = Array.isArray(results) ? results : (results?.results || results?.memories || []);
            const scored = items
                .map((r: any) => ({
                    id: r.document_id || r.id || -1,
                    documentId: r.document_id,
                    characterId,
                    content: (r.text || r.content || '') as string,
                    importance: Math.round((r.score || 0) * 10),
                    createdAt: (r.occurred_start || r.mentioned_at || r.date || r.created_at || null) as string | null,
                    score: (r.score || 0) as number,
                }))
                .filter(m => m.content)
                .sort((a, b) => b.score - a.score);

            // Results arrive ranked. When scores are present, also cut the weak tail relative to the best hit.
            const top = scored[0]?.score || 0;
            const floor = top > 0 ? Math.max(0.25, top * 0.6) : 0;
            const seen = new Set<string>();
            const memories = scored.filter(m => {
                if (m.score < floor) return false;
                const key = m.content.toLowerCase().replace(/\s+/g, ' ').trim();
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            }).slice(0, maxResults);

            return { memories, total: items.length };
        } catch (error) {
            // A character with no memories yet has no bank; that is not an error.
            if (/not found/i.test(String((error as Error)?.message || error))) return { memories: [], total: 0 };
            Logger.error(`[Memory Service] Hindsight recall failed, returning empty:`, error);
            return { memories: [], total: 0 };
        }
    },

    /**
     * Retains one contiguous slice of a conversation as a single Hindsight document.
     * The caller passes each message exactly once (no overlapping windows), and the
     * stable documentId makes a retry replace the document instead of duplicating it.
     */
    async retainTranscript(
        characterId: number,
        sessionId: number,
        messages: { id: number; role: string; content: string; name?: string | null; createdAt?: string | null }[],
        personaName: string = 'User',
        characterName: string = 'Assistant',
        /** Notes on the slice (see memory-digest.ts). When given, they are stored in place of the transcript. */
        notes?: string,
        /** What the text is, for Hindsight. Left out, it is a conversation between the character and the persona. */
        context?: string
    ) {
        if (messages.length === 0) return false;
        const bankId = `character_${characterId}`;
        const text = notes ?? messages.map(m => {
            const speaker = m.name ? m.name : (m.role === 'user' ? personaName : characterName);
            return `${speaker}: ${stripImageCommands(m.content)}`;
        }).join('\n');
        if (!text.trim()) return false;

        const last = messages[messages.length - 1];
        const stamp = last.createdAt ? new Date(/^\d{4}-\d{2}-\d{2} /.test(last.createdAt) ? last.createdAt.replace(' ', 'T') + 'Z' : last.createdAt) : new Date();

        try {
            const result = await client.retain(bankId, text, {
                context: context || `${notes != null ? 'Notes on a conversation' : 'Conversation'} between ${characterName} and ${personaName}`,
                timestamp: isNaN(stamp.getTime()) ? new Date() : stamp,
                documentId: `session-${sessionId}-msgs-${messages[0].id}-${last.id}`,
            });
            // The client resolves with undefined instead of throwing when the server rejects a request.
            if (!result) {
                Logger.error(`[Memory Service] Hindsight rejected retain for ${bankId} (no result returned)`);
                return false;
            }
            return true;
        } catch (error) {
            Logger.error('[Memory Service] Error retaining transcript:', error);
            return false;
        }
    },

    async generateMemoryFromChat(
        characterId: number,
        chatHistory: { role: string, content: string, name?: string | null }[],
        existingMemories: { content: string }[] = [], // Unused in new flow
        lorebookContent: { content: string }[] = [], // Unused in new flow
        personaName: string = 'User',
        characterName: string = 'Assistant',
        overrideTimestamp?: Date
    ) {
        const bankId = `character_${characterId}`;

        // Extract recent user messages or significant interaction
        // Extract recent user messages or significant interaction
        // Increased slice to -8 to ensure coverage of the 6-message trigger interval (every 3 turns)
        // plus overlap to avoid gaps.
        const recentMessages = chatHistory.slice(-8);
        const textToAnalyze = recentMessages.map(m => {
            const roleName = m.name ? m.name : (m.role === 'user' ? personaName : characterName);
            return `${roleName}: ${stripImageCommands(m.content)}`;
        }).join('\n');

        if (!textToAnalyze) return null;

        Logger.info(`[Memory Service] Auto-retaining chat context for ${bankId}`);

        try {
            await client.retain(bankId, textToAnalyze, {
                context: "chat_history",
                timestamp: overrideTimestamp || new Date()
            });
            return true;
        } catch (error) {
            Logger.error('[Memory Service] Error auto-retaining memory:', error);
            return null;
        }
    },

    async reflect(characterId: number, query: string) {
        const bankId = `character_${characterId}`;
        try {
            Logger.info(`[Memory Service] Reflecting on bank ${bankId}...`);
            return await withTimeout(client.reflect(bankId, query), LIMITS.model, 'Memory reflection');
        } catch (error) {
            Logger.error('[Memory Service] Reflection failed:', error);
            return null;
        }
    },

    /**
     * Memories grouped by the stretch of conversation (Hindsight document) they came from, newest
     * first, each group complete. Deleting works per document, so the editor must never show part
     * of one: a list of single memories cut into pages did exactly that.
     */
    async listGroups(characterId: number, limit: number = 8, offset: number = 0): Promise<{ groups: MemoryGroup[]; total: number }> {
        const bankId = `character_${characterId}`;
        // Throws when Hindsight cannot be reached: "no memories" and "could not look" must not look the same.
        const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/documents?limit=${limit}&offset=${offset}`, {}, LIMITS.quick * 2);
        if (!response.ok) {
            if (response.status === 404) return { groups: [], total: 0 }; // no bank yet
            throw new Error(`Failed to list documents: HTTP ${response.status}`);
        }
        const data = await response.json();
        const documents: any[] = data.items || [];
        const groups = await Promise.all(documents.map(doc => this.groupOf(characterId, String(doc.id), doc.retain_params?.event_date || doc.created_at)));
        return {
            // A stretch of conversation that left nothing to remember is still a document; it is not worth a card.
            groups: groups.filter(group => group.memories.length > 0 || !group.complete),
            total: Number(data.total) || groups.length,
        };
    },

    /** Every memory of one document. `matched` marks the ones a search found. */
    async groupOf(characterId: number, documentId: string, date?: string | null, matched: Set<string> = new Set()): Promise<MemoryGroup> {
        const bankId = `character_${characterId}`;
        const group: MemoryGroup = { id: documentId, date: date || null, memories: [], complete: false };
        if (!validMemoryRef(documentId)) return group;
        try {
            const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/memories/list?document_id=${encodeURIComponent(documentId)}&limit=${GROUP_MAX_MEMORIES}`, {}, LIMITS.quick * 2);
            if (!response.ok) return group;
            const data = await response.json();
            const items: any[] = data.items || [];
            // Hindsight 0.2.1 ignores the filter, answers with every memory of the bank, and names
            // the document only inside chunk_id. Keep this document's memories either way.
            const own = items.filter(m => (m.document_id ?? documentOfChunk(m.chunk_id)) === documentId);
            group.memories = own.map(m => ({ id: String(m.id), content: String(m.text || m.content || ''), date: m.date || m.mentioned_at || null, matched: matched.has(String(m.id)) }));
            // Complete when the answer was not cut short: every memory the server has for this
            // request is in it, so every memory of the document is too.
            group.complete = (Number(data.total) || items.length) <= items.length;
            if (!group.date) group.date = group.memories[0]?.date || null;
        } catch (error) {
            Logger.warn(`[Memory Service] Could not read the memories of document ${documentId}:`, error);
        }
        return group;
    },

    /** The groups that hold what a search found, best hit first, each complete with the hits marked. */
    async searchGroups(characterId: number, query: string, maxGroups: number = 10): Promise<{ groups: MemoryGroup[]; total: number }> {
        const bankId = `character_${characterId}`;
        try {
            const results = await withTimeout(client.recall(bankId, query), LIMITS.recall, 'Memory recall') as any;
            const items: any[] = Array.isArray(results) ? results : (results?.results || results?.memories || []);
            const hits = items.filter(r => (r.score ?? 1) >= 0.25 && r.document_id);
            const matched = new Set(hits.map(r => String(r.id)));
            const documents = [...new Set(hits.map(r => String(r.document_id)))].slice(0, maxGroups);
            const groups = (await Promise.all(documents.map(id => this.groupOf(characterId, id, null, matched)))).filter(group => group.memories.length > 0);
            return { groups, total: groups.length };
        } catch (error) {
            if (!/not found/i.test(String((error as Error)?.message || error))) Logger.error('[Memory Service] Memory search failed:', error);
            return { groups: [], total: 0 };
        }
    },

    /**
     * Takes one memory out of use, or puts it back. Hindsight keeps a removed memory in an
     * archive (it is left out of recall and of lists), so this can be undone; deleting a
     * document cannot. Needs Hindsight 1.3; returns false when the server cannot do it.
     */
    async setMemoryRemoved(characterId: number, memoryId: string, removed: boolean): Promise<boolean> {
        if (!validMemoryRef(memoryId)) return false;
        const bankId = `character_${characterId}`;
        try {
            const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/memories/${encodeURIComponent(memoryId)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(removed ? { state: 'invalidated', reason: 'Removed in the memory editor' } : { state: 'valid' }),
            });
            if (!response.ok) Logger.warn(`[Memory Service] Hindsight would not ${removed ? 'remove' : 'restore'} memory ${memoryId}: HTTP ${response.status}`);
            return response.ok;
        } catch (error) {
            Logger.error('[Memory Service] Failed to change a memory:', error);
            return false;
        }
    },

    async deleteMemory(characterId: number, documentId: string) {
        if (!validMemoryRef(documentId)) throw new Error('Not a document id');
        const bankId = `character_${characterId}`;
        try {
            Logger.info(`[Memory Service] Deleting document ${documentId} from bank ${bankId}`);
            // Use fetch to delete
            const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/documents/${encodeURIComponent(documentId)}`, {
                method: 'DELETE'
            });
            if (!response.ok) {
                throw new Error(`Failed to delete document: ${response.statusText}`);
            }
            return true;
        } catch (error) {
            Logger.error('[Memory Service] Failed to delete memory:', error);
            throw error;
        }
    },

    async deleteMemoryBank(characterId: number) {
        const bankId = `character_${characterId}`;
        try {
            Logger.info(`[Memory Service] Deleting memory bank ${bankId}...`);
            const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}`, {
                method: 'DELETE'
            });
            if (!response.ok && response.status !== 404) {
                throw new Error(`Failed to delete memory bank: ${response.statusText}`);
            }
            return true;
        } catch (error) {
            Logger.error(`[Memory Service] Failed to delete memory bank ${bankId}:`, error);
            // Don't throw, just log. Deleting a character shouldn't fail if bank deletion fails.
            return false;
        }
    },

    async updateMemory(id: string, content: string, keywords: string[]) {
        // Hindsight doesn't support direct update by ID easily yet.
        // Would need delete + add, but we need bankId/characterId context which isn't passed here.
        Logger.warn('[Memory Service] Update memory not supported for Hindsight yet.');
        return [];
    },

    /**
     * Fetches ALL documents for a character, handling pagination.
     * Useful for export.
     */
    async getAllDocuments(characterId: number) {
        const bankId = `character_${characterId}`;
        const allDocs: any[] = [];
        let offset = 0;
        const limit = 100;
        let hasMore = true;

        try {
            while (hasMore) {
                const response = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/documents?limit=${limit}&offset=${offset}`, {}, LIMITS.quick * 2);
                if (!response.ok) {
                    if (response.status === 404) break; // Bank doesn't exist
                    throw new Error(`Failed to list documents: ${response.statusText}`);
                }
                const data = await response.json();
                const items = data.items || [];

                // Fetch details for each to get content
                for (const doc of items) {
                    try {
                        const detailRes = await fetchWithTimeout(`${hindsightUrl}/v1/default/banks/${bankId}/documents/${doc.id}`, {}, LIMITS.quick * 2);
                        if (detailRes.ok) {
                            const detail = await detailRes.json();
                            allDocs.push({
                                id: detail.id,
                                content: detail.original_text || detail.content || '',
                                created_at: detail.created_at,
                                metadata: detail.metadata
                            });
                        }
                    } catch (e) {
                        Logger.warn(`[Memory Service] Failed to fetch details for doc ${doc.id}`, e);
                    }
                }

                if (items.length < limit) {
                    hasMore = false;
                } else {
                    offset += limit;
                }
            }
            return allDocs;
        } catch (error) {
            Logger.error(`[Memory Service] Failed to get all documents for ${bankId}:`, error);
            throw error;
        }
    },

    /**
     * Imports a list of documents into the character's memory bank.
     */
    async importDocuments(characterId: number, documents: any[]) {
        const bankId = `character_${characterId}`;
        let successCount = 0;
        let failCount = 0;

        // Ensure bank exists first
        try {
            await client.getBankProfile(bankId);
        } catch (e) {
            // If bank doesn't exist, we might need to create it, but usually retain creates it?
            // Safest to just try retaining.
        }

        for (const doc of documents) {
            if (!doc.content) continue;
            try {
                // If the doc has a specific timestamp, we can try to honor it if the API supports it in options.
                // Assuming standard retain for now.
                // Note: ID restoration isn't supported by Hindsight retain usually (it generates new IDs).
                // So this is a content import, not a perfect state restore.
                await client.retain(bankId, doc.content);
                successCount++;
            } catch (error) {
                Logger.error(`[Memory Service] Failed to import document for ${bankId}:`, error);
                failCount++;
            }
        }
        return { success: successCount, failed: failCount };
    },

    /**
     * Ensures a Hindsight memory bank exists for the character, configured with their personality.
     */
    async ensureMemoryBank(character: { id: number; name: string; personality: string; description: string }) {
        const bankId = `character_${character.id}`;

        try {
            // Check if bank exists by getting profile
            // Note: Hindsight client throws 404 if not found (usually)
            try {
                await client.getBankProfile(bankId);
                // If found, we might want to update it, but for now let's assume existence is enough.
                // Or we can blindly re-create/update to ensure settings match current character state.
                Logger.info(`[Memory Service] Updating existing bank ${bankId}...`);
            } catch (e) {
                Logger.info(`[Memory Service] Creating new bank ${bankId}...`);
            }

            // Generate dispositions from LLM
            const dispositions = await this.generateDispositions(character.personality, character.description);

            // Create or Update Bank
            await client.createBank(bankId, {
                name: character.name,
                background: character.description, // 'description' is Background Story
                disposition: dispositions
            });

            Logger.info(`[Memory Service] Bank ${bankId} configured successfully.`);

        } catch (error) {
            Logger.error(`[Memory Service] Failed to ensure/create memory bank:`, error);
        }
    },

    async generateDispositions(personality: string, background: string) {
        try {
            const prompt = `
            Analyze the following character personality and background story to determine their cognitive dispositions on a scale of 1 to 5.
            
            Character Personality: ${personality}
            Character Background: ${background}

            Output ONLY a JSON object with integer values (1-5) for these keys:
            - skepticism (1=gullible, 5=highly skeptical)
            - literalism (1=metaphorical/abstract, 5=very literal)
            - empathy (1=cold/detached, 5=highly empathetic)

            Example: {"skepticism": 3, "literalism": 2, "empathy": 4}
            `;

            // Circular dependency avoidance: Import llmService dynamically if possible, or assume it's available.
            // But we are in services layer. Let's import at top of file.
            // Since we can't easily edit top of file with this chunk, we'll use a dynamic import or assuming 'llmService' is imported.
            // Actually, I need to add the import separately or in this block if lucky. 
            // I will use dynamic import here to be safe and avoid multi-chunk complexity for now.

            const { llmService } = await import('./llm-service');
            const response = await llmService.generate(CONFIG.OLLAMA_UTILITY_MODEL, prompt, { format: 'json', temperature: 0.1 });

            const result = { skepticism: 3, literalism: 3, empathy: 3 }; // defaults
            try {
                const parsed = JSON.parse(response);
                if (parsed.skepticism) result.skepticism = Math.max(1, Math.min(5, parseInt(parsed.skepticism)));
                if (parsed.literalism) result.literalism = Math.max(1, Math.min(5, parseInt(parsed.literalism)));
                if (parsed.empathy) result.empathy = Math.max(1, Math.min(5, parseInt(parsed.empathy)));
            } catch (e) {
                Logger.warn('[Memory Service] Failed to parse generated dispositions, using defaults.', e);
            }
            return result;
        } catch (e) {
            Logger.error('[Memory Service] Failed to generate dispositions:', e);
            return { skepticism: 3, literalism: 3, empathy: 3 };
        }
    }
};
