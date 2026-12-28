import dns from 'dns';
import https from 'https';
import net from 'net';
import zlib from 'zlib';
import type { IncomingMessage } from 'http';

/**
 * Fetching pages a search turned up means connecting to addresses chosen by strangers. This
 * module only ever makes https requests to public internet addresses: never to this machine,
 * the home network or the other local services. The address is checked at the moment of
 * connecting, so a name that resolves to a private address is refused whatever it claimed before.
 */

const blocked = new net.BlockList();
for (const [prefix, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [
    ['::', 127], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(prefix, bits, 'ipv6');

/** True for an address on the public internet. */
export function isPublicAddress(address: string): boolean {
    const family = net.isIP(address);
    if (family === 4) return !blocked.check(address, 'ipv4');
    if (family !== 6) return false;
    // An IPv4 address written as IPv6 (::ffff:10.0.0.1) is judged as the IPv4 address it is.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
    if (/^::ffff:/i.test(address)) return false;
    return !blocked.check(address, 'ipv6');
}

export class BlockedAddressError extends Error {
    constructor(host: string) {
        super(`${host} is not a public internet address`);
        this.name = 'BlockedAddressError';
    }
}

/** DNS lookup that refuses a name when any of its addresses is not public. Used at connect time. */
export const guardedLookup: net.LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error, '', 0);
        const list = addresses as dns.LookupAddress[];
        if (list.length === 0 || list.some(entry => !isPublicAddress(entry.address))) {
            return callback(new BlockedAddressError(hostname), '', 0);
        }
        if ((options as dns.LookupAllOptions).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
        callback(null, list[0].address, list[0].family);
    });
};

/** The URL if it is one this module will fetch: https, standard port, no login part, public host. */
export function publicHttpsUrl(value: string): URL | null {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password) return null;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !isPublicAddress(host)) return null;
    return url;
}

export type FetchedPage = { url: string; contentType: string; body: string };

export type SafeFetchOptions = {
    timeoutMs?: number;
    /** Largest body kept, after decompression. The rest of a longer page is dropped. */
    maxBytes?: number;
    maxRedirects?: number;
    /** For tests. */
    request?: typeof https.request;
};

function decoded(response: IncomingMessage): NodeJS.ReadableStream {
    const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
    if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
    if (encoding === 'deflate') return response.pipe(zlib.createInflate());
    if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
    return response;
}

function getOnce(url: URL, options: Required<Omit<SafeFetchOptions, 'maxRedirects'>>, deadline: number) {
    return new Promise<{ redirect?: string; page?: FetchedPage }>((resolve, reject) => {
        const left = deadline - Date.now();
        if (left <= 0) return reject(new Error('Timed out'));
        const request = options.request(url, {
            method: 'GET',
            lookup: guardedLookup,
            timeout: left,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; personal-assistant-fetcher)',
                'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9',
                'Accept-Language': 'en',
                'Accept-Encoding': 'gzip, deflate, br',
            },
        }, response => {
            const status = response.statusCode || 0;
            if (status >= 300 && status < 400 && response.headers.location) {
                response.resume();
                return resolve({ redirect: new URL(response.headers.location, url).toString() });
            }
            const contentType = String(response.headers['content-type'] || '').toLowerCase();
            if (status !== 200 || !/^(text\/html|text\/plain|application\/xhtml\+xml)/.test(contentType)) {
                response.resume();
                return reject(new Error(status !== 200 ? `HTTP ${status}` : `Not a text page (${contentType || 'unknown type'})`));
            }
            const chunks: Buffer[] = [];
            let size = 0;
            const body = decoded(response);
            const finish = () => {
                const charset = /charset=["']?([\w-]+)/.exec(contentType)?.[1] || 'utf-8';
                let text: string;
                try {
                    text = new TextDecoder(charset).decode(Buffer.concat(chunks));
                } catch {
                    text = Buffer.concat(chunks).toString('utf8');
                }
                resolve({ page: { url: url.toString(), contentType, body: text } });
            };
            body.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > options.maxBytes) {
                    chunks.push(chunk.subarray(0, chunk.length - (size - options.maxBytes)));
                    request.destroy();
                    return finish();
                }
                chunks.push(chunk);
            });
            body.on('end', finish);
            body.on('error', reject);
        });
        const timer = setTimeout(() => request.destroy(new Error('Timed out')), left);
        request.on('timeout', () => request.destroy(new Error('Timed out')));
        request.on('error', reject);
        request.on('close', () => clearTimeout(timer));
        request.end();
    });
}

/** GET a public https page as text. Every redirect is checked the same way as the first address. */
export async function fetchPublicPage(address: string, options: SafeFetchOptions = {}): Promise<FetchedPage> {
    const settings = {
        timeoutMs: options.timeoutMs ?? 8000,
        maxBytes: options.maxBytes ?? 1_500_000,
        request: options.request ?? https.request,
    };
    const deadline = Date.now() + settings.timeoutMs;
    let next = address;
    for (let hop = 0; hop <= (options.maxRedirects ?? 3); hop++) {
        const url = publicHttpsUrl(next);
        if (!url) throw new BlockedAddressError(next.slice(0, 120));
        const result = await getOnce(url, settings, deadline);
        if (result.page) return result.page;
        next = result.redirect as string;
    }
    throw new Error('Too many redirects');
}
