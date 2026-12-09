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
const { issueWith, authorizedCaa, claimInstallation, installationOwner, certServes: serves, __resetCaaChecksForTest, CAA_UNREADABLE_ALERT_AFTER, LOST_HOLD_MS, ACME_ACCOUNT_KEY, INSTALL_OWNERS_KEY } = await import('./directCert');
const { jwkThumbprint } = await import('./acme');
const { caaComment, claimValue } = await import('./cloudflareDns');
// This CP's tag: installation, region, suffix (cloudflareDns.ts directRecordComment).
const INSTALL = 'pt-int';
const mine = (hostId: string) => directRecordComment({ install: INSTALL, region: 'single', suffix: SUFFIX, hostId });
const { newHostKey, toB64u } = await import('../../edge/src/csr');
const { makeTestCa } = await import('../../edge/src/testCa.fixture');

let pg: ReturnType<typeof postgres> | null = null;
let host = '', label = '';
// The direct domain is its own registrable domain (directSuffix.ts), in its own zone.
const SUFFIX = 'h.direct-int.example';
const config = { ok: true as const, token: 't', zone: 'direct-int.example', suffix: SUFFIX, installation: 'pt-int', installationSecret: 'x'.repeat(40), directoryUrl: 'https://acme.test/dir', accountKey: acmeAccountKey({ PT_SECRETS_KEY: '6f'.repeat(32) })! };
const ca = makeTestCa();
const orders: string[] = [];
const moves: string[] = [];
const issue = async (a: { name: string; csr: Uint8Array }) => { orders.push(a.name); return ca.sign(a.csr); };
const moveA = async (name: string, ip: string) => { moves.push(`${name} ${ip}`); };
async function ask(csr: string, name = `*.${label}.${SUFFIX}`) {
  let run: Promise<void> | undefined;
  const r = await requestDirectCert(host, { name, csr }, { config, issue, moveA, claim: async () => ({ ok: true }), onOrder: (p) => { run = p; } });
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
  await requestDirectCert(host, { name: `*.${label}.${SUFFIX}`, csr: toB64u(k.csrDer) }, { config, moveA, claim: async () => ({ ok: true }), issue: async () => ca.sign(other.csrDer), onOrder: (p) => { run = p; } });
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
  const base = { PT_CLOUDFLARE_DNS_TOKEN: 't', PT_SECRETS_KEY: '6f'.repeat(32), PT_COOKIE_DOMAIN: '.platinum.dev', PT_SBX_DOMAIN: 'sbx.platinum.dev', PT_DIRECT_INSTALLATION_ID: 'pt-int', PT_DIRECT_INSTALLATION_SECRET: 'x'.repeat(40) };
  // The old design: names under the sandbox domain, the token on the whole platinum.dev zone.
  const old = directCertConfig({ ...base, PT_DIRECT_SUFFIX: 'h.sbx.platinum.dev' });
  expect(old.ok).toBe(false);
  expect((old as { why: string }).why).toContain('inside platinum.dev');
  expect((directCertConfig({ ...base }) as { why: string }).why).toContain('PT_DIRECT_SUFFIX is unset');
  expect(directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX })).toMatchObject({ ok: true, suffix: SUFFIX, zone: 'direct-int.example', installation: 'pt-int' });
  // No installation secret: the claim on the id could not be proven, so nothing is ordered.
  expect((directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX, PT_DIRECT_INSTALLATION_SECRET: 'short' }) as { why?: string }).why).toContain('PT_DIRECT_INSTALLATION_SECRET');
  // No installation id (no profile sets one by default): nothing is ordered or reconciled.
  for (const id of [undefined, '', 'x', 'Has Space']) {
    const c = directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX, PT_DIRECT_INSTALLATION_ID: id });
    expect({ id, ok: c.ok, why: (c as { why?: string }).why?.slice(0, 26) }).toEqual({ id, ok: false, why: 'PT_DIRECT_INSTALLATION_ID ' });
  }
  // A zone the suffix is not in (the dashboard's) is refused too.
  expect((directCertConfig({ ...base, PT_DIRECT_SUFFIX: SUFFIX, PT_CLOUDFLARE_ZONE: 'platinum.dev' }) as { why: string }).why).toContain('is not the zone of');
});

type Rec = { id: string; name: string; content: string; type: string; comment?: string | null };
function fakeDns(records: Rec[] = [], opts: { failRemoves?: number; onRemove?: () => Promise<void>; claims?: string[]; caa?: Rec[] } = {}) {
  const calls: string[] = [];
  let fails = opts.failRemoves ?? 0;
  const claims = opts.claims ?? [];
  return {
    calls, records, claims,
    dns: {
      async listClaims() { return [...claims]; },
      async addClaim(v: string) { calls.push(`claim ${v}`); claims.push(v); },
      async removeClaim(v: string) { calls.push(`unclaim ${v}`); const i = claims.indexOf(v); if (i >= 0) claims.splice(i, 1); return i >= 0 ? 1 : 0; },
      async setComment(r: Rec, comment: string) { calls.push(`setComment ${r.id} ${comment}`); },
      async listCaa() { return opts.caa ?? []; },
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
    expect(f.calls).toEqual([`upsertA *.${label}.${SUFFIX} 198.51.100.23 ${directRecordComment({ install: INSTALL, region: 'eu-west', suffix: SUFFIX, hostId: host })}`]);
    expect((await readCertRecord(host))!.ip).toBe('198.51.100.23');
    expect(await followHostAddress(host, { config, dns: f.dns as any })).toBe('unchanged');
    // Its record deleted while it was lost: a register brings it back at once.
    await pg!`UPDATE region_state SET value = value || '{"dns":"deleted"}'::jsonb WHERE key = ${CERT_KEY_PREFIX + host}`;
    expect(await followHostAddress(host, { config, dns: f.dns as any })).toBe('moved');
    expect((await readCertRecord(host))!.dns).toBe('present');
  } finally { await pg!`UPDATE hosts SET public_ip = '203.0.113.97' WHERE id = ${host}`; }
});

dbTest('the reconciler: only its own lane, region and suffix; gone hosts\' records deleted, old addresses moved, missing ones re-created; nothing else touched', async () => {
  const gone = 'host_01KDCERTG0NE00000000000001';
  const goneLabel = gone.replace(/^host_/, '').toLowerCase();
  const back = 'host_01KDCERTBACK0000000000000';
  await pg!`DELETE FROM hosts WHERE id = ${back}`;
  await makeHost(pg as any, { id: back, state: 'ready' });
  await pg!`UPDATE hosts SET public_ip = '203.0.113.60' WHERE id = ${back}`;
  try {
    await seedIssued(host, '198.51.100.9');
    await seedIssued(gone, '203.0.113.51');
    await seedIssued(back, '203.0.113.60');
    const nested = `h2.${SUFFIX}`; // another lane's suffix, under this one's
    const recs: Rec[] = [
      { id: '1', type: 'A', name: `*.${label}.${SUFFIX}`, content: '198.51.100.9', comment: mine(host) },
      { id: '2', type: 'A', name: `*.${goneLabel}.${SUFFIX}`, content: '203.0.113.51', comment: mine(gone) },
      // Another region, another lane on the same suffix, another lane whose suffix nests under ours:
      // their hosts are not in this database, and none of it is this CP's.
      { id: '3', type: 'A', name: `*.elsewhere.${SUFFIX}`, content: '192.0.2.1', comment: directRecordComment({ install: INSTALL, region: 'us-east', suffix: SUFFIX, hostId: 'host_elsewhere' }) },
      { id: '4', type: 'A', name: `*.stg1.${SUFFIX}`, content: '192.0.2.3', comment: directRecordComment({ install: 'pt-staging', region: 'single', suffix: SUFFIX, hostId: 'host_stg1' }) },
      { id: '5', type: 'A', name: `*.stg2.${nested}`, content: '192.0.2.4', comment: directRecordComment({ install: INSTALL, region: 'single', suffix: nested, hostId: 'host_stg2' }) },
      // Untagged, the old region-only tag, and one of ours that is not exactly a host's wildcard.
      { id: '6', type: 'A', name: `*.legacy.${SUFFIX}`, content: '192.0.2.2', comment: null },
      { id: '7', type: 'A', name: `*.old.${SUFFIX}`, content: '192.0.2.5', comment: 'platinum direct routing region=single host=host_old' },
      { id: '8', type: 'A', name: `*.${goneLabel}.x.${SUFFIX}`, content: '192.0.2.6', comment: mine(gone) },
      // `back` has an issued certificate and no record at all.
    ];
    const f = fakeDns(recs);
    const r = await reconcileDirectDns({ config, dns: f.dns as any, region: '', sleep: async () => {} });
    // Records come from the list above only; rows may include ones other test files left in this
    // database, so those lists are read for this test's hosts.
    const ofMine = (names: string[]) => names.filter((n) => [label, goneLabel, back.replace(/^host_/, '').toLowerCase()].some((l) => n === `*.${l}.${SUFFIX}`));
    expect(r).toMatchObject({ deleted: [`*.${goneLabel}.${SUFFIX}`], moved: [`*.${label}.${SUFFIX}`], foreign: 3, untagged: 2, odd: 1 });
    expect(ofMine(r.created)).toEqual([`*.${back.replace(/^host_/, '').toLowerCase()}.${SUFFIX}`]);
    expect(r.forgotten).toContain(gone);
    expect(f.calls).toContain(`upsertA *.${label}.${SUFFIX} 203.0.113.97 ${mine(host)}`);
    expect(f.calls).toContain(`upsertA *.${back.replace(/^host_/, '').toLowerCase()}.${SUFFIX} 203.0.113.60 ${mine(back)}`);
    expect(f.calls.filter((c) => c.startsWith('deleteA'))).toEqual([`deleteA *.${goneLabel}.${SUFFIX}`]);
    expect(f.calls.some((c) => /elsewhere|stg1|stg2|legacy|old|\.x\./.test(c))).toBe(false);
    expect((await readCertRecord(host))!.ip).toBe('203.0.113.97');
    expect(await readCertRecord(gone)).toBeNull();
    // Without DNS configuration it does nothing at all.
    const idle = fakeDns(recs);
    expect((await reconcileDirectDns({ config: { ok: false, why: 'no token' }, dns: idle.dns as any })).skipped).toBe('no token');
    expect(idle.calls).toEqual([]);
  } finally {
    await pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + back}`;
    await pg!`DELETE FROM hosts WHERE id = ${back}`;
  }
});

dbTest('an order first keeps a CAA record at the suffix that lets only this ACME account issue, and only by DNS-01', async () => {
  const calls: string[] = [];
  const dns = {
    async ensureCaa(v: string, install: string) { calls.push(`caa ${install} ${v}`); return { added: 2, removed: 0 }; },
    async upsertA(n: string, ip: string) { calls.push(`A ${n} ${ip}`); return 'created' as const; },
    async addTxt() {}, async removeTxt() { return 0; },
  };
  const acme = {
    async account() { calls.push('account'); return 'https://acme-v02.api.letsencrypt.org/acme/acct/42'; },
    async issue() { calls.push('order'); return 'PEM'; },
  };
  const le = { ...config, directoryUrl: 'https://acme-v02.api.letsencrypt.org/directory' };
  const remembered: unknown[] = [];
  expect(await issueWith({ hostId: host, name: `*.${label}.${SUFFIX}`, ip: '203.0.113.97', csr: new Uint8Array([1]), config: le }, { dns: dns as any, acme: acme as any, remember: async (a) => { remembered.push(a); } })).toBe('PEM');
  expect(calls).toEqual(['account', 'caa pt-int letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/42; validationmethods=dns-01', `A *.${label}.${SUFFIX} 203.0.113.97`, 'order']);
  expect(remembered).toEqual([{ uri: 'https://acme-v02.api.letsencrypt.org/acme/acct/42', issuer: 'letsencrypt.org' }]);
});

// ── round-3 security review of #4309 ──────────────────────────────────────────

dbTest('lost and gone hosts have no direct name: their records go, a lost host keeps its row, a gone one is forgotten', async () => {
  const lost = 'host_01KDCERTL0ST000000000000000', gone = 'host_01KDCERTG0NE00000000000002';
  const lbl = (h: string) => h.replace(/^host_/, '').toLowerCase();
  for (const [h, st] of [[lost, 'lost'], [gone, 'gone']] as const) {
    await pg!`DELETE FROM hosts WHERE id = ${h}`;
    await makeHost(pg as any, { id: h, state: 'ready' });
    await pg!`UPDATE hosts SET state = ${st}, public_ip = '203.0.113.70' WHERE id = ${h}`;
    await seedIssued(h, '203.0.113.70');
  }
  try {
    const recs: Rec[] = [
      { id: 'l', type: 'A', name: `*.${lbl(lost)}.${SUFFIX}`, content: '203.0.113.70', comment: mine(lost) },
      { id: 'g', type: 'A', name: `*.${lbl(gone)}.${SUFFIX}`, content: '203.0.113.70', comment: mine(gone) },
    ];
    const f = fakeDns(recs);
    // Lost for less than LOST_HOLD_MS: held (a blip must not make clients cache NXDOMAIN).
    const r0 = await reconcileDirectDns({ config, dns: f.dns as any, region: '', sleep: async () => {}, caa: async () => [], alert: () => {} });
    expect(r0.held).toEqual([`*.${lbl(lost)}.${SUFFIX}`]);
    expect(r0.deleted).toEqual([`*.${lbl(gone)}.${SUFFIX}`]);
    expect((await readCertRecord(lost))!.lost_since).toBeTruthy();
    // Lost longer: deleted, and its row says so.
    await pg!`UPDATE region_state SET value = jsonb_set(value, '{lost_since}', to_jsonb(${new Date(Date.now() - LOST_HOLD_MS - 60_000).toISOString()}::text)) WHERE key = ${CERT_KEY_PREFIX + lost}`;
    const r = await reconcileDirectDns({ config, dns: f.dns as any, region: '', sleep: async () => {}, caa: async () => [], alert: () => {} });
    // (Rows other tests left in this database may be forgotten in the same pass.)
    expect(r.deleted.sort()).toEqual([`*.${lbl(gone)}.${SUFFIX}`, `*.${lbl(lost)}.${SUFFIX}`].sort());
    expect((await readCertRecord(lost))!.dns).toBe('deleted');
    expect(r.created.filter((n) => n.includes(lbl(lost)) || n.includes(lbl(gone)))).toEqual([]);
    expect(r0.forgotten).toContain(gone);
    expect([...r0.forgotten, ...r.forgotten]).not.toContain(lost);
    expect(await readCertRecord(lost)).not.toBeNull();
    expect(await readCertRecord(gone)).toBeNull();
    // Ready again: no direct URL until its record is back (certServes), then the next pass makes it.
    await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${lost}`;
    expect(serves(await readCertRecord(lost), '203.0.113.70')).toBe(false);
    const back = await reconcileDirectDns({ config, dns: fakeDns([]).dns as any, region: '', sleep: async () => {}, caa: async () => [], alert: () => {} });
    expect(back.created).toContain(`*.${lbl(lost)}.${SUFFIX}`);
    const rec = await readCertRecord(lost);
    expect({ dns: rec!.dns, lost_since: rec!.lost_since }).toEqual({ dns: 'present', lost_since: undefined });
    expect(serves(rec, '203.0.113.70')).toBe(true);
  } finally {
    for (const h of [lost, gone]) { await pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + h}`; await pg!`DELETE FROM hosts WHERE id = ${h}`; }
  }
});

dbTest('CAA as the zone\'s nameservers serve it: our pair must be there, only accounts recorded in this installation\'s database are accepted, anything else, nothing, or no answer is alerted', async () => {
  const ours = 'letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/42; validationmethods=dns-01';
  const otherRegion = 'letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/77; validationmethods=dns-01';
  const pair = (v: string) => [{ critical: 0, issue: v }, { critical: 0, issuewild: v }];
  const alerts: string[] = [];
  const al = (m: string) => alerts.push(m);
  __resetCaaChecksForTest();
  await pg!`DELETE FROM region_state WHERE key = ${ACME_ACCOUNT_KEY}`;
  try {
    expect((await authorizedCaa(config, fakeDns().dns as any, { caa: async () => [], alert: al })).verdict).toBe('unchecked');
    await pg!`INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${ACME_ACCOUNT_KEY}, ${pg!.json({ uri: 'https://acme-v02.api.letsencrypt.org/acme/acct/42', issuer: 'letsencrypt.org' } as any)}, 'test', now())`;
    // A pair of another account under a comment naming this installation (anyone with a zone token
    // can write that comment): alerted, never accepted on the comment's word.
    const f = fakeDns([], { caa: [{ id: 'c', type: 'CAA', name: SUFFIX, content: '', comment: caaComment(INSTALL, 'us-east'), data: { tag: 'issue', value: otherRegion } } as any] });
    expect(await authorizedCaa(config, f.dns as any, { caa: async () => [...pair(ours), ...pair(otherRegion)], alert: al })).toEqual({ verdict: 'others-may-issue', others: [otherRegion] });
    expect(alerts.pop()).toContain('acct/77');
    // An account this installation recorded in its own database (ordered with before): accepted.
    await pg!`UPDATE region_state SET value = value || ${pg!.json({ accounts: ['letsencrypt.org https://acme-v02.api.letsencrypt.org/acme/acct/77', 'letsencrypt.org https://acme-v02.api.letsencrypt.org/acme/acct/42'] } as any)} WHERE key = ${ACME_ACCOUNT_KEY}`;
    expect(await authorizedCaa(config, f.dns as any, { caa: async () => [...pair(ours), ...pair(otherRegion)], alert: al })).toEqual({ verdict: 'ours-only' });
    await pg!`UPDATE region_state SET value = value - 'accounts' WHERE key = ${ACME_ACCOUNT_KEY}`;
    expect(alerts).toEqual([]);
    // Universal SSL's CAs: alerted.
    const universal = [...pair(ours), { critical: 0, issue: 'letsencrypt.org' }, { critical: 0, issue: 'pki.goog; cansignhttpexchanges=yes' }, { critical: 0, issuewild: 'ssl.com' }];
    expect(await authorizedCaa(config, f.dns as any, { caa: async () => universal, alert: al })).toEqual({ verdict: 'others-may-issue', others: ['letsencrypt.org', 'pki.goog; cansignhttpexchanges=yes', 'ssl.com'] });
    expect(alerts.pop()).toContain('Turn Universal SSL off on the direct zone');
    // Nothing served (or NXDOMAIN): the CA would fall back to the parent's CAA, or to none.
    expect(await authorizedCaa(config, f.dns as any, { caa: async () => [], alert: al })).toEqual({ verdict: 'missing', missing: ['issue', 'issuewild'] });
    expect(alerts.pop()).toContain('no CAA at all');
    // Only issue served: issuewild missing.
    expect(await authorizedCaa(config, f.dns as any, { caa: async () => [{ critical: 0, issue: ours }], alert: al })).toEqual({ verdict: 'missing', missing: ['issuewild'] });
    expect(alerts.pop()).toContain('issuewild');
    // A repair that fails is alerted, not only logged.
    const broken = { ...f.dns, ensureCaa: async () => { throw new Error('Cloudflare 403'); } };
    await authorizedCaa(config, broken as any, { caa: async () => pair(ours), alert: al });
    expect(alerts.pop()).toContain('CAA repair');
    // Unreadable: alerted once it repeats.
    expect(alerts).toEqual([]);
    for (let i = 1; i <= CAA_UNREADABLE_ALERT_AFTER; i++) {
      expect((await authorizedCaa(config, f.dns as any, { caa: async () => { throw new Error('SERVFAIL'); }, alert: al })).verdict).toBe('unchecked');
      expect(alerts.length).toBe(i < CAA_UNREADABLE_ALERT_AFTER ? 0 : 1);
    }
    expect(alerts.pop()).toContain(`${CAA_UNREADABLE_ALERT_AFTER} passes in a row`);
  } finally { await pg!`DELETE FROM region_state WHERE key = ${ACME_ACCOUNT_KEY}`; __resetCaaChecksForTest(); }
});

dbTest('the installation id is claimed under the suffix with the installation\'s own secret: a rotated secret takes over, anyone else (an ACME-key fingerprint included) stops orders and reconciling', async () => {
  await pg!`DELETE FROM region_state WHERE key = ${INSTALL_OWNERS_KEY}`;
  try {
    const owner = installationOwner(config);
    const f = fakeDns();
    expect(await claimInstallation(config, f.dns as any)).toEqual({ ok: true });
    expect(f.claims).toEqual([claimValue(INSTALL, owner)]);
    expect(await claimInstallation(config, f.dns as any)).toEqual({ ok: true });
    expect(f.claims.length).toBe(1);
    // Another installation's claim under the same suffix: no matter.
    expect(await claimInstallation(config, fakeDns([], { claims: [claimValue('pt-other', 'Z'.repeat(22))] }).dns as any)).toEqual({ ok: true });
    // The ACME account key (or PT_SECRETS_KEY) rotated: the owner does not change.
    const rotated = { ...config, accountKey: acmeAccountKey({ PT_SECRETS_KEY: '7a'.repeat(32) })! };
    expect(installationOwner(rotated)).toBe(owner);
    // A claim by the ACME key's fingerprint (what an unreleased earlier version wrote, on Dev at most):
    // not this installation's proof, so not taken over; it is removed by hand if ever met.
    const legacy = fakeDns([], { claims: [claimValue(INSTALL, jwkThumbprint(config.accountKey).slice(0, 22))] });
    expect((await claimInstallation(config, legacy.dns as any)).ok).toBe(false);
    expect(legacy.claims).toEqual([claimValue(INSTALL, jwkThumbprint(config.accountKey).slice(0, 22))]);
    // The installation secret rotated: the old owner is in this database, so it is taken over too.
    const next = { ...config, installationSecret: 'y'.repeat(40) };
    const rot = fakeDns([], { claims: [claimValue(INSTALL, owner)] });
    expect(await claimInstallation(next, rot.dns as any)).toEqual({ ok: true });
    expect(rot.claims).toEqual([claimValue(INSTALL, installationOwner(next))]);
    // Someone else's claim on this id: refused, alerted, nothing reconciled or ordered.
    const taken = fakeDns([], { claims: [claimValue(INSTALL, 'Z'.repeat(22))] });
    expect((await claimInstallation(config, taken.dns as any)).ok).toBe(false);
    const alerts: string[] = [];
    const r = await reconcileDirectDns({ config, dns: taken.dns as any, region: '', caa: async () => [], alert: (m) => alerts.push(m) });
    expect(r.skipped).toContain('claimed under');
    expect(taken.calls.filter((x) => !x.startsWith('claim'))).toEqual([]);
    expect(alerts[0]).toContain('give this one its own id');
    __setConfigValueForTest(K.DIRECT_ROUTING_CERTS, true);
    const k = newHostKey(`*.${label}.${SUFFIX}`);
    const refused = await requestDirectCert(host, { name: `*.${label}.${SUFFIX}`, csr: toB64u(k.csrDer) }, { config, issue, moveA, claim: (cfg) => claimInstallation(cfg, taken.dns as any) });
    expect(refused).toMatchObject({ status: 409, body: { reason: 'direct-installation-conflict' } });
  } finally { await pg!`DELETE FROM region_state WHERE key = ${INSTALL_OWNERS_KEY}`; }
});

dbTest('records tagged before installations were named are migrated once, when their host is this CP\'s own', async () => {
  await seedIssued(host, '203.0.113.97');
  const recs: Rec[] = [
    { id: 'm1', type: 'A', name: `*.${label}.${SUFFIX}`, content: '203.0.113.97', comment: `platinum direct routing lane=dev region=single suffix=${SUFFIX} host=${host}` },
    // Another region's record of the same name (a shared hand-picked host id): never touched.
    { id: 'm3', type: 'A', name: `*.${label}.${SUFFIX}`, content: '192.0.2.77', comment: directRecordComment({ install: INSTALL, region: 'us-east', suffix: SUFFIX, hostId: host }) },
    { id: 'm2', type: 'A', name: `*.notours.${SUFFIX}`, content: '192.0.2.9', comment: 'platinum direct routing lane=dev region=single suffix=' + SUFFIX + ' host=host_notours' },
  ];
  const f = fakeDns(recs);
  const r = await reconcileDirectDns({ config, dns: f.dns as any, region: '', caa: async () => [], alert: () => {} });
  expect(r.migrated).toEqual([`*.${label}.${SUFFIX}`]);
  // Only that record's comment, by its id: nothing written by name, nothing deleted.
  expect(f.calls).toContain(`setComment m1 ${mine(host)}`);
  expect(f.calls.filter((c) => c.startsWith('upsertA') || c.startsWith('deleteA') || c.includes('m3'))).toEqual([]);
  expect(f.calls.some((c) => c.includes('notours'))).toBe(false);
  expect(r.untagged).toBe(1);
});

dbTest('a forget with a deadline answers \'kept\' when Cloudflare does not, and keeps the row', async () => {
  const slow = 'host_01KDCERTSL0W00000000000000';
  await seedIssued(slow, '203.0.113.80');
  try {
    const hang = { ...fakeDns().dns, removeA: () => new Promise<number>(() => {}) };
    const t0 = Date.now();
    expect(await forgetDirectHost(slow, { config, dns: hang as any, deadlineMs: 300 })).toBe('kept');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(await readCertRecord(slow)).not.toBeNull();
  } finally { await pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + slow}`; }
});
