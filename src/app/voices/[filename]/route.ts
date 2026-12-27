import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import mime from 'mime';
import { Logger } from '@/lib/logger';
import { fileInside } from '@/lib/safe-path';

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ filename: string }> }
) {
    try {
        const filename = (await params).filename;
        // Prevent directory traversal
        const filePath = fileInside(path.join(process.cwd(), 'voices'), filename);
        if (!filePath) return new NextResponse('Invalid filename', { status: 400 });

        // Read directly and treat a failure as "not found": checking first and reading after is a race.
        let fileBuffer: Buffer;
        try {
            fileBuffer = fs.readFileSync(filePath);
        } catch {
            return new NextResponse('File not found', { status: 404 });
        }
        const contentType = mime.getType(filePath) || 'application/octet-stream';

        return new NextResponse(new Uint8Array(fileBuffer), {
            headers: {
                'Content-Type': contentType,
                'Cache-Control': 'private, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
            },
        });

    } catch (error) {
        Logger.error('Error serving voice file:', error);
        return new NextResponse('Internal Server Error', { status: 500 });
    }
}
