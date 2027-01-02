/**
 * Whether an address in a line of text is a picture this app serves itself. A line written by a
 * model must not make the browser fetch an outside address.
 *
 * Said as a list of what is allowed. A test for "starts with one slash" let `/\host/x.png`
 * through, and a tab after the slash too: a browser reads both as another site.
 */
export const isOwnPicture = (src: string): boolean => /^\/api\/avatars\/[A-Za-z0-9._-]+$/.test(src);
