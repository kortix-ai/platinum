// A browser list merged across regions (regionFanout.ts) asks each other region for its share
// with the caller's own query string, so a metadata[key]=value filter reaches every region's
// query, and the peer reads back exactly the filter the caller sent.
import { test, expect } from 'bun:test';
import { regionalSandboxPages } from '../regionFanout';
import { metadataFilter } from './metadata';

test('a region asked for its share of a filtered list gets the same metadata filter', async () => {
  const asked: URL[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(new URL(String(input)));
    return Response.json({ rows: [{ id: 'brw_peer', created_at: '2026-12-02T00:00:00.000Z' }], total: 1, has_more: false });
  }) as typeof fetch;
  try {
    const url = 'https://eu.example.test/v1/browsers?metadata%5Bowner%5D=u%201&metadata[team]=a&regions=all&limit=5&offset=10';
    const c = {
      req: { url, header: (n: string) => (n === 'authorization' ? 'Bearer pt_live_fixture' : undefined) },
      get: () => ({ orgId: 'org_fixture' }),
    };
    const [reply] = await regionalSandboxPages(c as any, ['us-east'], 15);
    expect(reply).toMatchObject({ region: 'us-east', ok: true, total: 1 });
    expect(asked).toHaveLength(1);
    const q = asked[0].searchParams;
    expect([q.get('metadata[owner]'), q.get('metadata[team]')]).toEqual(['u 1', 'a']);
    // The peer answers for itself, from the start of its own list.
    expect([q.get('regions'), q.get('limit'), q.get('offset'), q.get('paginated')]).toEqual([null, '15', '0', 'true']);
    const queries: Record<string, string[]> = {};
    for (const [k, v] of q) (queries[k] ??= []).push(v);
    expect(metadataFilter(queries)).toEqual({ match: { owner: 'u 1', team: 'a' } });
  } finally {
    globalThis.fetch = realFetch;
  }
});
