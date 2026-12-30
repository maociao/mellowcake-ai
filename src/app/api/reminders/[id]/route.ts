import { NextRequest, NextResponse } from 'next/server';
import { reminderService } from '@/services/reminder-service';
import { MAX_REMINDER_TEXT, parseSchedule, reminderText } from '@/lib/reminder-schedule';
import { Logger } from '@/lib/logger';

type Context = { params: Promise<{ id: string }> };

// PUT /api/reminders/5  { text?, personaId?, enabled?, kind+days+time | kind+at }
export async function PUT(request: NextRequest, { params }: Context) {
    try {
        const id = parseInt((await params).id);
        const row = isNaN(id) ? null : await reminderService.get(id);
        if (!row) return new NextResponse('Reminder not found', { status: 404 });
        const body = await request.json();

        const changes: Parameters<typeof reminderService.update>[1] = {};
        if (body.text !== undefined) {
            const text = reminderText(body.text);
            if (!text) return new NextResponse(`Say what the reminder is for, in at most ${MAX_REMINDER_TEXT} characters.`, { status: 400 });
            changes.text = text;
        }
        if (body.kind !== undefined) {
            const schedule = parseSchedule(body);
            if (typeof schedule === 'string') return new NextResponse(schedule, { status: 400 });
            changes.schedule = schedule;
        }
        if (typeof body.enabled === 'boolean') changes.enabled = body.enabled;
        if (Number.isInteger(body.personaId)) changes.personaId = body.personaId;

        await reminderService.update(id, changes);
        return NextResponse.json({ reminders: await reminderService.list(row.characterId) });
    } catch (error) {
        Logger.error('[Reminders API] PUT failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function DELETE(_request: NextRequest, { params }: Context) {
    try {
        const id = parseInt((await params).id);
        const row = isNaN(id) ? null : await reminderService.get(id);
        if (!row) return new NextResponse('Reminder not found', { status: 404 });
        await reminderService.remove(id);
        return NextResponse.json({ reminders: await reminderService.list(row.characterId) });
    } catch (error) {
        Logger.error('[Reminders API] DELETE failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
