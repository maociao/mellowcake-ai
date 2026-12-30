import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { verifyToken } from '@/lib/auth';

/**
 * Everything needs a valid login except the short list below. The list is matched exactly on
 * purpose: an earlier version skipped the check for any path that merely contained ".png",
 * ".mp4" and similar, which let "/api/chats/1.png" and crafted file paths through without a login.
 */
const PUBLIC_PATHS = new Set(['/login', '/api/auth/login', '/api/auth/logout', '/favicon.ico', '/manifest.json', '/sw.js', '/push-sw.js']);
const PUBLIC_PATTERNS = [
    /^\/workbox-[a-z0-9]+\.js$/, // service worker runtime written by next-pwa
    /^\/icons\/[a-zA-Z0-9._-]+$/, // app icons named in the manifest
];

export function isPublicPath(pathname: string): boolean {
    return PUBLIC_PATHS.has(pathname) || PUBLIC_PATTERNS.some(pattern => pattern.test(pathname));
}

export async function middleware(req: NextRequest) {
    const { pathname } = req.nextUrl;
    if (isPublicPath(pathname)) return NextResponse.next();

    const token = req.cookies.get('auth_token')?.value;
    if (token && (await verifyToken(token))) return NextResponse.next();

    // Scripts get a plain 401; a person in a browser is sent to the login page.
    if (pathname.startsWith('/api/')) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
    return NextResponse.redirect(new URL('/login', req.url));
}

export const config = {
    // Only Next's own build assets skip the middleware. They hold no user data, and the login page needs them.
    matcher: ['/((?!_next/static/).*)'],
};
