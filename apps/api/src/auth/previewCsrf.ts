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
// M4). This is the same rule for /v1, in three layers:
//
// 1. A state-changing request whose Origin (or, as browsers fall back,
//    Referer) is a sandbox preview is refused, whatever credential it carries.
// 2. A cookie-authenticated one with `Origin: null` is refused. A preview page
//    gets an opaque origin for free (`referrerPolicy: 'no-referrer'`, a
//    sandboxed iframe, a data: URL) while the browser still decides the
//    cookie on the real, same-site initiator, so a denylist of preview hosts
//    alone was bypassed by one fetch option.
// 3. A cookie-authenticated one the browser itself marks `Sec-Fetch-Site:
//    same-site` or `cross-site` is refused unless its Origin is a configured
//    first-party origin. The dashboard reaches /v1 through its own origin's
//    rewrite (apps/web/lib/api-proxy.ts), which the browser marks
//    `same-origin`, so it never meets this rule.
//
// No legitimate caller is lost:
// - server-side code (a sandbox, the web app's SSR, the CLI, the SDK) sends no
//   Origin and no Sec-Fetch-Site;
// - a bearer cannot be added cross-origin without a preflight the API never
//   grants a preview (dashboardOrigins.ts), so a request carrying one is not a
//   ridden cookie.
// The lasting fix is serving previews from their own registrable domain.

import { dashboardOrigins } from '../dashboardOrigins';
import { baseTrustedOrigins, configuredTrustedOrigins } from '../publicUrl';
import { isSandboxPreviewUrl } from './sandboxOrigins';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The configured first-party browser origins (exact strings, no wildcards, no preview). */
export function firstPartyOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const base = baseTrustedOrigins(env);
  return [...base, ...configuredTrustedOrigins(base), ...dashboardOrigins()]
    .filter((o) => o && !o.includes('*') && !o.includes('?') && !isSandboxPreviewUrl(o, env));
}

/** True when this request is a state change sent from a sandbox preview page. */
export function isPreviewCsrf(
  method: string,
  headers: Headers,
  env: NodeJS.ProcessEnv = process.env,
  firstParty: () => readonly string[] = () => firstPartyOrigins(env),
): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const origin = headers.get('origin');
  if (isSandboxPreviewUrl(origin || headers.get('referer'), env)) return true;
  // Past here only a ridden session cookie is at stake.
  if (headers.get('authorization') || !headers.get('cookie')) return false;
  if (origin?.trim().toLowerCase() === 'null') return true;
  if (origin && firstParty().includes(origin)) return false;
  const site = headers.get('sec-fetch-site')?.trim().toLowerCase();
  return site === 'same-site' || site === 'cross-site';
}

/** The admin plane: /internal/* (the admin panel's API) and /v1/admin/*. */
const ADMIN_PLANE = /^\/(?:internal|v1\/admin)(?:\/|$)/;

/**
 * True when a cookie-authenticated READ of the admin plane comes from a page
 * that is not first-party: a sandbox preview, an opaque origin, or any
 * same-site or cross-site page. isPreviewCsrf lets every GET through, because
 * a read's answer is the page's to see only through CORS; but on the admin
 * plane the read itself is the harm. A preview page an admin opened during
 * support could fire `fetch(…/internal/admin/billing/reconcile?hours=2160…,
 * {mode:'no-cors', credentials:'include'})` sixty times: each one runs the
 * reconcile aggregates on the shared request pool and pages through Stripe's
 * list API, which live checkouts share (review 2026-11-16). The admin panel
 * and the dashboard call the plane same-origin (the platinum.dev rewrite), and
 * scripts, hosts and cache nodes send a bearer and no cookie: none is refused.
 */
export function isAdminCrossSiteRead(
  method: string,
  path: string,
  headers: Headers,
  env: NodeJS.ProcessEnv = process.env,
  firstParty: () => readonly string[] = () => firstPartyOrigins(env),
): boolean {
  if (!SAFE_METHODS.has(method.toUpperCase())) return false;   // state changes: isPreviewCsrf
  if (!ADMIN_PLANE.test(path)) return false;
  if (headers.get('authorization') || !headers.get('cookie')) return false;
  const origin = headers.get('origin');
  if (isSandboxPreviewUrl(origin || headers.get('referer'), env)) return true;
  if (origin?.trim().toLowerCase() === 'null') return true;
  if (origin && firstParty().includes(origin)) return false;
  const site = headers.get('sec-fetch-site')?.trim().toLowerCase();
  return site === 'same-site' || site === 'cross-site';
}

// The hosted dashboards (infra/scripts/web-lanes.sh, lib/runtime-origin.ts in apps/web). The lanes trust
// `https://*.platinum.dev` for sign-in, which says nothing about whose page a name under it serves.
const HOSTED_DOMAIN = /(?:^|\.)platinum\.dev$/;
const HOSTED_DASHBOARD = /^https:\/\/(?:(?:www|app|dev|preview|staging)\.)?platinum\.dev$/;

/** A PT_AUTH_TRUSTED_ORIGINS pattern, matched as Better Auth does: against the host when it names no scheme. */
function matchesPattern(origin: URL, pattern: string): boolean {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`).test(pattern.includes('://') ? origin.origin : origin.host);
}

/**
 * Is `origin` a page of the dashboard: a configured origin, a page this control plane serves itself (`host`, the
 * request's Host), a hosted dashboard, or a name an operator's own wildcard covers? A sandbox preview never is.
 */
export function isDashboardPage(origin: string, host: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  let url: URL;
  try { url = new URL(origin); } catch { return false; }   // `null`, an opaque origin, is no URL
  if (isSandboxPreviewUrl(origin, env)) return false;
  if (firstPartyOrigins(env).includes(origin) || url.host === host?.toLowerCase()) return true;
  if (HOSTED_DOMAIN.test(url.hostname)) return HOSTED_DASHBOARD.test(origin);
  return baseTrustedOrigins(env).some((p) => /[*?]/.test(p) && matchesPattern(url, p));
}

/**
 * A WebSocket upgrade that carries a visitor's session from a page that is not the dashboard. A WebSocket is outside
 * CORS, and a shell's upgrade is a GET, so neither CORS nor isPreviewCsrf stops one. It goes by the Origin, which every
 * browser sends with a WebSocket; not every one sends Sec-Fetch-Site. The CLI and the SDKs send a bearer and no Origin.
 * An Authorization header beside the cookie changes nothing: whether it signs anybody in is not known here. What the
 * caller does with the answer is leave the cookie unread, or refuse whoever it signed in.
 */
export function isForeignSocket(headers: Headers, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!headers.get('cookie')) return false;
  const origin = headers.get('origin');
  return origin !== null && !isDashboardPage(origin, headers.get('host'), env);
}
