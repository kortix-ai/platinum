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
 * Boot check for the ledger's dedup index.
 *
 * credit_ledger_idempotency_key_key is built CONCURRENTLY from the hand-written
 * migrations dir (apps/api/migrations/2026-07-25-credit-ledger-indexes.sql),
 * because a plain CREATE INDEX on that hot table blocks writers for the whole
 * build. The cost of splitting it out is that a deploy which skips step 2 gets
 * code whose idempotency silently does not work: applyCreditAdjustment claims its
 * ledger row with a targetless ON CONFLICT DO NOTHING, and with no unique index
 * there is nothing to conflict with, so a redelivered Stripe event or a retried
 * admin grant applies TWICE.
 *
 * Logged loudly rather than thrown: refusing to boot would turn a missed ops step
 * into an outage, and this same file used to hard-refuse on a billing flag for
 * exactly that reason. Never throws.
 */
// Cached result of the dedup-index probe. A customer-visible balance grant
// (promo redemption, and any future one-shot grant) MUST NOT rely only on the
// boot-time warning: if the index is absent, applyCreditAdjustment's targetless
// ON CONFLICT dedups against nothing, so a double-submit double-grants real
// money. ledgerDedupReady() lets a request fail CLOSED with 503 instead. It is a
// cached boolean refreshed on a timer, so the gate costs a map read, not a query.
let dedupReady = false;
let dedupCheckedAt = 0;

async function probeDedupIndex(): Promise<boolean> {
  const { db } = await import('./db/client');
  const { sql } = await import('drizzle-orm');
  const rows = await db.execute(sql`
    SELECT 1 FROM pg_indexes
     WHERE tablename = 'credit_ledger'
       AND indexname = 'credit_ledger_idempotency_key_key'
     LIMIT 1
  `) as any[];
  return rows.length > 0;
}

export async function assertLedgerDedupIndex(): Promise<void> {
  try {
    dedupReady = await probeDedupIndex();
    dedupCheckedAt = Date.now();
    if (!dedupReady) {
      console.error(
        '[billing] CRITICAL: credit_ledger_idempotency_key_key is MISSING. Credit ' +
        'grants and debits are NOT idempotent right now — a redelivered Stripe event ' +
        'or a retried grant will apply twice. Apply ' +
        'apps/api/migrations/2026-07-25-credit-ledger-indexes.sql with psql immediately.',
      );
    }
  } catch (e: any) {
    console.warn(`[billing] dedup-index check skipped: ${e?.message ?? e}`);
  }
}

/**
 * True when the ledger's idempotency index is present, so a one-shot grant is
 * safe to apply. Re-probes at most once every 60s; between probes it serves the
 * cached value (fresh at boot via assertLedgerDedupIndex). A probe error leaves
 * the last-known value untouched rather than flapping the gate.
 */
export async function ledgerDedupReady(): Promise<boolean> {
  if (Date.now() - dedupCheckedAt > 60_000) {
    try { dedupReady = await probeDedupIndex(); dedupCheckedAt = Date.now(); }
    catch { /* keep last-known value */ }
  }
  return dedupReady;
}
