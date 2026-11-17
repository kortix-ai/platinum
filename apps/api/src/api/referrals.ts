// The referral program's HTTP surface (the engine is ../referrals.ts).
//
// SIGNED IN, /v1/referrals (the /v1 auth middleware, then a session check here):
//
//   GET  /             the Referrals screen: the user's code (made on first read),
//                      both links, the live terms, stats, the referred accounts
//                      (masked emails), payout history. Only the caller's rows.
//
// It answers a browser session only. A referral balance belongs to a person,
// not an organization, so an org API key (shared by everyone who holds it) and
// an OAuth token are refused 403 session_required.
//
// PUBLIC, /v1/referrals/hit (mounted before the /v1 auth middleware, like
// /v1/contact): one landing on a referral link, { code }. Always 202, so it does
// not tell a caller whether a code exists. Per-IP token bucket, in memory; the
// stored record is a count per code per day, nothing about the visitor.

import { Hono } from 'hono';
import { rateAllow, clientIp, rateIpKey } from '../rateLimit';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { recordHit, referralSummary } from '../referrals';
import type { AuthCtx } from '../auth';


/** A browser session of a user, not impersonated. */
function sessionUser(auth: AuthCtx | undefined): string | null {
  if (!auth || auth.apiKeyId || !auth.sessionId || !auth.userId) return null;
  return auth.userId;
}

const refuseNoSession = (c: any) => c.json({
  error: 'referrals are personal: sign in to the dashboard (an API key or token cannot read or pay out a referral balance)',
  code: 'session_required',
}, 403);

export const referralsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/', async (c) => {
    const userId = sessionUser(c.get('auth'));
    if (!userId) return refuseNoSession(c);
    if (!rateAllow(`referrals-read:${userId}`, 2, 30)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    c.header('cache-control', 'no-store');
    return c.json(await referralSummary(userId));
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
