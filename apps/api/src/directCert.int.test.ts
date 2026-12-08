// A host's direct-routing certificate, the control plane's half (directCert.ts), against a real
// Postgres: off by default, only the host's own wildcard, one order at a time with 202 while it
// runs, the certificate kept only for the key and name asked, 200 for the same key after, an
// address change moving the A record without a new order, a daily cap, and the row gone with the
// host. ACME and Cloudflare are replaced (acme.test.ts and cloudflareDns.test.ts cover them).
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';

process.env.PT_SECRETS_KEY ??= '6f'.repeat(32);

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeHost } = await import('./test/factories');
const { hostsRoute } = await import('./api/hosts');
const { K, __setConfigValueForTest } = await import('./config');
const { requestDirectCert, readCertRecord, directCertConfig, acmeAccountKey, csrSpkiSha256, forgetDirectHost, followHostAddress, reconcileDirectDns, certServes, CERT_KEY_PREFIX } = await import('./directCert');
const { directRecordComment } = await import('./cloudflareDns');
const { newHostKey, toB64u } = await import('../../edge/src/csr');
const { makeTestCa } = await import('../../edge/src/testCa.fixture');

let pg: ReturnType<typeof postgres> | null = null;
let host = '', label = '';
// The direct domain is its own registrable domain (directSuffix.ts), in its own zone.
const SUFFIX = 'h.direct-int.example';
const config = { ok: true as const, token: 't', zone: 'direct-int.example', suffix: SUFFIX, directoryUrl: 'https://acme.test/dir', accountKey: acmeAccountKey({ PT_SECRETS_KEY: '6f'.repeat(32) })! };
const ca = makeTestCa();
const orders: string[] = [];
const moves: string[] = [];
const issue = async (a: { name: string; csr: Uint8Array }) => { orders.push(a.name); return ca.sign(a.csr); };
const moveA = async (name: string, ip: string) => { moves.push(`${name} ${ip}`); };
async function ask(csr: string, name = `*.${label}.${SUFFIX}`) {
  let run: Promise<void> | undefined;
  const r = await requestDirectCert(host, { name, csr }, { config, issue, moveA, onOrder: (p) => { run = p; } });
  await run;
  return r;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  host = await makeHost(pg as any, { id: `host_01KDCERT${Math.random().toString(36).slice(2, 10).toUpperCase().padEnd(8, '0')}0000000000`, state: 'ready' });
  label = host.replace(/^host_/, '').toLowerCase();
});

afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.DIRECT_ROUTING_CERTS, undefined);
  await pg`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

dbTest('off by default; then only the host\'s own wildcard, ordered once, 202 while it runs, the certificate for that key after', async () => {
  const k = newHostKey(`*.${label}.${SUFFIX}`);
  expect((await ask(toB64u(k.csrDer))).body.reason).toBe('direct-certs-off');
  __setConfigValueForTest(K.DIRECT_ROUTING_CERTS, true);
  expect((await ask(toB64u(newHostKey(`*.someone.${SUFFIX}`).csrDer), `*.someone.${SUFFIX}`)).body.reason).toBe('wrong-name');
  expect((await ask('not-a-csr-aaaaaaaaaaaaaaaa')).body.reason).toBe('bad-csr');
  orders.length = 0;
  const first = await ask(toB64u(k.csrDer));
  expect(first.status).toBe(202);
  expect(orders).toEqual([`*.${label}.${SUFFIX}`]);
  const rec = await readCertRecord(host);
  expect(rec).toMatchObject({ status: 'issued', name: `*.${label}.${SUFFIX}`, spki: csrSpkiSha256(k.csrDer), ip: '203.0.113.97' });
  expect(JSON.stringify(rec)).not.toContain('PRIVATE');
  const again = await ask(toB64u(k.csrDer));
  expect(again.status).toBe(200);
  expect(String(again.body.certificate)).toContain('BEGIN CERTIFICATE');
  expect(orders.length).toBe(1);
  expect(certServes(rec, '203.0.113.97')).toBe(true);
  expect(certServes(rec, '198.51.100.1')).toBe(false);
});

dbTest('a certificate that is not for the key asked is never kept; an address change moves the A record, not the certificate', async () => {
  __setConfigValueForTest(K.DIRECT_ROUTING_CERTS, true);
  await pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + host}`;
  const k = newHostKey(`*.${label}.${SUFFIX}`);
  const other = newHostKey(`*.${label}.${SUFFIX}`);
  let run: Promise<void> | undefined;
  await requestDirectCert(host, { name: `*.${label}.${SUFFIX}`, csr: toB64u(k.csrDer) }, { config, moveA, issue: async () => ca.sign(other.csrDer), onOrder: (p) => { run = p; } });
  await run;
  expect(await readCertRecord(host)).toMatchObject({ status: 'failed', error: 'the issued certificate is not for the requested key and name' });
  // A good one, then the host moves.
  await pg!`UPDATE region_state SET value = jsonb_set(value, '{orders}', '[]'::jsonb) WHERE key = ${CERT_KEY_PREFIX + host}`;
  expect((await ask(toB64u(k.csrDer))).status).toBe(202);
  await pg!`UPDATE hosts SET public_ip = '198.51.100.7' WHERE id = ${host}`;
  moves.length = 0; orders.length = 0;
  const moved = await ask(toB64u(k.csrDer));
  expect(moved.status).toBe(200);
  expect(moves).toEqual([`*.${label}.${SUFFIX} 198.51.100.7`]);
  expect(orders).toEqual([]);
  expect((await readCertRecord(host))!.ip).toBe('198.51.100.7');
  await pg!`UPDATE hosts SET public_ip = '203.0.113.97' WHERE id = ${host}`;
});

dbTest('at most 3 orders a host a day; another process\'s fresh order is answered 202, not ordered twice', async () => {
  __setConfigValueForTest(K.DIRECT_ROUTING_CERTS, true);
  await pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + host}`;
  orders.length = 0;
  for (let i = 0; i < 3; i++) expect((await ask(toB64u(newHostKey(`*.${label}.${SUFFIX}`).csrDer))).status).toBe(202);
  expect(orders.length).toBe(3);
  expect((await ask(toB64u(newHostKey(`*.${label}.${SUFFIX}`).csrDer))).body.reason).toBe('direct-cert-rate-limited');
  // Another process holds a fresh order for this host.
  await pg!`UPDATE region_state SET value = value || '{"status":"pending","orders":[]}'::jsonb, updated_at = now() WHERE key = ${CERT_KEY_PREFIX + host}`;
  orders.length = 0;
  const r = await ask(toB64u(newHostKey(`*.${label}.${SUFFIX}`).csrDer));
  expect(r.status).toBe(202);
  expect(orders).toEqual([]);
});

dbTest('the route: a host key as itself only; the row goes with the host', async () => {
  const app = new Hono<{ Variables: { auth: any } }>();
  let auth: any;
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', hostsRoute);
  const post = (path: string) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x.y', csr: 'a'.repeat(20) }) });
  auth = { role: 'admin', hostId: null, scopes: ['*'] };
  expect((await post('/self/direct-cert')).status).toBe(403);
  auth = { role: 'host', hostId: 'host_someone_else', scopes: ['host:*'] };
  expect((await post(`/${host}/direct-cert`)).status).toBe(403);
  auth = { role: 'host', hostId: host, scopes: ['host:*'] };
  // Through to the handler as itself: this CP has no DNS token, so nothing can be ordered.
  const res = await post('/self/direct-cert');
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ reason: 'direct-certs-unconfigured' });
});

// ── security review of #4309 ──────────────────────────────────────────────────

dbTest('the direct domain: never inside the dashboard\'s, the API\'s or the previews\' domain; the zone is its own', () => {
  const base = { PT_CLOUDFLARE_DNS_TOKEN: 't', PT_SECRETS_KEY: '6f'.repeat(32), PT_COOKIE_DOMAIN: '.platinum.dev', PT_SBX_DOMAIN: 'sbx.platinum.dev' };
  // The old design: names under the sandbox domain, the token on the whole platinum.dev zone.
  const old = directCertConfig({ ...base, PT_DIRECT_SUFFIX: 'h.sbx.platinum.dev' });
  expect(old.ok).toBe(false);
  expect((old as { why: string }).why).toContain('inside platinum.dev');
  expect((directCertConfig({ ...base }) as { why: string }).why).toContain('PT_DIRECT_SUFFIX is unset');
  expect(directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX })).toMatchObject({ ok: true, suffix: SUFFIX, zone: 'direct-int.example' });
  // A zone the suffix is not in (the dashboard's) is refused too.
  expect((directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX, PT_CLOUDFLARE_ZONE: 'platinum.dev' }) as { why: string }).why).toContain('is not the zone of');
});

type Rec = { id: string; name: string; content: string; type: string; comment?: string | null };
function fakeDns(records: Rec[] = [], opts: { failRemoves?: number; onRemove?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  let fails = opts.failRemoves ?? 0;
  return {
    calls, records,
    dns: {
      async removeA(name: string) { calls.push(`removeA ${name}`); await opts.onRemove?.(); if (fails-- > 0) throw new Error('Cloudflare 502'); return 1; },
      async upsertA(name: string, ip: string, comment?: string) { calls.push(`upsertA ${name} ${ip} ${comment}`); return 'updated' as const; },
      async listA() { calls.push('listA'); return records; },
      async deleteA(r: Rec) { calls.push(`deleteA ${r.name}`); },
    },
  };
}
const seedIssued = (h: string, ip: string, name = `*.${h.replace(/^host_/, '').toLowerCase()}.${SUFFIX}`) => pg!`
  INSERT INTO region_state (key, value, updated_by, updated_at)
  VALUES (${CERT_KEY_PREFIX + h}, ${JSON.stringify({ name, status: 'issued', spki: 'x', ip, certificate: 'c', not_after: new Date(Date.now() + 60 * 86400_000).toISOString(), started_at: new Date().toISOString(), orders: [] })}::jsonb, 'test', now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

dbTest('a host that leaves: its A record goes first, retried, and the row only after; no DNS configuration or a failing Cloudflare keeps the row', async () => {
  const gone = 'host_01KDCERTG0NE00000000000000';
  await seedIssued(gone, '203.0.113.50');
  // No DNS configuration: the record cannot be removed, so the row that says it exists stays.
  expect(await forgetDirectHost(gone, { config: { ok: false, why: 'test' } })).toBe('kept');
  expect(await readCertRecord(gone)).not.toBeNull();
  // Cloudflare keeps failing: three attempts, the row stays.
  const down = fakeDns([], { failRemoves: 99 });
  expect(await forgetDirectHost(gone, { config, dns: down.dns as any, sleep: async () => {} })).toBe('kept');
  expect(down.calls.filter((c) => c.startsWith('removeA')).length).toBe(3);
  expect(await readCertRecord(gone)).not.toBeNull();
  // Two failures, then it goes: the record while the row still exists, then the row.
  let rowAtRemoval: unknown = 'unset';
  const flaky = fakeDns([], { failRemoves: 2, onRemove: async () => { rowAtRemoval = await readCertRecord(gone); } });
  expect(await forgetDirectHost(gone, { config, dns: flaky.dns as any, sleep: async () => {} })).toBe('removed');
  expect(flaky.calls).toEqual(Array(3).fill(`removeA *.${gone.replace(/^host_/, '').toLowerCase()}.${SUFFIX}`));
  expect(rowAtRemoval).not.toBeNull();
  expect(await readCertRecord(gone)).toBeNull();
  // A host that never had a direct name: nothing to do, no DNS call.
  const none = fakeDns();
  expect(await forgetDirectHost(gone, { config, dns: none.dns as any })).toBe('none');
  expect(none.calls).toEqual([]);
});

dbTest('a host that registers on a new address: its A record follows at once, tagged with its region and host', async () => {
  await seedIssued(host, '203.0.113.97');
  await pg!`UPDATE hosts SET public_ip = '198.51.100.23' WHERE id = ${host}`;
  try {
    const f = fakeDns();
    expect(await followHostAddress(host, { config, dns: f.dns as any, region: 'eu-west' })).toBe('moved');
    expect(f.calls).toEqual([`upsertA *.${label}.${SUFFIX} 198.51.100.23 ${directRecordComment('eu-west', host)}`]);
    expect((await readCertRecord(host))!.ip).toBe('198.51.100.23');
    expect(await followHostAddress(host, { config, dns: f.dns as any })).toBe('unchanged');
  } finally { await pg!`UPDATE hosts SET public_ip = '203.0.113.97' WHERE id = ${host}`; }
});

dbTest('the reconciler: this region\'s records of gone hosts deleted, old addresses moved, other regions\' and untagged records left alone, gone hosts\' rows forgotten', async () => {
  const gone = 'host_01KDCERTG0NE00000000000001';
  const goneLabel = gone.replace(/^host_/, '').toLowerCase();
  await seedIssued(host, '198.51.100.9');
  await seedIssued(gone, '203.0.113.51');
  const recs: Rec[] = [
    { id: '1', type: 'A', name: `*.${label}.${SUFFIX}`, content: '198.51.100.9', comment: directRecordComment('', host) },
    { id: '2', type: 'A', name: `*.${goneLabel}.${SUFFIX}`, content: '203.0.113.51', comment: directRecordComment('', gone) },
    { id: '3', type: 'A', name: `*.elsewhere.${SUFFIX}`, content: '192.0.2.1', comment: directRecordComment('us-east', 'host_elsewhere') },
    { id: '4', type: 'A', name: `*.legacy.${SUFFIX}`, content: '192.0.2.2', comment: null },
  ];
  const f = fakeDns(recs);
  const r = await reconcileDirectDns({ config, dns: f.dns as any, region: '', sleep: async () => {} });
  expect(r).toMatchObject({ deleted: [`*.${goneLabel}.${SUFFIX}`], moved: [`*.${label}.${SUFFIX}`], forgotten: [gone], foreign: 1, untagged: 1 });
  expect(f.calls).toContain(`upsertA *.${label}.${SUFFIX} 203.0.113.97 ${directRecordComment('', host)}`);
  expect(f.calls.some((c) => c.includes('elsewhere') || c.includes('legacy'))).toBe(false);
  expect((await readCertRecord(host))!.ip).toBe('203.0.113.97');
  expect(await readCertRecord(gone)).toBeNull();
  // Without DNS configuration it does nothing at all.
  const idle = fakeDns(recs);
  expect((await reconcileDirectDns({ config: { ok: false, why: 'no token' }, dns: idle.dns as any })).skipped).toBe('no token');
  expect(idle.calls).toEqual([]);
});
