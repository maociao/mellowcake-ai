'use client';

import { useCallback, useEffect, useState } from 'react';

type Status = 'checking' | 'unsupported' | 'blocked' | 'off' | 'on';

function keyBytes(base64: string): Uint8Array<ArrayBuffer> {
    const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return null;
    return (await navigator.serviceWorker.getRegistration()) || null;
}

const save = (subscription: PushSubscription) =>
    fetch('/api/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subscription.toJSON()) });

/**
 * Notifications are switched on per device: the browser asks for permission once, and the
 * server remembers where to send. Used in the settings and above a character's reminders.
 */
export function NotificationSetup() {
    const [status, setStatus] = useState<Status>('checking');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');

    const check = useCallback(async () => {
        try {
            const reg = await registration();
            if (!reg) return setStatus('unsupported');
            if (Notification.permission === 'denied') return setStatus('blocked');
            const subscription = await reg.pushManager.getSubscription();
            if (!subscription || Notification.permission !== 'granted') return setStatus('off');
            // Tells the server again, in case it forgot this device (a restored database, say).
            const res = await save(subscription);
            setStatus(res.ok ? 'on' : 'off');
        } catch {
            setStatus('unsupported');
        }
    }, []);

    useEffect(() => { void check(); }, [check]);

    const enable = async () => {
        setBusy(true);
        setNote('');
        try {
            const reg = await registration();
            if (!reg) return setStatus('unsupported');
            if ((await Notification.requestPermission()) !== 'granted') return setStatus(Notification.permission === 'denied' ? 'blocked' : 'off');
            const { publicKey } = await (await fetch('/api/push')).json();
            const old = await reg.pushManager.getSubscription();
            if (old) await old.unsubscribe(); // it may belong to an earlier key
            const subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
            const res = await save(subscription);
            if (!res.ok) throw new Error(await res.text());
            setStatus('on');
        } catch (e) {
            setNote(e instanceof Error && e.message && e.message.length < 140 ? e.message : 'Notifications could not be switched on.');
        } finally {
            setBusy(false);
        }
    };

    const disable = async () => {
        setBusy(true);
        setNote('');
        try {
            const subscription = await (await registration())?.pushManager.getSubscription();
            if (subscription) {
                await fetch('/api/push', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: subscription.endpoint }) });
                await subscription.unsubscribe();
            }
            setStatus('off');
        } finally {
            setBusy(false);
        }
    };

    const test = async () => {
        setBusy(true);
        setNote('');
        try {
            const subscription = await (await registration())?.pushManager.getSubscription();
            const ask = () => fetch('/api/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: subscription!.endpoint }) });
            let res = subscription && await ask();
            // 400: the server no longer knows this device. Tell it again, then try once more.
            if (subscription && res?.status === 400 && (await save(subscription)).ok) res = await ask();
            setNote(res?.ok ? 'Sent. It should appear in a moment.' : (res && (await res.text()).slice(0, 140)) || 'The test could not be sent.');
        } catch {
            setNote('The test could not be sent.');
        } finally {
            setBusy(false);
        }
    };

    const button = 'px-3 py-1.5 rounded text-sm text-white disabled:opacity-50';
    return (
        <div className="bg-gray-700/60 rounded p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                    <div className="text-sm font-medium text-gray-200">Notifications on this device</div>
                    <div className="text-xs text-gray-400">
                        {status === 'checking' && 'Checking...'}
                        {status === 'on' && 'On. Messages a character sends on their own show up here.'}
                        {status === 'off' && 'Off. Each phone or browser is switched on separately.'}
                        {status === 'blocked' && 'Blocked in this browser. Allow notifications for this site in the browser settings, then come back.'}
                        {status === 'unsupported' && 'Not available in this browser. On a phone, open the app in Chrome.'}
                    </div>
                </div>
                <div className="flex gap-2">
                    {status === 'off' && <button type="button" disabled={busy} onClick={enable} className={`${button} bg-blue-600 hover:bg-blue-500`}>Turn on</button>}
                    {status === 'on' && <button type="button" disabled={busy} onClick={test} className={`${button} bg-gray-600 hover:bg-gray-500`}>Send a test</button>}
                    {status === 'on' && <button type="button" disabled={busy} onClick={disable} className={`${button} bg-gray-600 hover:bg-gray-500`}>Turn off</button>}
                </div>
            </div>
            {note && <p className="mt-2 text-xs text-gray-300" role="status">{note}</p>}
        </div>
    );
}
