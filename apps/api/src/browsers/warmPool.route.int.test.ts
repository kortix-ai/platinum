// POST /v1/browsers through the warm pool, end to end in the control plane, against a REAL Postgres
// (browsers/warmPool.ts): the create path's own wiring (the grant, the bucket, the key, admission, the
// claim, the first URL), the admission a claim meets like a cold create (402 at zero balance, not a
// pooled browser), the fallback when a claimed sandbox went away, and the keeper's drain and retires.
// The sandbox layer is faked at internalRequest, as in restrictedCdp.int.test.ts.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from './image';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const pg = intPg(4);
let templateId = '';
let org = '';
// What the faked sandbox create answers: the regular path's sandbox create.
let coldAnswer: { status: number; body: any } = { status: 503, body: { error: 'no capacity', code: 'capacity' } };
const calls: string[] = [];
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (_auth: any, method: string, path: string) => {
    calls.push(`${method} ${path.replace(/sbx_[^/]+/, ':sid')}`);
    if (method === 'POST' && path === '/') return coldAnswer;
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

// The guest: block_ads's hosts write on a claimed browser (service.ts writeAdHosts) is the only exec a claim makes.
const realInvm = await import('../invmAgent');
const guest: string[][] = [];
let adsExit = 0;
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    guest.push([sandboxId, ...cmd]);
    return { ok: true, exit_code: cmd[2]?.includes('pt-saver-ads') ? adsExit : 0, stdout: '' };
  },
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { poolKeyFor } = await import('./service');
const { keepWarmPoolsOnce, __resetWarmPoolForTests } = await import('./warmPool');

const call = async (body: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_t' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request('/v1/browsers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
let seq = 0;
/** A ready pooled browser of the org's headless pool, as a fill leaves it (port unexposed). */
async function pooled(state = 'running'): Promise<{ id: string; sandboxId: string }> {
  const key = await poolKeyFor(org, { kind: 'headless', country: null });
  const sandboxId = await makeSandbox(pg, { orgId: org, templateId }, { state });
  const id = `brw_POOLROUTE${process.pid}${Date.now().toString(36)}${seq++}`.toUpperCase().replace(/[^0-9A-Z_]/g, '');
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: id })} WHERE id = ${sandboxId}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes, cdp_access)
           VALUES (${id}, ${org}, ${sandboxId}, ${key}, now() - interval '30 seconds', now() - interval '29 seconds', now() - interval '1 minute', now(), 0, 'full')`;
  return { id, sandboxId };
}
const poolKeyOf = async (id: string) => (await pg`SELECT pool_key FROM browsers WHERE id = ${id}`)[0]?.pool_key ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(() => {
  if (!DB_READY) return;
  calls.length = 0;
  coldAnswer = { status: 503, body: { error: 'no capacity', code: 'capacity' } };
  __resetWarmPoolForTests();
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST]) __setConfigValueForTest(k, undefined);
  await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('a plain create of a granted org is served from its pool: the pooled browser, running, its first URL minted, nothing made', async () => {
  const p = await pooled();
  const r = await call({ name: 'served', metadata: { team: 'a' } });
  expect(r.status).toBe(201);
  expect(r.body).toMatchObject({ id: p.id, sandbox_id: p.sandboxId, status: 'running', name: 'served', metadata: { team: 'a' }, cdp_access: 'full' });
  expect(r.body.cdp_url).toMatch(/^wss?:\/\//);
  // No sandbox create, and no expose call: the claim wrote the port's exposure itself, as an expose writes
  // it (private, a token's generation), with the pool mark gone.
  expect(calls).toEqual([]);
  const [sbx] = await pg`SELECT exposed_ports, metadata->'exposures'->'3000' AS e, metadata->>'pool' AS pool FROM sandboxes WHERE id = ${p.sandboxId}`;
  expect(sbx).toEqual({ exposed_ports: [3000], e: { public: false, has_token: true, generation: 0 }, pool: null });
  expect(await poolKeyOf(p.id)).toBeNull();
  const [e] = await pg`SELECT array_agg(type ORDER BY seq) AS types FROM browser_events WHERE browser_id = ${p.id}`;
  expect(e.types).toEqual(['browser.created', 'browser.ready']);
});

dbTest('block_ads is served from the pool: the claim writes the ad hosts into that guest before it answers; a failed write fails the create', async () => {
  const p = await pooled();
  guest.length = 0;
  const r = await call({ block_ads: true });
  expect(r.status).toBe(201);
  expect(r.body).toMatchObject({ id: p.id, sandbox_id: p.sandboxId, status: 'running', block_ads: true });
  expect(guest.filter((g) => g[3]?.includes('pt-saver-ads')).map((g) => g[0])).toEqual([p.sandboxId]);
  // Still a claim: no sandbox create (nor an expose call: the claim exposed the port).
  expect(calls).toEqual([]);
  // The write fails: the create answers its code and the claimed browser is not handed out.
  const q = await pooled();
  adsExit = 1;
  try {
    const f = await call({ block_ads: true });
    expect(f.status).toBe(500);
    expect(f.body.code).toBe('browser_block_ads_failed');
    expect(guest.filter((g) => g[3]?.includes('pt-saver-ads')).map((g) => g[0])).toEqual([p.sandboxId, q.sandboxId]);
    expect(calls).toContain('DELETE /:sid');
    // Not left running and claimed behind the 500: failed and deleted, its sandbox with it.
    const [b] = await pg`SELECT failed_at, deleted_at, last_error FROM browsers WHERE id = ${q.id}`;
    expect([!!b.failed_at, !!b.deleted_at, b.last_error]).toEqual([true, true, 'the ad and tracker block could not be written in the browser']);
    // Never ready: created, then failed (browser.ready waits for the write).
    const [ev] = await pg`SELECT array_agg(type ORDER BY seq) AS types FROM browser_events WHERE browser_id = ${q.id}`;
    expect(ev.types).toEqual(['browser.created', 'browser.failed']);
  } finally { adsExit = 0; }
});

dbTest('an org at zero balance gets 402 from the regular path, not a pooled browser', async () => {
  const p = await pooled();
  __setConfigValueForTest(K.BILLING_ENFORCED, true);
  __setConfigValueForTest(K.ENFORCE_ORG_ALLOWLIST, [org]);
  coldAnswer = { status: 402, body: { error: 'insufficient credits', code: 'insufficient_credits' } };
  const r = await call({});
  expect(r.status).toBe(402);
  expect(r.body.code).toBe('insufficient_credits');
  expect(calls[0]).toBe('POST /');
  expect(await poolKeyOf(p.id)).not.toBeNull();
  // The keeper retires that org's pooled browsers too: the bucket is not admitted.
  const out = await keepWarmPoolsOnce();
  expect(out.retired).toContain(p.id);
  expect(out.started).toBe(0);
  __setConfigValueForTest(K.ENFORCE_ORG_ALLOWLIST, undefined);
});

dbTest('a pooled sandbox that went away under the claim is not handed out: the create takes the regular path', async () => {
  const p = await pooled('stopped');
  const r = await call({});
  expect(r.status).toBe(503);
  expect(calls).toEqual(['POST /']);
  expect(await poolKeyOf(p.id)).not.toBeNull();
});

dbTest('the keeper: size 0 drains every pooled browser; a failed fill is retired; one bucket\'s refusal leaves another bucket alone', async () => {
  // The earlier tests' pooled browsers are not this test's.
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND pool_key IS NOT NULL AND deleted_at IS NULL`;
  const ready = await pooled();
  const failed = await pooled();
  await pg`UPDATE browsers SET failed_at = now(), ready_at = NULL WHERE id = ${failed.id}`;
  const retired: string[] = [];
  const fills: string[] = [];
  const deps = {
    keyFor: (o: string, b: any) => poolKeyFor(o, b),
    admits: async (_o: string, b: any) => b.country === null,
    fill: async (_o: string, b: any) => { fills.push(b.country ?? 'direct'); return 'brw_x'; },
    retire: async (_o: string, id: string) => { retired.push(id); await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${id}`; return true; },
  };
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless,headless:US');
  let out = await keepWarmPoolsOnce(deps);
  // The failed one goes; the ready direct one stays; the :US bucket is not admitted, so nothing fills it.
  expect(retired).toEqual([failed.id]);
  expect(fills).toEqual([]);
  // Size 0 (or the grant gone): every pooled browser left is retired.
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 0);
  out = await keepWarmPoolsOnce(deps);
  expect(out.retired).toEqual([ready.id]);
  expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org} AND pool_key IS NOT NULL AND deleted_at IS NULL`)[0].n).toBe(0);
});
