// PER-ORG RAM OVERCOMMIT through POST /v1/sandboxes (org setting ramOvercommit,
// config.ts orgRamOvercommit; scheduler.ts ramOvercommitOf).
//
// Real Postgres, the real create route. One host in a pool of this file's own,
// granted to two orgs: 1,000 MB raw at ratio 0.8 is 800 MB sellable, room for
// ONE 600 MB box. The org with ramOvercommit 2 gets a 1,600 MB line: two boxes,
// never three. The org without it gets one, on every create path the route
// has: the in-transaction schedule(), the early reservation
// (placement.reserve_before_spawn_tx), the collapsed terminal create and the
// burst-spread pick. The booking is the full ram_mb on all of them, so the
// capacity recompute keeps it and the other org sees no room on the host the
// first one filled. The measured memory gate and the kill switch
// (flags.org_ram_overcommit) put the org back at one or none.
import { beforeAll, afterAll, afterEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import * as scheduler from '../scheduler';
import * as wake from '../commandWake';
import { __resetBucketsForTest } from '../rateLimit';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
const POOL = `ramoc-${process.pid}`;
const RAM_TOTAL = 1000;   // x 0.8 = 800 MB sellable: one 600 MB box; x 0.8 x 2 = 1,600: two
const BOX = 600;
let ON = '', OFF = '', HOST = '', seq = 0;
const tpl: Record<string, { id: string; name: string }> = {};
const keys = [K.ORG_OVERRIDES, K.RAM_ALLOC_RATIO, K.ORG_RAM_OVERCOMMIT, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS,
  K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
let as = '';
let apiKeyId: string | null = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: as, scopes: undefined, apiKeyId, userId: null }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

async function create(org: string): Promise<{ status: number; body: any }> {
  as = org;
  const r = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: tpl[org]!.name, name: `ramoc-${process.pid}-${++seq}`, cpu: 1, ram_mb: BOX, disk_gb: 2,
      wait: false, pool: POOL, pool_fallback: 'none' }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
/** Creates for `org` until one is refused; the statuses, and every refusal is a RAM capacity 503. */
async function fill(org: string, max = 4): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < max; i++) {
    const r = await create(org);
    out.push(r.status);
    if (r.status !== 201) {
      expect(r.status, JSON.stringify(r.body)).toBe(503);
      expect(r.body?.code).toBe('capacity');
      break;
    }
  }
  return out;
}
const allocated = async () => Number((await pg`SELECT ram_allocated_mb FROM hosts WHERE id = ${HOST}`)[0].ram_allocated_mb);
const overrides = (extra: Record<string, unknown> = {}) => setConfig(K.ORG_OVERRIDES, {
  ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}),
  [ON]: { tier: 'enterprise', inflight: 1000, pools: [POOL], ramOvercommit: 2, ...extra },
  [OFF]: { tier: 'enterprise', inflight: 1000, pools: [POOL], ...extra },
}, 'org-ram-overcommit-test');
const flags = async (on: Record<string, boolean>) => {
  for (const key of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX]) await setConfig(key, on[key] ?? false, 'org-ram-overcommit-test');
};

async function reset() {
  for (const org of [ON, OFF]) {
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  }
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
    metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 5, mem_used_pct: 1, load1: 0, netPolicyV: 0 })} WHERE id = ${HOST}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  ON = await makeOrg(pg);
  OFF = await makeOrg(pg);
  for (const org of [ON, OFF]) {
    const id = await makeTemplate(pg, { state: 'ready', hostId: null });
    const name = `ramoc-${process.pid}-${org.slice(-6)}`;
    await pg`UPDATE templates SET org_id = ${org}, name = ${name}, manifest_s3_key = ${`templates/${id}/manifest.json`} WHERE id = ${id}`;
    tpl[org] = { id, name };
  }
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET pool = ${POOL}, cpu_total = 1000, ram_total_mb = ${RAM_TOTAL}, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now() WHERE id = ${HOST}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  await setConfig(K.RAM_ALLOC_RATIO, 0.8, 'org-ram-overcommit-test');
  await setConfig(K.BILLING_ENFORCED, false, 'org-ram-overcommit-test');
  await overrides();
  await reset();
});
afterEach(async () => {
  __resetBucketsForTest();
  if (!DB_READY) return;
  apiKeyId = null;
  await reset();
  await overrides();
  await flags({});
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_RAM_OVERCOMMIT}`;
  await setConfig(K.ORG_RAM_OVERCOMMIT, true, 'org-ram-overcommit-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await reset();
  for (const org of [ON, OFF]) await pg`DELETE FROM templates WHERE id = ${tpl[org]!.id}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  for (const org of [ON, OFF]) await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'org-ram-overcommit-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

const T = 60_000;
const quiet = () => spyOn(wake, 'wakeHost').mockImplementation(() => {});

dbTest('in-transaction placement: the org without the setting gets one box, the org with ramOvercommit 2 gets two', async () => {
  const w = quiet();
  try {
    expect(await fill(OFF)).toEqual([201, 503]);
    expect(await allocated()).toBe(BOX);
    await reset();
    expect(await fill(ON)).toEqual([201, 201, 503]);
    // Booked at the full ram_mb: two whole boxes, 400 MB past the 800 MB line.
    expect(await allocated()).toBe(2 * BOX);
    const rows = await pg`SELECT host_id, ram_mb FROM sandboxes WHERE org_id = ${ON} AND deleted_at IS NULL`;
    expect(rows.map((r: any) => [r.host_id, Number(r.ram_mb)])).toEqual([[HOST, BOX], [HOST, BOX]]);
    // The capacity recompute books the same from the live rows.
    await scheduler.reconcileHostCapacity();
    expect(await allocated()).toBe(2 * BOX);
    // The org without the setting sees no room on the host the other org filled.
    expect(await fill(OFF)).toEqual([503]);
    expect(await allocated()).toBe(2 * BOX);
    // The refusal's diagnosis (the operator's audit record) names the line each create was judged against.
    await flushAudit();
    const limit = async (org: string) => (await pg`SELECT metadata FROM audit_events
      WHERE org_id = ${org} AND action = 'sandbox.create.no_capacity' ORDER BY created_at DESC LIMIT 1`)[0]
      ?.metadata?.excluded_hosts?.find((e: any) => e.host_id === HOST);
    expect(await limit(ON)).toMatchObject({ reason: 'ram_allocation_limit', ram_limit_mb: 1600 });
    expect(await limit(OFF)).toMatchObject({ reason: 'ram_allocation_limit', ram_limit_mb: 800 });
  } finally { w.mockRestore(); }
}, T);

dbTest('the early reservation (placement.reserve_before_spawn_tx): one and two', async () => {
  await flags({ [K.SPAWN_RESERVE_BEFORE_TX]: true });
  const w = quiet();
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    expect(await fill(OFF)).toEqual([201, 503]);
    await reset();
    expect(await fill(ON)).toEqual([201, 201, 503]);
    expect(await allocated()).toBe(2 * BOX);
    expect(reserve.mock.calls.some((c) => c[1] === undefined && c[0].ramOvercommit === 2)).toBe(true);
  } finally { w.mockRestore(); reserve.mockRestore(); }
}, T);

dbTest('the collapsed terminal create: one and two', async () => {
  await flags({ [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS]: true, [K.SPAWN_RESERVE_BEFORE_TX]: true, [K.COLLAPSE_SPAWN_TX]: true });
  apiKeyId = 'key-ramoc';
  const w = quiet();
  const terminal = spyOn(scheduler, 'reserveHostStatements');
  try {
    expect(await fill(OFF)).toEqual([201, 503]);
    await reset();
    expect(await fill(ON)).toEqual([201, 201, 503]);
    expect(await allocated()).toBe(2 * BOX);
    // The terminal path built its booking statement (host remembered in SQL) with the org's factor.
    expect(terminal.mock.calls.some((c) => c[2] === true && c[0].ramOvercommit === 2)).toBe(true);
  } finally { w.mockRestore(); terminal.mockRestore(); }
}, T);

dbTest('the burst-spread pick (schedBurstSpread): one and two', async () => {
  await flags({ [K.SPAWN_RESERVE_BEFORE_TX]: true });
  await overrides({ schedBurstSpread: true });
  const w = quiet();
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    expect(await fill(OFF)).toEqual([201, 503]);
    await reset();
    expect(await fill(ON)).toEqual([201, 201, 503]);
    expect(await allocated()).toBe(2 * BOX);
    expect(reserve.mock.calls.some((c) => c[0].burstSpread && c[0].ramOvercommit === 2)).toBe(true);
    expect(scheduler.uncommittedSpawns(performance.now()).size).toBe(0);
  } finally { w.mockRestore(); reserve.mockRestore(); }
}, T);

dbTest('the measured memory gate still refuses the host for the org with the setting', async () => {
  await pg`UPDATE hosts SET metadata = metadata || ${pg.json({ mem_used_pct: 95 })}::jsonb WHERE id = ${HOST}`;
  const w = quiet();
  try {
    expect(await fill(ON)).toEqual([503]);
    expect(await allocated()).toBe(0);
  } finally { w.mockRestore(); }
}, T);

dbTest('the kill switch flags.org_ram_overcommit off puts the org back at one box', async () => {
  await setConfig(K.ORG_RAM_OVERCOMMIT, false, 'org-ram-overcommit-test');
  const w = quiet();
  try {
    expect(await fill(ON)).toEqual([201, 503]);
    expect(await allocated()).toBe(BOX);
  } finally { w.mockRestore(); }
}, T);
