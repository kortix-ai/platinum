// A SANDBOX PREVIEW IS NEVER A TRUSTED AUTH ORIGIN (M4, 2026-10-22).
//
// The hosted lanes' PT_AUTH_TRUSTED_ORIGINS carries `https://*.platinum.dev` so
// the dashboard on every lane and its Vercel preview deployments can sign in (www, app, dev, preview,
// staging, platinum-git-<branch>…; trusted-origins.test.ts). better-auth's `*`
// matches across dots, so the same entry also trusted every sandbox preview:
// `<port>-<id>.<region>.sbx.platinum.dev`, `<slug>.apps.sbx.platinum.dev` and
// the E2B service hosts, all of which serve whatever code a tenant runs.
//
// That mattered because a preview page is SAME-SITE with api.platinum.dev:
// SameSite=Lax sends the session cookie on its POSTs, and the defence
// better-auth puts in front of a cookie-carrying POST is exactly this Origin
// check. A sandbox page passed it. sign-in/email and sign-up/email check the
// Origin even with no cookie (login CSRF), and a sandbox page passed that too.
// CORS (dashboardOrigins.ts, an explicit list) only stopped it READING answers.
//
// The glob cannot say "exactly one label", so the exclusion is a predicate,
// applied two ways (auth/index.ts):
//  - trustedOrigins is a per-request function: a request whose Origin (or,
//    as better-auth falls back, Referer) is a sandbox gets the list WITHOUT its
//    wildcards, so better-auth refuses it wherever it would check — and only
//    there. A cookie-less public OAuth client running in a sandbox (PKCE token
//    exchange) is never Origin-checked and keeps working.
//  - a before-hook refuses a sandbox URL in a callback field (callbackURL,
//    redirectTo, errorCallbackURL, newUserCallbackURL): those arrive in the
//    body, which the trustedOrigins function cannot see.
//
// Which hosts: this deployment's own PT_SBX_DOMAIN and PT_E2B_DOMAIN, the domain
// of its apps (appDomain.ts), and every hosted lane's. The session cookie domain
// (.platinum.dev) is shared by all lanes, so a Dev sandbox is same-site with
// Production's API too, and each control plane only knows its own domains; the
// lanes are sbx / sbx-dev / sbx-staging (infra/env.sh) and apps likewise,
// matched as a label shape so a new lane cannot be forgotten here.
//
// The lasting fix is serving previews from a separate registrable domain (or a
// Public Suffix List entry), which makes them cross-site; until then this keeps
// a preview from acting as the dashboard.

import { appsDomain } from '../appDomain';

const HOSTED_SANDBOX_HOST = /(?:^|\.)(?:sbx|e2b|apps)(?:-[a-z0-9-]+)?\.platinum\.dev$/;

function normalizeDomain(d: string | undefined): string {
  return (d ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
}

/** Is `hostname` (or a subdomain of it) one that serves tenant code: a sandbox preview or an app? */
export function isSandboxPreviewHost(hostname: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const host = normalizeDomain(hostname);
  if (!host) return false;
  if (HOSTED_SANDBOX_HOST.test(host)) return true;
  for (const raw of [env.PT_SBX_DOMAIN, env.PT_E2B_DOMAIN, appsDomain(env)]) {
    const d = normalizeDomain(raw);
    if (d && (host === d || host.endsWith('.' + d))) return true;
  }
  return false;
}

/**
 * Does `value` (an Origin, a Referer, a callback URL or a trusted-origin entry,
 * with or without a scheme) point at a sandbox preview host? A relative path,
 * an empty value or anything unparseable is not one.
 */
export function isSandboxPreviewUrl(value: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!value || value.startsWith('/')) return false;
  let host: string;
  try { host = new URL(value.includes('://') ? value : `https://${value}`).hostname; }
  catch { return false; }
  return isSandboxPreviewHost(host, env);
}

/**
 * better-auth `trustedOrigins` for one request. `request` is undefined for the
 * init-time list and for direct `auth.api.*` calls; those get `origins` minus
 * any sandbox entry, i.e. the static list as configured.
 */
export function trustedOriginsFor(
  request: Request | undefined,
  origins: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const kept = origins.filter((o) => !isSandboxPreviewUrl(o, env));
  // The same header better-auth validates (validateOrigin: origin || referer).
  const from = request?.headers.get('origin') || request?.headers.get('referer');
  if (!isSandboxPreviewUrl(from, env)) return kept;
  return kept.filter((o) => !o.includes('*') && !o.includes('?'));
}

/** The URL-valued fields better-auth validates against trustedOrigins. */
const AUTH_CALLBACK_FIELDS = ['callbackURL', 'redirectTo', 'errorCallbackURL', 'newUserCallbackURL'] as const;
type AuthCallbackField = typeof AUTH_CALLBACK_FIELDS[number];

/**
 * Longest value a callback field may carry. better-auth stores callbackURL,
 * errorCallbackURL and newUserCallbackURL of a social sign-in in its
 * verification row (the OAuth state) and puts callbackURL and redirectTo into
 * mailed links; none of them was bounded below the 1 MiB /api/auth body cap.
 * Every URL our clients send is a few dozen characters.
 */
export const AUTH_CALLBACK_MAX_CHARS = 2048;

/** The first callback field in `body` or `query` longer than AUTH_CALLBACK_MAX_CHARS, or null. */
export function oversizeCallbackField(body: unknown, query: unknown): AuthCallbackField | null {
  for (const src of [body, query]) {
    if (!src || typeof src !== 'object') continue;
    for (const f of AUTH_CALLBACK_FIELDS) {
      const v = (src as Record<string, unknown>)[f];
      if (typeof v === 'string' && v.length > AUTH_CALLBACK_MAX_CHARS) return f;
    }
  }
  return null;
}

/** The first callback field in `body` or `query` that names a sandbox preview, or null. */
export function sandboxCallbackField(
  body: unknown, query: unknown, env: NodeJS.ProcessEnv = process.env,
): AuthCallbackField | null {
  for (const src of [body, query]) {
    if (!src || typeof src !== 'object') continue;
    for (const f of AUTH_CALLBACK_FIELDS) {
      const v = (src as Record<string, unknown>)[f];
      if (typeof v === 'string' && isSandboxPreviewUrl(v, env)) return f;
    }
  }
  return null;
}
