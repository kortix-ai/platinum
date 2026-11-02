// PTXP agent links over HTTP (../ptxpAgentLink.ts says what a link is).
//
//   POST /v1/ptxp/agent-link         signed in (session or key), org with PTXP: {token, expires_at}
//   POST /v1/ptxp/agent-link/check   PUBLIC (the web gate): {token} → 200 {ok, expires_at} or 404
//
// Every other org, and a lane without PT_PTXP_LINK_SECRET, gets the same 404
// as an unknown route. Never in the public OpenAPI (server.ts hides /v1/ptxp).
import { Hono } from 'hono';
import { audit } from '../audit';
import { ptxpEnabled } from '../config';
import { linkSecret, mintLink, verifyLink } from '../ptxpAgentLink';
import type { AuthCtx } from '../auth';

export const PTXP_LINK_PATH = '/v1/ptxp/agent-link';
const notFound = (c: any) => c.json({ error: 'not found' }, 404, { 'cache-control': 'no-store' });

export type LinkDeps = { enabled: (orgId: string) => boolean; secret: () => string | null; audit: typeof audit };
const LIVE: LinkDeps = { enabled: ptxpEnabled, secret: () => linkSecret(), audit };

export function agentLinkRoutes(d: LinkDeps = LIVE) {
  const route = new Hono();
  route.post('/', async (c: any) => {
    const auth = c.get('auth') as AuthCtx | undefined;
    const secret = d.secret();
    if (!auth?.orgId || !secret || !d.enabled(auth.orgId)) return notFound(c);
    const link = mintLink(auth.orgId, secret);
    // The token itself is never written anywhere: only that one was made.
    await d.audit(c, 'ptxp.agent_link.create', { resourceType: 'ptxp', metadata: { expires_at: link.expiresAt } });
    return c.json({ token: link.token, expires_at: link.expiresAt }, 200, { 'cache-control': 'no-store' });
  });
  /** Registered before the /v1 auth middleware: the caller is the web gate holding only the link. */
  const check = async (c: any) => {
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const v = verifyLink(body?.token, d.secret());
    if (!v || !d.enabled(v.orgId)) return notFound(c);
    return c.json({ ok: true, expires_at: new Date(v.expiresAt * 1000).toISOString() }, 200, { 'cache-control': 'no-store' });
  };
  return { route, check };
}

const live = agentLinkRoutes();
export const ptxpAgentLinkRoute = live.route;
export const ptxpAgentLinkCheck = live.check;
