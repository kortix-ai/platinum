// flags.sandbox_pool_batch_claim (sandboxPool.ts claimBatch), against a real Postgres: claims of one org and
// bucket that arrive together take their pooled sandboxes in shared transactions, each claim its own sandbox
// with its own create's fields; fewer ready than asked leaves the rest null; a batch the room check refuses
// runs its claims one by one, so the org's caps hold exactly; off, or a named claim, never batches.
//
// Run:
//   DATABASE_URL=... bun test src/sandboxPoolBatchClaim.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, __setConfigValueForTest } from './config';
import { bucketKey, claimPooledSandbox, claimBatchCounters, __resetSandboxPoolForTests, type Bucket, type ClaimFields } from './sandboxPool';

const pg = intPg(8);
let org = '', tpl = '', host = '';
const bucket = (): Bucket => ({ templateId: tpl, cpu: 1, ramMb: 512, diskGb: 2, region: null });
const BIG = { maxTotalCpu: 10_000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 1_000_000 };

async function pooled(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'running', billedThrough: '2026-01-01T00:00:00Z' });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, pool_key: bucketKey(bucket()), keep: 'fill' })},
               created_at = now() - make_interval(secs => ${60 - i}) WHERE id = ${id}`;
    ids.push(id);
  }
  return ids;
}
const fields = (i: number, over: Partial<ClaimFields> = {}): ClaimFields => ({
  name: null, metadata: { claim: i }, createdBy: `user_${i}`, autoStopMinutes: 5 + i, autoArchiveDays: null,
  autoDeleteDays: null, autoResume: true, expiresAt: null, caps: BIG, withRoute: i % 2 === 0, ...over,
});
const claimAll = (n: number, over: Partial<ClaimFields> = {}) =>
  Promise.all(Array.from({ length: n }, (_, i) => claimPooledSandbox(org, bucketKey(bucket()), fields(i, over))));
const delta = (a: ReturnType<typeof claimBatchCounters>, b: ReturnType<typeof claimBatchCounters>) =>
  ({ batches: b.batches - a.batches, items: b.items - a.items, failures: b.failures - a.failures });

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 100_000_000);
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${tpl}`;
  // hosts.proxy_via is a hand migration (migrations/2026-11-23-hosts-proxy-via.sql) db:migrate does not apply.
  await pg`ALTER TABLE hosts ADD COLUMN IF NOT EXISTS proxy_via text`;
  host = `host_sbxbatch_${process.pid}`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${host}, 'test-dc', 'tz', '203.0.113.92', 'ready', 64, 262144, 4000, now(), now())`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  __resetSandboxPoolForTests();
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  __setConfigValueForTest(K.SANDBOX_POOL_BATCH_CLAIM, false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 8, sandboxPoolBatchClaim: true } });
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
});

dbTest('12 claims at once share transactions: each takes its own pooled sandbox with its own fields', async () => {
  const ids = await pooled(12);
  const before = claimBatchCounters();
  const t0 = Date.now();
  const got = await claimAll(12);
  const d = delta(before, claimBatchCounters());
  // Two go out alone at once; the ten queued meanwhile go as ONE transaction.
  expect(d).toEqual({ batches: 3, items: 12, failures: 0 });
  expect(got.every((c) => c !== null)).toBe(true);
  expect(new Set(got.map((c) => c!.id)).size).toBe(12);
  expect(new Set(got.map((c) => c!.id))).toEqual(new Set(ids));
  for (let i = 0; i < 12; i++) {
    const [r] = await pg`SELECT name, metadata, created_by, auto_stop_minutes FROM sandboxes WHERE id = ${got[i]!.id}`;
    expect(r!.metadata).toEqual({ claim: i, keep: 'fill' });
    expect(r!.created_by).toBe(`user_${i}`);
    expect(r!.auto_stop_minutes).toBe(5 + i);
    expect(r!.name).toBeNull();
    const [w] = await pg`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${got[i]!.id}`;
    expect(new Date(w!.billed_through).getTime()).toBeGreaterThanOrEqual(t0 - 1000);
    // The route only for a claim that asked for it.
    expect('route' in got[i]!).toBe(i % 2 === 0);
    if (i % 2 === 0) expect(got[i]!.route?.public_ip).toBe('203.0.113.92');
  }
  expect(Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org} AND deleted_at IS NULL AND metadata->>'pool' = 'true'`)[0]!.n)).toBe(0);
});

dbTest('more claims than ready sandboxes: the ready ones are taken once, the rest answer null', async () => {
  await pooled(5);
  const got = await claimAll(9);
  const taken = got.filter((c) => c !== null);
  expect(taken.length).toBe(5);
  expect(new Set(taken.map((c) => c!.id)).size).toBe(5);
});

dbTest("a batch the room check refuses runs its claims one by one: the org's cap holds exactly", async () => {
  await pooled(10);
  const before = claimBatchCounters();
  // Room for 4 one-vCPU sandboxes: the batch of 8 is refused whole, then each of its claims runs alone.
  const got = await claimAll(10, { caps: { ...BIG, maxTotalCpu: 4 } });
  expect(got.filter((c) => c !== null).length).toBe(4);
  expect(Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org} AND deleted_at IS NULL AND NOT (metadata ? 'pool')`)[0]!.n)).toBe(4);
  expect(delta(before, claimBatchCounters()).failures).toBe(1);
});

dbTest('off (the default, or the org set false), claims never batch', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 8 } });
  await pooled(6);
  const before = claimBatchCounters();
  const got = await claimAll(6);
  expect(got.filter((c) => c !== null).length).toBe(6);
  expect(delta(before, claimBatchCounters()).batches).toBe(0);
  // The flag on, the org's own false still wins.
  __setConfigValueForTest(K.SANDBOX_POOL_BATCH_CLAIM, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 8, sandboxPoolBatchClaim: false } });
  await pooled(3);
  const b2 = claimBatchCounters();
  await claimAll(3);
  expect(delta(b2, claimBatchCounters()).batches).toBe(0);
});

dbTest('a named claim never batches', async () => {
  await pooled(4);
  const before = claimBatchCounters();
  const got = await Promise.all([0, 1, 2, 3].map((i) => claimPooledSandbox(org, bucketKey(bucket()), fields(i, { name: `n${i}` }))));
  expect(got.filter((c) => c !== null).length).toBe(4);
  expect(delta(before, claimBatchCounters()).batches).toBe(0);
});
