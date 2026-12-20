/**
 * Call mode: turning a reply that is still being written into pieces that can be spoken.
 */

/**
 * The part of a reply that should be spoken: no *actions*, image tags, markdown or emoji.
 * While the reply is still streaming (`complete` false), an action or tag that has been
 * opened but not closed yet is held back, together with everything after it.
 */
export function speakableText(raw: string, complete: boolean): string {
    let text = (raw || '').trimStart();

    // Image tags: closed ones are removed; an unclosed one hides the rest.
    text = text.replace(/\[GENERATE_IMAGE:[^\]]*\]/g, ' ');
    const openTag = text.indexOf('[GENERATE_IMAGE');
    if (openTag !== -1) text = text.slice(0, openTag);

    // Actions between single asterisks. Bold (**word**) is speech and only loses its markers.
    text = text.replace(/\*\*/g, '');
    text = text.replace(/\*[^*]*\*/g, ' ');
    const openAction = text.indexOf('*');
    if (openAction !== -1) text = complete ? text.replace(/\*/g, ' ') : text.slice(0, openAction);

    return text
        .replace(/[_`#>]/g, '')
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/\s+/g, ' ')
        .trimStart();
}

// Every clip has a fixed cost of a few seconds, so very short pieces are not worth their own clip.
const FIRST_MIN_CHARS = 20;
const LATER_MIN_CHARS = 60;
// End of a sentence, including closing quotes or brackets, followed by a space.
const BOUNDARY = /[.!?…]+["')\]]*\s/g;

/**
 * The next piece of `speakable` (from index `from`) that ends on a sentence boundary, or null
 * if no complete sentence is waiting yet. The first piece of a reply may be short so the
 * character starts speaking quickly; later pieces are longer so the speech flows.
 */
export function nextSpeechChunk(speakable: string, from: number, first: boolean): { text: string; end: number } | null {
    const min = first ? FIRST_MIN_CHARS : LATER_MIN_CHARS;
    BOUNDARY.lastIndex = from;
    let match: RegExpExecArray | null;
    while ((match = BOUNDARY.exec(speakable)) !== null) {
        const end = match.index + match[0].length;
        const text = speakable.slice(from, end).trim();
        if (text.length >= min) return { text, end };
    }
    return null;
}

/**
 * The reply as it is saved after a call turn: spoken words only, ending on a finished sentence.
 * A reply that ran into the length limit loses its unfinished last sentence instead of stopping mid-word.
 */
export function callReply(raw: string): string {
    const text = speakableText(raw, true).trim();
    if (/[.!?…]["')\]]*$/.test(text)) return text;
    let end = -1;
    for (const match of text.matchAll(/[.!?…]+["')\]]*(?=\s)/g)) end = match.index + match[0].length;
    return end > 0 ? text.slice(0, end) : text;
}
