// The sandbox warm pool (sandboxPool.ts) through the real POST /v1/sandboxes, against a real Postgres: a plain
// create of a granted org takes the oldest ready pooled sandbox of its bucket in one transaction (the caller's
// fields on it, the pool marks off, its billing from the claim), answers `via: "pool"` and enqueues nothing;
// an ungranted org, a create that is not plain, an org without room, or a second create when one is ready
// takes the regular path and leaves the pool alone. The keeper's pass fills what a noted bucket lacks and
// retires what no create wants.
//
// Run:
//   DATABASE_URL=... bun test src/sandboxPool.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, __setConfigValueForTest } from './config';
import { sandboxesRoute } from './api/sandboxes';
import { bucketKey, flushDemand, keepSandboxPoolsOnce, retirePooled, pooledSandboxes, publishReady, DEMAND_KEY, __resetSandboxPoolForTests, type Bucket } from './sandboxPool';
import * as poolModule from './sandboxPool';

const pg = intPg(4);
let org = '', other = '', tpl = '', host = '';
let auth: any = null;
const app = new Hono<any>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const post = async (body: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const as = (orgId: string) => { auth = { role: 'org', orgId, orgRole: 'owner', apiKeyId: 'key_sbxpool', userId: 'user_sbxpool', scopes: null }; };
// The bucket a plain `{ template }` create of the factory template lands in (its 1 vCPU / 512 MB / 2 GB, no region).
const bucket = (): Bucket => ({ templateId: tpl, cpu: 1, ramMb: 512, diskGb: 2, region: null });

async function pooled(orgId = org, over: { key?: string; state?: string; ageS?: number } = {}): Promise<string> {
  const id = await makeSandbox(pg, { orgId, templateId: tpl }, { state: over.state ?? 'running', billedThrough: '2026-01-01T00:00:00Z' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, pool_key: over.key ?? bucketKey(bucket()), keep: 'fill' })},
             created_at = now() - make_interval(secs => ${over.ageS ?? 30}) WHERE id = ${id}`;
  return id;
}
const row = async (id: string) => (await pg`SELECT name, metadata, created_by, auto_stop_minutes, expires_at, state FROM sandboxes WHERE id = ${id}`)[0] as any;
const billedThrough = async (id: string) => new Date((await pg`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`)[0].billed_through);
const commands = async (id: string) => Number((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id}`)[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg); other = await makeOrg(pg);
  await makeCreditAccount(pg, org, 100_000_000); await makeCreditAccount(pg, other, 100_000_000);
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${tpl}`;
  // The region's supply (orgPool.ts regionSupply) bounds every org's pool: one ready host with room, as a
  // region has, so an org's caps are its own.
  host = `host_sbxpool_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'test-dc', 'tz', '203.0.113.91', 'ready', 64, 262144, 4000, now(), now())`;
  // Placeable, as a live host is, so the regular path a create takes without the pool can be measured whole.
  await pg`UPDATE hosts SET gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`sbxpool-${process.pid}`}, secret_policy_v = 0, proxy_reachable = true,
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${host}`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  __resetSandboxPoolForTests();
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2 } });
  // Each case starts from an empty pool and no noted demand.
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id IN (${org}, ${other}) AND deleted_at IS NULL`;
  await pg`DELETE FROM region_state WHERE key = ${DEMAND_KEY}`;
  as(org);
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM region_state WHERE key = ${DEMAND_KEY}`;
  for (const o of [org, other]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

dbTest("a plain create takes the oldest ready pooled sandbox: the caller's fields on it, the marks off, billed from the claim", async () => {
  const older = await pooled(org, { ageS: 60 });
  const newer = await pooled(org, { ageS: 10 });
  const t0 = Date.now();
  const r = await post({ template: tpl, name: 'mine', metadata: { team: 'a' }, auto_stop_minutes: 7, ttl_seconds: 3600 });
  expect(r.status).toBe(201);
  expect(r.body).toMatchObject({ id: older, name: 'mine', state: 'running', via: 'pool' });
  expect(typeof r.body.expires_at).toBe('string');
  const s = await row(older);
  expect(s.name).toBe('mine');
  expect(s.created_by).toBe('user_sbxpool');
  expect(s.auto_stop_minutes).toBe(7);
  expect(s.expires_at).not.toBeNull();
  // The caller's metadata over the fill's own; the pool marks gone, so lists, admission and billing count it.
  expect(s.metadata).toEqual({ team: 'a', keep: 'fill' });
  expect((await billedThrough(older)).getTime()).toBeGreaterThanOrEqual(t0 - 1000);
  // Nothing went to a host: the sandbox was already running.
  expect(await commands(older)).toBe(0);
  // The newer one is still pooled.
  expect((await row(newer)).metadata.pool).toBe(true);
});

dbTest('an image create, a create naming another size, or one with env takes no pooled sandbox', async () => {
  const id = await pooled();
  for (const body of [{ template: tpl, envVars: { A: '1' } }, { template: tpl, cpu: 2 }, { template: tpl, expose: [{ port: 8080 }] }]) {
    const r = await post(body);
    expect(r.body?.via).not.toBe('pool');
  }
  const r = await post({ template: tpl }, { 'Idempotency-Key': `sbxpool-${process.pid}-${Date.now()}` });
  expect(r.body?.via).not.toBe('pool');
  expect((await row(id)).metadata.pool).toBe(true);
});

dbTest("a claim takes only a sandbox filled under its org's placement pool now (orgDefaultPool); the rest stay pooled", async () => {
  const P = `fast-sbxpool-${process.pid}`;
  const stale = await pooled(org);   // filled for the general fleet (its pool column empty)
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2, pools: [P], defaultPool: P } });
  try {
    as(org);
    const r = await post({ template: tpl });
    expect(r.status).toBe(201);
    expect(r.body?.via).not.toBe('pool');
    expect((await row(stale)).metadata.pool).toBe(true);
    // One filled under the default pool is claimed, and the answer says the pool it was placed by.
    const fresh = await pooled(org);
    await pg`UPDATE sandboxes SET pool = ${P}, pool_fallback = 'any' WHERE id = ${fresh}`;
    const r2 = await post({ template: tpl });
    expect(r2.status).toBe(201);
    expect(r2.body).toMatchObject({ id: fresh, via: 'pool', pool: P, pool_fallback: 'any' });
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2 } });
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${stale}`;
  }
});

dbTest('an org without the grant never claims, even a pooled sandbox of its own', async () => {
  const id = await pooled(other);
  as(other);
  const r = await post({ template: tpl });
  expect(r.body?.via).not.toBe('pool');
  expect((await row(id)).metadata.pool).toBe(true);
});

dbTest("an org without room for one more takes the regular path, which refuses; the pooled one stays pooled", async () => {
  const id = await pooled();
  // Its 1 vCPU pool is full with one running sandbox of its own.
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2, maxTotalCpu: 1 } });
  await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' });
  const r = await post({ template: tpl });
  expect(r.body?.via).not.toBe('pool');
  expect((await row(id)).metadata.pool).toBe(true);
});

dbTest('two creates at once with one ready: one claims it, the other takes the regular path', async () => {
  const id = await pooled();
  const [a, b] = await Promise.all([post({ template: tpl }), post({ template: tpl })]);
  const claims = [a, b].filter((r) => r.body?.via === 'pool');
  expect(claims.length).toBe(1);
  expect(claims[0]!.body.id).toBe(id);
});

dbTest('with the keeper\'s count of 1 ready, 8 creates at once send 1 claim, not 8: the other 7 skip the org lock', async () => {
  // Room for 16 regular creates that stay provisioning (no host here completes them).
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2, inflight: 1000, spawnBurst: 1000, spawnRatePerS: 1000, spawnIpBurst: 1000, spawnIpRatePerS: 1000 } });
  const id = await pooled();
  const claim = spyOn(poolModule, 'claimPooledSandbox');
  try {
    // No count (before any keeper pass): claims bounded by the pool's size (2), and the one ready is taken.
    const before = await Promise.all(Array.from({ length: 8 }, () => post({ template: tpl })));
    expect(before.filter((r) => r.body?.via === 'pool').map((r) => r.body.id)).toEqual([id]);
    // The keeper's pass: 1 ready. Only 1 of 8 tries; it takes it.
    const again = await pooled();
    publishReady(await pooledSandboxes([org]));
    claim.mockClear();
    const after = await Promise.all(Array.from({ length: 8 }, () => post({ template: tpl })));
    expect(after.map((r) => r.status), JSON.stringify(after.map((r) => r.body?.code ?? r.body?.error ?? r.body?.via))).toEqual(Array(8).fill(201));
    expect(after.filter((r) => r.body?.via === 'pool').map((r) => r.body.id)).toEqual([again]);
    expect(claim.mock.calls.length).toBe(1);
  } finally { claim.mockRestore(); }
});

dbTest('the keeper\'s own pass publishes the count: a retiring pooled sandbox and one of another pool are not counted', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 3, inflight: 1000, spawnBurst: 1000, spawnRatePerS: 1000, spawnIpBurst: 1000, spawnIpRatePerS: 1000 } });
  await post({ template: tpl });   // notes the bucket, so the keeper wants it
  await flushDemand();
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  const ready = await pooled();
  const retiring = await pooled();
  await pg`UPDATE sandboxes SET metadata = metadata || '{"pool_retiring": true}'::jsonb WHERE id = ${retiring}`;
  const elsewhere = await pooled();
  await pg`UPDATE sandboxes SET pool = 'another-pool' WHERE id = ${elsewhere}`;
  // Fills fail here (none comes up), so only what the pass read is counted; retires are left to the claim's own rules.
  await keepSandboxPoolsOnce({ fill: async () => { throw new Error('no fills in this test'); }, retire: async () => false, room: async () => ({ allocatable: 1000, free: 1000 }) });
  const claim = spyOn(poolModule, 'claimPooledSandbox');
  try {
    const rs = await Promise.all(Array.from({ length: 6 }, () => post({ template: tpl })));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(rs.filter((r) => r.body?.via === 'pool').map((r) => r.body.id)).toEqual([ready]);
    expect(claim.mock.calls.length).toBe(1);
  } finally { claim.mockRestore(); }
});

dbTest('a fill that comes up counts at once: the next create claims it before the keeper\'s next pass', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 1, inflight: 1000, spawnBurst: 1000, spawnRatePerS: 1000, spawnIpBurst: 1000, spawnIpRatePerS: 1000 } });
  await post({ template: tpl });   // notes the bucket, so the keeper wants it
  await flushDemand();
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  // The pass finds none ready (count 0) and fills one; the fill comes up as a real pooled sandbox.
  let filled = '';
  const r = await keepSandboxPoolsOnce({ fill: async () => (filled = await pooled()), retire: async () => false, room: async () => ({ allocatable: 1000, free: 1000 }) });
  expect(r.started).toBe(1);
  for (let i = 0; i < 50 && !filled; i++) await new Promise((res) => setTimeout(res, 10));
  await new Promise((res) => setTimeout(res, 20)); // the fill's .then settles
  const claim = spyOn(poolModule, 'claimPooledSandbox');
  try {
    const rs = await Promise.all(Array.from({ length: 3 }, () => post({ template: tpl })));
    expect(rs.filter((x) => x.body?.via === 'pool').map((x) => x.body.id)).toEqual([filled]);
    expect(claim.mock.calls.length).toBe(1);
  } finally { claim.mockRestore(); }
});

/** A claim stalled on its sandbox's billing watermark row (another session holds it, let go after `releaseMs`), and
 *  how long an admission of the same org then takes. Waits until the claim is really blocked behind that session. */
async function admissionBesideStalledClaim(name: string | null, releaseMs: number) {
  const id = await pooled();
  const { admitInflight, releaseInflight } = await import('./spawnInflightGate');
  const hold = intPg(1);
  await hold.unsafe('BEGIN');
  const [{ pid: holdPid }] = await hold`SELECT pg_backend_pid() AS pid`;
  await hold`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id = ${id} FOR UPDATE`;
  let release: ReturnType<typeof setTimeout> | undefined;
  const caps = { maxTotalCpu: 100_000, maxTotalRamMb: 100_000_000, maxTotalDiskGb: 1_000_000 };
  const claiming = poolModule.claimPooledSandbox(org, bucketKey(bucket()), {
    name, metadata: {}, createdBy: null, autoStopMinutes: null, autoArchiveDays: null, autoDeleteDays: null,
    autoResume: true, expiresAt: null, caps,
  });
  let admissionId: string | null = null;
  try {
    // The claim is blocked behind the held row (its writes started), not merely sent; the row is let go
    // `releaseMs` from then, so a slow machine cannot shorten what the admission is measured against.
    let blocked = false;
    for (let i = 0; i < 250 && !blocked; i++) {
      const [{ n }] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holdPid} = ANY(pg_blocking_pids(pid))`;
      blocked = n > 0;
      if (!blocked) await new Promise((r) => setTimeout(r, 20));
    }
    expect(blocked).toBe(true);
    release = setTimeout(() => { hold.unsafe('COMMIT').catch(() => {}); }, releaseMs);
    const t0 = performance.now();
    const adm = await admitInflight(org, 1000, { cpu: 1, ramMb: 512, diskGb: 2, ...caps });
    const ms = performance.now() - t0;
    if (adm.admitted) admissionId = adm.id;
    return { ms, admitted: adm.admitted, claimed: (await claiming)?.id ?? null, id };
  } finally {
    clearTimeout(release);
    await hold.unsafe('COMMIT').catch(() => {});
    await hold.end();
    if (admissionId) await releaseInflight(admissionId);
  }
}

dbTest("an unnamed claim's own writes do not hold the org's admission lock: an admission settles while it waits on its writes", async () => {
  // Prod 2026-12-10, 30 creates at once with 4 pooled: the claims took the org's admission lock first and held it
  // across their writes (347-503 ms each), so no admission of the burst settled before ~450 ms.
  const r = await admissionBesideStalledClaim(null, 2_000);
  expect(r.admitted).toBe(true);
  expect(r.ms).toBeLessThan(1_000);   // the lock-first order: ~2 s, until the watermark row is let go
  expect(r.claimed).toBe(r.id);       // the claim still goes through once its writes can
}, 20_000);

dbTest('a named claim still takes the lock first (its name in the unique index must not wait on a terminal create holding it)', async () => {
  const r = await admissionBesideStalledClaim(`named-${process.pid}`, 1_500);
  expect(r.admitted).toBe(true);
  expect(r.ms).toBeGreaterThan(1_000);   // waited for the claim, which held the lock until its writes could finish
  expect(r.claimed).toBe(r.id);
}, 20_000);

dbTest('a claimed name another live sandbox holds: no claim, and the pooled sandbox stays pooled', async () => {
  const id = await pooled();
  const taken = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' });
  await pg`UPDATE sandboxes SET name = 'dup' WHERE id = ${taken}`;
  const r = await post({ template: tpl, name: 'dup' });
  expect(r.body?.via).not.toBe('pool');
  expect((await row(id)).metadata.pool).toBe(true);
});

dbTest("a plain create notes its bucket; the keeper fills a noted bucket to its org's size and retires what no create wants", async () => {
  await post({ template: tpl });
  await flushDemand();
  const [d] = await pg`SELECT value FROM region_state WHERE key = ${DEMAND_KEY}`;
  expect(Object.keys((d!.value as any)[org] ?? {})).toContain(bucketKey(bucket()));
  // One stale pooled sandbox of a bucket nobody wants, one of the wanted bucket.
  const stale = await pooled(org, { key: bucketKey({ ...bucket(), cpu: 4 }) });
  const kept = await pooled(org);
  const fills: string[] = [], retired: string[] = [];
  const r = await keepSandboxPoolsOnce({
    fill: async (o, b) => { fills.push(`${o} ${bucketKey(b)}`); return 'sbx_fake'; },
    retire: async (_o, id) => { retired.push(id); return true; },
    room: async () => ({ allocatable: 1000, free: 1000 }),
  });
  expect(retired).toContain(stale);
  expect(retired).not.toContain(kept);
  // Size 2, one ready: one fill.
  expect(fills).toEqual([`${org} ${bucketKey(bucket())}`]);
  expect(r.started).toBe(1);
});

dbTest('a create from the pool answers in 3 sequential round trips: the gate read, the claim, the audit row (each reply held back 10 ms)', async () => {
  const { roundTrips } = await import('./test/roundTrips');
  // Warm the path once (statement preparation, config, the template's read), then measure.
  await pooled(); await post({ template: tpl });
  await pooled();
  const t0 = performance.now();
  const r = await roundTrips(() => post({ template: tpl }), 10);
  const ms = performance.now() - t0;
  expect(r.result.body?.via, JSON.stringify(r.result.body)).toBe('pool');
  console.log(`[sandbox-pool] claim: ${r.rt} round trips, ${Math.round(ms)} ms at 10 ms a round trip\n  ${r.stmts.map((x: any) => `d${x.depth} ${x.sql.slice(0, 90)}`).join('\n  ')}`);
  expect(r.rt).toBeLessThanOrEqual(3);
  // The same create with none ready: the regular path (admission, placement, the row and its host command).
  const t1 = performance.now();
  const cold = await roundTrips(() => post({ template: tpl }), 10);
  console.log(`[sandbox-pool] regular create: HTTP ${cold.result.status} via ${cold.result.body?.via}, ${cold.rt} round trips, ${Math.round(performance.now() - t1)} ms at 10 ms a round trip`);
  expect(cold.result.status, JSON.stringify(cold.result.body)).toBeLessThan(300);
  expect(cold.rt).toBeGreaterThan(r.rt);
});

dbTest('the keeper never deletes a sandbox a create claimed first: retiring takes only a row still pooled, and a claim skips one being retired', async () => {
  const claimedFirst = await pooled(org, { ageS: 60 });
  const r = await post({ template: tpl });
  expect(r.body?.id).toBe(claimedFirst);
  // The keeper read it as pooled before the claim; its retire now finds it the caller's.
  expect(await retirePooled(org, claimedFirst)).toBe(false);
  expect((await row(claimedFirst)).state).toBe('running');
  // Still pooled: marked retiring, and the next create does not take it.
  const old = await pooled(org, { ageS: 60 });
  expect(await retirePooled(org, old)).toBe(true);
  expect((await row(old)).metadata.pool_retiring).toBe(true);
  const r2 = await post({ template: tpl });
  expect(r2.body?.via).not.toBe('pool');
});

dbTest("a sandbox-scoped key's create (born a child of its scope root) takes the regular path, so its key can see what it made", async () => {
  const id = await pooled();
  const root = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' });
  auth = { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: 'key_sbxpool_scoped', userId: 'user_sbxpool', scopes: [`sandbox:${root}`, 'sandboxes:write'] };
  const r = await post({ template: tpl });
  expect(r.body?.via).not.toBe('pool');
  expect((await row(id)).metadata.pool).toBe(true);
});

dbTest("the keeper fills within the region's room: nothing when the region is at its free floor, and one org's pooled vCPU within its cap", async () => {
  await post({ template: tpl });
  await flushDemand();
  const fills: string[] = [];
  const deps = (free: number) => ({
    fill: async (o: string, b: Bucket) => { fills.push(`${o} ${bucketKey(b)}`); return 'sbx_fake'; },
    retire: async () => true,
    room: async () => ({ allocatable: 1000, free }),
  });
  // At the floor (browsers.warm_pool_min_free_vcpu, 32 by default): no fill.
  expect((await keepSandboxPoolsOnce(deps(32))).started).toBe(0);
  __resetSandboxPoolForTests();
  // One vCPU above it: one 1-vCPU fill, though the org's size is 2.
  expect((await keepSandboxPoolsOnce(deps(33))).started).toBe(1);
  __resetSandboxPoolForTests();
  // The org's own cap: 1 vCPU in all, one pooled already.
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2, maxTotalCpu: 1 } });
  await pooled();
  expect((await keepSandboxPoolsOnce(deps(1000))).started).toBe(0);
});

dbTest('a daily window fills its bucket to its size once, keeps it past the TTL, refills only the org\'s own size after a burst, and trims the surplus when it ends', async () => {
  await post({ template: tpl });
  await flushDemand();
  const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const now = Date.now();
  // A window that started 5 minutes ago, 30 minutes long, size 5; the org's own size 1.
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 1, sandboxWarmPoolWindows: [{ utc: hhmm(now - 5 * 60_000), minutes: 30, size: 5, template: tpl }] } });
  const fills: string[] = [], retired: string[] = [];
  const deps = {
    fill: async (o: string, b: Bucket) => { fills.push(`${o} ${bucketKey(b)}`); return 'sbx_fake'; },
    retire: async (_o: string, id: string) => { retired.push(id); return true; },
    room: async () => ({ allocatable: 1000, free: 1000 }),
  };
  expect((await keepSandboxPoolsOnce(deps)).started).toBe(5);
  // The five came up (rows), one older than the TTL: kept, the window holds its bucket.
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await pooled(org, { ageS: i === 0 ? 40 * 60 : 30 }));
  await new Promise((r) => setTimeout(r, 50)); // the fills' finally steps settle
  expect((await keepSandboxPoolsOnce(deps)).started).toBe(0);
  expect(retired).toEqual([]);
  // The burst claimed all five: only the org's own size (1) is made again, not five, even by a new leader (the
  // window's fills are read back from region_state, not this process's memory).
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id IN ${pg(ids)}`;
  __resetSandboxPoolForTests();
  expect((await keepSandboxPoolsOnce(deps)).started).toBe(1);
  // The window ended (it started 40 minutes ago): back to the org's own size; the newest of the surplus go.
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 1, sandboxWarmPoolWindows: [{ utc: hhmm(now - 40 * 60_000), minutes: 30, size: 5, template: tpl }] } });
  const left = [await pooled(org, { ageS: 60 }), await pooled(org, { ageS: 50 }), await pooled(org, { ageS: 40 })];
  __resetSandboxPoolForTests();
  await keepSandboxPoolsOnce(deps);
  expect(retired.sort()).toEqual([left[1], left[2]].sort());
});

dbTest('a burst of 100 plain creates at once: from the pool each answers within a few claims of the org lock; the regular path waits on it for whole creates', async () => {
  const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]!); };
  const burst = async () => Promise.all(Array.from({ length: 100 }, async () => {
    const t0 = performance.now(); const r = await post({ template: tpl }); return { ms: performance.now() - t0, via: r.body?.via, status: r.status };
  }));
  // Room for 100 more 1-vCPU sandboxes on the host and in the org.
  await pg`UPDATE hosts SET cpu_total = 512, ram_total_mb = 1048576, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${host}`;
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 2, maxTotalCpu: 1000, maxTotalRamMb: 4_000_000, maxTotalDiskGb: 100_000, inflight: 1000,
    spawnBurst: 1000, spawnRatePerS: 1000, spawnIpBurst: 1000, spawnIpRatePerS: 1000, sandboxes: 5000 } });
  await post({ template: tpl }); // warm the path
  const regular = await burst();
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  for (let i = 0; i < 100; i++) await pooled();
  // The keeper's pass sees the 100 (claimSlot lets as many claims fly as it counted).
  publishReady(await pooledSandboxes([org]));
  const pool = await burst();
  const ok = (rs: typeof pool) => rs.filter((r) => r.status === 201).map((r) => r.ms);
  console.log(`[sandbox-pool] 100 at once, local Postgres: regular path ${ok(regular).length} created, p50 ${pct(ok(regular), 0.5)} ms p95 ${pct(ok(regular), 0.95)} ms; `
    + `pool ${pool.filter((r) => r.via === 'pool').length} claimed, p50 ${pct(ok(pool), 0.5)} ms p95 ${pct(ok(pool), 0.95)} ms`);
  expect(pool.filter((r) => r.via === 'pool').length).toBe(100);
  expect(pct(ok(pool), 0.95)).toBeLessThan(pct(ok(regular), 0.95));
}, 120_000);

dbTest("a window's failed fills give their count back, and fills failing together back off once", async () => {
  await post({ template: tpl });
  await flushDemand();
  const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPoolWindows: [{ utc: hhmm(Date.now() - 60_000), minutes: 30, size: 4, template: tpl }] } });
  let calls = 0;
  const deps = {
    fill: async () => { calls++; throw new Error('host restarting'); },
    retire: async () => true,
    room: async () => ({ allocatable: 1000, free: 1000 }),
  };
  expect((await keepSandboxPoolsOnce(deps)).started).toBe(4);
  await new Promise((r) => setTimeout(r, 50));  // the four failures settle
  // Backed off (once, not four doublings), and all four counts given back: saved on the next pass.
  const r2 = await keepSandboxPoolsOnce(deps);
  const [row] = await pg`SELECT value FROM region_state WHERE key = 'sandboxes.warm_pool.window_fills'`;
  expect(r2.started).toBe(0);
  // This window's instance: the org's latest window start on record (an earlier case's window is there too).
  const mine = Object.entries((row?.value ?? {}) as Record<string, number>).filter(([k]) => k.startsWith(org))
    .sort((x, y) => Number(y[0].split(' ').pop()) - Number(x[0].split(' ').pop()));
  expect(mine[0]![1]).toBe(0);
  expect(calls).toBe(4);
});

// The host here as a GPU host, the only one: a fill (either kind) is refused on it, free-choice or
// host-pinned, while a create of a caller still places. Through the route, so its wiring is what is held.
dbTest('a warm-pool fill never lands on a GPU host, pinned template or not; a real create does', async () => {
  const pinned = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${pinned}`;
  const send = (template: string, env?: Record<string, unknown>) =>
    app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template }) }, env as any);
  const key = bucketKey(bucket());
  const fills = { sandbox: { __serviceMetadata: { sandbox_pool: key } }, browser: { __serviceMetadata: { browser_id: 'brw_01ARZ3NDEKTSV4RRFFQ69G5FAV', pool: true } } } as const;
  const placed = async () => Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE host_id = ${host} AND org_id = ${org} AND deleted_at IS NULL`)[0].n);
  __setConfigValueForTest(K.ORG_OVERRIDES, {});   // no claim: the create takes the regular path
  try {
    for (const t of [tpl, pinned]) {
      const pin = t === pinned;
      for (const [kind, env] of Object.entries(fills)) {
        await pg`UPDATE hosts SET gpu_total = 1, last_heartbeat = now() WHERE id = ${host}`;
        const before = await placed();
        const refused = await send(t, env);
        expect([kind, pin, refused.status]).toEqual([kind, pin, 503]);
        expect(await placed()).toBe(before);
        // The control: the same fill places once the host has no GPU.
        await pg`UPDATE hosts SET gpu_total = 0 WHERE id = ${host}`;
        const ok = await send(t, env);
        expect([kind, pin, ok.status < 300]).toEqual([kind, pin, true]);
        expect(await placed()).toBe(before + 1);
      }
      await pg`UPDATE hosts SET gpu_total = 1, last_heartbeat = now() WHERE id = ${host}`;
      expect((await send(t)).status).toBeLessThan(300);
    }
    // A fill's sandbox placed again (a boot retry, a failover) stays off it too.
    const { poolPlacementForSandbox } = await import('./hostPools');
    const { schedule } = await import('./scheduler');
    const { db } = await import('./db/client');
    const again = async (id: string) => schedule({ cpu: 1, ramMb: 512, diskGb: 2, ...(await poolPlacementForSandbox(id, db)) });
    expect(await again(await pooled())).toBeNull();
    expect((await again(await makeSandbox(pg, { orgId: org, templateId: tpl })))?.hostId).toBe(host);
  } finally {
    await pg`UPDATE hosts SET gpu_total = 0 WHERE id = ${host}`;
  }
});

// Both keepers with their real room read and fills that go through the real create route: before, each
// refused fill was a sandbox.create.no_capacity row, and alert-cron paged it as a customer's.
dbTest('on a fleet whose only host has a GPU neither keeper starts a fill or records a denial, and creates still place', async () => {
  const { routeDeps } = await import('./sandboxPool');
  const { keepWarmPoolsOnce, __resetWarmPoolForTests } = await import('./browsers/warmPool');
  const { internalRequest } = await import('./compat/core/dispatch');
  const { gather, readConfig } = await import('../scripts/alert-cron');
  const { flushAudit } = await import('./audit');
  const P = `fast-gpufleet-${process.pid}`;
  const cpuHost = `${host}_cpu`;
  const pinned = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${pinned}`;
  let browserFills = 0;
  const poolFill = () => internalRequest<any>(poolModule.poolAuth(org), 'POST', '/', { template: tpl }, undefined,
    { browser_id: 'brw_01ARZ3NDEKTSV4RRFFQ69G5FAW', pool: true });
  const browserDeps = {
    keyFor: async () => 'headless/gpufleet', admits: async () => true, retire: async () => false,
    fill: async () => { browserFills++; const r = await poolFill(); if (r.status >= 300) throw new Error(`HTTP ${r.status}`); return ''; },
  };
  const denials = async () => {
    await new Promise((r) => setTimeout(r, 200));   // the refusal's audit row is queued off the answer's path
    await flushAudit();
    return Number((await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${org} AND action = 'sandbox.create.no_capacity'`)[0].n);
  };
  const alerting = async () => (await gather(pg, readConfig({}))).metrics.userFacingDenials as number;
  const orgCfg = { sandboxWarmPool: 2, browserWarmPool: true, maxTotalCpu: 1000, maxTotalRamMb: 4_000_000, maxTotalDiskGb: 100_000 };
  const sandboxFills = async (b: Bucket = bucket()) => {
    __resetSandboxPoolForTests();
    await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${DEMAND_KEY}, ${pg.json({ [org]: { [bucketKey(b)]: Date.now() } })}, 'test')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const real = await routeDeps();
    return (await keepSandboxPoolsOnce({ ...real, retire: async () => false })).started;
  };
  const settings: Array<[string, unknown]> = [['flags.browsers_enabled', true], ['browsers.warm_pool_size', 2],
    ['browsers.warm_pool_buckets', 'headless'], ['browsers.warm_pool_idle_minutes', 0]];
  for (const [k, v] of settings) __setConfigValueForTest(k as any, v);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: orgCfg });
  try {
    await pg`UPDATE hosts SET gpu_total = 1, cpu_total = 512, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, last_heartbeat = now() WHERE id = ${host}`;
    const before = await denials(), alertBefore = await alerting();
    __resetWarmPoolForTests();
    expect((await keepWarmPoolsOnce(browserDeps)).started).toBe(0);
    expect(await sandboxFills()).toBe(0);
    expect(browserFills).toBe(0);
    expect((await post({ template: tpl })).status).toBeLessThan(300);
    expect(await denials()).toBe(before);
    expect(await alerting()).toBe(alertBefore);
    // The control: one such fill let through is refused, recorded, and counted by the alert.
    expect((await poolFill()).status).toBe(503);
    expect(await denials()).toBe(before + 1);
    expect(await alerting()).toBe(alertBefore + 1);

    // A host without a GPU in the org's default pool: its sandbox fills go there. A browser names no pool.
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, pool, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, family, proxy_reachable, secret_policy_v, metadata)
             SELECT ${cpuHost}, region, zone, '203.0.113.92', 'ready', ${P}, cpu_total, ram_total_mb, disk_total_gb, now(), now(), family, true, 0, metadata FROM hosts WHERE id = ${host}`;
    expect(await sandboxFills()).toBe(0);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { ...orgCfg, pools: [P], defaultPool: P } });
    expect(await sandboxFills()).toBe(2);
    __resetWarmPoolForTests();
    expect((await keepWarmPoolsOnce(browserDeps)).started).toBe(0);
    // The same host in the general fleet: both fill, but never from a template that lives on the GPU host.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: orgCfg });
    await pg`UPDATE hosts SET pool = 'general' WHERE id = ${cpuHost}`;
    expect(await sandboxFills({ ...bucket(), templateId: pinned })).toBe(0);
    __resetWarmPoolForTests();
    expect((await keepWarmPoolsOnce({ ...browserDeps, target: async () => ({ region: null, hostId: host }) })).started).toBe(0);
    __resetWarmPoolForTests();
    expect((await keepWarmPoolsOnce(browserDeps)).started).toBe(2);
    expect(await denials()).toBe(before + 1);
  } finally {
    for (const [k] of settings) __setConfigValueForTest(k as any, undefined);
    __resetWarmPoolForTests();
    await pg`UPDATE hosts SET gpu_total = 0 WHERE id = ${host}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE host_id = ${cpuHost})`;
    await pg`DELETE FROM host_commands WHERE host_id = ${cpuHost}`;
    await pg`DELETE FROM sandboxes WHERE host_id = ${cpuHost}`;
    await pg`DELETE FROM hosts WHERE id = ${cpuHost}`;
  }
}, 60_000);
