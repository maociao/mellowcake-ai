import { describe, expect, it } from 'vitest';
import { isOwnPicture } from '@/lib/own-picture';

describe('isOwnPicture', () => {
    it('accepts pictures the app serves', () => {
        expect(isOwnPicture('/api/avatars/img_1765812345_1.png')).toBe(true);
        expect(isOwnPicture('/api/avatars/sent_abc-123.jpg')).toBe(true);
    });

    it('refuses anything a browser could read as another site', () => {
        for (const src of [
            'https://example.org/p.png', '//example.org/p.png', '/\\example.org/p.png', '/\t/example.org/p.png',
            '/api/avatars/../../x', '/api/avatars/a.png?u=https://example.org', '/api/avatars/', 'data:image/png;base64,AAAA', '',
        ]) expect(isOwnPicture(src), src).toBe(false);
    });
});
