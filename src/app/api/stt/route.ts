import { NextRequest, NextResponse } from 'next/server';
import { Logger } from '@/lib/logger';
import { CONFIG } from '@/config';
import { fetchWithTimeout, LIMITS } from '@/lib/timeout';

/** Call mode: turns a recorded utterance into text using the Whisper endpoint of the TTS service. */
export async function POST(request: NextRequest) {
    try {
        const incoming = await request.formData();
        const audio = incoming.get('audio');
        if (!(audio instanceof Blob) || audio.size === 0) {
            return new NextResponse('Missing audio', { status: 400 });
        }

        const formData = new FormData();
        formData.append('audio', audio, 'utterance');
        const response = await fetchWithTimeout(`${CONFIG.STT_URL}/transcribe`, { method: 'POST', body: formData }, LIMITS.speech);
        if (!response.ok) {
            const errorText = await response.text();
            Logger.error('[STT API] Service error:', errorText);
            return new NextResponse('Transcription failed', { status: 502 });
        }
        const result = await response.json();
        Logger.debug(`[STT API] ${Number(result.duration || 0).toFixed(1)}s of audio in ${Number(result.seconds || 0).toFixed(1)}s`);
        return NextResponse.json({ text: result.text || '' });
    } catch (error) {
        Logger.error('[STT API] Error:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
