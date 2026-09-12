// Reconciliation: does the aggregator's total actually equal what Platinum
// committed, for one organization, meter and UTC period.
//
// This is the only thing that proves the integration works. Transport
// acceptance proves nothing: verified against the pinned release, an event
// whose value cannot be parsed is accepted with a 204 and then silently dropped
// during aggregation, so it never appears in a meter total and nothing but a
// comparison would notice.
//
// Prices, wallets and the credit ledger are native billing's to reconcile.
// Nothing here reads or reports money, and nothing here writes to any customer
// total.

import { sql } from 'drizzle-orm';
import { usageWindow } from '../usageSource';
import { exportSubject, type UsageMeter } from './contract';

/** Parity is not a boolean.
 *
 *  `gap`     — capture was deliberately skipped somewhere in this period, so
 *              the period was never fully observed. It is reported as a gap
 *              even when the numbers happen to agree, because agreement over
 *              an unobserved interval is a coincidence, not evidence.
 *  `pending` — usage is captured but not yet delivered, or delivered but not
 *              yet visible. Not a discrepancy; just not settled.
 *  `match` / `mismatch` — the real comparison, only meaningful once neither of
 *              the above applies. */
export type ParityStatus = 'match' | 'mismatch' | 'gap' | 'pending';

export type PeriodParity = {
  orgId: string;
  meter: UsageMeter;
  periodStart: string;
  periodEnd: string;
  /** What native accounting committed. */
  nativeQuantity: number;
  /** What capture recorded (delivered + undelivered). */
  capturedQuantity: number;
  /** What capture deliberately skipped. */
  shedQuantity: number;
  /** What the aggregator reports. */
  remoteQuantity: number;
  undelivered: number;
  quarantined: number;
  status: ParityStatus;
  /** Present when the aggregator disagrees. */
  missingIds?: string[];
};

/** How far behind "now" a period must be before its numbers are compared.
 *
 * Ingest acceptance and query visibility are not the same event: the pipeline
 * runs through a log and a sink before an aggregate exists. Comparing a window
 * that is still filling would report lag as loss. */
export const VISIBILITY_WATERMARK_MS = 120_000;

export function periodIsSettled(periodEnd: string, now: number, watermarkMs = VISIBILITY_WATERMARK_MS): boolean {
  return new Date(periodEnd).getTime() + watermarkMs <= now;
}

/** Sum the aggregator's windows that actually belong to this period.
 *
 * The response's own `from`/`to` are ignored on purpose. The documented API says
 * both bounds are inclusive; measured against the pinned release an event
 * stamped exactly on `to` lands in the NEXT window, not this one. Rather than
 * depend on either reading, every row is filtered by its own `windowStart`
 * against a half-open period. That is correct under both behaviours and stays
 * correct if a future release changes its mind. */
export function sumWindows(rows: Array<{ windowStart: string; value: number }>, periodStart: string, periodEnd: string): number {
  const from = new Date(periodStart).getTime();
  const to = new Date(periodEnd).getTime();
  let total = 0;
  for (const r of rows) {
    const w = new Date(r.windowStart).getTime();
    if (w >= from && w < to) total += Number(r.value) || 0;
  }
  return total;
}

export type WindowSize = 'MINUTE' | 'HOUR' | 'DAY';

/** The aggregator's window must never be COARSER than the period being
 *  compared.
 *
 * Every returned window is attributed by its own `windowStart` against a
 * half-open period, which is what keeps the boundary safe -- and it is also
 * what makes a coarse window vanish entirely. Asked for DAY windows over the
 * hour 04:00-05:00, the aggregator answers with one window starting at 00:00,
 * `windowStart >= periodStart` is false, and the period sums to ZERO. Measured:
 * an hour whose native, captured and aggregated totals were all 119 220
 * reported as a mismatch with a remote of 0, and it would have done so for
 * every hour, for ever -- a reconciler that reports total disagreement about a
 * pipeline that is working perfectly.
 *
 * DAY was correct for the only caller the reader originally had, which compared
 * whole months. The sweep compares hours. So the size travels with the period
 * instead of being fixed by the transport. */
export function windowSizeFor(periodStart: string, periodEnd: string): WindowSize {
  const ms = new Date(periodEnd).getTime() - new Date(periodStart).getTime();
  if (ms <= 60_000) return 'MINUTE';
  if (ms <= 3600_000) return 'HOUR';
  return 'DAY';
}

export type RemoteReader = (args: {
  meterSlug: string; subject: string; from: string; to: string; windowSize?: WindowSize;
}) => Promise<Array<{ windowStart: string; value: number }>>;

/** Read the aggregator over HTTP, summed client-side by window start. */
export function httpRemoteReader(endpoint: string, token: string | null, doFetch: typeof fetch = fetch): RemoteReader {
  return async ({ meterSlug, subject, from, to, windowSize }) => {
    const u = new URL(`${endpoint.replace(/\/$/, '')}/api/v1/meters/${encodeURIComponent(meterSlug)}/query`);
    u.searchParams.set('from', from);
    u.searchParams.set('to', to);
    u.searchParams.set('windowSize', windowSize ?? windowSizeFor(from, to));
    u.searchParams.set('windowTimeZone', 'UTC');
    u.searchParams.set('subject', subject);
    const res = await doFetch(u.toString(), { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error(`meter query failed: ${res.status}`);
    const body: any = await res.json();
    return (body?.data ?? []).map((d: any) => ({ windowStart: d.windowStart, value: Number(d.value) || 0 }));
  };
}

export type ReconcileDeps = {
  db: { execute: (q: any) => Promise<any> };
  remote: RemoteReader;
  meterSlug: (meter: UsageMeter) => string;
  environment: string;
  now: () => number;
  /** How far behind now a period must be before it is compared. Defaults to
   *  VISIBILITY_WATERMARK_MS; the scheduler passes the operator's configured
   *  settlement delay so the sweep and the per-period verdict cannot disagree
   *  about what "settled" means. */
  watermarkMs?: number;
};

/** Compare one (organization, meter, period).
 *
 * Native truth comes from the shared canonical union, never from a raw table.
 * The union already excludes the receipt rows that also have a raw row, so the
 * two representations of one settlement cannot both be counted. */
export async function reconcilePeriod(deps: ReconcileDeps, orgId: string, meter: UsageMeter,
  periodStart: string, periodEnd: string): Promise<PeriodParity> {

  // The canonical union already bounds itself to the window it was built with,
  // so the caller must not re-apply a `ts` predicate: `usageWindow` is the seam
  // that decides which representation answers for that interval, and a second
  // predicate on the outside would silently disagree with it.
  const [nativeRow]: any = await deps.db.execute(sql`
    SELECT COALESCE(SUM(quantity), 0)::bigint AS q
      FROM ${usageWindow(Date.parse(periodStart), Date.parse(periodEnd))} u
     WHERE u.org_id = ${orgId} AND u.event_type = 'sandbox.requests'`) as any[];

  // Outbox PLUS the rollup retention folded old delivered rows into. Reading
  // the table alone would make every pruned period report a mismatch against
  // its own history -- retention manufacturing the discrepancy reconciliation
  // exists to find. The two can never overlap: a row is inserted into the
  // rollup by the same statement that deletes it from the outbox.
  const [capturedRow]: any = await deps.db.execute(sql`
    SELECT COALESCE(SUM(quantity), 0)::bigint AS q,
           COALESCE(SUM(quantity) FILTER (WHERE state <> 'delivered'), 0)::bigint AS undelivered,
           COUNT(*) FILTER (WHERE state = 'quarantined')::bigint AS quarantined
      FROM billing_usage_outbox
     WHERE org_id = ${orgId} AND meter = ${meter}
       AND usage_ts >= ${periodStart}::timestamptz AND usage_ts < ${periodEnd}::timestamptz`) as any[];

  const [rollupRow]: any = await deps.db.execute(sql`
    SELECT COALESCE(SUM(delivered_quantity), 0)::bigint AS q
      FROM billing_usage_export_rollup
     WHERE org_id = ${orgId} AND meter = ${meter}
       AND usage_ts >= ${periodStart}::timestamptz AND usage_ts < ${periodEnd}::timestamptz`) as any[];

  const [gapRow]: any = await deps.db.execute(sql`
    SELECT COALESCE(SUM(shed_quantity), 0)::bigint AS q FROM billing_usage_export_gaps
     WHERE org_id = ${orgId} AND meter = ${meter}
       AND usage_ts >= ${periodStart}::timestamptz AND usage_ts < ${periodEnd}::timestamptz`) as any[];

  const rows = await deps.remote({
    meterSlug: deps.meterSlug(meter),
    subject: exportSubject(deps.environment, orgId),
    from: periodStart, to: periodEnd,
    windowSize: windowSizeFor(periodStart, periodEnd),
  });

  const nativeQuantity = Number(nativeRow?.q ?? 0);
  const capturedQuantity = Number(capturedRow?.q ?? 0) + Number(rollupRow?.q ?? 0);
  const undelivered = Number(capturedRow?.undelivered ?? 0);
  const quarantined = Number(capturedRow?.quarantined ?? 0);
  const shedQuantity = Number(gapRow?.q ?? 0);
  const remoteQuantity = sumWindows(rows, periodStart, periodEnd);

  const status: ParityStatus =
    // An unobserved interval is a gap first and always. Checked before the
    // numbers, so a period can never be reported as matching on the strength of
    // usage that was never captured.
    shedQuantity > 0 ? 'gap'
    : !periodIsSettled(periodEnd, deps.now(), deps.watermarkMs ?? VISIBILITY_WATERMARK_MS) ? 'pending'
    : undelivered > 0 ? 'pending'
    : nativeQuantity === capturedQuantity && capturedQuantity === remoteQuantity ? 'match'
    : 'mismatch';

  const parity: PeriodParity = { orgId, meter, periodStart, periodEnd, nativeQuantity,
    capturedQuantity, shedQuantity, remoteQuantity, undelivered, quarantined, status };

  if (status === 'mismatch') parity.missingIds = await missingEventIds(deps, orgId, meter, periodStart, periodEnd);
  return parity;
}

/** Which delivered rows the aggregator cannot account for. Bounded so a large
 *  discrepancy reports a sample rather than a dump. */
async function missingEventIds(deps: ReconcileDeps, orgId: string, meter: UsageMeter,
  periodStart: string, periodEnd: string): Promise<string[]> {
  const rows: any = await deps.db.execute(sql`SELECT id FROM billing_usage_outbox
     WHERE org_id = ${orgId} AND meter = ${meter} AND state = 'delivered'
       AND usage_ts >= ${periodStart}::timestamptz AND usage_ts < ${periodEnd}::timestamptz
     ORDER BY usage_ts LIMIT 50`);
  return (rows as any[]).map(r => r.id);
}

/** Organizations with any native request usage in the period. Drives a sweep. */
export async function orgsWithUsage(deps: ReconcileDeps, periodStart: string, periodEnd: string): Promise<string[]> {
  const rows: any = await deps.db.execute(sql`
    SELECT DISTINCT u.org_id
      FROM ${usageWindow(Date.parse(periodStart), Date.parse(periodEnd))} u
     WHERE u.event_type = 'sandbox.requests'`);
  return (rows as any[]).map(r => r.org_id);
}

export type ParityReport = {
  periodStart: string; periodEnd: string;
  periods: PeriodParity[];
  totals: Record<ParityStatus, number>;
};

/** Sweep every organization with usage in the period.
 *
 * The counts are reported side by side on purpose. A parity percentage computed
 * over only the periods that could be compared would be a flattering number;
 * gap and pending have to be visible next to it. */
export async function reconcileAll(deps: ReconcileDeps, meter: UsageMeter,
  periodStart: string, periodEnd: string): Promise<ParityReport> {
  const orgs = await orgsWithUsage(deps, periodStart, periodEnd);
  const periods: PeriodParity[] = [];
  for (const orgId of orgs) periods.push(await reconcilePeriod(deps, orgId, meter, periodStart, periodEnd));
  const totals: Record<ParityStatus, number> = { match: 0, mismatch: 0, gap: 0, pending: 0 };
  for (const p of periods) totals[p.status]++;
  return { periodStart, periodEnd, periods, totals };
}
