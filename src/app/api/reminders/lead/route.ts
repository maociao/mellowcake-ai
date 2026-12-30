import { NextRequest, NextResponse } from 'next/server';
import { reminderService } from '@/services/reminder-service';
import { MAX_LEAD_MINUTES, leadMinutes } from '@/lib/reminder-schedule';
import { Logger } from '@/lib/logger';

// PUT /api/reminders/lead  { minutes }  How long before its time a new one-off reminder goes out (every character).
export async function PUT(request: NextRequest) {
    try {
        const minutes = leadMinutes((await request.json()).minutes);
        if (minutes === null) return new NextResponse(`Give minutes (0 to ${MAX_LEAD_MINUTES}).`, { status: 400 });
        await reminderService.setDefaultLead(minutes);
        return NextResponse.json({ defaultLead: await reminderService.defaultLead() });
    } catch (error) {
        Logger.error('[Reminders API] Lead time failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
