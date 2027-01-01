// The two alert rules that watch the uptime sampler's own scan budget.
//
// WHY THEY EXIST. The sampler reads at most SAMPLE_CEILING candidates per cycle
// and then stops. Until this change the ONLY signal that it had stopped was a
// console.warn: no Prometheus metric, no alert rule, nothing recorded in the
// database. A fleet that outgrew one cycle's scan therefore settled part of
// itself late — and, before the cursor rotated, never — with no page and no
// dashboard anywhere.
//
// Both rules are pure functions of the gathered metrics, so they are tested
// here rather than against a database. The QUERIES that produce those metrics
// are covered in src/billingSamplerBudget.int.test.ts against real rows.
import { test, expect, describe } from 'bun:test';
import { readConfig, evaluate, type Metrics, type Config } from './alert-cron';

const cfg: Config = readConfig({});
const zero = {
  stuckProvisioning: 0, silentHosts: 0, readyHosts: 0, unreachableReadyHosts: 0, cpSamplerStaleSec: 0, queueBacklog: 0,
  failedCommands: 0, fullHosts: 0, ourDbConns: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0,
  diskCritical: 0, recurringFailure: 0, hostVmLoss: 0, userFacingDenials: 0,
  fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, staleBackups: 0, restorableDestroyed: 0,
  diskDaysToValve: Number.POSITIVE_INFINITY, cutoverUncoveredRows: 0, cutoverStraddling: 0,
  segmentInvariantBreaches: 0, writerFenceHits: 0, fenceMissing: 0,
  billingSampleCeilingPct: 0, billingUnsettledSec: 0, billingUnsettledComputeSec: 0, billingUnsettledStorageSec: 0,
} as unknown as Metrics;

const keys = (m: Partial<Metrics>) => evaluate({ ...zero, ...m } as Metrics, cfg).map((a) => a.key);
const only = (m: Partial<Metrics>, key: string) =>
  evaluate({ ...zero, ...m } as Metrics, cfg).filter((a) => a.key === key);

describe('billing_sample_ceiling', () => {
  test('a fleet inside its budget raises nothing', () => {
    expect(keys({ billingSampleCeilingPct: cfg.billingCeilingWarnPct - 1 })).not.toContain('billing_sample_ceiling');
  });

  test('warns with lead time before the cliff', () => {
    const a = only({ billingSampleCeilingPct: cfg.billingCeilingWarnPct }, 'billing_sample_ceiling');
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('warning');
  });

  test('pages once the cycle is actually stopping early', () => {
    const a = only({ billingSampleCeilingPct: cfg.billingCeilingCritPct }, 'billing_sample_ceiling');
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('critical');
    // The page must name the number an operator can go and look at, not just
    // describe a feeling. This is the counter that confirms the condition.
    expect(a[0].message).toContain('platinum_billing_sample_batch_stops_total');
  });

  test('exactly one alert per condition — warning and critical never both fire', () => {
    expect(only({ billingSampleCeilingPct: 400 }, 'billing_sample_ceiling')).toHaveLength(1);
  });
});

describe('billing_unsettled_age', () => {
  test('a freshly settled fleet raises nothing', () => {
    expect(keys({ billingUnsettledSec: 120 })).not.toContain('billing_unsettled_age');
  });

  test('warns once one cycle can no longer settle the oldest watermark in full', () => {
    // The warn threshold IS MAX_SAMPLE_SECS: past it a single cycle bills only
    // part of the interval, so the backlog compounds instead of clearing.
    expect(cfg.billingUnsettledWarnSec).toBe(900);
    const a = only({ billingUnsettledSec: 900 }, 'billing_unsettled_age');
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('warning');
  });

  test('pages when the backlog has been compounding for an hour', () => {
    const a = only({ billingUnsettledSec: 3600 }, 'billing_unsettled_age');
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('critical');
    // Must distinguish the two causes, because the remedies are different:
    // a sampler that is not running at all, versus one that cannot keep up.
    expect(a[0].message).toContain('platinum_billing_sample_cycles_total');
    expect(a[0].message).toContain('platinum_billing_sample_batch_stops_total');
  });

  test('the page carries the query that names the laggards', () => {
    const a = only({ billingUnsettledSec: 7200 }, 'billing_unsettled_age');
    expect(a[0].message).toContain('ORDER BY w.billed_through');
  });
});
