import { db } from '@/lib/db';
import { lorebooks, lorebookEntries, characters, chatSessions } from '@/lib/db/schema';
import { eq, desc, like } from 'drizzle-orm';
import { Logger } from '@/lib/logger';

/** Reads the JSON list of lorebook names stored on a character or a chat. */
export function parseNames(stored: string | null | undefined): string[] {
    if (!stored) return [];
    try {
        const names = JSON.parse(stored);
        return Array.isArray(names) ? names.filter(n => typeof n === 'string') : [];
    } catch {
        return [];
    }
}

export class LorebookNameTaken extends Error {
    constructor(name: string) { super(`A lorebook named "${name}" already exists`); }
}

/**
 * Characters and chats refer to lorebooks by name, so a name must belong to one book only and
 * the references must follow a rename or a delete. `to` null removes the name.
 */
function rewriteReferences(from: string, to: string | null) {
    const fix = (stored: string | null) => {
        const names = parseNames(stored);
        if (!names.includes(from)) return null;
        const next = names.flatMap(n => (n === from ? (to ? [to] : []) : [n]));
        return JSON.stringify([...new Set(next)]);
    };
    // The LIKE only narrows the rows down; fix() decides.
    const pattern = `%${JSON.stringify(from).slice(1, -1).replace(/[%_]/g, '')}%`;
    db.transaction(tx => {
        for (const row of tx.select({ id: characters.id, lorebooks: characters.lorebooks }).from(characters).where(like(characters.lorebooks, pattern)).all()) {
            const next = fix(row.lorebooks);
            if (next !== null) tx.update(characters).set({ lorebooks: next }).where(eq(characters.id, row.id)).run();
        }
        for (const row of tx.select({ id: chatSessions.id, lorebooks: chatSessions.lorebooks }).from(chatSessions).where(like(chatSessions.lorebooks, pattern)).all()) {
            const next = fix(row.lorebooks);
            if (next !== null) tx.update(chatSessions).set({ lorebooks: next }).where(eq(chatSessions.id, row.id)).run();
        }
    });
}

export const lorebookService = {
    async getAll() {
        return await db.select().from(lorebooks).orderBy(desc(lorebooks.updatedAt));
    },

    async getById(id: number) {
        const book = await db.select().from(lorebooks).where(eq(lorebooks.id, id)).get();
        if (!book) return null;

        const entries = await db.select().from(lorebookEntries).where(eq(lorebookEntries.lorebookId, id));
        return { ...book, entries };
    },

    async getByName(name: string) {
        return await db.select().from(lorebooks).where(eq(lorebooks.name, name)).get();
    },

    /** A name nobody uses yet: the one asked for, or that name with a number after it. */
    async freeName(wanted: string) {
        const base = wanted.trim() || 'Lorebook';
        let name = base;
        for (let n = 2; await this.getByName(name); n++) name = `${base} (${n})`;
        return name;
    },

    /** The book may come back under a different name when the one asked for is taken. */
    async create(data: { name: string; description?: string }) {
        const name = await this.freeName(data.name ?? '');
        const [newBook] = await db.insert(lorebooks).values({ name, description: data.description }).returning();
        return { ...newBook, entries: [] };
    },

    async update(id: number, data: { name?: string; description?: string }) {
        const book = await db.select().from(lorebooks).where(eq(lorebooks.id, id)).get();
        if (!book) return null;
        const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : book.name;
        if (name !== book.name) {
            const holder = await this.getByName(name);
            if (holder && holder.id !== id) throw new LorebookNameTaken(name);
        }
        await db.update(lorebooks)
            .set({ name, ...(data.description !== undefined ? { description: data.description } : {}), updatedAt: new Date().toISOString() })
            .where(eq(lorebooks.id, id));
        if (name !== book.name) rewriteReferences(book.name, name);
        return this.getById(id);
    },

    async delete(id: number) {
        const book = await db.select().from(lorebooks).where(eq(lorebooks.id, id)).get();
        const result = await db.delete(lorebooks).where(eq(lorebooks.id, id));
        if (book) await this.forgetName(book.name);
        return result;
    },

    /** Drops a deleted book's name from every character and chat, so a later book of the same name is not attached by accident. */
    async forgetName(name: string) {
        if (!(await this.getByName(name))) rewriteReferences(name, null);
    },

    // Entry Management
    async addEntry(lorebookId: number, data: { label?: string; content: string; keywords?: string; enabled?: boolean; isAlwaysIncluded?: boolean; weight?: number }) {
        return await db.insert(lorebookEntries).values({
            lorebookId,
            ...data
        }).returning();
    },

    async updateEntry(id: number, data: Partial<typeof lorebookEntries.$inferInsert>) {
        return await db.update(lorebookEntries)
            .set({ ...data, updatedAt: new Date().toISOString() })
            .where(eq(lorebookEntries.id, id))
            .returning();
    },

    async deleteEntry(id: number) {
        return await db.delete(lorebookEntries).where(eq(lorebookEntries.id, id));
    },

    async getAlwaysIncluded(lorebookNames: string[]) {
        if (!lorebookNames || lorebookNames.length === 0) return [];

        const books = await db.query.lorebooks.findMany({
            where: (lorebooks, { inArray }) => inArray(lorebooks.name, lorebookNames),
            with: {
                entries: {
                    where: (entries, { and, eq }) => and(
                        eq(entries.enabled, true),
                        eq(entries.isAlwaysIncluded, true)
                    )
                }
            }
        });

        const matches: { content: string; createdAt: string; weight: number }[] = [];
        for (const book of books) {
            for (const entry of book.entries) {
                matches.push({
                    content: entry.content,
                    createdAt: entry.createdAt || new Date().toISOString(),
                    weight: (entry as any).weight || 5
                });
            }
        }
        return matches;
    },

    async scan(text: string, lorebookNames: string[], limit: number = 5) {
        if (!lorebookNames || lorebookNames.length === 0) return [];

        // 1. Get IDs for names
        const books = await db.query.lorebooks.findMany({
            where: (lorebooks, { inArray }) => inArray(lorebooks.name, lorebookNames),
            with: {
                entries: {
                    where: (entries, { and, eq, ne }) => and(
                        eq(entries.enabled, true),
                        // Exclude always included entries from search to avoid duplicates
                        ne(entries.isAlwaysIncluded, true)
                    )
                }
            }
        });

        const matches: { content: string; createdAt: string; weight: number }[] = [];
        const lowerText = text.toLowerCase();

        for (const book of books) {
            for (const entry of book.entries) {
                try {
                    const keywords = JSON.parse(entry.keywords || '[]');
                    if (Array.isArray(keywords)) {
                        // Check if any keyword is in text (Whole Word Match)
                        const isMatch = keywords.some(k => {
                            if (!k) return false;
                            // Escape special regex characters in keyword
                            const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                            const regex = new RegExp(`\\b${escaped}\\b`, 'i');
                            return regex.test(text);
                        });
                        if (isMatch) {
                            matches.push({
                                content: entry.content,
                                createdAt: entry.createdAt || new Date().toISOString(),
                                weight: (entry as any).weight || 5
                            });
                        }
                    }
                } catch (e) {
                    Logger.error(`Error parsing keywords for entry ${entry.id}:`, e);
                }
            }
        }

        // Sort by Weight DESC, then CreatedAt DESC (Newer first)
        matches.sort((a, b) => {
            if (a.weight !== b.weight) {
                return b.weight - a.weight; // Higher weight first
            }
            return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(); // Newer first
        });

        return matches.slice(0, limit);
    }
};
