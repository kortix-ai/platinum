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
const { requestDirectCert, readCertRecord, directCertConfig, acmeAccountKey, csrSpkiSha256, forgetDirectHost, certServes, CERT_KEY_PREFIX } = await import('./directCert');
const { newHostKey, toB64u } = await import('../../edge/src/csr');
const { makeTestCa } = await import('../../edge/src/testCa.fixture');

let pg: ReturnType<typeof postgres> | null = null;
let host = '', label = '';
const SUFFIX = 'h.sbx-int.platinum.dev';
const config = { ok: true as const, token: 't', zone: 'platinum.dev', suffix: SUFFIX, directoryUrl: 'https://acme.test/dir', accountKey: acmeAccountKey({ PT_SECRETS_KEY: '6f'.repeat(32) })! };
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
  expect(directCertConfig({ PT_SBX_DOMAIN: 'sbx.example.com' })).toMatchObject({ ok: false, why: 'PT_CLOUDFLARE_DNS_TOKEN is unset' });
  await forgetDirectHost(host, { ok: false, why: 'test' });
  expect(await readCertRecord(host)).toBeNull();
});
