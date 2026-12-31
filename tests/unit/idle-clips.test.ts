import { describe, expect, it } from 'vitest';
import { idleClipsByLook, nextLook, shuffled } from '@/lib/idle-clips';

describe('idleClipsByLook', () => {
    it('keeps the switched-on idle loops, per look', () => {
        const byLook = idleClipsByLook([
            { kind: 'idle', lookId: 1, filePath: '/videos/a.mp4' },
            { kind: 'idle', lookId: 2, filePath: '/videos/b.mp4', enabled: true },
            { kind: 'idle', lookId: 1, filePath: '/videos/c.mp4' },
            { kind: 'idle', lookId: 1, filePath: '/videos/off.mp4', enabled: false },
            { kind: 'cover', lookId: 1, filePath: '/videos/cover.mp4' },
            { kind: 'idle', lookId: null, filePath: '/videos/nolook.mp4' },
            { kind: 'idle', lookId: 3, filePath: null },
        ]);
        expect([...byLook.entries()]).toEqual([[1, ['/videos/a.mp4', '/videos/c.mp4']], [2, ['/videos/b.mp4']], [0, ['/videos/nolook.mp4']]]);
    });

    it('is empty for anything that is not a list', () => {
        expect(idleClipsByLook({ error: 'no' } as never).size).toBe(0);
        expect(idleClipsByLook([]).size).toBe(0);
    });
});

describe('nextLook', () => {
    it('goes round the list', () => {
        expect(nextLook([4, 7, 9], 4)).toBe(7);
        expect(nextLook([4, 7, 9], 9)).toBe(4);
        expect(nextLook([4, 7, 9], null)).toBe(4);
        expect(nextLook([4, 7, 9], 5)).toBe(4);
        expect(nextLook([], 5)).toBeNull();
    });
});

describe('shuffled', () => {
    it('returns the same items in a new list', () => {
        const items = [1, 2, 3, 4, 5];
        const out = shuffled(items);
        expect(out).not.toBe(items);
        expect([...out].sort()).toEqual(items);
    });
});
