// Direct URLs in the API (directUrl.ts), through the real expose route against a real Postgres:
// offered only to an org with the grant, for a private http port, on a host whose certificate
// serves its current address; the same path and token, the host's own name. Otherwise the field is
// absent and `url` is unchanged. On main no response has the field (`url_direct` undefined).
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';

process.env.EDGE_HMAC_SECRET ??= 'direct-url-int-' + 'x'.repeat(40);
process.env.PT_SBX_DOMAIN = 'sbx-int.platinum.dev';
// Direct names on their own registrable domain (directSuffix.ts), never the dashboard's.
const SUFFIX = 'h.direct-int.example';
process.env.PT_DIRECT_SUFFIX = SUFFIX;
process.env.PT_COOKIE_DOMAIN = '.platinum.dev';

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./test/factories');
const { sandboxesRoute } = await import('./api/sandboxes');
const { K, __setConfigValueForTest } = await import('./config');
const { directTwinFor } = await import('./directUrl');
const { CERT_KEY_PREFIX } = await import('./directCert');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '', HOST = '', TPL = '', SBX = '', SBX_OTHER = '', LABEL = '';
const ulidish = (p: string) => p + '01K' + Array.from({ length: 23 }, () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(Math.random() * 32)]).join('');

let orgOf = () => ORG;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: orgOf(), apiKeyId: null, userId: null, scopes: null }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
async function expose(sbx: string, port: number, isPublic = false): Promise<any> {
  const r = await app.request(`/v1/sandboxes/${sbx}/expose`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port, public: isPublic }) });
  expect(r.status).toBe(200);
  return r.json();
}
const setCert = (rec: Record<string, unknown> | null) => rec
  ? pg!`INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${CERT_KEY_PREFIX + HOST}, ${pg!.json(rec as any)}, 'test', now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
  : pg!`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + HOST}`;
const serving = () => ({ name: `*.${LABEL}.${SUFFIX}`, status: 'issued', spki: 'x', ip: '203.0.113.97', certificate: '-----BEGIN CERTIFICATE-----',
  not_after: new Date(Date.now() + 60 * 86400_000).toISOString(), started_at: new Date().toISOString(), orders: [] });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg as any);
  OTHER = await makeOrg(pg as any);
  TPL = await makeTemplate(pg as any);
  HOST = await makeHost(pg as any, { id: ulidish('host_'), state: 'ready' });
  LABEL = HOST.replace(/^host_/, '').toLowerCase();
  SBX = await makeSandbox(pg as any, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: ulidish('sbx_') });
  SBX_OTHER = await makeSandbox(pg as any, { orgId: OTHER, templateId: TPL, hostId: HOST }, { id: ulidish('sbx_') });
});

afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await setCert(null);
  for (const id of [SBX, SBX_OTHER]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg as any, ORG);
  await cleanupOrg(pg as any, OTHER);
  await pg.end();
});

dbTest('the expose answer: url_direct only for a granted org, a private port, a host serving its certificate; same path and token', async () => {
  await setCert(serving());
  __setConfigValueForTest(K.ORG_OVERRIDES, {});
  orgOf = () => ORG;
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  const got = await expose(SBX, 8080);
  const short = SBX.replace(/^sbx_/, '').toLowerCase();
  expect(got.url).toMatch(new RegExp(`^https://8080-${short}\\.(?:[a-z0-9-]+\\.)?sbx-int\\.platinum\\.dev/\\?t=`));
  expect(got.url_direct).toBe(`https://8080-${short}.${LABEL}.${SUFFIX}/?t=${got.token}`);
  // A public port carries no token: nothing the direct listener would admit.
  expect((await expose(SBX, 9090, true)).url_direct).toBeUndefined();
  // Another org on the same host, without the grant.
  orgOf = () => OTHER;
  expect((await expose(SBX_OTHER, 8080)).url_direct).toBeUndefined();
  orgOf = () => ORG;
});

dbTest('no certificate, a certificate for another address, or one about to lapse: no direct URL', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  orgOf = () => ORG;
  await setCert(null);
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  await setCert({ ...serving(), ip: '198.51.100.9' });
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  await setCert({ ...serving(), not_after: new Date(Date.now() + 3600_000).toISOString() });
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  await setCert({ ...serving(), status: 'pending' });
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
});

dbTest('a CDP URL\'s twin is wss on the host\'s name; a URL for another sandbox or without a token has none', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  await setCert(serving());
  const short = SBX.replace(/^sbx_/, '').toLowerCase();
  const twin = (await directTwinFor(SBX, ORG))!;
  expect(twin(`wss://3000-${short}.eu-west.sbx-int.platinum.dev/devtools/browser/x?t=abc.def`))
    .toBe(`wss://3000-${short}.${LABEL}.${SUFFIX}/devtools/browser/x?t=abc.def`);
  expect(twin(`wss://3000-${SBX_OTHER.replace(/^sbx_/, '').toLowerCase()}.eu-west.sbx-int.platinum.dev/?t=abc.def`)).toBeNull();
  expect(twin(`https://3000-${short}.eu-west.sbx-int.platinum.dev/`)).toBeNull();
  // The org check comes first: an org without the grant is answered without a read.
  expect(await directTwinFor(SBX, OTHER)).toBeNull();
});

dbTest('the direct domain: none inside the dashboard\'s domain or unset, and a certificate for another domain serves nothing', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  orgOf = () => ORG;
  await setCert(serving());
  expect((await expose(SBX, 8080)).url_direct).toContain(`.${LABEL}.${SUFFIX}/`);
  try {
    // The old design's names, under the dashboard cookie's domain: no direct URL at all.
    process.env.PT_DIRECT_SUFFIX = 'h.sbx-int.platinum.dev';
    await setCert({ ...serving(), name: `*.${LABEL}.h.sbx-int.platinum.dev` });
    expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
    delete process.env.PT_DIRECT_SUFFIX;
    expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  } finally { process.env.PT_DIRECT_SUFFIX = SUFFIX; }
  // A certificate issued under an earlier suffix is not this domain's.
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  await setCert(serving());
  expect((await expose(SBX, 8080)).url_direct).toContain(`.${LABEL}.${SUFFIX}/`);
});

// Round-3 security review: a lost or gone host's record may point at an address that is someone
// else's by now, and the direct URL carries the token in ?t=.
dbTest('a host that is not ready (lost, gone, draining): no direct URL, even with a serving certificate', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  orgOf = () => ORG;
  await setCert(serving());
  expect((await expose(SBX, 8080)).url_direct).toContain(`.${LABEL}.${SUFFIX}/`);
  try {
    for (const state of ['lost', 'gone', 'draining']) {
      await pg!`UPDATE hosts SET state = ${state} WHERE id = ${HOST}`;
      expect({ state, url_direct: (await expose(SBX, 8080)).url_direct }).toEqual({ state, url_direct: undefined });
      expect(await directTwinFor(SBX, ORG)).toBeNull();
    }
  } finally { await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${HOST}`; }
  expect((await expose(SBX, 8080)).url_direct).toContain(`.${LABEL}.${SUFFIX}/`);
});

// Round-4 security review: a host back from lost whose record was deleted must not be offered a
// direct URL before the record is made again, or clients cache the name's NXDOMAIN for ~30 min.
dbTest('a certificate whose host record is deleted (dns: deleted): no direct URL until it is back', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { directRouting: true } });
  orgOf = () => ORG;
  await setCert({ ...serving(), dns: 'deleted' });
  expect((await expose(SBX, 8080)).url_direct).toBeUndefined();
  await setCert({ ...serving(), dns: 'present' });
  expect((await expose(SBX, 8080)).url_direct).toContain(`.${LABEL}.${SUFFIX}/`);
});
