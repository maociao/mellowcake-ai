import { describe, expect, it } from 'vitest';
import { callReply, nextSpeechChunk, speakableText } from '@/lib/call-speech';

describe('speakableText', () => {
    it('removes actions, image tags, markdown and emoji', () => {
        const raw = '*smiles* Hello **there** 😀 [GENERATE_IMAGE: a cat] _friend_.';
        expect(speakableText(raw, true)).toBe('Hello there friend.');
    });

    it('holds back an action that is still being written', () => {
        expect(speakableText('Sure thing. *leans in and', false)).toBe('Sure thing. ');
    });

    it('speaks the words of an action that was never closed once the reply is complete', () => {
        expect(speakableText('Sure thing. *leans in', true)).toBe('Sure thing. leans in');
    });

    it('hides a partly written image tag and everything after it', () => {
        expect(speakableText('Look at this. [GENERATE_IMAGE: a sun', false)).toBe('Look at this. ');
    });

    it('copes with empty input', () => {
        expect(speakableText('', true)).toBe('');
        expect(speakableText(undefined as unknown as string, false)).toBe('');
    });
});

describe('nextSpeechChunk', () => {
    it('lets the first piece be short so speech starts quickly', () => {
        const text = 'Well, hello there you. And then a second sentence follows it here. ';
        expect(nextSpeechChunk(text, 0, true)).toEqual({ text: 'Well, hello there you.', end: 23 });
    });

    it('joins short sentences until a later piece is long enough', () => {
        const text = 'Yes. No. Maybe so. I really could not say for certain what happened that day. ';
        const chunk = nextSpeechChunk(text, 0, false);
        expect(chunk?.text).toBe(text.trim());
    });

    it('returns null until a sentence has ended', () => {
        expect(nextSpeechChunk('This sentence has not finished yet and keeps going', 0, true)).toBeNull();
    });

    it('continues from the given position', () => {
        const text = 'The first sentence is here. The second sentence is right here. ';
        const first = nextSpeechChunk(text, 0, true)!;
        const second = nextSpeechChunk(text, first.end, true)!;
        expect(second.text).toBe('The second sentence is right here.');
        expect(nextSpeechChunk(text, second.end, true)).toBeNull();
    });
});

describe('callReply', () => {
    it('keeps narration and drops image tags', () => {
        expect(callReply('*waves* Hi there. [GENERATE_IMAGE: x]')).toBe('*waves* Hi there.');
    });

    it('drops an unfinished last sentence', () => {
        expect(callReply('I went to the shop. Then I saw a')).toBe('I went to the shop.');
    });

    it('drops an action that was never closed', () => {
        expect(callReply('I agree. *nods slowly and')).toBe('I agree.');
    });

    it('leaves a reply with no sentence end as it is', () => {
        expect(callReply('just a few words')).toBe('just a few words');
    });

    it('copes with empty input', () => {
        expect(callReply('')).toBe('');
    });
});
