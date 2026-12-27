import { describe, expect, it } from 'vitest';
import { sanitizeQuotes, stripImageCommands, trimResponse } from '@/lib/text-utils';

describe('trimResponse', () => {
    it('returns short text unchanged', () => {
        expect(trimResponse('Hello.', 800)).toBe('Hello.');
        expect(trimResponse('', 10)).toBe('');
    });

    it('cuts back to the last complete sentence', () => {
        expect(trimResponse('One sentence. Two sentence. Three is cut off here', 35)).toBe('One sentence. Two sentence.');
    });

    it('does not leave an action half open', () => {
        const trimmed = trimResponse('She said hi. *waves her hand slowly at everyone* More.', 25);
        expect((trimmed.match(/\*/g) || []).length % 2).toBe(0);
        expect(trimmed).toBe('She said hi.');
    });

    it('keeps an image tag whole when the limit falls inside it', () => {
        const text = 'Look. [GENERATE_IMAGE: a very long description of a scene] After.';
        expect(trimResponse(text, 20)).toBe('Look. [GENERATE_IMAGE: a very long description of a scene]');
    });

    it('falls back to the last whole word when there is no punctuation', () => {
        expect(trimResponse('alpha beta gamma delta', 12)).toBe('alpha beta');
    });
});

describe('stripImageCommands', () => {
    it('removes generation tags and markdown images', () => {
        expect(stripImageCommands('Hi [GENERATE_IMAGE: a dog] there ![alt](/x.png) now')).toBe('Hi there now');
    });
    it('passes empty text through', () => {
        expect(stripImageCommands('')).toBe('');
    });
});

describe('sanitizeQuotes', () => {
    it('removes quotes from speech but keeps them inside actions', () => {
        expect(sanitizeQuotes('*She says "hmm"* "Hello"')).toBe('*She says "hmm"* Hello');
    });
    it('passes empty text through', () => {
        expect(sanitizeQuotes('')).toBe('');
    });
});
