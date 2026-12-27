import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { characterLooks, characterVideos, characters } from '@/lib/db/schema';

export const params = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });

export const request = (url: string, method = 'GET', body?: unknown) =>
    new NextRequest(`http://app.test${url}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });

export async function addCharacter(name = 'Test', extra: Partial<typeof characters.$inferInsert> = {}) {
    const [row] = await db.insert(characters).values({ name, ...extra } as typeof characters.$inferInsert).returning();
    return row;
}

export async function addLook(characterId: number, name = 'look') {
    // File names that do not exist on disk: routes that delete files must cope with that.
    const [row] = await db.insert(characterLooks)
        .values({ characterId, name, filePath: `/api/avatars/__test_look_${Date.now()}_${Math.random()}.png` }).returning();
    return row;
}

export async function addVideo(characterId: number, extra: Partial<typeof characterVideos.$inferInsert> = {}) {
    const [row] = await db.insert(characterVideos)
        .values({ characterId, filePath: `/videos/__test_${Date.now()}_${Math.random()}.mp4`, ...extra }).returning();
    return row;
}
