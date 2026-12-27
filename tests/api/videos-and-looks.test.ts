import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db, rawSqlite } from '@/lib/db';
import { characterLooks, characterVideos } from '@/lib/db/schema';
import { DELETE as deleteVideo, PATCH as patchVideo } from '@/app/api/videos/[id]/route';
import { DELETE as deleteLook } from '@/app/api/looks/[id]/route';
import { GET as listLooks, POST as createLook } from '@/app/api/looks/route';
import { POST as generateVideo } from '@/app/api/videos/generate/route';
import { addCharacter, addLook, addVideo, params, request } from '../helpers/fixtures';

afterEach(() => vi.unstubAllGlobals());

describe('test database', () => {
    it('is a throwaway copy, not the real one', () => {
        expect(rawSqlite.name).toContain('mellowcake-test-');
    });

    it('is brought up to date by the start-up upgrade', () => {
        const columns = (table: string) => (rawSqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
        expect(columns('character_videos')).toEqual(expect.arrayContaining(['kind', 'look_id', 'enabled']));
        expect(columns('character_looks')).toEqual(expect.arrayContaining(['character_id', 'file_path']));
    });
});

describe('PATCH /api/videos/[id]', () => {
    it('switches a loop off and on', async () => {
        const character = await addCharacter();
        const video = await addVideo(character.id, { kind: 'idle' });
        expect(video.enabled).toBe(true);

        expect((await patchVideo(request('/api/videos/1', 'PATCH', { enabled: false }), params(video.id))).status).toBe(200);
        expect((await db.query.characterVideos.findFirst({ where: eq(characterVideos.id, video.id) }))?.enabled).toBe(false);
    });

    it('keeps one default cover per character', async () => {
        const character = await addCharacter();
        const a = await addVideo(character.id, { isDefault: true });
        const b = await addVideo(character.id);
        await patchVideo(request('/x', 'PATCH', { isDefault: true }), params(b.id));
        const rows = await db.query.characterVideos.findMany({ where: eq(characterVideos.characterId, character.id) });
        expect(rows.filter(r => r.isDefault).map(r => r.id)).toEqual([b.id]);
        expect(rows.find(r => r.id === a.id)?.isDefault).toBe(false);
    });

    it('answers 404 for a video that does not exist', async () => {
        expect((await patchVideo(request('/x', 'PATCH', { enabled: true }), params(999999))).status).toBe(404);
        expect((await deleteVideo(request('/x', 'DELETE'), params(999999))).status).toBe(404);
    });
});

describe('looks', () => {
    it('lists a character\'s looks and requires a character id', async () => {
        const character = await addCharacter();
        const look = await addLook(character.id, 'red dress');
        const res = await listLooks(request(`/api/looks?characterId=${character.id}`));
        expect((await res.json()).map((l: { id: number }) => l.id)).toEqual([look.id]);
        expect((await listLooks(request('/api/looks'))).status).toBe(400);
    });

    it('deleting a look also deletes the idle loops made from it, and nothing else', async () => {
        const character = await addCharacter();
        const look = await addLook(character.id);
        const other = await addLook(character.id);
        await addVideo(character.id, { kind: 'idle', lookId: look.id });
        const kept = await addVideo(character.id, { kind: 'idle', lookId: other.id });
        const cover = await addVideo(character.id);

        expect((await deleteLook(request('/x', 'DELETE'), params(look.id))).status).toBe(200);

        expect(await db.query.characterLooks.findFirst({ where: eq(characterLooks.id, look.id) })).toBeUndefined();
        const left = await db.query.characterVideos.findMany({ where: eq(characterVideos.characterId, character.id) });
        expect(left.map(v => v.id).sort()).toEqual([kept.id, cover.id].sort());
    });

    it('refuses to create a look for a character without an avatar', async () => {
        const character = await addCharacter('No avatar');
        const res = await createLook(request('/api/looks', 'POST', { characterId: character.id }));
        expect(res.status).toBe(404);
    });
});

describe('POST /api/videos/generate', () => {
    it('validates its input before contacting ComfyUI', async () => {
        const fetchSpy = vi.fn();
        vi.stubGlobal('fetch', fetchSpy);
        const character = await addCharacter();
        const otherCharacter = await addCharacter('Other');
        const foreignLook = await addLook(otherCharacter.id);

        expect((await generateVideo(request('/x', 'POST', {}))).status).toBe(400);
        expect((await generateVideo(request('/x', 'POST', { characterId: 999999 }))).status).toBe(404);
        // A look that belongs to another character must not be usable.
        expect((await generateVideo(request('/x', 'POST', { characterId: character.id, kind: 'idle', lookId: foreignLook.id }))).status).toBe(404);
        expect((await generateVideo(request('/x', 'POST', { characterId: character.id, kind: 'idle', extendId: 999999 }))).status).toBe(404);
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
