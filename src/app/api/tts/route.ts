import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { characters, chatMessages } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import path from 'path';
import fs from 'fs';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { fetchWithTimeout, LIMITS } from '@/lib/timeout';

/**
 * F5-TTS occasionally produces audio made of invalid numbers, which is saved as one constant
 * value and plays as silence. True for a 16-bit PCM WAV whose samples are all identical.
 */
function isBlankWav(buf: Buffer): boolean {
    const dataAt = buf.indexOf('data', 12, 'ascii');
    const start = dataAt === -1 ? 44 : dataAt + 8;
    const count = Math.floor((buf.length - start) / 2);
    if (count < 2) return true;
    const first = buf.readInt16LE(start);
    const step = Math.max(1, Math.floor(count / 20000));
    for (let i = step; i < count; i += step) {
        if (buf.readInt16LE(start + i * 2) !== first) return false;
    }
    return true;
}

export async function POST(request: NextRequest) {
    try {
        const { text, characterId, messageId, swipeIndex = 0, regenerate = false, fast = false } = await request.json();

        if (!text || !characterId) {
            return new NextResponse('Missing text or characterId', { status: 400 });
        }

        // --- Caching Logic ---
        const AUDIO_CACHE_DIR = path.join(process.cwd(), 'public', 'audio-cache');
        if (!fs.existsSync(AUDIO_CACHE_DIR)) {
            fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
        }

        if (messageId && !regenerate) {
            const message = await db.query.chatMessages.findFirst({
                where: eq(chatMessages.id, messageId)
            });

            if (message && message.audioPaths) {
                try {
                    const paths = JSON.parse(message.audioPaths);
                    const cachePath = paths[swipeIndex];
                    if (cachePath) {
                        const fullPath = path.join(process.cwd(), 'public', cachePath);
                        if (fs.existsSync(fullPath)) {
                            const fileBuffer = fs.readFileSync(fullPath);
                            if (isBlankWav(fileBuffer)) {
                                Logger.warn(`[TTS API] Cached audio ${cachePath} is blank, regenerating...`);
                            } else {
                                Logger.debug(`[TTS API] Serving from cache (index ${swipeIndex}): ${cachePath}`);
                                return new NextResponse(fileBuffer, {
                                    headers: { 'Content-Type': 'audio/wav' }
                                });
                            }
                        } else {
                            Logger.warn(`[TTS API] Cache file missing at ${fullPath}, regenerating...`);
                        }
                    }
                } catch (e) {
                    Logger.error('[TTS API] Error parsing audioPaths:', e);
                }
            }
        }
        // ---------------------

        const character = await db.query.characters.findFirst({
            where: eq(characters.id, characterId),
            with: {
                voice: true
            }
        });

        if (!character) {
            return new NextResponse('Character not found', { status: 404 });
        }

        // Strip text between asterisks (narration)
        const cleanText = text.replace(/\*[^*]*\*/g, '').trim();

        if (!cleanText) {
            return new NextResponse('No speech text found', { status: 400 });
        }

        const formData = new FormData();
        formData.append('text', cleanText);

        // Determine voice path: Priority to Voice Bank, fallback to legacy
        let voicePath: string | null = null;
        let voiceReferenceText: string = character.voiceSampleText || ''; // Fallback legacy text

        // Check Voice Bank
        if ((character as any).voice) {
            const v = (character as any).voice;
            // Assuming voice files are in public/voices or strictly handled. 
            // Previous code looked in root 'voices' then 'public/voices'.
            // Let's look for the file.
            // If filePath starts with /voices/, use it relative to public?
            // Or assumes absolute?
            // Original code: path.join(process.cwd(), 'voices', v.filePath);

            // Try explicit path first (if it's a relative path stored)
            let possiblePath = path.join(process.cwd(), 'public', v.filePath);
            if (fs.existsSync(possiblePath)) {
                voicePath = possiblePath;
            } else {
                // Try voices dir
                possiblePath = path.join(process.cwd(), 'voices', v.filePath);
                if (fs.existsSync(possiblePath)) {
                    voicePath = possiblePath;
                }
            }

            if (v.transcript) {
                voiceReferenceText = v.transcript;
            }
        }
        // Fallback to legacy column
        else if (character.voiceSample) {
            const filename = path.basename(character.voiceSample);
            // Try root voices
            let possiblePath = path.join(process.cwd(), 'voices', filename);
            if (fs.existsSync(possiblePath)) {
                voicePath = possiblePath;
            } else {
                // Fallback for old public/voices files
                possiblePath = path.join(process.cwd(), 'public', 'voices', filename);
                if (fs.existsSync(possiblePath)) {
                    voicePath = possiblePath;
                }
            }
        }

        if (!voicePath || !fs.existsSync(voicePath)) {
            Logger.warn('Voice path not found:', voicePath);
            return new NextResponse('Voice sample file missing or not assigned', { status: 404 });
        }

        // Prepare FormData for Python service

        // Determine effective reference text
        // already handled by voiceReferenceText above but let's be sure

        formData.append('text', cleanText || '...');
        formData.append('reference_text', voiceReferenceText || "The sun rises in the east."); // Default if missing
        formData.append('speed', (character.voiceSpeed || 1.0).toString());
        // Call mode trades a little voice quality for a quicker answer.
        if (fast) formData.append('nfe_step', String(CONFIG.CALL_TTS_STEPS));

        const fileBuffer = fs.readFileSync(voicePath);
        const fileBlob = new Blob([fileBuffer]);
        formData.append('reference_audio', fileBlob, path.basename(voicePath));

        // Call Python service
        const response = await fetchWithTimeout(`${CONFIG.TTS_URL}/generate`, {
            method: 'POST',
            body: formData,
        }, LIMITS.speech);

        if (!response.ok) {
            const errorText = await response.text();
            Logger.error('TTS Service Error:', errorText);
            throw new Error(`TTS Service failed: ${response.status} ${errorText}`);
        }

        const audioBuffer = await response.arrayBuffer();
        if (isBlankWav(Buffer.from(audioBuffer))) {
            throw new Error('TTS service returned blank audio');
        }

        // --- Save to Cache ---
        try {
            // Generate unique filename
            const filename = `tts-${Date.now()}-${Math.random().toString(36).substring(2, 9)}.wav`;
            const relativePath = `/audio-cache/${filename}`;
            const diskPath = path.join(AUDIO_CACHE_DIR, filename);

            fs.writeFileSync(diskPath, Buffer.from(audioBuffer));
            Logger.debug(`[TTS API] Cached audio to ${diskPath}`);

            if (messageId) {
                // Re-fetch message to ensure no concurrent overwrite issues (though naive JSON update is still race-prone, adequate for single user locally)
                const currentMsg = await db.query.chatMessages.findFirst({
                    where: eq(chatMessages.id, messageId)
                });

                let paths: string[] = [];
                if (currentMsg && currentMsg.audioPaths) {
                    try {
                        paths = JSON.parse(currentMsg.audioPaths);
                    } catch (e) { }
                }

                // Ensure array size
                // Force assignment at index. If array is undefined/null it was init above.
                // If swipeIndex is larger than length, JS fills with empty.
                paths[swipeIndex] = relativePath;

                await db.update(chatMessages)
                    .set({ audioPaths: JSON.stringify(paths) })
                    .where(eq(chatMessages.id, messageId));
                Logger.info(`[TTS API] Updated message ${messageId} index ${swipeIndex} with audio path`);
            }
        } catch (err) {
            Logger.error('[TTS API] Error saving to cache:', err);
            // Non-blocking, continue to return audio
        }
        // ---------------------

        return new NextResponse(audioBuffer, {
            headers: {
                'Content-Type': 'audio/wav',
            },
        });

    } catch (error) {
        Logger.error('Error generating TTS:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
