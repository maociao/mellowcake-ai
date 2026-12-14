import { NextRequest, NextResponse } from 'next/server';
import { profileService } from '@/services/profile-service';
import { Logger } from '@/lib/logger';

// GET /api/profile?characterId=1&personaId=2
export async function GET(request: NextRequest) {
    try {
        const { searchParams } = new URL(request.url);
        const characterId = parseInt(searchParams.get('characterId') || '');
        const personaId = parseInt(searchParams.get('personaId') || '0') || 0;
        if (!characterId) return new NextResponse('Missing characterId', { status: 400 });

        const profile = await profileService.get(characterId, personaId);
        return NextResponse.json({ content: profile?.content || '', updatedAt: profile?.updatedAt || null });
    } catch (error) {
        Logger.error('[Profile API] GET failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

// PUT /api/profile  { characterId, personaId, content }
export async function PUT(request: NextRequest) {
    try {
        const { characterId, personaId, content } = await request.json();
        if (!characterId || typeof content !== 'string') return new NextResponse('Missing characterId or content', { status: 400 });

        const profile = await profileService.set(characterId, personaId || 0, content.trim());
        return NextResponse.json({ content: profile.content, updatedAt: profile.updatedAt });
    } catch (error) {
        Logger.error('[Profile API] PUT failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
