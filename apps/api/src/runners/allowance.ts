// Runners as compute: the free monthly allowance of API runner VMs.
//
// Each org gets config.ts apiRunnerFreeMinutes (runners.api_free_minutes,
// 3000 by default) 2-vCPU runner minutes per calendar month (UTC). Usage is
// billed as it always is (the sampler bills an API runner VM like any
// sandbox); this gives it back. On the region leader (maintenance.ts
// 'api-allowance'), for every org with an API runner VM alive this month:
//
//   used    the month's usage of its runner-tagged sandboxes (metadata
//           runner=api), cpu + memory + disk, read exactly as invoices and
//           spend limits read it (usageSource.ts usagePeriod);
//   cap     what that many 2-vCPU minutes cost at the live prices (labels.ts
//           minuteMicros, the runner catalog's own price);
//   owed    min(used, cap), less what this month's allowance rows already
//           credited.
//
// Only an org whose usage is debited (billingFinalize.ts debitEnabledFor:
// enforcement on and in scope, not internal) is credited: crediting usage
// nobody was charged for would be free money.
//
// What is owed is credited as one 'grant' ledger row (credits.ts
// applyCreditAdjustment; never cash, so it never counts toward a paid tier)
// keyed runner-allowance:<org>:<YYYY-MM>:<total credited after it>, under a
// per-org-month advisory lock: a replay, or a second leader, writes nothing.
// A credit is never taken back, so the month's credit only grows, and stops
// at the cap. Small amounts wait for the next pass (MIN_CREDIT_MICROS) unless
// they reach the cap.
//
// An org running API runners in two regions in one month is credited against
// each region's usage alone, capped by the shared ledger total: never more
// than the cap, possibly less than the two regions' sum (not verified on a
// multi-region deployment).

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { apiRunnerFreeMinutes } from '../config';
import { applyCreditAdjustment } from '../credits';
import { debitEnabledFor, quotedPrices } from '../billingFinalize';
import { usageMicros, usagePeriod } from '../usageSource';
import { minuteMicros, sizeFor } from './labels';
import { API_RUNNER_KEY, API_RUNNER_VALUE } from './apiRunners';

/** Credits smaller than this (1 cent) wait for the next pass, unless they reach the cap. */
export const MIN_CREDIT_MICROS = 10_000;

export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const monthStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonthStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const keyPrefix = (orgId: string, month: string) => `runner-allowance:${orgId}:${month}:`;

/** µ$ the org's monthly allowance is worth now: its free minutes of a 2-vCPU runner at the live prices. */
export function allowanceCapMicros(orgId: string): number {
  const minutes = apiRunnerFreeMinutes(orgId);
  if (!(minutes > 0)) return 0;
  return Math.floor(minutes * minuteMicros(sizeFor(2), quotedPrices()).total);
}

/** µ$ of usage the org's API runner VMs accrued in the month containing `now` (this region's). */
export async function apiRunnerUsageMicros(orgId: string, now = Date.now()): Promise<number> {
  const start = monthStart(now);
  const [r] = await db.execute(sql`
    SELECT COALESCE(SUM(${usageMicros('u')}), 0)::float8 AS micros
      FROM ${usagePeriod(start, orgId)} u
      JOIN sandboxes s ON s.id = u.sandbox_id AND s.org_id = u.org_id
     WHERE u.org_id = ${orgId} AND u.event_type = 'sandbox.uptime'
       AND s.metadata->>${API_RUNNER_KEY} = ${API_RUNNER_VALUE}`) as unknown as Array<{ micros: number }>;
  return Math.floor(Number(r?.micros ?? 0));
}

/** µ$ this month's allowance rows have credited the org. */
export async function allowanceCreditedMicros(orgId: string, month: string, ex: { execute: (q: any) => Promise<any> } = dbGlobal): Promise<number> {
  const [r] = await ex.execute(sql`
    SELECT COALESCE(SUM(amount_micros), 0)::float8 AS micros FROM credit_ledger
     WHERE org_id = ${orgId} AND type = 'grant' AND idempotency_key LIKE ${keyPrefix(orgId, month) + '%'}`) as Array<{ micros: number }>;
  return Number(r?.micros ?? 0);
}

export type AllowanceResult = { orgId: string; used: number; cap: number; credited: number; granted: number; skipped?: string };

let debited: (orgId: string) => Promise<boolean> = (orgId) => debitEnabledFor(orgId);
/** Tests: whether an org's usage is debited (null restores billing's own answer). */
export const setAllowanceDebited = (fn: ((orgId: string) => Promise<boolean>) | null) => { debited = fn ?? ((orgId) => debitEnabledFor(orgId)); };

/** Bring one org's allowance credit for the month containing `now` up to date. */
export async function creditAllowance(orgId: string, now = Date.now()): Promise<AllowanceResult> {
  const cap = allowanceCapMicros(orgId);
  const out: AllowanceResult = { orgId, used: 0, cap, credited: 0, granted: 0 };
  if (cap <= 0) return { ...out, skipped: 'no free minutes' };
  if (!await debited(orgId)) return { ...out, skipped: 'usage not debited' };
  const month = monthKey(now);
  out.used = await apiRunnerUsageMicros(orgId, now);
  const target = Math.min(out.used, cap);
  await dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${keyPrefix(orgId, month)}, 0))`);
    out.credited = await allowanceCreditedMicros(orgId, month, tx);
    const owed = target - out.credited;
    if (owed <= 0 || (owed < MIN_CREDIT_MICROS && target < cap)) return;
    const res = await applyCreditAdjustment({
      orgId, amountMicros: owed, type: 'grant', tx,
      idempotencyKey: `${keyPrefix(orgId, month)}${target}`,
      description: `Free runner minutes (${month})`,
      actorType: 'system',
      metadata: { runnerAllowance: true, month, usedMicros: out.used, capMicros: cap, freeMinutes: apiRunnerFreeMinutes(orgId) },
    });
    if (res.applied) { out.granted = owed; out.credited += owed; }
  });
  return out;
}

/**
 * Orgs with an API runner VM alive at some point in the month containing
 * `now`, deleted ones included. A VM lives at most a day (the TTL's maximum,
 * apiAbuse.ts), so one created two days before the month began is the oldest
 * that can have used it.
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
