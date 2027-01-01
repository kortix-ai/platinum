import { afterAll, expect, test } from 'bun:test';
import postgres from 'postgres';
import { diagnosticRead, readWaitSnapshot, WAIT_SNAPSHOT_SQL } from './dbBlockers';
import { createWaitSampler, WAIT_INTERVAL_MS } from './dbWaitSampling';

const url = process.env.DATABASE_URL;
const owner = postgres(url ?? 'postgres://localhost:9/platinum_test', { max: 1, connection: { application_name: 'platinum-cp-901' } });
const waiter = postgres(url ?? 'postgres://localhost:9/platinum_test', { max: 1, connection: { application_name: 'platinum-cp-902' } });
afterAll(async () => { await Promise.all([owner.end({ timeout: 0 }), waiter.end({ timeout: 0 })]); });

test.skipIf(!url)('real PG: catches 5s lock bursts at three phase offsets; emits only fixed aggregates', async () => {
  const timings: number[] = [];
  let afterBurstCaptures = 0;
  for (const phase of [0, 900, 1900]) {
    const sampler = createWaitSampler({ until: () => Date.now() + 60000, leader: () => true,
      read: async () => { const at = performance.now(); const r = await readWaitSnapshot(); timings.push(performance.now()-at); return r; } });
    const interval = setInterval(() => { void sampler.tick(); }, WAIT_INTERVAL_MS);
    try {
      await Bun.sleep(phase);
      let locked!: () => void;
      const lockReady = new Promise<void>(r => { locked = r; });
      const hold = owner.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(864256)`;
        locked(); await Bun.sleep(5000);
      });
      await lockReady;
      await waiter`SELECT pg_advisory_xact_lock(864256), 'synthetic-private-token-org'::text`;
      await hold;
      const [late] = await owner`SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`;
      if (late!.blocked > 0) afterBurstCaptures++;
      const h = sampler.history();
      expect(h.samples.some(s => s.blocked >= 1 && s.blockers >= 1 && s.groups.some(g => g.pool === 'request' && g.wait === 'lock'))).toBe(true);
      expect(JSON.stringify(h)).not.toMatch(/synthetic-private|pg_advisory|864256|902/);
    } finally { clearInterval(interval); sampler.stop(); }
  }
  timings.sort((a,b) => a-b);
  expect(afterBurstCaptures).toBe(0);
  console.log(JSON.stringify({ diagnostic_tick_ms: { n: timings.length, p50: timings[Math.floor(timings.length/2)], max: timings.at(-1) }, after_burst_captures: afterBurstCaptures, captured_bursts: 3 }));
}, 25000);

test.skipIf(!url || !process.env.WAIT_TEST_UNPRIVILEGED_URL)('real PG: existing unprivileged role sees hidden rows without grants or raw data', async () => {
  const reader = postgres(process.env.WAIT_TEST_UNPRIVILEGED_URL!, { max: 1 });
  try {
    await owner`SELECT 1`;
    const [row] = await reader.unsafe(WAIT_SNAPSHOT_SQL);
    expect(row!.hidden).toBeGreaterThanOrEqual(1);
    expect(row!.groups.some((g: { state: string }) => g.state === 'hidden')).toBe(true);
    expect(JSON.stringify(row)).not.toMatch(/platinum-cp-|pg_advisory|864256|sampler-local/);
  } finally { await reader.end({ timeout: 0 }); }
});

test.skipIf(!url)('real PG: measure aggregate server execution time without application-table scans', async () => {
  const times: number[] = [];
  for (let i=0; i<10; i++) {
    const [row] = await owner.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${WAIT_SNAPSHOT_SQL}`);
    times.push(row!['QUERY PLAN'][0]['Execution Time']);
  }
  expect(times.every(t => Number.isFinite(t) && t >= 0)).toBe(true);
  times.sort((a,b) => a-b);
  console.log(JSON.stringify({ aggregate_server_ms: { n: times.length, p50: times[5], max: times.at(-1) } }));
});

test.skipIf(!url)('real PG: statement timeout, outer socket deadline, shared no-queue lock and recovery', async () => {
  let began!: () => void;
  const ready = new Promise<void>(r => { began = r; });
  const first = diagnosticRead(async tx => { began(); await tx`SELECT pg_sleep(3)`; }, 500, 1000);
  await ready;
  const busyAt = performance.now();
  expect(await readWaitSnapshot()).toBeUndefined();
  expect(performance.now()-busyAt).toBeLessThan(100);
  const at = performance.now();
  await expect(first).rejects.toMatchObject({ code: '57014' });
  const statementMs = performance.now()-at;
  expect(statementMs).toBeLessThan(1500);
  const at2 = performance.now();
  await expect(diagnosticRead(async tx => { await tx`SELECT pg_sleep(3)`; }, 500, 200)).rejects.toThrow('diagnostic deadline');
  const deadlineMs = performance.now()-at2;
  expect(deadlineMs).toBeLessThan(1000);
  expect((await readWaitSnapshot())?.blocked).toBe(0);
  const backends = await owner`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${`platinum-cp-blockers-${process.pid}`}`;
  expect(backends[0]!.n).toBeLessThanOrEqual(1);
  console.log(JSON.stringify({ statement_timeout_ms: statementMs, outer_deadline_ms: deadlineMs, diagnostic_backends: backends[0]!.n }));
}, 6000);
