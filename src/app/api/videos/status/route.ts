import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterVideos } from '@/lib/db/schema';
import { downloadOutput, jobState } from '@/lib/comfy-jobs';
import { releaseComfyMemory } from '@/lib/comfy-memory';
import { Logger } from '@/lib/logger';

export async function GET(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const promptId = searchParams.get('promptId');
    const characterId = searchParams.get('characterId');
    const kind = searchParams.get('kind') === 'idle' ? 'idle' : 'cover';
    const lookId = searchParams.get('lookId');

    if (!promptId || !characterId) {
        return NextResponse.json({ error: 'Missing promptId or characterId' }, { status: 400 });
    }

    try {
        const existing = await db.query.characterVideos.findFirst({ where: eq(characterVideos.promptId, promptId) });
        if (existing) return NextResponse.json({ status: 'completed', video: existing });

        const job = await jobState(CONFIG.COMFY_VIDEO_URL, promptId);
        if (job.state === 'processing' || job.state === 'unknown') return NextResponse.json({ status: job.state });
        if (job.state === 'failed') return NextResponse.json({ status: 'failed', error: job.error });

        // Node 7 is Video Combine; it lists its mp4 under "gifs".
        const file = job.outputs['7']?.gifs?.[0];
        if (!file) return NextResponse.json({ status: 'failed', error: 'No output found' });

        const filePath = await downloadOutput(CONFIG.COMFY_VIDEO_URL, file, 'videos', `${characterId}_${Date.now()}_${file.filename}`);
        const [video] = await db.insert(characterVideos).values({
            characterId: parseInt(characterId),
            filePath,
            promptId,
            isDefault: false,
            kind,
            lookId: kind === 'idle' && lookId ? parseInt(lookId) : null,
        }).returning();

        void releaseComfyMemory(CONFIG.COMFY_VIDEO_URL);
        return NextResponse.json({ status: 'completed', video });
    } catch (error: any) {
        Logger.error('Status check error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
