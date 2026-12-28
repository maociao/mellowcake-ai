
import { NextRequest, NextResponse } from 'next/server';
import { CONFIG } from '@/config';
import fs from 'fs';
import path from 'path';
import { Logger } from '@/lib/logger';
import { releaseComfyMemory } from '@/lib/comfy-memory';
import { jobState } from '@/lib/comfy-jobs';
import { singleFlight } from '@/lib/single-flight';
import { fetchWithTimeout, LIMITS } from '@/lib/timeout';

export async function GET(req: NextRequest) {
    const { searchParams } = new URL(req.url);
    const promptId = searchParams.get('promptId');

    if (!promptId) {
        return NextResponse.json({ error: 'Missing promptId' }, { status: 400 });
    }

    try {
        // The page asks every second or two; checks that overlap share one answer, so a
        // finished picture is saved once.
        return NextResponse.json(await singleFlight(`image:${promptId}`, async () => {
            const job = await jobState(CONFIG.COMFY_URL, promptId);
            if (job.state === 'processing' || job.state === 'unknown') return { status: job.state };
            if (job.state === 'failed') return { status: 'failed', error: job.error };

            // Node 9 is Save Image
            const fileInfo = job.outputs['9']?.images?.[0];
            if (!fileInfo) return { status: 'failed', error: 'No output found' };

            const query = new URLSearchParams({ filename: fileInfo.filename, subfolder: fileInfo.subfolder || '', type: fileInfo.type || 'output' });
            const response = await fetchWithTimeout(`${CONFIG.COMFY_URL}/view?${query}`, {}, LIMITS.transfer);
            if (!response.ok) throw new Error('Failed to download image');

            const saveDir = path.join(process.cwd(), 'public', searchParams.get('folder') === 'personas' ? 'personas' : 'imagen-cache');
            fs.mkdirSync(saveDir, { recursive: true });
            const savedFilename = `img_${Date.now()}_${path.basename(fileInfo.filename)}`;
            fs.writeFileSync(path.join(saveDir, savedFilename), Buffer.from(await response.arrayBuffer()));

            void releaseComfyMemory();
            return { status: 'completed', imagePath: `/api/avatars/${savedFilename}` };
        }));

    } catch (error: any) {
        Logger.error('Status check error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
