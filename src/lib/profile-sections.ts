/**
 * The relationship profile has three sections. Each has its own room, so a long list of
 * facts can never push the later sections (the open threads above all) out of the profile.
 */
export type SectionKey = 'about' | 'relationship' | 'threads';

export const SECTION_LIMITS: Record<SectionKey, { chars: number; bullets: number; keep: 'first' | 'last' }> = {
    // Lasting facts come first in the list, so the start is kept.
    about: { chars: 1200, bullets: 20, keep: 'first' },
    relationship: { chars: 550, bullets: 8, keep: 'first' },
    // Threads are added as they come up, so the newest are at the end.
    threads: { chars: 550, bullets: 6, keep: 'last' },
};

export type ProfileSections = Record<SectionKey, string[]> & { aboutHeading: string };

function keyOf(heading: string): SectionKey | null {
    const h = heading.trim().toLowerCase();
    if (h.startsWith('about')) return 'about';
    if (h.startsWith('relationship')) return 'relationship';
    if (h.startsWith('open thread')) return 'threads';
    return null;
}

/** Splits a profile into its sections. Lines under an unknown heading are dropped. */
export function parseProfile(text: string): ProfileSections {
    const out: ProfileSections = { about: [], relationship: [], threads: [], aboutHeading: '' };
    let current: SectionKey | null = null;
    for (const raw of (text || '').split('\n')) {
        const line = raw.trim();
        const heading = line.match(/^#{1,3}\s+(.+)$/);
        if (heading) {
            current = keyOf(heading[1]);
            if (current === 'about' && !out.aboutHeading) out.aboutHeading = heading[1].trim();
            continue;
        }
        // "- ..." is the placeholder from the format shown to the model.
        if (!current || !line || /^[-*]\s*(\.\.\.|…|\(?(none|nothing|n\/a)[^)]*\)?\.?)?$/i.test(line)) continue;
        out[current].push(line.replace(/^\*\s+/, '- '));
    }
    return out;
}

export function sectionLength(lines: string[]): number {
    return lines.reduce((sum, line) => sum + line.length + 1, 0);
}

export function overLimit(key: SectionKey, lines: string[]): boolean {
    const limit = SECTION_LIMITS[key];
    return lines.length > limit.bullets || sectionLength(lines) > limit.chars;
}

/** Drops whole lines until the section fits. */
export function fitSection(key: SectionKey, lines: string[]): string[] {
    const limit = SECTION_LIMITS[key];
    const kept = [...lines];
    while (kept.length > 1 && (kept.length > limit.bullets || sectionLength(kept) > limit.chars)) {
        if (limit.keep === 'first') kept.pop(); else kept.shift();
    }
    if (kept.length === 1 && kept[0].length > limit.chars) kept[0] = kept[0].slice(0, limit.chars).trim();
    return kept;
}

export function formatProfile(sections: ProfileSections, userName: string): string {
    const part = (heading: string, lines: string[]) => `## ${heading}\n${lines.length ? lines.join('\n') : '- (none)'}`;
    return [
        part(sections.aboutHeading || `About ${userName}`, sections.about),
        part('Relationship', sections.relationship),
        part('Open threads', sections.threads),
    ].join('\n\n');
}
