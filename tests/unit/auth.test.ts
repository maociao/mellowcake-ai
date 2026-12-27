import { describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { signToken, verifyToken } from '@/lib/auth';
import { middleware } from '@/middleware';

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

describe('middleware', () => {
    it('sends a visitor without a token to the login page', async () => {
        const res = await middleware(request('/chat/3'));
        expect(res.status).toBe(307);
        expect(res.headers.get('location')).toBe('http://app.test/login');
    });

    it('sends a visitor with a bad token to the login page', async () => {
        expect((await middleware(request('/api/chat', 'bad'))).headers.get('location')).toBe('http://app.test/login');
    });

    it('lets a signed-in visitor through', async () => {
        const res = await middleware(request('/chat/3', await signToken({ username: 'sam' })));
        expect(res.headers.get('location')).toBeNull();
        expect(res.headers.get('x-middleware-next')).toBe('1');
    });

    it('leaves the login page and auth routes open', async () => {
        for (const path of ['/login', '/api/auth/login']) {
            expect((await middleware(request(path))).headers.get('x-middleware-next')).toBe('1');
        }
    });
});
