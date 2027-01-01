import { NextRequest, NextResponse } from 'next/server';
import { Logger } from '@/lib/logger';
import { chatService } from '@/services/chat-service';
import { MeetingError, meetingService } from '@/services/meeting-service';

type Context = { params: Promise<{ id: string }> };
const idOf = async (context: Context) => {
    const id = Number((await context.params).id);
    return Number.isInteger(id) && id > 0 ? id : null;
};

export async function GET(_request: NextRequest, context: Context) {
    try {
        const id = await idOf(context);
        const view = id ? await meetingService.view(id) : null;
        if (!view) return new NextResponse('Meeting not found', { status: 404 });
        return NextResponse.json(view);
    } catch (error) {
        Logger.error('[Meetings API] Could not load a meeting:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function PATCH(request: NextRequest, context: Context) {
    try {
        const id = await idOf(context);
        const body = await request.json().catch(() => null);
        if (!id || !body || typeof body !== 'object') return new NextResponse('Invalid request', { status: 400 });
        const session = await meetingService.update(id, body);
        if (!session) return new NextResponse('Meeting not found', { status: 404 });
        return NextResponse.json(session);
    } catch (error) {
        if (error instanceof MeetingError) return new NextResponse(error.message, { status: error.status });
        Logger.error('[Meetings API] Could not update a meeting:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function DELETE(_request: NextRequest, context: Context) {
    try {
        const id = await idOf(context);
        // Only a meeting: this address must not be a second way to delete an ordinary chat.
        if (!id || !(await meetingService.get(id))) return new NextResponse('Meeting not found', { status: 404 });
        await chatService.deleteSession(id);
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        Logger.error('[Meetings API] Could not delete a meeting:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
