import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characterLooks, characterVideos } from '@/lib/db/schema';
import { publicFile } from '@/lib/comfy-jobs';
import { Logger } from '@/lib/logger';

/** Deletes a look together with the idle loops made from it. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const id = parseInt((await params).id);
    try {
        const look = await db.query.characterLooks.findFirst({ where: eq(characterLooks.id, id) });
        if (!look) return NextResponse.json({ error: 'Look not found' }, { status: 404 });

        const videos = await db.query.characterVideos.findMany({ where: eq(characterVideos.lookId, id) });
        for (const file of [look.filePath, ...videos.map(v => v.filePath)]) {
            fs.rmSync(publicFile(file), { force: true });
        }
        await db.delete(characterVideos).where(eq(characterVideos.lookId, id));
        await db.delete(characterLooks).where(eq(characterLooks.id, id));
        return NextResponse.json({ success: true });
    } catch (error: any) {
        Logger.error('Delete look error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
