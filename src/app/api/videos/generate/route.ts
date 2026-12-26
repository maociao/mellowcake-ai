import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { eq, and } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterLooks, characterVideos, characters } from '@/lib/db/schema';
import { adaptVideoWorkflow, applyVideoModels, loadWorkflow, publicFile, queuePrompt, uploadImage } from '@/lib/comfy-jobs';
import { idlePrompt } from '@/lib/idle-prompts';
import { Logger } from '@/lib/logger';

/**
 * Queues a video on the video ComfyUI and returns its prompt id; the client then polls
 * /api/videos/status, which saves the result.
 *  - cover (default): a short clip made from the avatar, shown on the character card.
 *  - idle: a seamless full-body loop made from one of the character's looks, shown during calls.
 */
export async function POST(req: NextRequest) {
    try {
        const { characterId, kind = 'cover', lookId, action = '' } = await req.json();
        if (!characterId) return NextResponse.json({ error: 'Missing characterId' }, { status: 400 });

        const character = await db.query.characters.findFirst({ where: eq(characters.id, characterId) });
        if (!character) return NextResponse.json({ error: 'Character not found' }, { status: 404 });

        let workflow: any;
        let sourcePath: string;
        let prefix: string;

        if (kind === 'idle') {
            const look = lookId && await db.query.characterLooks.findFirst({
                where: and(eq(characterLooks.id, lookId), eq(characterLooks.characterId, characterId)),
            });
            if (!look) return NextResponse.json({ error: 'Look not found' }, { status: 404 });

            const made = await db.query.characterVideos.findMany({ where: eq(characterVideos.lookId, look.id) });
            workflow = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
            workflow['13'].inputs.text = idlePrompt(made.length, String(action));
            sourcePath = publicFile(look.filePath);
            prefix = `mellowcake-ai/idle_${characterId}_${look.id}`;
        } else {
            if (!character.avatarPath) return NextResponse.json({ error: 'Character has no avatar' }, { status: 404 });
            workflow = loadWorkflow('mellowcake-ai-wan-image-2-video.json');
            sourcePath = publicFile(character.avatarPath);
            prefix = `mellowcake-ai/char_${characterId}`;
        }

        if (!fs.existsSync(sourcePath)) {
            return NextResponse.json({ error: `Source image not found at ${sourcePath}` }, { status: 404 });
        }

        const filename = `char_${characterId}_${Date.now()}.png`;
        await uploadImage(CONFIG.COMFY_VIDEO_URL, sourcePath, filename);
        workflow['18'].inputs.image = filename;
        workflow['7'].inputs.filename_prefix = prefix;
        applyVideoModels(workflow);
        await adaptVideoWorkflow(workflow);

        Logger.comfy('video-gen', workflow);
        const promptId = await queuePrompt(CONFIG.COMFY_VIDEO_URL, workflow);
        return NextResponse.json({ status: 'queued', promptId });
    } catch (error: any) {
        Logger.error('Generate error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
