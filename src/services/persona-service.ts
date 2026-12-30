import { db } from '@/lib/db';
import { personas, chatSessions, relationshipProfiles, reminderRuns, reminders } from '@/lib/db/schema';
import { eq, inArray } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';

export const personaService = {
    async getAll() {
        return await db.select().from(personas);
    },

    async getById(id: number) {
        const result = await db.select().from(personas).where(eq(personas.id, id));
        return result[0] || null;
    },

    async create(data: typeof personas.$inferInsert) {
        return await db.insert(personas).values(data).returning();
    },

    async update(id: number, data: Partial<typeof personas.$inferInsert>) {
        return await db.update(personas).set(data).where(eq(personas.id, id)).returning();
    },

    /**
     * Chats that used the persona stay and fall back to the plain "User". The notes characters
     * kept about this persona go with it: nothing could read them again. Diary entries stay;
     * they belong to the character.
     */
    async delete(id: number) {
        return db.transaction(tx => {
            tx.update(chatSessions).set({ personaId: null }).where(eq(chatSessions.personaId, id)).run();
            tx.delete(relationshipProfiles).where(eq(relationshipProfiles.personaId, id)).run();
            // Reminders and check-ins are for one persona; without it there is nobody to send them to.
            const mine = tx.select({ id: reminders.id }).from(reminders).where(eq(reminders.personaId, id)).all().map(row => row.id);
            if (mine.length > 0) {
                tx.delete(reminderRuns).where(inArray(reminderRuns.reminderId, mine)).run();
                tx.delete(reminders).where(inArray(reminders.id, mine)).run();
            }
            return tx.delete(personas).where(eq(personas.id, id)).run();
        });
    },

    async importFromPath(filePath: string, name?: string, description?: string) {
        if (!fs.existsSync(filePath)) {
            throw new Error(`File not found: ${filePath}`);
        }

        const fileName = path.basename(filePath);
        const publicDir = path.join(process.cwd(), 'public', 'personas');
        if (!fs.existsSync(publicDir)) {
            fs.mkdirSync(publicDir, { recursive: true });
        }
        const newPath = path.join(publicDir, fileName);
        fs.copyFileSync(filePath, newPath);

        const newPersona = await this.create({
            name: name || fileName.replace(/\.(png|jpg|jpeg|webp)$/i, ''),
            description: description || '',
            avatarPath: `/personas/${fileName}`,
        });

        return newPersona;
    }
};
