import webpush from 'web-push';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { pushSubscriptions } from '@/lib/db/schema';
import { getSetting, setSetting } from '@/lib/app-settings';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';

export type PushPayload = {
    title: string;
    body: string;
    /** Page to open when the notification is tapped. */
    url: string;
    /** Notifications with the same tag replace each other. */
    tag?: string;
    /** Set for a reminder: the notification gets a Done button. */
    runId?: number;
    /** The chat the message is in, so an open page can switch to it. */
    sessionId?: number;
};

type Keys = { publicKey: string; privateKey: string };

/**
 * The server only ever posts to the push services browsers actually use. The address comes
 * from the client, so without this list a signed-in page could make the server call any URL.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/];

export function allowedEndpoint(endpoint: unknown): endpoint is string {
    if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
    try {
        const url = new URL(endpoint);
        return url.protocol === 'https:' && !url.username && PUSH_HOSTS.some(host => host.test(url.hostname));
    } catch {
        return false;
    }
}

/**
 * A push service can answer "no such subscription" for a few seconds after the browser created
 * it. A device that has only just signed up is therefore kept, and tried again next time.
 */
const NEW_FOR_MS = 10 * 60 * 1000;

function isNew(createdAt: string | null): boolean {
    if (!createdAt) return false;
    // SQLite's CURRENT_TIMESTAMP is UTC without a zone marker.
    const made = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(createdAt) ? createdAt : `${createdAt.replace(' ', 'T')}Z`).getTime();
    return !isNaN(made) && Date.now() - made < NEW_FOR_MS;
}

/** The signing keys are made once, on first use, and kept in the database. */
async function keys(): Promise<Keys> {
    const saved = await getSetting<Keys | null>('push_keys', null);
    if (saved?.publicKey && saved.privateKey) return saved;
    const made = webpush.generateVAPIDKeys();
    await setSetting('push_keys', made);
    Logger.info('[Push] Created the signing keys for notifications');
    return made;
}

export const pushService = {
    async publicKey(): Promise<string> {
        return (await keys()).publicKey;
    },

    async isSubscribed(endpoint: string): Promise<boolean> {
        return (await db.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint))).length > 0;
    },

    async count(): Promise<number> {
        return (await db.select({ id: pushSubscriptions.id }).from(pushSubscriptions)).length;
    },

    async subscribe(endpoint: string, p256dh: string, auth: string, label: string | null) {
        await db.insert(pushSubscriptions).values({ endpoint, p256dh, auth, label })
            .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { p256dh, auth, label } });
    },

    async unsubscribe(endpoint: string) {
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
    },

    /** Sends to every device, or to one. A device whose subscription has ended is forgotten. */
    async send(payload: PushPayload, onlyEndpoint?: string): Promise<{ sent: number; failed: number }> {
        const all = await db.select().from(pushSubscriptions);
        const targets = onlyEndpoint ? all.filter(sub => sub.endpoint === onlyEndpoint) : all;
        if (targets.length === 0) return { sent: 0, failed: 0 };
        const { publicKey, privateKey } = await keys();
        const body = JSON.stringify(payload);
        let sent = 0;
        let failed = 0;
        await Promise.all(targets.map(async sub => {
            if (!allowedEndpoint(sub.endpoint)) return;
            try {
                await webpush.sendNotification(
                    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                    body,
                    { vapidDetails: { subject: CONFIG.PUSH_CONTACT, publicKey, privateKey }, TTL: 6 * 60 * 60, urgency: 'high', timeout: 15000 },
                );
                sent++;
            } catch (error) {
                failed++;
                const status = (error as { statusCode?: number }).statusCode;
                if ((status === 404 || status === 410) && !isNew(sub.createdAt)) {
                    await this.unsubscribe(sub.endpoint);
                    Logger.info(`[Push] Removed a device whose subscription has ended (${status})`);
                } else {
                    Logger.warn(`[Push] Could not notify a device (${status ?? (error as Error).message})`);
                }
            }
        }));
        return { sent, failed };
    },
};
