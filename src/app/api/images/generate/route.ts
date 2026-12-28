import { NextRequest, NextResponse } from 'next/server';
import { CONFIG } from '@/config';
import fs from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { characters } from '@/lib/db/schema';
import { publicFile } from '@/lib/comfy-jobs';
import { Logger } from '@/lib/logger';
import { fetchWithTimeout, LIMITS } from '@/lib/timeout';

// Helper to queue prompt
async function queuePrompt(workflow: any) {
    const res = await fetchWithTimeout(`${CONFIG.COMFY_URL}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow }),
    }, LIMITS.quick * 2);

    if (!res.ok) {
        throw new Error(`Failed to queue prompt: ${res.statusText}`);
    }
    return await res.json();
}

// Helper to upload image to ComfyUI
async function uploadImageToComfy(localFilePath: string): Promise<string> {
    const fileBuffer = fs.readFileSync(localFilePath);
    const filename = path.basename(localFilePath);

    const formData = new FormData();
    const blob = new Blob([fileBuffer]);
    formData.append('image', blob, filename);
    formData.append('overwrite', 'true');

    const res = await fetchWithTimeout(`${CONFIG.COMFY_URL}/upload/image`, {
        method: 'POST',
        body: formData
    }, LIMITS.transfer);

    if (!res.ok) {
        throw new Error(`Failed to upload image to ComfyUI: ${res.statusText}`);
    }
    const data = await res.json();
    return data.name;
}

export async function POST(req: NextRequest) {
    Logger.info('[Generate API] Received generation request');
    try {
        const body = await req.json();
        Logger.debug('[Generate API] Request Body:', JSON.stringify(body, null, 2));
        const { description, useImg2Img, sourceImage, type, characterId } = body;

        // 1. Select & Prepare Workflow
        let workflowFilename = 'mellowcake_character_avatar.json'; // Default (Avatar Txt2Img)

        if (useImg2Img) {
            workflowFilename = 'mellowcake-ai-avatar-image-2-image.json';
        } else if (type === 'message') {
            workflowFilename = 'mellowcake_message_imagen.json';
        }

        // A chat picture of the character uses the avatar as a face reference, so the face stays the
        // same from one picture to the next. Without a usable avatar it is made from the text alone.
        let faceReference: string | null = null;
        if (type === 'message' && !useImg2Img && characterId !== undefined && CONFIG.COMFY_FACE_WEIGHT > 0) {
            const character = await db.query.characters.findFirst({ where: eq(characters.id, Number(characterId)) });
            const avatar = character?.avatarPath ? publicFile(character.avatarPath) : null;
            if (avatar && fs.existsSync(avatar)) {
                faceReference = avatar;
                workflowFilename = 'mellowcake_message_imagen_face.json';
            }
        }

        Logger.debug(`[Generate API] useImg2Img: ${useImg2Img}, type: ${type}`);
        Logger.debug(`[Generate API] Selected workflow: ${workflowFilename}`);
        const workflowPath = path.join(process.cwd(), 'comfy_workflows', workflowFilename);

        if (!fs.existsSync(workflowPath)) {
            return NextResponse.json({ error: `Workflow file ${workflowFilename} not found` }, { status: 500 });
        }

        const workflowStr = fs.readFileSync(workflowPath, 'utf-8');
        const workflow = JSON.parse(workflowStr);

        // 1b. Inject Model Config
        if (workflow['4']) {
            workflow['4'].inputs.ckpt_name = CONFIG.COMFY_IMAGE_MODEL;
        }

        if (faceReference) {
            workflow['30'].inputs.image = await uploadImageToComfy(faceReference);
            workflow['33'].inputs.weight = CONFIG.COMFY_FACE_WEIGHT;
        }

        // 2. Handle Image-to-Image Specifics
        if (useImg2Img && sourceImage) {
            // Resolve file path (sourceImage is a URL path like /api/avatars/file.png or /characters/file.png)
            const urlName = path.basename(sourceImage);

            // Check public/temp then public/characters then public/personas
            let localPath = path.join(process.cwd(), 'public', 'temp', urlName);
            if (!fs.existsSync(localPath)) {
                localPath = path.join(process.cwd(), 'public', 'characters', urlName);
            }
            if (!fs.existsSync(localPath)) {
                localPath = path.join(process.cwd(), 'public', 'personas', urlName);
            }

            if (!fs.existsSync(localPath)) {
                // If we can't find it locally, we strictly can't upload it to ComfyUI easily without downloading it first 
                // (if it were external), but here we assume local files.
                throw new Error('Source image file not found on server');
            }

            const comfyFilename = await uploadImageToComfy(localPath);

            // Inject into Node 10 (Load Image)
            if (workflow['10']) {
                workflow['10'].inputs.image = comfyFilename;
            }
        }

        // 3. Inject Description (Positive Prompt - Node 6)
        if (workflow['6'] && description) {
            const currentText = workflow['6'].inputs.text || '';
            // Prepend description to existing prompt text
            workflow['6'].inputs.text = `${description}, ${currentText}`;
        }

        // 4. Randomize Seed (KSampler - Node 3)
        // Ensure we use a safe large integer
        const seed = Math.floor(Math.random() * 1000000000000000);

        if (workflow['3']) {
            workflow['3'].inputs.seed = seed;
        }

        // 5. Queue Prompt
        Logger.comfy('image-gen', workflow);
        const queueRes = await queuePrompt(workflow);
        const promptId = queueRes.prompt_id;

        return NextResponse.json({ status: 'queued', promptId, faceReference: Boolean(faceReference) });

    } catch (error: any) {
        Logger.error('Generate error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
