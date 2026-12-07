// Kortix's session-browser create served from the warm pool, against a REAL Postgres, with REAL fills
// (service.ts fillPoolBrowser through createBrowser) and claims through POST /v1/browsers, on a us-east
// control plane as Prod's.
//
// The body is the one Kortix's connector sends (CompanyOS apps/api/src/connectors/kortix-agent/browser/
// settings.ts browserCreateFields + platinum.ts createBrowser) as it reaches Platinum once `mode: "auto"`
// has been refused (403 auto_mode_not_enabled: the org has no browserAuto grant; Kortix then leaves it
// out for 10 minutes): a fingerprint country with no proxy, restricted CDP, CAPTCHA solving, a region,
// an idle timeout and a run-time limit. Before: the fingerprint's country without a managed proxy sent
// every such create to a cold start (us-east, 2026-12-07: 0 of 993 creates a day from the pool).
//
// The sandbox layer is faked at internalRequest (a create makes a running row) and the guest at
// execInvm (every step answers), as in warmPool.route.int.test.ts. Installs module mocks and sets
// PT_REGION before any import: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';

process.env.PT_REGION = 'us-east';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
process.env.PT_CAPTCHA_SOLVER_KEY = 'test-key-not-real';
process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid';

const { Hono } = await import('hono');
const { ulid } = await import('ulid');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeTemplate, cleanupOrg } = await import('../test/factories');
const { BROWSER_TEMPLATE } = await import('./image');
const pg = intPg(4);
let templateId = '';
let org = '';
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _q?: unknown, service?: any) => {
    if (method === 'POST' && path === '/') {
      const id = `sbx_${ulid()}`;
      await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime, region, metadata)
               VALUES (${id}, ${auth.orgId}, ${templateId}, 'running', 2, 2048, 10, now(), 'microvm', 'us-east',
                       ${pg.json({ ...(service?.pool ? { pool: true } : {}), ...(service?.browser_id ? { browser_id: service.browser_id } : {}), ...(body?.metadata ?? {}) })})`;
      await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at) VALUES (${id}, now(), now(), now())`;
      return { status: 201, body: { id, state: 'running', via: 'restore', exposed: [] } };
    }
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
    return { status: 200, body: {} };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: '{"product":"HeadlessChrome/140.0.0.0"}\nresolved after 1 tries', stderr: '' }),
  // The restricted filter's file and the CAPTCHA agent's config, written into the guest.
  writeFile: async () => {},
  deletePath: async () => {},
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { fillPoolBrowser } = await import('./service');
const { __resetWarmPoolForTests } = await import('./warmPool');
const { __resetPlacesForTests, usualPlace } = await import('./poolPlace');

const app = new Hono<any>();
app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_kortix' }); await next(); });
app.use('/v1/browsers', browsersGate);
app.route('/v1/browsers', browsersRoute);
const create = async (body: unknown) => {
  const res = await app.request('/v1/browsers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
/** Kortix's session browser create, as it reaches Platinum (see the head of this file). */
const kortixBody = () => ({
  headful: false,
  fingerprint: { country: 'US' },
  region: 'us-east',
  idle_timeout_minutes: 10,
  captcha: { solve: 'auto' },
  cdp_access: 'restricted',
  max_duration_minutes: 120,
  on_expire: 'delete',
  metadata: { kortix_run: crypto.randomUUID(), kortix_project: '05b9519d-0000-0000-0000-000000000000', kortix_session: crypto.randomUUID() },
});
const BUCKET = { kind: 'headless' as const, country: null, restricted: true };

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready', region: 'us-east' });
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(async () => {
  __resetWarmPoolForTests();
  __resetPlacesForTests();
  __setConfigValueForTest(K.REGIONS, { 'us-east': { label: 'US East', datacenters: ['us-east'] }, 'eu-west': { label: 'EU West', datacenters: ['eu-west'] } });
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 2);
  // Kortix's creates are restricted: the bucket the pool needs (Prod lists only the full-CDP ones).
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless,headless:restricted');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true, browserWarmPoolSize: 20, regions: ['us-east'], captchaSolving: true,
    maxTotalCpu: 1000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 100_000 } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  if (!DB_READY) return;
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`DELETE FROM region_state WHERE key = 'browsers.warm_pool.places'`;
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.REGIONS, K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  await pg`DELETE FROM region_state WHERE key = 'browsers.warm_pool.places'`;
  await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('Kortix\'s session browser create is served from the pool, with its CAPTCHA solving installed at the claim', async () => {
  // Kortix's first create of the day is cold, and notes the place it names.
  const first = await create(kortixBody());
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  for (let i = 0; i < 50 && !(await usualPlace(org)); i++) { __resetPlacesForTests(); await Bun.sleep(20); }
  expect(await usualPlace(org)).toEqual({ country: 'US' });
  // The keeper's fills of the restricted bucket, drawn for that place.
  const pooled = new Set<string>();
  for (let i = 0; i < 10; i++) pooled.add(await fillPoolBrowser(org, BUCKET));
  let served = 0;
  for (let i = 0; i < 10; i++) {
    const r = await create(kortixBody());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'running', cdp_access: 'restricted', region: 'us-east' });
    expect(r.body.captcha?.solve).toBe('auto');
    if (pooled.has(r.body.id)) served++;
  }
  // Before: 0 (a fingerprint country with no managed proxy never claimed).
  expect(served).toBe(10);
  // Claimed: the caller's metadata and limits, CAPTCHA settings with their token, ready and billed from now.
  const rows = await pg`SELECT b.metadata, b.captcha, b.captcha_token_hash IS NOT NULL AS tok, b.ready_at IS NOT NULL AS ready, b.pool_key,
                               s.metadata->>'pool' AS pooled, w.held FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                               JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id WHERE b.id IN ${pg([...pooled])}`;
  expect(rows.map((r) => ({ pool_key: r.pool_key, pooled: r.pooled, ready: r.ready, tok: r.tok, held: r.held === true, solve: r.captcha?.solve, run: !!r.metadata?.kortix_run })))
    .toEqual(rows.map(() => ({ pool_key: null, pooled: null, ready: true, tok: true, held: false, solve: 'auto', run: true })));
}, 60_000);

dbTest('a pool filled for one place serves no create naming another, nor one naming none', async () => {
  await create(kortixBody());
  for (let i = 0; i < 50 && !(await usualPlace(org)); i++) { __resetPlacesForTests(); await Bun.sleep(20); }
  const pooled = new Set<string>();
  for (let i = 0; i < 4; i++) pooled.add(await fillPoolBrowser(org, BUCKET));
  const de = await create({ ...kortixBody(), fingerprint: { country: 'DE' } });
  expect(de.status).toBe(201);
  expect(pooled.has(de.body.id)).toBe(false);
  const { fingerprint: _f, ...none } = kortixBody();
  const plain = await create(none);
  expect(plain.status).toBe(201);
  expect(pooled.has(plain.body.id)).toBe(false);
  // A timezone the pool was not drawn for is another browser too.
  const tz = await create({ ...kortixBody(), fingerprint: { country: 'US', timezone: 'America/Chicago' } });
  expect(pooled.has(tz.body.id)).toBe(false);
}, 60_000);

dbTest('plain creates after one that named a place take the pool back: its next fills are plain and serve plain creates', async () => {
  // Release gate 1bac6d44d (2026-12-07): one create naming a timezone keyed the org's no-proxy fills to that place
  // for a day, and every plain create after it (browsers.warm_pool's captcha claims) went cold for 240 s.
  await create(kortixBody());
  for (let i = 0; i < 50 && !(await usualPlace(org)); i++) { __resetPlacesForTests(); await Bun.sleep(20); }
  expect(await usualPlace(org)).toEqual({ country: 'US' });
  const { fingerprint: _f, ...none } = kortixBody();
  // Four plain creates: the place is given back once 4 or more are noted and at most 1/4 name it
  // (poolPlace.ts decidePlace). Before this fix it stayed for PLACE_KEEP_MS (a day).
  for (let i = 0; i < 4; i++) expect((await create(none)).status).toBe(201);
  for (let i = 0; i < 50 && (await usualPlace(org)); i++) { __resetPlacesForTests(); await Bun.sleep(20); }
  expect(await usualPlace(org)).toBeNull();
  const pooled = new Set<string>();
  for (let i = 0; i < 4; i++) pooled.add(await fillPoolBrowser(org, BUCKET));
  let served = 0;
  for (let i = 0; i < 4; i++) {
    const r = await create(none);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.captcha?.solve).toBe('auto');
    if (pooled.has(r.body.id)) served++;
  }
  expect(served).toBe(4);
}, 60_000);

dbTest('an org that mixes plain creates and creates naming a place keeps its place: its pool is not retired at every switch', async () => {
  await create(kortixBody());
  for (let i = 0; i < 50 && !(await usualPlace(org)); i++) await Bun.sleep(20);
  expect(await usualPlace(org)).toEqual({ country: 'US' });
  const { fingerprint: _f, ...none } = kortixBody();
  for (let i = 0; i < 7; i++) expect((await create(i % 2 ? kortixBody() : none)).status).toBe(201);
  await Bun.sleep(200);
  __resetPlacesForTests();
  expect(await usualPlace(org)).toEqual({ country: 'US' });
  const pooled = new Set<string>();
  for (let i = 0; i < 2; i++) pooled.add(await fillPoolBrowser(org, BUCKET));
  let served = 0;
  for (let i = 0; i < 2; i++) if (pooled.has((await create(kortixBody())).body.id)) served++;
  expect(served).toBe(2);
}, 60_000);

dbTest('an org whose creates never named a place writes no place record for its plain creates', async () => {
  // Guards the write path: a plain create of such an org must not write a null entry into the shared row.
  const { fingerprint: _f, ...none } = kortixBody();
  for (let i = 0; i < 5; i++) expect((await create(none)).status).toBe(201);
  await Bun.sleep(200);
  const [row] = await pg`SELECT value->${org} AS e FROM region_state WHERE key = 'browsers.warm_pool.places'`;
  expect(row?.e ?? null).toBeNull();
}, 60_000);
