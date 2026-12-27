import { describe, expect, it } from 'vitest';
import { cleanMessageContent, estimateTokens, formatTimeAgo, parseDbDate } from '@/lib/context-manager';

describe('estimateTokens', () => {
    it('rounds up and treats missing text as empty', () => {
        expect(estimateTokens('')).toBe(0);
        expect(estimateTokens('abcd')).toBe(2);
        expect(estimateTokens(null as unknown as string)).toBe(0);
    });
});

describe('parseDbDate', () => {
    it('reads SQLite timestamps as UTC', () => {
        expect(parseDbDate('2026-01-02 03:04:05')?.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    });
    it('passes ISO strings through and rejects rubbish', () => {
        expect(parseDbDate('2026-01-02T03:04:05+02:00')?.toISOString()).toBe('2026-01-02T01:04:05.000Z');
        expect(parseDbDate('not a date')).toBeNull();
        expect(parseDbDate(null)).toBeNull();
    });
});

describe('formatTimeAgo', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const ago = (ms: number) => formatTimeAgo(new Date(now.getTime() - ms), now);
    const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;

    it.each([
        [10 * 1000, 'moments'],
        [MIN, '1 minute'],
        [5 * MIN, '5 minutes'],
        [HOUR, '1 hour'],
        [3 * DAY, '3 days'],
        [14 * DAY, '2 weeks'],
        [60 * DAY, '2 months'],
        [400 * DAY, '1 year'],
    ])('%d ms ago is "%s"', (ms, text) => expect(ago(ms)).toBe(text));
});

describe('cleanMessageContent', () => {
    it('removes image tags and markdown images', () => {
        expect(cleanMessageContent('Hi [GENERATE_IMAGE: x] ![a](b) ')).toBe('Hi');
        expect(cleanMessageContent(null as unknown as string)).toBe('');
    });
});
