import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECTION_LIMITS, fitSection, formatProfile, parseProfile, sectionLength } from '@/lib/profile-sections';
import { llmService } from '@/services/llm-service';
import { profileService } from '@/services/profile-service';
import { addCharacter } from '../helpers/fixtures';

afterEach(() => vi.restoreAllMocks());

const facts = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `- Fact number ${from + i} about him, written out at some length to take up room in the list`);
const talk = [{ role: 'user', content: 'I am going sailing on Friday.' }, { role: 'assistant', content: 'Tell me how it goes!' }];

describe('profile sections', () => {
    it('reads the three sections and skips placeholders', () => {
        const parsed = parseProfile('noise\n## About Matt\n- Likes tea\n* Has a dog\n\n## Relationship\n- ...\n\n## Open threads\n- (none)\n- Trip on Friday');
        expect(parsed.aboutHeading).toBe('About Matt');
        expect(parsed.about).toEqual(['- Likes tea', '- Has a dog']);
        expect(parsed.relationship).toEqual([]);
        expect(parsed.threads).toEqual(['- Trip on Friday']);
    });

    it('keeps the first facts and the newest threads when cutting', () => {
        const about = fitSection('about', facts(40));
        expect(about[0]).toContain('number 1 ');
        expect(about.length).toBeLessThanOrEqual(SECTION_LIMITS.about.bullets);
        expect(sectionLength(about)).toBeLessThanOrEqual(SECTION_LIMITS.about.chars);
        const threads = fitSection('threads', Array.from({ length: 10 }, (_, i) => `- Thread ${i + 1}`));
        expect(threads).toHaveLength(SECTION_LIMITS.threads.bullets);
        expect(threads.at(-1)).toBe('- Thread 10');
    });

    it('always writes all three headings', () => {
        const text = formatProfile({ about: ['- A'], relationship: [], threads: [], aboutHeading: '' }, 'Matt');
        expect(text).toBe('## About Matt\n- A\n\n## Relationship\n- (none)\n\n## Open threads\n- (none)');
        expect(parseProfile(text).threads).toEqual([]);
    });
});

describe('profile update', () => {
    it('keeps the open threads when the list of facts is far too long', async () => {
        const character = await addCharacter();
        const reply = `## About Matt\n${facts(40).join('\n')}\n\n## Relationship\n- Friendly and playful\n\n## Open threads\n- Sailing on Friday (December 29, 2026)`;
        const chat = vi.spyOn(llmService, 'chat')
            .mockResolvedValueOnce(reply)
            .mockResolvedValueOnce(facts(8, 100).join('\n'));

        expect(await profileService.updateFromTranscript(character.id, 0, 'Zoe', 'Matt', talk)).toBe(true);
        expect(chat).toHaveBeenCalledTimes(2); // the rewrite, then shortening the facts
        const saved = await profileService.getContent(character.id, 0);
        expect(saved).toContain('number 100 ');
        expect(saved).not.toContain('number 1 ');
        expect(saved).toContain('## Relationship\n- Friendly and playful');
        expect(saved).toContain('## Open threads\n- Sailing on Friday (December 29, 2026)');
    });

    it('cuts the facts itself when the model cannot shorten them', async () => {
        const character = await addCharacter();
        const reply = `## About Matt\n${facts(40).join('\n')}\n\n## Relationship\n- Close\n\n## Open threads\n- Dentist next week`;
        vi.spyOn(llmService, 'chat').mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error('down'));

        expect(await profileService.updateFromTranscript(character.id, 0, 'Zoe', 'Matt', talk)).toBe(true);
        const saved = await profileService.getContent(character.id, 0);
        expect(saved).toContain('number 1 ');
        expect(saved).toContain('## Open threads\n- Dentist next week');
        expect(saved.length).toBeLessThan(2500);
    });

    it('carries the old threads over when the reply stops before them', async () => {
        const character = await addCharacter();
        await profileService.set(character.id, 0, '## About Matt\n- Likes tea\n\n## Relationship\n- Close\n\n## Open threads\n- Dentist next week');
        vi.spyOn(llmService, 'chat').mockResolvedValueOnce('## About Matt\n- Likes tea\n- Sails\n\n## Relationship\n- Close');

        expect(await profileService.updateFromTranscript(character.id, 0, 'Zoe', 'Matt', talk)).toBe(true);
        const saved = await profileService.getContent(character.id, 0);
        expect(saved).toContain('- Sails');
        expect(saved).toContain('## Open threads\n- Dentist next week');
    });
});
