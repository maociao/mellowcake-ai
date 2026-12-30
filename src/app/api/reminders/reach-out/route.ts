import { NextRequest, NextResponse } from 'next/server';
import { characterService } from '@/services/character-service';
import { reminderService } from '@/services/reminder-service';
import { Logger } from '@/lib/logger';

// PUT /api/reminders/reach-out  { characterId, on }  -> may this character write unprompted?
export async function PUT(request: NextRequest) {
    try {
        const { characterId, on } = await request.json();
        if (!Number.isInteger(characterId) || typeof on !== 'boolean') return new NextResponse('Missing characterId or on', { status: 400 });
        if (!(await characterService.getById(characterId))) return new NextResponse('Character not found', { status: 404 });
        await reminderService.setReachOut(characterId, on);
        return NextResponse.json({ reachOut: on, reminders: await reminderService.list(characterId) });
    } catch (error) {
        Logger.error('[Reminders API] Reach-out switch failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
