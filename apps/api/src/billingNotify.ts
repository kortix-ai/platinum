// Balance notifications — email + webhook when an org's prepaid credit balance
// crosses down through the low-water mark or hits zero.
//
// WHY this exists: the only signal an org had that it was out of credits was a
// dashboard banner, which renders only while somebody happens to have the tab
// open. No email, no webhook. An org discovered it was blocked by watching a
// create call 402, or by finding its sandboxes stopped.
//
// WHY NOT credit_accounts.alerted_mask (the obvious-looking reuse):
//   - That mask is scoped to a calendar MONTH and is reset on the 1st, so a
//     crisis spanning a month boundary re-mails mid-crisis.
//   - Its sweep (spendLimits.evaluateSpendLimits) only visits accounts with
//     usage_limit_micros OR usage_alert_micros set — i.e. orgs that opted into a
//     SPEND CAP or a spend alert. The orgs that need a "you are out of credits"
//     mail are exactly the ones that set neither, so it would never fire for them.
//   - It is a bitmask of *spend* thresholds. Balance is a different axis.
// So dedup lives in billing_notifications (PK (org_id, kind)), which is
// per-condition and not time-bucketed.
//
// EDGE-TRIGGERED, not level-triggered. A notification is sent when the balance
// CROSSES into a state, and can only be sent again after the balance RECOVERS
// above that state's threshold (which sets cleared_at, re-arming the row).
// Concretely:
//   notify balance_low        when 0 < balance < billing.low_balance_warn_usd
//   notify credits_exhausted  when balance <= 0
//   clear  balance_low        when balance >= low_balance_warn_usd
//   clear  credits_exhausted  when balance > 0
// Note the asymmetry: sliding from low → exhausted does NOT clear balance_low
// (that is not a recovery), so climbing back to a still-low balance does not
// re-mail. Only a genuine recovery re-arms it.
//
// ONLY notifies when enforcement is actually LIVE for the org
// (billingGate.billingEnforcedFor: flag on, in the allowlist scope, not
// internal). Warning about consequences that cannot happen is the exact bug
// being fixed elsewhere in this branch — with the flag off, nothing is blocked
// and nothing is stopped, so there is nothing to warn about.
//
// NEVER THROWS: the caller is the 60s billing loop. Every org is wrapped, and
// the function itself catches at the top level and returns counts.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { cfgBool, cfgNumber, cfgJson, K } from './config';
import { billingEnforcedFor } from './billingGate';
import { sendEmail, appBaseUrl } from './email/client';
import { renderBalanceEmail } from './email/templates/balance';
import { fireWebhook } from './webhookEmitter';

export type BalanceNotifyKind = 'balance_low' | 'credits_exhausted';

/**
 * Webhook event names for the two kinds.
 *
 * REQUIRED ONE-LINE CHANGE IN webhookEmitter.ts (not owned by this module): add
 * 'billing.credits_low' and 'billing.credits_exhausted' to WEBHOOK_EVENTS.
 * Until that lands, fireWebhook still DELIVERS these (it matches subscriptions
 * with an empty events list or '*'), but a customer cannot subscribe to them by
 * name because webhooks.ts validates subscriptions against that array. The cast
 * below is deliberate so this module compiles and works either way.
 */
export const BALANCE_WEBHOOK_EVENT: Record<BalanceNotifyKind, string> = {
  balance_low: 'billing.credits_low',
  credits_exhausted: 'billing.credits_exhausted',
};

// Upper bound on notifications CLAIMED per sweep. A fleet-wide enforcement flip
// can put thousands of never-funded orgs into 'credits_exhausted' at once; this
// spreads the fan-out over successive 60s cycles instead of handing a mail
// provider (and our sender reputation) a single huge burst. Un-notified orgs are
// picked up next cycle — the claim is durable, so nothing is lost.
const MAX_CLAIMS_PER_SWEEP = 100;
// Concurrent recipient sends. The provider call is ~100-300ms; 5 at a time keeps
// a 200-member org from opening 200 sockets.
const SEND_CONCURRENCY = 5;
// A claimed notice whose send failed is retried by later sweeps while its
// condition stands, for at most a day, with the gap doubling from 5 minutes
// (5, 10, 20, 40 … minutes: about nine attempts). Notices retried per sweep:
const MAX_RETRIES_PER_SWEEP = 50;

export interface BalanceStateInput {
  balanceMicros: number;
  /** billing.low_balance_warn_usd in µ$. 0 = warn only at exhaustion. */
  warnMicros: number;
  /** A balance_low row exists with cleared_at IS NULL. */
  lowActive: boolean;
  /** A credits_exhausted row exists with cleared_at IS NULL. */
  exhaustedActive: boolean;
}

export interface BalanceActions {
  /** The kind to notify on, or null when the org is in no notifiable state (or already notified). */
  notify: BalanceNotifyKind | null;
  /** Kinds whose condition has RECOVERED and whose row should be re-armed. */
  clear: BalanceNotifyKind[];
}

/**
 * Pure decision function — the whole edge-trigger policy in one testable place.
 *
 * The DB claim (claimNotification below) re-checks the same invariant
 * atomically, so this is the readable statement of intent and the cheap filter,
 * not the sole guard: two CP processes sweeping concurrently (blue-green
 * SO_REUSEPORT co-bind) cannot both send, because only one of them wins the
 * conditional upsert.
 */
export function decideBalanceActions(s: BalanceStateInput): BalanceActions {
  const bal = s.balanceMicros;
  const warn = Math.max(0, s.warnMicros);

  // Which state is the balance in right now? Exhausted wins — an org at or below
  // zero is not "low", it is stopped, and it must not get the softer mail.
  const state: BalanceNotifyKind | null =
    bal <= 0 ? 'credits_exhausted'
    : (warn > 0 && bal < warn) ? 'balance_low'
    : null;

  // Recovery is judged per kind against that kind's own threshold, independent of
  // the current state. Sliding low → exhausted is NOT a recovery for low.
  const clear: BalanceNotifyKind[] = [];
  if (s.exhaustedActive && bal > 0) clear.push('credits_exhausted');
  if (s.lowActive && warn > 0 && bal >= warn) clear.push('balance_low');
  // A warn threshold of 0 means "low" is not a state we track at all; any active
  // row from a previous non-zero threshold is stale, so re-arm it.
  if (s.lowActive && warn === 0) clear.push('balance_low');

  const alreadyActive = state === 'credits_exhausted' ? s.exhaustedActive : state === 'balance_low' ? s.lowActive : false;
  return { notify: state && !alreadyActive ? state : null, clear };
}

export interface BalanceNotification {
  orgId: string;
  kind: BalanceNotifyKind;
  balanceMicros: number;
  negativeSince: Date | null;
}

export interface SweepDeps {
  /** Restrict the sweep to these org ids (tests; also usable for a targeted re-run). */
  only?: string[];
  /**
   * Enforcement predicate. Defaults to billingGate.billingEnforcedFor.
   *
   * Supplying it REPLACES the enforcement decision wholesale, including the
   * global `flags.billing_enforced` short-circuit below — the caller has taken
   * responsibility for deciding who is enforced. That is what lets a test drive
   * this against a real database without flipping a live, fleet-wide money flag.
   */
  enforcedFor?: (orgId: string) => Promise<boolean>;
  /**
   * Delivery hook. When supplied it is AWAITED (deterministic for tests and for
   * a caller that wants to know the mail went out); a throw is a failed send.
   * When absent, production delivery is fired in the background so a slow mail
   * provider can never stall the 60s billing loop. Either way the claim records
   * the attempt and only a successful send marks the notice delivered, so a
   * failed send is retried by a later sweep (bounded, see retryBalanceNotices)
   * and a delivered one is never sent again.
   */
  notify?: (n: BalanceNotification) => Promise<void>;
}

export interface SweepResult {
  /** Orgs examined this cycle. */
  candidates: number;
  /** Notifications claimed (and therefore dispatched). */
  notified: number;
  /** Earlier notices whose send had failed, dispatched again this cycle. */
  retried: number;
  /** Rows re-armed because the balance recovered. */
  cleared: number;
  /** Orgs in a notifiable state that enforcement is not live for (nothing sent). */
  skippedNotEnforced: number;
  /** Per-org failures, swallowed. */
  errors: number;
  /** True when MAX_CLAIMS_PER_SWEEP capped the fan-out; the rest go next cycle. */
  clamped: boolean;
  /** True when the sweep did nothing because enforcement is globally off. */
  disabled: boolean;
}

const EMPTY: SweepResult = {
  candidates: 0, notified: 0, retried: 0, cleared: 0, skippedNotEnforced: 0,
  errors: 0, clamped: false, disabled: false,
};

/**
 * One pass. Call from the 60s billing loop.
 *
 * Cost: one candidate query (bounded by the allowlist when a pilot scope is set)
 * plus, per org that is actually in a notifiable state and not already notified,
 * one enforcement lookup and one conditional upsert. Steady state on a funded
 * fleet is a single query that returns nothing.
 */
export async function sweepBalanceNotifications(deps: SweepDeps = {}): Promise<SweepResult> {
  const res: SweepResult = { ...EMPTY };
  try {
    // Global kill-switch first: with enforcement off, no org can be blocked or
    // reaped, so there is nothing to warn anyone about and we do zero DB work.
    // Skipped when the caller injected its own enforcement predicate (see SweepDeps).
    if (!deps.enforcedFor && !cfgBool(K.BILLING_ENFORCED)) return { ...res, disabled: true };

    const warnMicros = Math.max(0, Math.round(cfgNumber(K.LOW_BALANCE_WARN_USD) * 1_000_000));
    const rows = await loadCandidates(warnMicros, deps.only);
    res.candidates = rows.length;
    if (!rows.length) return res;

    const enforcedFor = deps.enforcedFor ?? ((orgId: string) => billingEnforcedFor(orgId));
    // Captured before this cycle claims anything, so a notice claimed below is
    // not also picked up as a retry in the same pass.
    const retryCutoff = new Date();

    for (const row of rows) {
      try {
        const balanceMicros = Number(row.balance_micros ?? 0);
        const actions = decideBalanceActions({
          balanceMicros,
          warnMicros,
          lowActive: row.low_active === true,
          exhaustedActive: row.exhausted_active === true,
        });

        // Clears run regardless of enforcement scope: re-arming only ever makes a
        // FUTURE notification possible, and a row left active while the balance is
        // healthy would suppress the next real crossing.
        for (const kind of actions.clear) {
          if (await clearNotification(row.org_id, kind)) res.cleared++;
        }

        if (!actions.notify) continue;
        if (res.notified >= MAX_CLAIMS_PER_SWEEP) { res.clamped = true; continue; }
        if (!(await enforcedFor(row.org_id))) { res.skippedNotEnforced++; continue; }

        // Atomic claim: exactly one process gets the row transition, so a
        // blue-green overlap cannot double-send.
        if (!(await claimNotification(row.org_id, actions.notify, balanceMicros))) continue;
        res.notified++;

        const n: BalanceNotification = {
          orgId: row.org_id,
          kind: actions.notify,
          balanceMicros,
          negativeSince: row.negative_since ? new Date(row.negative_since) : null,
        };
        if (deps.notify) { if (!(await dispatch(n, deps.notify, true))) res.errors++; }
        else void dispatch(n, undefined, true);
      } catch (e: any) {
        res.errors++;
        console.warn(`[billing-notify] ${row?.org_id}: ${e?.message ?? e}`);
      }
    }
    await retryBalanceNotices(res, deps, enforcedFor, retryCutoff);
    if (res.notified || res.retried || res.cleared || res.errors) {
      console.log(`[billing-notify] candidates=${res.candidates} notified=${res.notified} retried=${res.retried} cleared=${res.cleared} skipped_not_enforced=${res.skippedNotEnforced} errors=${res.errors}${res.clamped ? ' (clamped)' : ''}`);
    }
    return res;
  } catch (e: any) {
    // Anything structural (query error, config blow-up) — log and report, never
    // propagate into the billing loop.
    console.warn(`[billing-notify] sweep failed: ${e?.message ?? e}`);
    return { ...res, errors: res.errors + 1 };
  }
}

// ── candidate query ─────────────────────────────────────────────────────────

/**
 * Orgs that are either in a notifiable balance state OR carry an un-cleared
 * notification row (so a recovery can be observed and re-armed).
 *
 * A missing credit_accounts row reads as a $0 balance — the same COALESCE
 * creditGateBlocked uses — because an org that was never granted or never
 * purchased is precisely the org that gets blocked the instant enforcement goes
 * live, and it is the population with no other signal at all.
 *
 * Except when no owner has verified their address. That is a fresh email
 * signup: its trial waits for verification (auth/index.ts), so it would be
 * told "credits exhausted" minutes after signing up, at an address nobody has
 * shown is theirs. An org that ever held credit keeps every notice.
 *
 * Excluded, matching the gate's own exemptions: the warm pool, orgs flagged
 * internal or postpaid (neither is blocked or stopped at $0, so both emails
 * would threaten what never happens), and soft-deleted tenants (org_tombstones). Scoped to
 * billing.enforce_org_allowlist when that pilot list is non-empty, which also
 * keeps this query small during a staged rollout.
 */
async function loadCandidates(warnMicros: number, only?: string[]): Promise<any[]> {
  const scope = onlyScope(only) ?? allowlistScope();
  const rows = await db.execute(sql`
    WITH n AS (
      SELECT org_id,
             bool_or(kind = 'balance_low'       AND cleared_at IS NULL) AS low_active,
             bool_or(kind = 'credits_exhausted' AND cleared_at IS NULL) AS exhausted_active
        FROM billing_notifications
       WHERE kind IN ('balance_low', 'credits_exhausted')
       GROUP BY org_id
    )
    SELECT o.id AS org_id,
           COALESCE(ca.balance_micros, 0)::bigint AS balance_micros,
           ca.negative_since,
           COALESCE(n.low_active, false)       AS low_active,
           COALESCE(n.exhausted_active, false) AS exhausted_active
      FROM bauth_organization o
      LEFT JOIN credit_accounts ca ON ca.org_id = o.id
      LEFT JOIN n ON n.org_id = o.id
     WHERE o.id <> 'org_pool_warm_internal'
       AND COALESCE(o.metadata->>'internal', '') <> 'true'
       AND COALESCE(o.metadata->>'postpaid', '') <> 'true'
       AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = o.id)
       AND (
             ca.org_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
                      WHERE m.organization_id = o.id AND m.role = 'owner' AND u.email_verified)
           )
       AND (
             COALESCE(ca.balance_micros, 0) <= ${warnMicros}
          OR COALESCE(n.low_active, false)
          OR COALESCE(n.exhausted_active, false)
           )
       ${scope}
     ORDER BY COALESCE(ca.balance_micros, 0) ASC, o.id
  `);
  return rows as any[];
}

// Org-id array literal for `= ANY(...)`. Ids are validated against
// /^[A-Za-z0-9_-]+$/ before they reach the literal, so a comma, brace or quote
// can never break out of it — the config validator now refuses such values on
// write, and this filter refuses them on read (rows predating the validator).
const ID_OK = /^[A-Za-z0-9_-]+$/;
function idArrayLiteral(ids: string[]): string | null {
  const clean = ids.filter((s) => typeof s === 'string' && ID_OK.test(s));
  return clean.length ? '{' + clean.join(',') + '}' : null;
}

function onlyScope(only?: string[]) {
  if (!only) return null;
  const lit = idArrayLiteral(only);
  // An explicit-but-empty/unusable scope must match NOTHING, never everything.
  if (!lit) return sql`AND false`;
  return sql`AND o.id = ANY(${lit}::text[])`;
}

function allowlistScope() {
  const raw = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  const lit = Array.isArray(raw) ? idArrayLiteral(raw) : null;
  return lit ? sql`AND o.id = ANY(${lit}::text[])` : sql``;
}

// ── dedup claims ────────────────────────────────────────────────────────────

/**
 * Claim the right to notify (org, kind), atomically.
 *
 * Returns true only when the row transitioned from absent or re-armed
 * (cleared_at IS NOT NULL) into active. If the row is already active the
 * ON CONFLICT UPDATE is skipped by its WHERE and RETURNING yields nothing — so
 * a duplicate send is impossible even with concurrent sweeps.
 */
async function claimNotification(orgId: string, kind: BalanceNotifyKind, balanceMicros: number): Promise<boolean> {
  // The claim also opens the delivery record: undelivered, attempted now. Only a
  // successful send sets delivered_at (markDelivered), so a send that fails
  // leaves the notice for retryBalanceNotices instead of losing it.
  const claimed = await db.execute(sql`
    INSERT INTO billing_notifications
      (org_id, kind, notified_at, balance_at_notify, cleared_at, delivered_at, delivery_attempted_at)
    VALUES (${orgId}, ${kind}, now(), ${balanceMicros}, NULL, NULL, now())
    ON CONFLICT (org_id, kind) DO UPDATE
       SET notified_at = now(), balance_at_notify = ${balanceMicros}, cleared_at = NULL,
           delivered_at = NULL, delivery_attempted_at = now()
     WHERE billing_notifications.cleared_at IS NOT NULL
    RETURNING org_id
  `) as any[];
  return claimed.length > 0;
}

/** Send one claimed notice and record the outcome. Never throws. */
async function dispatch(
  n: BalanceNotification, hook: SweepDeps['notify'], webhook: boolean,
): Promise<boolean> {
  let ok: boolean;
  try {
    if (hook) { await hook(n); ok = true; }
    else ok = await deliver(n, webhook);
  } catch (e: any) {
    console.warn(`[billing-notify] deliver ${n.orgId}/${n.kind}: ${e?.message ?? e}`);
    ok = false;
  }
  if (!ok) {
    console.warn(`[billing-notify] ${n.orgId}/${n.kind} not delivered — a later sweep retries it`);
    return false;
  }
  try {
    await db.execute(sql`
      UPDATE billing_notifications SET delivered_at = now()
       WHERE org_id = ${n.orgId} AND kind = ${n.kind} AND cleared_at IS NULL AND delivered_at IS NULL
    `);
  } catch (e: any) {
    console.warn(`[billing-notify] ${n.orgId}/${n.kind} delivered but not recorded: ${e?.message ?? e}`);
  }
  return true;
}

/**
 * Re-send balance notices whose send failed. Eligible while the condition still
 * stands (not cleared), for a day after the claim, with the gap since the last
 * attempt doubling (never under 5 minutes): bounded, and spaced out enough that
 * a provider outage does not turn into a retry storm. The conditional UPDATE is
 * the claim, so two control planes sweeping together cannot both re-send.
 *
 * `delivery_attempted_at IS NOT NULL` keeps rows claimed before delivery was
 * recorded out of it: those were sent fire-and-forget and must not be re-sent.
 * The webhook is not re-fired; the webhook subsystem retries on its own.
 */
async function retryBalanceNotices(
  res: SweepResult, deps: SweepDeps, enforcedFor: (orgId: string) => Promise<boolean>, cutoff: Date,
): Promise<void> {
  const scope = deps.only ? onlyScope(deps.only) : allowlistScope();
  let due: any[];
  try {
    due = await db.execute(sql`
      UPDATE billing_notifications n
         SET delivery_attempted_at = now()
        FROM (
          SELECT o.id AS org_id, b.kind
            FROM billing_notifications b
            JOIN bauth_organization o ON o.id = b.org_id
           WHERE b.kind IN ('balance_low', 'credits_exhausted')
             AND COALESCE(o.metadata->>'postpaid', '') <> 'true'
             AND b.cleared_at IS NULL AND b.delivered_at IS NULL
             AND b.delivery_attempted_at IS NOT NULL
             AND b.delivery_attempted_at < ${cutoff.toISOString()}::timestamptz
             AND b.notified_at > now() - interval '24 hours'
             AND b.delivery_attempted_at < now()
                 - GREATEST(interval '5 minutes', b.delivery_attempted_at - b.notified_at)
             ${scope}
           ORDER BY b.notified_at
           LIMIT ${MAX_RETRIES_PER_SWEEP}
           FOR UPDATE OF b SKIP LOCKED
        ) d
       WHERE n.org_id = d.org_id AND n.kind = d.kind
      RETURNING n.org_id, n.kind
    `) as any[];
  } catch (e: any) {
    res.errors++;
    console.warn(`[billing-notify] retry scan failed: ${e?.message ?? e}`);
    return;
  }
  for (const row of due) {
    try {
      if (!(await enforcedFor(row.org_id))) continue;
      const acct = (await db.execute(sql`
        SELECT COALESCE(balance_micros, 0)::bigint AS balance_micros, negative_since
          FROM credit_accounts WHERE org_id = ${row.org_id}
      `) as any[])[0];
      res.retried++;
      const n: BalanceNotification = {
        orgId: row.org_id,
        kind: row.kind,
        balanceMicros: Number(acct?.balance_micros ?? 0),
        negativeSince: acct?.negative_since ? new Date(acct.negative_since) : null,
      };
      if (deps.notify) { if (!(await dispatch(n, deps.notify, false))) res.errors++; }
      else void dispatch(n, undefined, false);
    } catch (e: any) {
      res.errors++;
      console.warn(`[billing-notify] retry ${row.org_id}/${row.kind}: ${e?.message ?? e}`);
    }
  }
}

/** Re-arm: mark the condition recovered. Idempotent; true when it actually moved. */
async function clearNotification(orgId: string, kind: BalanceNotifyKind): Promise<boolean> {
  const updated = await db.execute(sql`
    UPDATE billing_notifications SET cleared_at = now()
     WHERE org_id = ${orgId} AND kind = ${kind} AND cleared_at IS NULL
    RETURNING org_id
  `) as any[];
  return updated.length > 0;
}

// ── delivery ────────────────────────────────────────────────────────────────

// The dashboard hash-routes its tabs; the balance/top-up panel is under Billing.
export const manageUrl = () => `${appBaseUrl()}/dashboard#billing`;

/**
 * Owner/admin emails for an org. Deliberately NOT every member: this mail asks
 * someone to spend money, and a plain member can neither buy credits nor change
 * limits (see canManageBilling in api/billing.ts). Best-effort — a query failure
 * yields no recipients and the webhook still fires.
 */
export async function billingContactEmails(orgId: string): Promise<string[]> {
  try {
    const rows = (await db.execute(sql`
      SELECT DISTINCT u.email
        FROM bauth_member m
        JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${orgId}
         AND m.role IN ('owner', 'admin')
         AND u.email IS NOT NULL
    `)) as any[];
    return rows.map((r) => r.email).filter(Boolean);
  } catch (e: any) {
    console.warn(`[billing-notify] recipients ${orgId}: ${e?.message ?? e}`);
    return [];
  }
}

/**
 * Fire the webhook (first attempt only), then mail the billing contacts.
 * Resolves true only when every owner/admin email was accepted (or there is
 * nobody to email), so a mail outage leaves the notice to be retried.
 */
async function deliver(n: BalanceNotification, webhook = true): Promise<boolean> {
  const graceMinutes = cfgNumber(K.NEGATIVE_GRACE_MINUTES);
  const graceDeadlineIso = n.negativeSince
    ? new Date(n.negativeSince.getTime() + graceMinutes * 60_000).toISOString()
    : null;
  const balanceUsd = n.balanceMicros / 1_000_000;

  // fireWebhook is itself fire-and-forget and swallows its own errors.
  if (webhook) fireWebhook(n.orgId, BALANCE_WEBHOOK_EVENT[n.kind] as any, {
    balance_micros: n.balanceMicros,
    balance_usd: balanceUsd,
    threshold_usd: cfgNumber(K.LOW_BALANCE_WARN_USD),
    ...(n.kind === 'credits_exhausted'
      ? {
          negative_since: n.negativeSince ? n.negativeSince.toISOString() : null,
          grace_minutes: graceMinutes,
          grace_deadline: graceDeadlineIso,
          // Say what actually happens, so an integrator doesn't build a
          // "your data was deleted" alert on top of this.
          action: 'sandboxes_stopped_after_grace',
        }
      : {}),
  });

  const emails = await billingContactEmails(n.orgId);
  if (!emails.length) {
    console.warn(`[billing-notify] ${n.orgId}/${n.kind}: no owner/admin email — webhook only`);
    return true;
  }
  const build = (to: string) =>
    n.kind === 'credits_exhausted'
      ? renderBalanceEmail({ kind: 'credits_exhausted', balanceUsd, graceMinutes, graceDeadlineIso, manageUrl: manageUrl(), recipientEmail: to })
      : renderBalanceEmail({ kind: 'balance_low', balanceUsd, thresholdUsd: cfgNumber(K.LOW_BALANCE_WARN_USD), manageUrl: manageUrl(), recipientEmail: to });

  // Bounded fan-out: a 200-member org must not open 200 provider sockets, and a
  // hung provider must not hold the whole list open at once.
  let allSent = true;
  for (let i = 0; i < emails.length; i += SEND_CONCURRENCY) {
    const slice = emails.slice(i, i + SEND_CONCURRENCY);
    const results = await Promise.all(slice.map((to) => {
      const m = build(to);
      return sendEmail({ to, subject: m.subject, html: m.html, text: m.text, category: 'billing-balance' })
        .catch(() => ({ sent: false }));
    }));
    // `skipped` is a deploy with no mail provider: retrying cannot change that.
    if (results.some((r: { sent: boolean; skipped?: boolean }) => !r.sent && !r.skipped)) allSent = false;
  }
  return allSent;
}

// ── auto top-up pauses ──────────────────────────────────────────────────────
// Unlike the balance notices above, these are NOT gated on enforcement: a pause
// means a charge the customer asked for did not happen, which matters whether or
// not a negative balance would block them. The caller (autoTopup.ts) has already
// claimed the (org, kind) row and records the result, so this only delivers.

export type TopupPauseCause = 'authentication' | 'card' | 'daily_cap' | 'other';

/**
 * Send one pause notice. The webhook fires only when `webhook` is set (the first
 * attempt), since the webhook subsystem retries on its own; the email is what a
 * retry re-sends. Resolves true only when every owner/admin email was accepted
 * by the provider (or there is nobody to email), so a mail outage leaves the
 * notice undelivered and the sweep tries again. Never throws.
 */
export async function deliverTopupPaused(n: {
  orgId: string; cause: TopupPauseCause; reason: string; balanceMicros: number;
  dailyCapUsd?: number; resumesAtIso?: string | null; webhook: boolean;
}): Promise<boolean> {
  try {
    const balanceUsd = n.balanceMicros / 1_000_000;
    if (n.webhook) fireWebhook(n.orgId, 'billing.auto_topup_paused', {
      cause: n.cause,
      reason: n.reason,
      balance_micros: n.balanceMicros,
      balance_usd: balanceUsd,
      // Only a daily-limit pause lifts itself; every other one waits for the
      // customer to fix the card and turn auto top-up back on.
      resumes_automatically: n.cause === 'daily_cap',
      ...(n.cause === 'daily_cap' ? { daily_cap_usd: n.dailyCapUsd ?? null, resumes_at: n.resumesAtIso ?? null } : {}),
    });
    const emails = await billingContactEmails(n.orgId);
    if (!emails.length) {
      console.warn(`[billing-notify] ${n.orgId}/auto_topup_paused: no owner/admin email — webhook only`);
      return true;
    }
    let allSent = true;
    for (let i = 0; i < emails.length; i += SEND_CONCURRENCY) {
      const results = await Promise.all(emails.slice(i, i + SEND_CONCURRENCY).map((to) => {
        const m = renderBalanceEmail({
          kind: 'topup_paused', balanceUsd, cause: n.cause, reason: n.reason,
          dailyCapUsd: n.dailyCapUsd, resumesAtIso: n.resumesAtIso ?? null,
          manageUrl: manageUrl(), recipientEmail: to,
        });
        return sendEmail({ to, subject: m.subject, html: m.html, text: m.text, category: 'billing-topup' })
          .catch(() => ({ sent: false }));
      }));
      if (results.some((r) => !r.sent)) allSent = false;
    }
    return allSent;
  } catch (e: any) {
    console.warn(`[billing-notify] ${n.orgId}/auto_topup_paused: ${e?.message ?? e}`);
    return false;
  }
}
