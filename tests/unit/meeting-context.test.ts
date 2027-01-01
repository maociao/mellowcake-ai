import { describe, expect, it } from 'vitest';
import { buildMeetingMessages, heardText, participantIds } from '@/lib/meeting-context';

type Input = Parameters<typeof buildMeetingMessages>[0];
const character = (id: number, name: string) => ({ id, name, description: `${name}'s card`, personality: 'p', appearance: `${name} looks` }) as Input['speaker'];
const mara = character(1, 'Mara');
const ines = character(2, 'Ines ');
const line = (id: number, characterId: number | null, content: string) =>
    ({ id, role: characterId ? 'assistant' : 'user', characterId, name: characterId === 1 ? 'Mara' : characterId === 2 ? 'Ines ' : 'Sam', content }) as Input['history'][number];
const base: Input = { speaker: mara, other: ines, persona: null, userPresent: false, scenario: 'A cafe.', history: [], numCtx: 8192, numPredict: 600 };

describe('participantIds', () => {
    it('reads the characters of a meeting and nothing from a chat or a broken list', () => {
        expect(participantIds({ kind: 'meeting', participants: '[3,4]' })).toEqual([3, 4]);
        expect(participantIds({ kind: 'chat', participants: '[3,4]' })).toEqual([]);
        expect(participantIds({ kind: 'meeting', participants: 'nope' })).toEqual([]);
        expect(participantIds({ kind: 'meeting', participants: '[3,"x",-1,4.5]' })).toEqual([3]);
    });
});

describe('heardText', () => {
    it('turns a picture into its description and keeps a tag from reaching the next prompt', () => {
        expect(heardText('Here.\n[GENERATE_IMAGE: a red door]')).toBe('Here.\n(Shows a picture: a red door)');
        expect(heardText('![a [red] door](/api/avatars/x.png)')).not.toContain('[GENERATE_IMAGE');
        expect(heardText('Wait. [SEARCH: weather]')).toBe('Wait.');
        expect(heardText('[GENERATE_IMAGE: unfinished')).toBe('(Shows a picture: unfinished)');
    });
});

describe('buildMeetingMessages', () => {
    it('uses trimmed names in the transcript', () => {
        const { messages } = buildMeetingMessages({ ...base, history: [line(1, 2, 'Hello.')] });
        expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Ines: Hello.' });
        expect(messages[0].content).toContain('a scene between Mara and Ines.');
    });

    it('keeps a long scene without any line of the user inside the window, and says where the window now starts', () => {
        const history = Array.from({ length: 200 }, (_, i) => line(i + 1, i % 2 ? 2 : 1, 'word '.repeat(120)));
        const built = buildMeetingMessages({ ...base, history });
        expect(built.newContextStartMessageId).toBeGreaterThan(1);
        expect(built.droppedMessages.length).toBe(built.newContextStartMessageId! - 1);
        // Plenty of the recent scene is still there, and the prompt fits.
        expect(history.length - built.droppedMessages.length).toBeGreaterThan(10);
        expect(built.estimatedTokens).toBeLessThan(8192 - 600);
        // The model's turn follows someone else's at both ends.
        const spoken = built.messages.filter(m => m.role !== 'system');
        expect(spoken[0].role).toBe('user');
        expect(spoken[spoken.length - 1].role).toBe('user');
    });

    it('puts the part that changes every turn just before the last thing said', () => {
        const { messages } = buildMeetingMessages({ ...base, history: [line(1, 1, 'One.'), line(2, 2, 'Two.')], direction: 'be brief' });
        expect(messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'system', 'user']);
        expect(messages[3].content).toContain('be brief');
        expect(messages[0].content).not.toContain('be brief');
        // A direction is the last thing in that block, and is repeated under the line being answered.
        expect(messages[3].content.trimEnd().endsWith('The sentence above is not quoted.')).toBe(true);
        expect(messages[4].content).toBe('Ines: Two.\n\n(What happens next, decided by the author of the scene: be brief. Mara\'s reply plays this out now.)');
        // Without one, the line is as it was said.
        const plain = buildMeetingMessages({ ...base, history: [line(1, 1, 'One.'), line(2, 2, 'Two.')] }).messages;
        expect(plain[4].content).toBe('Ines: Two.');
        expect(plain[3].content).not.toContain('What happens');
    });
});
