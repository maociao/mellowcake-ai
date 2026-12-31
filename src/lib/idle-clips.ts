/** What the idle players need from a row of `GET /api/videos`. */
export interface IdleVideo { kind?: string | null; enabled?: boolean | null; lookId?: number | null; filePath?: string | null }

/**
 * The switched-on idle loops of a character, per look. Loops of one look start and end on the
 * same picture and can follow each other; loops of different looks cannot, so they are never mixed.
 */
export function idleClipsByLook(videos: IdleVideo[]): Map<number, string[]> {
    const byLook = new Map<number, string[]>();
    for (const v of Array.isArray(videos) ? videos : []) {
        if (v?.kind !== 'idle' || v.enabled === false || !v.filePath) continue;
        // Loops made before looks existed have none; they play together as look 0.
        const lookId = v.lookId ?? 0;
        byLook.set(lookId, [...(byLook.get(lookId) || []), v.filePath]);
    }
    return byLook;
}

/** The look after `current` in the list, going round; the first when `current` is not in it. */
export function nextLook(lookIds: number[], current: number | null): number | null {
    if (!lookIds.length) return null;
    const at = current == null ? -1 : lookIds.indexOf(current);
    return lookIds[(at + 1) % lookIds.length];
}

export function shuffled<T>(items: T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}
