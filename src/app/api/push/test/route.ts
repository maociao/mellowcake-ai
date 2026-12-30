import { NextRequest, NextResponse } from 'next/server';
import { pushService } from '@/services/push-service';
import { Logger } from '@/lib/logger';

// POST /api/push/test  { endpoint }  -> sends a test notification to that one device
export async function POST(request: NextRequest) {
    try {
        const { endpoint } = await request.json();
        if (typeof endpoint !== 'string' || !(await pushService.isSubscribed(endpoint))) return new NextResponse('This device is not set up for notifications.', { status: 400 });
        const payload = { title: 'Mellowcake', body: 'Notifications are working on this device.', url: '/', tag: 'test' };
        let result = await pushService.send(payload, endpoint);
        // A subscription made seconds ago may not be known to the push service yet.
        for (let attempt = 0; attempt < 2 && result.sent === 0; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 2500));
            result = await pushService.send(payload, endpoint);
        }
        if (result.sent === 0) return new NextResponse('The push service did not accept the notification. Wait a minute and try again.', { status: 502 });
        return NextResponse.json(result);
    } catch (error) {
        Logger.error('[Push API] Test failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
