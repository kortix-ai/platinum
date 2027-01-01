// Automatic tier upgrades + milestone credit grants (Daytona-style).
//
// An org climbs a ladder (free < t1 < t2 < t3 < t4 < t5) as it verifies email and
// pays REAL cash — and, at milestones, receives one-time bonus credit.
// Everything here is gated by flags.tier_auto_upgrade (OFF ships inert) and driven
// by billing.tier_ladder / limits.tiers, all live-tunable.
//
// Hard invariants:
//   - NO HISTORICAL SPEND: paid rungs count only cash AT/AFTER
//     billing.tier_eligibility_started_at, and milestones fire only on genuine NEW
//     events (verification callback / new card / new signup) — existing orgs stay put
//     until they do something new post-rollout. We NEVER infer cash from wallet credit.
//   - REAL CASH ONLY (anti-gaming): spend rungs sum credit_ledger.cash_delta_cents,
//     which is NULL for promo/trial/bonus/admin credit. Bonus credit can't climb.
//   - RECLAIM-TO-QUALIFICATION: an org is set to the highest rung it CURRENTLY
//     qualifies for. A refund/chargeback/card-removal that revokes a condition can
//     lower an AUTO tier — never below the free floor, never a manual tier.
//     billing.tier_reclaim=false reverts to literal upgrades-only.
//   - DECIDE UNDER LOCK: read-signals → compute-target → write all happen in one tx
//     holding a per-org advisory lock, so a stale evaluator can't overwrite a fresher
//     one or restore a just-reclaimed tier.
//   - MILESTONES ONCE PER ORG *AND* PER USER: billing_milestone_claims carries two
//     unique constraints, so neither owner rotation nor org rotation can farm a bonus.
//   - DEDICATED STATE: the current auto tier lives in org_auto_tier (one row per org),
//     never in the admin-editable limits.org_overrides blob. Manual always wins; an
//     org with a manual tier/limit, or an internal/tombstoned org, is skipped. The
//     feature flag is a TRUE kill switch (config.ts stops applying auto tiers when off).
//   - FAIL-SAFE: a malformed ladder, a missing limits.tiers bundle, or any read error
//     → no change. Observe mode moves nothing (no tier change AND no credit).

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  cfgBool, cfgNumber, cfgString, cfgJson, K,
  refreshAutoTierOrg, orgIsAutoManaged,
  orgLimits, orgSpecLimits, orgPoolLimits, rootDiskCapGb, tierPoolCap,
} from './config';
import { applyCreditAdjustment, type CreditExecutor } from './credits';

type TierWindow = 'cumulative' | 'rolling30d';
export interface Rung {
  tier: string;
  rank: number;
  requires: { emailVerified?: boolean; savedCard?: boolean; cashPaidCents?: number; window?: TierWindow };
}
export interface Signals {
  emailVerified: boolean;
  hasCard: boolean;
  cashCumCents: number;
  cashRolling30dCents: number;
  ownerUserId: string | null;
}
type Milestone = 'email_verified' | 'card_linked';

// ── config readers (defensive) ─────────────────────────────────────────────

// Parse billing.tier_ladder into clean, rank-sorted rungs. Drops any malformed
// rung (non-string tier / non-finite rank). Returns [] on a wholly bad value —
// callers treat [] as "no ladder ⇒ no change", never a downgrade.
export function readLadder(): Rung[] {
  try {
    const raw = cfgJson<any>(K.TIER_LADDER);
    if (!Array.isArray(raw)) return [];
    const out: Rung[] = [];
    for (const r of raw) {
      if (!r || typeof r !== 'object') continue;
      const tier = typeof r.tier === 'string' ? r.tier : null;
      const rank = Number(r.rank);
      if (!tier || !Number.isFinite(rank)) continue;
      const req = (r.requires && typeof r.requires === 'object') ? r.requires : {};
      const window: TierWindow = req.window === 'rolling30d' ? 'rolling30d' : 'cumulative';
      out.push({
        tier, rank,
        requires: {
          emailVerified: req.emailVerified === true,
          savedCard: req.savedCard === true,
          cashPaidCents: Number.isFinite(Number(req.cashPaidCents)) ? Number(req.cashPaidCents) : 0,
          window,
        },
      });
    }
    return out.sort((a, b) => a.rank - b.rank);
  } catch { return []; }
}

// The rank an org sits at when it has NO auto-tier row (the free floor).
function baseRank(ladder: Rung[]): number {
  const free = ladder.find((r) => r.tier === 'free');
  return free ? free.rank : 0;
}

// Fail CLOSED: only the exact string 'enforce' enforces; anything else (including a
// typo that slipped past validation) is treated as the safe 'observe'.
function upgradeMode(): 'enforce' | 'observe' {
  return cfgString(K.TIER_UPGRADE_MODE) === 'enforce' ? 'enforce' : 'observe';
}

// Rollout cutoff for PAID qualification (billing.tier_eligibility_started_at).
// null = no cutoff (count all cash — dev only). Only cash at/after this counts.
function eligibilityCutoff(): string | null {
  const s = cfgString(K.TIER_ELIGIBILITY_STARTED_AT);
  return (s && s.trim() !== '' && Number.isFinite(Date.parse(s))) ? s : null;
}

// ── pure qualification (unit-tested) ───────────────────────────────────────

function rungMet(r: Rung, sig: Signals): boolean {
  if (r.requires.emailVerified && !sig.emailVerified) return false;
  if (r.requires.savedCard && !sig.hasCard) return false;
  const need = r.requires.cashPaidCents ?? 0;
  if (need > 0) {
    const have = r.requires.window === 'rolling30d' ? sig.cashRolling30dCents : sig.cashCumCents;
    if (have < need) return false;
  }
  return true;
}

// The highest-rank rung the signals satisfy. null only if the ladder is empty.
export function pickTier(ladder: Rung[], sig: Signals): Rung | null {
  let best: Rung | null = null;
  for (const r of ladder) {
    if (rungMet(r, sig) && (!best || r.rank > best.rank)) best = r;
  }
  return best;
}

// ── signal reads (fail-safe: null ⇒ skip this org) ─────────────────────────

// Reads run through the given executor so the evaluator can take them UNDER its
// per-org advisory lock (a stale pre-lock read is how two evaluators fight).
async function readSignals(exec: CreditExecutor, orgId: string): Promise<Signals | null> {
  // Exists, not internal, not tombstoned.
  const org = await exec.execute(sql`
    SELECT COALESCE(o.metadata->>'internal','') AS internal,
           (tb.org_id IS NOT NULL) AS tombstoned
      FROM bauth_organization o
      LEFT JOIN org_tombstones tb ON tb.org_id = o.id
     WHERE o.id = ${orgId}
     LIMIT 1
  `) as any[];
  if (!org.length) return null;                       // no such org
  if (org[0].internal === 'true') return null;        // internal/exempt — never auto-tiered
  if (org[0].tombstoned) return null;                 // soft-deleted

  // Email verification — prefer the OWNER's, else any member's.
  const em = await exec.execute(sql`
    SELECT COALESCE(bool_or(bu.email_verified) FILTER (WHERE bm.role = 'owner'),
                    bool_or(bu.email_verified)) AS verified,
           (array_agg(bu.id ORDER BY (bm.role = 'owner') DESC, bm.created_at ASC))[1] AS owner_user_id
      FROM bauth_member bm
      JOIN bauth_user bu ON bu.id = bm.user_id
     WHERE bm.organization_id = ${orgId}
  `) as any[];
  const emailVerified = em[0]?.verified === true;
  const ownerUserId = (em[0]?.owner_user_id as string | null) ?? null;

  const card = await exec.execute(sql`
    SELECT EXISTS(
      SELECT 1 FROM billing_payment_methods WHERE org_id = ${orgId} AND detached_at IS NULL
    ) AS has_card
  `) as any[];
  const hasCard = card[0]?.has_card === true;

  // Net REAL cash (cash_delta_cents already excludes bonus/promo/trial). Only cash
  // AT/AFTER the rollout cutoff counts — historical spend never auto-promotes an
  // existing org. The partial index credit_ledger_cash_org_idx makes both sums cheap.
  const cutoff = eligibilityCutoff();
  const cash = await exec.execute(sql`
    SELECT COALESCE(SUM(cash_delta_cents), 0) AS cum,
           COALESCE(SUM(cash_delta_cents) FILTER (WHERE created_at >= now() - interval '30 days'), 0) AS rolling
      FROM credit_ledger
     WHERE org_id = ${orgId} AND cash_delta_cents IS NOT NULL
       AND created_at >= COALESCE(${cutoff}::timestamptz, '-infinity'::timestamptz)
  `) as any[];

  return {
    emailVerified,
    hasCard,
    cashCumCents: Number(cash[0]?.cum ?? 0),
    cashRolling30dCents: Number(cash[0]?.rolling ?? 0),
    ownerUserId,
  };
}

async function currentAutoRank(exec: CreditExecutor, orgId: string, ladder: Rung[]): Promise<{ tier: string | null; rank: number }> {
  const rows = await exec.execute(sql`SELECT tier, rank FROM org_auto_tier WHERE org_id = ${orgId}`) as any[];
  if (rows.length) return { tier: rows[0].tier as string, rank: Number(rows[0].rank) };
  return { tier: null, rank: baseRank(ladder) };       // no row ⇒ on the free floor
}

// ── milestone credit (granted ONLY on genuine post-rollout events) ──────────

// The org's owner user id (owner first, then earliest member), for milestone dedup.
async function ownerUserId(orgId: string): Promise<string | null> {
  const rows = await db.execute(sql`
    SELECT (array_agg(user_id ORDER BY (role = 'owner') DESC, created_at ASC))[1] AS uid
      FROM bauth_member WHERE organization_id = ${orgId}
  `) as any[];
  return (rows[0]?.uid as string | null) ?? null;
}

// Atomic claim + grant. The claim row's TWO unique constraints (milestone+org,
// milestone+user) make this once-per-org AND once-per-user, so neither owner
// rotation nor org rotation can farm the bonus. Claim and wallet credit commit in
// ONE transaction. No-op when the amount is 0, there's no user, or it's a replay.
async function claimAndGrantMilestone(orgId: string, userId: string | null, m: Milestone, usd: number): Promise<boolean> {
  if (!(usd > 0) || !userId) return false;
  const micros = Math.round(usd * 1_000_000);
  let granted = false;
  await db.transaction(async (tx) => {
    const claimed = await tx.execute(sql`
      INSERT INTO billing_milestone_claims (id, milestone, org_id, user_id, amount_micros, created_at)
      VALUES (${'mc_' + ulid()}, ${m}, ${orgId}, ${userId}, ${micros}, now())
      ON CONFLICT DO NOTHING
      RETURNING id
    `) as any[];
    if (!claimed.length) return;                        // already claimed by this org or this user
    await applyCreditAdjustment({
      orgId,
      amountMicros: micros,
      type: 'grant',                                    // bonus → cash_delta_cents stays NULL
      description: m === 'email_verified' ? 'Email verified bonus' : 'Card linked bonus',
      idempotencyKey: `milestone:${m}:${orgId}`,
      metadata: { milestone: m, org_id: orgId, user_id: userId },
      tx,
    });
    granted = true;
  });
  if (granted) console.log(`[tier] milestone ${m} +$${usd} org=${orgId} user=${userId}`);
  return granted;
}

// Public event entry points — called by the triggers, NOT by the general sweep, so
// milestones fire only on NEW post-rollout events and never for legacy state.
// Flag-gated + enforce-only (observe grants nothing) + skip manual/internal orgs.
async function milestonesActive(orgId: string): Promise<boolean> {
  return cfgBool(K.TIER_AUTO_UPGRADE) && upgradeMode() === 'enforce' && orgIsAutoManaged(orgId);
}

// Grant the email milestone for a user who just verified (hook) or a verified
// new-signup owner. Verifies the user is actually email-verified first.
export async function grantEmailMilestone(orgId: string, userId: string): Promise<void> {
  try {
    if (!orgId || !userId || !(await milestonesActive(orgId))) return;
    const v = await db.execute(sql`SELECT email_verified FROM bauth_user WHERE id = ${userId}`) as any[];
    if (v[0]?.email_verified !== true) return;
    await claimAndGrantMilestone(orgId, userId, 'email_verified', cfgNumber(K.GRANT_EMAIL_VERIFIED_USD));
  } catch (e: any) { console.warn(`[tier] email milestone org=${orgId} failed: ${e?.message ?? e}`); }
}

// Grant the card milestone right after an org saves a NEW card.
export async function grantCardMilestone(orgId: string): Promise<void> {
  try {
    if (!orgId || !(await milestonesActive(orgId))) return;
    const owner = await ownerUserId(orgId);
    if (!owner) return;
    await claimAndGrantMilestone(orgId, owner, 'card_linked', cfgNumber(K.GRANT_CARD_LINKED_USD));
  } catch (e: any) { console.warn(`[tier] card milestone org=${orgId} failed: ${e?.message ?? e}`); }
}

// ── the tier write (dedicated table; manual is untouched elsewhere) ─────────

async function recordGrant(orgId: string, fromTier: string | null, toTier: string, rank: number, mode: 'enforce' | 'observe', snapshot: Record<string, unknown>, exec: CreditExecutor = db, actorType: 'system' | 'admin' = 'system'): Promise<void> {
  // ON CONFLICT DO NOTHING is a no-op for enforce rows (no matching unique) and, for
  // observe rows, collides on the partial unique billing_tier_grants_observe_once —
  // so concurrent observers dedup to one row per (org, target) without a race.
  await exec.execute(sql`
    INSERT INTO billing_tier_grants (id, org_id, from_tier, to_tier, rank, mode, snapshot, actor_type, created_at)
    VALUES (${'tg_' + ulid()}, ${orgId}, ${fromTier}, ${toTier}, ${rank}, ${mode}, ${JSON.stringify(snapshot)}::jsonb, ${actorType}, now())
    ON CONFLICT DO NOTHING
  `);
}

// ── the evaluator (every decision made UNDER a per-org lock) ────────────────

type EvalStatus = 'changed' | 'unchanged' | 'skipped' | 'failed';
interface EvalResult { status: EvalStatus; reason?: string; tier?: string }

// Reconcile ONE org's TIER to what it currently qualifies for. Milestones are NOT
// granted here (they're event-driven; see grantEmail/CardMilestone). The whole
// decision — read signals, read current tier, compute target, write tier + audit —
// runs in ONE transaction holding a per-org advisory lock, so a stale evaluator can
// never overwrite a fresher one (nor restore a just-reclaimed tier). Never throws;
// returns a structured result the admin surface can report accurately.
export async function evaluateOrgDetailed(orgId: string): Promise<EvalResult> {
  try {
    if (!orgId) return { status: 'skipped', reason: 'no org id' };
    if (!cfgBool(K.TIER_AUTO_UPGRADE)) return { status: 'skipped', reason: 'feature disabled' };
    if (!orgIsAutoManaged(orgId)) return { status: 'skipped', reason: 'manual override / internal' };
    const mode = upgradeMode();
    const ladder = readLadder();
    if (!ladder.length) return { status: 'skipped', reason: 'no ladder configured' };
    // Only rungs with a real limits.tiers bundle (free is the floor/default). A
    // bundle-less TOP rung must not stall the best BUNDLED rung the org earned.
    const tiers = cfgJson<Record<string, unknown>>(K.TIERS) || {};
    const bundled = ladder.filter((r) => r.tier === 'free' || !!tiers[r.tier]);
    const floor = baseRank(ladder);

    let result: EvalResult = { status: 'unchanged' };
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'tier:' + orgId}))`);
      const sig = await readSignals(tx, orgId);
      if (!sig) { result = { status: 'skipped', reason: 'org missing / internal / tombstoned' }; return; }
      const target = pickTier(bundled, sig);
      if (!target) { result = { status: 'unchanged', reason: 'no qualifying rung' }; return; }
      const cur = await currentAutoRank(tx, orgId, ladder);
      const delta = target.rank - cur.rank;
      if (delta === 0) { result = { status: 'unchanged', tier: cur.tier ?? 'free' }; return; }
      if (delta < 0 && !cfgBool(K.TIER_RECLAIM)) { result = { status: 'unchanged', reason: 'reclaim disabled', tier: cur.tier ?? 'free' }; return; }
      const snapshot = {
        emailVerified: sig.emailVerified, hasCard: sig.hasCard,
        cashCumCents: sig.cashCumCents, cashRolling30dCents: sig.cashRolling30dCents,
        direction: delta > 0 ? 'upgrade' : 'reclaim',
      };
      if (mode !== 'enforce') {                          // observe: log the decision, change nothing
        await recordGrant(orgId, cur.tier, target.tier, target.rank, 'observe', snapshot, tx);
        console.log(`[tier] observe: WOULD ${snapshot.direction} org=${orgId} ${cur.tier ?? 'free'} → ${target.tier}`);
        result = { status: 'unchanged', reason: 'observe mode', tier: cur.tier ?? 'free' };
        return;
      }
      if (target.rank <= floor) {
        await tx.execute(sql`DELETE FROM org_auto_tier WHERE org_id = ${orgId}`);
      } else {
        await tx.execute(sql`
          INSERT INTO org_auto_tier (org_id, tier, rank, updated_at)
          VALUES (${orgId}, ${target.tier}, ${target.rank}, now())
          ON CONFLICT (org_id) DO UPDATE SET tier = ${target.tier}, rank = ${target.rank}, updated_at = now()
        `);
      }
      await recordGrant(orgId, cur.tier, target.tier, target.rank, 'enforce', snapshot, tx);
      console.log(`[tier] ${snapshot.direction} org=${orgId} ${cur.tier ?? 'free'} → ${target.tier} (rank ${target.rank})`);
      result = { status: 'changed', tier: target.tier };
    });
    if (result.status === 'changed') await refreshAutoTierOrg(orgId);  // resolvers see it at once
    return result;
  } catch (e: any) {
    console.warn(`[tier] evaluate org=${orgId} failed: ${e?.message ?? e}`);
    return { status: 'failed', reason: e?.message ?? String(e) };
  }
}

// Boolean convenience for the sweep + triggers: did the tier change?
export async function evaluateOrg(orgId: string): Promise<boolean> {
  return (await evaluateOrgDetailed(orgId)).status === 'changed';
}

// Fire-and-forget entry point for event triggers (checkout, topup, card link/unlink,
// refund/dispute, email-verify). Never throws — a tier hiccup must not break a webhook.
export async function maybeEvaluateOrg(orgId: string): Promise<void> {
  try { await evaluateOrgDetailed(orgId); } catch { /* already swallowed */ }
}

// ── reclaim: read the gap, then close it on an operator's say-so ───────────
//
// Why this exists separately from the evaluator. A refund removes the cash that
// bought a rung, and evaluateOrgDetailed() reclaims it automatically — but ONLY
// through three gates that are all independently switchable:
// flags.tier_auto_upgrade, upgrade mode 'enforce', and billing.tier_reclaim. With
// any of them off (which is how this ships, and how a cautious rollout runs for
// months) a refunded org silently keeps a tier it no longer pays for, and nothing
// in the product says so. previewOrgTier() makes that gap visible and
// reclaimOrgTier() lets a human close it.

export interface TierPreview {
  /** flags.tier_auto_upgrade — the fleet-wide kill switch. */
  enabled: boolean;
  mode: 'enforce' | 'observe';
  /** billing.tier_reclaim — whether the engine is allowed to move an org DOWN. */
  reclaimEnabled: boolean;
  /** false ⇒ manual override / internal / tombstoned: the engine never touches it. */
  managed: boolean;
  currentTier: string;
  currentRank: number;
  qualifiesTier: string | null;
  qualifiesRank: number | null;
  /** The org sits ABOVE what its signals currently earn. */
  overTier: boolean;
  /** overTier AND every gate is open ⇒ the engine will fix this without a human. */
  wouldAutoReclaim: boolean;
  signals: { emailVerified: boolean; hasCard: boolean; cashPaidUsd: number; cashRolling30dUsd: number } | null;
  reason?: string;
}

/**
 * What the tier engine WOULD say about this org right now, without writing
 * anything. Reads the same signals, ladder and current rank the evaluator does,
 * so the answer cannot drift from the decision it predicts.
 */
export async function previewOrgTier(orgId: string): Promise<TierPreview> {
  const enabled = cfgBool(K.TIER_AUTO_UPGRADE);
  const mode = upgradeMode();
  const reclaimEnabled = cfgBool(K.TIER_RECLAIM);
  const base: TierPreview = {
    enabled, mode, reclaimEnabled, managed: false,
    currentTier: 'free', currentRank: 0,
    qualifiesTier: null, qualifiesRank: null,
    overTier: false, wouldAutoReclaim: false, signals: null,
  };
  try {
    if (!orgIsAutoManaged(orgId)) return { ...base, reason: 'manual override / internal' };
    const ladder = readLadder();
    if (!ladder.length) return { ...base, managed: true, reason: 'no ladder configured' };
    const tiers = cfgJson<Record<string, unknown>>(K.TIERS) || {};
    const bundled = ladder.filter((r) => r.tier === 'free' || !!tiers[r.tier]);
    const sig = await readSignals(db, orgId);
    if (!sig) return { ...base, reason: 'org missing / internal / tombstoned' };
    const cur = await currentAutoRank(db, orgId, ladder);
    const target = pickTier(bundled, sig);
    const overTier = !!target && target.rank < cur.rank;
    return {
      enabled, mode, reclaimEnabled, managed: true,
      currentTier: cur.tier ?? 'free',
      currentRank: cur.rank,
      qualifiesTier: target?.tier ?? null,
      qualifiesRank: target?.rank ?? null,
      overTier,
      wouldAutoReclaim: overTier && enabled && mode === 'enforce' && reclaimEnabled,
      signals: {
        emailVerified: sig.emailVerified, hasCard: sig.hasCard,
        cashPaidUsd: sig.cashCumCents / 100, cashRolling30dUsd: sig.cashRolling30dCents / 100,
      },
      ...(target ? {} : { reason: 'no qualifying rung' }),
    };
  } catch (e: any) {
    return { ...base, reason: e?.message ?? String(e) };
  }
}

interface ReclaimResult {
  status: 'reclaimed' | 'nothing_to_reclaim' | 'skipped' | 'failed';
  fromTier?: string;
  toTier?: string;
  rank?: number;
  reason?: string;
}

/**
 * Force an org down to the tier it currently qualifies for. The operator lever
 * behind a refund: the cash that bought the rung went back, so the rung goes back.
 *
 * ONE-WAY BY CONSTRUCTION. This can only ever LOWER a tier — if the org still
 * qualifies for what it holds (or for more), it is a no-op and reports so. That
 * is the property that makes it safe to expose as a button: no combination of
 * inputs turns it into a way to GRANT a tier, so it cannot be used to hand out
 * limits the signals do not support. Everything else the evaluator refuses, this
 * refuses too — a manual override, an internal org, a tombstoned org.
 *
 * It deliberately IGNORES billing.tier_reclaim and the observe/enforce mode: both
 * describe how much autonomy the ENGINE has, and a human clicking reclaim has
 * already supplied the judgement those flags withhold. It runs even with
 * flags.tier_auto_upgrade off, because an inert org_auto_tier row left standing is
 * exactly what re-grants an unearned tier the day the flag is switched back on.
 *
 * Same per-org advisory lock and same single transaction as the evaluator, so a
 * concurrent sweep cannot interleave and restore what this just removed.
 */
export async function reclaimOrgTier(
  orgId: string,
  actor: { id: string | null; reason: string },
): Promise<ReclaimResult> {
  try {
    if (!orgId) return { status: 'skipped', reason: 'no org id' };
    if (!orgIsAutoManaged(orgId)) return { status: 'skipped', reason: 'manual override / internal' };
    const ladder = readLadder();
    if (!ladder.length) return { status: 'skipped', reason: 'no ladder configured' };
    const tiers = cfgJson<Record<string, unknown>>(K.TIERS) || {};
    const bundled = ladder.filter((r) => r.tier === 'free' || !!tiers[r.tier]);
    const floor = baseRank(ladder);

    let result: ReclaimResult = { status: 'nothing_to_reclaim' };
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'tier:' + orgId}))`);
      const sig = await readSignals(tx, orgId);
      if (!sig) { result = { status: 'skipped', reason: 'org missing / internal / tombstoned' }; return; }
      const target = pickTier(bundled, sig);
      if (!target) { result = { status: 'skipped', reason: 'no qualifying rung' }; return; }
      const cur = await currentAutoRank(tx, orgId, ladder);
      // THE one-way gate. Everything below this line only ever removes.
      if (target.rank >= cur.rank) {
        result = { status: 'nothing_to_reclaim', fromTier: cur.tier ?? 'free', toTier: cur.tier ?? 'free', rank: cur.rank };
        return;
      }
      if (target.rank <= floor) {
        await tx.execute(sql`DELETE FROM org_auto_tier WHERE org_id = ${orgId}`);
      } else {
        await tx.execute(sql`
          INSERT INTO org_auto_tier (org_id, tier, rank, updated_at)
          VALUES (${orgId}, ${target.tier}, ${target.rank}, now())
          ON CONFLICT (org_id) DO UPDATE SET tier = ${target.tier}, rank = ${target.rank}, updated_at = now()
        `);
      }
      await recordGrant(orgId, cur.tier, target.tier, target.rank, 'enforce', {
        emailVerified: sig.emailVerified, hasCard: sig.hasCard,
        cashCumCents: sig.cashCumCents, cashRolling30dCents: sig.cashRolling30dCents,
        direction: 'reclaim', trigger: 'admin', actor_id: actor.id, reason: actor.reason,
      }, tx, 'admin');
      result = { status: 'reclaimed', fromTier: cur.tier ?? 'free', toTier: target.tier, rank: target.rank };
    });
    if (result.status === 'reclaimed') {
      await refreshAutoTierOrg(orgId);   // resolvers stop granting the old rung at once
      console.warn(`[tier] ADMIN reclaim org=${orgId} ${result.fromTier} → ${result.toTier} (${actor.reason})`);
    }
    return result;
  } catch (e: any) {
    console.warn(`[tier] admin reclaim org=${orgId} failed: ${e?.message ?? e}`);
    return { status: 'failed', reason: e?.message ?? String(e) };
  }
}

// Rotating cursor so a candidate set larger than one cycle's cap can't permanently
// starve its tail: each cycle resumes AFTER the last org processed and wraps to the
// start once it runs short. In-memory (per CP process) is enough — the goal is that
// EVERY candidate is eventually reached, and a restart just re-starts the rotation.
let sweepCursor = '';

// Periodic reconcile. Scopes to a DIRTY SET (F7), not the whole fleet: every
// already-tiered org (to catch reclaim / rolling-30d expiry) plus orgs with a
// recent cash row or a recently-added card. Email-verify is caught by its own
// event hook. Never throws.
export async function sweepTierUpgrades(): Promise<{ evaluated: number; upgraded: number }> {
  if (!cfgBool(K.TIER_AUTO_UPGRADE)) return { evaluated: 0, upgraded: 0 };
  const CAP = 5000;
  let ids: string[] = [];
  try {
    const rows = await db.execute(sql`
      SELECT org_id FROM (
        SELECT org_id FROM org_auto_tier
        UNION
        SELECT org_id FROM credit_ledger
          WHERE cash_delta_cents IS NOT NULL AND created_at >= now() - interval '2 days'
        UNION
        SELECT org_id FROM billing_payment_methods
          WHERE created_at >= now() - interval '2 days'
      ) u
      WHERE org_id > ${sweepCursor}
      ORDER BY org_id
      LIMIT ${CAP}
    `) as any[];
    ids = rows.map((r) => r.org_id as string);
    // Advance the cursor to the last org seen; wrap when the page didn't fill (so
    // the next cycle starts over and no org is skipped forever).
    sweepCursor = ids.length >= CAP ? (ids[ids.length - 1] ?? '') : '';
    if (ids.length >= CAP) console.warn(`[tier] sweep hit cap ${CAP}; resuming after ${ids[ids.length - 1]} next cycle`);
  } catch (e: any) {
    console.warn(`[tier] sweep candidate query failed: ${e?.message ?? e}`);
    return { evaluated: 0, upgraded: 0 };
  }
  let upgraded = 0;
  for (const id of ids) { if (await evaluateOrg(id)) upgraded++; }
  // Only a sweep that changed a tier is news: evaluated=N changed=0 printed ~5 times a minute (prod 2026-11-15).
  if (upgraded) console.log(`[tier] sweep evaluated=${ids.length} changed=${upgraded}`);
  return { evaluated: ids.length, upgraded };
}

// ── status for the dashboard / admin (works whether the flag is on or off) ──

interface TierStatus {
  enabled: boolean;
  managed: boolean;                 // false ⇒ manual/internal (no auto progression)
  currentTier: string;
  limits: { poolCpu: number; poolRamMb: number; poolDiskGb: number; poolGpus: number; maxCpu: number; maxRamMb: number; maxDiskGb: number; maxRootDiskGb?: number; inflight: number; templates: number };
  // Each rung carries its OWN resource bundle (same shape as the top-level `limits`
  // above) so the dashboard can show what that rung unlocks without a second call.
  // Resolved purely from limits.tiers[rung.tier] + global defaults (see
  // limitsForTier) — NOT the calling org's own overrides, since this describes what
  // the PLAN grants in general, not this org's effective limits.
  ladder?: Array<{ tier: string; rank: number; requires: Rung['requires']; met: boolean; current: boolean; limits: TierStatus['limits'] }>;
  next?: { tier: string; missing: string[] } | null;
  signals?: { emailVerified: boolean; hasCard: boolean; cashPaidUsd: number; cashRolling30dUsd: number };
}

function effectiveTier(orgId: string, ladder: Rung[]): { tier: string; managed: boolean } {
  // Mirror resolveOrgEntry's precedence without exporting internals: manual wins.
  try {
    const manual = (cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {})?.[orgId];
    if (manual && (manual.tier || !orgIsAutoManaged(orgId))) {
      return { tier: typeof manual.tier === 'string' ? manual.tier : 'custom', managed: false };
    }
  } catch { /* fall through */ }
  return { tier: 'free', managed: true };   // baseline; the auto tier is layered by the caller
}

function limitsOf(orgId: string): TierStatus['limits'] {
  const pool = orgPoolLimits(orgId);
  const spec = orgSpecLimits(orgId);
  const lim = orgLimits(orgId);
  return {
    poolCpu: pool.maxTotalCpu, poolRamMb: pool.maxTotalRamMb, poolDiskGb: pool.maxTotalDiskGb, poolGpus: pool.maxTotalGpus,
    maxCpu: spec.maxCpu, maxRamMb: spec.maxRamMb, maxDiskGb: spec.maxDiskGb,
    maxRootDiskGb: rootDiskCapGb(orgId),
    inflight: lim.inflight, templates: lim.templates,
  };
}

// The resource bundle a TIER NAME itself grants — limits.tiers[tier], falling back
// field-by-field to the same global config defaults orgPoolLimits/orgSpecLimits/
// orgLimits fall back to. Deliberately org-agnostic (no org override layer): this
// answers "what does rung X unlock", not "what does org Y currently have".
//
// Per-field fallback MIRRORS those resolvers exactly:
//   - POOL fields (poolCpu/poolRamMb/poolDiskGb/poolGpus): config.ts tierPoolCap, the one
//     resolver orgPoolLimits uses too. Always finite: there is no unlimited tier.
//   - spec + count fields (maxCpu/maxRamMb/maxDiskGb/inflight/templates): only a
//     finite value > 0 counts; 0/absent/NaN falls through to the default.
// A tier with no entry in limits.tiers (or a malformed tiers map) degrades to the
// all-default bundle — never thrown, never NaN, never omitted, so every ladder rung
// always carries a `limits` object. Exported (pure, config-cache-only — no org, no
// DB) so it's directly unit-testable without the DB-backed getTierStatus() path.
export function limitsForTier(tier: string): TierStatus['limits'] {
  const def = {
    poolCpu: cfgNumber(K.ORG_MAX_TOTAL_CPU), poolRamMb: cfgNumber(K.ORG_MAX_TOTAL_RAM_MB), poolDiskGb: cfgNumber(K.ORG_MAX_TOTAL_DISK_GB), poolGpus: tierPoolCap(null, 'maxTotalGpus'),
    maxCpu: cfgNumber(K.ORG_MAX_CPU), maxRamMb: cfgNumber(K.ORG_MAX_RAM_MB), maxDiskGb: cfgNumber(K.ORG_MAX_DISK_GB),
    inflight: cfgNumber(K.ORG_MAX_INFLIGHT), templates: cfgNumber(K.ORG_MAX_TEMPLATES),
  };
  try {
    const tiers = cfgJson<Record<string, any>>(K.TIERS) || {};
    const base = (tier && tiers[tier] && typeof tiers[tier] === 'object') ? tiers[tier] : {};
    const spec = (k: string, d: number): number => { const v = Number(base[k]); return (Number.isFinite(v) && v > 0) ? v : d; };
    return {
      poolCpu: tierPoolCap(tier, 'maxTotalCpu'), poolRamMb: tierPoolCap(tier, 'maxTotalRamMb'), poolDiskGb: tierPoolCap(tier, 'maxTotalDiskGb'), poolGpus: tierPoolCap(tier, 'maxTotalGpus'),
      maxCpu: spec('maxCpu', def.maxCpu), maxRamMb: spec('maxRamMb', def.maxRamMb), maxDiskGb: spec('maxDiskGb', def.maxDiskGb),
      inflight: spec('inflight', def.inflight), templates: spec('templates', def.templates),
    };
  } catch { return def; }
}

function missingFor(r: Rung, sig: Signals): string[] {
  const miss: string[] = [];
  if (r.requires.emailVerified && !sig.emailVerified) miss.push('Verify your email');
  if (r.requires.savedCard && !sig.hasCard) miss.push('Add a payment card');
  const need = r.requires.cashPaidCents ?? 0;
  if (need > 0) {
    const have = r.requires.window === 'rolling30d' ? sig.cashRolling30dCents : sig.cashCumCents;
    if (have < need) {
      const gap = (need - Math.max(0, have)) / 100;
      miss.push(`Pay $${gap.toFixed(2)} more${r.requires.window === 'rolling30d' ? ' (last 30 days)' : ''}`);
    }
  }
  return miss;
}

export async function getTierStatus(orgId: string): Promise<TierStatus> {
  const enabled = cfgBool(K.TIER_AUTO_UPGRADE);
  const eff = effectiveTier(orgId, readLadder());
  const limits = limitsOf(orgId);

  // Flag off, or a manual/internal org: current plan + limits only, no progression.
  if (!enabled || !eff.managed) {
    // Manual/internal → its own tier. Managed but flag off → 'free': the kill switch
    // stops applying the dormant auto-tier, so the reported tier matches the base
    // limits above (both revert together — no "T2 label over free limits" mismatch).
    const current = !eff.managed ? eff.tier : 'free';
    return { enabled, managed: eff.managed, currentTier: current, limits };
  }

  const sig = await readSignals(db, orgId);
  if (!sig) return { enabled, managed: false, currentTier: eff.tier, limits };  // internal/tombstoned

  const ladder = readLadder();
  const current = await resolvedManagedTier(orgId);
  const currentRank = (ladder.find((r) => r.tier === current)?.rank) ?? baseRank(ladder);
  const rungs = ladder.map((r) => ({
    tier: r.tier, rank: r.rank, requires: r.requires,
    met: rungMet(r, sig), current: r.tier === current,
    limits: limitsForTier(r.tier),
  }));
  const nextRung = ladder.filter((r) => r.rank > currentRank && !rungMet(r, sig)).sort((a, b) => a.rank - b.rank)[0]
    ?? ladder.filter((r) => r.rank > currentRank).sort((a, b) => a.rank - b.rank)[0] ?? null;

  return {
    enabled, managed: true, currentTier: current, limits,
    ladder: rungs,
    next: nextRung ? { tier: nextRung.tier, missing: missingFor(nextRung, sig) } : null,
    signals: {
      emailVerified: sig.emailVerified, hasCard: sig.hasCard,
      cashPaidUsd: sig.cashCumCents / 100, cashRolling30dUsd: sig.cashRolling30dCents / 100,
    },
  };
}

// The tier a managed org actually resolves to right now: its org_auto_tier row, or
// 'free' when it has none.
async function resolvedManagedTier(orgId: string): Promise<string> {
  try {
    const rows = await db.execute(sql`SELECT tier FROM org_auto_tier WHERE org_id = ${orgId}`) as any[];
    return rows.length ? (rows[0].tier as string) : 'free';
  } catch { return 'free'; }
}
