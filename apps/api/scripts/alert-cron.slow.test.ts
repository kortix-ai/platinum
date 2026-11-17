// The slow billing checks are sent every SLOW_CHECK_EVERY_MS, not every run
// (kortix-ai/platinum#3290). Between, run() reuses their last good value: the
// query is never sent, the alert sees the reused value, and the value keeps the
// time it was measured so the next due run sends it again.
import { test, expect, describe } from 'bun:test';
import {
  gather, run, readConfig, foldDerived, slowChecksToReuse, nextLastGood,
  SLOW_CHECKS, type LastGood, type Metrics,
} from './alert-cron';

const NOW = new Date('2026-11-12T21:00:00Z');
const nowMs = NOW.getTime();
const cfg = readConfig({});
const EVERY = 300_000;

/** A postgres.js stand-in whose check queries are lazy, like the real ones: a
 *  query counts as sent only when something awaits it. Checks are bound to keys
 *  by construction order, the order gather() builds them in. */
function lazySql(opts: { keys?: string[]; checks?: Record<string, number>; lastGood?: LastGood } = {}) {
  const sent: string[] = [];
  const saved: LastGood[] = [];
  let i = 0;
  const lazy = (key: string, rows: unknown) => {
    const p: any = {
      execute() { if (!sent.includes(key)) sent.push(key); return p; },
      then(res: any, rej: any) { p.execute(); return Promise.resolve(rows).then(res, rej); },
      catch(rej: any) { return p.then(undefined, rej); },
      finally(f: any) { return p.then((v: any) => { f(); return v; }, (e: any) => { f(); throw e; }); },
      cancel() {},
    };
    return p;
  };
  const fn: any = (strings: TemplateStringsArray, ...v: any[]) => {
    if (!Array.isArray((strings as any)?.raw)) return { __fragment: strings };
    const q = strings.join('?').replace(/\s+/g, ' ').trim();
    if (q === 'select 1') return Promise.resolve([{ ok: 1 }]);
    if (q.startsWith('WITH marker AS')) return Promise.resolve([]);
    if (q.startsWith("SELECT value FROM region_state WHERE key = 'alert.last_good_metrics'"))
      return Promise.resolve(opts.lastGood ? [{ value: opts.lastGood }] : []);
    if (q.includes("'alert.last_good_metrics'")) { saved.push(v[0]); return Promise.resolve([]); }
    const key = opts.keys?.[i++];
    if (key === undefined) return Promise.resolve([]);           // bookkeeping after gather()
    return lazy(key, [{ n: opts.checks?.[key] ?? 0 }]);
  };
  fn.json = (x: unknown) => x;
  fn.sent = sent;
  fn.saved = saved;
  return fn;
}

const KEYS: string[] = (await gather(lazySql(), cfg)).keys;
const fresh = (v: number, ageMs = 120_000) => ({ v, at: nowMs - ageMs });
const deps = { now: () => NOW, host: () => 'cp-test', sleep: async () => {}, post: async () => {} };

describe('slowChecksToReuse', () => {
  test('reuses a SLOW_CHECKS value younger than the interval, and only those', () => {
    const last: LastGood = {
      billingUnsettledStorageSec: fresh(40), billingSampleCeilingPct: fresh(12, EVERY - 1),
      segmentInvariantBreaches: fresh(0, EVERY), silentHosts: fresh(0),
    };
    expect(slowChecksToReuse(last, nowMs, EVERY)).toEqual(['billingUnsettledStorageSec', 'billingSampleCeilingPct']);
  });
  test('sends a check with no value, a non-finite value, or a future-dated one', () => {
    const last = {
      billingUnsettledStorageSec: { v: Number.NaN, at: nowMs - 1000 },
      billingSampleCeilingPct: { v: 3, at: nowMs + 60_000 },
    } as LastGood;
    expect(slowChecksToReuse(last, nowMs, EVERY)).toEqual([]);
  });
  test('an interval of 0 sends every check every run', () => {
    expect(slowChecksToReuse({ billingUnsettledStorageSec: fresh(1) }, nowMs, 0)).toEqual([]);
  });
});

describe('gather with reused checks', () => {
  test('a reused check is built, never sent, and neither failed nor counted out', async () => {
    const sql = lazySql({ keys: KEYS });
    const g = await gather(sql, cfg, 40_000, new Set(SLOW_CHECKS));
    expect(g.skipped).toEqual(KEYS.filter((k) => (SLOW_CHECKS as readonly string[]).includes(k)));
    expect(g.skipped).toHaveLength(3);
    expect(sql.sent.filter((k: string) => g.skipped.includes(k as any))).toEqual([]);
    expect(sql.sent).toHaveLength(KEYS.length - 3);
    expect(g.failed).toEqual([]);
    expect(g.total).toBe(KEYS.length);
  });
});

describe('billingUnsettledSec is the max of its two arms', () => {
  test('foldDerived', () => {
    const m = { billingUnsettledComputeSec: 90, billingUnsettledStorageSec: 4000 } as Metrics;
    foldDerived(m);
    expect(m.billingUnsettledSec).toBe(4000);
    m.billingUnsettledComputeSec = 5000;
    foldDerived(m);
    expect(m.billingUnsettledSec).toBe(5000);
  });
  test('gather folds what it measured', async () => {
    const g = await gather(lazySql({ keys: KEYS, checks: { billingUnsettledComputeSec: 70, billingUnsettledStorageSec: 7300 } }), cfg);
    expect(g.metrics.billingUnsettledSec).toBe(7300);
  });
});

describe('nextLastGood', () => {
  test('a reused value keeps the time it was measured', () => {
    const prev: LastGood = { billingUnsettledStorageSec: fresh(4000) };
    const m = { billingUnsettledStorageSec: 4000, billingUnsettledComputeSec: 80 } as Metrics;
    const next = nextLastGood(m, ['billingUnsettledStorageSec'], prev, nowMs);
    expect(next.billingUnsettledStorageSec).toEqual(fresh(4000));
    expect(next.billingUnsettledComputeSec).toEqual({ v: 80, at: nowMs });
  });
});

describe('run() end to end', () => {
  test('within the interval: slow checks are not sent, their reused values page, and keep their time', async () => {
    const lastGood: LastGood = {
      billingUnsettledStorageSec: fresh(4000), billingSampleCeilingPct: fresh(10), segmentInvariantBreaches: fresh(0),
    };
    const sql = lazySql({ keys: KEYS, lastGood, checks: { billingUnsettledComputeSec: 100 } });
    const alerts = await run(sql, cfg, deps);
    expect(sql.sent.filter((k: string) => (SLOW_CHECKS as readonly string[]).includes(k))).toEqual([]);
    const unsettled = alerts.find((a) => a.key === 'billing_unsettled_age');
    expect(unsettled?.severity).toBe('critical');                 // 4000 s >= the 3600 s default
    expect(unsettled?.message).toContain('4000s old');
    expect(alerts.find((a) => a.key === 'alert_checks_blind')).toBeUndefined();
    const saved = sql.saved.at(-1)!;
    expect(saved.billingUnsettledStorageSec).toEqual(lastGood.billingUnsettledStorageSec);
    expect(saved.billingUnsettledComputeSec).toEqual({ v: 100, at: nowMs });
  });

  test('due: every slow check is sent and stamped now', async () => {
    const old = EVERY + 1000;
    const lastGood: LastGood = {
      billingUnsettledStorageSec: fresh(4000, old), billingSampleCeilingPct: fresh(10, old), segmentInvariantBreaches: fresh(0, old),
    };
    const sql = lazySql({ keys: KEYS, lastGood, checks: { billingUnsettledStorageSec: 50 } });
    const alerts = await run(sql, cfg, deps);
    for (const k of SLOW_CHECKS) expect(sql.sent).toContain(k);
    expect(alerts.find((a) => a.key === 'billing_unsettled_age')).toBeUndefined();   // the fresh 50 s, not the old 4000 s
    expect(sql.saved.at(-1)!.billingUnsettledStorageSec).toEqual({ v: 50, at: nowMs });
  });
});
