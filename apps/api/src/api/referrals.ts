// The referral program's HTTP surface (the engine is ../referrals.ts).
//
// SIGNED IN, /v1/referrals (the /v1 auth middleware, then a session check here):
//
//   GET  /             the Referrals screen: the user's code (made on first read),
//                      both links, the live terms, stats, the referred accounts
//                      (masked emails), payout history. Only the caller's rows.
//   POST /payouts      request a payout of the WHOLE available balance:
//                      { method: paypal|bank|credits, email?, org_id?, idempotency_key? }.
//                      The amount is summed server-side from the earnings ledger;
//                      the body cannot name one.
//
// Both answer a browser session only. A referral balance belongs to a person,
// not an organization, so an org API key (shared by everyone who holds it) and
// an OAuth token are refused 403 session_required, and an admin impersonating a
// user cannot cash out that user's balance.
//
// PUBLIC, /v1/referrals/hit (mounted before the /v1 auth middleware, like
// /v1/contact): one landing on a referral link, { code }. Always 202, so it does
// not tell a caller whether a code exists. Per-IP token bucket, in memory; the
// stored record is a count per code per day, nothing about the visitor.

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import { rateAllow, clientIp, rateIpKey } from '../rateLimit';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { notifyPayoutRequested, recordHit, referralSummary, requestPayout } from '../referrals';
import type { AuthCtx } from '../auth';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const zodMsg = (e: any) => e?.issues?.[0]?.message ?? 'invalid request';

/** A browser session of a user, not impersonated. */
function sessionUser(auth: AuthCtx | undefined): string | null {
  if (!auth || auth.apiKeyId || !auth.sessionId || !auth.userId) return null;
  return auth.userId;
}

const refuseNoSession = (c: any) => c.json({
  error: 'referrals are personal: sign in to the dashboard (an API key or token cannot read or pay out a referral balance)',
  code: 'session_required',
}, 403);

const PayoutBody = z.object({
  method: z.enum(['paypal', 'bank', 'credits']),
  email: z.string().trim().max(320).regex(EMAIL_RE, 'email must be an email address').optional(),
  org_id: z.string().trim().min(1).max(100).optional(),
  idempotency_key: z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/, 'idempotency_key: 8-100 of A-Z a-z 0-9 _ -').optional(),
}).superRefine((b, ctx) => {
  if (b.method !== 'credits' && !b.email) ctx.addIssue({ code: 'custom', message: b.method === 'paypal' ? 'a PayPal payout needs the PayPal email' : 'a bank payout needs an email we can reach you at' });
  if (b.method === 'credits' && !b.org_id) ctx.addIssue({ code: 'custom', message: 'a credits payout needs org_id, the organization to credit' });
});

export const referralsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    const userId = sessionUser(c.get('auth'));
    if (!userId) return refuseNoSession(c);
    if (!rateAllow(`referrals-read:${userId}`, 2, 30)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    c.header('cache-control', 'no-store');
    return c.json(await referralSummary(userId));
  })

  .post('/payouts', async (c) => {
    const auth = c.get('auth');
    const userId = sessionUser(auth);
    if (!userId) {
      await audit(c, 'referral.payout_requested', { resourceType: 'referral_payout', status: 'denied', metadata: { reason: 'session_required' } });
      return refuseNoSession(c);
    }
    if (auth.impersonatedBy) {
      await audit(c, 'referral.payout_requested', { resourceType: 'referral_payout', status: 'denied', metadata: { reason: 'impersonated' } });
      return c.json({ error: 'an impersonated session cannot request a payout', code: 'impersonated' }, 403);
    }
    if (!rateAllow(`referrals-payout:${userId}`, 0.1, 5)) {
      await audit(c, 'referral.payout_requested', { resourceType: 'referral_payout', status: 'denied', metadata: { reason: 'rate_limited' } });
      return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    }
    let body: z.infer<typeof PayoutBody>;
    try { body = PayoutBody.parse(await c.req.json()); } catch (e: any) {
      await audit(c, 'referral.payout_requested', { resourceType: 'referral_payout', status: 'denied', metadata: { reason: 'bad_request' } });
      return c.json({ error: zodMsg(e), code: 'bad_request' }, 400);
    }
    const r = await requestPayout({
      userId, method: body.method, email: body.email ?? null, orgId: body.org_id ?? null, clientKey: body.idempotency_key ?? null,
    });
    if (!r.ok) {
      await audit(c, 'referral.payout_requested', {
        resourceType: 'referral_payout', status: 'denied',
        metadata: { reason: r.code, method: body.method, available_micros: r.available_micros ?? null },
      });
      return c.json({ error: r.message, code: r.code, available_micros: r.available_micros, min_micros: r.min_micros }, r.status);
    }
    if (!r.replay) {
      await audit(c, body.method === 'credits' ? 'referral.payout_credited' : 'referral.payout_requested', {
        resourceType: 'referral_payout', resourceId: r.payout.id, sync: true,
        metadata: {
          amount_micros: r.payout.amount_micros, method: r.payout.method, state: r.payout.state, earnings: r.earnings,
          ...(body.method === 'credits' ? { target_org_id: body.org_id } : {}),
        },
      });
      // The team's email and the user's confirmation, after the commit and
      // without holding the answer: delivery is best effort.
      if (body.method !== 'credits') void notifyPayoutRequested(r.payout.id);
    } else {
      await audit(c, 'referral.payout_replayed', { resourceType: 'referral_payout', resourceId: r.payout.id });
    }
    return c.json({ payout: r.payout, replay: r.replay }, r.replay ? 200 : 201);
  });

const MAX_HIT_BODY = 512;

export const referralsPublicRoute = new Hono()

  .post('/hit', async (c) => {
    if (!rateAllow(`referral-hit:ip:${rateIpKey(clientIp(c.req.raw.headers)) || 'noip'}`, 0.2, 10)) {
      return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    }
    let raw: string;
    try {
      raw = await readTextCapped(c.req.raw, MAX_HIT_BODY);
    } catch (e) {
      if (e instanceof JsonBodyTooLargeError) return c.json({ error: 'body too large', code: 'too_large' }, 413);
      throw e;
    }
    let code: unknown = null;
    try { code = (JSON.parse(raw || '{}') as { code?: unknown })?.code; } catch { return c.json({ error: 'body must be JSON', code: 'invalid_json' }, 400); }
    // The answer is the same whether or not the code exists.
    await recordHit(code).catch((e) => console.warn(`[referrals] hit not recorded: ${e?.message ?? e}`));
    return c.json({ ok: true }, 202);
  });
