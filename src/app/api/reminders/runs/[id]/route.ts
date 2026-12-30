import { NextRequest, NextResponse } from 'next/server';
import { reminderService } from '@/services/reminder-service';
import { Logger } from '@/lib/logger';

// POST /api/reminders/runs/12  { done?: boolean }  -> marks one sent reminder as done (the default) or not
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });
        // The Done button on a notification sends no body.
        const body = await request.json().catch(() => ({}));
        const run = await reminderService.markDone(id, body?.done !== false);
        if (!run) return new NextResponse('Not found', { status: 404 });
        return NextResponse.json({ runId: run.id, doneAt: run.doneAt });
    } catch (error) {
        Logger.error('[Reminders API] Marking done failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
