import { afterEach, describe, expect, it, vi } from 'vitest';

// A made-up key: with one set, Brave is asked first.
vi.hoisted(() => {
    process.env.WEB_SEARCH = 'true';
    process.env.BRAVE_API_KEY = 'test-key-not-real';
});

import { searchWeb } from '@/services/web-search';

afterEach(() => vi.unstubAllGlobals());

type Answer = { status?: number; body?: unknown } | Error;

/** Both search services, each answered from a fixed reply. Records what was asked. */
function services(brave: Answer, searxng: Answer) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        calls.push({ url: String(url), headers: init?.headers || {} });
        const answer = String(url).startsWith('https://api.search.brave.com/') ? brave : searxng;
        if (answer instanceof Error) throw answer;
        const status = answer.status ?? 200;
        return { ok: status >= 200 && status < 300, status, json: async () => answer.body };
    }));
    return calls;
}

const braveBody = {
    web: {
        results: [
            { url: 'https://a.example/x', title: 'A <strong>title</strong>', description: 'First &amp; best.', extra_snippets: ['More detail.', 'Even more.', 'Dropped.'] },
            { url: 'http://plain.example/', title: 'Not https', description: 'x' },
            { url: 'https://192.168.1.1/', title: 'Local', description: 'x' },
        ],
    },
    infobox: { results: [{ title: 'Thing', long_desc: 'A thing is a thing.' }] },
};
const searxngBody = { results: [{ url: 'https://s.example/', title: 'From SearXNG', content: 'fallback result' }] };

describe('search providers', () => {
    it('asks Brave first, with the key in the header and not in the address', async () => {
        const calls = services({ body: braveBody }, { body: searxngBody });

        const found = await searchWeb('what is a thing');

        expect(found.provider).toBe('brave');
        expect(found.hits).toEqual([{ url: 'https://a.example/x', title: 'A title', snippet: 'First & best. ... More detail. ... Even more.' }]);
        expect(found.answers).toEqual(['Thing: A thing is a thing.']);
        expect(calls).toHaveLength(1);
        expect(calls[0].headers['X-Subscription-Token']).toBe('test-key-not-real');
        expect(calls[0].url).not.toContain('test-key-not-real');
        expect(new URL(calls[0].url).searchParams.get('q')).toBe('what is a thing');
    });

    it('leaves no markup in titles and snippets, also from broken or nested tags', async () => {
        services({ body: { web: { results: [{ url: 'https://a.example/', title: '<scr<script>ipt>alert(1)</script> Title', description: 'Text <b>bold</b> <unfinished' }] } } }, { body: searxngBody });
        const [hit] = (await searchWeb('q')).hits;
        expect(hit.title + hit.snippet).not.toMatch(/[<>]/);
        expect(hit.title).toContain('Title');
        expect(hit.snippet).toContain('Text bold');
    });

    it('falls back to SearXNG when Brave refuses, fails or finds nothing', async () => {
        for (const brave of [{ status: 429, body: {} }, { status: 401, body: {} }, new Error('network down'), { body: { web: { results: [] } } }] as Answer[]) {
            const calls = services(brave, { body: searxngBody });
            const found = await searchWeb('q');
            expect(found.provider).toBe('searxng');
            expect(found.hits[0].title).toBe('From SearXNG');
            expect(calls).toHaveLength(2);
            // The key never goes to the other service.
            expect(JSON.stringify(calls[1])).not.toContain('test-key-not-real');
            vi.unstubAllGlobals();
        }
    });

    it('fails only when both are down', async () => {
        services(new Error('down'), new Error('also down'));
        await expect(searchWeb('q')).rejects.toThrow('also down');
    });
});
