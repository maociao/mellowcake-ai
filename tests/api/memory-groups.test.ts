import { afterEach, describe, expect, it, vi } from 'vitest';
import { HindsightClient } from '@vectorize-io/hindsight-client';
import { DELETE, PATCH } from '@/app/api/memories/[id]/route';
import { GET } from '@/app/api/memories/route';
import { memoryService, validMemoryRef } from '@/services/memory-service';
import { params, request } from '../helpers/fixtures';

afterEach(() => { vi.restoreAllMocks(); });

const fact = (id: string, doc: string, text = `fact ${id}`) => ({ id, text, date: '2026-12-30T19:00:00+00:00', document_id: doc });

/** A stand-in for Hindsight holding `docs`: document id -> its memories. Records every request. */
function hindsight(docs: Record<string, ReturnType<typeof fact>[]>, options: { ignoresFilter?: boolean } = {}) {
    const requests: { method: string; url: string; body?: unknown }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method || 'GET';
        requests.push({ method, url: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (method === 'GET' && url.pathname.endsWith('/documents')) {
            const ids = Object.keys(docs);
            const offset = Number(url.searchParams.get('offset') || 0);
            const limit = Number(url.searchParams.get('limit') || 10);
            return Response.json({ items: ids.slice(offset, offset + limit).map(id => ({ id, created_at: '2026-12-30T20:00:00+00:00', memory_unit_count: docs[id].length })), total: ids.length });
        }
        if (method === 'GET' && url.pathname.endsWith('/memories/list')) {
            const wanted = url.searchParams.get('document_id') || '';
            const items = options.ignoresFilter ? Object.values(docs).flat() : (docs[wanted] || []);
            return Response.json({ items, total: items.length });
        }
        if (method === 'PATCH' || method === 'DELETE') return Response.json({ success: true });
        return new Response('not found', { status: 404 });
    });
    return requests;
}

describe('memory groups', () => {
    it('lists each stretch of conversation whole, however the page is cut', async () => {
        const game = Array.from({ length: 29 }, (_, i) => fact(`g${i}`, 'session-1-msgs-10-55'));
        hindsight({ 'session-1-msgs-10-55': game, 'session-1-msgs-1-9': [fact('a', 'session-1-msgs-1-9')] });
        const res = await GET(request('/api/memories?characterId=7&view=groups&limit=1&offset=0'));
        const data = await res.json();
        expect(data.total).toBe(2);
        expect(data.groups).toHaveLength(1);
        expect(data.groups[0]).toMatchObject({ id: 'session-1-msgs-10-55', complete: true });
        expect(data.groups[0].memories).toHaveLength(29);
    });

    it('still shows each group whole on a Hindsight that ignores the document filter (0.2.1)', async () => {
        // 0.2.1 answers with the whole bank and names the document only inside chunk_id.
        const old = (id: string, doc: string) => ({ id, text: `fact ${id}`, date: '2026-12-30T19:00:00+00:00', chunk_id: `character_7_${doc}_0` });
        hindsight({ 'session-1-msgs-1-9': [old('a', 'session-1-msgs-1-9')], 'session-1-msgs-10-55': [old('b', 'session-1-msgs-10-55'), old('c', 'session-1-msgs-10-55')] } as never, { ignoresFilter: true });
        const { groups } = await memoryService.listGroups(7, 8, 0);
        expect(groups.map(group => [group.id, group.memories.map(m => m.id), group.complete])).toEqual([['session-1-msgs-1-9', ['a'], true], ['session-1-msgs-10-55', ['b', 'c'], true]]);
    });

    it('does not offer a group for deletion when the answer was cut short', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ items: [fact('a', 'one')], total: 900 }));
        expect((await memoryService.groupOf(7, 'one')).complete).toBe(false);
    });

    it('leaves out a stretch of conversation that left nothing to remember', async () => {
        hindsight({ empty: [], one: [fact('a', 'one')] });
        const { groups, total } = await memoryService.listGroups(7, 8, 0);
        expect(groups.map(group => group.id)).toEqual(['one']);
        expect(total).toBe(2);
    });

    it('answers a search with the whole group of each hit, the hits marked', async () => {
        hindsight({ one: [fact('a', 'one'), fact('b', 'one'), fact('c', 'one')], two: [fact('d', 'two')] });
        vi.spyOn(HindsightClient.prototype, 'recall').mockResolvedValue({ results: [
            { id: 'b', text: 'fact b', score: 0.9, document_id: 'one' },
            { id: 'd', text: 'fact d', score: 0.1, document_id: 'two' },
        ] } as never);
        const res = await GET(request('/api/memories?characterId=7&view=groups&search=dinner'));
        const { groups } = await res.json();
        expect(groups).toHaveLength(1);
        expect(groups[0].memories.map((m: { id: string; matched: boolean }) => [m.id, m.matched])).toEqual([['a', false], ['b', true], ['c', false]]);
    });

    it('says so when the memory service is down, instead of showing an empty list', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
        const res = await GET(request('/api/memories?characterId=7&view=groups'));
        expect(res.status).toBe(502);
    });

    it('is empty for a character that has no memory bank yet', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no bank', { status: 404 }));
        expect(await memoryService.listGroups(7)).toEqual({ groups: [], total: 0 });
    });
});

describe('removing memories', () => {
    it('takes one memory out of use and leaves its document alone', async () => {
        const requests = hindsight({});
        const res = await DELETE(request('/api/memories/3f2b8c1e-aaaa-bbbb-cccc-000000000001?characterId=7&mode=fact', 'DELETE'), params('3f2b8c1e-aaaa-bbbb-cccc-000000000001'));
        expect(res.status).toBe(204);
        expect(requests).toEqual([{ method: 'PATCH', url: '/v1/default/banks/character_7/memories/3f2b8c1e-aaaa-bbbb-cccc-000000000001', body: { state: 'invalidated', reason: 'Removed in the memory editor' } }]);
    });

    it('puts a removed memory back', async () => {
        const requests = hindsight({});
        const res = await PATCH(request('/api/memories/abc', 'PATCH', { restore: true, characterId: 7 }), params('abc'));
        expect(res.status).toBe(200);
        expect(requests[0]).toMatchObject({ method: 'PATCH', body: { state: 'valid' } });
    });

    it('says so when the memory service cannot remove single memories', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 405 }));
        const res = await DELETE(request('/api/memories/abc?characterId=7&mode=fact', 'DELETE'), params('abc'));
        expect(res.status).toBe(502);
    });

    it('deletes a whole document only when asked for by name, with the memories that were shown', async () => {
        const doc = 'session-1-msgs-10-55';
        const requests = hindsight({ [doc]: [fact('a', doc), fact('b', doc)] });
        const del = (query: string, body?: unknown) => DELETE(request(`/api/memories/${doc}?${query}`, 'DELETE', body), params(doc));
        expect((await del('characterId=7', { ids: ['a', 'b'] })).status).toBe(400);
        expect((await del('characterId=7abc&mode=document', { ids: ['a', 'b'] })).status).toBe(400);
        expect((await del('characterId=7&mode=document')).status).toBe(400);
        // The group holds something the user was not shown, or less than they were shown: nothing is deleted.
        expect((await del('characterId=7&mode=document', { ids: ['a'] })).status).toBe(409);
        expect((await del('characterId=7&mode=document', { ids: ['a', 'b', 'c'] })).status).toBe(409);
        expect((await del('characterId=7&mode=document', { ids: ['a', 'x'] })).status).toBe(409);
        expect(requests.filter(r => r.method === 'DELETE')).toEqual([]);
        expect((await del('characterId=7&mode=document', { ids: ['b', 'a'] })).status).toBe(204);
        expect(requests.filter(r => r.method === 'DELETE')).toEqual([{ method: 'DELETE', url: `/v1/default/banks/character_7/documents/${doc}`, body: undefined }]);
    });

    it('refuses an id that could reach another address of the memory service', async () => {
        const requests = hindsight({});
        for (const id of ['../../banks/character_8', 'a/b', '..', 'a?x=1', '', 'a b']) {
            expect(validMemoryRef(id)).toBe(false);
            const res = await DELETE(request('/api/memories/x?characterId=7&mode=document', 'DELETE', { ids: [] }), params(id));
            expect(res.status).toBe(400);
            expect((await DELETE(request('/api/memories/x?characterId=7&mode=fact', 'DELETE'), params(id))).status).toBe(400);
        }
        expect((await DELETE(request('/api/memories/abc?characterId=0&mode=document', 'DELETE', { ids: [] }), params('abc'))).status).toBe(400);
        expect(requests).toEqual([]);
        expect(validMemoryRef('session-12-msgs-100-140')).toBe(true);
        expect(validMemoryRef('0a1b2c3d-1111-2222-3333-444455556666')).toBe(true);
    });
});
