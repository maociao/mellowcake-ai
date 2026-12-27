import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { and, eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterLooks, characterVideos } from '@/lib/db/schema';
import { downloadOutput, jobState } from '@/lib/comfy-jobs';
import { fileInside } from '@/lib/safe-path';
import { releaseComfyMemory } from '@/lib/comfy-memory';
import { Logger } from '@/lib/logger';
import { singleFlight } from '@/lib/single-flight';

export async function GET(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const promptId = searchParams.get('promptId');
    const characterId = searchParams.get('characterId');
    const name = (searchParams.get('name') || '').slice(0, 120);
    const lookId = searchParams.get('lookId');
    const typed = (key: string) => (searchParams.get(key) || '').slice(0, 1000);
    if (!promptId || !characterId) return NextResponse.json({ error: 'Missing promptId or characterId' }, { status: 400 });

    try {
        // Checks for one job share a single run: see singleFlight.
        const result = await singleFlight(`look:${promptId}`, async () => {
            const existing = await db.query.characterLooks.findFirst({ where: eq(characterLooks.promptId, promptId) });
            if (existing) return { status: 'completed', look: existing };

            const job = await jobState(CONFIG.COMFY_URL, promptId);
            if (job.state === 'processing' || job.state === 'unknown') return { status: job.state };
            if (job.state === 'failed') return { status: 'failed', error: job.error };

            // Node 13 is Save Image.
            const file = job.outputs['13']?.images?.[0];
            if (!file) return { status: 'failed', error: 'No output found' };

            // A regenerated picture replaces the one of an existing look, unless a loop was made from it meanwhile.
            let replaces: typeof characterLooks.$inferSelect | undefined;
            if (lookId) {
                replaces = await db.query.characterLooks.findFirst({
                    where: and(eq(characterLooks.id, parseInt(lookId)), eq(characterLooks.characterId, parseInt(characterId))),
                });
                if (!replaces) return { status: 'failed', error: 'The look no longer exists' };
                if (await db.query.characterVideos.findFirst({ where: eq(characterVideos.lookId, replaces.id) })) {
                    return { status: 'failed', error: 'The look has idle loops now, so its picture was kept' };
                }
            }

            // Kept beside the avatars, so it is served by the same /api/avatars route.
            const savedName = `look_${characterId}_${Date.now()}.png`;
            await downloadOutput(CONFIG.COMFY_URL, file, 'characters', savedName);
            const filePath = `/api/avatars/${savedName}`;
            const texts = { outfit: typed('outfit'), scene: typed('scene'), pose: typed('pose') };
            let look;
            if (replaces) {
                [look] = await db.update(characterLooks).set({ filePath, promptId, name, ...texts })
                    .where(eq(characterLooks.id, replaces.id)).returning();
                // Look pictures are stored beside the avatars.
                const old = fileInside(path.join(process.cwd(), 'public', 'characters'), path.basename(replaces.filePath));
                if (old) fs.rmSync(old, { force: true });
            } else {
                [look] = await db.insert(characterLooks).values({
                    characterId: parseInt(characterId),
                    name,
                    filePath,
                    promptId,
                    ...texts,
                }).returning();
            }

            void releaseComfyMemory();
            return { status: 'completed', look };
        });
        return NextResponse.json(result);
    } catch (error: any) {
        Logger.error('Look status error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
