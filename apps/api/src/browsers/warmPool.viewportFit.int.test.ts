// Creates with a viewport served from the warm pool, against a REAL Postgres, with REAL fills
// (service.ts fillPoolBrowser through createBrowser) and claims through POST /v1/browsers.
//
// A claim with a viewport takes only a pooled browser whose screen is the one a create with that viewport
// draws: a 1920x1080 viewport's window (1920x1167) fits only a 2560x1440 screen, which ~15% of machines
// draw, so a benchmark creating with it found the pool 2-9 times in 30 (EU, 2026-12-07). The org's
// viewport creates now note their viewport, and its fills draw their screen for it.
//
// The sandbox layer is faked at internalRequest (a create makes a running row) and the guest at
// execInvm (Chromium answers), as in warmPool.route.int.test.ts. Installs module mocks: run in its
// own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from './image';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
// The built-in CAPTCHA solving, for the plain-and-CAPTCHA test below (no solver is called here).
process.env.PT_CAPTCHA_SOLVER_KEY = 'test-key-not-real';
process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid';
const pg = intPg(4);
let templateId = '';
let org = '';
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, _body?: unknown, _q?: unknown, service?: any) => {
    if (method === 'POST' && path === '/') {
      // The sandbox, restored and running, as the real create answers one.
      const id = `sbx_${ulid()}`;
      await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, created_at, runtime, metadata)
               VALUES (${id}, ${auth.orgId}, ${templateId}, 'running', 2, 2048, 10, now(), 'microvm',
                       ${pg.json({ ...(service?.pool ? { pool: true } : {}), ...(service?.browser_id ? { browser_id: service.browser_id } : {}) })})`;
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
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: '{"product":"HeadlessChrome/140.0.0.0"}\nresolved after 1 tries', stderr: '' }),
  // The CAPTCHA agent's config, written into the guest at a claim.
  writeFile: async () => {},
  deletePath: async () => {},
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { fillPoolBrowser } = await import('./service');
const { __resetViewportsForTests, __resetWarmPoolForTests, noteViewport, usualViewport } = await import('./warmPool');

const app = new Hono<any>();
app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_vpfit' }); await next(); });
app.use('/v1/browsers', browsersGate);
app.route('/v1/browsers', browsersRoute);
const create = async (body: unknown) => {
  const res = await app.request('/v1/browsers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const VP = { width: 1920, height: 1080 };

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(async () => {
  __resetWarmPoolForTests();
  __resetViewportsForTests();
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 2);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  // Room in its resource pool for every browser here: a claimed one counts against it, as a create's does.
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true, browserWarmPoolSize: 64, captchaSolving: true, maxTotalCpu: 1000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 100_000 } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  if (!DB_READY) return;
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`DELETE FROM region_state WHERE key = 'browsers.warm_pool.viewports'`;
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  await pg`DELETE FROM region_state WHERE key = 'browsers.warm_pool.viewports'`;
  await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

/** `n` real fills of the org's headless pool; their browser ids. */
async function fill(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await fillPoolBrowser(org, { kind: 'headless', country: null }));
  return ids;
}

dbTest('creates with the org\'s usual viewport are served from the pool at least 9 times in 10', async () => {
  // A create with the viewport notes it (as the benchmark's first, cold, create does); the fills read it.
  const first = await create({ viewport: VP });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  for (let i = 0; i < 50 && !(await usualViewport(org)); i++) { __resetViewportsForTests(); await Bun.sleep(20); }
  expect(await usualViewport(org)).toEqual(VP);
  const pooled = new Set(await fill(30));
  const served: string[] = [];
  for (let i = 0; i < 30; i++) {
    const r = await create({ viewport: VP });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    if (pooled.has(r.body.id)) served.push(r.body.id);
  }
  console.log(`viewport ${VP.width}x${VP.height}: ${served.length} of 30 creates served from the pool`);
  // Before: a pooled browser kept its machine's own screen, and ~15% hold this viewport's window.
  expect(served.length).toBeGreaterThanOrEqual(27);
  // Each one claimed is its caller's, with the viewport asked for, and none left in the pool.
  const rows = await pg`SELECT viewport, pool_key FROM browsers WHERE id IN ${pg(served)}`;
  expect(rows.every((r) => r.pool_key === null && r.viewport.width === VP.width && r.viewport.height === VP.height)).toBe(true);
}, 60_000);

dbTest('an org with no viewport creates keeps its machines\' own screens, and its plain creates are served', async () => {
  const pooled = new Set(await fill(10));
  const hints = await pg`SELECT count(*)::int AS n FROM browsers WHERE id IN ${pg([...pooled])} AND viewport IS NOT NULL`;
  expect(hints[0].n).toBe(0);
  let served = 0;
  for (let i = 0; i < 10; i++) { const r = await create({}); expect(r.status).toBe(201); if (pooled.has(r.body.id)) served++; }
  expect(served).toBe(10);
}, 60_000);

// The lane's warm_pool check, 2026-12-07 (release 1bac6d44d's gate): its org made viewport creates, so every
// headless fill was drawn for that viewport, and a claim with no viewport took only a browser on its
// machine's own screen: its plain and CAPTCHA creates all went cold ("no create with captcha settings was
// served from the warm pool within 240 s").
dbTest('an org that records a viewport still has its plain and CAPTCHA creates served from the pool', async () => {
  const first = await create({ viewport: VP });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  for (let i = 0; i < 50 && !(await usualViewport(org)); i++) { __resetViewportsForTests(); await Bun.sleep(20); }
  expect(await usualViewport(org)).toEqual(VP);
  const filled = await fill(8);
  // Only viewport-drawn ones in the pool (a machine whose own screen held the viewport is drawn plain):
  // the case where no plain-drawn browser is left.
  await pg`UPDATE browsers SET deleted_at = now() WHERE id IN ${pg(filled)} AND viewport IS NULL`;
  const pooled = new Set((await pg`SELECT id FROM browsers WHERE id IN ${pg(filled)} AND deleted_at IS NULL`).map((r) => r.id as string));
  expect(pooled.size).toBeGreaterThanOrEqual(2);
  // Before: both cold (a claim with no viewport took only `viewport IS NULL` rows).
  const plain = await create({});
  expect(plain.status, JSON.stringify(plain.body)).toBe(201);
  expect(pooled.has(plain.body.id)).toBe(true);
  const captcha = await create({ captcha: { solve: 'auto' } });
  expect(captcha.status, JSON.stringify(captcha.body)).toBe(201);
  expect(pooled.has(captcha.body.id)).toBe(true);
  expect(captcha.body.captcha?.solve).toBe('auto');
  // Each is its caller's: no viewport it did not ask for.
  const rows = await pg`SELECT id, viewport FROM browsers WHERE id IN (${plain.body.id}, ${captcha.body.id})`;
  expect(rows.map((r) => r.viewport)).toEqual([null, null]);
  // A plain-drawn browser comes first when there is one: one filled plain now (the org's viewport forgotten).
  await pg`DELETE FROM region_state WHERE key = 'browsers.warm_pool.viewports'`;
  __resetViewportsForTests();
  const [plainDrawn] = await fill(1);
  const next = await create({});
  expect(next.body.id).toBe(plainDrawn);
}, 60_000);
