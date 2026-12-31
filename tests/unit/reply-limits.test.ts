import { describe, expect, it } from 'vitest';
import { DEFAULT_REPLY_CHARS, DEFAULT_REPLY_TOKENS, raiseOldReplyLimits } from '@/lib/reply-limits';

describe('raiseOldReplyLimits', () => {
    it('moves settings still at the old defaults up to the new ones', () => {
        expect(raiseOldReplyLimits({ num_predict: 200, trimLength: 800, temperature: 1 })).toEqual({ num_predict: DEFAULT_REPLY_TOKENS, trimLength: DEFAULT_REPLY_CHARS, temperature: 1 });
    });

    it('leaves a limit someone chose themselves alone', () => {
        expect(raiseOldReplyLimits({ num_predict: 350, trimLength: 800 })).toEqual({ num_predict: 350, trimLength: DEFAULT_REPLY_CHARS });
        expect(raiseOldReplyLimits({ num_predict: 200, trimLength: 1500 })).toEqual({ num_predict: DEFAULT_REPLY_TOKENS, trimLength: 1500 });
        expect(raiseOldReplyLimits({})).toEqual({});
    });

    it('lets the character limit hold what the token limit allows', () => {
        expect(DEFAULT_REPLY_CHARS).toBeGreaterThanOrEqual(DEFAULT_REPLY_TOKENS * 4);
    });
});
