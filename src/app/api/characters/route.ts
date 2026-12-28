import { NextRequest, NextResponse } from 'next/server';
import { characterService } from '@/services/character-service';
import { lorebookService } from '@/services/lorebook-service';
import { adoptAvatar } from '@/lib/avatar-files';
import { Logger } from '@/lib/logger';
import { memoryService } from '@/services/memory-service';

export async function GET() {
    try {
        const characters = await characterService.getAll();
        return NextResponse.json(characters);
    } catch (error) {
        Logger.error('Error fetching characters:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

export async function POST(request: NextRequest) {
    try {
        const body = await request.json();

        body.avatarPath = adoptAvatar(body.avatarPath, body.name);
        if (body.avatarPath === null) return new NextResponse('Invalid avatar path', { status: 400 });

        // Create Default Lorebook
        try {
            const lorebook = await lorebookService.create({
                name: body.name,
                description: `Default lorebook for ${body.name}`
            });

            // Initialize lorebooks array if empty
            if (!body.lorebooks) {
                body.lorebooks = [];
            } else if (typeof body.lorebooks === 'string') {
                // Should potentially parse if it's coming as string, but usually create body is JSON
                // If it's array coming in, fine.
            }

            // Assign Lorebook (by name)
            // The schema stores JSON string array of NAMES.
            // body.lorebooks might be array if coming from JSON request.
            if (Array.isArray(body.lorebooks)) {
                body.lorebooks.push(lorebook.name);
            } else {
                body.lorebooks = [lorebook.name];
            }

        } catch (e) {
            Logger.error('Failed to create default lorebook', e);
        }

        const character = await characterService.create({
            ...body,
            autoGenerateIntro: body.autoGenerateIntro
        });

        // Ensure Memory Bank is created/configured
        try {
            if (character.personality && character.description) {
                Logger.info(`[Character API] Configuring memory bank for new character ${character.name}...`);
                // Run asynchronously to not block response? 
                // Better to await to catch errors, but it might slow down creation perceived speed.
                // Given local LLM, let's await but maybe optimize later. 
                // Actually, user wants it done. Let's fire and forget or await? 
                // The implementation plan says "Integrate bank creation into Character Save flow".
                // Let's await to be safe for now.
                await memoryService.ensureMemoryBank({
                    id: character.id,
                    name: character.name,
                    personality: character.personality,
                    description: character.description
                });
            }
        } catch (e) {
            Logger.error('[Character API] Failed to configure memory bank on creation:', e);
        }

        return NextResponse.json(character, { status: 201 });
    } catch (error) {
        // ...
        Logger.error('Error creating character:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
