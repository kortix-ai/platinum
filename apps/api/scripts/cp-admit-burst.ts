#!/usr/bin/env bun
// ONE ORG'S ADMISSIONS AT ONCE, AND NOTHING ELSE: the org admission gate (spawnInflightGate.ts admitInflight)
// timed alone, against a Postgres whose replies are delayed (cp-burst.sh puts netem on its container).
//
// cp-burst.ts runs whole creates, so an admission's time there is shared with everything else a burst sends on
// the same pool and the same event loop. This sends only N admissions of one org at once through the real
// batcher (flags.create_gate_batch on, as a burst create sends them), per arm, and reports each admission's
// time to answer, the batches it went out in, and what was admitted: per batch, the time from its first gate's
// arrival to its answer. An arm's flags are set before its burst (CPA_ARM_CONFIG), then the admissions are
// released, as a create that did not commit gives its slot back.
//
//   CPB_SCRIPT=scripts/cp-admit-burst.ts apps/api/scripts/cp-burst.sh    # its own delayed Postgres 16
//
// Env: CPA_N (50) admissions per burst, CPA_ARMS (b,s,b,s,...), CPA_ARM_CONFIG ('{"arm":{"key":value}}'), CPA_IDLE_MS
// (1000) between bursts, CPA_CAP (1000) the in-flight cap, CPA_POOL_CPU (900) the org's vCPU pool, CPA_LIVE (0)
// live sandboxes the org holds before each burst. stdout is the summary only.
import { performance } from 'node:perf_hooks';

const N = Math.max(1, Number(process.env.CPA_N ?? 50));
const ARMS = (process.env.CPA_ARMS ?? 'b,s,b,s,b,s,b,s').split(',').map((s) => s.trim()).filter(Boolean);
const ARM_CONFIG: Record<string, Record<string, unknown>> = JSON.parse(process.env.CPA_ARM_CONFIG ?? '{}');
const IDLE_MS = Math.max(0, Number(process.env.CPA_IDLE_MS ?? 1000));
const CAP = Number(process.env.CPA_CAP ?? 1000);
const POOL_CPU = Number(process.env.CPA_POOL_CPU ?? 900);
const LIVE = Math.max(0, Number(process.env.CPA_LIVE ?? 0));
const log = (...a: unknown[]) => console.error('[cpa]', ...a);
const emit = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);

const url = process.env.DATABASE_URL ?? '';
{
  let host = '';
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { /* empty */ }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) { log(`refusing: DATABASE_URL must be a loopback Postgres (got '${host || '?'}')`); process.exit(2); }
}
process.env.PT_DB_POOL_MAX ??= '16';
process.env.PT_DB_POOL_MIN ??= '4';
process.env.PT_DB_POOL_MONITOR ??= '0';
console.log = () => {};
console.info = () => {};

const postgres = (await import('postgres')).default;
// The serving process starts its floor (server.ts startPoolFloor); this harness stands in for it.
(await import('../src/db/client')).startPoolFloor();
const { loadConfig } = await import('../src/config');
const { admitInflight, releaseInflight, admitBatchCounters } = await import('../src/spawnInflightGate');
const { makeOrg, makeTemplate } = await import('../src/test/factories');

// Fixtures and arm config go to the database directly (the same delayed one: they are not timed).
const pg = postgres(url, { max: 2, onnotice: () => {} });
const setConfig = async (cfg: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(cfg)) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, ${pg.json(value as any)}, 'cp-admit-burst')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`;
  }
  await loadConfig();
};
const org = await makeOrg(pg as any);
if (LIVE > 0) {
  const tpl = await makeTemplate(pg as any, { state: 'ready', hostId: null });
  for (let i = 0; i < LIVE; i++) {
    await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, runtime, created_at)
             VALUES (${`sbx_cpa_${org}_${i}`}, ${org}, ${tpl}, ${i % 10 === 0 ? 'provisioning' : 'running'}, 1, 1024, 2, 'microvm', now())`;
  }
}
const pool = { cpu: 1, ramMb: 1024, diskGb: 2, maxTotalCpu: POOL_CPU, maxTotalRamMb: 1_740_800, maxTotalDiskGb: 4000 };
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]! : NaN; };

// Warm the pool and the statements, as a busy control plane has them.
for (const arm of new Set(ARMS)) {
  await setConfig(ARM_CONFIG[arm] ?? {});
  const warm = await Promise.all(Array.from({ length: N }, () => admitInflight(org, CAP, pool, { batch: true })));
  await Promise.all(warm.map((a) => (a.admitted ? releaseInflight(a.id) : null)));
}

for (const [i, arm] of ARMS.entries()) {
  await setConfig(ARM_CONFIG[arm] ?? {});
  await Bun.sleep(IDLE_MS);
  const before = admitBatchCounters();
  const t0 = performance.now();
  const res = await Promise.all(Array.from({ length: N }, async () => {
    const a = await admitInflight(org, CAP, pool, { batch: true });
    return { a, ms: performance.now() - t0 };
  }));
  const wall = performance.now() - t0;
  const after = admitBatchCounters();
  const ms = res.map((r) => r.ms);
  const admitted = res.filter((r) => r.a.admitted).length;
  const failedOpen = res.filter((r) => r.a.admitted && !(r.a as any).gated).length;
  const [rows] = await pg`SELECT count(*)::int AS n FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  emit(`${String(i + 1).padStart(2)} ${arm.padEnd(3)} n=${N} admitted=${admitted} refused=${N - admitted} failed_open=${failedOpen} rows=${rows.n}`
    + ` | answer p50/p90/max ${Math.round(q(ms, 0.5))}/${Math.round(q(ms, 0.9))}/${Math.round(Math.max(...ms))} ms wall ${Math.round(wall)}`
    + ` | batches ${after.batches - before.batches} carrying ${after.items - before.items}, largest so far ${after.largest}`);
  await Promise.all(res.map((r) => (r.a.admitted ? releaseInflight(r.a.id) : null)));
}
await pg.end({ timeout: 1 });
process.exit(0);
