import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { and, desc, eq } from 'drizzle-orm';
import { CONFIG } from '@/config';
import { db } from '@/lib/db';
import { characterLooks, characterVideos, characters } from '@/lib/db/schema';
import { loadWorkflow, publicFile, queuePrompt, uploadImage } from '@/lib/comfy-jobs';
import { lookPrompt } from '@/lib/idle-prompts';
import { Logger } from '@/lib/logger';

export async function GET(req: NextRequest) {
    const characterId = new URL(req.url).searchParams.get('characterId');
    if (!characterId) return NextResponse.json({ error: 'Missing characterId' }, { status: 400 });
    const looks = await db.query.characterLooks.findMany({
        where: eq(characterLooks.characterId, parseInt(characterId)),
        orderBy: [desc(characterLooks.createdAt)],
    });
    return NextResponse.json(looks);
}

/**
 * Queues a full-body picture of the character, made from the avatar on the image ComfyUI.
 * With `lookId` the picture of that look is made again from the text sent, which may have been
 * edited, and replaces the old one. That is only allowed while the look has no idle loops: loops
 * start and end on the picture.
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { characterId, lookId } = body;
        const { outfit = '', scene = '', pose = '' } = body;
        const character = characterId && await db.query.characters.findFirst({ where: eq(characters.id, characterId) });
        if (!character?.avatarPath) return NextResponse.json({ error: 'Character or avatar not found' }, { status: 404 });

        if (lookId !== undefined) {
            const look = await db.query.characterLooks.findFirst({
                where: and(eq(characterLooks.id, Number(lookId)), eq(characterLooks.characterId, character.id)),
            });
            if (!look) return NextResponse.json({ error: 'Look not found' }, { status: 404 });
            if (await db.query.characterVideos.findFirst({ where: eq(characterVideos.lookId, look.id) })) {
                return NextResponse.json({ error: 'This look has idle loops. Delete them before making the picture again.' }, { status: 409 });
            }
        }

        const avatar = publicFile(character.avatarPath);
        if (!fs.existsSync(avatar)) return NextResponse.json({ error: `Avatar file not found at ${avatar}` }, { status: 404 });

        const filename = `look_src_${characterId}_${Date.now()}.png`;
        await uploadImage(CONFIG.COMFY_URL, avatar, filename);

        const workflow = loadWorkflow('mellowcake-ai-full-body-look.json');
        workflow['1'].inputs.unet_name = CONFIG.COMFY_LOOK_UNET;
        workflow['2'].inputs.clip_name = CONFIG.COMFY_LOOK_CLIP;
        workflow['3'].inputs.vae_name = CONFIG.COMFY_LOOK_VAE;
        workflow['4'].inputs.image = filename;
        workflow['5'].inputs.prompt = lookPrompt(String(outfit), String(scene), character.appearance || '', String(pose));
        workflow['11'].inputs.seed = Math.floor(Math.random() * 1000000000000000);
        workflow['13'].inputs.filename_prefix = `mellowcake-ai/look_${characterId}`;

        Logger.comfy('look-gen', workflow);
        const promptId = await queuePrompt(CONFIG.COMFY_URL, workflow);
        return NextResponse.json({ status: 'queued', promptId, outfit: String(outfit), scene: String(scene), pose: String(pose) });
    } catch (error: any) {
        Logger.error('Look generation error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
