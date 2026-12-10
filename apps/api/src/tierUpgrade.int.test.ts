// Integration tests for the automatic tier-upgrade engine (tierUpgrade.ts),
// against a REAL Postgres. The engine now splits into two independent halves:
//
//   - evaluateOrgDetailed(orgId) / evaluateOrg(orgId) reconcile ONLY the org's
//     TIER (org_auto_tier + a billing_tier_grants audit row). No milestones.
//   - grantEmailMilestone(orgId, userId) / grantCardMilestone(orgId) are the
//     dedicated, EVENT-DRIVEN milestone entry points (email-verify callback /
//     new-card save). Milestones are never granted by the tier evaluator or by
//     the sweep — only by these two functions, flag-gated + enforce-only, with
//     billing_milestone_claims as the authoritative once-per-org AND
//     once-per-user dedup (two unique constraints on one table).
//
// Also covered:
//   - the flags.tier_auto_upgrade kill switch (evaluateOrgDetailed → 'skipped'/
//     'feature disabled')
//   - real-cash-only qualification (credit_ledger.cash_delta_cents; NULL rows
//     ignored — the anti-gaming invariant)
//   - billing.tier_eligibility_started_at: the rollout CUTOFF — only cash
//     created AT/AFTER it counts toward paid rungs (the headline new behavior)
//   - reclaim-to-qualification vs upgrades-only
//   - the sacred manual override (limits.org_overrides) skip
//   - observe mode: a billing_tier_grants OBSERVE row, deduped by the partial
//     unique index billing_tier_grants_observe_once, no tier write
//   - the per-org advisory lock: concurrent evaluateOrgDetailed calls for the
//     same org produce exactly one tier change and one enforce grant row
//
// SAFETY NOTE (read before running this locally): unlike billingNotify.ts
// (see its sweepBalanceNotifications({ enforcedFor })), none of
// evaluateOrg/evaluateOrgDetailed/grantEmailMilestone/grantCardMilestone have an
// injectable flag/mode dependency — they read flags.tier_auto_upgrade /
// billing.tier_upgrade_mode / billing.tier_reclaim / billing.tier_eligibility_started_at
// / billing.grant_email_verified_usd / billing.grant_card_linked_usd /
// limits.org_overrides straight out of the live config cache. The mode, reclaim
// and grant keys are code constants (config.ts BILLING_POLICY), so setCfg
// overrides them through __setPolicyForTest; the rest are real app_config rows
// that must be flipped for real. This suite snapshots every ROW it touches
// before the first test and restores the EXACT prior row (or deletes it back
// to "no row", i.e. default) in afterAll, clears every policy override there,
// and it only ever mutates its own freshly-created test orgs' entry inside
// limits.org_overrides (merged in, never a blind overwrite of the whole blob).
// Still: if this runs against a shared dev database that has a live
// control-plane process polling the SAME Postgres, that process's own
// reconciler will pick up the flag on its next config refresh and may briefly
// run real tier sweeps against real orgs. Prefer an isolated/ephemeral
// database (as CI's postgres:16 service is) when running this file directly.
//
// Run: `bun test src/tierUpgrade.int.test.ts`

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { evaluateOrg, evaluateOrgDetailed, grantEmailMilestone, grantCardMilestone, getTierStatus } from './tierUpgrade';
import { loadConfig, setConfig, resetConfig, cfgJson, K, isBillingPolicyKey, __setPolicyForTest, __resetPolicyForTest } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const USER_IDS: string[] = [];

// A fixed point safely in the past: cash inserted at the default `now()` in any
// test always lands after it, so setting the cutoff to this makes cash count
// exactly like the pre-cutoff engine did, without a per-test race against the
// clock. The CUTOFF test itself (case 4) picks its own instant instead.
const PAST_CUTOFF = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

// ── config snapshot / restore (see the SAFETY NOTE above) ───────────────────

const TOUCHED_KEYS = [
  K.TIER_AUTO_UPGRADE, K.TIER_ELIGIBILITY_STARTED_AT,
  K.ORG_OVERRIDES, K.TIERS,
] as const;
const originalRows = new Map<string, { hadRow: boolean; value: unknown }>();

async function setCfg(key: string, value: unknown): Promise<void> {
  if (isBillingPolicyKey(key)) __setPolicyForTest(key, value as any);
  else await setConfig(key, value, 'tierUpgrade.int.test');
}

// Merge a single org's entry into the LIVE limits.org_overrides map — never a
// blind overwrite of the whole blob, since a shared dev DB may carry real
// entries for other orgs. Pass entry=null to remove just this org's key.
async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setCfg(K.ORG_OVERRIDES, current);
}

// ── fixtures (this table set has no factory yet — hand-inserted, like
// promotions.int.test.ts's billing_promotions fixtures) ─────────────────────

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  ORGS.push(id);
  return id;
}

async function makeUser(opts: { emailVerified?: boolean } = {}): Promise<string> {
  const id = `usr_test_${ulid()}`;
  USER_IDS.push(id);
  await pg!`INSERT INTO bauth_user (id, email, email_verified, name, created_at, updated_at)
            VALUES (${id}, ${`tier-test-${id}@example.com`}, ${opts.emailVerified ?? false}, 'Tier Test User', now(), now())`;
  return id;
}

async function addOwner(orgId: string, userId: string): Promise<void> {
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
            VALUES (${'mem_test_' + ulid()}, ${orgId}, ${userId}, 'owner', now())`;
}

// A fresh owner (new user, role='owner') for one org — the common case.
async function makeOwner(orgId: string, opts: { emailVerified?: boolean } = {}): Promise<string> {
  const userId = await makeUser(opts);
  await addOwner(orgId, userId);
  return userId;
}

async function addCard(orgId: string): Promise<void> {
  await pg!`INSERT INTO billing_payment_methods
      (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, created_at)
    VALUES (${'pm_test_' + ulid()}, ${orgId}, ${'pm_stripe_' + ulid()}, ${'cus_stripe_' + ulid()}, 'visa', '4242', now())`;
}

// cashDeltaCents=null simulates a promo/grant/admin row exactly as
// applyCreditAdjustment writes one (see credits.ts's CASH_LEDGER_TYPES) — real
// money moved only on purchase/topup/refund/dispute rows. createdAt lets the
// CUTOFF test place a row precisely before/after billing.tier_eligibility_started_at;
// every other test leaves it at the default `now()`.
async function addLedgerRow(orgId: string, opts: { type: string; cashDeltaCents: number | null; createdAt?: Date }): Promise<void> {
  const amountMicros = opts.cashDeltaCents != null ? opts.cashDeltaCents * 10_000 : 9_999_000_000;
  await pg!`INSERT INTO credit_ledger
      (id, org_id, amount_micros, balance_after_micros, type, cash_delta_cents, idempotency_key, created_at)
    VALUES (${'cl_test_' + ulid()}, ${orgId}, ${amountMicros}, 0, ${opts.type}, ${opts.cashDeltaCents}, ${'test:' + ulid()}, ${opts.createdAt ?? new Date()})`;
}

const autoTier = async (orgId: string): Promise<{ tier: string; rank: number } | null> => {
  const rows = await pg!`SELECT tier, rank FROM org_auto_tier WHERE org_id = ${orgId}`;
  return rows.length ? { tier: rows[0].tier as string, rank: Number(rows[0].rank) } : null;
};
const grantRows = async (orgId: string) =>
  pg!`SELECT * FROM billing_tier_grants WHERE org_id = ${orgId} ORDER BY created_at ASC`;
const milestoneClaims = async (orgId: string, milestone: string) =>
  pg!`SELECT * FROM billing_milestone_claims WHERE org_id = ${orgId} AND milestone = ${milestone}`;
const milestoneCredit = async (orgId: string, milestone: string) =>
  pg!`SELECT * FROM credit_ledger WHERE idempotency_key = ${`milestone:${milestone}:${orgId}`}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Snapshot every key we might touch BEFORE the first mutation, so afterAll
  // can restore the shared dev DB to exactly what it looked like before.
  for (const key of TOUCHED_KEYS) {
    const rows = await pg`SELECT value FROM app_config WHERE key = ${key}`;
    originalRows.set(key, { hadRow: rows.length > 0, value: rows.length ? rows[0].value : undefined });
  }
  // limits.tiers may carry a pre-existing override (from unrelated dev/admin
  // activity on this DB) that doesn't bundle t1..t4 — evaluateOrgDetailed's
  // `bundled` filter would then silently drop every paid rung, and every
  // qualifying org would resolve to 'free' regardless of signals. Clear it for
  // the suite's duration so the REGISTRY default (which bundles t1..t4) is
  // what the ladder tests actually exercise; afterAll restores the exact prior
  // row via the TOUCHED_KEYS loop above, same as every other snapshotted key.
  await resetConfig(K.TIERS, 'tierUpgrade.int.test.setup');
});

afterAll(async () => {
  __resetPolicyForTest();
  if (!pg) return;
  for (const [key, snap] of originalRows) {
    if (snap.hadRow) await setConfig(key, snap.value, 'tierUpgrade.int.test.restore');
    else await resetConfig(key, 'tierUpgrade.int.test.restore');
  }
  // org_auto_tier / billing_tier_grants / billing_milestone_claims are NO ACTION
  // on org_id (like every other financial/audit table here) — must go before
  // cleanupOrg's org DELETE or it 23503s.
  if (ORGS.length) {
    await pg`DELETE FROM billing_milestone_claims WHERE org_id = ANY(${ORGS})`;
    await pg`DELETE FROM billing_tier_grants      WHERE org_id = ANY(${ORGS})`;
    await pg`DELETE FROM org_auto_tier            WHERE org_id = ANY(${ORGS})`;
  }
  // cleanupOrg deletes credit_ledger / billing_payment_methods / credit_accounts
  // / org_tombstones / the org itself; bauth_member cascades off the org delete
  // (onDelete: 'cascade' on organization_id).
  for (const id of ORGS) await cleanupOrg(pg, id);
  if (USER_IDS.length) await pg`DELETE FROM bauth_user WHERE id = ANY(${USER_IDS})`;
  await pg.end();
});

// ── 1. flag OFF → total no-op ────────────────────────────────────────────────

dbTest('flag OFF: evaluateOrgDetailed reports skipped/feature disabled, no writes even for a fully-qualifying org', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, false);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 999_900 }); // $9,999 — would reach t5

  const result = await evaluateOrgDetailed(orgId);
  expect(result.status).toBe('skipped');
  expect(result.reason).toBe('feature disabled');
  expect(await evaluateOrg(orgId)).toBe(false);
  expect(await autoTier(orgId)).toBeNull();
  expect((await grantRows(orgId)).length).toBe(0);
});

// ── 2. enforce: a real upgrade to t2, cash counted only after the cutoff ─────

dbTest('enforce, cash-only: email + $25 cumulative cash and NO saved card (past cutoff) -> org_auto_tier=t2, one enforce grant row', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  // Deliberately no addCard: a one-off Checkout purchase never saves the card,
  // and t2 no longer asks for one. Before 2026-12-10 this org stayed on t1.
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });

  const result = await evaluateOrgDetailed(orgId);
  expect(result.status).toBe('changed');
  expect(result.tier).toBe('t2');

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t2');
  expect(tier?.rank).toBe(2);

  const grants = await grantRows(orgId);
  const enforceGrants = grants.filter((g: any) => g.mode === 'enforce');
  expect(enforceGrants.length).toBe(1); // one t?->t2 transition row
  expect(enforceGrants[0].to_tier).toBe('t2');
  expect(enforceGrants[0].from_tier).toBeNull(); // fresh org, no prior auto tier

  const status = await getTierStatus(orgId);
  expect(status.enabled).toBe(true);
  expect(status.managed).toBe(true);
  expect(status.currentTier).toBe('t2');
});

// ── 3. anti-gaming: promo/grant credit never counts as cash ─────────────────

dbTest('anti-gaming: promo/grant credit (NULL cash_delta_cents) leaves a verified org that never deposited on free', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true }); // deliberately no card
  await addLedgerRow(orgId, { type: 'promotion', cashDeltaCents: null });
  await addLedgerRow(orgId, { type: 'grant', cashDeltaCents: null });

  expect(await evaluateOrg(orgId)).toBe(false); // a verified email alone is not a tier

  expect(await autoTier(orgId)).toBeFalsy(); // free — promo/grant credit never counted as cash
});

dbTest('a verified org on t1 that never deposited drops to free when it is next evaluated', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_RECLAIM, true);
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  // The row an org got when a verified email alone was t1.
  await pg!`INSERT INTO org_auto_tier (org_id, tier, rank, updated_at) VALUES (${orgId}, 't1', 1, now())`;
  expect(await evaluateOrg(orgId)).toBe(true);
  expect(await autoTier(orgId)).toBeFalsy();
});

// ── 4. CUTOFF: pre-rollout cash never counts (the headline new behavior) ────

dbTest('CUTOFF: cash created BEFORE billing.tier_eligibility_started_at is ignored; the SAME amount after it reaches t3', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');

  const cutoff = new Date();
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, cutoff.toISOString());

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true }); // every paid rung needs a verified email; no card

  const before = new Date(cutoff.getTime() - 60_000); // 1 minute before the cutoff
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 10_000, createdAt: before }); // $100, pre-cutoff

  expect(await evaluateOrg(orgId)).toBe(false); // pre-cutoff cash ignored entirely
  expect(await autoTier(orgId)).toBeNull(); // stays at the free floor, no row written

  const after = new Date(cutoff.getTime() + 60_000); // 1 minute after the cutoff
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 10_000, createdAt: after }); // $100, post-cutoff

  expect(await evaluateOrg(orgId)).toBe(true); // now $100 counts -> t3
  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t3');
  expect(tier?.rank).toBe(3);
});

dbTest('every paid rung needs a verified email: $500 with an unverified owner stays free, verifying lands on t4', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  const owner = await makeOwner(orgId, { emailVerified: false });
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 50_000 }); // $500 cumulative

  expect(await evaluateOrg(orgId)).toBe(false); // cash alone climbs no rung any more
  expect(await autoTier(orgId)).toBeNull();

  await pg!`UPDATE bauth_user SET email_verified = true WHERE id = ${owner}`;
  expect(await evaluateOrg(orgId)).toBe(true);
  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t4'); // $500 cumulative is t4; t5 needs $2,000 in 30 days
  expect(tier?.rank).toBe(4);
});

// ── 5. reclaim ───────────────────────────────────────────────────────────────

dbTest('reclaim ON (default): a refund down to $5 net lowers t2 back to t1', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_RECLAIM, true);
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });
  expect(await evaluateOrg(orgId)).toBe(true);
  expect((await autoTier(orgId))?.tier).toBe('t2');

  await addLedgerRow(orgId, { type: 'refund', cashDeltaCents: -2000 }); // net real cash -> $5
  expect(await evaluateOrg(orgId)).toBe(true);

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t1'); // $5 still deposited; cash < $25 -> back down to t1
  expect(tier?.rank).toBe(1);

  const grants = await grantRows(orgId);
  const reclaimGrant = grants.find((g: any) => g.to_tier === 't1');
  expect(reclaimGrant).toBeTruthy();
  expect(reclaimGrant!.from_tier).toBe('t2');
  expect(reclaimGrant!.mode).toBe('enforce');
  expect(reclaimGrant!.snapshot.direction).toBe('reclaim');
});

dbTest('reclaim OFF: the same refund leaves an earned t2 untouched (upgrades-only)', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);
  await setCfg(K.TIER_RECLAIM, true); // reach t2 the normal way first

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 });
  expect(await evaluateOrg(orgId)).toBe(true);
  expect((await autoTier(orgId))?.tier).toBe('t2');

  await setCfg(K.TIER_RECLAIM, false); // now flip to upgrades-only
  try {
    await addLedgerRow(orgId, { type: 'refund', cashDeltaCents: -2500 });
    expect(await evaluateOrg(orgId)).toBe(false); // refused: it would be a downgrade

    const tier = await autoTier(orgId);
    expect(tier?.tier).toBe('t2'); // unchanged — the earned tier survives the clawback

    const grants = await grantRows(orgId);
    expect(grants.filter((g: any) => g.mode === 'enforce').length).toBe(1); // no second grant row
  } finally {
    await setCfg(K.TIER_RECLAIM, true); // restore for the rest of the suite
  }
});

// ── 6. manual override is sacred ─────────────────────────────────────────────

dbTest('manual override: an org pinned via limits.org_overrides.tier is skipped entirely', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 50_000 }); // would otherwise reach t3

  await setOrgOverride(orgId, { tier: 'enterprise' });
  try {
    const result = await evaluateOrgDetailed(orgId);
    expect(result.status).toBe('skipped');
    expect(result.reason).toBe('manual override / internal');
    expect(await evaluateOrg(orgId)).toBe(false);
    expect(await autoTier(orgId)).toBeNull();
    expect((await grantRows(orgId)).length).toBe(0);
  } finally {
    await setOrgOverride(orgId, null);
  }
});

// ── 7. observe mode: records the decision, changes nothing, never duplicates ─

dbTest('observe mode: qualifying signals record ONE billing_tier_grants observe row, no tier write, no duplicate on repeat', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'observe');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  try {
    const orgId = await org();
    await makeOwner(orgId, { emailVerified: true });
    await addCard(orgId);
    await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 }); // qualifies for t2

    const r1 = await evaluateOrgDetailed(orgId);
    expect(r1.status).toBe('unchanged');
    expect(r1.reason).toBe('observe mode');
    expect(await autoTier(orgId)).toBeNull(); // observe NEVER writes org_auto_tier

    const observeAfterFirst = (await grantRows(orgId)).filter((g: any) => g.mode === 'observe');
    expect(observeAfterFirst.length).toBe(1);
    expect(observeAfterFirst[0].to_tier).toBe('t2');

    const r2 = await evaluateOrgDetailed(orgId); // same signals, evaluated again
    expect(r2.status).toBe('unchanged');
    expect(await autoTier(orgId)).toBeNull();

    const observeAfterSecond = (await grantRows(orgId)).filter((g: any) => g.mode === 'observe');
    expect(observeAfterSecond.length).toBe(1); // billing_tier_grants_observe_once dedups — no duplicate row
  } finally {
    await setCfg(K.TIER_UPGRADE_MODE, 'enforce'); // restore for the rest of the suite
  }
});

// ── 8. milestone dedup — grantEmailMilestone ─────────────────────────────────

dbTest('grantEmailMilestone: one verified user owning TWO orgs is granted exactly once (per-user dedup)', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 5);

  try {
    const userId = await makeUser({ emailVerified: true });
    const orgA = await org(); await addOwner(orgA, userId);
    const orgB = await org(); await addOwner(orgB, userId);

    await grantEmailMilestone(orgA, userId);
    const claimsA = await milestoneClaims(orgA, 'email_verified');
    expect(claimsA.length).toBe(1);
    const creditA = await milestoneCredit(orgA, 'email_verified');
    expect(creditA.length).toBe(1);
    expect(creditA[0].cash_delta_cents).toBeNull(); // bonus credit, never real cash

    await grantEmailMilestone(orgB, userId); // same user, a different org
    const claimsB = await milestoneClaims(orgB, 'email_verified');
    expect(claimsB.length).toBe(0); // blocked: billing_milestone_claim_user (milestone, user_id)
    const creditB = await milestoneCredit(orgB, 'email_verified');
    expect(creditB.length).toBe(0);
  } finally {
    await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 0); // restore for the rest of the suite
  }
});

dbTest('grantEmailMilestone: two different verified owners of the SAME org — only the first is granted (per-org dedup / owner rotation)', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 5);

  try {
    const orgId = await org();
    const ownerFirst = await makeUser({ emailVerified: true });
    const ownerSecond = await makeUser({ emailVerified: true }); // brand-new user, never claimed anything
    await addOwner(orgId, ownerFirst);

    await grantEmailMilestone(orgId, ownerFirst);
    const claimsAfterFirst = await milestoneClaims(orgId, 'email_verified');
    expect(claimsAfterFirst.length).toBe(1);
    expect(claimsAfterFirst[0].user_id).toBe(ownerFirst);

    await grantEmailMilestone(orgId, ownerSecond); // a different owner, same org
    const claimsAfterSecond = await milestoneClaims(orgId, 'email_verified');
    expect(claimsAfterSecond.length).toBe(1); // blocked: billing_milestone_claim_org (milestone, org_id) — still just the first
    const creditRows = await milestoneCredit(orgId, 'email_verified');
    expect(creditRows.length).toBe(1); // exactly one grant landed for this org
  } finally {
    await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 0);
  }
});

// ── 9. grantEmailMilestone no-ops on an unverified user ──────────────────────

dbTest('grantEmailMilestone: no-ops when the user is NOT email-verified', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 5);

  try {
    const orgId = await org();
    const userId = await makeUser({ emailVerified: false });
    await addOwner(orgId, userId);

    await grantEmailMilestone(orgId, userId);

    expect((await milestoneClaims(orgId, 'email_verified')).length).toBe(0);
    expect((await milestoneCredit(orgId, 'email_verified')).length).toBe(0);
  } finally {
    await setCfg(K.GRANT_EMAIL_VERIFIED_USD, 0);
  }
});

// ── 10. grantCardMilestone ────────────────────────────────────────────────────

dbTest('grantCardMilestone: one grant per org; a second call is a no-op', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.GRANT_CARD_LINKED_USD, 3);

  try {
    const orgId = await org();
    await makeOwner(orgId, { emailVerified: true }); // grantCardMilestone grants to the org's owner
    await addCard(orgId);

    await grantCardMilestone(orgId);
    const claims1 = await milestoneClaims(orgId, 'card_linked');
    expect(claims1.length).toBe(1);
    const credit1 = await milestoneCredit(orgId, 'card_linked');
    expect(credit1.length).toBe(1);
    expect(credit1[0].cash_delta_cents).toBeNull();

    await grantCardMilestone(orgId); // second call — same org, no new card event
    expect((await milestoneClaims(orgId, 'card_linked')).length).toBe(1); // no dup
    expect((await milestoneCredit(orgId, 'card_linked')).length).toBe(1);
  } finally {
    await setCfg(K.GRANT_CARD_LINKED_USD, 0);
  }
});

// ── 11. concurrency: the advisory lock prevents a duplicate tier write ──────

dbTest('concurrency: two simultaneous evaluateOrgDetailed calls for the same org produce exactly ONE tier change and ONE enforce grant row', async () => {
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);

  const orgId = await org();
  await makeOwner(orgId, { emailVerified: true });
  await addCard(orgId);
  await addLedgerRow(orgId, { type: 'purchase', cashDeltaCents: 2500 }); // qualifies for t2

  const [r1, r2] = await Promise.all([evaluateOrgDetailed(orgId), evaluateOrgDetailed(orgId)]);
  const results = [r1, r2];

  // Exactly one racer sees the transition; the other, entering after the first
  // committed under the per-org advisory lock, re-reads the now-current tier
  // and finds delta===0 — proving a stale evaluator can't double-apply.
  expect(results.filter((r) => r.status === 'changed').length).toBe(1);
  expect(results.filter((r) => r.status === 'unchanged').length).toBe(1);
  expect(results.every((r) => r.tier === 't2')).toBe(true);

  const tier = await autoTier(orgId);
  expect(tier?.tier).toBe('t2');
  expect(tier?.rank).toBe(2);

  const enforceGrants = (await grantRows(orgId)).filter((g: any) => g.mode === 'enforce' && g.to_tier === 't2');
  expect(enforceGrants.length).toBe(1); // no duplicate audit row from the race
});
