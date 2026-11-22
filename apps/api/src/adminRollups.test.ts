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
import { adminRollupTick, opFailWait, INFERENCE_V, HOUR_MS, DAY_MS, type RollupState } from './adminRollups';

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

// ── A failed op day waits 30 minutes; today is rebuilt hourly ─────────────────
// Prod 2026-11-12, CP journal over ~6 h: 11 op-day rebuilds cancelled by the 30 s statement timeout, each
// retried on the very next 5-minute tick because the failure was recorded nowhere, and 41 ticks over 10 s
// (p50 19.8 s, max 53.9 s) whose log line could not say which step spent the time.

const MIN = 60_000;
const NOW = Date.parse('2026-11-12T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** Range coverage already at the 30-day floor (no backfill runs) and every closed op day stored. */
function settled(now: number, over: Partial<RollupState> = {}): RollupState {
  const floor = iso(Math.floor((now - 30 * DAY_MS) / HOUR_MS) * HOUR_MS - HOUR_MS);
  const to = iso(Math.floor(now / HOUR_MS) * HOUR_MS);
  return {
    usage: { from: floor, to }, inference: { from: floor, to }, inference_v: INFERENCE_V,
    op_days: Array.from({ length: 30 }, (_, d) => iso(now - (d + 1) * DAY_MS).slice(0, 10)),
    op_today_at: iso(now),
    ...over,
  };
}

/** A database whose op-day scan (the INSERT … SELECT over host_commands) can time out per day. */
function opDayDb(state: RollupState, clock?: { now: number; perDayMs: number }) {
  const dialect = new PgDialect();
  let current: RollupState = JSON.parse(JSON.stringify(state));
  const failing = new Set<string>();
  const tried: string[] = [];
  /** The statement timeout each day's scan ran under ('' = the role's own). */
  const budget: Record<string, string> = {};
  let pending = '';
  const ex = {
    execute: async (q: any) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      if (text.includes('SELECT value FROM region_state')) return [{ value: JSON.parse(JSON.stringify(current)) }];
      if (text.includes('INSERT INTO region_state')) { current = JSON.parse(String(params[1])); return []; }
      if (text.startsWith('SET LOCAL statement_timeout = ')) { pending = text.slice('SET LOCAL statement_timeout = '.length); return []; }
      if (text.includes('INSERT INTO admin_op_latency_daily')) {
        const day = String(params[0]);
        tried.push(day);
        budget[day] = pending;
        pending = '';
        if (clock) clock.now += clock.perDayMs;
        if (failing.has(day)) throw new Error('canceling statement due to statement timeout');
      }
      return [];
    },
  };
  return { ex, failing, tried, budget, state: () => current };
}

const tick = (db: ReturnType<typeof opDayDb>, now: number) => adminRollupTick(db.ex as any, now, { generalPool: 'general' });

async function quietly(fn: () => Promise<void>) {
  const err = console.error;
  console.error = () => {};
  try { await fn(); } finally { console.error = err; }
}

// Prod 2026-11-16: today's scan was cancelled at the 30 s timeout at 17:23 and again at 17:53. The day only
// grows, so a today that failed waits as long as a today that succeeded.
test('a today-rebuild that times out is not retried on the next tick, nor after 30 minutes, but after 3 hours', async () => {
  const db = opDayDb(settled(NOW, { op_today_at: iso(NOW - 180 * MIN) }));
  db.failing.add('2026-11-12');
  await quietly(async () => {
    await tick(db, NOW);
    expect(db.tried).toEqual(['2026-11-12']);
    expect(db.state().op_failed).toEqual({ '2026-11-12': iso(NOW) });
    expect(db.state().op_today_at).toBe(iso(NOW - 180 * MIN));     // not advanced by a failure
    for (let m = 5; m < 180; m += 5) await tick(db, NOW + m * MIN);
    expect(db.tried).toEqual(['2026-11-12']);                       // +5 min .. +2 h 55: skipped
    db.failing.clear();
    await tick(db, NOW + 180 * MIN);
    expect(db.tried).toEqual(['2026-11-12', '2026-11-12']);
    expect(db.state().op_failed).toBeUndefined();                    // a success clears it
    expect(db.state().op_today_at).toBe(iso(NOW + 180 * MIN));
  });
});

test('an older op day that fails is skipped for 30 minutes, then retried, and stored once it succeeds', async () => {
  const base = settled(NOW);
  const db = opDayDb({ ...base, op_days: base.op_days!.filter((d) => d !== '2026-11-05' && d !== '2026-11-04') });
  db.failing.add('2026-11-05');
  await quietly(async () => {
    await tick(db, NOW);
    expect(db.tried).toEqual(['2026-11-05']);                       // one failure ends the step for this tick
    expect(db.state().op_days).not.toContain('2026-11-05');
    expect(db.state().op_failed).toEqual({ '2026-11-05': iso(NOW) });
    await tick(db, NOW + 5 * MIN);
    expect(db.tried).toEqual(['2026-11-05', '2026-11-04']);         // the failed day waits, the next one does not
    expect(db.state().op_days).toContain('2026-11-04');
    for (let m = 10; m < 30; m += 5) await tick(db, NOW + m * MIN);
    expect(db.tried).toEqual(['2026-11-05', '2026-11-04']);
    db.failing.clear();
    await tick(db, NOW + 30 * MIN);
    expect(db.tried).toEqual(['2026-11-05', '2026-11-04', '2026-11-05']);
    expect(db.state().op_days).toContain('2026-11-05');
    expect(db.state().op_failed).toBeUndefined();
    await tick(db, NOW + 35 * MIN);
    expect(db.tried).toHaveLength(3);                               // stored: never scanned again
  });
});

test('a successful today-rebuild is not repeated within 3 hours', async () => {
  const db = opDayDb(settled(NOW, { op_today_at: iso(NOW - 180 * MIN) }));
  for (let m = 0; m < 180; m += 5) await tick(db, NOW + m * MIN);
  expect(db.tried).toEqual(['2026-11-12']);
  await tick(db, NOW + 180 * MIN);
  expect(db.tried).toEqual(['2026-11-12', '2026-11-12']);
});

test('yesterday is rebuilt once, at 02:00 UTC, not on every tick from midnight', async () => {
  // It was rebuilt on every 5-minute tick from 00:00 to 02:00: 24 full-day scans of host_commands.
  const midnight = Date.parse('2026-11-13T00:00:00Z');
  const base = settled(midnight - 5 * MIN, { op_today_at: iso(midnight - 60 * MIN) });  // 11-12 is still "today"
  const db = opDayDb(base);
  for (let m = 0; m < 120; m += 5) await tick(db, midnight + m * MIN);
  expect(db.tried).toEqual(['2026-11-13']);                         // the new today only
  await tick(db, midnight + 120 * MIN);
  expect(db.tried).toEqual(['2026-11-13', '2026-11-12']);
  expect(db.state().op_days?.[0]).toBe('2026-11-12');
  for (let m = 125; m < 180; m += 5) await tick(db, midnight + m * MIN);
  expect(db.tried).toHaveLength(2);                                 // stored: never scanned again
});

test('the slow-tick line says how long each step took', async () => {
  // Only the op-day scan takes time on this clock: 12 s for today's.
  const clock = { now: NOW, perDayMs: 12_000 };
  const db = opDayDb(settled(NOW, { op_today_at: iso(NOW - 180 * MIN) }), clock);
  const realNow = Date.now;
  const log = console.log;
  const lines: string[] = [];
  Date.now = () => clock.now;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    await tick(db, NOW);
  } finally {
    Date.now = realNow;
    console.log = log;
  }
  const slow = lines.filter((l) => l.startsWith('[admin-rollups] tick '));
  expect(slow).toHaveLength(1);
  expect(slow[0]).toStartWith('[admin-rollups] tick 12000 ms (inference 0, usage 0, op days 12000, prune 0, state 0 ms): usage ');
});

// ── A day that keeps failing backs off; a frozen day may take 90 s once ────────
// Prod 2026-11-16: 2026-11-15's rebuild timed out at 00:38 and 01:47. Never `done`, it would have scanned a day of
// host_commands for ~30 s every 30 minutes until it left the 30-day window.

test('the wait after a failed op day doubles with each failure in a row, up to a day', () => {
  expect([1, 2, 3, 4].map((n) => opFailWait(n) / MIN)).toEqual([30, 60, 120, 240]);
  expect(opFailWait(7)).toBe(DAY_MS);
  expect(opFailWait(40)).toBe(DAY_MS);
});

test('a frozen op day that keeps failing is retried after 30 min, then 1 h, then 2 h; a success clears the count', async () => {
  const base = settled(NOW);
  const db = opDayDb({ ...base, op_days: base.op_days!.filter((d) => d !== '2026-11-05') });
  db.failing.add('2026-11-05');
  const tries = () => db.tried.filter((d) => d === '2026-11-05').length; // today's rebuild runs too
  await quietly(async () => {
    await tick(db, NOW);
    expect(db.state().op_fail_n).toEqual({ '2026-11-05': 1 });
    await tick(db, NOW + 30 * MIN);                                  // 30 min: retried, fails again
    expect(tries()).toBe(2);
    expect(db.state().op_fail_n).toEqual({ '2026-11-05': 2 });
    await tick(db, NOW + 85 * MIN);                                  // 55 min after: still waiting
    expect(tries()).toBe(2);
    await tick(db, NOW + 90 * MIN);                                  // 60 min after: retried
    expect(tries()).toBe(3);
    expect(db.state().op_fail_n).toEqual({ '2026-11-05': 3 });
    await tick(db, NOW + 205 * MIN);                                 // 115 min after: waiting
    expect(tries()).toBe(3);
    db.failing.clear();
    await tick(db, NOW + 210 * MIN);                                 // 120 min after: retried, stored
    expect(tries()).toBe(4);
    expect(db.state().op_days).toContain('2026-11-05');
    expect(db.state().op_failed).toBeUndefined();
    expect(db.state().op_fail_n).toBeUndefined();
  });
});

test('only a frozen op day gets the 90 s budget: today keeps the role timeout, and yesterday waits for 02:00', async () => {
  const at0100 = Date.parse('2026-11-12T01:00:00Z');
  const early = settled(at0100, { op_today_at: iso(at0100 - 180 * MIN) });       // 11-11 22:00: today is new
  const db = opDayDb({ ...early, op_days: early.op_days!.filter((d) => d !== '2026-11-11' && d !== '2026-11-08') });
  await tick(db, at0100);
  expect(db.budget).toEqual({ '2026-11-12': '', '2026-11-08': '90000' });          // yesterday not before 02:00
  const late = settled(NOW, { op_today_at: iso(NOW - 180 * MIN) });
  const db2 = opDayDb({ ...late, op_days: late.op_days!.filter((d) => d !== '2026-11-11') });
  await tick(db2, NOW);                                              // 12:00: yesterday is frozen
  expect(db2.budget).toEqual({ '2026-11-12': '', '2026-11-11': '90000' });
  expect(db2.state().op_days).toContain('2026-11-11');
});

// ── The forward rebuild redoes the closed hours every 30 minutes, not every tick ───────────────
// Prod 2026-11-16 12:00-18:10: the usage step took 10-17 s a tick, rebuilding the 2 closed hours plus the
// current one every 5 minutes, and user requests that overlapped it were slower than those around it.

/** Records each forward rebuild of the usage hours as [from, to) in minutes after `t0`. */
function rangeDb(state: RollupState, t0: number) {
  const dialect = new PgDialect();
  let current: RollupState = JSON.parse(JSON.stringify(state));
  const usage: Array<[number, number]> = [];
  const ex = {
    execute: async (q: any) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      if (text.includes('SELECT value FROM region_state')) return [{ value: JSON.parse(JSON.stringify(current)) }];
      if (text.includes('INSERT INTO region_state')) { current = JSON.parse(String(params[1])); return []; }
      if (text.startsWith('DELETE FROM admin_usage_hourly WHERE bucket >=')) {
        const [f, t] = params.slice(0, 2).map((p) => (Date.parse(String(p)) - t0) / MIN);
        usage.push([f!, t!]);
      }
      return [];
    },
  };
  return { ex, usage, state: () => current };
}

test('a quick tick rebuilds the current hour only; every 30 minutes the rebuild reaches 2 hours back', async () => {
  const t0 = Date.parse('2026-11-16T17:00:00Z');
  const db = rangeDb(settled(t0, { redo_at: { usage: iso(t0 - 5 * MIN), inference: iso(t0 - 5 * MIN) } }), t0);
  for (let m = 0; m < 60; m += 5) await adminRollupTick(db.ex as any, t0 + m * MIN, { generalPool: 'general' });
  const redo = db.usage.filter(([f]) => f < 0);
  expect(redo).toEqual([[-120, 25], [-120, 55]]);                  // 17:25 and 17:55: 2 h back
  for (const [f, t] of db.usage.filter(([f]) => f >= 0)) {         // the other ten: 17:00 .. now
    expect(f).toBe(0);
    expect(t).toBeLessThan(60);
  }
  expect(db.usage).toHaveLength(12);
  // Hours read per hour of ticks: 2 x ~2.5 h + 10 x ~0.5 h, against 12 x ~2.5 h before.
  const hours = db.usage.reduce((a, [f, t]) => a + (t - f) / 60, 0);
  expect(hours).toBeLessThan(10);
});

test('the hour that closed since the last tick gets its full pass, and redo passes for 2 hours after', async () => {
  const t0 = Date.parse('2026-11-16T17:00:00Z');
  const db = rangeDb(settled(t0 - 5 * MIN, { usage: { from: iso(t0 - 30 * DAY_MS), to: iso(t0 - 5 * MIN) },
    redo_at: { usage: iso(t0 - 10 * MIN), inference: iso(t0 - 10 * MIN) } }), t0);
  await adminRollupTick(db.ex as any, t0 + 2 * MIN, { generalPool: 'general' });
  expect(db.usage).toEqual([[-60, 2]]);                            // 16:00-17:00 is rebuilt whole, with 17:00-17:02
  // 16:00-17:00 is inside every redo window until 19:00 (the window starts 2 h before the current hour).
  for (let m = 5; m < 180; m += 5) await adminRollupTick(db.ex as any, t0 + 2 * MIN + m * MIN, { generalPool: 'general' });
  const covering = db.usage.filter(([f, t]) => f <= -60 && t >= 0);
  expect(covering.length).toBeGreaterThanOrEqual(4);                // the first pass + a redo every 30 min to ~19:00
  expect(Math.max(...covering.map(([, t]) => t))).toBeGreaterThan(110);
});

test('a leader with no coverage yet rebuilds from 2 hours back on its first tick', async () => {
  const t0 = Date.parse('2026-11-16T17:10:00Z');
  const db = rangeDb({ inference_v: INFERENCE_V, op_days: [], op_today_at: iso(t0) }, t0);
  await quietly(() => adminRollupTick(db.ex as any, t0, { generalPool: 'general' }).then(() => {}));
  expect(db.usage[0]).toEqual([-130, 0]);                          // 15:00 .. 17:10
});
