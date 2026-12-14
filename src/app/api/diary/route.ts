import { NextRequest, NextResponse } from 'next/server';
import { diaryService } from '@/services/diary-service';
import { Logger } from '@/lib/logger';

// GET /api/diary?characterId=1[&personaId=2]
export async function GET(request: NextRequest) {
    try {
        const { searchParams } = new URL(request.url);
        const characterId = parseInt(searchParams.get('characterId') || '');
        if (!characterId) return new NextResponse('Missing characterId', { status: 400 });
        const personaParam = searchParams.get('personaId');
        const personaId = personaParam != null ? parseInt(personaParam) || 0 : null;

        return NextResponse.json(await diaryService.list(characterId, personaId));
    } catch (error) {
        Logger.error('[Diary API] GET failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
