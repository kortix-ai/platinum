import { afterEach, expect, mock, test } from 'bun:test';
process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';
let granted = false;
const config = await import('./config');
mock.module('./config', () => ({ ...config,
  orgGrantedRegions: () => granted ? ['us-east'] : [],
  orgMayUseRegion: (_org: string, region: string) => region === 'eu-west' || granted,
  cfgJson: (key: string) => key === config.K.REGIONS ? {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US', datacenters: ['us-east'], api_origin: 'https://us.example.test' },
  } : config.cfgJson(key),
}));
const { sandboxListPeers, regionalSandboxPages, mergeRows } = await import('./regionFanout');
const ctx = (query = '', proxied = false) => ({
  req: { url: 'https://eu.example.test/v1/sandboxes'+query,
    query: (key: string) => new URLSearchParams(query).get(key) ?? undefined,
    header: (key: string) => ({ authorization: 'Bearer tenant-fixture', cookie: 'session=fixture', 'x-pt-proxied': proxied ? '1' : undefined } as any)[key] },
  get: () => ({ role: 'org', orgId: 'org_fixture' }),
}) as any;
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; granted = false; });

test('ordinary EU list stays local; US-enabled tenant gets one unified list without client options', () => {
  expect(sandboxListPeers(ctx())).toEqual([]);
  granted = true;
  expect(sandboxListPeers(ctx())).toEqual(['us-east']);
  expect(sandboxListPeers(ctx('?regions=local'))).toEqual([]);
  expect(sandboxListPeers(ctx('', true))).toEqual([]);
  granted = false;
  expect(sandboxListPeers(ctx('?regions=all'))).toEqual(['us-east']);
});

test('global offset applies once after chronological merge; totals are not truncated to the fetched prefix', async () => {
  globalThis.fetch = (async (url: string, init: any) => {
    const target = new URL(url);
    expect(target.searchParams.get('offset')).toBe('0');
    expect(target.searchParams.get('limit')).toBe('4');
    expect(target.searchParams.get('state')).toBe('running');
    expect(init.headers.authorization).toBe('Bearer tenant-fixture');
    expect(init.headers['x-pt-proxied']).toBe('1');
    return Response.json({ rows: [9,7,5,3].map(n => ({ id: 'us'+n, createdAt: '2026-01-0'+n })), total: 5, has_more: true });
  }) as any;
  const peers = await regionalSandboxPages(ctx('?state=running&offset=2&limit=2'), ['us-east'], 4);
  const local = [8,6,4,2].map(n => ({ id: 'eu'+n, createdAt: new Date('2026-01-0'+n) }));
  const merged = mergeRows(local, peers, { sortKey: 'createdAt' });
  expect(merged.rows.slice(2,4).map(r => r.id)).toEqual(['us7','eu6']);
  expect(peers[0].total).toBe(5);
  expect(merged.unavailable).toEqual([]);
});

test('deep pages collect bounded regional prefixes, preserving filters and avoiding missing rows', async () => {
  const rows = Array.from({length:253},(_,i)=>({id:'us'+i,createdAt:String(999-i)}));
  const pages: number[][] = [];
  globalThis.fetch = (async (url: string) => {
    const query = new URL(url).searchParams;
    const offset=Number(query.get('offset')),limit=Number(query.get('limit'));
    pages.push([offset,limit]);
    expect(query.get('runtime')).toBe('microvm');
    return Response.json({rows:rows.slice(offset,offset+limit),total:253,has_more:offset+limit<253});
  }) as any;
  const [peer] = await regionalSandboxPages(ctx('?offset=220&runtime=microvm'), ['us-east'], 240);
  expect(pages).toEqual([[0,200],[200,40]]);
  expect(peer.rows).toEqual(rows.slice(0,240));
  expect(peer.total).toBe(253);
});

test('malformed, denied and non-progressing pages name the missing region', async () => {
  for (const response of [Response.json({}), new Response('',{status:403}), Response.json({rows:[],total:50,has_more:true})]) {
    globalThis.fetch = (async () => response) as any;
    const [peer] = await regionalSandboxPages(ctx(), ['us-east'], 50);
    expect(peer.ok).toBe(false);expect(peer.region).toBe('us-east');expect(peer.rows).toEqual([]);
  }
});
