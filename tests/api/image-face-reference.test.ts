import fs from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { characters } from '@/lib/db/schema';
import { POST as generate } from '@/app/api/images/generate/route';
import { addCharacter, request } from '../helpers/fixtures';

const folder = path.join(process.cwd(), 'public', 'characters');
fs.mkdirSync(folder, { recursive: true });
const made: string[] = [];

/** Stands in for ComfyUI and records the workflow that was queued. */
function fakeComfy() {
    const seen: { workflow?: any; uploads: number } = { uploads: 0 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/upload/image')) { seen.uploads += 1; return Response.json({ name: 'uploaded.png' }); }
        seen.workflow = JSON.parse(String(init?.body)).prompt;
        return Response.json({ prompt_id: 'p1' });
    }));
    return seen;
}

async function characterWithAvatar() {
    const character = await addCharacter();
    const name = `__test_face_${character.id}.png`;
    fs.writeFileSync(path.join(folder, name), 'x');
    made.push(path.join(folder, name));
    await db.update(characters).set({ avatarPath: `/api/avatars/${name}` }).where(eq(characters.id, character.id));
    return character;
}

afterEach(() => {
    vi.unstubAllGlobals();
    for (const p of made.splice(0)) fs.rmSync(p, { force: true });
});

describe('face reference for chat pictures', () => {
    it('uses the avatar when a character is given', async () => {
        const character = await characterWithAvatar();
        const seen = fakeComfy();
        const res = await generate(request('/api/images/generate', 'POST', { description: 'Zoe at a cafe', type: 'message', characterId: character.id }));
        expect(await res.json()).toMatchObject({ status: 'queued', faceReference: true });
        expect(seen.uploads).toBe(1);
        expect(seen.workflow['30'].inputs.image).toBe('uploaded.png');
        // Both the picture and the face touch-up go through the face reference.
        expect(seen.workflow['3'].inputs.model).toEqual(['33', 0]);
        expect(seen.workflow['23'].inputs.model).toEqual(['33', 0]);
        expect(seen.workflow['6'].inputs.text).toContain('Zoe at a cafe');
    });

    it('makes the picture from text alone without a character', async () => {
        const seen = fakeComfy();
        const res = await generate(request('/api/images/generate', 'POST', { description: 'a mountain lake', type: 'message' }));
        expect(await res.json()).toMatchObject({ status: 'queued', faceReference: false });
        expect(seen.uploads).toBe(0);
        expect(seen.workflow['30']).toBeUndefined();
    });

    it('falls back to text alone when the avatar file is missing', async () => {
        const character = await addCharacter('NoFile', { avatarPath: '/api/avatars/__test_missing.png' });
        const seen = fakeComfy();
        const res = await generate(request('/api/images/generate', 'POST', { description: 'x', type: 'message', characterId: character.id }));
        expect(await res.json()).toMatchObject({ faceReference: false });
        expect(seen.workflow['30']).toBeUndefined();
    });
});
