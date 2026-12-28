/**
 * The chat model asks for an internet search by writing [SEARCH: some query], the same way it
 * asks for a picture. These helpers find that tag in text that is still being streamed.
 */

const COMPLETE = /\[SEARCH:\s*([^\]\n]{2,200})\]/i;
/** A tag that has started but not finished, at the very end of the text. */
const PARTIAL = /\[(?:S(?:E(?:A(?:R(?:C(?:H(?::[^\]\n]*)?)?)?)?)?)?)?$/i;

export type SearchScan = {
    /** Text that is safe to show: everything before a tag, complete or still being written. */
    visible: string;
    /** The query, once a whole tag has arrived. */
    query: string | null;
};

export function scanForSearch(raw: string): SearchScan {
    const complete = COMPLETE.exec(raw);
    if (complete) return { visible: raw.slice(0, complete.index), query: complete[1].trim() };
    const partial = PARTIAL.exec(raw);
    return { visible: partial ? raw.slice(0, partial.index) : raw, query: null };
}

/** Removes every search tag, for text that is saved, shown or put back into a prompt. */
export function stripSearchTags(text: string): string {
    return (text || '').replace(/\[SEARCH:[^\]\n]*\]?/gi, '').replace(/[ \t]+\n/g, '\n').trim();
}

/**
 * Text from the internet must not be able to trigger the app's own tags (a page that says
 * "[GENERATE_IMAGE: ...]" would otherwise queue a picture).
 */
export function defuseTags(text: string): string {
    return (text || '').replace(/\[\s*(SEARCH|GENERATE_IMAGE)\s*:/gi, '($1 ');
}
