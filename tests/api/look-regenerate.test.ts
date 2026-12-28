import fs from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The picture service is replaced: jobs finish at once and "downloading" writes a small file.
vi.mock('@/lib/comfy-jobs', async original => ({
    ...(await original<typeof import('@/lib/comfy-jobs')>()),
    uploadImage: vi.fn(async () => {}),
    queuePrompt: vi.fn(async () => `job-${Math.random()}`),
    jobState: vi.fn(async () => ({ state: 'done', outputs: { '13': { images: [{ filename: 'x.png' }] } } })),
    downloadOutput: vi.fn(async (_url: string, _file: unknown, folder: string, name: string) => {
        fs.writeFileSync(path.join(process.cwd(), 'public', folder, name), 'new picture');
    }),
}));
vi.mock('@/lib/comfy-memory', () => ({ releaseComfyMemory: vi.fn(async () => {}) }));

import { db, rawSqlite } from '@/lib/db';
import { characterLooks, characters } from '@/lib/db/schema';
import { POST as createLook } from '@/app/api/looks/route';
import { GET as lookStatus } from '@/app/api/looks/status/route';
import { queuePrompt } from '@/lib/comfy-jobs';
import { addCharacter, addLook, addVideo, request } from '../helpers/fixtures';

const folder = path.join(process.cwd(), 'public', 'characters');
// Not in the repository: a fresh checkout does not have it yet.
fs.mkdirSync(folder, { recursive: true });
const made: string[] = [];
const file = (name: string) => { const p = path.join(folder, name); fs.writeFileSync(p, 'x'); made.push(p); return p; };

afterEach(() => {
    for (const p of made.splice(0)) fs.rmSync(p, { force: true });
    for (const f of fs.readdirSync(folder)) if (/^look_\d+_\d+\.png$/.test(f) && fs.readFileSync(path.join(folder, f), 'utf8') === 'new picture') fs.rmSync(path.join(folder, f));
});

async function characterWithAvatar() {
    const character = await addCharacter();
    const avatar = `__test_avatar_${character.id}.png`;
    file(avatar);
    await db.update(characters).set({ avatarPath: `/api/avatars/${avatar}` }).where(eq(characters.id, character.id));
    return character;
}

describe('regenerating a look', () => {
    it('keeps the typed text with a new look', () => {
        const columns = (rawSqlite.prepare('PRAGMA table_info(character_looks)').all() as { name: string }[]).map(c => c.name);
        expect(columns).toEqual(expect.arrayContaining(['outfit', 'scene', 'pose']));
    });

    it('is refused once the look has an idle loop', async () => {
        const character = await characterWithAvatar();
        const look = await addLook(character.id);
        await addVideo(character.id, { kind: 'idle', lookId: look.id });
        const res = await createLook(request('/api/looks', 'POST', { characterId: character.id, lookId: look.id }));
        expect(res.status).toBe(409);
        expect(queuePrompt).not.toHaveBeenCalled();
    });

    it('is refused for a look of another character', async () => {
        const character = await characterWithAvatar();
        const foreign = await addLook((await addCharacter()).id);
        expect((await createLook(request('/api/looks', 'POST', { characterId: character.id, lookId: foreign.id }))).status).toBe(404);
    });

    it('uses the text sent, so it can be edited between attempts', async () => {
        const character = await characterWithAvatar();
        const look = await addLook(character.id);
        await db.update(characterLooks).set({ outfit: 'red dress', scene: 'beach', pose: '' }).where(eq(characterLooks.id, look.id));
        const res = await createLook(request('/api/looks', 'POST', { characterId: character.id, lookId: look.id, outfit: 'blue suit', scene: 'office' }));
        expect(await res.json()).toMatchObject({ status: 'queued', outfit: 'blue suit', scene: 'office', pose: '' });
    });

    it('replaces the picture of the same look and removes the old file', async () => {
        const character = await characterWithAvatar();
        const oldName = `__test_old_look_${character.id}.png`;
        const oldPath = file(oldName);
        const [look] = await db.insert(characterLooks).values({ characterId: character.id, name: 'red dress', filePath: `/api/avatars/${oldName}` }).returning();

        const res = await lookStatus(request(`/api/looks/status?promptId=p-${look.id}&characterId=${character.id}&lookId=${look.id}&outfit=blue+suit&name=blue+suit`));
        const data = await res.json();
        expect(data.status).toBe('completed');
        expect(data.look).toMatchObject({ id: look.id, name: 'blue suit', outfit: 'blue suit' });
        expect(data.look.filePath).not.toBe(`/api/avatars/${oldName}`);
        expect(fs.existsSync(oldPath)).toBe(false);
        expect(fs.existsSync(path.join(folder, path.basename(data.look.filePath)))).toBe(true);
        expect((await db.query.characterLooks.findMany({ where: eq(characterLooks.characterId, character.id) })).length).toBe(1);
    });

    it('saves a finished look once when several status checks arrive together', async () => {
        const character = await characterWithAvatar();
        const url = `/api/looks/status?promptId=burst-${character.id}&characterId=${character.id}&name=x`;
        const answers = await Promise.all(Array.from({ length: 6 }, async () => (await lookStatus(request(url))).json()));
        expect(new Set(answers.map(a => a.look.id)).size).toBe(1);
        expect((await db.query.characterLooks.findMany({ where: eq(characterLooks.characterId, character.id) })).length).toBe(1);
    });

    it('keeps the old picture if a loop was made while the new one rendered', async () => {
        const character = await characterWithAvatar();
        const look = await addLook(character.id);
        await addVideo(character.id, { kind: 'idle', lookId: look.id });
        const res = await lookStatus(request(`/api/looks/status?promptId=p2-${look.id}&characterId=${character.id}&lookId=${look.id}`));
        expect((await res.json()).status).toBe('failed');
        expect((await db.query.characterLooks.findFirst({ where: eq(characterLooks.id, look.id) }))?.filePath).toBe(look.filePath);
    });
});
