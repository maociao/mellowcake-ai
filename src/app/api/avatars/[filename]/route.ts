
import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import { Logger } from '@/lib/logger';
import { fileInside } from '@/lib/safe-path';

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ filename: string }> }
) {
    try {
        const filename = (await params).filename;

        // The name comes from the URL: it may only pick a file inside one of these folders.
        for (const folder of ['characters', 'personas', 'imagen-cache', 'temp']) {
            const filePath = fileInside(path.join(process.cwd(), 'public', folder), filename);
            if (!filePath) return new NextResponse('Invalid filename', { status: 400 });
            // Read directly and move on if it is not there: checking first and reading after is a race.
            try {
                return serveFile(fs.readFileSync(filePath), filename);
            } catch { /* not in this folder */ }
        }
        return new NextResponse('File not found', { status: 404 });
    } catch (error) {
        Logger.error('Error serving avatar:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}

function serveFile(fileBuffer: Buffer, filename: string) {
    // Determine content type (basic)
    const ext = path.extname(filename).toLowerCase();
    let contentType = 'application/octet-stream';
    if (ext === '.png') contentType = 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    if (ext === '.gif') contentType = 'image/gif';
    if (ext === '.webp') contentType = 'image/webp';

    return new NextResponse(new Uint8Array(fileBuffer), {
        headers: {
            'Content-Type': contentType,
            // private: these are behind the login, so shared caches (Cloudflare) must not keep them.
            'Cache-Control': 'private, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
        },
    });
}
