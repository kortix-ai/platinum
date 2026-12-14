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

function fakeCf(records: { id: string; type: string; name: string; content: string; comment?: string }[]) {
  const calls: string[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    const method = init.method ?? 'GET';
    expect(init.headers.authorization).toBe('Bearer cf-token');
    calls.push(`${method} ${u.pathname}${u.search ? '?' + u.searchParams.get('type') + ' ' + u.searchParams.get('name') : ''}`);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (u.pathname === '/client/v4/zones') return ok([{ id: 'z1', name: u.searchParams.get('name') }]);
    if (u.pathname === '/client/v4/zones/z1/dns_records' && method === 'GET') {
      const name = u.searchParams.get('name');
      const all = records.filter((r) => r.type === u.searchParams.get('type') && (name === null || r.name.startsWith(name)));
      const per = Number(u.searchParams.get('per_page') ?? 50), page = Number(u.searchParams.get('page') ?? 1);
      return ok(all.slice((page - 1) * per, page * per));
    }
    if (u.pathname === '/client/v4/zones/z1/dns_records' && method === 'POST') {
      const b = JSON.parse(init.body);
      expect(b.proxied).toBe(false);
      records.push({ id: `r${records.length + 1}`, type: b.type, name: b.name, content: b.content, comment: b.comment });
      return ok({});
    }
    const m = /^\/client\/v4\/zones\/z1\/dns_records\/(\w+)$/.exec(u.pathname);
    if (m && method === 'PUT') { const r = records.find((x) => x.id === m[1])!; const b = JSON.parse(init.body); r.content = b.content; r.comment = b.comment; return ok({}); }
    if (m && method === 'DELETE') { records.splice(records.findIndex((x) => x.id === m[1]), 1); return ok({}); }
    if (m && method === 'PATCH') { const r = records.find((x) => x.id === m[1])!; Object.assign(r, JSON.parse(init.body)); return ok({}); }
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

test('listA: every A record under the suffix, across pages, nothing else; deleteA only under the suffix; comments name region and host', async () => {
  const { directRecordComment, parseRecordComment } = await import('./cloudflareDns');
  const recs = Array.from({ length: 230 }, (_, i) => ({ id: `a${i}`, type: 'A', name: `*.h${i}.${SUFFIX}`, content: '1.2.3.4' }));
  recs.push({ id: 'api', type: 'A', name: 'api.platinum.dev', content: '5.5.5.5' }, { id: 't', type: 'TXT', name: `_acme-challenge.h1.${SUFFIX}`, content: 'v' });
  const f = fakeCf(recs);
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum.dev', suffix: SUFFIX, fetchImpl: f.fetchImpl });
  const listed = await dns.listA();
  expect(listed.length).toBe(230);
  expect(listed.some((r) => r.name === 'api.platinum.dev')).toBe(false);
  await expect(dns.deleteA({ id: 'api', type: 'A', name: 'api.platinum.dev', content: '5.5.5.5' })).rejects.toThrow(/refusing/);
  await dns.deleteA(listed[0]!);
  expect(f.records.some((r) => r.id === 'a0')).toBe(false);
  const tag = { install: 'pt-staging', region: 'us-east', suffix: SUFFIX, hostId: 'host_01ABC' };
  expect(parseRecordComment(directRecordComment(tag))).toEqual(tag);
  expect(parseRecordComment(directRecordComment({ ...tag, install: '', region: '' }))).toEqual({ ...tag, install: 'none', region: 'single' });
  // The round-2 tag (lane=, from an unset PT_ENV): not this code's any more, left alone.
  expect(parseRecordComment(`platinum direct routing lane=dev region=single suffix=${SUFFIX} host=host_01ABC`)).toBeNull();
  // Untagged, or tagged before lanes and suffixes were named: not this code's to touch.
  expect(parseRecordComment('platinum direct routing (apps/api/src/directCert.ts)')).toBeNull();
  expect(parseRecordComment('platinum direct routing region=us-east host=host_01ABC')).toBeNull();
  // An upsert carries the comment, and a record without it is not "unchanged".
  const name = `*.tagged.${SUFFIX}`;
  expect(await dns.upsertA(name, '1.2.3.4')).toBe('created');
  const c = directRecordComment({ install: 'pt-dev', region: 'eu-west', suffix: SUFFIX, hostId: 'host_x' });
  expect(await dns.upsertA(name, '1.2.3.4', c)).toBe('updated');
  expect(f.records.find((r) => r.name === name)!.comment).toBe(c);
  expect(await dns.upsertA(name, '1.2.3.4', c)).toBe('unchanged');
});

test('CAA at the suffix: only this ACME account, only DNS-01; once; this installation\'s outdated pair removed, others\' kept; "identical record" counts as made', async () => {
  const { caaValue, caaComment } = await import('./cloudflareDns');
  const calls: { method: string; path: string; body?: any }[] = [];
  const name = 'h.platinum-direct.example';
  const caa: { id: string; type: string; name: string; content: string; comment?: string; data: { flags: number; tag: string; value: string } }[] = [];
  let duplicateOnce = false;
  const fetchImpl = (async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (u.pathname === '/client/v4/zones') return ok([{ id: 'z1', name: u.searchParams.get('name') }]);
    if (method === 'GET') return ok(caa.filter((r) => r.name === u.searchParams.get('name')));
    if (method === 'DELETE') { caa.splice(caa.findIndex((r) => u.pathname.endsWith(`/${r.id}`)), 1); return ok({}); }
    if (duplicateOnce) { duplicateOnce = false; return Response.json({ success: false, errors: [{ code: 81058, message: 'An identical record already exists.' }] }, { status: 400 }); }
    const b = JSON.parse(init.body);
    caa.push({ id: `c${caa.length}${Math.random().toString(36).slice(2, 6)}`, type: b.type, name: b.name, content: '', comment: b.comment, data: b.data });
    return ok({});
  }) as unknown as typeof fetch;
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum-direct.example', suffix: name, fetchImpl });
  const v1 = caaValue('letsencrypt.org', 'https://acme-v02.api.letsencrypt.org/acme/acct/1');
  const v2 = caaValue('letsencrypt.org', 'https://acme-v02.api.letsencrypt.org/acme/acct/2');
  expect(v1).toBe('letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/1; validationmethods=dns-01');
  // Another installation's pair, this installation's other region's (another ACME account), and a
  // record this code did not write: none of them is this region's to remove.
  caa.push({ id: 'o1', type: 'CAA', name, content: '', comment: caaComment('pt-other', 'single'), data: { flags: 0, tag: 'issue', value: v2 } });
  caa.push({ id: 'r1', type: 'CAA', name, content: '', comment: caaComment('pt-dev', 'us-east'), data: { flags: 0, tag: 'issue', value: v2 } });
  caa.push({ id: 'h1', type: 'CAA', name, content: '', comment: 'by hand', data: { flags: 0, tag: 'iodef', value: 'mailto:x@example.com' } });
  expect(await dns.ensureCaa(v1, 'pt-dev', 'eu-west')).toEqual({ added: 2, removed: 0 });
  expect(await dns.ensureCaa(v1, 'pt-dev', 'eu-west')).toEqual({ added: 0, removed: 0 });
  // The account changes: the new pair is added, this installation's old pair removed, nothing else.
  const v3 = caaValue('letsencrypt.org', 'https://acme-v02.api.letsencrypt.org/acme/acct/3');
  expect(await dns.ensureCaa(v3, 'pt-dev', 'eu-west')).toEqual({ added: 2, removed: 2 });
  expect(caa.map((r) => `${r.comment}|${r.data.tag}|${r.data.value}`).sort()).toEqual([
    `${caaComment('pt-dev', 'eu-west')}|issue|${v3}`, `${caaComment('pt-dev', 'eu-west')}|issuewild|${v3}`, `${caaComment('pt-other', 'single')}|issue|${v2}`,
    `${caaComment('pt-dev', 'us-east')}|issue|${v2}`, 'by hand|iodef|mailto:x@example.com',
  ].sort());
  // Cloudflare says the record already exists (two regions racing): that is made, not an error.
  caa.splice(caa.findIndex((r) => r.comment === caaComment('pt-dev', 'eu-west') && r.data.tag === 'issue'), 1);
  duplicateOnce = true;
  expect(await dns.ensureCaa(v3, 'pt-dev', 'eu-west')).toEqual({ added: 0, removed: 0 });
  await expect(dns.ensureCaa('evil.example; accounturi=x', 'pt-dev', 'eu-west')).rejects.toThrow(/not a CAA value/);
});

test('a deadline: no call starts after it, and one in flight is cut to what is left', async () => {
  let started = 0;
  const fetchImpl = (async (_input: any, init: any = {}) => {
    started++;
    await new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new Error('aborted'))));
  }) as unknown as typeof fetch;
  const t0 = Date.now();
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'z.example', suffix: 'h.z.example', fetchImpl, deadline: Date.now() + 300 });
  await expect(dns.removeA('*.a.h.z.example')).rejects.toThrow();
  expect(Date.now() - t0).toBeLessThan(2_000);
  await expect(dns.removeA('*.a.h.z.example')).rejects.toThrow(/deadline passed/);
  expect(started).toBe(1);
});

test('installation claims: TXT at _platinum-direct.<suffix>, only claim values, read back unquoted', async () => {
  const { claimName, claimValue, parseClaim } = await import('./cloudflareDns');
  const f = fakeCf([{ id: 'x', type: 'TXT', name: `_platinum-direct.${SUFFIX}`, content: '"platinum-direct-install id=pt-other owner=AAAAAAAAAAAAAAAAAAAAAA"' }]);
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum.dev', suffix: SUFFIX, fetchImpl: f.fetchImpl });
  expect(claimName(SUFFIX)).toBe(`_platinum-direct.${SUFFIX}`);
  expect(await dns.listClaims()).toEqual(['platinum-direct-install id=pt-other owner=AAAAAAAAAAAAAAAAAAAAAA']);
  await dns.addClaim(claimValue('pt-dev', 'BBBBBBBBBBBBBBBBBBBBBB'));
  expect(f.records.at(-1)).toMatchObject({ type: 'TXT', name: `_platinum-direct.${SUFFIX}` });
  expect(parseClaim(f.records.at(-1)!.content)).toEqual({ install: 'pt-dev', owner: 'BBBBBBBBBBBBBBBBBBBBBB' });
  await expect(dns.addClaim('anything else')).rejects.toThrow(/not an installation claim/);
});

test('setComment changes one record\'s comment by its id (never another of the same name); removeClaim removes only that claim', async () => {
  const { claimValue } = await import('./cloudflareDns');
  const name = `*.h7.${SUFFIX}`;
  const f = fakeCf([
    { id: 'a1', type: 'A', name, content: '1.1.1.1', comment: 'old' },
    { id: 'a2', type: 'A', name, content: '2.2.2.2', comment: 'another region' },
    { id: 't1', type: 'TXT', name: `_platinum-direct.${SUFFIX}`, content: `"${claimValue('pt-dev', 'A'.repeat(22))}"` },
    { id: 't2', type: 'TXT', name: `_platinum-direct.${SUFFIX}`, content: `"${claimValue('pt-other', 'B'.repeat(22))}"` },
  ]);
  const dns = makeCloudflareDns({ token: 'cf-token', zone: 'platinum.dev', suffix: SUFFIX, fetchImpl: f.fetchImpl });
  await dns.setComment({ id: 'a1', type: 'A', name, content: '1.1.1.1' }, 'new');
  expect(f.records.filter((r) => r.type === 'A').map((r) => [r.id, r.content, r.comment])).toEqual([['a1', '1.1.1.1', 'new'], ['a2', '2.2.2.2', 'another region']]);
  await expect(dns.setComment({ id: 'x', type: 'A', name: 'api.platinum.dev', content: '' }, 'n')).rejects.toThrow(/refusing/);
  expect(await dns.removeClaim(claimValue('pt-dev', 'A'.repeat(22)))).toBe(1);
  expect(f.records.filter((r) => r.type === 'TXT').map((r) => r.id)).toEqual(['t2']);
});
