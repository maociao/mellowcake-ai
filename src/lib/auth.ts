import { SignJWT, jwtVerify } from 'jose';

const PLACEHOLDER_SECRETS = new Set(['default-secret-key-change-me', 'your-secure-random-secret-key']);

/**
 * The signing key from AUTH_SECRET. There is deliberately no built-in fallback: with a secret
 * that is published in the source code, anyone could sign their own login token.
 */
function signingKey(): Uint8Array | null {
    const secret = process.env.AUTH_SECRET || '';
    if (secret.length < 16 || PLACEHOLDER_SECRETS.has(secret)) return null;
    return new TextEncoder().encode(secret);
}

export function authConfigured(): boolean {
    return signingKey() !== null;
}

export async function signToken(payload: any) {
    const key = signingKey();
    if (!key) throw new Error('AUTH_SECRET is not set to a real secret (at least 16 characters)');
    return await new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('30d') // Long expiration for PWA convenience
        .sign(key);
}

export async function verifyToken(token: string) {
    const key = signingKey();
    if (!key) return null;
    try {
        const { payload } = await jwtVerify(token, key, {
            algorithms: ['HS256'],
        });
        return payload;
    } catch {
        return null;
    }
}
