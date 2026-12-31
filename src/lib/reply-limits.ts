/**
 * How long a chat reply may get before it is cut. These are ceilings against a reply that runs
 * away, not a length to aim for: the prompt asks for short replies, and a cut reply is a
 * thought broken off mid-list. Both can be changed in the settings.
 */
export const DEFAULT_REPLY_TOKENS = 600;
/** The same ceiling in characters (about four to a token). */
export const DEFAULT_REPLY_CHARS = 2400;

/** The ceilings before they were raised; stored settings still at these values are moved up. */
export const OLD_REPLY_TOKENS = 200;
export const OLD_REPLY_CHARS = 800;

/**
 * Settings kept in the browser from before the ceilings were raised. Only values still at the
 * old defaults are changed; a limit someone chose themselves is left alone.
 */
export function raiseOldReplyLimits<T extends { num_predict?: unknown; trimLength?: unknown }>(stored: T): T {
    const next = { ...stored };
    if (next.num_predict === OLD_REPLY_TOKENS) next.num_predict = DEFAULT_REPLY_TOKENS;
    if (next.trimLength === OLD_REPLY_CHARS) next.trimLength = DEFAULT_REPLY_CHARS;
    return next;
}
