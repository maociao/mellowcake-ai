import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';
import { MAX_PICTURE_BYTES, SENT_PREFIX, pictureExtension, sentFolder } from '@/lib/sent-pictures';

/** Whether pictures can be sent: the page shows the attach button only then. */
export async function GET() {
    return NextResponse.json({ enabled: !!CONFIG.OLLAMA_VISION_MODEL });
}

/**
 * Stores a picture the user is about to send and returns its address. The message itself is
 * sent afterwards through /api/chat with that address; a picture that is never sent is removed
 * by the storage cleanup like any other unused file.
 */
/** The picture plus the form wrapping around it. */
const LIMIT = MAX_PICTURE_BYTES + 64 * 1024;

export async function POST(request: NextRequest) {
    try {
        if (!CONFIG.OLLAMA_VISION_MODEL) {
            return new NextResponse('Sending pictures is not set up (OLLAMA_VISION_MODEL)', { status: 503 });
        }
        // Refuse an oversized upload before reading it, when the size is declared.
        if (Number(request.headers.get('content-length') || 0) > LIMIT) {
            return new NextResponse('Picture too large', { status: 413 });
        }
        // The declared size can be missing or wrong, so the upload is also counted as it is read
        // and dropped as soon as it is over the limit.
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = request.body?.getReader();
        while (reader) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > LIMIT) {
                await reader.cancel();
                return new NextResponse('Picture too large', { status: 413 });
            }
            chunks.push(value);
        }
        const form = await new Response(new Blob(chunks as BlobPart[]), { headers: { 'content-type': request.headers.get('content-type') || '' } }).formData();
        const file = form.get('file');
        if (!(file instanceof File)) return new NextResponse('No file uploaded', { status: 400 });
        if (file.size > MAX_PICTURE_BYTES) return new NextResponse('Picture too large', { status: 413 });

        const bytes = new Uint8Array(await file.arrayBuffer());
        // The name and declared type are ignored: only real JPEG, PNG or WebP data is stored.
        const extension = pictureExtension(bytes);
        if (!extension) return new NextResponse('Only JPEG, PNG or WebP pictures can be sent', { status: 415 });

        const folder = sentFolder();
        fs.mkdirSync(folder, { recursive: true });
        const name = `${SENT_PREFIX}${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${extension}`;
        fs.writeFileSync(path.join(folder, name), bytes);
        return NextResponse.json({ path: `/api/avatars/${name}` });
    } catch (error) {
        Logger.error('[Chat Pictures] Upload failed:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
