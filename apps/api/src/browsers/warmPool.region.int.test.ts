// A non-home region's warm-pool keeper fills its OWN region's pool, here, against a REAL Postgres and
// the REAL sandboxes route (browsers/warmPool.ts, service.ts fillPoolBrowser and poolRegion).
//
// Prod us-east, 2026-12-07: a fill named no region, so its sandbox create took the browser template's
// region (eu-west, where browser templates are built). The us-east control plane forwarded that
// in-process create to eu-west as `POST /` with no credential; eu-west answered 404 "no such route"
// ([req] POST / 404 anon on the EU CP, one per fill). Every us-east fill failed and no us-east create
// was ever served from the pool. Here this control plane is us-east, the template is eu-west's, and
// eu-west's API is a local server that answers as eu-west did.
//
// The sandbox create runs through the real dispatcher and sandboxes route (region, grant, residency,
// placement on a us-east host row). The host agent and the guest are faked: a placed sandbox is marked
// running, and every guest exec answers as a running Chromium does.
//
// Installs module mocks and sets PT_REGION before any import: run in its own process
// (scripts/test-files.sh does).
import { afterAll, beforeAll, expect, mock } from 'bun:test';

process.env.PT_REGION = 'us-east';
process.env.PT_REGIONAL_API = '1';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

// eu-west's API, as Prod's answered the forwarded fill: 404 to POST /.
const toEuWest: Array<{ method: string; path: string; credential: boolean }> = [];
const euWest = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  toEuWest.push({ method: req.method, path: new URL(req.url).pathname, credential: req.headers.has('authorization') });
  return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
} });

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeTemplate, makeHost, cleanupOrg } = await import('../test/factories');
const { BROWSER_TEMPLATE } = await import('./image');
const pg = intPg(4);

// The sandbox layer: the create is the real one; the port's expose and a delete are faked as in
// warmPool.route.int.test.ts (no host agent here to answer them).
const realDispatch = await import('../compat/core/dispatch');
const realInternalRequest = realDispatch.internalRequest;
const sandboxCalls: string[] = [];
mock.module('../compat/core/dispatch', () => ({
  ...realDispatch,
  internalRequest: async (auth: any, method: string, path: string, body?: unknown, query?: any, service?: any, extra?: any) => {
    sandboxCalls.push(`${method} ${path.replace(/sbx_[^/]+/, ':sid')}`);
    if (method === 'POST' && path === '/') return realInternalRequest(auth, method, path, body, query, service, extra);
    if (method === 'POST' && path.endsWith('/expose')) {
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([3000])},
                 metadata = metadata || ${pg.json({ exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: {} };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The guest: Chromium answers (cdpProbeOk reads "product"), and every other step succeeds.
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: '{"product":"HeadlessChrome/140.0.0.0"}\nresolved after 1 tries', stderr: '' }),
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { poolKeyFor } = await import('./service');
const { keepWarmPoolsOnce, __resetWarmPoolForTests } = await import('./warmPool');
const { Hono } = await import('hono');

let org = '';
let templateId = '';
let hostId = '';
let hostAgent: ReturnType<typeof setInterval> | null = null;
const CONFIG = [K.REGIONS, K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED];
const regions = (euBucket?: string, usBucket?: string) => ({
  'eu-west': { label: 'EU West', datacenters: ['eu-west'], api_origin: euWest.url.origin, ...(euBucket ? { bucket: euBucket } : {}) },
  'us-east': { label: 'US East', datacenters: ['us-east'], ...(usBucket ? { bucket: usBucket } : {}) },
});

const create = async (body: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_region' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request('/v1/browsers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  // The browser template, built in the home region and copied here (the copy's row is added by the first test).
  templateId = await makeTemplate(pg, { state: 'ready', region: 'eu-west' });
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, manifest_s3_key = ${`templates/${templateId}/manifest.json`},
             manifest_s3_bucket = 'pt-eu' WHERE id = ${templateId}`;
  // One us-east host with room: where this region places.
  hostId = await makeHost(pg, { state: 'ready', region: 'us-east' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${hostId}`;
  // The host agent, as far as a create's hold sees it: a sandbox placed here comes up.
  hostAgent = setInterval(() => {
    pg`UPDATE sandboxes SET state = 'running' WHERE org_id = ${org} AND deleted_at IS NULL AND state NOT IN ('running', 'deleted', 'failed-start')`.catch(() => {});
  }, 100);
  __resetWarmPoolForTests();
  __setConfigValueForTest(K.REGIONS, regions('pt-eu', 'pt-us'));
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true, regions: ['us-east'] } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
});
afterAll(async () => {
  if (hostAgent) clearInterval(hostAgent);
  euWest.stop(true);
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  if (DB_READY && org) {
    await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM hosts WHERE id = ${hostId}`;
    await pg`DELETE FROM template_regions WHERE template_id = ${templateId}`;
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

/** This region's ready copy of the template (templateResidency.ts), as the copy job leaves it. */
const copyHere = () => pg`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state)
  VALUES (${templateId}, 'us-east', 'pt-us', ${`templates/${templateId}/manifest.json`}, 'ready') ON CONFLICT DO NOTHING`;

dbTest('the pool waits for this region\'s copy of the template: no key and no fill until it is ready here', async () => {
  // eu-west built it; us-east has no copy yet (a new recipe's image is copied for minutes after its build).
  await pg`DELETE FROM template_regions WHERE template_id = ${templateId}`;
  expect(await poolKeyFor(org, { kind: 'headless', country: null })).toBeNull();
  expect((await keepWarmPoolsOnce()).started).toBe(0);
  await copyHere();
  // The key names this region, not the template's.
  const key = await poolKeyFor(org, { kind: 'headless', country: null });
  expect(key).not.toBeNull();
  expect(toEuWest).toEqual([]);
});

dbTest('a us-east keeper fills its own pool in us-east, never forwarded, and a us-east create claims it', async () => {
  await copyHere();
  const pass = await keepWarmPoolsOnce();
  expect(pass.started).toBe(1);
  // The keeper never awaits its fills: wait for this one to finish, either way.
  let row: any;
  for (const until = Date.now() + 30_000; Date.now() < until;) {
    [row] = await pg`SELECT b.id, b.pool_key, b.region, b.chromium_answered_at, s.region AS sandbox_region, s.metadata->>'pool' AS pooled
                     FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                     WHERE b.org_id = ${org} AND b.pool_key IS NOT NULL AND b.deleted_at IS NULL`;
    if (row?.chromium_answered_at || toEuWest.length) break;
    await Bun.sleep(100);
  }
  // Nothing reached eu-west. Before the fix: [{ method: 'POST', path: '/', credential: false }], the fill
  // failing "no such route", and no pooled browser.
  expect(toEuWest).toEqual([]);
  expect(row?.chromium_answered_at ?? null).not.toBeNull();
  // Made here: its sandbox placed in us-east, platform inventory until a claim, keyed for this region's claims.
  expect(row.sandbox_region).toBe('us-east');
  expect(row.pooled).toBe('true');
  expect(row.region).toBe('us-east');
  expect(row.pool_key).toBe(await poolKeyFor(org, { kind: 'headless', country: null }));
  expect(sandboxCalls).toEqual(['POST /']);

  // A create of the org in us-east (as Kortix's are) is served from it: the pooled browser, nothing made.
  sandboxCalls.length = 0;
  const r = await create({ region: 'us-east', name: 'served' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body).toMatchObject({ id: row.id, status: 'running', name: 'served', region: 'us-east' });
  // Nothing made, nor an expose call: the claim wrote the port's exposure itself.
  expect(sandboxCalls).toEqual([]);
  // The claimed row says what its caller asked for, as a regular create's does.
  const [claimed] = await pg`SELECT pool_key, region FROM browsers WHERE id = ${row.id}`;
  expect(claimed).toEqual({ pool_key: null, region: 'us-east' });
  expect(toEuWest).toEqual([]);
}, 40_000);

dbTest('an in-process create for a region this control plane does not serve is refused, naming it, and never forwarded', async () => {
  // Any in-process caller (the browsers service, the vendor layers) that lands elsewhere: before, the
  // same credential-less `POST /` to eu-west and its 404 "no such route". Landing there through its
  // template's region (the path every us-east fill took), and by naming it.
  const auth = { orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' } as any;
  for (const region of [undefined, 'eu-west']) {
    const r = await realInternalRequest<any>(auth, 'POST', '/', { template: templateId, cpu: 1, ram_mb: 512, disk_gb: 2, ...(region ? { region } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body).toMatchObject({ code: 'cross_region_in_process', region: 'eu-west' });
  }
  expect(toEuWest).toEqual([]);
});
