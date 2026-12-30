import { NextRequest, NextResponse } from 'next/server';
import { characterService } from '@/services/character-service';
import { reminderService } from '@/services/reminder-service';
import { MAX_REMINDER_TEXT, leadMinutes, parseSchedule, reminderText, withLead } from '@/lib/reminder-schedule';
import { Logger } from '@/lib/logger';

// GET /api/reminders?characterId=1  -> the character's ledger, its switch and the quiet hours
export async function GET(request: NextRequest) {
    try {
        const characterId = parseInt(request.nextUrl.searchParams.get('characterId') || '');
        const character = isNaN(characterId) ? null : await characterService.getById(characterId);
        if (!character) return new NextResponse('Character not found', { status: 404 });
        return NextResponse.json({
            reachOut: !!character.canReachOut,
            reminders: await reminderService.list(characterId),
            quietHours: await reminderService.quietHours(),
            defaultLead: await reminderService.defaultLead(),
        });
    } catch (error) {
        Logger.error('[Reminders API] GET failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

// POST /api/reminders  { characterId, personaId, text, kind, days, time, at, lead? }
export async function POST(request: NextRequest) {
    try {
        const body = await request.json();
        const characterId = Number(body.characterId);
        if (!Number.isInteger(characterId) || !(await characterService.getById(characterId))) return new NextResponse('Character not found', { status: 404 });
        const text = reminderText(body.text);
        if (!text) return new NextResponse(`Say what the reminder is for, in at most ${MAX_REMINDER_TEXT} characters.`, { status: 400 });
        const parsed = parseSchedule(body);
        if (typeof parsed === 'string') return new NextResponse(parsed, { status: 400 });
        // A one-off for which nothing was said goes out the usual time ahead.
        const schedule = parsed.kind === 'once' && leadMinutes(body.lead) === null ? withLead(parsed, await reminderService.defaultLead()) : parsed;
        const personaId = Number.isInteger(Number(body.personaId)) ? Number(body.personaId) : 0;
        await reminderService.create({ characterId, personaId, text, schedule });
        return NextResponse.json({ reminders: await reminderService.list(characterId) });
    } catch (error) {
        Logger.error('[Reminders API] POST failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
