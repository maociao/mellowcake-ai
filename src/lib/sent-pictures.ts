import fs from 'fs';
import path from 'path';
import { fileInside } from '@/lib/safe-path';

/**
 * Pictures the user sends in a chat.
 *
 * A sent picture is kept in the message text as a markdown image whose alt text is what the
 * vision model saw in it: ![description](/api/avatars/sent_....jpg). That one form serves three
 * purposes: the page shows the picture, the cleanups see the file is in use (they look for
 * /api/avatars/ names in message text), and prompts get the description as plain text.
 */
export const SENT_PREFIX = 'sent_';
export const MAX_PICTURES_PER_MESSAGE = 4;
export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

const SENT_PATH = /^\/api\/avatars\/(sent_[A-Za-z0-9._-]+\.(?:jpg|png|webp))$/;
const SENT_MARKDOWN = /!\[([^\]]*)\]\((\/api\/avatars\/sent_[A-Za-z0-9._-]+)\)/g;

/** The picture format, told from the first bytes of the file and not from its name. */
export function pictureExtension(bytes: Uint8Array): 'jpg' | 'png' | 'webp' | null {
    const b = bytes;
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b.length > 12 && Buffer.from(b.subarray(0, 4)).toString('latin1') === 'RIFF' && Buffer.from(b.subarray(8, 12)).toString('latin1') === 'WEBP') return 'webp';
    return null;
}

export const sentFolder = (root: string = process.cwd()) => path.join(root, 'public', 'imagen-cache');

/** The file behind a sent-picture address, or null when the address is not one or the file is gone. */
export function sentPictureFile(address: unknown, root: string = process.cwd()): string | null {
    const name = typeof address === 'string' ? SENT_PATH.exec(address)?.[1] : null;
    const file = name ? fileInside(sentFolder(root), name) : null;
    return file && fs.existsSync(file) ? file : null;
}

/**
 * Vision models tend to ramble and repeat themselves ("the image does not contain..."). Only the
 * first few whole sentences are kept, so a description costs little context and never stops
 * in the middle of a sentence.
 */
export function briefDescription(text: string, maxSentences = 5, maxChars = 600): string {
    // Some models open with "Here's a description of the image:"; that line says nothing.
    const body = (text || '').replace(/\s+/g, ' ').trim().replace(/^(here(’|')?s|here is|sure|okay)\b[^.!?:]{0,80}:\s*/i, '');
    const sentences = body.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [];
    let out = '';
    for (const sentence of sentences.slice(0, maxSentences)) {
        const next = `${out} ${sentence.trim()}`.trim();
        if (next.length > maxChars) break;
        out = next;
    }
    return out || body.slice(0, maxChars);
}

/** Alt text must not close the markdown image early, start a tag, or run long. */
export function safeDescription(text: string): string {
    return (text || '')
        .replace(/[\[{]/g, '(').replace(/[\]}]/g, ')')
        .replace(/[!*`]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 900);
}

export const sentPictureMarkdown = (address: string, description: string) => `![${safeDescription(description)}](${address})`;

/** Message text with the pictures appended, one per line. */
export function withPictures(text: string, pictures: { address: string; description: string }[]): string {
    return [text.trim(), ...pictures.map(p => sentPictureMarkdown(p.address, p.description))].filter(Boolean).join('\n\n');
}

/**
 * For prompts and transcripts: each sent picture becomes a line of text saying what it shows.
 * Other markdown images (the ones a character generates) are left for the caller to remove.
 */
export function sentPicturesAsText(content: string): string {
    return (content || '').replace(SENT_MARKDOWN, (_all, alt: string) =>
        alt.trim() ? `[Sent a picture. It shows: ${alt.trim()}]` : '[Sent a picture that could not be viewed]');
}
