
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { fileInside } from '@/lib/safe-path';

export async function GET(
    req: NextRequest,
    { params }: { params: Promise<{ filename: string }> }
) {
    const { filename } = await params;
    // The name comes from the URL: it may only ever pick a file inside public/videos.
    const filePath = fileInside(path.join(process.cwd(), 'public', 'videos'), filename);

    // Open once and work from that handle, so the size and the bytes come from the same file.
    let fd: number;
    let fileSize: number;
    try {
        if (!filePath) throw new Error('invalid name');
        fd = fs.openSync(filePath, 'r');
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            fs.closeSync(fd);
            throw new Error('not a file');
        }
        fileSize = stat.size;
    } catch {
        return new NextResponse('Video not found', { status: 404 });
    }
    const range = req.headers.get('range');

    if (range) {
        const parts = range.replace(/bytes=/, "").split("-");
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        if (!(start >= 0 && end >= start && end < fileSize)) {
            fs.closeSync(fd);
            return new NextResponse('Range not satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${fileSize}` } });
        }
        const chunksize = (end - start) + 1;
        const file = fs.createReadStream('', { fd, start, end });
        const head = {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize.toString(),
            'Content-Type': 'video/mp4',
        };

        // @ts-ignore
        return new NextResponse(file, { status: 206, headers: head });
    } else {
        const head = {
            'Content-Length': fileSize.toString(),
            'Content-Type': 'video/mp4',
        };
        const file = fs.createReadStream('', { fd });
        // @ts-ignore
        return new NextResponse(file, { status: 200, headers: head });
    }
}
