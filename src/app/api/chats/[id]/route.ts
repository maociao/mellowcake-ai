import { NextRequest, NextResponse } from 'next/server';
import { chatService } from '@/services/chat-service';
import { Logger } from '@/lib/logger';
import { reminderService } from '@/services/reminder-service';

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });

        const session = await chatService.getSessionById(id);
        if (!session) return new NextResponse('Session not found', { status: 404 });

        const messages = await chatService.getMessages(id);

        // Which of the messages are reminders, and whether each was marked done.
        return NextResponse.json({ session, messages, reminderRuns: await reminderService.runsForSession(id), reminderNotes: await reminderService.notesForSession(id) });
    } catch (error) {
        Logger.error('Error fetching chat:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function DELETE(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });

        await chatService.deleteSession(id);
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        Logger.error('Error deleting session:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function PATCH(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });

        const body = await request.json();
        // Only what the chat page changes. What kind of session it is, and who is in it, is not among them.
        const session = await chatService.getSessionById(id);
        if (!session) return new NextResponse('Session not found', { status: 404 });
        if (session.kind !== 'chat') return new NextResponse('That is a meeting; change it on its own page', { status: 400 });
        const changes: Parameters<typeof chatService.updateSession>[1] = {};
        for (const key of ['name', 'personaId', 'lorebooks', 'responseStyle', 'shortTemperature', 'longTemperature', 'autoplay'] as const) {
            if (body && body[key] !== undefined) (changes as Record<string, unknown>)[key] = body[key];
        }
        const updatedSession = await chatService.updateSession(id, changes);
        return NextResponse.json(updatedSession);
    } catch (error) {
        Logger.error('Error updating session:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
