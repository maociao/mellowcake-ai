import { NextRequest, NextResponse } from 'next/server';
import { characterService } from '@/services/character-service';
import { adoptAvatar } from '@/lib/avatar-files';
import { Logger } from '@/lib/logger';
import { memoryService } from '@/services/memory-service';

type BankDetails = { name: string; personality: string; description: string } | null | undefined;

/** Setting up the memory bank runs the helper model, so only do it when what it is built from changed. */
function bankDetailsChanged(before: BankDetails, after: BankDetails) {
    return !before || !after
        || before.name !== after.name
        || before.personality !== after.personality
        || before.description !== after.description;
}

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });

        const character = await characterService.getById(id);
        if (!character) return new NextResponse('Character not found', { status: 404 });

        return NextResponse.json(character);
    } catch (error) {
        Logger.error('Error fetching character:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function PUT(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const id = parseInt((await params).id);
        if (isNaN(id)) return new NextResponse('Invalid ID', { status: 400 });

        const body = await request.json();

        if ('avatarPath' in body) {
            // The name may not be part of a partial update.
            const name = body.name ?? (await characterService.getById(id))?.name;
            body.avatarPath = adoptAvatar(body.avatarPath, name);
            if (body.avatarPath === null) return new NextResponse('Invalid avatar path', { status: 400 });
        }

        const before = await characterService.getById(id);
        const updated = await characterService.update(id, body);

        // Sync Memory Bank
        try {
            if (updated.personality && updated.description && bankDetailsChanged(before, updated)) {
                Logger.info(`[Character API] Syncing memory bank for updated character ${updated.name}...`);
                await memoryService.ensureMemoryBank({
                    id: updated.id,
                    name: updated.name,
                    personality: updated.personality,
                    description: updated.description
                });
            }
        } catch (e) {
            Logger.error('[Character API] Failed to sync memory bank on update:', e);
        }

        return NextResponse.json(updated);
    } catch (error) {
        Logger.error('Error updating character:', error);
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

        const { searchParams } = new URL(request.url);
        const deleteLorebook = searchParams.get('deleteLorebook') === 'true';

        const found = await characterService.delete(id, deleteLorebook);
        if (!found) return new NextResponse('Character not found', { status: 404 });
        return new NextResponse(null, { status: 204 });
    } catch (error) {
        Logger.error('Error deleting character:', error);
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

        if ('avatarPath' in body) {
            // The name may not be part of a partial update.
            const name = body.name ?? (await characterService.getById(id))?.name;
            body.avatarPath = adoptAvatar(body.avatarPath, name);
            if (body.avatarPath === null) return new NextResponse('Invalid avatar path', { status: 400 });
        }

        const before = await characterService.getById(id);
        const updatedCharacter = await characterService.update(id, body);

        // Sync Memory Bank
        try {
            if (updatedCharacter.personality && updatedCharacter.description && bankDetailsChanged(before, updatedCharacter)) {
                Logger.info(`[Character API] Syncing memory bank for patched character ${updatedCharacter.name}...`);
                await memoryService.ensureMemoryBank({
                    id: updatedCharacter.id,
                    name: updatedCharacter.name,
                    personality: updatedCharacter.personality,
                    description: updatedCharacter.description
                });
            }
        } catch (e) {
            Logger.error('[Character API] Failed to sync memory bank on patch:', e);
        }

        return NextResponse.json(updatedCharacter);
    } catch (error) {
        Logger.error('Error updating character:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
