// db_connections_high and db_busy (dbCapacityAlert.ts): thresholds, windows and what each alert says to look at.
import { describe, expect, test } from 'bun:test';
import {
  BUSY_MIN_SPAN_MS, BUSY_WINDOW_MS, CONN_STRETCH_GAP_MS, CONN_WARN_HOLD_MS, PRODUCTION_DB_VCPUS,
  dbCapacityCheck, dbCapacityLabel, dbCapacityTick, emptyDbCapacityState, parseDbVcpus,
  type DbCapacityAlert, type DbCapacityState, type DbSample,
} from './dbCapacityAlert';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 29, 22, 0, 0);
// us-east's regional database as read on 2026-12-30: max_connections 100, 3 reserved for superusers, so 97 usable.
const at = (used: number, onCpu = 0, n = 5): DbSample[] => Array.from({ length: n }, () => ({ maxConn: 100, reserved: 3, used, onCpu }));
const conn = (s: { alerts: DbCapacityAlert[] }) => s.alerts.filter((a) => a.key.startsWith('db_connections_high:'));
const busy = (s: { alerts: DbCapacityAlert[] }) => s.alerts.filter((a) => a.key.startsWith('db_busy:'));

describe('db_connections_high', () => {
  test('90% of the usable slots pages at once, and says who to look at first', () => {
    // 88 of 97 = 90.7%: the 2026-12-29 22:02 moment (~57 in use, plus two scripts' floors of 16).
    const r = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(88), 0.25, T0);
    const [a] = conn(r);
    expect(a).toBeDefined();
    expect(a!.key).toBe('db_connections_high:us-east');
    expect(a!.severity).toBe('critical');
    expect(a!.message).toContain('88 of 97 connection slots in use (90%');
    expect(a!.message).toContain('max_connections 100, 3 reserved for superusers');
    expect(a!.message).toContain('SELECT application_name, state, count(*) FROM pg_stat_activity');
    expect(a!.message).toContain('a colour that did not close its pools');
    expect(a!.message).toContain('PT_DB_SCRIPT_POOL_MAX');
  });

  test('just under 90% is not critical; just under 80% is nothing', () => {
    // 87/97 = 89.7%; 77/97 = 79.4%.
    let s = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(87), null, T0);
    expect(conn(s)).toEqual([]);
    expect(s.state.connSince).toBe(T0);
    // A run's busy entry is what tells the next run the stretch went on.
    s = dbCapacityTick(s.state, 'us-east', at(87), null, T0 + 2 * MIN);
    s = dbCapacityTick(s.state, 'us-east', at(87), null, T0 + 4 * MIN);
    s = dbCapacityTick(s.state, 'us-east', at(87), null, T0 + CONN_WARN_HOLD_MS);
    expect(conn(s).map((a) => a.severity)).toEqual(['warning']);
    // 89.7% reads 89%, not a critical-looking 90%.
    expect(conn(s)[0]!.message).toContain('(89%, at 80%+ for 5 min');
    const below = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(77), null, T0);
    expect(conn(below)).toEqual([]);
    expect(below.state.connSince).toBeNull();
  });

  test('80% warns only once it has held 5 minutes, so a blue-green swap does not warn', () => {
    // 78/97 = 80.4%.
    let s = dbCapacityTick(emptyDbCapacityState(), 'global', at(78), 1, T0);
    expect(conn(s)).toEqual([]);
    s = dbCapacityTick(s.state, 'global', at(78), 1, T0 + 2 * MIN);
    expect(conn(s)).toEqual([]);
    s = dbCapacityTick(s.state, 'global', at(78), 1, T0 + 4 * MIN);
    expect(conn(s)).toEqual([]);
    s = dbCapacityTick(s.state, 'global', at(78), 1, T0 + 5 * MIN);
    const [a] = conn(s);
    expect(a!.key).toBe('db_connections_high:global');
    expect(a!.severity).toBe('warning');
    expect(a!.message).toContain('78 of 97 connection slots in use (80%, at 80%+ for 5 min');
    // A swap: up for one run, down at the next. The hold starts again.
    let swap = dbCapacityTick(emptyDbCapacityState(), 'global', at(80), 1, T0);
    swap = dbCapacityTick(swap.state, 'global', at(60), 1, T0 + 2 * MIN);
    expect(swap.state.connSince).toBeNull();
    swap = dbCapacityTick(swap.state, 'global', at(80), 1, T0 + 6 * MIN);
    expect(conn(swap)).toEqual([]);
  });

  test('a run reads its median sample: one sample caught mid-swap is not the run', () => {
    const samples = [...at(60, 0, 4), { maxConn: 100, reserved: 3, used: 95, onCpu: 0 }];
    expect(conn(dbCapacityTick(emptyDbCapacityState(), 'us-east', samples, null, T0))).toEqual([]);
  });

  test('exactly 80% and exactly 90% count', () => {
    // max 103, 3 reserved: 100 usable.
    const x = (used: number) => [{ maxConn: 103, reserved: 3, used, onCpu: 0 }];
    expect(conn(dbCapacityTick(emptyDbCapacityState(), 'us-east', x(90), null, T0)).map((a) => a.severity)).toEqual(['critical']);
    expect(conn(dbCapacityTick(emptyDbCapacityState(), 'us-east', x(89), null, T0))).toEqual([]);
    expect(dbCapacityTick(emptyDbCapacityState(), 'us-east', x(80), null, T0).state.connSince).toBe(T0);
    expect(dbCapacityTick(emptyDbCapacityState(), 'us-east', x(79), null, T0).state.connSince).toBeNull();
  });

  test('a stretch that paged critical keeps alerting while it stays at 80%+, so 91% / 89% / 91% pages once', () => {
    let s = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(88), null, T0); // 90.7%
    expect(conn(s).map((a) => a.severity)).toEqual(['critical']);
    s = dbCapacityTick(s.state, 'us-east', at(86), null, T0 + 2 * MIN); // 88.7%: inside the hold, still said
    expect(conn(s).map((a) => a.severity)).toEqual(['warning']);
    s = dbCapacityTick(s.state, 'us-east', at(70), null, T0 + 4 * MIN); // the stretch ends
    expect(conn(s)).toEqual([]);
    expect(s.state.connPaged).toBe(false);
  });

  test('after a gap in runs the stretch starts again: no "for N min" nobody measured', () => {
    let s = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(80), null, T0);
    // The cron was down (or the database blind) for an hour, and the window kept nothing from before.
    s = dbCapacityTick(s.state, 'us-east', at(80), null, T0 + 60 * MIN);
    expect(conn(s)).toEqual([]);
    expect(s.state.connSince).toBe(T0 + 60 * MIN);
    // A gap just past CONN_STRETCH_GAP_MS also restarts it.
    let g = dbCapacityTick(emptyDbCapacityState(), 'us-east', at(80), null, T0);
    g = dbCapacityTick(g.state, 'us-east', at(80), null, T0 + CONN_STRETCH_GAP_MS + 1);
    expect(g.state.connSince).toBe(T0 + CONN_STRETCH_GAP_MS + 1);
  });

  test('reserved_connections counts against the usable slots too', () => {
    // max 100, 3 superuser + 10 reserved: 79 of 87 = 90.8%.
    const s = dbCapacityTick(emptyDbCapacityState(), 'us-east', [{ maxConn: 100, reserved: 13, used: 79, onCpu: 0 }], null, T0);
    expect(conn(s).map((a) => a.severity)).toEqual(['critical']);
    expect(conn(s)[0]!.message).toContain('79 of 87 connection slots');
  });

  test('the count rises every 5 points fuller, so the re-notify gate pages a filling database again', () => {
    const c = (used: number) => conn(dbCapacityTick(emptyDbCapacityState(), 'us-east', at(used), null, T0))[0]!.count;
    expect(c(88)).toBe(18);
    expect(c(93)).toBe(19);
    expect(c(97)).toBe(20);
  });
});

describe('db_busy', () => {
  /** Runs every 2 min from T0 for `mins`, each with this many backends on CPU in every sample. */
  function runFor(mins: number, onCpu: (i: number) => number, vcpus: number | null, label = 'global'): ReturnType<typeof dbCapacityTick> {
    let s = emptyDbCapacityState();
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (let i = 0; i * 2 <= mins; i++) {
      r = dbCapacityTick(s, label, at(40, onCpu(i)), vcpus, T0 + i * 2 * MIN);
      s = r.state;
    }
    return r;
  }

  test('a 1-vCPU database with 0.8 backends on CPU for 15 minutes warns, and says what to look at', () => {
    // 4 of 5 samples see one backend on CPU in every run: 0.8 on average.
    let s = emptyDbCapacityState();
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (let i = 0; i <= 8; i++) {
      const samples = [...at(40, 1, 4), ...at(40, 0, 1)];
      r = dbCapacityTick(s, 'global', samples, 1, T0 + i * 2 * MIN);
      s = r.state;
    }
    const [a] = busy(r);
    expect(a).toBeDefined();
    expect(a!.key).toBe('db_busy:global');
    expect(a!.severity).toBe('warning');
    expect(a!.message).toContain('on average 0.80 backends were running on CPU over the last 14 min (40 samples), 80% of its 1 vCPU.');
    expect(a!.message).toContain("FROM pg_stat_activity WHERE state = 'active'");
    expect(a!.message).toContain('cache_nodes');
    expect(a!.message).toContain('A resize restarts the database for every user');
  });

  test('just under 0.8 of its vCPUs is nothing', () => {
    // 0.75 in every run: 3 of 4 samples see one backend on CPU.
    let s = emptyDbCapacityState();
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (let i = 0; i <= 8; i++) { r = dbCapacityTick(s, 'global', [...at(40, 1, 3), ...at(40, 0, 1)], 1, T0 + i * 2 * MIN); s = r.state; }
    expect(busy(r)).toEqual([]);
  });

  test('demand past the machine for 15 minutes pages; exactly 1.0 of its vCPUs counts', () => {
    expect(busy(runFor(16, () => 1, 1)).map((a) => a.severity)).toEqual(['critical']);
    const r = runFor(16, () => 2, 1);
    expect(busy(r).map((a) => a.severity)).toEqual(['critical']);
    expect(busy(r)[0]!.message).toContain('200% of its 1 vCPU');
    expect(busy(r)[0]!.count).toBe(20);
  });

  test('a short burst is not sustained: nothing before the window has 12 minutes of runs', () => {
    expect(busy(runFor(10, () => 3, 1))).toEqual([]);
    // The same load, measured long enough, is.
    expect(busy(runFor(12, () => 3, 1))).toHaveLength(1);
    expect(BUSY_MIN_SPAN_MS).toBe(12 * MIN);
  });

  test('a fractional database: PS-20 (1/4 vCPU) is busy at 0.2 backends on CPU', () => {
    // Every run: one of its five samples sees a backend on CPU (0.2), or none of them in every other run (0.1).
    const tick = (pattern: (i: number) => DbSample[]) => {
      let s = emptyDbCapacityState();
      let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
      for (let i = 0; i <= 8; i++) { r = dbCapacityTick(s, 'us-east', pattern(i), 0.25, T0 + i * 2 * MIN); s = r.state; }
      return r;
    };
    const fifth = [...at(40, 1, 1), ...at(40, 0, 4)];
    const r = tick(() => fifth);
    expect(busy(r).map((a) => `${a.key} ${a.severity}`)).toEqual(['db_busy:us-east warning']);
    expect(busy(r)[0]!.message).toContain('0.20 backends');
    expect(busy(r)[0]!.message).toContain('80% of its 0.25 vCPUs');
    expect(busy(tick((i) => (i % 2 ? fifth : at(40, 0))))).toEqual([]);
  });

  test('no vCPUs configured for the database (or 0, switched off): no db_busy, whatever the load', () => {
    expect(busy(runFor(30, () => 8, null))).toEqual([]);
    expect(busy(runFor(30, () => 8, 0))).toEqual([]);
  });

  test('too few runs, however long they span, are not a window', () => {
    // Four runs over 14 min (the cron missing most of its ticks).
    let s = emptyDbCapacityState();
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (const m of [0, 5, 10, 14]) { r = dbCapacityTick(s, 'global', at(40, 3), 1, T0 + m * MIN); s = r.state; }
    expect(busy(r)).toEqual([]);
    r = dbCapacityTick(s, 'global', at(40, 3), 1, T0 + 14.5 * MIN);
    expect(busy(r)).toHaveLength(1);
  });

  test('once on, db_busy clears only below 0.7 of its vCPUs, so a mean at the line does not page on every crossing', () => {
    let s = emptyDbCapacityState();
    for (let i = 0; i <= 8; i++) s = dbCapacityTick(s, 'global', at(40, 1), 1, T0 + i * 2 * MIN).state;
    expect(s.busyOn).toBe(true);
    // 0.75 on CPU from here: under the 0.8 line, over the 0.7 one, so it is still said.
    const mix = [...at(40, 1, 3), ...at(40, 0, 1)];
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (let i = 9; i <= 17; i++) { r = dbCapacityTick(s, 'global', mix, 1, T0 + i * 2 * MIN); s = r.state; }
    expect(busy(r).map((a) => a.severity)).toEqual(['warning']);
    expect(busy(r)[0]!.message).toContain('0.75 backends');
    // The same 0.75 from a cold start says nothing.
    let cold = emptyDbCapacityState();
    let c: ReturnType<typeof dbCapacityTick> = { state: cold, alerts: [] };
    for (let i = 0; i <= 8; i++) { c = dbCapacityTick(cold, 'global', mix, 1, T0 + i * 2 * MIN); cold = c.state; }
    expect(busy(c)).toEqual([]);
    // Under 0.7 it clears.
    for (let i = 18; i <= 26; i++) { r = dbCapacityTick(s, 'global', at(40, 0), 1, T0 + i * 2 * MIN); s = r.state; }
    expect(busy(r)).toEqual([]);
    expect(s.busyOn).toBe(false);
  });

  test('the window keeps 15 minutes: an old busy stretch ages out', () => {
    let s: DbCapacityState = emptyDbCapacityState();
    for (let i = 0; i <= 8; i++) s = dbCapacityTick(s, 'global', at(40, 2), 1, T0 + i * 2 * MIN).state;
    let r: ReturnType<typeof dbCapacityTick> = { state: s, alerts: [] };
    for (let i = 9; i <= 17; i++) { r = dbCapacityTick(s, 'global', at(40, 0), 1, T0 + i * 2 * MIN); s = r.state; }
    expect(busy(r)).toEqual([]);
    expect(s.busy.every(([t]) => t > T0 + 17 * 2 * MIN - BUSY_WINDOW_MS)).toBe(true);
  });

  test('two control planes in a region: either order of saves keeps the window sorted', () => {
    const prev: DbCapacityState = { connSince: null, busy: [[T0 + 4 * MIN, 5, 5], [T0 + MIN, 5, 5], [T0 + 3 * MIN, 5, 5], [T0 + 2 * MIN, 5, 5], [T0, 5, 5]] };
    const r = dbCapacityTick(prev, 'global', at(40, 1), 1, T0 + 13 * MIN);
    expect(r.state.busy.map(([t]) => (t - T0) / MIN)).toEqual([0, 1, 2, 3, 4, 13]);
    expect(busy(r)).toHaveLength(1);
  });
});

describe('labels and config', () => {
  test("the home region's database is 'global'; a regional control plane's is its region", () => {
    expect(dbCapacityLabel({ DATABASE_URL: 'postgres://a/eu', PT_REGION: 'eu-west' })).toBe('global');
    expect(dbCapacityLabel({ DATABASE_URL: 'postgres://a/eu', PT_DATABASE_URL_GLOBAL: 'postgres://a/eu', PT_REGION: 'eu-west' })).toBe('global');
    expect(dbCapacityLabel({ DATABASE_URL: 'postgres://a/us', PT_DATABASE_URL_GLOBAL: 'postgres://a/eu', PT_REGION: 'us-east' })).toBe('us-east');
    expect(dbCapacityLabel({ DATABASE_URL: 'postgres://a/x' })).toBe('global');
  });

  test('PT_ALERT_DB_VCPUS parses, and production knows its two databases', () => {
    expect(parseDbVcpus('global=1, us-east=0.25,bad,x=0,y=-1,z=abc,w=')).toEqual({ global: 1, 'us-east': 0.25, x: 0 });
    expect(parseDbVcpus(undefined)).toEqual({});
    expect(PRODUCTION_DB_VCPUS).toEqual({ global: 1, 'us-east': 0.25 });
  });
});

describe('dbCapacityCheck', () => {
  test('samples, steps the window from the saved state, saves it, and returns the alerts', async () => {
    const saved: Array<{ label: string; state: DbCapacityState }> = [];
    const alerts = await dbCapacityCheck({} as any, {
      label: 'us-east', vcpus: { 'us-east': 0.25 }, now: () => T0 + CONN_WARN_HOLD_MS,
      sample: async () => at(80),
      load: async () => ({ connSince: T0, busy: [[T0 + 3 * MIN, 0, 5]] }),
      save: async (_s, label, state) => { saved.push({ label, state }); },
    });
    expect(alerts.map((a) => `${a.key} ${a.severity}`)).toEqual(['db_connections_high:us-east warning']);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.label).toBe('us-east');
    expect(saved[0]!.state.connSince).toBe(T0);
    expect(saved[0]!.state.busy.at(-1)).toEqual([T0 + CONN_WARN_HOLD_MS, 0, 5]);
  });

  test('never throws: a sampler or a state write that fails, or no samples, is no alerts', async () => {
    expect(await dbCapacityCheck({} as any, { label: 'global', sample: async () => { throw new Error('boom'); } })).toEqual([]);
    expect(await dbCapacityCheck({} as any, { label: 'global', sample: async () => [] })).toEqual([]);
    expect(await dbCapacityCheck({} as any, { label: 'global', sample: async () => at(95), load: async () => emptyDbCapacityState(),
      save: async () => { throw new Error('read-only'); } })).toEqual([]);
  });
});
