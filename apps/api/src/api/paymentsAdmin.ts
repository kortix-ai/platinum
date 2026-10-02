// Admin payments + refunds. Platform-admin only (mounted under
// /internal/admin/*, which the server gates on auth.role === 'admin').
//
// Authorization is asserted THREE deep, matching the other money surfaces in
// admin.ts: the /internal/* middleware admits role 'admin' | 'host';
// hostConfinement.ts refuses any host credential reaching a path outside its
// positive allowlist (nothing here is on it, and nothing here ever should be);
// and every handler below re-asserts role === 'admin' so the guarantee does not
// rest on a middleware two files away staying correct.
//
// Everything that moves money here is idempotent on a caller-supplied key, and
// every mutation writes a SYNCHRONOUS audit row before returning — a buffered
// audit loses exactly the rows that matter when the process dies mid-refund.

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { auditRaw } from '../audit';
import type { AuthCtx } from '../auth';
import {
  listPayments, getPayment, getPaymentClawbacks, getRefundRequests,
  fetchStripeView, getConsequences, issueRefund, RefundError,
  type PaymentState,
} from '../payments';
import { reclaimOrgTier, previewOrgTier } from '../tierUpgrade';
import { suspendAutoTopup, clearAutoTopupSuspension, getAccount } from '../credits';
import { billingConfigured } from '../stripe';

function adminOnly(auth: AuthCtx): boolean { return auth?.role === 'admin'; }

// Same charset as admin.ts's credit-adjustment key, for the same reason: the
// value ends up in an idempotency column and in a Stripe idempotency key, and it
// stays greppable in both.
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_.\-]{1,200}$/;

function zodMessage(e: any): string {
  const first = e?.issues?.[0];
  if (!first) return e?.message ?? 'invalid body';
  const field = Array.isArray(first.path) && first.path.length ? first.path.join('.') : '';
  return field ? `${field}: ${first.message}` : String(first.message);
}

const VALID_STATES = new Set<PaymentState>(['settled', 'partially_refunded', 'refunded', 'disputed']);

/** Who did this, for the audit trail. A session admin has a userId; an
 *  ADMIN_TOKEN curl does not, so name the credential rather than invent a user. */
function actorOf(auth: AuthCtx): string {
  return (auth?.userId as string | undefined) ?? `admin_token:${auth?.apiKeyId ?? 'env'}`;
}

export const paymentsAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // GET /internal/admin/payments
  //   ?limit&offset&q&org&type=purchase|topup&state=settled|partially_refunded|refunded|disputed
  //
  // Every inbound payment across every org, newest first, with what has already
  // been clawed back against it. Pure DB — no Stripe call, so the list stays fast
  // and keeps working when Stripe is down.
  .get('/payments', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    const rawType = c.req.query('type');
    const rawState = c.req.query('state');
    const { rows, total } = await listPayments({
      limit, offset,
      q: c.req.query('q') ?? null,
      orgId: c.req.query('org') ?? null,
      type: rawType === 'purchase' || rawType === 'topup' ? rawType : null,
      state: rawState && VALID_STATES.has(rawState as PaymentState) ? rawState as PaymentState : null,
    });
    return c.json({
      rows, total, offset, limit,
      has_more: offset + rows.length < total,
      // The panel disables the refund action outright without a Stripe key, so a
      // control plane running with billing unconfigured says so instead of
      // offering a button that can only 500.
      stripe_configured: billingConfigured(),
    });
  })

  // GET /internal/admin/payments/:id   (ledger id, pi_…, or cs_…)
  //
  // The drill-down. Our record, the clawbacks against it, the refunds this panel
  // issued — and ONE live Stripe read, which is the only authority on what is
  // still refundable. `drift` is the payoff: a refund issued in the Stripe
  // dashboard whose webhook never landed shows up here as a mismatch instead of
  // staying invisible until the books are reconciled by hand.
  .get('/payments/:id', async (c) => {
    if (!adminOnly(c.get('auth'))) return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const payment = await getPayment(id);
    if (!payment) return c.json({ error: 'payment not found', code: 'not_found', id }, 404);

    const [clawbacks, requests, stripe, consequences] = await Promise.all([
      getPaymentClawbacks(payment),
      getRefundRequests(payment.payment_intent),
      billingConfigured() ? fetchStripeView(payment.payment_intent) : Promise.resolve(null),
      getConsequences(payment.org_id),
    ]);

    // Stripe's refunded total vs ours. Non-null only when both sides are known;
    // a dispute in flight is excluded because a chargeback moves Stripe's number
    // without ever being a refund.
    let drift: { stripe_refunded_cents: number; local_refunded_cents: number; delta_cents: number } | null = null;
    if (stripe?.ok && stripe.amount_refunded_cents != null && payment.dispute_rows === 0) {
      const delta = stripe.amount_refunded_cents - payment.refunded_cents;
      if (delta !== 0) {
        drift = {
          stripe_refunded_cents: stripe.amount_refunded_cents,
          local_refunded_cents: payment.refunded_cents,
          delta_cents: delta,
        };
      }
    }

    return c.json({
      payment, clawbacks, refund_requests: requests, stripe, consequences, drift,
      stripe_configured: billingConfigured(),
    });
  })

  // POST /internal/admin/payments/:pi/refund
  //   header  Idempotency-Key?              (either this or the body field is REQUIRED)
  //   body    { amount_usd?, reason, stripe_reason?, idempotency_key?, suspend_auto_topup? }
  //
  // Omit amount_usd to refund everything Stripe still considers refundable.
  //
  // The key is REQUIRED and is used twice: once as the UNIQUE on our claim row
  // (stops a concurrent double-submit at the DB, before any network call) and
  // once as the Stripe idempotency key (stops a retry after a lost response from
  // creating a second real refund). Minting one server-side would defeat both —
  // a retry would arrive with a fresh key and refund the customer twice.
  .post('/payments/:pi/refund', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    if (!billingConfigured()) {
      return c.json({ error: 'billing is not configured on this control plane (STRIPE_SECRET_KEY unset)', code: 'billing_unconfigured' }, 503);
    }
    const pi = c.req.param('pi');

    const Body = z.object({
      // Omit for a full refund. Positive only — a refund direction is not a
      // caller's choice, and ±$1M is the same fat-finger ceiling admin credit
      // adjustments carry.
      amount_usd: z.number().finite().positive('amount_usd must be positive')
        .max(1_000_000, 'amount_usd must be within 1,000,000').optional(),
      reason: z.string().trim().min(3, 'reason is required (at least 3 characters)').max(500),
      stripe_reason: z.enum(['duplicate', 'fraudulent', 'requested_by_customer']).optional(),
      idempotency_key: z.string().trim().regex(IDEMPOTENCY_KEY_RE,
        'idempotency_key may only contain A-Z a-z 0-9 : _ . - (max 200 chars)').optional(),
      // Refunding a top-up while auto top-up is armed and the balance is under
      // the threshold means the sweep re-charges the same card within its next
      // cycle. Defaulted ON by the UI for top-up payments; still explicit here.
      suspend_auto_topup: z.boolean().optional(),
    });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: zodMessage(e), code: 'bad_request' }, 400); }

    const headerKey = c.req.header('Idempotency-Key')?.trim();
    const suppliedKey = headerKey || body.idempotency_key;
    if (!suppliedKey) {
      return c.json({
        error: 'idempotency_key is required: pass an Idempotency-Key header or an idempotency_key body field',
        code: 'bad_request',
      }, 400);
    }
    if (headerKey && !IDEMPOTENCY_KEY_RE.test(headerKey)) {
      return c.json({ error: 'Idempotency-Key may only contain A-Z a-z 0-9 : _ . - (max 200 chars)', code: 'bad_request' }, 400);
    }
    // Strip a caller-supplied prefix so a key that already looks namespaced does
    // not become refund:<pi>:refund:<key>. The NAMESPACING ITSELF is deliberately
    // NOT done here: `:pi` is whatever id the caller addressed the payment by
    // (ledger id, cs_…, pi_…), and keying on that made one payment refundable
    // three times under three different keys. issueRefund() namespaces on the
    // RESOLVED PaymentIntent instead.
    const rawKey = suppliedKey.replace(/^refund:/, '');
    if (!rawKey) {
      return c.json({ error: 'idempotency_key must contain characters other than the refund: prefix', code: 'bad_request' }, 400);
    }

    let res: Awaited<ReturnType<typeof issueRefund>>;
    try {
      res = await issueRefund({
        paymentIntentId: pi,
        amountCents: body.amount_usd == null ? null : Math.round(body.amount_usd * 100),
        reason: body.reason,
        stripeReason: body.stripe_reason ?? null,
        idempotencyKey: rawKey,
        actorId: actorOf(auth),
      });
    } catch (e: any) {
      if (e instanceof RefundError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }

    // Suspend auto top-up in the same gesture, when asked. Reversible (the panel
    // offers a re-arm), and only meaningful once the refund actually happened.
    let autoTopupSuspended = false;
    if (body.suspend_auto_topup && res.applied) {
      try {
        const acct = await getAccount(res.org_id);
        if (acct.autoTopupEnabled && acct.autoTopupSuspendedAt == null) {
          await suspendAutoTopup(res.org_id, `admin: refund issued: ${body.reason}`.slice(0, 400));
          autoTopupSuspended = true;
        }
      } catch (e: any) {
        console.warn(`[payments] suspend auto top-up after refund org=${res.org_id} failed: ${e?.message ?? e}`);
      }
    }

    (c as any).set('audited', true);
    await auditRaw({
      orgId: res.org_id, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_refund',
      resourceType: 'payment_intent', resourceId: pi,
      status: res.applied ? 'ok' : 'denied',
      metadata: {
        request_id: res.request_id, refund_id: res.refund_id, state: res.state,
        amount_usd: res.amount_usd, amount_cents: res.amount_cents,
        reason: body.reason, stripe_reason: body.stripe_reason ?? null,
        idempotency_key_raw: rawKey, applied: res.applied,
        clawback_applied: res.clawback.applied, clawback_error: res.clawback.error,
        auto_topup_suspended: autoTopupSuspended,
        actor_id: actorOf(auth), actor_role: auth.role ?? null,
      },
    }, { sync: true });

    // The consequences are read AFTER the clawback so the balance, the tier gap
    // and the top-up risk all reflect the refund that just happened.
    const consequences = await getConsequences(res.org_id).catch(() => null);
    return c.json({ ...res, auto_topup_suspended: autoTopupSuspended, consequences });
  })

  // POST /internal/admin/orgs/:id/tier/reclaim   body { reason }
  //
  // Force an org down to the tier its signals currently earn. The manual lever
  // behind a refund: reclaim is automatic ONLY when flags.tier_auto_upgrade is
  // on AND the mode is 'enforce' AND billing.tier_reclaim is true, so with any of
  // those off a refunded org silently keeps a rung it no longer pays for.
  //
  // reclaimOrgTier() can only ever LOWER a tier — see its contract. There is
  // deliberately no "set tier" here.
  .post('/orgs/:id/tier/reclaim', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    const Body = z.object({ reason: z.string().trim().min(3, 'reason is required (at least 3 characters)').max(500) });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: zodMessage(e), code: 'bad_request' }, 400); }

    const [org] = (await db.execute(sql`SELECT id FROM bauth_organization WHERE id = ${orgId} LIMIT 1`)) as any[];
    if (!org) return c.json({ error: 'org not found', org_id: orgId, code: 'not_found' }, 404);

    const res = await reclaimOrgTier(orgId, { id: actorOf(auth), reason: body.reason });

    (c as any).set('audited', true);
    await auditRaw({
      orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_tier_reclaim',
      resourceType: 'org_auto_tier', resourceId: orgId,
      status: res.status === 'reclaimed' ? 'ok' : res.status === 'failed' ? 'error' : 'denied',
      metadata: { ...res, reason: body.reason, actor_id: actorOf(auth) },
    }, { sync: true });

    if (res.status === 'failed') return c.json({ error: res.reason ?? 'reclaim failed', code: 'reclaim_failed', ...res }, 500);
    return c.json({ ...res, tier: await previewOrgTier(orgId) });
  })

  // POST /internal/admin/orgs/:id/auto-topup/suspend   body { reason }
  // POST /internal/admin/orgs/:id/auto-topup/resume
  //
  // The reversible half of the refund's blast radius. Suspending leaves the org's
  // settings intact (enabled stays true, threshold and amount untouched) and only
  // trips the circuit breaker the sweep already honours, so resuming restores the
  // exact previous behaviour with no state to reconstruct.
  .post('/orgs/:id/auto-topup/suspend', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    const Body = z.object({ reason: z.string().trim().min(3, 'reason is required (at least 3 characters)').max(400) });
    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: zodMessage(e), code: 'bad_request' }, 400); }

    const acct = await getAccount(orgId);
    if (!acct.autoTopupEnabled) {
      return c.json({ error: 'auto top-up is not enabled for this org', code: 'not_enabled' }, 409);
    }
    await suspendAutoTopup(orgId, `admin: ${body.reason}`.slice(0, 400));
    (c as any).set('audited', true);
    await auditRaw({
      orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_auto_topup_suspend',
      resourceType: 'credit_account', resourceId: orgId, status: 'ok',
      metadata: { reason: body.reason, actor_id: actorOf(auth) },
    }, { sync: true });
    return c.json({ suspended: true, consequences: await getConsequences(orgId) });
  })

  .post('/orgs/:id/auto-topup/resume', async (c) => {
    const auth = c.get('auth');
    if (!adminOnly(auth)) return c.json({ error: 'admin only' }, 403);
    const orgId = c.req.param('id');
    await clearAutoTopupSuspension(orgId);
    (c as any).set('audited', true);
    await auditRaw({
      orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null,
      actorType: 'admin_token', action: 'billing.admin_auto_topup_resume',
      resourceType: 'credit_account', resourceId: orgId, status: 'ok',
      metadata: { actor_id: actorOf(auth) },
    }, { sync: true });
    return c.json({ suspended: false, consequences: await getConsequences(orgId) });
  });
