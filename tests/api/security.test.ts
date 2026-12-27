import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as serveVideo } from '@/app/videos/[filename]/route';
import { GET as serveAvatar } from '@/app/api/avatars/[filename]/route';
import { GET as serveVoice } from '@/app/voices/[filename]/route';
import { POST as createCharacter } from '@/app/api/characters/route';
import { POST as uploadVoice } from '@/app/api/characters/[id]/voice/route';
import { POST as login } from '@/app/api/auth/login/route';
import { addCharacter, params, request } from '../helpers/fixtures';

const file = (filename: string) => ({ params: Promise.resolve({ filename }) });
const TRAVERSALS = ['../../package.json', 'x.png/../../../package.json', '..', '..\\..\\package.json', '/etc/passwd'];

describe('file routes never leave their folder', () => {
    it.each(TRAVERSALS)('video route refuses %j', async name => {
        const res = await serveVideo(request('/videos/x'), file(name));
        expect(res.status).toBe(404);
    });
    it.each(TRAVERSALS)('avatar route refuses %j', async name => {
        expect((await serveAvatar(request('/api/avatars/x'), file(name))).status).toBe(400);
    });
    it.each(TRAVERSALS)('voice route refuses %j', async name => {
        expect((await serveVoice(request('/voices/x'), file(name))).status).toBe(400);
    });

    it('video route rejects a byte range outside the file', async () => {
        const dir = path.join(process.cwd(), 'public', 'videos');
        const name = `__test_range_${Date.now()}.mp4`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), Buffer.alloc(100));
        try {
            const req = new Request('http://app.test/videos/x', { headers: { range: 'bytes=500-900' } });
            expect((await serveVideo(req as never, file(name))).status).toBe(416);
            const ok = new Request('http://app.test/videos/x', { headers: { range: 'bytes=0-9' } });
            const res = await serveVideo(ok as never, file(name));
            expect(res.status).toBe(206);
            expect(res.headers.get('content-length')).toBe('10');
            expect((await res.arrayBuffer()).byteLength).toBe(10); // read it before the file is removed
        } finally {
            fs.rmSync(path.join(dir, name), { force: true });
        }
    });
});

describe('request values cannot name files outside the upload folders', () => {
    it('creating a character with a crafted avatar path is refused', async () => {
        const res = await createCharacter(request('/api/characters', 'POST', {
            name: 'Mallory', avatarPath: '/api/avatars/upload_/../../../package.json',
        }));
        expect(res.status).toBe(400);
    });

    it('a voice upload with a path in its file name is stored under voices/ with a cleaned name', async () => {
        const character = await addCharacter();
        const form = new FormData();
        form.append('file', new File([Buffer.from('RIFF')], '../../public/evil.wav', { type: 'audio/wav' }));
        const req = new Request('http://app.test/x', { method: 'POST', body: form });
        const res = await uploadVoice(req as never, params(character.id));
        const { path: stored } = await res.json();
        const name = stored.replace('/api/voices/', '');
        try {
            expect(name).toMatch(new RegExp(`^${character.id}_\\d+_evil\\.wav$`));
            expect(fs.existsSync(path.join(process.cwd(), 'voices', name))).toBe(true);
            expect(fs.existsSync(path.join(process.cwd(), 'public', 'evil.wav'))).toBe(false);
        } finally {
            fs.rmSync(path.join(process.cwd(), 'voices', name), { force: true });
        }
    });
});

describe('login', () => {
    const saved = { ...process.env };
    const attempt = (username: unknown, password: unknown, address: string) =>
        login(new Request('http://app.test/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': address },
            body: JSON.stringify({ username, password }),
        }) as never);

    beforeEach(() => {
        process.env.BASIC_AUTH_USER = 'sam';
        process.env.BASIC_AUTH_PASS = 'correct horse battery';
    });
    afterEach(() => { process.env = { ...saved }; });
    afterAll(() => { process.env = saved; });

    it('accepts the right credentials and sets an http-only cookie', async () => {
        const res = await attempt('sam', 'correct horse battery', '10.0.0.1');
        expect(res.status).toBe(200);
        expect(res.headers.get('set-cookie')).toMatch(/auth_token=.+HttpOnly.+SameSite=strict/i);
    });

    it('rejects wrong or malformed credentials', async () => {
        expect((await attempt('sam', 'wrong', '10.0.0.2')).status).toBe(401);
        expect((await attempt('other', 'correct horse battery', '10.0.0.2')).status).toBe(401);
        expect((await attempt({ $ne: '' }, ['x'], '10.0.0.2')).status).toBe(401);
    });

    it('has no built-in account when the settings are missing', async () => {
        delete process.env.BASIC_AUTH_USER;
        delete process.env.BASIC_AUTH_PASS;
        expect((await attempt('admin', 'password', '10.0.0.3')).status).toBe(503);
    });

    it('locks an address out after repeated failures, without affecting others', async () => {
        for (let i = 0; i < 8; i++) expect((await attempt('sam', 'guess', '10.0.0.4')).status).toBe(401);
        expect((await attempt('sam', 'guess', '10.0.0.4')).status).toBe(429);
        expect((await attempt('sam', 'correct horse battery', '10.0.0.4')).status).toBe(429);
        expect((await attempt('sam', 'correct horse battery', '10.0.0.5')).status).toBe(200);
    });
});
