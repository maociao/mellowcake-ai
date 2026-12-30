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
        const updatedSession = await chatService.updateSession(id, body);
        return NextResponse.json(updatedSession);
    } catch (error) {
        Logger.error('Error updating session:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
