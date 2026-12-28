import fs from 'fs';
import path from 'path';
import { rawSqlite } from '@/lib/db';
import { CONFIG } from '@/config';
import { Logger } from '@/lib/logger';

const DAY = 24 * 60 * 60 * 1000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** File names mentioned anywhere in the given texts as /api/avatars/<name> or /audio-cache/<name>. */
function namesIn(texts: (string | null)[], prefix: string): Set<string> {
    const found = new Set<string>();
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`${escaped}([A-Za-z0-9._%-]+)`, 'g');
    for (const text of texts) {
        if (!text) continue;
        for (const match of text.matchAll(pattern)) {
            found.add(match[1]);
            try { found.add(decodeURIComponent(match[1])); } catch { /* not encoded */ }
        }
    }
    return found;
}

const column = (sql: string) => (rawSqlite.prepare(sql).all() as { v: string | null }[]).map(row => row.v);

/** Deletes files in `dir` that are older than `days` and that `keep` does not name. Returns how many went. */
function prune(dir: string, days: number, keep: Set<string>): number {
    if (!fs.existsSync(dir)) return 0;
    const cutoff = Date.now() - days * DAY;
    let removed = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.') || keep.has(entry.name)) continue;
        const file = path.join(dir, entry.name);
        try {
            if (fs.statSync(file).mtimeMs > cutoff) continue;
            fs.rmSync(file, { force: true });
            removed++;
        } catch (error) {
            Logger.warn(`[Cleanup] Could not remove ${file}`, error);
        }
    }
    return removed;
}

/**
 * Generated files pile up: every spoken sentence of a call leaves a recording, and pictures and
 * recordings stay behind when their message is deleted. This removes the ones that nothing in
 * the database points to any more, once they are older than CLEANUP_AFTER_DAYS, and keeps the
 * performance log from growing without end.
 *
 * Only the three scratch folders are touched. Characters, personas, looks, videos and voices
 * are never swept.
 */
export function sweepStorage(root: string = process.cwd(), days: number = CONFIG.CLEANUP_AFTER_DAYS) {
    const result = { audio: 0, images: 0, temp: 0, logRotated: false };
    if (!(days > 0)) return result;

    const audio = namesIn(column('SELECT audio_paths AS v FROM chat_messages WHERE audio_paths IS NOT NULL'), '/audio-cache/');
    result.audio = prune(path.join(root, 'public', 'audio-cache'), days, audio);

    // Pictures are addressed as /api/avatars/<name> wherever they are used.
    const pictures = namesIn([
        ...column("SELECT content AS v FROM chat_messages WHERE content LIKE '%/api/avatars/%'"),
        ...column("SELECT swipes AS v FROM chat_messages WHERE swipes LIKE '%/api/avatars/%'"),
        ...column('SELECT avatar_path AS v FROM characters'),
        ...column('SELECT avatar_path AS v FROM personas'),
        ...column('SELECT file_path AS v FROM character_looks'),
    ], '/api/avatars/');
    result.images = prune(path.join(root, 'public', 'imagen-cache'), days, pictures);
    result.temp = prune(path.join(root, 'public', 'temp'), days, pictures);

    const log = path.join(root, 'performance.log');
    try {
        if (fs.existsSync(log) && fs.statSync(log).size > MAX_LOG_BYTES) {
            fs.renameSync(log, `${log}.1`); // one older file is kept; the one before it is replaced
            result.logRotated = true;
        }
    } catch (error) {
        Logger.warn('[Cleanup] Could not rotate the performance log', error);
    }

    if (result.audio || result.images || result.temp || result.logRotated) {
        Logger.info(`[Cleanup] Removed ${result.audio} recordings, ${result.images} pictures and ${result.temp} scratch files nothing refers to${result.logRotated ? '; started a new performance log' : ''}`);
    }
    return result;
}

let lastSweep = 0;

/** Runs the sweep at most once a day. Never throws. */
export function sweepStorageDaily() {
    if (Date.now() - lastSweep < DAY) return;
    lastSweep = Date.now();
    try {
        sweepStorage();
    } catch (error) {
        Logger.error('[Cleanup] Sweep failed:', error);
    }
}
