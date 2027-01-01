// How long a create served from the warm pool takes, and in how many sequential database round trips,
// against a REAL Postgres with every reply held back 10 ms (test/roundTrips.ts), through the real
// POST /v1/browsers. The sandbox layer is faked at internalRequest and the guest at execInvm, as in
// warmPool.route.int.test.ts: what is measured is the control plane's own path.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { BROWSER_TEMPLATE } from './image';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const pg = intPg(4);
let templateId = '';
let org = '';
const calls: string[] = [];
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (_auth: any, method: string, path: string) => {
    calls.push(`${method} ${path.replace(/sbx_[^/]+/, ':sid')}`);
    if (method === 'POST' && path.endsWith('/expose')) {
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([3000])},
                 metadata = metadata || ${pg.json({ exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: {} };
    }
    return { status: 503, body: { error: 'no capacity', code: 'capacity' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({ ...realInvm, execInvm: async () => ({ ok: true, exit_code: 0, stdout: '' }) }));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { poolKeyFor } = await import('./service');

const app = new Hono<any>();
app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_speed' }); await next(); });
app.use('/v1/browsers', browsersGate);
app.route('/v1/browsers', browsersRoute);
const create = async (body: unknown) => {
  const res = await app.request('/v1/browsers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
let seq = 0;
async function pooled(): Promise<{ id: string; sandboxId: string }> {
  const key = await poolKeyFor(org, { kind: 'headless', country: null });
  const sandboxId = await makeSandbox(pg, { orgId: org, templateId }, { state: 'running' });
  const id = `brw_SPEED${process.pid}X${seq++}`.toUpperCase();
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: id })} WHERE id = ${sandboxId}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes, cdp_access, fingerprint)
           VALUES (${id}, ${org}, ${sandboxId}, ${key}, now() - interval '30 seconds', now() - interval '29 seconds', now() - interval '1 minute', now(), 0, 'full',
                   ${pg.json({ seed: id, platform: 'linux' })})`;
  return { id, sandboxId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(() => {
  calls.length = 0;
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

/** `n` claims of `body` through the route, each with every database reply held back 10 ms: the median
 *  time from the request to the answer, and the most sequential round trips any one took. */
async function claims(n: number, body: Record<string, unknown>): Promise<{ ms: number; rt: number; stmts: string[] }> {
  const times: number[] = [];
  let rt = 0, stmts: string[] = [];
  for (let i = 0; i < n; i++) {
    const p = await pooled();
    const t0 = performance.now();
    const r = await roundTrips(() => create(body), 10);
    times.push(performance.now() - t0);
    expect(r.result.status, JSON.stringify(r.result.body)).toBe(201);
    expect(r.result.body.id).toBe(p.id);
    if (r.rt >= rt) { rt = r.rt; stmts = r.stmts.map((x) => `d${x.depth} ${x.sql.slice(0, 100)}`); }
  }
  times.sort((a, b) => a - b);
  return { ms: times[Math.floor(n / 2)], rt, stmts };
}

dbTest('a claim answers in 4 round trips, under 120 ms with 10 ms a round trip', async () => {
  // Warm every path once (statement preparation, config, the template's read), then measure.
  await pooled();
  await create({});
  const { ms, rt, stmts } = await claims(5, { name: 'speed' });
  console.log(`claim: median ${Math.round(ms)} ms, ${rt} round trips\n  ${stmts.join('\n  ')}`);
  // Before: 14 round trips, 170 ms (the claim's transaction one statement per step, its events, its
  // read, then an expose through the sandbox route and two reads of the exposure).
  // Now: the current template's read, the claim's transaction (two: its statements sent together, then
  // the commit), and the row's read beside the URL's.
  expect(rt).toBeLessThanOrEqual(4);
  expect(ms).toBeLessThan(120);
}, 60_000);

dbTest('a viewport\'s claim answers in 8 round trips, under 150 ms with 10 ms a round trip (the guest step faked)', async () => {
  await pooled();
  await create({ viewport: { width: 800, height: 600 } });
  const { ms, rt, stmts } = await claims(5, { viewport: { width: 800, height: 600 } });
  console.log(`viewport claim: median ${Math.round(ms)} ms, ${rt} round trips\n  ${stmts.join('\n  ')}`);
  // Before: 17 round trips, 237 ms.
  expect(rt).toBeLessThanOrEqual(8);
  // 97 ms measured here; the round trips above are the exact bound, the time has room for a busy runner.
  expect(ms).toBeLessThan(150);
}, 60_000);
