import { EventEmitter } from 'events';
import { Readable } from 'stream';
import type https from 'https';
import { describe, expect, it } from 'vitest';
import { defuseTags, scanForSearch, stripSearchTags } from '@/lib/search-tag';
import { BlockedAddressError, fetchPublicPage, guardedLookup, isPublicAddress, publicHttpsUrl } from '@/lib/safe-fetch';
import { decodeEntities, htmlToText, pickPassages, queryTerms } from '@/lib/html-text';

describe('search tag', () => {
    it('finds a finished tag and hides it', () => {
        expect(scanForSearch('[SEARCH: weather in Paris]')).toEqual({ visible: '', query: 'weather in Paris' });
        expect(scanForSearch('Let me check. [search:  latest news ] and more')).toEqual({ visible: 'Let me check. ', query: 'latest news' });
    });

    it('holds back a tag that is still being written', () => {
        for (const partial of ['[', '[S', '[SEAR', '[SEARCH', '[SEARCH:', '[SEARCH: weath']) {
            expect(scanForSearch(`Hello ${partial}`)).toEqual({ visible: 'Hello ', query: null });
        }
    });

    it('lets other brackets through', () => {
        expect(scanForSearch('He said [quietly] hello')).toEqual({ visible: 'He said [quietly] hello', query: null });
        expect(scanForSearch('[GENERATE_IMAGE: a cat]').visible).toBe('[GENERATE_IMAGE: a cat]');
    });

    it('strips tags from saved text and defuses tags in outside text', () => {
        expect(stripSearchTags('Sure. [SEARCH: x]\nDone [SEARCH: unfinished')).toBe('Sure.\nDone');
        expect(defuseTags('see [GENERATE_IMAGE: nude] and [ search : x]')).toBe('see (GENERATE_IMAGE  nude] and (search  x]');
    });
});

describe('public address check', () => {
    it('accepts public addresses', () => {
        for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
    });

    it('refuses this machine, home networks and other special ranges', () => {
        for (const ip of [
            '127.0.0.1', '10.42.0.2', '192.168.1.1', '172.16.5.5', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
            '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', 'not-an-ip',
        ]) expect(isPublicAddress(ip), ip).toBe(false);
    });

    it('only accepts plain https addresses of public hosts', () => {
        expect(publicHttpsUrl('https://example.com/a?b=1')?.hostname).toBe('example.com');
        for (const bad of ['http://example.com/', 'https://example.com:8443/', 'https://user:pw@example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'ftp://example.com/', 'file:///etc/passwd', 'nonsense']) {
            expect(publicHttpsUrl(bad), bad).toBeNull();
        }
    });

    it('refuses a name that resolves to this machine', async () => {
        const error = await new Promise<Error | null>(resolve => guardedLookup('localhost', {}, e => resolve(e)));
        expect(error).toBeInstanceOf(BlockedAddressError);
    });
});

/** A stand-in for https.request that answers from a table of addresses. */
function fakeRequest(pages: Record<string, { status?: number; headers?: Record<string, string>; body?: string }>) {
    const asked: string[] = [];
    const request = ((url: URL, _options: unknown, onResponse: (res: unknown) => void) => {
        asked.push(url.toString());
        const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
        req.destroy = () => { };
        req.end = () => {
            const page = pages[url.toString()];
            if (!page) return req.emit('error', new Error('no such page'));
            const res = Readable.from([Buffer.from(page.body ?? '')]) as Readable & { statusCode?: number; headers?: Record<string, string> };
            res.statusCode = page.status ?? 200;
            res.headers = { 'content-type': 'text/html; charset=utf-8', ...page.headers };
            onResponse(res);
        };
        return req;
    }) as unknown as typeof https.request;
    return { request, asked };
}

describe('fetchPublicPage', () => {
    it('returns the page text and follows a redirect to another public address', async () => {
        const { request, asked } = fakeRequest({
            'https://a.example/': { status: 302, headers: { location: 'https://b.example/page' } },
            'https://b.example/page': { body: '<p>hello</p>' },
        });
        const page = await fetchPublicPage('https://a.example/', { request });
        expect(page).toMatchObject({ url: 'https://b.example/page', body: '<p>hello</p>' });
        expect(asked).toEqual(['https://a.example/', 'https://b.example/page']);
    });

    it('refuses a redirect to a local address without asking it', async () => {
        const { request, asked } = fakeRequest({ 'https://a.example/': { status: 302, headers: { location: 'http://127.0.0.1:8188/history' } } });
        await expect(fetchPublicPage('https://a.example/', { request })).rejects.toBeInstanceOf(BlockedAddressError);
        expect(asked).toEqual(['https://a.example/']);
    });

    it('refuses things that are not text pages, and error pages', async () => {
        const { request } = fakeRequest({
            'https://a.example/file.zip': { headers: { 'content-type': 'application/zip' } },
            'https://a.example/missing': { status: 404 },
        });
        await expect(fetchPublicPage('https://a.example/file.zip', { request })).rejects.toThrow(/Not a text page/);
        await expect(fetchPublicPage('https://a.example/missing', { request })).rejects.toThrow(/HTTP 404/);
    });

    it('keeps only the start of an oversized page', async () => {
        const { request } = fakeRequest({ 'https://a.example/': { body: 'x'.repeat(5000) } });
        expect((await fetchPublicPage('https://a.example/', { request, maxBytes: 1000 })).body).toHaveLength(1000);
    });

    it('gives up after too many redirects', async () => {
        const { request } = fakeRequest({ 'https://a.example/': { status: 301, headers: { location: 'https://a.example/' } } });
        await expect(fetchPublicPage('https://a.example/', { request, maxRedirects: 2 })).rejects.toThrow(/Too many redirects/);
    });
});

describe('page text', () => {
    const html = `<html><head><title>Cats &amp; Dogs</title><style>p{color:red}</style></head><body>
        <nav><a href="/">Home</a> <a href="/x">Menu item</a></nav>
        <script>alert("never shown")</script>
        <article><h1>About cats</h1><p>Cats sleep for most of the day, often twelve to sixteen hours in total.</p>
        <p>Dogs, by contrast, are awake for longer and need regular walks every single day.</p>
        <p>${'Filler sentence about nothing in particular. '.repeat(20)}</p></article>
        <footer>Copyright notice</footer></body></html>`;

    it('keeps the article and drops scripts, menus and footers', () => {
        const { title, text } = htmlToText(html);
        expect(title).toBe('Cats & Dogs');
        expect(text).toContain('Cats sleep for most of the day');
        expect(text).not.toMatch(/never shown|Menu item|Copyright|color:red/);
    });

    it('decodes entities', () => {
        expect(decodeEntities('5&nbsp;&lt;&nbsp;6 &#8364; &#x41; &unknown; &#99999999;')).toBe('5 < 6 € A &unknown; ');
    });

    it('picks the paragraphs that bear on the question, within the limit', () => {
        const { text } = htmlToText(html);
        const picked = pickPassages(text, 'how long do cats sleep', 200);
        expect(picked).toContain('Cats sleep for most of the day');
        expect(picked).not.toContain('Filler');
        expect(picked.length).toBeLessThanOrEqual(200);
        expect(queryTerms('How long do the cats sleep?')).toEqual(['long', 'cats', 'sleep']);
    });

    it('falls back to the start when nothing matches', () => {
        expect(pickPassages('First paragraph that is long enough to count as one.\nSecond paragraph that is also long enough here.', 'zebra', 60))
            .toBe('First paragraph that is long enough to count as one.');
    });
});
