import { test, expect, describe } from 'bun:test';
import { readConfig, evaluate, decideDeliveries, ageHours, sizeDoublings, type Metrics } from './alert-cron';

// 2026-11-01: US logical replication stalled at 04:05 UTC. The US copy of
// billing.spend_gate_evaluated_at (written by the EU leader, replicated into the
// US app_config) froze, so the US alert-cron saw a spend heartbeat that aged by
// ~120 s on every 2-minute run. Its count was those raw seconds, so the re-notify
// gate read every run as WORSE and delivered it: spend_gate_stale@us-east paged
// 326 times in 11 h, each one a new Better Stack issue because the message embeds
// the seconds. vol_sweep_stale, which already counts in hours, was correctly held
// for the whole window. These tests replay that window.

const cfg = readConfig({});
const zero = {} as Metrics;
const TICK_MS = 120_000;

/** Drive evaluate → decideDeliveries over consecutive ticks; return how many
 *  times `key` was actually delivered. */
function pagesOver(ticks: number, metricsAt: (i: number) => Partial<Metrics>, key: string): number {
  let state: Record<string, { at: number; count: number; severity?: string }> = {};
  let pages = 0;
  for (let i = 0; i < ticks; i++) {
    const alerts = evaluate({ ...zero, ...metricsAt(i) } as Metrics, cfg).filter((a) => a.key === key);
    const r = decideDeliveries(alerts, state, 1_000_000 + i * TICK_MS);
    pages += r.send.length;
    state = r.next;
  }
  return pages;
}

describe('an alert whose number grows by itself pages hourly, not every tick', () => {
  test('replay of 2026-11-01: spend_gate_stale from 1008 s to 40114 s stale', () => {
    // 04:22 → 15:14 UTC is 326 two-minute ticks; the stall added ~120 s per tick.
    const ticks = 326;
    const pages = pagesOver(ticks, (i) => ({ spendGateStaleSec: 1008 + i * 120 }), 'spend_gate_stale');
    // ~11 h of stall: one first page, then at most one per hour (growth or reminder).
    expect(pages).toBeGreaterThanOrEqual(1);
    expect(pages).toBeLessThanOrEqual(12);
  });

  test('the first sighting still pages immediately, at its threshold', () => {
    const fired = evaluate({ ...zero, spendGateStaleSec: cfg.spendGateStaleSec } as Metrics, cfg)
      .filter((a) => a.key === 'spend_gate_stale');
    expect(fired).toHaveLength(1);
    expect(decideDeliveries(fired, {}, 0).send).toHaveLength(1);
    // The page still carries the exact age for the human reading it.
    expect(fired[0].message).toContain(`${cfg.spendGateStaleSec}s ago`);
  });

  test('billing_unsettled_age growing every tick pages hourly, and the critical still escalates', () => {
    const pages = pagesOver(90, (i) => ({ billingUnsettledSec: 900 + i * 120 }), 'billing_unsettled_age');
    // 3 h of growth across warn → critical: first page, the escalation, then hourly.
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(pages).toBeLessThanOrEqual(5);
  });

  test('wal_slot_inactive climbing a minute per minute pages hourly', () => {
    const pages = pagesOver(90, (i) => ({ walSlotInactiveMin: 10 + i * 2 }), 'wal_slot_inactive');
    expect(pages).toBeGreaterThanOrEqual(2); // warning, then the critical at 60 min
    expect(pages).toBeLessThanOrEqual(5);
  });

  test('wal_slot_retention re-pages when retained WAL doubles, not on every 64 MB', () => {
    // 2048 MB → ~7.7 GB at 64 MB per tick over 3 h: the warning, the doubling at
    // 4 GB, the critical at 5 GB, and the hourly reminders. Raw MB paged all 90.
    const pages = pagesOver(90, (i) => ({ walSlotRetainedMb: 2048 + i * 64 }), 'wal_slot_retention');
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(pages).toBeLessThanOrEqual(6);
  });

  test('the buckets', () => {
    expect([0, 899, 3599, 3600, 7199, 40114].map(ageHours)).toEqual([0, 0, 0, 1, 1, 11]);
    expect(ageHours(-5)).toBe(0);
    expect([0, 1, 2047, 2048, 4096, 5120].map(sizeDoublings)).toEqual([0, 0, 10, 11, 12, 12]);
  });
});
