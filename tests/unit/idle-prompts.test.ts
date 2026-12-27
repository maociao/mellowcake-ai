import { describe, expect, it } from 'vitest';
import { IDLE_MOTIONS, idlePrompt, lookPrompt } from '@/lib/idle-prompts';

describe('lookPrompt', () => {
    it('uses the default pose, place and clothing when nothing is given', () => {
        const prompt = lookPrompt('', '');
        expect(prompt).toContain('standing upright and facing the camera');
        expect(prompt).toContain('a softly lit room');
        expect(prompt).toContain('Keep the clothing style from the picture');
        expect(prompt).not.toContain('The person:');
    });

    it('includes the outfit, place, pose and appearance that were given', () => {
        const prompt = lookPrompt('red dress', 'a beach', 'long  blond\nhair, blue eyes.', 'hand on hip');
        expect(prompt).toContain('The outfit: red dress.');
        expect(prompt).toContain('The place: a beach.');
        expect(prompt).toContain('The pose: hand on hip.');
        expect(prompt).toContain('The person: long blond hair, blue eyes. ');
    });

    // Regression: an earlier wording ("keep any glasses") made the model add glasses to everyone.
    it('never tells the model to keep glasses', () => {
        expect(lookPrompt('', '')).not.toMatch(/keep[^.]*glasses/i);
        expect(lookPrompt('', '')).toContain('Do not add glasses');
    });

    it('limits a very long appearance text', () => {
        expect(lookPrompt('', '', 'x'.repeat(2000)).length).toBeLessThan(1200);
    });
});

describe('idlePrompt', () => {
    it('cycles through the built-in movements', () => {
        expect(idlePrompt(0)).toContain(IDLE_MOTIONS[0]);
        expect(idlePrompt(IDLE_MOTIONS.length + 1)).toContain(IDLE_MOTIONS[1]);
        expect(idlePrompt(0)).toContain('feet stay in place');
    });

    it('uses a custom movement and still returns to the starting pose', () => {
        const prompt = idlePrompt(0, '  dances slowly ');
        expect(prompt).toContain('The action: dances slowly.');
        expect(prompt).toContain('starting pose');
        expect(prompt).not.toContain('feet stay in place');
    });
});
