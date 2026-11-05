// A SANDBOX PREVIEW CANNOT SPEND THE VISITOR'S SESSION ON /v1.
//
// Previews (`<port>-<id>.<region>.sbx.platinum.dev`, `<slug>.apps.sbx…`, the
// E2B hosts) serve whatever code a tenant runs, and they are SAME-SITE with
// api.platinum.dev: both sit under the registrable domain platinum.dev. So a
// browser that is signed in to Platinum attaches the SameSite=Lax session
// cookie (.platinum.dev, auth/index.ts) to any request a preview page sends to
// the API. CORS stops the page READING the answer, not the request running,
// and /v1 handlers parse their body with c.req.json(), which ignores
// Content-Type. So a `text/plain` POST needs no preflight and lands with the
// visitor's session. One page opened by an org owner could POST
// /v1/auth/orgs/members/invite {email: attacker, role: admin} and take the org.
//
// Better Auth's own routes already refuse a preview Origin (sandboxOrigins.ts,
// M4). This is the same rule for /v1: a state-changing request whose Origin
// (or, as browsers fall back, Referer) is a sandbox preview is refused before
// authentication. No legitimate caller is lost:
// - server-side code in a sandbox sends no Origin;
// - a browser cannot add an Authorization header cross-origin without a
//   preflight, which the API never grants a preview (dashboardOrigins.ts).
// The lasting fix is serving previews from their own registrable domain.

import { isSandboxPreviewUrl } from './sandboxOrigins';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** True when this request is a state change sent from a sandbox preview page. */
export function isPreviewCsrf(method: string, headers: Headers, env: NodeJS.ProcessEnv = process.env): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  return isSandboxPreviewUrl(headers.get('origin') || headers.get('referer'), env);
}
