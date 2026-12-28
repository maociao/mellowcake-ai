import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { chatMessages, chatSessions } from '@/lib/db/schema';
import { sweepStorage } from '@/lib/storage-cleanup';
import { addCharacter } from '../helpers/fixtures';

// The sweep is pointed at a throwaway folder; the app's own public folders are never touched here.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mellowcake-sweep-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
function file(dir: string, name: string, ageDays: number, bytes = 4) {
    const folder = path.join(root, 'public', dir);
    fs.mkdirSync(folder, { recursive: true });
    const full = path.join(folder, name);
    fs.writeFileSync(full, Buffer.alloc(bytes));
    const when = new Date(Date.now() - ageDays * DAY);
    fs.utimesSync(full, when, when);
    return full;
}

describe('sweepStorage', () => {
    it('removes only old files that nothing refers to', async () => {
        const character = await addCharacter('Sweep', { description: 'd', personality: 'p', avatarPath: '/api/avatars/img_avatar.png' });
        const [chat] = await db.insert(chatSessions).values({ characterId: character.id }).returning();
        await db.insert(chatMessages).values([
            { sessionId: chat.id, role: 'assistant', content: 'look ![a cat](/api/avatars/img_shown.png)', audioPaths: JSON.stringify(['/audio-cache/tts-kept.wav']) },
            { sessionId: chat.id, role: 'assistant', content: 'plain', swipes: JSON.stringify(['old ![x](/api/avatars/img_swipe.png)']) },
        ]);

        const kept = [
            file('audio-cache', 'tts-kept.wav', 30),
            file('audio-cache', 'tts-new-orphan.wav', 1),
            file('imagen-cache', 'img_shown.png', 30),
            file('imagen-cache', 'img_swipe.png', 30),
            file('imagen-cache', 'img_avatar.png', 30),
            file('imagen-cache', 'img_new-orphan.png', 1),
            file('characters', 'never-swept.png', 300),
        ];
        const gone = [
            file('audio-cache', 'tts-old-orphan.wav', 30),
            file('imagen-cache', 'img_old-orphan.png', 30),
            file('temp', 'upload_old.png', 30),
        ];

        expect(sweepStorage(root, 7)).toMatchObject({ audio: 1, images: 1, temp: 1 });
        for (const f of kept) expect(fs.existsSync(f), f).toBe(true);
        for (const f of gone) expect(fs.existsSync(f), f).toBe(false);
    });

    it('does nothing when switched off', () => {
        const orphan = file('audio-cache', 'tts-another.wav', 30);
        expect(sweepStorage(root, 0)).toMatchObject({ audio: 0, images: 0, temp: 0 });
        expect(fs.existsSync(orphan)).toBe(true);
    });

    it('starts a new performance log once it is large', () => {
        const log = path.join(root, 'performance.log');
        fs.writeFileSync(log, Buffer.alloc(100));
        expect(sweepStorage(root, 7).logRotated).toBe(false);
        fs.writeFileSync(log, Buffer.alloc(6 * 1024 * 1024));
        expect(sweepStorage(root, 7).logRotated).toBe(true);
        expect(fs.existsSync(log)).toBe(false);
        expect(fs.statSync(`${log}.1`).size).toBe(6 * 1024 * 1024);
    });
});
