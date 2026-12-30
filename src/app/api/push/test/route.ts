import { NextRequest, NextResponse } from 'next/server';
import { pushService } from '@/services/push-service';
import { Logger } from '@/lib/logger';

// POST /api/push/test  { endpoint }  -> sends a test notification to that one device
export async function POST(request: NextRequest) {
    try {
        const { endpoint } = await request.json();
        if (typeof endpoint !== 'string' || !(await pushService.isSubscribed(endpoint))) return new NextResponse('This device is not set up for notifications.', { status: 400 });
        const result = await pushService.send({ title: 'Mellowcake', body: 'Notifications are working on this device.', url: '/', tag: 'test' }, endpoint);
        if (result.sent === 0) return new NextResponse('The push service did not accept the notification.', { status: 502 });
        return NextResponse.json(result);
    } catch (error) {
        Logger.error('[Push API] Test failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
