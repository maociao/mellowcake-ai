import { fileInside, insidePublic } from '@/lib/safe-path';
import { db } from '@/lib/db';
import { characters, chatSessions, chatMessages, memories, characterVideos, characterLooks, relationshipProfiles, diaryEntries, personas, lorebooks, reminders, reminderRuns } from '@/lib/db/schema';
import { lorebookService, parseNames } from './lorebook-service';
import { memoryService } from './memory-service';
import { eq, ne, inArray, sql } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import { Logger } from '@/lib/logger';
import { participantIds } from '@/lib/meeting-context';

// Helper to extract PNG metadata (reused logic, but adapted)
function extractPngMetadata(buffer: Buffer): any | null {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (buffer.readUInt32BE(0) !== 0x89504E47 || buffer.readUInt32BE(4) !== 0x0D0A1A0A) {
        return null;
    }

    let offset = 8;
    while (offset < buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);

        if (type === 'tEXt') {
            const dataStart = offset + 8;
            const dataEnd = dataStart + length;
            const data = buffer.subarray(dataStart, dataEnd);

            const nullIndex = data.indexOf(0);
            if (nullIndex !== -1) {
                const keyword = data.toString('ascii', 0, nullIndex);
                const text = data.toString('utf8', nullIndex + 1);

                if (keyword === 'chara') {
                    try {
                        const decoded = Buffer.from(text, 'base64').toString('utf8');
                        return JSON.parse(decoded);
                    } catch (e) {
                        Logger.error('Error decoding chara chunk:', e);
                    }
                }
            }
        }
        offset += 12 + length;
    }
    return null;
}

export const characterService = {
    async getAll() {
        // Fetch all characters
        const allChars = await db.select().from(characters);

        // Fetch default videos
        const defaultVideos = await db.query.characterVideos.findMany({
            where: (videos, { eq }) => eq(videos.isDefault, true),
        });
        const videoMap = new Map(defaultVideos.map(v => [v.characterId, v.filePath]));

        // Fetch last interaction time from chat sessions
        const lastInteractions = await db
            .select({
                characterId: chatSessions.characterId,
                lastInteraction: sql<string>`max(${chatSessions.updatedAt})`
            })
            .from(chatSessions)
            .where(eq(chatSessions.kind, 'chat'))
            .groupBy(chatSessions.characterId);

        const interactionMap = new Map(lastInteractions.map(i => [i.characterId, i.lastInteraction]));

        // Merge and Sort
        const charactersWithMeta = allChars.map(c => ({
            ...c,
            defaultVideoPath: videoMap.get(c.id) || null,
            lastInteraction: interactionMap.get(c.id) || null
        }));

        return charactersWithMeta.sort((a, b) => {
            // 1. Sort by Last Interaction (Desc)
            if (a.lastInteraction && b.lastInteraction) {
                return b.lastInteraction.localeCompare(a.lastInteraction);
            }
            if (a.lastInteraction) return -1;
            if (b.lastInteraction) return 1;

            // 2. Fallback to UpdatedAt (Desc) - for newly created/edited characters
            if (a.updatedAt && b.updatedAt) {
                return b.updatedAt.localeCompare(a.updatedAt);
            }

            // 3. Fallback to ID (Desc) - newest first
            return b.id - a.id;
        });
    },

    async getById(id: number) {
        const char = await db.query.characters.findFirst({
            where: eq(characters.id, id),
            with: {
                // @ts-ignore
                voice: true
            }
        });

        if (char) {
            const defaultVideo = await db.query.characterVideos.findFirst({
                where: (videos, { eq, and }) => and(eq(videos.characterId, id), eq(videos.isDefault, true)),
            });
            return { ...char, defaultVideoPath: defaultVideo?.filePath || null };
        }
        return null;
    },

    async create(data: typeof characters.$inferInsert & { lorebooks?: string[] }) {
        const insertData: any = { ...data };
        if (data.lorebooks) {
            insertData.lorebooks = JSON.stringify(data.lorebooks);
        }
        return (await db.insert(characters).values(insertData).returning())[0];
    },

    async update(id: number, data: Partial<typeof characters.$inferInsert> & { lorebooks?: string[] }) {
        const updateData: any = { ...data };
        if (data.lorebooks) {
            updateData.lorebooks = JSON.stringify(data.lorebooks);
        }
        return (await db.update(characters).set(updateData).where(eq(characters.id, id)).returning())[0];
    },

    /**
     * Removes a character and everything that belongs to it. The database part is one
     * transaction, so a failure leaves the character whole instead of emptied. Files and the
     * memory bank are only touched once the database change has gone through.
     */
    async delete(id: number, deleteLinkedLorebooks: boolean = false) {
        const char = await this.getById(id);
        if (!char) return false;
        const videos = await db.query.characterVideos.findMany({
            where: (videos, { eq }) => eq(videos.characterId, id)
        });
        const looks = await db.query.characterLooks.findMany({
            where: (looks, { eq }) => eq(looks.characterId, id)
        });

        // Lorebooks go with the character only when no other character uses them.
        let doomedBooks: string[] = [];
        if (deleteLinkedLorebooks) {
            const others = (await db.select({ lorebooks: characters.lorebooks }).from(characters).where(ne(characters.id, id)))
                .flatMap(row => parseNames(row.lorebooks));
            doomedBooks = parseNames(char.lorebooks).filter(name => !others.includes(name));
        }

        db.transaction(tx => {
            if (doomedBooks.length > 0) tx.delete(lorebooks).where(inArray(lorebooks.name, doomedBooks)).run();
            tx.delete(reminderRuns).where(inArray(reminderRuns.reminderId, tx.select({ id: reminders.id }).from(reminders).where(eq(reminders.characterId, id)))).run();
            tx.delete(reminders).where(eq(reminders.characterId, id)).run();
            tx.delete(characterVideos).where(eq(characterVideos.characterId, id)).run();
            tx.delete(characterLooks).where(eq(characterLooks.characterId, id)).run();
            tx.delete(relationshipProfiles).where(eq(relationshipProfiles.characterId, id)).run();
            tx.delete(diaryEntries).where(eq(diaryEntries.characterId, id)).run();
            tx.delete(memories).where(eq(memories.characterId, id)).run();
            // Messages go with their session.
            tx.delete(chatSessions).where(eq(chatSessions.characterId, id)).run();
            // A meeting cannot go on without one of its two characters.
            for (const meeting of tx.select().from(chatSessions).where(eq(chatSessions.kind, 'meeting')).all()) {
                if (participantIds(meeting).includes(id)) tx.delete(chatSessions).where(eq(chatSessions.id, meeting.id)).run();
            }
            // A persona that shared this character's memories stays, as an ordinary persona:
            // it may be in use in chats with other characters.
            tx.update(personas).set({ characterId: null }).where(eq(personas.characterId, id)).run();
            tx.delete(characters).where(eq(characters.id, id)).run();
        });
        for (const name of doomedBooks) await lorebookService.forgetName(name);

        try {
            await memoryService.deleteMemoryBank(id);
        } catch (e) {
            Logger.warn('Failed to delete the memory bank', e);
        }

        // 3. Delete Files
        // /api/avatars/<file> is how pictures in public/characters are addressed.
        const avatarFilePath = char.avatarPath?.startsWith('/api/avatars/')
            ? fileInside(path.join(process.cwd(), 'public', 'characters'), char.avatarPath.replace('/api/avatars/', ''))
            : insidePublic(char.avatarPath);
        if (avatarFilePath) {
            if (fs.existsSync(avatarFilePath)) {
                try { fs.unlinkSync(avatarFilePath); } catch (e) { Logger.error('Failed to delete avatar', e); }
            }
        }

        for (const look of looks) {
            const lookPath = path.join(process.cwd(), 'public', 'characters', path.basename(look.filePath));
            try { fs.rmSync(lookPath, { force: true }); } catch (e) { Logger.error('Failed to delete look picture', e); }
        }

        for (const video of videos) {
            if (video.filePath) {
                const videoPath = insidePublic(video.filePath);
                if (videoPath && fs.existsSync(videoPath)) {
                    try { fs.unlinkSync(videoPath); } catch (e) { Logger.error('Failed to delete video file', e); }
                }
            }
        }

        return true;
    },

    async importFromPng(filePath: string) {
        if (!fs.existsSync(filePath)) {
            throw new Error(`File not found: ${filePath}`);
        }

        const buffer = fs.readFileSync(filePath);
        const metadata = extractPngMetadata(buffer);

        if (!metadata) {
            throw new Error('No character metadata found in PNG');
        }

        // Handle V2/V3 structure
        const charData = metadata.data || metadata;

        // Save the image to a local assets folder?
        // For now, we'll just keep the original path or copy it.
        // Let's assume we copy it to public/characters
        const fileName = path.basename(filePath);
        const publicDir = path.join(process.cwd(), 'public', 'characters');
        if (!fs.existsSync(publicDir)) {
            fs.mkdirSync(publicDir, { recursive: true });
        }
        const newPath = path.join(publicDir, fileName);
        fs.copyFileSync(filePath, newPath);

        const newCharacter = await this.create({
            name: charData.name || fileName.replace('.png', ''),
            description: charData.description || '',
            avatarPath: `/characters/${fileName}`,
            firstMessage: charData.first_mes || '',
            personality: charData.personality || '',
            scenario: charData.scenario || '',
            systemPrompt: charData.system_prompt || '', // Some cards have this
        });

        return newCharacter;
    }
};
