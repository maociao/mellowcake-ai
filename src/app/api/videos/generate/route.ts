import { NextRequest, NextResponse } from 'next/server';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterVideos, characters } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import { Logger } from '@/lib/logger';

// Helper to upload image to ComfyUI
async function uploadImageToComfy(imagePath: string, filename: string) {
    Logger.debug(`[Video Gen] Uploading image: ${filename}`);
    const formData = new FormData();
    const fileBuffer = fs.readFileSync(imagePath);
    const blob = new Blob([fileBuffer], { type: 'image/png' }); // Assuming PNG for now
    formData.append('image', blob, filename);
    formData.append('overwrite', 'true');

    const res = await fetch(`${CONFIG.COMFY_VIDEO_URL}/upload/image`, {
        method: 'POST',
        body: formData,
    });

    if (!res.ok) {
        throw new Error(`Failed to upload image: ${res.statusText}`);
    }
    return await res.json();
}

// The video ComfyUI may be a different install (another OS, a newer version). Fit the workflow to
// what that server actually offers: LoRA paths as it lists them (Windows uses backslashes), and
// no MagCache where the node is not installed or no longer loads.
async function adaptWorkflowToServer(workflow: any) {
    const info = async (node: string) => {
        const res = await fetch(`${CONFIG.COMFY_VIDEO_URL}/object_info/${encodeURIComponent(node)}`);
        return res.ok ? (await res.json())[node] : undefined;
    };
    try {
        const norm = (name: string) => name.replace(/\\/g, '/').toLowerCase();
        for (const id of ['11', '12']) {
            const node = workflow[id];
            if (!node) continue;
            const listed: string[] = (await info(node.class_type))?.input?.required?.lora_name?.[0] || [];
            const match = listed.find((name) => norm(name) === norm(node.inputs.lora_name));
            if (match) node.inputs.lora_name = match;
        }

        if (workflow['5']?.class_type === 'MagCache' && !(await info('MagCache'))) {
            // Without MagCache, run the four steps the Lightning LoRA is made for.
            if (workflow['11']) workflow['11'].inputs.model = workflow['5'].inputs.model;
            if (workflow['12'] && workflow['6']) workflow['12'].inputs.model = workflow['6'].inputs.model;
            delete workflow['5'];
            delete workflow['6'];
            if (workflow['15']) Object.assign(workflow['15'].inputs, { steps: 4, start_at_step: 0, end_at_step: 2 });
            if (workflow['16']) Object.assign(workflow['16'].inputs, { steps: 4, start_at_step: 2, end_at_step: 4 });
            Logger.info('[Video] MagCache is not available on the video ComfyUI; using the 4-step workflow');
        }
    } catch (error) {
        Logger.warn('[Video] Could not check the video ComfyUI node list; sending the workflow unchanged', error);
    }
}

// Helper to queue prompt
async function queuePrompt(workflow: any) {
    const res = await fetch(`${CONFIG.COMFY_VIDEO_URL}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
    });

    if (!res.ok) {
        throw new Error(`Failed to queue prompt: ${res.statusText}`);
    }
    return await res.json();
}

// Helper to get history
async function getHistory(promptId: string) {
    const res = await fetch(`${CONFIG.COMFY_VIDEO_URL}/history/${promptId}`);
    if (!res.ok) {
        throw new Error(`Failed to get history: ${res.statusText}`);
    }
    return await res.json();
}

export async function POST(req: NextRequest) {
    Logger.info('[Video Gen] Received generation request');
    try {
        const { characterId } = await req.json();
        Logger.debug(`[Video Gen] Processing for characterId: ${characterId}`);
        if (!characterId) {
            return NextResponse.json({ error: 'Missing characterId' }, { status: 400 });
        }

        // 1. Get Character
        const character = await db.query.characters.findFirst({
            where: eq(characters.id, characterId),
        });

        if (!character || !character.avatarPath) {
            return NextResponse.json({ error: 'Character or avatar not found' }, { status: 404 });
        }

        // 2. Prepare Workflow
        const workflowPath = path.join(process.cwd(), 'comfy_workflows', 'mellowcake-ai-wan-image-2-video.json');
        const workflowStr = fs.readFileSync(workflowPath, 'utf-8');
        const workflow = JSON.parse(workflowStr);

        // 3. Upload Avatar
        // Avatar path is likely relative to public or absolute. 
        // If it starts with /, it might be in public.
        let localAvatarPath = character.avatarPath;
        if (localAvatarPath.startsWith('/api/avatars/')) {
            // It's a dynamic route path: /api/avatars/filename.png
            const filename = localAvatarPath.replace('/api/avatars/', '');
            // Character avatars are stored in public/characters
            localAvatarPath = path.join(process.cwd(), 'public', 'characters', filename);
        } else if (localAvatarPath.startsWith('/')) {
            // Legacy path or direct public path
            localAvatarPath = path.join(process.cwd(), 'public', localAvatarPath);
        }

        // Check if file exists
        if (!fs.existsSync(localAvatarPath)) {
            return NextResponse.json({ error: `Avatar file not found at ${localAvatarPath}` }, { status: 404 });
        }

        const filename = `char_${characterId}_${Date.now()}.png`;
        await uploadImageToComfy(localAvatarPath, filename);

        // 4. Update Workflow with new image
        // Node 18 is Load Image
        if (workflow['18']) {
            workflow['18'].inputs.image = filename;
        }
        // Update output filename prefix
        // Node 7 is Video Combine
        if (workflow['7']) {
            workflow['7'].inputs.filename_prefix = `mellowcake-ai/char_${characterId}`;
        }

        // 4a. Inject Model Configs
        if (workflow['1']) workflow['1'].inputs.unet_name = CONFIG.COMFY_VIDEO_UNET_HIGH;
        if (workflow['2']) workflow['2'].inputs.unet_name = CONFIG.COMFY_VIDEO_UNET_LOW;
        if (workflow['8']) workflow['8'].inputs.vae_name = CONFIG.COMFY_VIDEO_VAE;
        if (workflow['20']) workflow['20'].inputs.clip_name = CONFIG.COMFY_VIDEO_CLIP;

        // 4b. Randomize Seeds
        // Node 15 is KSampler (Advanced) HIGH
        // Node 16 is KSampler (Advanced) LOW
        const seed1 = Math.floor(Math.random() * 1000000000000000);
        const seed2 = Math.floor(Math.random() * 1000000000000000);

        if (workflow['15']) {
            workflow['15'].inputs.noise_seed = seed1;
        }
        if (workflow['16']) {
            workflow['16'].inputs.noise_seed = seed2;
        }

        // 4c. Fit the workflow to the server that will run it
        await adaptWorkflowToServer(workflow);

        // 5. Queue Prompt
        Logger.comfy('video-gen', workflow);
        const queueRes = await queuePrompt(workflow);
        const promptId = queueRes.prompt_id;

        // 6. Poll for completion (Simple polling for MVP)
        // Note: This might timeout on Vercel, but for local it should be fine.
        // Ideally we return the promptId and let client poll.
        // BUT, user wants "manage videos", so we need to save the result to DB.
        // I will return the promptId and create a separate status endpoint OR just wait here if it's not too long.
        // User said "takes a few minutes". This WILL timeout on standard HTTP handlers often.
        // However, since this is a local app (Electron/Local Server), maybe the timeout is high?
        // Let's try to wait loop here. If it fails, we'll need the client polling approach.

        // Actually, better pattern:
        // Return { status: 'queued', promptId }
        // Client polls /api/videos/status?promptId=...
        // When status is done, Client calls /api/videos/save?promptId=... OR the status endpoint handles the saving.

        return NextResponse.json({ status: 'queued', promptId });

    } catch (error: any) {
        Logger.error('Generate error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
