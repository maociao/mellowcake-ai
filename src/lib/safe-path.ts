import path from 'path';

/**
 * A plain file name taken from a request (URL segment, form field, JSON body), or null if it is
 * anything else. Request values must never choose a directory: "../../.env.local" and friends
 * are refused here rather than cleaned up, so a caller can only ever name a file inside the
 * folder it joins the result to.
 */
export function safeFileName(name: unknown): string | null {
    if (typeof name !== 'string' || name.length === 0 || name.length > 255) return null;
    if (name === '.' || name === '..') return null;
    if (/[/\\\0]/.test(name) || name !== path.basename(name)) return null;
    return name;
}

/** The path of `name` inside `dir`, or null when `name` is not a plain file name. */
export function fileInside(dir: string, name: unknown): string | null {
    const safe = safeFileName(name);
    if (!safe) return null;
    const full = path.resolve(dir, safe);
    return full.startsWith(path.resolve(dir) + path.sep) ? full : null;
}

/** A file name made only of letters, digits, dot, dash and underscore, for names we build ourselves. */
export function cleanFileName(name: string, fallback = 'file'): string {
    const cleaned = path.basename(name || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    return cleaned || fallback;
}

/**
 * The file a stored path such as "/videos/a.mp4" refers to under public/, or null if the path
 * would resolve anywhere else. Stored paths can be set through the API, so deletes must check.
 */
export function insidePublic(storedPath: unknown): string | null {
    if (typeof storedPath !== 'string' || !storedPath || storedPath.includes('\0')) return null;
    const root = path.resolve(process.cwd(), 'public');
    const full = path.resolve(root, storedPath.replace(/^[/\\]+/, ''));
    return full.startsWith(root + path.sep) ? full : null;
}
