import { NextRequest, NextResponse } from 'next/server';
import { memoryService, validMemoryRef } from '@/services/memory-service';
import { Logger } from '@/lib/logger';

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params; // ID is now string (UUID)
        const searchParams = request.nextUrl.searchParams;
        const characterId = searchParams.get('characterId');

        if (!characterId) {
            return new NextResponse('Missing characterId', { status: 400 });
        }

        const character = /^\d+$/.test(characterId) ? parseInt(characterId, 10) : 0;
        if (!Number.isInteger(character) || character <= 0 || !validMemoryRef(id)) {
            return new NextResponse('Bad id', { status: 400 });
        }
        // mode=fact takes one memory out of use (it can be put back); the default deletes the whole document.
        if (searchParams.get('mode') === 'fact') {
            const ok = await memoryService.setMemoryRemoved(character, id, true);
            return ok ? new NextResponse(null, { status: 204 }) : new NextResponse('This memory service cannot remove single memories', { status: 502 });
        }
        // Deleting a whole document cannot be undone, so it has to be asked for by name.
        if (searchParams.get('mode') !== 'document') return new NextResponse('mode must be fact or document', { status: 400 });
        // The request names the memories the user was shown. If the document holds anything else
        // by now (another device, a retried retain), nothing is deleted and the editor asks again.
        const body = await request.json().catch(() => null);
        const shown: unknown = body?.ids;
        if (!Array.isArray(shown) || !shown.every(item => typeof item === 'string')) {
            return new NextResponse('ids of the memories shown are required', { status: 400 });
        }
        const group = await memoryService.groupOf(character, id);
        const held = new Set(group.memories.map(memory => memory.id));
        if (!group.complete || held.size !== new Set(shown).size || !shown.every(item => held.has(item))) {
            return new NextResponse('The memories of this group have changed', { status: 409 });
        }
        await memoryService.deleteMemory(character, id);
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        Logger.error('Error deleting memory:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const body = await request.json();
        const { content, keywords } = body;

        // Putting back a memory that was removed with mode=fact.
        if (body.restore === true) {
            const character = typeof body.characterId === 'number' ? body.characterId : 0;
            if (!Number.isInteger(character) || character <= 0 || !validMemoryRef(id)) return new NextResponse('Bad id', { status: 400 });
            const ok = await memoryService.setMemoryRemoved(character, id, false);
            return ok ? NextResponse.json({ restored: true }) : new NextResponse('Could not restore the memory', { status: 502 });
        }

        const [updated] = await memoryService.updateMemory(id, content, keywords);
        return NextResponse.json(updated);
    } catch (error) {
        Logger.error('Error updating memory:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
