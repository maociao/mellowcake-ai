import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterLooks } from '@/lib/db/schema';
import { downloadOutput, jobState } from '@/lib/comfy-jobs';
import { releaseComfyMemory } from '@/lib/comfy-memory';
import { Logger } from '@/lib/logger';

export async function GET(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const promptId = searchParams.get('promptId');
    const characterId = searchParams.get('characterId');
    const name = (searchParams.get('name') || '').slice(0, 120);
    if (!promptId || !characterId) return NextResponse.json({ error: 'Missing promptId or characterId' }, { status: 400 });

    try {
        const existing = await db.query.characterLooks.findFirst({ where: eq(characterLooks.promptId, promptId) });
        if (existing) return NextResponse.json({ status: 'completed', look: existing });

        const job = await jobState(CONFIG.COMFY_URL, promptId);
        if (job.state === 'processing' || job.state === 'unknown') return NextResponse.json({ status: job.state });
        if (job.state === 'failed') return NextResponse.json({ status: 'failed', error: job.error });

        // Node 13 is Save Image.
        const file = job.outputs['13']?.images?.[0];
        if (!file) return NextResponse.json({ status: 'failed', error: 'No output found' });

        // Kept beside the avatars, so it is served by the same /api/avatars route.
        const savedName = `look_${characterId}_${Date.now()}.png`;
        await downloadOutput(CONFIG.COMFY_URL, file, 'characters', savedName);
        const filePath = `/api/avatars/${savedName}`;
        const [look] = await db.insert(characterLooks).values({
            characterId: parseInt(characterId),
            name,
            filePath,
            promptId,
        }).returning();

        void releaseComfyMemory();
        return NextResponse.json({ status: 'completed', look });
    } catch (error: any) {
        Logger.error('Look status error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
