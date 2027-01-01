// PTXP agent links: a capability URL a signed-in member of an org with PTXP
// copies from platinum.dev/ptxp/docs (or /ptxp/app) and pastes into ANY coding
// agent with "move this project to PTXP". The agent has no browser cookie and
// no Platinum key, and PTXP stays private, so the URL carries a token that
// opens exactly the move runbook (/ptxp/move.md), the installer and the ptxp
// release downloads, and nothing else:
//
//   ptxpl_<payload>.<sig>   payload = base64url(JSON {v:1, o:orgId, e:unix expiry, n:nonce})
//                           sig     = HMAC-SHA256(PT_PTXP_LINK_SECRET, "ptxp-agent-link/v1." + payload)
//
// Not an API key: no route under /v1 accepts it as a credential (the auth
// middleware only knows pt_live_ keys and sessions), it names no user, it
// expires after LINK_TTL_S, and every use re-checks that the org still has
// PTXP (POST /v1/ptxp/agent-link/check, which the web gate calls with the
// token in the body, never in a URL). A secret of its own: unset, no link is
// minted (404), so a lane without it simply has no agent links.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const LINK_PREFIX = 'ptxpl_';
/** A day: copied, pasted, used. A new one is one click away. */
export const LINK_TTL_S = 24 * 3600;
const DOMAIN = 'ptxp-agent-link/v1.';

/** PT_PTXP_LINK_SECRET when it is long enough to sign with, else null. */
export function linkSecret(env: Record<string, string | undefined> = process.env): string | null {
  const s = env.PT_PTXP_LINK_SECRET?.trim();
  return s && s.length >= 32 ? s : null;
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(DOMAIN + payload).digest('base64url');
}

export function mintLink(orgId: string, secret: string, nowMs = Date.now()): { token: string; expiresAt: string } {
  const e = Math.floor(nowMs / 1000) + LINK_TTL_S;
  const payload = Buffer.from(JSON.stringify({ v: 1, o: orgId, e, n: randomBytes(9).toString('base64url') })).toString('base64url');
  return { token: `${LINK_PREFIX}${payload}.${sign(secret, payload)}`, expiresAt: new Date(e * 1000).toISOString() };
}

/** The org a valid, unexpired link was minted for; null for anything else. */
export function verifyLink(token: unknown, secret: string | null, nowMs = Date.now()): { orgId: string; expiresAt: number } | null {
  if (!secret || typeof token !== 'string' || token.length > 512 || !token.startsWith(LINK_PREFIX)) return null;
  const [payload, sig, extra] = token.slice(LINK_PREFIX.length).split('.');
  if (!payload || !sig || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  const want = Buffer.from(sign(secret, payload));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let p: { v?: unknown; o?: unknown; e?: unknown };
  try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (p.v !== 1 || typeof p.o !== 'string' || !p.o || typeof p.e !== 'number') return null;
  if (p.e * 1000 <= nowMs) return null;
  return { orgId: p.o, expiresAt: p.e };
}
