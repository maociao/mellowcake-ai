import { describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { signToken, verifyToken } from '@/lib/auth';
import { config, middleware } from '@/middleware';

const request = (path: string, token?: string) =>
    new NextRequest(`http://app.test${path}`, token ? { headers: { cookie: `auth_token=${token}` } } : undefined);

describe('tokens', () => {
    it('verifies a token it signed', async () => {
        const payload = await verifyToken(await signToken({ username: 'sam' }));
        expect(payload?.username).toBe('sam');
    });

    it('rejects a token signed with another secret', async () => {
        const forged = await new SignJWT({ username: 'sam' })
            .setProtectedHeader({ alg: 'HS256' })
            .sign(new TextEncoder().encode('some-other-secret'));
        expect(await verifyToken(forged)).toBeNull();
    });

    it('rejects an expired token, an unsigned token and rubbish', async () => {
        const expired = await new SignJWT({ username: 'sam' })
            .setProtectedHeader({ alg: 'HS256' })
            .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
            .sign(new TextEncoder().encode(process.env.AUTH_SECRET!));
        const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const unsigned = `${b64({ alg: 'none' })}.${b64({ username: 'sam' })}.`;
        expect(await verifyToken(expired)).toBeNull();
        expect(await verifyToken(unsigned)).toBeNull();
        expect(await verifyToken('not-a-token')).toBeNull();
    });
});

describe('tokens without a real secret', () => {
    it('refuses to sign or accept tokens when AUTH_SECRET is missing or a published placeholder', async () => {
        const real = process.env.AUTH_SECRET;
        const forgedWithOldDefault = await new SignJWT({ username: 'sam' })
            .setProtectedHeader({ alg: 'HS256' })
            .sign(new TextEncoder().encode('default-secret-key-change-me'));
        try {
            for (const secret of ['', 'short', 'default-secret-key-change-me', 'your-secure-random-secret-key']) {
                process.env.AUTH_SECRET = secret;
                expect(await verifyToken(forgedWithOldDefault)).toBeNull();
                await expect(signToken({ username: 'sam' })).rejects.toThrow('AUTH_SECRET');
            }
        } finally {
            process.env.AUTH_SECRET = real;
        }
    });
});

describe('middleware', () => {
    const open = async (path: string) => (await middleware(request(path))).headers.get('x-middleware-next') === '1';

    it('sends a visitor without a token to the login page', async () => {
        const res = await middleware(request('/chat/3'));
        expect(res.status).toBe(307);
        expect(res.headers.get('location')).toBe('http://app.test/login');
    });

    it('answers 401 to API calls without a valid token', async () => {
        expect((await middleware(request('/api/chats'))).status).toBe(401);
        expect((await middleware(request('/api/chat', 'bad'))).status).toBe(401);
    });

    it('lets a signed-in visitor through', async () => {
        const res = await middleware(request('/chat/3', await signToken({ username: 'sam' })));
        expect(res.headers.get('location')).toBeNull();
        expect(res.headers.get('x-middleware-next')).toBe('1');
    });

    it('leaves only the login page, the auth routes and the app shell files open', async () => {
        for (const path of ['/login', '/api/auth/login', '/api/auth/logout', '/manifest.json', '/sw.js', '/favicon.ico', '/workbox-f1770938.js', '/icons/icon-192x192.png']) {
            expect(await open(path), path).toBe(true);
        }
    });

    // Regression: the old matcher skipped the login check for any path containing these extensions
    // and for whole API areas, and a crafted video path read files outside public/videos.
    it.each([
        '/api/chats/232.png',
        '/api/lorebooks/1.png',
        '/api/messages/1.mp4',
        '/api/characters',
        '/api/characters/4',
        '/api/characters/import',
        '/api/voices',
        '/api/performance/logs',
        '/performance',
        '/videos/x.png%2F..%2F..%2F..%2F.env.local',
        '/videos/clip.mp4',
        '/voices/sample.wav',
        '/characters/Leigh.png',
        '/api/avatars/look.png',
        '/_next/image',
        '/api/auth/loginx',
        '/login/extra',
        '/icons/..%2F..%2Fmellowcake.db',
        '/workbox-x.js/../api/chats',
    ])('requires a login for %s', async path => {
        expect(await open(path)).toBe(false);
    });

    it('only skips Next build assets in its matcher', () => {
        expect(config.matcher).toEqual(['/((?!_next/static/).*)']);
    });
});
