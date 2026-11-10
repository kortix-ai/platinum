// The admin rollups' pure parts: the histogram the percentiles come from, and the
// inference aggregation that turns raw requests into hourly rows.
import { test, expect } from 'bun:test';
import { HIST, aggregateInference, addHist, emptyHist, histIndex, histQuantile, hourOf, PHASE_KEYS, type InfRaw } from './adminRollups';

test('histIndex: log-scale buckets 2^(1/4) wide from 0.01 ms, clamped at both ends', () => {
  expect(histIndex(null)).toBe(-1);
  expect(histIndex(Number.NaN)).toBe(-1);
  expect(histIndex(0)).toBe(0);
  expect(histIndex(0.01)).toBe(0);
  expect(histIndex(1)).toBe(Math.floor(4 * Math.log2(100)));
  expect(histIndex(1e12)).toBe(HIST.buckets - 1);
  // A value always lies inside the bucket it is put in.
  for (const ms of [0.07, 0.9, 3, 47, 932, 2710, 15_000, 600_000]) {
    const i = histIndex(ms);
    expect(ms).toBeGreaterThanOrEqual(HIST.minMs * 2 ** (i / 4) - 1e-9);
    expect(ms).toBeLessThan(HIST.minMs * 2 ** ((i + 1) / 4));
  }
});

test('histQuantile is within 10% of the exact percentile on a realistic latency spread', () => {
  // A long-tailed TTFT distribution, deterministic: 5,000 values from 80 ms to ~20 s.
  const xs = Array.from({ length: 5000 }, (_, k) => 80 * Math.exp(5.5 * ((k * 7919) % 5000) / 5000) ** 1.0);
  const h = emptyHist();
  for (const x of xs) h[histIndex(x)]++;
  const sorted = [...xs].sort((a, b) => a - b);
  const exact = (p: number) => {
    const r = p * (sorted.length - 1), lo = Math.floor(r), hi = Math.ceil(r);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (r - lo);
  };
  for (const p of [0.5, 0.9, 0.95, 0.99]) {
    const got = histQuantile(h, p)!;
    expect(Math.abs(got - exact(p)) / exact(p)).toBeLessThan(0.1);
  }
  expect(histQuantile(emptyHist(), 0.5)).toBeNull();
});

test('addHist merges bucket by bucket', () => {
  const a = emptyHist(); a[3] = 2; a[10] = 1;
  const b = emptyHist(); b[3] = 5;
  expect(addHist(a, b)[3]).toBe(7);
  expect(a[10]).toBe(1);
});

const base = (over: Partial<InfRaw>): InfRaw => ({
  ts: '2026-11-08T10:15:00Z', org_id: 'org_a', upstream: 'morph', model: 'glm-5.3-flash', status: 'served',
  error_class: null, http_status: 200, attempts: 1, input_tokens: 10, cached_input_tokens: 5, output_tokens: 2,
  charge_micros: 3, upstream_cost_micros: 2, ttft_ms: 900, total_ms: 2000, phases: null, trail: null, ...over,
});

test('aggregateInference: one group per hour and key, exact sums, served-only latency', () => {
  const { groups } = aggregateInference([
    base({}),
    base({ ts: '2026-11-08T10:45:00Z', attempts: 2, ttft_ms: 1500, total_ms: 4000 }),
    base({ ts: '2026-11-08T11:05:00Z' }),
    base({ status: 'failed', upstream: null, http_status: 429, error_class: 'rate_limited', ttft_ms: null, total_ms: 9, charge_micros: 0, upstream_cost_micros: 0 }),
  ]);
  const h10 = groups.find((g) => g.bucket === '2026-11-08T10:00:00.000Z' && g.status === 'served')!;
  expect(h10).toMatchObject({ requests: 2, failed_over: 1, input_tokens: 20, cached_input_tokens: 10, output_tokens: 4, charge_micros: 6, upstream_cost_micros: 4, busy_ms: 6000 });
  expect(h10.ttft_hist.reduce((a, b) => a + b, 0)).toBe(2);
  const failed = groups.find((g) => g.status === 'failed')!;
  expect(failed).toMatchObject({ upstream: '', error_class: 'rate_limited', http_status: 429, requests: 1, busy_ms: 0 });
  // A request that did not serve has no latency in the histograms.
  expect(failed.ttft_hist.every((n) => n === 0) && failed.total_hist.every((n) => n === 0)).toBe(true);
  expect(groups.filter((g) => g.bucket === '2026-11-08T11:00:00.000Z')).toHaveLength(1);
});

test('aggregateInference: busiest minute, phases and the attempts that did not serve', () => {
  const { upstreams } = aggregateInference([
    base({ ts: '2026-11-08T10:15:01Z', total_ms: 30_000, phases: { middleware: 0.1, parse: 2.8, gate: 16.5, prep: 0.1, upstreamHeaders: 931, peek: 0, ttft: 959 } }),
    base({ ts: '2026-11-08T10:15:40Z', total_ms: 30_000 }),
    base({ ts: '2026-11-08T10:20:00Z', total_ms: 10_000 }),
    base({ status: 'failed', upstream: null, attempts: 2, trail: [
      { upstream: 'morph', outcome: 'status', status: 429, ms: 5 },
      { upstream: 'zen', outcome: 'header_timeout', ms: 4 },
    ] }),
    base({ ts: '2026-11-08T10:30:00Z', attempts: 2, trail: [{ upstream: 'zen', outcome: 'skipped_open' }, { upstream: 'morph', outcome: 'served' }] }),
  ]);
  const morph = upstreams.find((u) => u.upstream === 'morph')!;
  // 10:15 held 60 s of busy time: concurrency 1.0 in that minute.
  expect(morph.peak_minute_busy_ms).toBe(60_000);
  expect(morph.phases_n).toBe(1);
  const gate = PHASE_KEYS.indexOf('gate');
  expect(morph.phases_hist[gate * HIST.buckets + histIndex(16.5)]).toBe(1);
  expect(morph.failovers).toEqual({ 'status|429': 1 });
  const zen = upstreams.find((u) => u.upstream === 'zen')!;
  expect(zen.failovers).toEqual({ 'header_timeout|': 1, 'skipped_open|': 1 });
  expect(zen.peak_minute_busy_ms).toBe(0);
});

test('hourOf floors to the UTC hour', () => {
  expect(hourOf('2026-11-08T10:59:59.999Z')).toBe('2026-11-08T10:00:00.000Z');
  expect(hourOf(Date.parse('2026-11-08T11:00:00Z'))).toBe('2026-11-08T11:00:00.000Z');
});

// ── The backward fill never retries a chunk that cannot finish ─────────────────
// Prod 2026-11-09 04:06-13:00: the usage chunk 10-28 12:00..18:00 hit the statement timeout on every 5-minute
// tick, 109 times. The backfill never moved, and each tick spent ~30 s of reads on it.
import { PgDialect } from 'drizzle-orm/pg-core';
import { adminRollupTick, INFERENCE_V, HOUR_MS, DAY_MS, type RollupState } from './adminRollups';

function timeoutDb(state: RollupState, badHourMs: number) {
  const dialect = new PgDialect();
  let current: RollupState = JSON.parse(JSON.stringify(state));
  const failed: string[] = [];
  const ex = {
    execute: async (q: any) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      if (text.includes('SELECT value FROM region_state')) return [{ value: JSON.parse(JSON.stringify(current)) }];
      if (text.includes('INSERT INTO region_state')) { current = JSON.parse(String(params[1])); return []; }
      if (text.startsWith('DELETE FROM admin_usage_hourly WHERE bucket >=')) {
        const [f, t] = params.slice(0, 2).map((p) => Date.parse(String(p)));
        if (f! <= badHourMs && badHourMs < t!) {
          failed.push(`${new Date(f!).toISOString().slice(5, 13)}..${new Date(t!).toISOString().slice(5, 13)}`);
          throw new Error('canceling statement due to statement timeout');
        }
      }
      return [];
    },
  };
  return { ex, failed, state: () => current };
}

test('a backfill chunk that times out is halved, and the one hour that still fails is where the backfill stops', async () => {
  const now0 = Date.parse('2026-11-09T13:00:00Z');
  const bad = Date.parse('2026-10-28T15:00:00Z');
  const days = Array.from({ length: 30 }, (_, d) => new Date(now0 - d * DAY_MS).toISOString().slice(0, 10));
  const db = timeoutDb({
    usage: { from: '2026-10-28T18:00:00.000Z', to: '2026-11-09T12:00:00.000Z' },
    inference: { from: new Date(Math.floor((now0 - 30 * DAY_MS) / HOUR_MS) * HOUR_MS - HOUR_MS).toISOString(), to: '2026-11-09T12:00:00.000Z' },
    inference_v: INFERENCE_V, op_days: days, op_today_at: new Date(now0).toISOString(),
  }, bad);
  const quiet = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 8; i++) {
      const now = now0 + i * 5 * 60_000;
      const st = await adminRollupTick(db.ex as any, now, { generalPool: 'general' });
      expect(st).not.toBeNull();
    }
  } finally {
    console.error = quiet;
  }
  // 6 h, then 3 h, then 1 h windows that reach the bad hour; never the same window twice in a row.
  expect(db.failed).toEqual(['10-28T12..10-28T18', '10-28T15..10-28T18', '10-28T15..10-28T17', '10-28T14..10-28T16', '10-28T15..10-28T16']);
  expect(db.state().back_stop?.usage).toBe('2026-10-28T16:00:00.000Z');
  expect(db.state().usage?.from).toBe('2026-10-28T16:00:00.000Z');   // everything after the bad hour is filled
});

test('a hand-written usage_floor becomes back_stop and usage.from tells the truth again', async () => {
  const now = Date.parse('2026-11-09T13:30:00Z');
  const days = Array.from({ length: 30 }, (_, d) => new Date(now - d * DAY_MS).toISOString().slice(0, 10));
  const floor = new Date(Math.floor((now - 30 * DAY_MS) / HOUR_MS) * HOUR_MS).toISOString();
  // Prod 2026-11-09 12:57: the stuck backfill was ended by hand with usage.from at the 30-day floor.
  const db = timeoutDb({
    usage: { from: floor, to: '2026-11-09T13:00:00.000Z' },
    inference: { from: floor, to: '2026-11-09T13:00:00.000Z' },
    inference_v: INFERENCE_V, op_days: days, op_today_at: new Date(now).toISOString(),
    usage_floor: '2026-10-28T18:00:00.000Z',
  } as any, Date.parse('2026-10-28T15:00:00Z'));
  const st = await adminRollupTick(db.ex as any, now, { generalPool: 'general' });
  expect(st?.back_stop?.usage).toBe('2026-10-28T18:00:00.000Z');
  expect(db.state().usage?.from).toBe('2026-10-28T18:00:00.000Z');
  expect((db.state() as any).usage_floor).toBeUndefined();
  expect(db.failed).toEqual([]);               // no backfill below the stop: nothing retried
});
