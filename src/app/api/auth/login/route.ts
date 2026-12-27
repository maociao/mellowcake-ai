import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authConfigured, signToken } from '@/lib/auth';
import { Logger } from '@/lib/logger';

const MAX_FAILURES = 8;
const WINDOW_MS = 15 * 60 * 1000;
/** Failed attempts per client address. In memory: a restart clears it, which is fine for one server. */
const failures = new Map<string, { count: number; first: number }>();

function clientAddress(request: NextRequest): string {
    return request.headers.get('cf-connecting-ip')
        || request.headers.get('x-forwarded-for')?.split(',')[0].trim()
        || 'local';
}

function blocked(address: string, now: number): boolean {
    const entry = failures.get(address);
    if (!entry) return false;
    if (now - entry.first > WINDOW_MS) {
        failures.delete(address);
        return false;
    }
    return entry.count >= MAX_FAILURES;
}

function recordFailure(address: string, now: number) {
    const entry = failures.get(address);
    if (!entry || now - entry.first > WINDOW_MS) failures.set(address, { count: 1, first: now });
    else entry.count += 1;
    if (failures.size > 10000) failures.clear(); // never let a flood of addresses grow this without limit
}

/** Compares without leaking, through timing, how much of the value matched. */
function same(given: unknown, expected: string): boolean {
    if (typeof given !== 'string') return false;
    // Fixed-size buffers, so the comparison takes the same time whatever was typed.
    const a = Buffer.alloc(512);
    const b = Buffer.alloc(512);
    a.write(given);
    b.write(expected);
    return timingSafeEqual(a, b) && Buffer.byteLength(given) === Buffer.byteLength(expected);
}

export async function POST(request: NextRequest) {
    try {
        const validUser = process.env.BASIC_AUTH_USER || '';
        const validPass = process.env.BASIC_AUTH_PASS || '';
        // No built-in account: without these settings nobody can sign in, rather than admin/password.
        if (!validUser || !validPass || !authConfigured()) {
            Logger.error('[Auth] Login refused: BASIC_AUTH_USER, BASIC_AUTH_PASS and AUTH_SECRET must be set in .env.local');
            return NextResponse.json({ success: false, message: 'Login is not configured on the server' }, { status: 503 });
        }

        const address = clientAddress(request);
        const now = Date.now();
        if (blocked(address, now)) {
            return NextResponse.json({ success: false, message: 'Too many attempts. Try again in a few minutes.' }, { status: 429 });
        }

        const { username, password } = await request.json();
        // Evaluate both so a wrong user name takes as long as a wrong password.
        const userOk = same(username, validUser);
        const passOk = same(password, validPass);

        if (userOk && passOk) {
            failures.delete(address);
            const token = await signToken({ username });
            const response = NextResponse.json({ success: true });
            response.cookies.set('auth_token', token, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'strict',
                maxAge: 60 * 60 * 24 * 30, // 30 days
                path: '/',
            });
            return response;
        }

        recordFailure(address, now);
        Logger.warn(`[Auth] Failed login from ${address}`);
        return NextResponse.json({ success: false, message: 'Invalid credentials' }, { status: 401 });
    } catch {
        return NextResponse.json({ success: false, message: 'Internal error' }, { status: 500 });
    }
}
