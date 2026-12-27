import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { eq, and } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterLooks, characterVideos, characters } from '@/lib/db/schema';
import { adaptVideoWorkflow, applyVideoModels, extensionPoint, frameAt, loadWorkflow, publicFile, queuePrompt, uploadImage } from '@/lib/comfy-jobs';
import { idlePrompt } from '@/lib/idle-prompts';
import { Logger } from '@/lib/logger';

/**
 * Queues a video on the video ComfyUI and returns its prompt id; the client then polls
 * /api/videos/status, which saves the result.
 *  - cover (default): a short clip made from the avatar, shown on the character card.
 *  - idle: a seamless full-body loop made from one of the character's looks, shown during calls.
 *    With extendId, the new clip takes over from the middle of that loop's last movement and ends
 *    on the look picture; /api/videos/status then joins the two into one longer loop.
 */
export async function POST(req: NextRequest) {
    try {
        const { characterId, kind = 'cover', lookId, action = '', extendId } = await req.json();
        if (!characterId) return NextResponse.json({ error: 'Missing characterId' }, { status: 400 });

        const character = await db.query.characters.findFirst({ where: eq(characters.id, characterId) });
        if (!character) return NextResponse.json({ error: 'Character not found' }, { status: 404 });

        let workflow: any;
        let sourcePath: string;
        let prefix: string;
        let startFrame = '';

        if (kind === 'idle') {
            const base = extendId && await db.query.characterVideos.findFirst({
                where: and(eq(characterVideos.id, extendId), eq(characterVideos.characterId, characterId), eq(characterVideos.kind, 'idle')),
            });
            if (extendId && !base) return NextResponse.json({ error: 'Idle loop to extend not found' }, { status: 404 });
            const ownerLook = base ? base.lookId : lookId;
            const look = ownerLook && await db.query.characterLooks.findFirst({
                where: and(eq(characterLooks.id, ownerLook), eq(characterLooks.characterId, characterId)),
            });
            if (!look) return NextResponse.json({ error: 'Look not found' }, { status: 404 });

            const made = await db.query.characterVideos.findMany({ where: eq(characterVideos.lookId, look.id) });
            workflow = loadWorkflow('mellowcake-ai-wan-idle-loop.json');
            workflow['13'].inputs.text = idlePrompt(made.length, String(action));
            sourcePath = publicFile(look.filePath);
            prefix = `mellowcake-ai/idle_${characterId}_${look.id}`;
            if (base) {
                const clip = publicFile(base.filePath);
                if (!fs.existsSync(clip)) return NextResponse.json({ error: `Idle loop file not found at ${clip}` }, { status: 404 });
                startFrame = path.join(os.tmpdir(), `idle_mid_${base.id}_${Date.now()}.png`);
                await frameAt(clip, await extensionPoint(clip), startFrame);
            }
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
        if (startFrame) {
            // Start on a frame from the middle of the earlier clip's last movement; node 18 (the look picture) stays as the end frame.
            const startName = `char_${characterId}_${Date.now()}_start.png`;
            await uploadImage(CONFIG.COMFY_VIDEO_URL, startFrame, startName);
            fs.rmSync(startFrame, { force: true });
            workflow['21'] = { class_type: 'LoadImage', inputs: { image: startName } };
            workflow['17'].inputs.start_image = ['21', 0];
        }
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
