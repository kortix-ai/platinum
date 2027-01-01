// kortix-ai/platinum#3290. alert-cron ran its checks one at a time (postgres max: 1),
// so one slow query delayed every check after it and the run's deadline cancelled
// the tail: on prod 2026-11-12, 1 run in 10 cancelled up to 38 of 68 checks, the
// edge checks among them. A cancelled check read 0, its alert vanished for a run,
// and the next run paged it again. Nothing said the checks were blind.
//
// These pin the fix: a slow check delays only itself, a check that never got a
// slot is never sent, a check that did not answer keeps its last good value (so
// its alert neither vanishes nor re-pages), and alert_checks_blind names the
// blind checks and the slowest ones.
import { test, expect, describe } from 'bun:test';
import {
  settleChecks, slowestChecks, fillFromLastGood, nextLastGood, checksBlindAlert,
  evaluate, decideDeliveries, readConfig, type Metrics,
} from './alert-cron';

/** A postgres.js-shaped query: nothing runs until it is first awaited
 *  (then/catch/execute), like the real client. `ms: null` never answers. */
function lazyQuery(key: string, rows: unknown, ms: number | null, track: { started: string[]; active: number; peak: number }) {
  let p: Promise<unknown> | null = null;
  let cancel: () => void = () => {};
  const start = () => (p ??= new Promise((resolve, reject) => {
    track.started.push(key);
    track.active++; track.peak = Math.max(track.peak, track.active);
    const done = () => { track.active--; };
    const timer = ms === null ? null : setTimeout(() => { done(); resolve(rows); }, ms);
    cancel = () => { if (timer) clearTimeout(timer); done(); reject(new Error('canceling statement')); };
  }));
  const q: any = {
    execute() { start(); return q; },
    then(a: any, b: any) { return start().then(a, b); },
    catch(b: any) { return start().catch(b); },
    cancel() { cancel(); },
  };
  return q as Promise<unknown> & { cancel: () => unknown };
}
const tracker = () => ({ started: [] as string[], active: 0, peak: 0 });
/** The main suite's all-clear metrics (alert-cron.test.ts), plus the edge metrics. */
const ZERO = { stuckProvisioning: 0, stuckStopping: 0, silentHosts: 0, readyHosts: 0, unreachableReadyHosts: 0, queueBacklog: 0, queueStalled: 0,
  failedCommands: 0, fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, recurringFailure: 0, userFacingDenials: 0,
  fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, staleBackups: 0,
  edgeRoutesFromDb: 0, edgeRoutesDead: 0, edgePreviewFailing: 0 } as unknown as Metrics;

describe('settleChecks: one slow check delays only itself', () => {
  test('never more than `concurrency` queries in flight, in issue order', async () => {
    const t = tracker();
    const checks = Array.from({ length: 12 }, (_, i) => [`c${i}`, lazyQuery(`c${i}`, [{ n: i }], 5, t)] as [string, any]);
    const { settled } = await settleChecks(checks, Date.now() + 5_000, 4);
    expect(t.peak).toBe(4);
    expect(t.started).toEqual(checks.map(([k]) => k));
    expect(settled.every((s) => s.status === 'fulfilled')).toBe(true);
  });

  test('the #3290 shape: a check that never answers no longer blinds the checks after it', async () => {
    // One hung query first, then 30 quick ones, the edge checks last.
    const keys = ['billingUnsettledSec', ...Array.from({ length: 28 }, (_, i) => `k${i}`), 'edgeRoutesFromDb', 'edgePreviewFailing'];
    const build = (t: ReturnType<typeof tracker>) =>
      keys.map((k, i) => [k, lazyQuery(k, [{ n: 1 }], i === 0 ? null : 20, t)] as [string, any]);

    // Before: one at a time. Everything behind the hung query is lost.
    const before = await settleChecks(build(tracker()), Date.now() + 300, 1);
    const lostBefore = keys.filter((_, i) => before.settled[i].status === 'rejected');
    expect(lostBefore).toContain('edgeRoutesFromDb');
    expect(lostBefore.length).toBe(keys.length);

    // After: 4 at a time. Only the hung query is lost.
    const t = tracker();
    const after = await settleChecks(build(t), Date.now() + 300, 4);
    const lostAfter = keys.filter((_, i) => after.settled[i].status === 'rejected');
    expect(lostAfter).toEqual(['billingUnsettledSec']);
    expect(String((after.settled[0] as PromiseRejectedResult).reason?.message)).toContain('did not answer before the run');
  });

  test('a check still waiting for a slot at the deadline is never sent', async () => {
    const t = tracker();
    const checks = ['slow', 'waiting1', 'waiting2'].map((k) => [k, lazyQuery(k, [{ n: 1 }], k === 'slow' ? null : 1, t)] as [string, any]);
    const { settled } = await settleChecks(checks, Date.now() + 100, 1);
    expect(t.started).toEqual(['slow']);
    expect(String((settled[1] as PromiseRejectedResult).reason?.message)).toContain('never got a connection');
    expect(String((settled[2] as PromiseRejectedResult).reason?.message)).toContain('(not sent)');
  });

  test('a plain promise that rejects while waiting for a slot is never an unhandled rejection', async () => {
    // Bun treats an unhandled rejection as fatal: the run would die with zero alerts.
    // Handed over in the same tick, as gather() does; they reject 5 ms later, while
    // still queued behind a 60 ms check on the only slot.
    const later = (i: number) => new Promise((_, reject) => setTimeout(() => reject(new Error(`boom ${i}`)), 5));
    const t = tracker();
    const checks = [['slow', lazyQuery('slow', [{ n: 1 }], 60, t)],
      ...Array.from({ length: 5 }, (_, i) => [`p${i}`, later(i)])] as [string, any][];
    const { settled } = await settleChecks(checks, Date.now() + 1_000, 1);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', ...Array(5).fill('rejected')]);
  });

  test('records each check’s own time, and names the slowest', async () => {
    const t = tracker();
    const checks = [['a', lazyQuery('a', [{ n: 1 }], 120, t)], ['b', lazyQuery('b', [{ n: 1 }], 10, t)]] as [string, any][];
    const { ms } = await settleChecks(checks, Date.now() + 2_000, 2);
    expect(ms[0]).toBeGreaterThanOrEqual(100);
    expect(ms[1]).toBeLessThan(100);
    expect(slowestChecks({ a: 28_200, b: 8_240, c: 0, d: 410 }, 2)).toBe('a=28.2s b=8.2s');
  });
});

describe('a check that did not answer keeps its last good value', () => {
  const T = 1_000_000_000;
  const zero = () => ({ edgeRoutesFromDb: 0, fleetSlots: Number.POSITIVE_INFINITY, silentHosts: 0 } as unknown as Metrics);

  test('fresh values stand in; stale ones, detail strings and Infinity do not', () => {
    const m = zero();
    const filled = fillFromLastGood(m, ['edgeRoutesFromDb', 'silentHosts', 'cordonedDetail', 'fleetSlots'], {
      edgeRoutesFromDb: { v: 5, at: T - 60_000 },
      silentHosts: { v: 2, at: T - 16 * 60_000 },        // older than 15 min
    }, T);
    expect(filled).toEqual(['edgeRoutesFromDb']);
    expect(m.edgeRoutesFromDb).toBe(5);
    expect(m.silentHosts).toBe(0);
    expect(m.fleetSlots).toBe(Number.POSITIVE_INFINITY);
  });

  test('only checks that answered refresh the store; a failed check keeps its old entry', () => {
    const m = { ...zero(), edgeRoutesFromDb: 5, silentHosts: 1 } as Metrics;
    const next = nextLastGood(m, ['edgeRoutesFromDb'], { edgeRoutesFromDb: { v: 6, at: T - 1 } }, T);
    expect(next.edgeRoutesFromDb).toEqual({ v: 6, at: T - 1 });
    expect(next.silentHosts).toEqual({ v: 1, at: T });
    expect('fleetSlots' in next).toBe(false);
  });

  test('the 2026-11-12 14:18 → 14:22 re-page cannot happen: a cancelled check’s alert is held, not paged again', () => {
    const cfg = readConfig({});
    const metricsWith = (n: number) => ({ ...ZERO, edgeRoutesFromDb: n } as Metrics);
    // Run 1: 6 edges refuse the hint. Paged.
    const r1 = decideDeliveries(evaluate(metricsWith(6), cfg), {}, T);
    expect(r1.send.map((a) => a.key)).toContain('edge_routes_from_database');
    // Run 2: the check is cancelled. Its last good value stands in.
    const m2 = metricsWith(0);
    fillFromLastGood(m2, ['edgeRoutesFromDb'], { edgeRoutesFromDb: { v: 6, at: T } }, T + 120_000);
    const r2 = decideDeliveries(evaluate(m2, cfg), r1.next, T + 120_000);
    expect(r2.send.map((a) => a.key)).not.toContain('edge_routes_from_database');
    // Run 3: it answers again with the same 6. Still held: no second page.
    const r3 = decideDeliveries(evaluate(metricsWith(6), cfg), r2.next, T + 240_000);
    expect(r3.send.map((a) => a.key)).not.toContain('edge_routes_from_database');
    // Without the stand-in (the old behaviour) run 3 pages again.
    const old2 = decideDeliveries(evaluate(metricsWith(0), cfg), r1.next, T + 120_000);
    const old3 = decideDeliveries(evaluate(metricsWith(6), cfg), old2.next, T + 240_000);
    expect(old3.send.map((a) => a.key)).toContain('edge_routes_from_database');
  });
});

describe('alert_checks_blind', () => {
  const failed = ['billingUnsettledSec', 'edgeRoutesFromDb', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  test('quiet below the run threshold, and when nothing failed', () => {
    expect(checksBlindAlert(failed, 68, 1, '', [], 40_000, 4, 2)).toEqual([]);
    expect(checksBlindAlert([], 68, 9, '', [], 40_000, 4, 2)).toEqual([]);
  });

  test('names the blind checks, the slowest checks and the knobs', () => {
    const [a] = checksBlindAlert(failed, 68, 2, 'billingUnsettledSec=28.2s segmentInvariantBreaches=8.2s', ['edgeRoutesFromDb'], 40_000, 4, 2);
    expect(a.key).toBe('alert_checks_blind');
    expect(a.severity).toBe('warning');
    expect(a.count).toBe(10);
    expect(a.message).toContain('10 of 68 checks did not answer on 2 runs in a row');
    expect(a.message).toContain('billingUnsettledSec, edgeRoutesFromDb');
    expect(a.message).toContain('+2 more');
    expect(a.message).toContain('billingUnsettledSec=28.2s');
    expect(a.message).toContain('PT_ALERT_CHECK_CONCURRENCY');
  });
});
