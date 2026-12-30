import { db } from '@/lib/db';
import { settings } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

/** Small server-side settings, stored as JSON under a key. */
export async function getSetting<T>(key: string, fallback: T): Promise<T> {
    const row = (await db.select().from(settings).where(eq(settings.key, key)))[0];
    if (!row) return fallback;
    try {
        return JSON.parse(row.value) as T;
    } catch {
        return fallback;
    }
}

export async function setSetting(key: string, value: unknown): Promise<void> {
    const json = JSON.stringify(value);
    await db.insert(settings).values({ key, value: json }).onConflictDoUpdate({ target: settings.key, set: { value: json } });
}
