// Runners as compute: the free monthly allowance of API runner VMs.
//
// Each org gets config.ts apiRunnerFreeMinutes (runners.api_free_minutes,
// 3000 by default) 2-vCPU runner minutes per calendar month (UTC). Usage is
// billed as it always is (the sampler bills an API runner VM like any
// sandbox); this gives back what was actually charged for it. On each
// region's leader (maintenance.ts 'api-allowance'), for every org with an API
// runner VM alive this month in this region:
//
//   debited  what this region's runner-tagged sandboxes (metadata runner=api)
//            were charged for the month: the 'usage' ledger rows of their
//            uptime settlements (billingFinalize.ts usageIdempotencyKey,
//            'flush:<sandbox>:...'), filed under the month they bill
//            (metadata.period). Only money that left the wallet counts, so
//            usage metered while debits were off for the org (enforcement
//            off, out of scope, internal) is never credited, including the
//            part of a month before enforcement was turned on;
//   cap      what that many 2-vCPU minutes cost at the live prices (labels.ts
//            minuteMicros, the runner catalog's own price);
//   owed     what this region's debits are still owed, but never more than
//            the room left under the cap after every region's credits:
//            min(debited - credited here, cap - credited in all regions).
//
// Each region credits its own sandboxes' debits (the sandbox rows live in the
// region's database), and every region's credits count against one cap, under
// one per-org-month advisory lock on the global database. An org with runners
// in two regions is credited the sum of both regions' debits, up to the cap.
//
// What is owed is credited as one 'grant' ledger row (credits.ts
// applyCreditAdjustment; never cash, so it never counts toward a paid tier)
// keyed runner-allowance:<org>:<YYYY-MM>:<region>:<credited here after it>: a
// replay, or a second leader, writes nothing. A credit is never taken back,
// so the month's credit only grows, and stops at the cap. Small amounts wait
// for the next pass (MIN_CREDIT_MICROS) unless they fill the cap.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { PT_HOME_REGION, PT_REGION } from '../cpRegion';
import { apiRunnerFreeMinutes } from '../config';
import { applyCreditAdjustment } from '../credits';
import { quotedPrices } from '../billingFinalize';
import { minuteMicros, sizeFor } from './labels';
import { API_RUNNER_KEY, API_RUNNER_VALUE } from './apiRunners';

/** Credits smaller than this (1 cent) wait for the next pass, unless they fill the cap. */
export const MIN_CREDIT_MICROS = 10_000;

/**
 * The region this control plane credits for, in the ledger keys. Unset
 * PT_REGION is the home region (cpRegion.ts), so a single-region deployment
 * that later names its home region keeps the same keys.
 */
export const ALLOWANCE_REGION = PT_REGION || PT_HOME_REGION;

export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const monthStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonthStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const keyPrefix = (orgId: string, month: string) => `runner-allowance:${orgId}:${month}:`;
const regionKeyPrefix = (orgId: string, month: string, region: string) => `${keyPrefix(orgId, month)}${region}:`;

/** µ$ the org's monthly allowance is worth now: its free minutes of a 2-vCPU runner at the live prices. */
export function allowanceCapMicros(orgId: string): number {
  const minutes = apiRunnerFreeMinutes(orgId);
  if (!(minutes > 0)) return 0;
  return Math.floor(minutes * minuteMicros(sizeFor(2), quotedPrices()).total);
}

/**
 * The org's API runner sandboxes in this region that can have billed the
 * month containing `now`, deleted ones included. A VM lives at most a day
 * (the TTL's maximum, apiAbuse.ts), so one created two days before the month
 * began is the oldest that can have used it.
 */
const runnerSandboxIds = (orgId: string, now: number) => sql`
  SELECT s.id FROM sandboxes s
   WHERE s.org_id = ${orgId} AND s.metadata->>${API_RUNNER_KEY} = ${API_RUNNER_VALUE}
     AND s.created_at >= ${new Date(monthStart(now) - 2 * 86_400_000).toISOString()}::timestamptz
     AND s.created_at < ${new Date(nextMonthStart(now)).toISOString()}::timestamptz`;

/**
 * µ$ this region's API runner VMs of the org were actually charged for the
 * month containing `now`, filed under that month (credit_ledger type 'usage'):
 * - their final settlements, keys 'flush:<sandbox>:...', by metadata.sandboxId;
 * - their share of the sampler's per-cycle org debits, keys 'cycle:...': the
 *   sampler records each runner VM's µ$ on the debit (metadata.runnerMicros,
 *   billing.ts runnerShare), never more than that debit's own amount.
 * Read on `db`: in a region, credit_ledger is the replicated copy, so a debit
 * not replicated yet is counted on a later pass, never twice.
 */
export async function apiRunnerDebitedMicros(orgId: string, now = Date.now()): Promise<number> {
  const start = new Date(monthStart(now)).toISOString();
  const [r] = await db.execute(sql`
    SELECT (
      (SELECT COALESCE(SUM(-l.amount_micros), 0)
         FROM credit_ledger l
        WHERE l.org_id = ${orgId} AND l.type = 'usage'
          AND l.created_at >= ${start}::timestamptz
          AND l.idempotency_key LIKE 'flush:%'
          AND l.metadata->>'period' = ${start}
          AND l.metadata->>'sandboxId' IN (${runnerSandboxIds(orgId, now)}))
      +
      (SELECT COALESCE(SUM(LEAST(-l.amount_micros, share.micros)), 0)
         FROM credit_ledger l
         CROSS JOIN LATERAL (
           SELECT COALESCE(SUM(e.value::bigint), 0) AS micros
             FROM jsonb_each_text(l.metadata->'runnerMicros') e
            WHERE e.key IN (${runnerSandboxIds(orgId, now)})) share
        WHERE l.org_id = ${orgId} AND l.type = 'usage'
          AND l.created_at >= ${start}::timestamptz
          AND l.idempotency_key LIKE 'cycle:%'
          AND l.metadata->>'period' = ${start}
          AND l.metadata ? 'runnerMicros')
    )::float8 AS micros`) as unknown as Array<{ micros: number }>;
  return Math.max(0, Math.floor(Number(r?.micros ?? 0)));
}

/** µ$ the month's allowance rows have credited the org: in every region, and in `region`. */
export async function allowanceCreditedMicros(
  orgId: string, month: string, region = ALLOWANCE_REGION, ex: { execute: (q: any) => Promise<any> } = dbGlobal,
): Promise<{ all: number; here: number }> {
  const [r] = await ex.execute(sql`
    SELECT COALESCE(SUM(amount_micros), 0)::float8 AS all_micros,
           COALESCE(SUM(amount_micros) FILTER (WHERE idempotency_key LIKE ${regionKeyPrefix(orgId, month, region) + '%'}), 0)::float8 AS here_micros
      FROM credit_ledger
     WHERE org_id = ${orgId} AND type = 'grant' AND idempotency_key LIKE ${keyPrefix(orgId, month) + '%'}`) as Array<{ all_micros: number; here_micros: number }>;
  return { all: Number(r?.all_micros ?? 0), here: Number(r?.here_micros ?? 0) };
}

export type AllowanceResult = {
  orgId: string;
  /** µ$ this region's API runner VMs were charged in the month. */
  debited: number;
  cap: number;
  /** µ$ credited for the month in every region, after this pass. */
  credited: number;
  /** µ$ credited for the month against this region's debits, after this pass. */
  creditedHere: number;
  /** µ$ this pass credited. */
  granted: number;
  skipped?: string;
};

/** Bring one org's credit for this region's API runner debits in the month containing `now` up to date. */
export async function creditAllowance(orgId: string, now = Date.now(), region = ALLOWANCE_REGION): Promise<AllowanceResult> {
  const cap = allowanceCapMicros(orgId);
  const out: AllowanceResult = { orgId, debited: 0, cap, credited: 0, creditedHere: 0, granted: 0 };
  if (cap <= 0) return { ...out, skipped: 'no free minutes' };
  const month = monthKey(now);
  out.debited = await apiRunnerDebitedMicros(orgId, now);
  await dbGlobal.transaction(async (tx) => {
    // One lock per org and month, whatever the region: every region's credits share the cap.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${keyPrefix(orgId, month)}, 0))`);
    const credited = await allowanceCreditedMicros(orgId, month, region, tx);
    out.credited = credited.all; out.creditedHere = credited.here;
    const room = cap - credited.all;
    const owed = Math.min(out.debited - credited.here, room);
    if (owed <= 0 || (owed < MIN_CREDIT_MICROS && owed < room)) return;
    const res = await applyCreditAdjustment({
      orgId, amountMicros: owed, type: 'grant', tx,
      idempotencyKey: `${regionKeyPrefix(orgId, month, region)}${credited.here + owed}`,
      description: `Free runner minutes (${month})`,
      actorType: 'system',
      metadata: { runnerAllowance: true, month, region, debitedMicros: out.debited, capMicros: cap, freeMinutes: apiRunnerFreeMinutes(orgId) },
    });
    if (res.applied) { out.granted = owed; out.credited += owed; out.creditedHere += owed; }
  });
  return out;
}

/**
 * Orgs with an API runner VM alive at some point in the month containing
 * `now`, deleted ones included (same window as runnerSandboxIds).
 */
export async function allowanceOrgs(now = Date.now()): Promise<string[]> {
  const start = monthStart(now);
  const rows = await db.execute(sql`
    SELECT DISTINCT s.org_id FROM sandboxes s
     WHERE s.metadata->>${API_RUNNER_KEY} = ${API_RUNNER_VALUE}
       AND s.created_at >= ${new Date(start - 2 * 86_400_000).toISOString()}::timestamptz
       AND s.created_at < ${new Date(nextMonthStart(now)).toISOString()}::timestamptz
       AND (s.deleted_at IS NULL OR s.deleted_at >= ${new Date(start).toISOString()}::timestamptz)`) as unknown as Array<{ org_id: string }>;
  return rows.map((r) => r.org_id);
}

/**
 * One pass over every such org, for this month and, on a month's first day,
 * the month before (its last minutes were billed after its last pass). A
 * failure on one org never stops the rest.
 */
export async function allowancePass(now = Date.now()): Promise<{ orgs: number; granted_micros: number; failed: number }> {
  let granted = 0, failed = 0, orgs = 0;
  const when = [now];
  if (now - monthStart(now) < 86_400_000) when.push(monthStart(now) - 1);
  for (const at of when) {
    const ids = await allowanceOrgs(at);
    orgs += ids.length;
    for (const orgId of ids) {
      try { granted += (await creditAllowance(orgId, at)).granted; }
      catch (e: any) { failed++; console.warn(`[runners] allowance for ${orgId} (${monthKey(at)}) failed: ${e?.message ?? e}`); }
    }
  }
  return { orgs, granted_micros: granted, failed };
}
