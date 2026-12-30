import { NextRequest, NextResponse } from 'next/server';
import { reminderService } from '@/services/reminder-service';
import { validTime } from '@/lib/reminder-schedule';
import { Logger } from '@/lib/logger';

export async function GET() {
    return NextResponse.json(await reminderService.quietHours());
}

// PUT /api/reminders/quiet-hours  { enabled, start: "22:00", end: "07:00" }  (applies to every character)
export async function PUT(request: NextRequest) {
    try {
        const { enabled, start, end } = await request.json();
        if (typeof enabled !== 'boolean' || !validTime(start) || !validTime(end)) return new NextResponse('Give enabled, start and end (HH:MM).', { status: 400 });
        await reminderService.setQuietHours({ enabled, start, end });
        return NextResponse.json(await reminderService.quietHours());
    } catch (error) {
        Logger.error('[Reminders API] Quiet hours failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
