import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterVideos } from '@/lib/db/schema';
import { downloadOutput, extensionPoint, joinClips, jobState, publicFile } from '@/lib/comfy-jobs';
import { releaseComfyMemory } from '@/lib/comfy-memory';
import { Logger } from '@/lib/logger';
import { singleFlight } from '@/lib/single-flight';

export async function GET(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const promptId = searchParams.get('promptId');
    const characterId = searchParams.get('characterId');
    const kind = searchParams.get('kind') === 'idle' ? 'idle' : 'cover';
    const lookId = searchParams.get('lookId');
    const extendId = searchParams.get('extendId');

    if (!promptId || !characterId) {
        return NextResponse.json({ error: 'Missing promptId or characterId' }, { status: 400 });
    }

    try {
        // Checks for one job share a single run: see singleFlight.
        const result = await singleFlight(`video:${promptId}`, async () => {
            const existing = await db.query.characterVideos.findFirst({ where: eq(characterVideos.promptId, promptId) });
            if (existing) return { status: 'completed', video: existing };

            const job = await jobState(CONFIG.COMFY_VIDEO_URL, promptId);
            if (job.state === 'processing' || job.state === 'unknown') return { status: job.state };
            if (job.state === 'failed') return { status: 'failed', error: job.error };

            // Node 7 is Video Combine; it lists its mp4 under "gifs".
            const file = job.outputs['7']?.gifs?.[0];
            if (!file) return { status: 'failed', error: 'No output found' };

            let filePath = await downloadOutput(CONFIG.COMFY_VIDEO_URL, file, 'videos', `${characterId}_${Date.now()}_${file.filename}`);

            // An extension: it replaces the second half of the last movement of the loop it continues. The original loop is kept as it is.
            const base = kind === 'idle' && extendId
                ? await db.query.characterVideos.findFirst({ where: eq(characterVideos.id, parseInt(extendId)) })
                : null;
            if (base && fs.existsSync(publicFile(base.filePath))) {
                const joined = `/videos/${characterId}_${Date.now()}_extended.mp4`;
                const source = publicFile(base.filePath);
                await joinClips(source, await extensionPoint(source), publicFile(filePath), publicFile(joined));
                fs.rmSync(publicFile(filePath), { force: true });
                filePath = joined;
            }
            const [video] = await db.insert(characterVideos).values({
                characterId: parseInt(characterId),
                filePath,
                promptId,
                isDefault: false,
                kind,
                lookId: kind === 'idle' && lookId ? parseInt(lookId) : null,
            }).returning();

            void releaseComfyMemory(CONFIG.COMFY_VIDEO_URL);
            return { status: 'completed', video };
        });
        return NextResponse.json(result);
    } catch (error: any) {
        Logger.error('Status check error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
