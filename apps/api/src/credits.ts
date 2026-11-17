// Prepaid credit engine. The org's balance is held in micro-dollars (µ$), the
// SAME unit billing.ts emits, so usage debits need no conversion.
//
// ONE primitive writes money: applyCreditAdjustment. Everything else in this
// file is a thin, typed wrapper over it. That is deliberate — the previous shape
// had two entry points with different guarantees, and both were wrong for the
// jobs they were about to be handed:
//
//   - useCredits() hard-coded type='usage', so a refund clawback or an admin
//     correction routed through it would appear in the customer's ledger as
//     sandbox consumption.
//   - addCredits() without a stripeEventId did a bare append+bump with NO
//     idempotency at all, so a retried manual grant (a backfill loop, an ops
//     re-run) silently granted twice.
//
// Correctness invariants, all enforced here and nowhere else:
//   - Every balance change is ONE transaction: claim a signed ledger row, move
//     the balance, backfill the balance snapshot. Never one without the other.
//     A caller that is ALREADY writing the thing being paid for (the metering
//     rows a usage debit answers for) may hand its open transaction in via
//     `tx`, so the usage row and the money it costs commit or vanish together.
//   - Every change carries a BUSINESS idempotency key naming what it pays for
//     (`evt:<id>`, `refund:<id>`, `dispute:<id>:withdrawn`, `topup:<attemptId>`,
//     `cycle:<org>:<ts>`, `legacy-trial:<org>:v1`, `admin:<ulid>`). Replay-safe
//     by construction, which is what makes ops re-runs and Stripe redelivery safe.
//   - The claim INSERT uses a TARGETLESS `ON CONFLICT DO NOTHING`, so it dedups
//     against BOTH unique keys (idempotency_key and the legacy stripe_event_id).
//     That is what lets new code share a dedup domain with rows written by the
//     old addCredits — including the synthetic `trial:<orgId>` keys already in
//     production.
//   - amount_micros is SIGNED. Positive credits, negative debits. Zero is refused.

import { db } from './db/client';
import { dbGlobal } from './db/global';
import { creditAccounts } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { createHash } from 'node:crypto';
import { cfgNumber, K } from './config';
import { isDisposableEmail } from './promoAbuse';

// 'dispute' and 'admin_adjustment' are new. Both are debits in practice but the
// type is what the customer's ledger and any accounting export will show, so it
// must never be collapsed into 'usage'.
export type LedgerType =
  | 'purchase' | 'usage' | 'grant' | 'refund' | 'dispute' | 'topup' | 'admin_adjustment' | 'promotion';

// The ONLY ledger types on which real Stripe cash moves. cash_delta_cents is
// accepted solely for these; a stray value on a bonus/promo/trial/grant/admin row
// is ignored, so bonus credit can never be counted as real money toward a
// spend-based tier (the anti-gaming invariant the tier engine depends on).
const CASH_LEDGER_TYPES = new Set<LedgerType>(['purchase', 'topup', 'refund', 'dispute']);

export type ActorType = 'system' | 'admin' | 'stripe' | 'user';

/**
 * An open drizzle transaction (or `db` itself). Structural — `execute` only —
 * because PostgresJsDatabase and PgTransaction share no nominal base, the same
 * shape billingGate.ts already uses for its Executor.
 */
export type CreditExecutor = { execute: (q: any) => Promise<any> };

export interface CreditAccount {
  orgId: string;
  balanceMicros: number;
  autoTopupEnabled: boolean;
  autoTopupThresholdMicros: number | null;
  autoTopupAmountMicros: number | null;
  autoTopupPaymentMethodId: string | null;
  autoTopupSuspendedAt: Date | null;
  autoTopupSuspendedReason: string | null;
  negativeSince: Date | null;
}

const EMPTY_ACCOUNT = (orgId: string): CreditAccount => ({
  orgId,
  balanceMicros: 0,
  autoTopupEnabled: false,
  autoTopupThresholdMicros: null,
  autoTopupAmountMicros: null,
  autoTopupPaymentMethodId: null,
  autoTopupSuspendedAt: null,
  autoTopupSuspendedReason: null,
  negativeSince: null,
});

// Read an org's account, defaulting a missing row to a zero balance.
export async function getAccount(orgId: string): Promise<CreditAccount> {
  const [row] = await db.select().from(creditAccounts).where(sql`${creditAccounts.orgId} = ${orgId}`).limit(1);
  if (!row) return EMPTY_ACCOUNT(orgId);
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    orgId,
    balanceMicros: Number(row.balanceMicros),
    autoTopupEnabled: row.autoTopupEnabled,
    autoTopupThresholdMicros: n(row.autoTopupThresholdMicros),
    autoTopupAmountMicros: n(row.autoTopupAmountMicros),
    autoTopupPaymentMethodId: row.autoTopupPaymentMethodId ?? null,
    autoTopupSuspendedAt: row.autoTopupSuspendedAt ?? null,
    autoTopupSuspendedReason: row.autoTopupSuspendedReason ?? null,
    negativeSince: row.negativeSince ?? null,
  };
}

export interface AdjustmentArgs {
  orgId: string;
  /** SIGNED µ$. Positive credits the org, negative debits it. Zero is refused. */
  amountMicros: number;
  type: LedgerType;
  /**
   * REQUIRED business idempotency key. Name the THING being paid for, never a
   * timestamp-of-convenience: the whole point is that a replay of the same
   * real-world event collapses to one ledger row.
   */
  idempotencyKey: string;
  /** Human-facing line in the customer's ledger. */
  description?: string;
  /** WHY. Mandatory for admin_adjustment — refused without it. */
  reason?: string;
  actorId?: string;
  actorType?: ActorType;
  /** The Stripe object this row answers for (pi_…, re_…, dp_…, cs_…). */
  externalRef?: string;
  /**
   * The REAL cash (in Stripe's unit, CENTS) that moved for this row, signed the
   * same direction as amountMicros. Deliberately NOT the credit granted: a $50
   * pack that grants $60 of wallet credit is +5000 cash, not +6000. Set ONLY on
   * rows where actual money moved (purchase, topup, refund, dispute); left NULL
   * (omitted) for bonus/trial/promotion/admin/usage rows, so tier qualification
   * counts real money paid, not bonus credit. Readers treat NULL as 0.
   */
  cashDeltaCents?: number;
  /**
   * Legacy dedup mirror. Set for Stripe-driven rows so a redelivery of an event
   * that the OLD code path already granted still dedups against
   * credit_ledger.stripe_event_id.
   */
  stripeEventId?: string;
  metadata?: Record<string, unknown>;
  /**
   * OPEN transaction to apply this adjustment in. When set, the ledger row and
   * the balance move join the caller's unit of work instead of opening their
   * own — so a metered interval and the debit that pays for it commit together
   * or not at all. Omit (the default) and this opens its own transaction, which
   * is what every pre-existing caller does.
   *
   * The caller owns commit/rollback. Do NOT pass a transaction that may still
   * fail for reasons unrelated to the money, unless losing the debit on that
   * failure is the intent.
   */
  tx?: CreditExecutor;
}

export interface AdjustmentResult {
  /** false == this exact key was already applied; the balance was NOT moved. */
  applied: boolean;
  balanceMicros: number;
  ledgerId: string | null;
}

/**
 * The single money-moving primitive. Atomic, idempotent, typed, attributed.
 *
 * Deliberately allows the balance to go NEGATIVE: a usage debit that outruns the
 * balance, a refund clawback on spent credit, and a dispute withdrawal all
 * legitimately end below zero. Blocking new spend is the gate's job
 * (billingGate.ts) and stopping running work is the reaper's (reconciler.ts).
 * Refusing the debit here would silently drop real money owed.
 */
export async function applyCreditAdjustment(args: AdjustmentArgs): Promise<AdjustmentResult> {
  const {
    orgId, amountMicros, type, idempotencyKey, description, reason,
    actorId, actorType, externalRef, stripeEventId, metadata, cashDeltaCents,
  } = args;
  // Real cash is int cents, and ONLY on rows where money actually moved. The
  // type allowlist is defense-in-depth: even if a caller passes cashDeltaCents on
  // a promotion/grant/admin row, we drop it so bonus credit can never masquerade
  // as real cash toward a spend-based tier.
  let cashCents: number | null = null;
  if (cashDeltaCents != null && Number.isFinite(cashDeltaCents)) {
    if (CASH_LEDGER_TYPES.has(type)) cashCents = Math.round(cashDeltaCents);
    else console.warn(`[credits] ignoring cashDeltaCents on non-cash type='${type}' key=${idempotencyKey}`);
  }

  if (!Number.isFinite(amountMicros) || Math.round(amountMicros) === 0) {
    throw new Error(`applyCreditAdjustment: amountMicros must be a non-zero finite number (got ${amountMicros})`);
  }
  if (!idempotencyKey) {
    throw new Error('applyCreditAdjustment: idempotencyKey is required');
  }
  // An unexplained manual balance change is unauditable. Enforced in code, not
  // as a NOT NULL, so pre-existing rows stay valid.
  if (type === 'admin_adjustment' && !(reason && actorId)) {
    throw new Error('applyCreditAdjustment: admin_adjustment requires both reason and actorId');
  }
  const delta = Math.round(amountMicros);

  const apply = async (tx: CreditExecutor): Promise<AdjustmentResult> => {
    // Claim first. TARGETLESS ON CONFLICT so EITHER unique key (idempotency_key
    // or the legacy stripe_event_id) blocks the insert and yields 0 rows.
    // balance_after_micros is backfilled below once we hold the post-move balance;
    // no reader can observe the placeholder because it never leaves this tx.
    const claimed = await tx.execute(sql`
      INSERT INTO credit_ledger (
        id, org_id, amount_micros, balance_after_micros, type, description,
        stripe_event_id, idempotency_key, actor_id, actor_type, reason, external_ref,
        cash_delta_cents, metadata, created_at
      )
      VALUES (
        ${'cl_' + ulid()}, ${orgId}, ${delta}, 0, ${type}, ${description ?? null},
        ${stripeEventId ?? null}, ${idempotencyKey}, ${actorId ?? null},
        ${actorType ?? 'system'}, ${reason ?? null}, ${externalRef ?? null},
        ${cashCents}, ${JSON.stringify(metadata ?? {})}::jsonb, now()
      )
      ON CONFLICT DO NOTHING
      RETURNING id
    `) as any[];

    if (claimed.length === 0) {
      // Already applied. Report the current balance without moving it.
      const cur = await getBalanceForUpdate(tx, orgId);
      return { applied: false, balanceMicros: cur, ledgerId: null };
    }

    const ledgerId = claimed[0].id as string;
    const balance = await bumpBalance(tx, orgId, delta);
    await tx.execute(sql`UPDATE credit_ledger SET balance_after_micros = ${balance} WHERE id = ${ledgerId}`);
    return { applied: true, balanceMicros: balance, ledgerId };
  };

  // Borrow the caller's transaction when one was handed in; otherwise own one.
  // Same statements either way — the ONLY difference is who decides to commit.
  return args.tx ? apply(args.tx) : db.transaction(apply);
}

// ── typed wrappers ────────────────────────────────────────────────────────

export interface AddCreditsArgs {
  orgId: string;
  amountMicros: number;       // positive
  type: LedgerType;
  description?: string;
  /** Doubles as the business idempotency key when idempotencyKey is absent. */
  stripeEventId?: string;
  idempotencyKey?: string;
  reason?: string;
  actorId?: string;
  actorType?: ActorType;
  externalRef?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Credit an org. Kept for call-site compatibility, now strictly idempotent: a
 * key is REQUIRED (explicitly, or via stripeEventId). The old "no key means just
 * append" branch is gone, because that is exactly how a re-run double-granted.
 */
export async function addCredits(args: AddCreditsArgs): Promise<{ applied: boolean; balanceMicros: number }> {
  if (!(args.amountMicros > 0)) {
    throw new Error(`addCredits: amountMicros must be > 0 (got ${args.amountMicros})`);
  }
  const key = args.idempotencyKey ?? args.stripeEventId;
  if (!key) throw new Error('addCredits: idempotencyKey or stripeEventId is required');
  const res = await applyCreditAdjustment({ ...args, amountMicros: args.amountMicros, idempotencyKey: key });
  return { applied: res.applied, balanceMicros: res.balanceMicros };
}

export interface UseCreditsResult {
  /**
   * false == this exact key was ALREADY applied (or the amount rounded to zero);
   * no ledger row was written and the balance did NOT move.
   *
   * A settlement MUST branch on this before it touches any counter that claims
   * to mirror the ledger. See the type doc below.
   */
  applied: boolean;
  balanceMicros: number;
}

/**
 * Debit an org for metered usage. `idempotencyKey` is required so a replayed
 * cycle (or a human replaying an un-applied debit from the warn log) collapses
 * instead of charging twice. The balance is allowed to go negative.
 *
 * Pass `tx` to settle inside the transaction that writes the metering rows.
 * That is what makes "metered" and "charged" the same event rather than two
 * hopeful steps: there is no window in which usage is recorded, the watermark
 * has advanced past it, and the money was never taken.
 *
 * WHY THIS RETURNS `applied` AND NOT JUST THE BALANCE. The claim INSERT dedups
 * on the idempotency key, so a replayed debit correctly moves NOTHING — but the
 * old signature (a bare balance) could not say so, and every settlement path
 * therefore added the amount to billing_usage_period_org.debited_micros
 * unconditionally. That column is the CASH TRUTH: it is what makes
 * reconcileAccruals an exact equality against credit_ledger rather than a
 * tolerance. One deduped debit inflates it, and the reconciler then reports
 * `ledger_mismatch` on billing that is actually correct — or, worse, buries a
 * real over-debit in that noise, on the very report that gates the enforcement
 * rollout. Dedup being rare today (the watermark compare-and-swap makes these
 * keys unique in practice) is exactly what makes it a latent corruption rather
 * than a visible one.
 */
export async function useCredits(args: {
  orgId: string;
  amountMicros: number;      // positive magnitude; written as a negative row
  idempotencyKey: string;
  description?: string;
  metadata?: Record<string, unknown>;
  tx?: CreditExecutor;
}): Promise<UseCreditsResult> {
  // Sub-µ$ amounts round to a zero-value row, which applyCreditAdjustment
  // refuses outright. Report the balance instead of throwing — and never open a
  // second connection while the caller holds a transaction open. Nothing was
  // written, so this is applied=false for the same reason a replay is.
  if (!(Math.round(args.amountMicros) > 0)) {
    const balanceMicros = args.tx
      ? await getBalance(args.tx, args.orgId)
      : (await getAccount(args.orgId)).balanceMicros;
    return { applied: false, balanceMicros };
  }
  const res = await applyCreditAdjustment({
    orgId: args.orgId,
    amountMicros: -Math.round(args.amountMicros),
    type: 'usage',
    idempotencyKey: args.idempotencyKey,
    description: args.description ?? 'sandbox usage',
    actorType: 'system',
    metadata: args.metadata,
    tx: args.tx,
  });
  return { applied: res.applied, balanceMicros: res.balanceMicros };
}

// Recent ledger rows for an org (newest first). Surfaces type/reason/external_ref
// so a customer can tell a usage debit from a refund clawback.
// `offset` and `types` page and filter the dashboard's activity list. `types`
// must already be validated by the caller; an empty list means all.
export async function getLedger(
  orgId: string,
  limit = 50,
  opts: { offset?: number; types?: readonly LedgerType[] } = {},
): Promise<any[]> {
  const lim = Math.min(Math.max(1, limit), 501);
  const off = Math.max(0, Math.trunc(opts.offset ?? 0));
  const types = opts.types ?? [];
  const typeFilter = types.length
    ? sql`AND type IN (${sql.join(types.map((t) => sql`${t}`), sql`, `)})`
    : sql``;
  const rows = await db.execute(sql`
    SELECT id, amount_micros, balance_after_micros, type, description, reason,
           external_ref, created_at, metadata->>'meter' AS meter
      FROM credit_ledger
     WHERE org_id = ${orgId} ${typeFilter}
     ORDER BY created_at DESC, id DESC
     LIMIT ${lim} OFFSET ${off}
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    amount_micros: Number(r.amount_micros),
    amount_usd: Number(r.amount_micros) / 1_000_000,
    balance_after_micros: Number(r.balance_after_micros),
    balance_after_usd: Number(r.balance_after_micros) / 1_000_000,
    type: r.type,
    description: r.description,
    reason: r.reason ?? null,
    external_ref: r.external_ref ?? null,
    // Which meter a usage debit settles ('volume_storage' for volumes); null
    // for sandbox usage and every other type.
    meter: r.meter ?? null,
    created_at: r.created_at,
  }));
}

// The mailbox behind an address, as the trial counts it: lowercase, no +tag,
// and for Gmail no dots (Gmail ignores both). Hashed so the ledger's key never
// holds the address itself. Without the folding, one inbox is endless trials:
// a+1@, a+2@, a.b@ all verify into the same mailbox.
export function trialEmailKey(email: string): string {
  return 'trial-email:' + mailboxHash(email);
}

/** sha256 hex of the folded mailbox (see trialEmailKey). Promotions key one-per-person on it too. */
export function mailboxHash(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf('@');
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return createHash('sha256').update(`${local}@${domain}`).digest('hex');
}

// One-time trial credit for a freshly created org. Idempotent per org via the
// synthetic `trial:<orgId>` key. That exact key string is LOAD-BEARING: rows in
// production were written with it under stripe_event_id, and the targetless
// ON CONFLICT above dedups against both columns, so re-calling this for an org
// that was granted by the old code path is still a no-op.
//
// With `email`, it is also once per MAILBOX (trialEmailKey as the idempotency
// key): delete the account, sign up again with the same address, and the new
// org gets nothing. The caller grants only to a verified address (auth/index.ts).
// Never throws — org creation must not fail because the grant hiccuped.
export async function grantTrialCredits(orgId: string, email?: string | null): Promise<void> {
  try {
    const usd = cfgNumber(K.TRIAL_CREDIT_USD);
    if (!(usd > 0)) return;
    // A disposable mailbox verifies as easily as a real one and is free to
    // mint by the thousand, each a fresh trial. The promo path already refuses
    // them (promotions.ts); the trial does too. The account itself is not
    // touched: it signs in, verifies and can buy credit like any other.
    if (email && isDisposableEmail(email)) {
      console.log(`[credits] trial skipped org=${orgId}: disposable mailbox domain`);
      return;
    }
    // Through dbGlobal: credit_ledger is a GLOBAL table (db/ownership.ts), and
    // every control plane serves /api/auth/*. On us-east `db` is the regional
    // database, whose replicated credit_ledger the app cannot write, so a
    // signup there got its org and never its trial.
    const res = await dbGlobal.transaction((tx) => applyCreditAdjustment({
      orgId,
      amountMicros: Math.round(usd * 1_000_000),
      type: 'grant',
      description: 'Trial credits',
      stripeEventId: `trial:${orgId}`,
      idempotencyKey: email ? trialEmailKey(email) : `trial:${orgId}`,
      metadata: { trial: true },
      tx,
    }));
    if (res.applied) console.log(`[credits] trial grant org=${orgId} $${usd}`);
  } catch (e: any) {
    console.warn(`[credits] trial grant failed org=${orgId}: ${e?.message ?? e}`);
  }
}

/**
 * Retroactive trial grant for an org that predates the signup hook. Separate key
 * namespace (`legacy-trial:<org>:v1`) from grantTrialCredits on purpose: an org
 * that already got the real signup grant must still be eligible for exactly one
 * backfill, and a second backfill campaign can mint `:v2` without colliding.
 */
export async function grantLegacyTrialCredits(
  orgId: string, usd: number, actorId: string,
): Promise<{ applied: boolean; balanceMicros: number }> {
  if (!(usd > 0)) throw new Error('grantLegacyTrialCredits: usd must be > 0');
  return addCredits({
    orgId,
    amountMicros: Math.round(usd * 1_000_000),
    type: 'grant',
    description: 'Retroactive trial credits',
    idempotencyKey: `legacy-trial:${orgId}:v1`,
    reason: 'billing-enforcement backfill',
    actorId,
    actorType: 'admin',
    metadata: { legacyTrial: true },
  });
}

// ── auto top-up settings ──────────────────────────────────────────────────

export interface AutoTopupSettings {
  enabled: boolean;
  thresholdMicros: number | null;
  amountMicros: number | null;
}

/**
 * Persist auto top-up settings. Writes ONLY the three settings columns and
 * deliberately leaves the suspension state alone — see clearAutoTopupSuspension
 * for the one path that re-arms a suspended account.
 *
 * Validation (amount, threshold, their relationship) lives at the API boundary
 * so the error reaches the user as a 400; this function is the storage step.
 */
export async function setAutoTopup(
  orgId: string, enabled: boolean, thresholdMicros: number | null, amountMicros: number | null,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, auto_topup_enabled, auto_topup_threshold_micros, auto_topup_amount_micros, updated_at)
    VALUES (${orgId}, 0, ${enabled}, ${thresholdMicros}, ${amountMicros}, now())
    ON CONFLICT (org_id) DO UPDATE SET
      auto_topup_enabled = ${enabled},
      auto_topup_threshold_micros = ${thresholdMicros},
      auto_topup_amount_micros = ${amountMicros},
      updated_at = now()
  `);
}

/** Point auto top-up at a saved card (or clear it when the card is removed). */
export async function setAutoTopupPaymentMethod(orgId: string, paymentMethodId: string | null): Promise<void> {
  await db.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, auto_topup_payment_method_id, updated_at)
    VALUES (${orgId}, 0, ${paymentMethodId}, now())
    ON CONFLICT (org_id) DO UPDATE SET
      auto_topup_payment_method_id = ${paymentMethodId},
      updated_at = now()
  `);
}

/**
 * Trip the circuit breaker. Called on a hard decline or on requires_action —
 * SCA needs the customer back ON-session, which a background sweep can never
 * satisfy, so retrying the same card every 60s would only pile up failed
 * PaymentIntents and card-issuer velocity flags.
 */
export async function suspendAutoTopup(orgId: string, reason: string): Promise<void> {
  // A HOLD is never downgraded: a decline arriving after an operator (or a
  // chargeback) paused the org must not rewrite the reason into one the
  // customer can clear by re-enabling.
  await db.execute(sql`
    UPDATE credit_accounts
       SET auto_topup_suspended_at = COALESCE(auto_topup_suspended_at, now()),
           auto_topup_suspended_reason = CASE
             WHEN (auto_topup_suspended_reason LIKE 'admin:%' OR auto_topup_suspended_reason LIKE 'dispute:%')
              AND NOT (${reason} LIKE 'admin:%' OR ${reason} LIKE 'dispute:%')
             THEN auto_topup_suspended_reason ELSE ${reason} END,
           updated_at = now()
     WHERE org_id = ${orgId}
  `);
}

/**
 * A HOLD is a pause an operator or a chargeback put on the org, as opposed to a
 * card failure the customer can fix by re-enabling. Only an operator lifts it
 * (POST /internal/admin/orgs/:id/auto-topup/resume).
 */
export function isAutoTopupHold(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && (reason.startsWith('admin:') || reason.startsWith('dispute:'));
}

/**
 * Re-arm after the customer fixes the card or completes authentication.
 *
 * NEVER lifts a HOLD. The customer route checks isAutoTopupHold() first, but on
 * a read taken before this statement: a chargeback or an operator pause landing
 * in between used to be erased by the customer's re-enable, and the next sweep
 * charged a disputed card. So the predicate lives in the same statement as the
 * clear. Returns false when a hold is in place (nothing was cleared), true when
 * the breaker is now open (cleared, or never tripped).
 */
export async function clearAutoTopupSuspension(orgId: string): Promise<boolean> {
  await db.execute(sql`
    UPDATE credit_accounts
       SET auto_topup_suspended_at = NULL,
           auto_topup_suspended_reason = NULL,
           updated_at = now()
     WHERE org_id = ${orgId}
       AND auto_topup_suspended_at IS NOT NULL
       AND NOT (COALESCE(auto_topup_suspended_reason, '') LIKE 'admin:%'
                OR COALESCE(auto_topup_suspended_reason, '') LIKE 'dispute:%')
  `);
  const rows = await db.execute(sql`
    SELECT auto_topup_suspended_reason AS reason FROM credit_accounts
     WHERE org_id = ${orgId} AND auto_topup_suspended_at IS NOT NULL
  `) as any[];
  return !(rows.length && isAutoTopupHold(rows[0].reason));
}

/**
 * The operator's resume: clears any suspension, a HOLD included. Only the admin
 * route (POST /internal/admin/orgs/:id/auto-topup/resume) calls this.
 */
export async function liftAutoTopupHold(orgId: string): Promise<void> {
  await db.execute(sql`
    UPDATE credit_accounts
       SET auto_topup_suspended_at = NULL,
           auto_topup_suspended_reason = NULL,
           updated_at = now()
     WHERE org_id = ${orgId}
  `);
}

// ── internals ─────────────────────────────────────────────────────────────

// UPSERT-then-return the org's balance after applying delta (signed), holding a
// row lock for the duration of the enclosing transaction. Also maintains
// negative_since — the reaper's grace clock: stamped when the balance crosses
// below zero, kept while it stays there, cleared the moment it recovers.
async function bumpBalance(tx: any, orgId: string, deltaMicros: number): Promise<number> {
  const rows = await tx.execute(sql`
    INSERT INTO credit_accounts (org_id, balance_micros, negative_since, updated_at)
    -- ::bigint on EVERY use. Without it Postgres infers int4 from the VALUES list
    -- and the arithmetic, capping any single adjustment at 2147483647 µ$ =
    -- $2147.483647 with a 22003 out-of-range error. balance_micros is int8, so the
    -- column was never the limit; the untyped bind was. A $3000 purchase would be
    -- charged, throw here, and (22003 being classed permanent) be acked 200 to
    -- Stripe: money taken, nothing granted, no retry.
    VALUES (${orgId}, ${deltaMicros}::bigint, CASE WHEN ${deltaMicros}::bigint < 0 THEN now() END, now())
    ON CONFLICT (org_id) DO UPDATE SET
      balance_micros = credit_accounts.balance_micros + ${deltaMicros}::bigint,
      negative_since = CASE
        WHEN credit_accounts.balance_micros + ${deltaMicros}::bigint >= 0 THEN NULL
        ELSE COALESCE(credit_accounts.negative_since, now())
      END,
      updated_at = now()
    RETURNING balance_micros
  `) as any[];
  return Number(rows[0].balance_micros);
}

// Unlocked read, for the no-op paths that only need a number to hand back.
async function getBalance(tx: CreditExecutor, orgId: string): Promise<number> {
  const rows = await tx.execute(sql`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`) as any[];
  return rows.length ? Number(rows[0].balance_micros) : 0;
}

async function getBalanceForUpdate(tx: any, orgId: string): Promise<number> {
  const rows = await tx.execute(sql`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId} FOR UPDATE`) as any[];
  return rows.length ? Number(rows[0].balance_micros) : 0;
}
