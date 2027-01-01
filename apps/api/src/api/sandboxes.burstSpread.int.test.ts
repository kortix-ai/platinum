// The burst-spread pick through POST /v1/sandboxes (org setting schedBurstSpread).
//
// Real Postgres, the real create route, with the prod create path on:
// placement.reserve_before_spawn_tx, the collapsed spawn transaction and the
// skipped spawn lock, so an unlimited org's plain create would take the terminal
// path. The fleet is three hosts in a pool of this file's own, granted to its org.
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
const POOL = `burst-${process.pid}`;
let org = '', tpl = '', seq = 0;
const fleet: string[] = [];
const templateName = `burst-spread-${process.pid}`;
const keys = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, scopes: undefined, apiKeyId: 'key-burst' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: templateName, name: `burst-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2,
    wait: false, pool: POOL, pool_fallback: 'none' }),
});
const setting = (on: boolean | null) => setConfig(K.ORG_OVERRIDES, {
  ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}),
  [org]: { tier: 'enterprise', inflight: 1000, pools: [POOL], ...(on === null ? {} : { schedBurstSpread: on }) },
}, 'burst-spread-test');

async function reset() {
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ANY(${fleet})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  // One host far freer than the other two: the lottery alone sends most of a burst there.
  for (const [ramAlloc, cpu] of [[0, 1], [700_000, 30], [800_000, 40]] as const) {
    const id = await makeHost(pg, { state: 'ready', region: 'fr-par' });
    fleet.push(id);
    await pg`UPDATE hosts SET pool = ${POOL}, cpu_total = 1000, ram_total_mb = 1048576, ram_allocated_mb = ${ramAlloc},
      disk_total_gb = 100000, proxy_reachable = true, last_heartbeat = now(),
      metadata = ${pg.json({ s3Configured: true, cpu_used_pct: cpu, mem_used_pct: 1, load1: 0, netPolicyV: 0 })} WHERE id = ${id}`;
  }
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${keys})`;
  for (const key of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED]) {
    await setConfig(key, key !== K.BILLING_ENFORCED, 'burst-spread-test');
  }
});
afterEach(async () => { __resetBucketsForTest(); if (DB_READY) await reset(); });
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await reset();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ANY(${fleet})`;
  await cleanupOrg(pg, org);
  for (const key of keys) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'burst-spread-restore');
    else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

const PLACEMENT_TEST_MS = 60_000;

dbTest('setting off: the create takes the path it takes today (the terminal one here), and no pick is noted', async () => {
  await setting(null);
  const terminal = spyOn(scheduler, 'reserveHostStatements');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create();
    expect(r.status, await r.clone().text()).toBe(201);
    // The terminal path builds its booking statement with the host remembered in SQL.
    expect(terminal.mock.calls.some((c) => c[2] === true)).toBe(true);
    expect(scheduler.uncommittedSpawns(0).size).toBe(0);
  } finally { terminal.mockRestore(); signal.mockRestore(); }
}, PLACEMENT_TEST_MS);

dbTest('setting on: the create is placed by the pick, off the terminal path, and its note settles at commit', async () => {
  await setting(true);
  const terminal = spyOn(scheduler, 'reserveHostStatements');
  const reserve = spyOn(scheduler, 'reserveHost');
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const before = performance.now();
    const r = await create();
    expect(r.status, await r.clone().text()).toBe(201);
    const { id } = await r.json() as any;
    expect(terminal.mock.calls.some((c) => c[2] === true)).toBe(false);
    expect(reserve.mock.calls.length).toBe(1);
    expect(reserve.mock.calls[0]![0].burstSpread).toBeTruthy();
    const [s] = await pg`SELECT s.host_id, c.op FROM sandboxes s JOIN host_commands c ON c.sandbox_id = s.id WHERE s.id = ${id}`;
    expect(fleet).toContain(s.host_id);
    // Committed: its host command counts now, so its note counts only for a read sent before the commit.
    expect(scheduler.uncommittedSpawns(before).get(s.host_id)).toBe(1);
    expect(scheduler.uncommittedSpawns(performance.now()).get(s.host_id)).toBeUndefined();
  } finally { terminal.mockRestore(); reserve.mockRestore(); signal.mockRestore(); }
}, PLACEMENT_TEST_MS);

dbTest('setting on: 12 creates sent at once land within one of 4/4/4, and nothing is left counted', async () => {
  // The lottery alone would send nearly all of them to the first host (weight
  // ~990,000 against ~19,000 and ~1,300). Within one: a read sent while another
  // create commits may already see that create's host command and still count
  // its note (scheduler.ts uncommittedSpawns counts it rather than miss it).
  await setting(true);
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const rs = await Promise.all(Array.from({ length: 12 }, () => create()));
    for (const r of rs) expect(r.status, await r.clone().text()).toBe(201);
    const rows = await pg`SELECT host_id, count(*)::int AS n FROM sandboxes WHERE org_id = ${org} GROUP BY host_id`;
    const by = Object.fromEntries(rows.map((r) => [r.host_id, r.n]));
    const split = fleet.map((h) => by[h] ?? 0);
    expect(split.reduce((a, b) => a + b, 0)).toBe(12);
    expect(Math.max(...split), JSON.stringify(split)).toBeLessThanOrEqual(5);
    expect(Math.min(...split), JSON.stringify(split)).toBeGreaterThanOrEqual(3);
    expect(scheduler.uncommittedSpawns(performance.now()).size).toBe(0);
  } finally { signal.mockRestore(); }
}, PLACEMENT_TEST_MS);
