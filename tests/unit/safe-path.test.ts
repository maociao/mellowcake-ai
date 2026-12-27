import path from 'path';
import { describe, expect, it } from 'vitest';
import { cleanFileName, fileInside, safeFileName } from '@/lib/safe-path';

describe('safeFileName', () => {
    it('accepts plain file names, including spaces', () => {
        expect(safeFileName('Jack Dawson.png')).toBe('Jack Dawson.png');
        expect(safeFileName('look_4_1798265207806.png')).toBe('look_4_1798265207806.png');
    });

    it.each([
        '../../.env.local', 'x.png/../../../.env.local', '..', '.', '', 'a/b.png', 'a\\b.png', '/etc/passwd', 'a\0.png',
        'x'.repeat(300), null, undefined, 42, ['a.png'],
    ])('refuses %j', value => {
        expect(safeFileName(value)).toBeNull();
    });
});

describe('fileInside', () => {
    const dir = path.join('/srv', 'app', 'public', 'videos');
    it('joins a plain name to the folder', () => {
        expect(fileInside(dir, 'clip.mp4')).toBe(path.join(dir, 'clip.mp4'));
    });
    it('never leaves the folder', () => {
        for (const name of ['../secret', 'x/../../secret', '..', '/etc/passwd']) expect(fileInside(dir, name)).toBeNull();
    });
});

describe('cleanFileName', () => {
    it('strips directories and unusual characters from a client-chosen name', () => {
        expect(cleanFileName('../../evil.sh')).toBe('evil.sh');
        expect(cleanFileName('my voice (1).wav')).toBe('my_voice__1_.wav');
        expect(cleanFileName('..')).toBe('file');
        expect(cleanFileName('', 'voice.wav')).toBe('voice.wav');
    });
});
