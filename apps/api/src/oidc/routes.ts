// /v1/auth/oidc — OIDC login from any CI (oidc/service.ts).
//
//   POST   /trusts       create a trust          (org owner/admin; session or their '*' key)
//   GET    /trusts       list the org's trusts
//   GET    /trusts/:id   one trust
//   DELETE /trusts/:id   delete it, revoking every live key it minted
//   POST   /exchange     { token, org_id? } → a short-lived API key. PUBLIC: the
//                        token is the credential (server.ts lists the path in
//                        PUBLIC_AUTH_PATHS so the auth middleware lets it through).

import { Hono } from 'hono';
import { z } from 'zod';
import { audit } from '../audit';
import { clientIp, rateCheck, rateIpKey } from '../rateLimit';
import type { AuthCtx } from '../auth';
import {
  createTrust, listTrusts, getTrust, deleteTrust, exchange, publicTrust, trustManagerRefusal,
  TrustInputError, OidcError, TTL_MIN_S, TTL_MAX_S,
} from './service';

const TrustBody = z.object({
  name: z.string().min(1).max(120).optional(),
  issuer: z.string().min(1).max(512),
  audience: z.string().min(1).max(512),
  subject_pattern: z.string().min(1).max(512),
  claims: z.record(z.string(), z.string()).optional(),
  scopes: z.array(z.string()).min(1).max(32),
  ttl_seconds: z.number().int().min(TTL_MIN_S).max(TTL_MAX_S).optional(),
}).strict();

const ExchangeBody = z.object({
  token: z.string().min(1).max(16 * 1024),
  org_id: z.string().min(1).max(128).optional(),
}).strict();

// Per client address: a CI fleet behind one NAT exchanges once per job.
const EXCHANGE_RATE_PER_S = 5;
const EXCHANGE_BURST = 60;

async function json(c: any): Promise<unknown> {
  try { return await c.req.json(); } catch { return undefined; }
}

function zodMessage(e: z.ZodError): string {
  const i = e.issues[0];
  return i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'invalid body';
}

export const oidcRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/exchange', async (c) => {
    const ip = clientIp(c.req.raw.headers);
    const rl = rateCheck(`oidc-exchange:${rateIpKey(ip)}`, EXCHANGE_RATE_PER_S, EXCHANGE_BURST);
    if (!rl.ok) {
      c.header('Retry-After', String(rl.retryAfterS));
      return c.json({ error: 'too many OIDC exchanges from this address', code: 'rate_limited' }, 429);
    }
    const parsed = ExchangeBody.safeParse(await json(c));
    if (!parsed.success) return c.json({ error: zodMessage(parsed.error), code: 'bad_request' }, 400);
    try {
      const r = await exchange(parsed.data.token, { orgId: parsed.data.org_id, ip });
      c.header('cache-control', 'no-store');
      return c.json(r, 200);
    } catch (e: any) {
      if (e instanceof OidcError) return c.json({ error: e.message, code: e.code }, e.status as any);
      console.error('[oidc] exchange failed:', e?.message ?? e);
      return c.json({ error: 'OIDC exchange failed', code: 'internal' }, 500);
    }
  })

  .post('/trusts', async (c) => {
    const auth = c.get('auth');
    const no = await trustManagerRefusal(auth);
    if (no) return c.json({ error: no.error, code: no.code }, no.status);
    const parsed = TrustBody.safeParse(await json(c));
    if (!parsed.success) return c.json({ error: zodMessage(parsed.error), code: 'bad_request' }, 400);
    try {
      const t = await createTrust(auth, parsed.data);
      await audit(c, 'oidc.trust_created', {
        resourceType: 'oidc_trust', resourceId: t.id, sync: true,
        metadata: { issuer: t.issuer, audience: t.audience, subject_pattern: t.subjectPattern, claims: t.claims, scopes: t.scopes, ttl_seconds: t.ttlSeconds },
      });
      return c.json(publicTrust(t), 201);
    } catch (e: any) {
      if (e instanceof TrustInputError) return c.json({ error: e.message, code: e.code }, e.status as any);
      throw e;
    }
  })

  .get('/trusts', async (c) => {
    const auth = c.get('auth');
    if (auth.role === 'host' || auth.role === 'cache') return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    const rows = await listTrusts(auth.orgId);
    return c.json({ trusts: rows.map(publicTrust) });
  })

  .get('/trusts/:id', async (c) => {
    const auth = c.get('auth');
    if (auth.role === 'host' || auth.role === 'cache') return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    const t = await getTrust(auth.orgId, c.req.param('id'));
    if (!t) return c.json({ error: 'OIDC trust not found', code: 'not_found' }, 404);
    return c.json(publicTrust(t));
  })

  .delete('/trusts/:id', async (c) => {
    const auth = c.get('auth');
    const no = await trustManagerRefusal(auth);
    if (no) return c.json({ error: no.error, code: no.code }, no.status);
    const id = c.req.param('id');
    const revoked = await deleteTrust(auth.orgId, id);
    if (revoked === null) return c.json({ error: 'OIDC trust not found', code: 'not_found' }, 404);
    await audit(c, 'oidc.trust_deleted', { resourceType: 'oidc_trust', resourceId: id, sync: true, metadata: { keys_revoked: revoked } });
    return c.json({ ok: true, keys_revoked: revoked });
  });
