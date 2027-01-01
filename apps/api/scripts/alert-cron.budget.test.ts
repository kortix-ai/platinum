import { test, expect } from 'bun:test';
import { gather, withinBudget, type Config } from './alert-cron';

// Prod 2026-10-28: the billing-segment checks scanned all 6.4M rows (6 GB) of
// billing_usage_segments on a single connection; the run never finished inside
// TimeoutStartSec=60 and every alert in the file was silenced (78 consecutive
// 'timeout' failures). One slow check must cost only itself.

const cfg: Config = {
  stuckProvisioningMin: 3, stuckStoppingMin: 2, hostSilentMin: 3, queueBacklogMin: 2,
  failedWindowMin: 5, failedCountThreshold: 5, diskFullPct: 90, recurringFailureCount: 20,
  denialWindowMin: 10, denialCountThreshold: 1,
  ramAllocRatio: 0.8, boxCpu: 16, boxRamMb: 65536, boxDiskGb: 100, guestDiskFullPct: 95, guestDiskFullMin: 10, fleetSlotsWarn: 12, fleetSlotsCrit: 4, fleetBreachTicks: 3, fleetCheckEnabled: true, runnerWebhookSilentCheckEnabled: true, webhookUrl: '',
  volApi: { windowMin: 10, s3ErrPct: 5, s3MinRequests: 20, s3P95Ms: 2000, s3MinLatency: 20, sfsFailPct: 5, sfsBusyPct: 10, sfsMinCalls: 20 },
  sharedfsKvCommitMs: 100, sharedfsKvGrvMs: 50,
  buildWindowMin: 30, buildFailThreshold: 1,
  billingCeilingWarnPct: 80, billingCeilingCritPct: 100,
  billingUnsettledWarnSec: 900,
  dbConnLeakAt: 34, dbVcpus: {}, billingUnsettledCritSec: 3600,
  spendGateStaleSec: 900,
  usageExportLagSec: 6 * 3600, usageExportNoRetentionDays: 30, usageExportDedupHours: 768,
  volUnflushedMin: 15, volMergeBacklogMin: 30, volSweepStaleHours: 36,
  volSaveErrorMin: 15, volSaveStalledMin: 10, volSaveStalledBytes: 1048576, guestUnreachableCheckEnabled: true,
};

/** A postgres.js stand-in: every query answers [{ n: 1 }] except those whose text
 *  matches `hang`, which never answer until cancelled. */
function fakeSql(hang: (q: string) => boolean) {
  const queries: string[] = [];
  let cancelled = 0;
  const fn: any = (strings: TemplateStringsArray, ..._v: any[]) => {
    if (!Array.isArray((strings as any)?.raw)) return { __fragment: strings } as any;
    const q = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push(q);
    if (!hang(q)) return Promise.resolve([{ n: 1 }]);
    const p: any = new Promise(() => {});
    p.cancel = () => { cancelled++; };
    return p;
  };
  fn.queries = queries;
  fn.cancelled = () => cancelled;
  return fn;
}

const isStraddling = (q: string) => q.includes('FROM billing_usage_segments g, b') && q.includes('settle_count > 1');

test('a check that never answers is cancelled at the deadline and costs only itself', async () => {
  const sql = fakeSql(isStraddling);
  const t0 = Date.now();
  const g = await gather(sql, cfg, 50);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(g.failed).toEqual(['cutoverStraddling']);
  expect(sql.cancelled()).toBe(1);
  // Every other check still reported its value.
  expect(g.metrics.silentHosts).toBe(1);
  expect(g.metrics.queueBacklog).toBe(1);
  expect(g.metrics.segmentInvariantBreaches).toBe(1);
});

test('withinBudget passes a timely answer through and leaves it uncancelled', async () => {
  let cancelled = false;
  const q: any = Promise.resolve([{ n: 7 }]);
  q.cancel = () => { cancelled = true; };
  expect(await withinBudget(q, Date.now() + 1000, 'x')).toEqual([{ n: 7 }]);
  expect(cancelled).toBe(false);
});

test('the billing-segment checks read only open or recently closed segments', async () => {
  const sql = fakeSql(() => false);
  await gather(sql, cfg, 1000);
  const straddling = sql.queries.filter(isStraddling);
  expect(straddling).toHaveLength(1);
  expect(straddling[0]).toContain("(g.ended_at IS NULL OR g.ended_at > now() - interval '1 hour')");
  const invariants = sql.queries.filter((q: string) => q.includes('ended_at <> settled_through'));
  expect(invariants).toHaveLength(1);
  // The full-table counts are bounded: the closed-in-the-hour check, and one read
  // of open or recently closed segments that answers the two invariants over
  // them (count(*) FILTER each). The open-duplicates count reads only open rows,
  // and only when billing_usage_segments_open_res_uniq cannot vouch for them.
  expect(invariants[0].match(/now\(\) - interval '1 hour'/g)?.length).toBe(2);
  expect(invariants[0].match(/count\(\*\) FILTER \(WHERE/g)?.length).toBe(2);
  expect(invariants[0]).toContain("to_regclass('billing_usage_segments_open_res_uniq')");
});
