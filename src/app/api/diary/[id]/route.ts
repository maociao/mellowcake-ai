import { NextRequest, NextResponse } from 'next/server';
import { diaryService } from '@/services/diary-service';
import { Logger } from '@/lib/logger';

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const id = parseInt((await params).id);
        const { content } = await request.json();
        if (!id || typeof content !== 'string' || !content.trim()) return new NextResponse('Missing id or content', { status: 400 });
        const entry = await diaryService.update(id, content.trim());
        if (!entry) return new NextResponse('Not found', { status: 404 });
        return NextResponse.json(entry);
    } catch (error) {
        Logger.error('[Diary API] PUT failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const id = parseInt((await params).id);
        if (!id) return new NextResponse('Missing id', { status: 400 });
        await diaryService.remove(id);
        return NextResponse.json({ success: true });
    } catch (error) {
        Logger.error('[Diary API] DELETE failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
