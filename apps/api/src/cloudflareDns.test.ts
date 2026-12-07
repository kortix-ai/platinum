// The CP's Cloudflare writes (cloudflareDns.ts): only names under the direct suffix, records found
// by exact name and type before any change, and a delete removes only what it looked up.
import { test, expect } from 'bun:test';
import { makeCloudflareDns, underSuffix, DnsRefused } from './cloudflareDns';

const SUFFIX = 'h.sbx-dev.platinum.dev';

test('the fence: strictly under h.<sandbox domain>, nothing else in the zone', () => {
  for (const ok of ['*.abc.h.sbx-dev.platinum.dev', '_acme-challenge.abc.h.sbx-dev.platinum.dev', 'x.h.sbx-dev.platinum.dev']) expect({ ok, v: underSuffix(ok, SUFFIX) }).toEqual({ ok, v: true });
  for (const bad of ['h.sbx-dev.platinum.dev', 'api.platinum.dev', 'platinum.dev', '*.sbx-dev.platinum.dev', 'evil.h.sbx-dev.platinum.dev.attacker.com',
    'xh.sbx-dev.platinum.dev', 'a..h.sbx-dev.platinum.dev', 'a b.h.sbx-dev.platinum.dev']) expect({ bad, v: underSuffix(bad, SUFFIX) }).toEqual({ bad, v: false });
});

function fakeCf(records: { id: string; type: string; name: string; content: string }[]) {
  const calls: string[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    const method = init.method ?? 'GET';
    expect(init.headers.authorization).toBe('Bearer cf-token');
    calls.push(`${method} ${u.pathname}${u.search ? '?' + u.searchParams.get('type') + ' ' + u.searchParams.get('name') : ''}`);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (u.pathname === '/client/v4/zones') return ok([{ id: 'z1', name: u.searchParams.get('name') }]);
    if (u.pathname === '/client/v4/zones/z1/dns_records' && method === 'GET') {
      return ok(records.filter((r) => r.type === u.searchParams.get('type') && r.name.startsWith(String(u.searchParams.get('name')))));
    }
    if (u.pathname === '/client/v4/zones/z1/dns_records' && method === 'POST') {
      const b = JSON.parse(init.body);
      expect(b.proxied).toBe(false);
      records.push({ id: `r${records.length + 1}`, type: b.type, name: b.name, content: b.content });
      return ok({});
    }
    const m = /^\/client\/v4\/zones\/z1\/dns_records\/(\w+)$/.exec(u.pathname);
    if (m && method === 'PUT') { const r = records.find((x) => x.id === m[1])!; r.content = JSON.parse(init.body).content; return ok({}); }
    if (m && method === 'DELETE') { records.splice(records.findIndex((x) => x.id === m[1]), 1); return ok({}); }
    return Response.json({ success: false, errors: [{ message: 'no' }] }, { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, records };
}

test('A: created DNS-only, moved when the address changes, removed by exact name; a lookalike record is left alone', async () => {
  const f = fakeCf([{ id: 'keep', type: 'A', name: '*.abc.h.sbx-dev.platinum.dev.other', content: '9.9.9.9' }]);
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum.dev', suffix: SUFFIX, fetchImpl: f.fetchImpl });
  const name = '*.abc.h.sbx-dev.platinum.dev';
  expect(await dns.upsertA(name, '1.2.3.4')).toBe('created');
  expect(await dns.upsertA(name, '1.2.3.4')).toBe('unchanged');
  expect(await dns.upsertA(name, '5.6.7.8')).toBe('updated');
  expect(f.records.filter((r) => r.name === name).map((r) => r.content)).toEqual(['5.6.7.8']);
  expect(await dns.removeA(name)).toBe(1);
  expect(f.records.map((r) => r.id)).toEqual(['keep']);
});

test('TXT: added and removed by value; nothing outside the suffix is ever written', async () => {
  const f = fakeCf([{ id: 'other', type: 'TXT', name: '_acme-challenge.abc.h.sbx-dev.platinum.dev', content: '"someone-elses-value-aaaaaaaaaaaa"' }]);
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum.dev', suffix: SUFFIX, fetchImpl: f.fetchImpl });
  const v = 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCD';
  await dns.addTxt('_acme-challenge.abc.h.sbx-dev.platinum.dev', v);
  expect(await dns.removeTxt('_acme-challenge.abc.h.sbx-dev.platinum.dev', v)).toBe(1);
  expect(f.records.map((r) => r.id)).toEqual(['other']);
  const before = f.calls.length;
  for (const [what, p] of [
    ['A api', () => dns.upsertA('api.platinum.dev', '1.2.3.4')],
    ['A apex', () => dns.upsertA('platinum.dev', '1.2.3.4')],
    ['A region wildcard', () => dns.upsertA('*.sbx-dev.platinum.dev', '1.2.3.4')],
    ['remove api', () => dns.removeA('api.platinum.dev')],
    ['TXT apex', () => dns.addTxt('_acme-challenge.platinum.dev', v)],
    ['A not an ip', () => dns.upsertA('*.abc.h.sbx-dev.platinum.dev', 'example.com')],
  ] as const) await expect((p as () => Promise<unknown>)()).rejects.toBeInstanceOf(DnsRefused);
  expect(f.calls.length).toBe(before);
});

test('the TXT wait asks the zone\'s nameservers until the value is served, and gives up on time', async () => {
  const { waitForTxt } = await import('./cloudflareDns');
  let asks = 0;
  const names: string[] = [];
  const seen = await waitForTxt('_acme-challenge.x.h.sbx-dev.platinum.dev', 'v-1', { sleep: async () => {}, maxMs: 5_000,
    resolver: { resolveTxt: async (n) => { names.push(n); return ++asks < 3 ? [['other']] : [['v-', '1']]; } } });
  expect(seen).toBe(true);
  expect(asks).toBe(3);
  // Every query is the same name, case aside (a cached NXDOMAIN keyed on the string is missed).
  for (const n of names) expect(n.toLowerCase()).toBe('_acme-challenge.x.h.sbx-dev.platinum.dev');
  expect(await waitForTxt('n', 'v', { maxMs: 30, sleep: (ms) => Bun.sleep(Math.min(ms, 10)), resolver: { resolveTxt: async () => { throw new Error('ENOTFOUND'); } } })).toBe(false);
});
