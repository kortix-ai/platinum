// Startup advisory for prepaid-credit enforcement.
//
// History: this used to REFUSE to boot with flags.billing_enforced=true,
// because the flag once debited balances with no spend gate anywhere —
// flipping it meant unbounded negative balances and 402'd signups. That
// wiring now exists:
//   - spend gate on create/start/resume/clone/fork (billingGate.ts)
//   - trial-credit grant on signup (credits.ts grantTrialCredits)
//   - negative-balance reaper with grace (reconciler.ts reapNegativeBalances)
//   - negative_since clock maintained by every balance write (credits.ts)
// so the flag is safe to flip and the hard refusal is gone.
//
// What remains: a loud boot log of the enforcement posture, plus a warning for
// the one config combo that still hurts silently — enforcement on with NO
// trial credit (every new signup 402s on their first spawn until they pay).
// Runs after loadConfig() so the cache reflects the live DB row.

import { cfgBool, cfgNumber, cfgJson, K } from './config';
import { describeBreach, probeLedgerGuards, type GuardReport } from './billingLedgerGuards';

// Kept for import compatibility with older callers/tests. No longer thrown.
export class BillingEnforcementNotWiredError extends Error {
  constructor(msg: string) { super(msg); this.name = 'BillingEnforcementNotWiredError'; }
}

// Flag lookup stays DI'd (see original) so tests can drive the guard without
// mocking the config module.
export function guardBillingEnforcement(
  getFlag: () => boolean = () => cfgBool(K.BILLING_ENFORCED),
): void {
  if (!getFlag()) return;
  const trial = cfgNumber(K.TRIAL_CREDIT_USD);
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  const scope = Array.isArray(allow) && allow.length > 0 ? `${allow.length} allowlisted org(s)` : 'ALL orgs';
  console.log(
    `[billing] enforcement ON — scope: ${scope}, trial: $${trial}, ` +
    `grace: ${cfgNumber(K.NEGATIVE_GRACE_MINUTES)}min (gate + debit + reaper active)`,
  );
  if (!(trial > 0)) {
    console.warn(
      '[billing] WARNING: flags.billing_enforced=true with billing.trial_credit_usd=0 — ' +
      'every new signup will 402 on their first sandbox until they buy credits.',
    );
  }
}

/**
 * Boot check for the uniqueness keys the money path claims through.
 *
 * WHAT CHANGED AND WHY. This used to ask pg_indexes whether
 * credit_ledger_idempotency_key_key was listed, which cannot distinguish an
 * index that enforces uniqueness from one that does not. An interrupted
 * CREATE INDEX CONCURRENTLY leaves indisready = false: still listed, still
 * skipped by CREATE ... IF NOT EXISTS, and NOT usable as an ON CONFLICT
 * arbiter — so the probe said "ready" while every money write applied on every
 * replay. The real state lives in pg_index; see billingLedgerGuards.ts, which
 * also covers the other keys the same targetless claim dedups against.
 *
 * Logged loudly rather than thrown: refusing to boot would turn a missed ops
 * step into an outage, and this file used to hard-refuse on a billing flag for
 * exactly that reason. The refusal happens per-write instead — see
 * ledgerDedupReady, which the automated debit paths now consult.
 * Never throws.
 */
let guardReport: GuardReport | null = null;
let guardCheckedAt = 0;

/**
 * TEST SEAM. The catalogue the probe reads, when something other than the live
 * database should answer it.
 *
 * The alternative — dropping credit_ledger_idempotency_key_key to prove that the
 * debit paths refuse — mutates the ONE key every other suite (and, on a dev box,
 * the local control plane) depends on for replay protection, and leaves it
 * dropped if the run is killed. So the state is injected instead, and the REAL
 * probe still runs against it: probeLedgerGuards' pg_index reasoning is the part
 * worth exercising, not a hand-written GuardReport that can agree with itself.
 */
let probeSource: { execute: (q: any) => Promise<any> } | null = null;

async function probeGuards(): Promise<GuardReport> {
  if (probeSource) return probeLedgerGuards(probeSource);
  const { db } = await import('./db/client');
  return probeLedgerGuards(db);
}

/**
 * Point the guard probe at `ex` (null restores the live database) and drop the
 * cached answer, so the very next ledgerDedupReady() re-probes instead of
 * serving a value from up to 60s ago. Tests only.
 */
export function setLedgerGuardProbeSource(ex: { execute: (q: any) => Promise<any> } | null): void {
  probeSource = ex;
  guardReport = null;
  guardCheckedAt = 0;
}

export async function assertLedgerDedupIndex(): Promise<void> {
  try {
    guardReport = await probeGuards();
    guardCheckedAt = Date.now();
    if (!guardReport.ok) {
      console.error(
        '[billing] CRITICAL: the money path is running without replay protection. '
        + 'Credit grants and debits are NOT idempotent right now.\n'
        + describeBreach(guardReport).map((l) => `  - ${l}`).join('\n')
        + '\n  Apply apps/api/migrations/2026-07-25-credit-ledger-indexes.sql with psql '
        + '(and DROP any index reported as NOT ENFORCING first — IF NOT EXISTS will skip it).',
      );
    } else if (guardReport.degraded.length) {
      console.warn(`[billing] ledger index repair owed:\n${describeBreach(guardReport).map((l) => `  - ${l}`).join('\n')}`);
    }
  } catch (e: any) {
    console.warn(`[billing] ledger-guard check skipped: ${e?.message ?? e}`);
  }
}

/**
 * True when every silent-failure uniqueness key is actually enforcing, so a
 * money write is safe to apply. Re-probes at most once every 60s; between
 * probes it serves the cached value (fresh at boot via assertLedgerDedupIndex).
 * A probe error leaves the last-known value untouched rather than flapping the
 * gate.
 *
 * UNINITIALISED IS NOT READY. Before the first successful probe this is false,
 * so a caller that gates on it fails closed until the database has actually
 * answered. That is the deliberate direction for a replay guard: refusing a
 * grant is recoverable, charging twice is not.
 */
export async function ledgerDedupReady(): Promise<boolean> {
  if (Date.now() - guardCheckedAt > 60_000) {
    try { guardReport = await probeGuards(); guardCheckedAt = Date.now(); }
    catch { /* keep last-known value */ }
  }
  return guardReport?.ok === true;
}

/** The last probe, for /metrics and the admin health surface. Null before the first probe. */
export function ledgerGuardReport(): GuardReport | null { return guardReport; }
