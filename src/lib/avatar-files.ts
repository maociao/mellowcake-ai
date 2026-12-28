import fs from 'fs';
import path from 'path';
import { fileInside, safeFileName } from '@/lib/safe-path';
import { Logger } from '@/lib/logger';

const PUBLIC = () => path.join(process.cwd(), 'public');

/**
 * A character's picture is uploaded or generated into a scratch folder. Saving the character
 * must move it into public/characters: cover videos and looks read the avatar from there, and
 * the scratch folders are cleaned up.
 *
 * Returns the path to store. A path that is already settled, or is not one of ours, comes back
 * unchanged; `null` means the path is not acceptable.
 */
export function adoptAvatar(avatarPath: unknown, characterName: unknown): string | null | undefined {
    if (typeof avatarPath !== 'string' || !avatarPath.startsWith('/api/avatars/')) {
        return avatarPath as string | null | undefined;
    }
    const filename = safeFileName(avatarPath.replace('/api/avatars/', ''));
    if (!filename) return null;

    const charDir = path.join(PUBLIC(), 'characters');
    const settled = fileInside(charDir, filename);
    if (settled && fs.existsSync(settled)) return avatarPath;

    const source = ['temp', 'imagen-cache']
        .map(dir => fileInside(path.join(PUBLIC(), dir), filename))
        .find(file => file && fs.existsSync(file));
    if (!source) return avatarPath;

    const safeName = (typeof characterName === 'string' && characterName ? characterName : 'character')
        .replace(/[^a-z0-9]/gi, '_').toLowerCase();
    const extension = path.extname(filename).replace(/[^.a-z0-9]/gi, '');
    const finalFilename = `${safeName}_${Date.now()}${extension}`;
    const target = fileInside(charDir, finalFilename);
    if (!target) return null;
    try {
        fs.mkdirSync(charDir, { recursive: true });
        fs.copyFileSync(source, target);
        fs.rmSync(source, { force: true });
        Logger.info(`[Avatar] Moved ${filename} to ${finalFilename}`);
        return `/api/avatars/${finalFilename}`;
    } catch (err) {
        // Keep the scratch path rather than lose the picture.
        Logger.error('[Avatar] Failed to move avatar file:', err);
        return avatarPath;
    }
}
