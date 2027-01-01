// Prepaid-credit spend gate — the single predicate every spend-starting path
// (create / start / clone / fork) asks before letting an org begin new
// compute. Deliberately strict at <= 0: the negative-grace window in the
// reconciler protects ALREADY-RUNNING boxes from the 60s sampling lag; it is
// not a license to start new ones on an empty wallet.
//
// Exemptions, in order:
//   - flag off                        → never blocked (metering-only legacy)
//   - platform admin (auth.role)     → callers gate on this BEFORE calling
//   - allowlist scoping               → non-empty list = only those orgs enforced
//   - internal orgs                   → bauth_organization.metadata.internal=true
//
// A POSTPAID org (bauth_organization.metadata.postpaid=true) is a different
// thing from an internal one: it IS enforced, so every meter still debits its
// balance and the balance goes negative, but that negative balance is money it
// owes, not a reason to stop it. creditGateBlockReason never refuses it for
// credits and the reaper never stops it. It pays the debt by card (auto top-up
// charges target - balance) or by a purchase. Set by an operator only, via
// POST /internal/admin/orgs/:id/postpaid: a tenant can never write the key.
//
// creditGateBlocked has one override that beats every exemption above: a
// soft-deleted org (org_tombstones — see auth/index.ts) is always refused new
// compute, flag/allowlist/internal/balance notwithstanding. See that
// function's own comment for why the check lives there and not in
// billingEnforcedFor.
//
// Fail-open on lookup errors for ADMISSION: a transient DB blip must not turn
// into a platform-wide 402 outage; worst case is a short window of free spend,
// never a wrongly-blocked customer. The debit side does NOT fail open (see
// billingEnforcedFor's onLookupError): a settlement that cannot tell whether
// it owes a debit is retried, not finalized without one.

import { db } from './db/client';
import { sql, type SQL } from 'drizzle-orm';
import { refuseWhen } from './db/pipeline';
import { cfgBool, cfgJson, K } from './config';

// Executor = db or a drizzle transaction — the create path calls this inside
// its spawn transaction, the others from the request handler directly.
// Structural (`execute` only) because PostgresJsDatabase and PgTransaction
// don't share a nominal base; `any`-returning to accept both drizzle shapes.
type Executor = { execute: (q: any) => Promise<any> };

// Flag snapshot, DI-able so tests can drive both predicates against real DB
// rows without mutating the process-global config cache (same reasoning as
// billingGuard's getFlag param).
export type GateFlags = { enforced: boolean; allowlist: string[] | null };
export function liveFlags(): GateFlags {
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  return { enforced: cfgBool(K.BILLING_ENFORCED), allowlist: Array.isArray(allow) ? allow : null };
}

// Is enforcement live for THIS org? (flag + allowlist scope + internal bypass)
//
// `onLookupError` separates the two questions this answers. ADMISSION ('open',
// the default) may fail open: the worst case is a short window of free spend.
// A DEBIT may not: the settlement that asks commits its usage and moves its
// watermark for good, so a fail-open answer there forgives that interval's
// charge permanently. Debit callers ('throw', via billingFinalize.debitEnabledFor)
// get the error and leave the interval unsettled for a retry.
export async function billingEnforcedFor(
  orgId: string, ex: Executor = db, flags: GateFlags = liveFlags(),
  onLookupError: 'open' | 'throw' = 'open',
): Promise<boolean> {
  if (!flags.enforced) return false;
  const allow = flags.allowlist;
  if (Array.isArray(allow) && allow.length > 0 && !allow.includes(orgId)) return false;
  try {
    const rows = await ex.execute(sql`
      SELECT COALESCE(metadata->>'internal', '') AS internal
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1
    `) as any[];
    if (rows[0]?.internal === 'true') return false;
  } catch (e: any) {
    if (onLookupError === 'throw') throw e;
    console.warn(`[billing] internal-org lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return false;
  }
  return true;
}

// Is this org postpaid (see the header)? For display: /v1/billing/account
// reports it so the dashboard shows an amount due instead of a stop warning.
// The gate and the reaper read the flag in their own SQL, not through this.
export async function orgIsPostpaid(orgId: string, ex: Executor = db): Promise<boolean> {
  try {
    const rows = await ex.execute(sql`
      SELECT COALESCE(metadata->>'postpaid', '') AS postpaid
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1
    `) as any[];
    return rows[0]?.postpaid === 'true';
  } catch (e: any) {
    console.warn(`[billing] postpaid lookup failed for ${orgId}: ${e?.message ?? e}`);
    return false;
  }
}

// Why creditGateBlocked (not billingEnforcedFor) for the tombstone check:
// billingEnforcedFor answers "is prepaid enforcement live for this org", and
// that exact question also drives the DEBIT path and the negative-grace
// reaper (billing.ts) for sandboxes the org already has running. Bending its
// answer for a tombstoned org would change debiting/reaping behaviour for
// those already-running boxes — a question neither of those callers is
// asking and this task isn't scoped to touch. creditGateBlocked is the one
// thing the 7 spawn call sites in api/sandboxes.ts ask ("may this org start
// NEW compute"), so it is the one that should refuse a deleted tenant.
//
// Distinguishes WHY a block happened so callers that want a clearer error
// than a blanket "insufficient_credits" (misleading for a deleted org — it
// implies paying would fix it) can ask. Additive: creditGateBlocked below is
// unchanged in signature/behaviour for existing callers, and delegates to
// this so the SQL lives in exactly one place.
// 'org_suspended' is the same class of answer as 'org_deleted': an absolute
// override that beats the flag, the allowlist, the internal bypass and a
// positive balance. It differs only in being reversible, which is why callers
// map it to 403 (temporary) rather than 410 (gone).
export type GateBlockReason = 'org_deleted' | 'org_suspended' | 'insufficient_credits';

/** The one row the credit gate judges (creditGateAnswer, creditGateRefusal): its tombstone, its
 *  live suspension, its balance, and its internal and postpaid marks, in one statement. */
const gateRow = (orgId: string): SQL => sql`
      SELECT
        EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = ${orgId}) AS tombstoned,
        EXISTS (SELECT 1 FROM org_suspensions s WHERE s.org_id = ${orgId} AND s.expires_at > now()) AS suspended,
        COALESCE((SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}), 0) AS balance,
        COALESCE((SELECT metadata->>'internal' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS internal,
        COALESCE((SELECT metadata->>'postpaid' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS postpaid
    `;

/** Whether enforcement applies to the org at all, by the flags alone (creditGateAnswer's order). */
const enforcedByFlags = (orgId: string, flags: GateFlags): boolean =>
  flags.enforced && !(Array.isArray(flags.allowlist) && flags.allowlist.length > 0 && !flags.allowlist.includes(orgId));

/**
 * creditGateBlockReason as a statement that FAILS when it would refuse (db/pipeline.ts refuseWhen):
 * the same row (gateRow) judged in the same order, the refusal's detail its reason
 * ('org_deleted', 'org_suspended', 'insufficient_credits'; refusalDetail reads it). For a transaction
 * that sends its writes and its COMMIT behind the gate in one round trip (warmPool.ts claimPooled with
 * a fast claim): a refusal aborts the transaction, so the COMMIT rolls back. One difference, on the
 * safe side: a lookup that fails fails the statement too (creditGateAnswer fails open), and the
 * caller's work is rolled back with it.
 */
export function creditGateRefusal(orgId: string, flags: GateFlags = liveFlags()): SQL {
  const enforced = enforcedByFlags(orgId, flags);
  const blocked = sql`g.tombstoned OR g.suspended OR (${enforced}::boolean AND g.internal <> 'true' AND g.postpaid <> 'true' AND g.balance <= 0)`;
  const reason = sql`CASE WHEN g.tombstoned THEN 'org_deleted' WHEN g.suspended THEN 'org_suspended' ELSE 'insufficient_credits' END`;
  return sql`SELECT ${refuseWhen(blocked, reason)} AS refused FROM (${gateRow(orgId)}) g`;
}

export async function creditGateBlockReason(
  orgId: string,
  ex: Executor = db,
  flags: GateFlags = liveFlags(),
): Promise<GateBlockReason | null> {
  return (await creditGateAnswer(orgId, ex, flags)).reason;
}

/**
 * creditGateBlockReason's answer, plus whether it came from the lookup (`looked`)
 * or from the fail-open catch. Only creditGateCached needs the difference: a
 * fail-open null is not an admit it may keep.
 */
export async function creditGateAnswer(
  orgId: string,
  ex: Executor = db,
  flags: GateFlags = liveFlags(),
): Promise<{ reason: GateBlockReason | null; looked: boolean }> {
  let tombstoned = false;
  let suspended = false;
  let balance = 0;
  let internal = false;
  let postpaid = false;
  try {
    // One round trip for all three checks. The tombstone and suspension halves
    // must fire even when the org isn't otherwise enforced (flag off, or
    // excluded by allowlist), so they can't simply reuse billingEnforcedFor's
    // short-circuit — instead they ride along with the balance lookup that
    // already exists here rather than paying for a query of their own.
    // The suspension half carries expires_at > now() so a lapsed suspension
    // stops blocking without anyone having to clear the row.
    // The internal-org flag rides along too, so an enforced org costs one
    // round trip, not two (billingEnforcedFor would query it again).
    const rows = await ex.execute(gateRow(orgId)) as any[];
    tombstoned = rows[0]?.tombstoned === true;
    suspended = rows[0]?.suspended === true;
    balance = Number(rows[0]?.balance ?? 0);
    internal = rows[0]?.internal === 'true';
    postpaid = rows[0]?.postpaid === 'true';
  } catch (e: any) {
    // Fail-open, matching billingEnforcedFor's posture above: a transient DB
    // blip on this lookup must not turn into a platform-wide 402, and a
    // tombstone-lookup failure specifically must not turn into a
    // wrongly-blocked deleted-org error either — both would be worse than the
    // actual risk, which is a short, recoverable window where a just-deleted
    // org (or an underfunded one) can still spawn. Never fail closed here.
    console.warn(`[billing] tombstone/balance lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return { reason: null, looked: false };
  }
  // Absolute override: a soft-deleted org can never start new compute,
  // regardless of the enforcement flag, allowlist scoping, the internal-org
  // bypass, or a positive balance it still happens to carry.
  const answer = (reason: GateBlockReason | null) => ({ reason, looked: true });
  if (tombstoned) return answer('org_deleted');
  // Same absolute-override placement as the tombstone: a suspended org starts no
  // new compute regardless of flag, allowlist, internal bypass, or balance.
  if (suspended) return answer('org_suspended');
  // billingEnforcedFor, answered from the row above.
  if (!enforcedByFlags(orgId, flags)) return answer(null);
  if (internal) return answer(null);
  // Postpaid: the balance is what it owes, never a reason to refuse it.
  if (postpaid) return answer(null);
  return answer(balance <= 0 ? 'insufficient_credits' : null);
}

// True when the org must be refused new spend: either it is soft-deleted
// (org_tombstones) or enforcement is live for it AND its balance is <= 0.
// A missing credit_accounts row reads as $0 — correct for enforcement: an org
// that never received a grant or purchase has nothing to spend.
export async function creditGateBlocked(orgId: string, ex: Executor = db, flags: GateFlags = liveFlags()): Promise<boolean> {
  return (await creditGateBlockReason(orgId, ex, flags)) !== null;
}
