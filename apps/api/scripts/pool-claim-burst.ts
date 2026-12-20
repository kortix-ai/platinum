// pool-claim-burst.ts: N pool claims of one org and bucket at once, with flags.sandbox_pool_batch_claim off and
// then on, against a real Postgres (sandboxPool.ts claimPooledSandbox). Prints each mode's claim latency.
//
//   DATABASE_URL=... bun scripts/pool-claim-burst.ts [n=100]
//
// A throwaway org, template and host; everything it made is deleted at the end. Use a test database: prod's
// commit latency (synchronous replication, ~5-7 ms) is what makes claims queue, so set it close on the test
// server (ALTER SYSTEM SET commit_delay = 5000; commit_siblings = 0; SELECT pg_reload_conf()).
import postgres from 'postgres';
import { url } from '../src/db/client';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from '../src/test/factories';
import { K, loadConfig, __setConfigValueForTest } from '../src/config';
import { bucketKey, claimPooledSandbox, claimBatchCounters, type Bucket } from '../src/sandboxPool';

const N = Number(process.argv[2] ?? 100);
const pg = postgres(url, { max: 8, onnotice: () => {} });
await loadConfig();
__setConfigValueForTest(K.BILLING_ENFORCED, false);
const org = await makeOrg(pg);
await makeCreditAccount(pg, org, 100_000_000);
const tpl = await makeTemplate(pg);
await pg`UPDATE templates SET org_id = NULL WHERE id = ${tpl}`;
const host = `host_poolburst_${process.pid}`;
await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
         VALUES (${host}, 'test-dc', 'tz', '203.0.113.93', 'ready', 512, 2621440, 40000, now(), now())`;
const bucket: Bucket = { templateId: tpl, cpu: 1, ramMb: 512, diskGb: 2, region: null };
const caps = { maxTotalCpu: 100_000, maxTotalRamMb: 100_000_000, maxTotalDiskGb: 10_000_000 };

async function fill(n: number) {
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
  for (let i = 0; i < n; i++) {
    const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'running', billedThrough: '2026-01-01T00:00:00Z' });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, pool_key: bucketKey(bucket) })} WHERE id = ${id}`;
  }
}
async function burst(on: boolean) {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 8, sandboxPoolBatchClaim: on } });
  await fill(N);
  const c0 = claimBatchCounters();
  const t0 = performance.now();
  const ms = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const s = performance.now();
    const got = await claimPooledSandbox(org, bucketKey(bucket), {
      name: null, metadata: { i }, createdBy: null, autoStopMinutes: null, autoArchiveDays: null, autoDeleteDays: null,
      autoResume: true, expiresAt: null, caps, withRoute: false,
    });
    if (!got) throw new Error(`claim ${i} found nothing`);
    return performance.now() - s;
  }));
  const wall = performance.now() - t0;
  const c1 = claimBatchCounters();
  ms.sort((a, b) => a - b);
  const q = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))]!);
  console.log(`${on ? 'on ' : 'off'} n=${N} claim p50 ${q(0.5)} p90 ${q(0.9)} max ${q(1)} ms, all in ${Math.round(wall)} ms, transactions ${on ? c1.batches - c0.batches : N}`);
}
try {
  const [cd] = await pg`SELECT current_setting('commit_delay') AS d, current_setting('commit_siblings') AS s`;
  console.log(`commit_delay ${cd!.d} us, commit_siblings ${cd!.s}`);
  await burst(false);
  await burst(true);
  await burst(false);
  await burst(true);
} finally {
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg.end();
  process.exit(0);
}
