// The operator tier-reclaim lever (reclaimOrgTier) + the read that justifies it
// (previewOrgTier), against a REAL Postgres.
//
// WHY IT EXISTS AT ALL. A refund removes the cash that bought a rung, and
// evaluateOrgDetailed() reclaims it — but only through THREE independently
// switchable gates: flags.tier_auto_upgrade, billing.tier_upgrade_mode ===
// 'enforce', and billing.tier_reclaim. That is how the engine ships (off) and
// how a cautious rollout runs for months, and in that state a refunded org
// silently keeps limits it no longer pays for. reclaimOrgTier is the manual
// close for that gap, so the tests that matter are the ones proving it works
// WITH those gates shut, and that it still cannot be turned into a way to hand
// out a tier.
//
// The safety property, stated once: reclaim is ONE-WAY. No combination of
// inputs makes it raise a rank. That is what makes it safe as a button.
//
// SAFETY NOTE (same as tierUpgrade.int.test.ts): these functions read
// flags/config straight out of the live config cache. The mode and reclaim
// keys are code constants and go through __setPolicyForTest; the rest are real
// app_config keys. This suite snapshots every row it touches and restores the
// EXACT prior row (and clears the policy overrides) in afterAll, and only ever
// merges its own test orgs into limits.org_overrides. Prefer an isolated
// database when running it directly.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/tierUpgrade.reclaim.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { evaluateOrgDetailed, reclaimOrgTier, previewOrgTier } from './tierUpgrade';
import { loadConfig, setConfig, resetConfig, cfgJson, K, isBillingPolicyKey, __setPolicyForTest, __resetPolicyForTest } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const USER_IDS: string[] = [];

const PAST_CUTOFF = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

const TOUCHED_KEYS = [
  K.TIER_AUTO_UPGRADE, K.TIER_ELIGIBILITY_STARTED_AT, K.ORG_OVERRIDES, K.TIERS,
] as const;
const originalRows = new Map<string, { hadRow: boolean; value: unknown }>();

const setCfg = async (key: string, value: unknown) => {
  if (isBillingPolicyKey(key)) __setPolicyForTest(key, value as any);
  else await setConfig(key, value, 'tierUpgrade.reclaim.int.test');
};

async function setOrgOverride(orgId: string, entry: Record<string, unknown> | null): Promise<void> {
  await loadConfig();
  const current = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry === null) delete current[orgId]; else current[orgId] = entry;
  await setCfg(K.ORG_OVERRIDES, current);
}

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  ORGS.push(id);
  return id;
}

async function makeOwner(orgId: string, emailVerified: boolean): Promise<string> {
  const id = `usr_rec_${ulid()}`;
  USER_IDS.push(id);
  await pg!`INSERT INTO bauth_user (id, email, email_verified, name, created_at, updated_at)
            VALUES (${id}, ${`reclaim-${id}@example.com`}, ${emailVerified}, 'Reclaim Test', now(), now())`;
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
            VALUES (${'mem_rec_' + ulid()}, ${orgId}, ${id}, 'owner', now())`;
  return id;
}

async function addCard(orgId: string): Promise<void> {
  await pg!`INSERT INTO billing_payment_methods
      (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, created_at)
    VALUES (${'pm_rec_' + ulid()}, ${orgId}, ${'pm_s_' + ulid()}, ${'cus_s_' + ulid()}, 'visa', '4242', now())`;
}

/** Real cash, the only kind that climbs the ladder. Negative == a refund. */
async function cash(orgId: string, cents: number, type = 'purchase'): Promise<void> {
  await pg!`INSERT INTO credit_ledger
      (id, org_id, amount_micros, balance_after_micros, type, cash_delta_cents, idempotency_key, created_at)
    VALUES (${'cl_rec_' + ulid()}, ${orgId}, ${cents * 10_000}, 0, ${type}, ${cents}, ${'rec:' + ulid()}, now())`;
}

const autoTier = async (orgId: string) => {
  const rows = await pg!`SELECT tier, rank FROM org_auto_tier WHERE org_id = ${orgId}`;
  return rows.length ? { tier: rows[0].tier as string, rank: Number(rows[0].rank) } : null;
};
const grants = async (orgId: string) =>
  pg!`SELECT * FROM billing_tier_grants WHERE org_id = ${orgId} ORDER BY created_at ASC`;

/** An org sitting on t2: verified email, a card, and $25+ of real cash paid. */
async function orgOnT2(): Promise<string> {
  const id = await org();
  await makeOwner(id, true);
  await addCard(id);
  await cash(id, 5_000);                       // $50 — clears t2's 2500¢ rung
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);
  const res = await evaluateOrgDetailed(id);
  expect(res.status, 'fixture must actually reach a paid rung').toBe('changed');
  expect((await autoTier(id))?.tier).toBe('t2');
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const key of TOUCHED_KEYS) {
    const rows = await pg`SELECT value FROM app_config WHERE key = ${key}`;
    originalRows.set(key, { hadRow: rows.length > 0, value: rows.length ? rows[0].value : undefined });
  }
  // A dev-DB override of limits.tiers that omits t1..t4 would make `bundled`
  // drop every paid rung and resolve everything to 'free'. Clear it so the
  // REGISTRY default is what these tests exercise; afterAll restores the row.
  await resetConfig(K.TIERS, 'tierUpgrade.reclaim.int.test.setup');
});

afterAll(async () => {
  __resetPolicyForTest();
  if (!pg) return;
  for (const [key, snap] of originalRows) {
    if (snap.hadRow) await setConfig(key, snap.value, 'tierUpgrade.reclaim.int.test.restore');
    else await resetConfig(key, 'tierUpgrade.reclaim.int.test.restore');
  }
  if (ORGS.length) {
    await pg`DELETE FROM billing_milestone_claims WHERE org_id = ANY(${ORGS})`;
    await pg`DELETE FROM billing_tier_grants      WHERE org_id = ANY(${ORGS})`;
    await pg`DELETE FROM org_auto_tier            WHERE org_id = ANY(${ORGS})`;
  }
  for (const id of ORGS) await cleanupOrg(pg, id);
  if (USER_IDS.length) await pg`DELETE FROM bauth_user WHERE id = ANY(${USER_IDS})`;
  await pg.end();
});

// ── the gap this lever exists to close ────────────────────────────────────

dbTest('with reclaim DISABLED the engine holds the rung — and preview says so', async () => {
  const id = await orgOnT2();
  await setCfg(K.TIER_RECLAIM, false);
  await cash(id, -5_000, 'refund');            // the money went back

  // The engine sees the gap and refuses to act on it. This is the silent state
  // an operator could not previously observe from anywhere in the product.
  const evald = await evaluateOrgDetailed(id);
  expect(evald.status).toBe('unchanged');
  expect(evald.reason).toBe('reclaim disabled');
  expect((await autoTier(id))?.tier).toBe('t2');

  const preview = await previewOrgTier(id);
  expect(preview.currentTier).toBe('t2');
  expect(preview.qualifiesTier).toBe('free');  // email still verified, deposit gone: never paid means free
  expect(preview.overTier).toBe(true);
  expect(preview.reclaimEnabled).toBe(false);
  expect(preview.wouldAutoReclaim).toBe(false);  // nothing will fix this on its own
  expect(preview.signals?.cashPaidUsd).toBe(0);
});

dbTest('reclaim closes the gap even with billing.tier_reclaim OFF', async () => {
  const id = await orgOnT2();
  await setCfg(K.TIER_RECLAIM, false);
  await cash(id, -4_500, 'refund');   // $5 of the $50 stays: t1, not free

  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'refund issued' });
  expect(res.status).toBe('reclaimed');
  expect(res.fromTier).toBe('t2');
  expect(res.toTier).toBe('t1');
  expect((await autoTier(id))?.tier).toBe('t1');

  // The audit trail names the human, not the sweep.
  const rows = await grants(id);
  const last = rows[rows.length - 1];
  expect(last.to_tier).toBe('t1');
  expect(last.actor_type).toBe('admin');
  expect(last.mode).toBe('enforce');
  expect((last.snapshot as any).direction).toBe('reclaim');
  expect((last.snapshot as any).trigger).toBe('admin');
  expect((last.snapshot as any).reason).toBe('refund issued');
});

dbTest('reclaim works with the whole feature flag OFF — an inert row is still a live liability', async () => {
  const id = await orgOnT2();
  await cash(id, -4_500, 'refund');
  // The kill switch stops config.ts APPLYING the auto tier, but the row survives
  // and re-grants the unearned rung the moment the flag comes back on.
  await setCfg(K.TIER_AUTO_UPGRADE, false);

  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'refund, flag off' });
  expect(res.status).toBe('reclaimed');
  expect((await autoTier(id))?.tier).toBe('t1');
});

// ── the safety property: ONE-WAY ──────────────────────────────────────────

dbTest('reclaim NEVER raises a tier, however much the org now qualifies for', async () => {
  const id = await org();
  await makeOwner(id, true);
  await addCard(id);
  await setCfg(K.TIER_AUTO_UPGRADE, true);
  await setCfg(K.TIER_UPGRADE_MODE, 'enforce');
  await setCfg(K.TIER_ELIGIBILITY_STARTED_AT, PAST_CUTOFF);
  await cash(id, 5_000);
  await evaluateOrgDetailed(id);
  expect((await autoTier(id))?.tier).toBe('t2');

  // Now the org pays a LOT more — it genuinely qualifies for a higher rung.
  await cash(id, 1_000_000);                   // $10,000
  const before = await grants(id);

  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'should do nothing' });
  // THE assertion. A lever that could raise a tier would be a way to grant
  // limits the signals do not support; this one reports and refuses.
  expect(res.status).toBe('nothing_to_reclaim');
  expect((await autoTier(id))?.tier).toBe('t2');
  expect((await grants(id)).length).toBe(before.length);   // no grant row written
});

dbTest('an org that still qualifies for exactly what it holds is a no-op', async () => {
  const id = await orgOnT2();
  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'nothing changed' });
  expect(res.status).toBe('nothing_to_reclaim');
  expect(res.fromTier).toBe('t2');
  expect((await autoTier(id))?.tier).toBe('t2');
});

// ── the refusals the evaluator makes, made here too ───────────────────────

dbTest('a MANUAL tier is untouchable — reclaim refuses rather than overriding a human', async () => {
  const id = await orgOnT2();
  await cash(id, -5_000, 'refund');
  await setOrgOverride(id, { tier: 'enterprise' });
  try {
    const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'try to reclaim a manual org' });
    expect(res.status).toBe('skipped');
    expect(res.reason).toContain('manual');
    // The auto row is left exactly as it was; manual assignment wins everywhere
    // else in the system, and this lever must not be the one exception.
    expect((await autoTier(id))?.tier).toBe('t2');
    expect((await previewOrgTier(id)).managed).toBe(false);
  } finally {
    await setOrgOverride(id, null);
  }
});

dbTest('an INTERNAL org is skipped', async () => {
  const id = await makeOrg(pg!, { internal: true });
  ORGS.push(id);
  await makeOwner(id, true);
  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'internal org' });
  expect(res.status).toBe('skipped');
});

dbTest('an org that does not exist fails closed, without throwing', async () => {
  const res = await reclaimOrgTier('org_does_not_exist_at_all', { id: 'usr_admin', reason: 'ghost' });
  expect(res.status).toBe('skipped');
  expect(['org missing / internal / tombstoned', 'no qualifying rung']).toContain(res.reason ?? '');
});

// ── reclaim all the way down ──────────────────────────────────────────────

dbTest('losing every signal reclaims to the free floor and DELETES the row', async () => {
  const id = await orgOnT2();
  await cash(id, -5_000, 'refund');
  // The card goes too, and the email verification with it: nothing but 'free' left.
  await pg!`UPDATE billing_payment_methods SET detached_at = now() WHERE org_id = ${id}`;
  await pg!`UPDATE bauth_user SET email_verified = false
             WHERE id IN (SELECT user_id FROM bauth_member WHERE organization_id = ${id})`;

  const res = await reclaimOrgTier(id, { id: 'usr_admin', reason: 'refund + card removed' });
  expect(res.status).toBe('reclaimed');
  expect(res.toTier).toBe('free');
  // At the floor the row is REMOVED, not stored as 'free' — that is what
  // currentAutoRank treats as "no row ⇒ on the floor", so a lingering row would
  // be a second source of truth.
  expect(await autoTier(id)).toBeNull();
  expect((await previewOrgTier(id)).currentTier).toBe('free');
});

dbTest('preview reports wouldAutoReclaim when every gate IS open', async () => {
  const id = await orgOnT2();
  await setCfg(K.TIER_RECLAIM, true);
  await cash(id, -5_000, 'refund');
  const preview = await previewOrgTier(id);
  expect(preview.overTier).toBe(true);
  // All three gates open ⇒ the sweep fixes this without a human, and the panel
  // should say so rather than pushing an operator to click a button for nothing.
  expect(preview.wouldAutoReclaim).toBe(true);
  expect(preview.enabled).toBe(true);
  expect(preview.mode).toBe('enforce');
});
