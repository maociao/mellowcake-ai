import { NextRequest, NextResponse } from 'next/server';
import { allowedEndpoint, pushService } from '@/services/push-service';
import { Logger } from '@/lib/logger';

// GET /api/push  -> the key a browser needs to subscribe, and how many devices have
export async function GET() {
    try {
        return NextResponse.json({ publicKey: await pushService.publicKey(), devices: await pushService.count() });
    } catch (error) {
        Logger.error('[Push API] GET failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

// POST /api/push  { endpoint, keys: { p256dh, auth } }  -> this device wants notifications
export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const { endpoint, keys } = body || {};
        const short = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{10,200}=*$/.test(value);
        if (!allowedEndpoint(endpoint) || !short(keys?.p256dh) || !short(keys?.auth)) return new NextResponse('Not a push subscription this server can use.', { status: 400 });
        const label = (request.headers.get('user-agent') || '').slice(0, 200) || null;
        await pushService.subscribe(endpoint, keys.p256dh, keys.auth, label);
        return NextResponse.json({ subscribed: true, devices: await pushService.count() });
    } catch (error) {
        Logger.error('[Push API] POST failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

// DELETE /api/push  { endpoint }
export async function DELETE(request: NextRequest) {
    try {
        const { endpoint } = await request.json();
        if (typeof endpoint !== 'string') return new NextResponse('Missing endpoint', { status: 400 });
        await pushService.unsubscribe(endpoint);
        return NextResponse.json({ subscribed: false, devices: await pushService.count() });
    } catch (error) {
        Logger.error('[Push API] DELETE failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
