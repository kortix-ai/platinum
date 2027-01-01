// THE PLATFORM'S OWN AUTH COOKIES NEVER CROSS INTO A GUEST, IN EITHER DIRECTION.
//
// The dashboard session is a better-auth cookie scoped to the PARENT domain
// (PT_COOKIE_DOMAIN=.platinum.dev, auth/index.ts crossSubDomainCookies) so that
// platinum.dev and api.platinum.dev share it. Sandbox previews live under the
// same parent: `<port>-<id>.<region>.sbx.platinum.dev`,
// `<slug>.apps.sbx.platinum.dev`, the E2B service hosts. So every browser that
// is signed in to Platinum sends its session to every preview it opens, and the
// preview is arbitrary code run by whichever tenant owns that sandbox.
//
// Measured on Dev 2026-10-22 against a header-echo guest behind a real preview
// URL: `Cookie: __Secure-pt.session_token=…; __Secure-pt.session_data=…;
// theirs=1` reached the guest verbatim, and a guest
// `Set-Cookie: __Secure-pt.session_token=tossed; Domain=.platinum.dev` reached
// the browser unchanged. The first is a cross-org account takeover by sending
// someone a link; the second lets a sandbox plant (fix) a session onto the
// dashboard.
//
// This module is the one rule both proxy hops apply (apps/edge for the host
// edge, apps/api/src/sandboxProxy.ts for the control plane, which imports it
// the same way it imports previewToken.ts). Both hops apply it because they
// roll separately: a CP that filters protects a fleet whose edges have not been
// redeployed yet, and an edge that filters protects a request that reached it
// by any other path.
//
// What counts as a platform cookie: every cookie better-auth creates is
// `${cookiePrefix}.${name}` (createCookieGetter in better-auth's
// dist/cookies/index.mjs), behind `__Secure-` when the base URL is https. With
// cookiePrefix 'pt' that is pt.session_token, pt.session_data (and its chunks
// pt.session_data.0, .1, …), pt.account_data, pt.dont_remember,
// pt.oauth_state, pt.admin_session (admin impersonation keeps the ADMIN'S
// session there). A prefix match covers all of them and any a future plugin
// adds; platformCookies.test.ts asserts it against the names the configured
// better-auth instance actually emits, so a prefix change cannot drift silently.
//
// The web's referral cookies are ours too: pt_ref (who brought this browser,
// read at sign-up) and pt_ref_hit (the landing marker the page reads), both
// Domain=.platinum.dev (apps/web/lib/referral.ts). A guest that set its own
// `pt_ref=<its code>; Domain=platinum.dev; Path=/api/auth` was sent first at
// sign-up and paid the referral of whoever really brought the user. By exact
// name, not a `pt_` prefix: guest apps have cookies of their own that start
// that way. (Guest JavaScript can still write document.cookie; the API refuses
// two disagreeing pt_ref values, apps/api/src/referrals.ts refFromCookieHeader.)
//
// Everything else a browser sends (the guest app's own cookies) passes
// byte-for-byte: guest apps rely on them. The real fix is serving previews
// from a separate registrable domain so the browser never sends the session in
// the first place; until then this is the boundary.

/** better-auth `advanced.cookiePrefix` (apps/api/src/auth/index.ts). */
export const PLATFORM_COOKIE_PREFIX = 'pt';

// Cookie-name prefixes a browser enforces (RFC 6265bis §4.1.3). Matched
// case-insensitively: browsers have moved to case-insensitive prefix handling,
// and over-matching here only ever drops a cookie named like ours.
const BROWSER_NAME_PREFIXES = ['__secure-', '__host-'];

/** The platform's cookies outside better-auth, by exact name (apps/web/lib/referral.ts). */
export const PLATFORM_COOKIE_NAMES: ReadonlySet<string> = new Set(['pt_ref', 'pt_ref_hit']);

/** Is `name` (a cookie name as a browser sends or a server sets it) one of ours? */
export function isPlatformCookieName(name: string): boolean {
  let n = name.trim().toLowerCase();
  for (const p of BROWSER_NAME_PREFIXES) {
    if (n.startsWith(p)) { n = n.slice(p.length); break; }
  }
  return n.startsWith(`${PLATFORM_COOKIE_PREFIX}.`) || PLATFORM_COOKIE_NAMES.has(n);
}

/**
 * The cookie name a browser will associate with one `name=value` pair.
 *
 * A pair with no '=' is a nameless cookie, and so is one that starts with '='
 * (RFC 6265bis §5.6 step 3). A browser sends a nameless cookie back as its bare
 * VALUE, so `Set-Cookie: =pt.session_token=x` returns as
 * `Cookie: pt.session_token=x` — indistinguishable from the real one. Judging
 * by what comes back closes that spelling too.
 */
function cookieNameOf(pair: string): string {
  const p = pair.replace(/^[\s=]+/, '');
  const eq = p.indexOf('=');
  return eq < 0 ? p : p.slice(0, eq);
}

/**
 * The request `Cookie` header with every platform cookie removed, or null when
 * nothing is left (the caller drops the header rather than send an empty one).
 * A header with no platform cookie is returned exactly as given.
 */
export function stripPlatformCookies(cookieHeader: string | null | undefined): string | null {
  if (cookieHeader == null) return null;
  const pairs = cookieHeader.split(';');
  const kept = pairs.filter((pair) => !isPlatformCookieName(cookieNameOf(pair)));
  if (kept.length === pairs.length) return cookieHeader.trim() ? cookieHeader : null;
  const out = kept.map((pair) => pair.trim()).filter(Boolean).join('; ');
  return out || null;
}

/**
 * Does a guest response `Set-Cookie` value name a platform cookie? Such a
 * header is dropped: a sandbox must not be able to set, overwrite or expire the
 * dashboard's session (cookie tossing / session fixation onto platinum.dev).
 * Every other Set-Cookie passes untouched — real apps send hundreds.
 */
export function isPlatformSetCookie(setCookieValue: string): boolean {
  const semi = setCookieValue.indexOf(';');
  return isPlatformCookieName(cookieNameOf(semi < 0 ? setCookieValue : setCookieValue.slice(0, semi)));
}
