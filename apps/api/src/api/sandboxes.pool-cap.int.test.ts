// THE ORG'S AGGREGATE POOL HOLDS WHEN 40 CREATES ARRIVE AT ONCE.
//
// Every org has a finite pool now (config.ts orgPoolLimits: there is no
// unlimited org since 2026-11-02). With limits.spawn_skip_lock_unlimited_orgs
// on, a create skips the per-org spawn lock, so the in-transaction pool count
// cannot see the creates still in flight. The pool is therefore admitted before
// the transaction by sandbox_spawn_admit_pool (migration 0168), atomically with
// the in-flight cap.
//
// Real router, real Postgres, 40 concurrent POSTs of 1 vCPU from one org whose
// pool is 10 vCPU and whose in-flight cap is far above 40:
//
//   flag ON  (lock skipped) -> exactly 10 admitted, 30 refused 429 pool_exceeded,
//                              never more than 10 vCPU allocated; no admission
//                              row left behind; every refusal audited as denied
//   flag OFF (lock taken)   -> the same, through the in-transaction count
//   already allocated       -> running sandboxes count against the pool

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute, __flushPoolExceededFoldsForTests } from './sandboxes';
import { flushAudit } from '../audit';
import { cfgBool, cfgJson, K, setConfig } from '../config';

const N = 40;
const POOL_CPU = 10;

let pg: ReturnType<typeof postgres> | null = null;
let TPL = '';
const orgs: string[] = [];
const hostIds: string[] = [];
let prevOverrides: unknown = undefined;
let prevSkip = false;
let prevIpRate: string | undefined;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  // x-test-role: admin drives the platform-admin path, which is NOT exempt.
  c.set('auth', { role: c.req.header('x-test-role') ?? 'org', orgId: c.req.header('x-test-org'), apiKeyId: null, userId: 'u_poolcap', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = (org: string, role = 'org') => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org, 'x-test-role': role },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false }),
});
const post = (org: string, path: string, role = 'org') => app.request(`/v1/sandboxes${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org, 'x-test-role': role }, body: '{}',
});

/** An org whose 10 vCPU pool is full: 10 running 1-vCPU boxes, plus one stopped box. */
async function fullOrg(): Promise<{ org: string; running: string; stopped: string }> {
  const org = await cappedOrg();
  const ids: string[] = [];
  for (let i = 0; i < POOL_CPU; i++) ids.push(await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: hostIds[0] }, { state: 'running' }));
  const stopped = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: hostIds[0] }, { state: 'stopped' });
  return { org, running: ids[0], stopped };
}

const allocatedCpu = async (org: string) => Number((await pg!`
  SELECT COALESCE(sum(cpu), 0)::int AS n FROM sandboxes
   WHERE org_id = ${org} AND deleted_at IS NULL
     AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')`)[0].n);

const admissionsOf = async (org: string) =>
  Number((await pg!`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`)[0].n);

/** A fresh org with a 10 vCPU pool and an in-flight cap that never binds here. */
async function cappedOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const cur = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...cur, [org]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: POOL_CPU } }, 'test');
  return org;
}

async function burst(org: string) {
  await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id IN ${pg!(hostIds)}`;
  const results = await Promise.all(Array.from({ length: N }, async () => {
    const res = await create(org);
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  }));
  const admitted = results.filter((r) => r.status === 201).length;
  const pool429 = results.filter((r) => r.status === 429 && r.body?.code === 'pool_exceeded').length;
  // A loaded runner sheds some creates at the spawn slot (503 spawn_busy,
  // spawnAdmission.ts) before the pool is reached: a refusal, never an admit.
  const shed = results.filter((r) => r.status === 503 && JSON.stringify(r.body).includes('spawn_busy')).length;
  const other = results.filter((r) => r.status !== 201 && !(r.status === 429 && r.body?.code === 'pool_exceeded')
    && !(r.status === 503 && JSON.stringify(r.body).includes('spawn_busy')));
  return { admitted, pool429, shed, other, sample: results.find((r) => r.status === 429)?.body };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (let i = 0; i < 2; i++) {
    const id = await makeHost(pg, { state: 'ready', region: 'fr-par' });
    hostIds.push(id);
    await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
                             proxy_reachable = true, last_heartbeat = now(),
                             metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, load1: 1, s3Configured: 'true',
                               diskUsage: { fsTotalBytes: 60_000_000_000_000, fsAvailBytes: 50_000_000_000_000 } })}
             WHERE id = ${id}`;
  }
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  prevSkip = cfgBool(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS);
  prevIpRate = process.env.PT_SPAWN_RATE_PER_S;
  process.env.PT_SPAWN_RATE_PER_S = '0';
});

afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  if (prevIpRate === undefined) delete process.env.PT_SPAWN_RATE_PER_S; else process.env.PT_SPAWN_RATE_PER_S = prevIpRate;
  await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, prevSkip, 'test').catch(() => {});
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  for (const o of orgs) {
    await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`.catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  }
  for (const o of orgs) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
}, 60_000);

describe('per-org aggregate pool under a concurrent burst', () => {
  dbTest(`flag ON (lock skipped): ${N} concurrent 1-vCPU creates against a ${POOL_CPU} vCPU pool admit exactly ${POOL_CPU}`, async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const org = await cappedOrg();
    const r = await burst(org);
    expect(r.other).toEqual([]);
    // Never past the pool; exactly at it when nothing was shed.
    expect(r.admitted).toBeLessThanOrEqual(POOL_CPU);
    if (r.shed === 0) expect(r.admitted).toBe(POOL_CPU);
    expect(r.pool429).toBe(N - r.admitted - r.shed);
    expect(r.sample).toMatchObject({ code: 'pool_exceeded', resource: 'cpu', cap: POOL_CPU, adding: 1 });
    expect(await allocatedCpu(org)).toBe(r.admitted);
    // Every admission was consumed by its sandbox row or given back.
    expect(await admissionsOf(org)).toBe(0);
    // Every refusal is on the audit log as a denial (the admin Capacity page reads it): the first of a
    // 10 s window as its own row, the rest folded into one trailing row's metadata.suppressed.
    __flushPoolExceededFoldsForTests();
    await flushAudit();
    const [d] = await pg!`SELECT count(*)::int AS rows, COALESCE(sum(1 + COALESCE((metadata->>'suppressed')::int, 0)), 0)::int AS n
      FROM audit_events WHERE org_id = ${org} AND action = 'sandbox.create.pool_exceeded' AND status = 'denied'`;
    expect(Number(d.n)).toBe(r.pool429);
    if (r.pool429 > 2) expect(Number(d.rows)).toBeLessThan(r.pool429); // folded, not one row per refusal
  }, 60_000);

  dbTest(`flag OFF (lock taken): the same ${POOL_CPU} of ${N}`, async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, false, 'test');
    const org = await cappedOrg();
    const r = await burst(org);
    expect(r.other).toEqual([]);
    expect(r.admitted).toBeLessThanOrEqual(POOL_CPU);
    if (r.shed === 0) expect(r.admitted).toBe(POOL_CPU);
    expect(r.pool429).toBe(N - r.admitted - r.shed);
    expect(await allocatedCpu(org)).toBe(r.admitted);
  }, 60_000);

  dbTest('flag ON: sandboxes already allocated count against the pool', async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const org = await cappedOrg();
    // Fill 7 of the 10 vCPU with sequential creates, then mark them running.
    for (let i = 0; i < 7; i++) expect((await create(org)).status).toBe(201);
    await pg!`UPDATE sandboxes SET state = 'running' WHERE org_id = ${org}`;
    const r = await burst(org);
    expect(r.other).toEqual([]);
    expect(r.admitted).toBeLessThanOrEqual(3);
    if (r.shed === 0) expect(r.admitted).toBe(3);
    expect(await allocatedCpu(org)).toBe(7 + r.admitted);
  }, 60_000);

  dbTest('a platform ADMIN is not exempt: its create past the org pool is refused too', async () => {
    await setConfig(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, true, 'test');
    const { org } = await fullOrg();
    const res = await create(org, 'admin');
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: 'pool_exceeded', resource: 'cpu', cap: POOL_CPU });
    expect(await allocatedCpu(org)).toBe(POOL_CPU);
  }, 60_000);

  dbTest('clone, fork, resume and start of a full org are refused with 429 pool_exceeded, for an org key and an admin', async () => {
    const { org, running, stopped } = await fullOrg();
    for (const role of ['org', 'admin']) {
      for (const [path, label] of [[`/${running}/clone`, 'clone'], [`/${running}/fork`, 'fork'], [`/${stopped}/resume`, 'resume'], [`/${stopped}/start`, 'start']] as const) {
        const res = await post(org, path, role);
        const body = await res.json().catch(() => ({})) as any;
        expect({ label, role, status: res.status, code: body.code }).toEqual({ label, role, status: 429, code: 'pool_exceeded' });
      }
    }
    // Nothing was allocated by any refused path; the stopped box is still stopped.
    expect(await allocatedCpu(org)).toBe(POOL_CPU);
    expect((await pg!`SELECT state FROM sandboxes WHERE id = ${stopped}`)[0].state).toBe('stopped');
    expect(Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`)[0].n)).toBe(POOL_CPU + 1);
  }, 60_000);
});
