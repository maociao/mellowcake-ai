import { NextRequest, NextResponse } from 'next/server';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { MeetingError, meetingService } from '@/services/meeting-service';

export async function GET() {
    try {
        return NextResponse.json({ meetings: await meetingService.list(), lastPersonaId: await meetingService.lastPersonaId(), webSearchAvailable: CONFIG.WEB_SEARCH });
    } catch (error) {
        Logger.error('[Meetings API] Could not list meetings:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') return new NextResponse('Invalid request', { status: 400 });
        const session = await meetingService.create(body);
        return NextResponse.json(session, { status: 201 });
    } catch (error) {
        if (error instanceof MeetingError) return new NextResponse(error.message, { status: error.status });
        Logger.error('[Meetings API] Could not create a meeting:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
