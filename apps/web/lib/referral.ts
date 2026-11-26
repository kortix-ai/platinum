// The referral link, on the web side (the program: apps/api/src/referrals.ts,
// docs/referrals.md).
//
//   platinum.dev/<any page>?r=CODE   proxy.ts sets the first-party cookie pt_ref=CODE
//                                    (first touch wins) and 307s to the same URL
//                                    without `r`, so a shared link does not carry
//                                    the code any further.
//   platinum.dev/r/CODE              307 to /?r=CODE.
//
// pt_ref is HttpOnly and scoped to .platinum.dev so api.platinum.dev receives it
// on the sign-up request. The page cannot read it, so the redirect also sets
// pt_ref_hit=CODE (readable, ten minutes): the capture in app/layout.tsx
// (components/referral-capture.tsx) counts the landing (POST /v1/referrals/hit), keeps the first code in
// localStorage for a browser that drops cookies, and deletes pt_ref_hit. The
// dashboard sends that stored code as `ref` with the sign-up body.

export const REF_PARAM = 'r';
export const REF_COOKIE = 'pt_ref';
export const REF_HIT_COOKIE = 'pt_ref_hit';
export const REF_STORAGE_KEY = 'pt_ref';
/** 90 days: how long a click keeps counting toward a signup (docs/referrals.md). */
export const REF_COOKIE_MAX_AGE_S = 90 * 24 * 60 * 60;
export const REF_HIT_MAX_AGE_S = 10 * 60;
/** The shape the API accepts (apps/api/src/referrals.ts CODE_RE), after lowercasing. */
export const REF_CODE_RE = /^[a-z0-9]{6,16}$/;
const SHORT_LINK_RE = /^\/r\/([^/]+)\/?$/;

/** A code from a link or a store, lowercased; null when it is not a code. */
export function normalizeRefCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  return REF_CODE_RE.test(s) ? s : null;
}

/** Domain=.platinum.dev on the platinum.dev fleet (so the API subdomain gets it); host-only elsewhere (localhost, previews). */
export function refCookieDomain(hostname: string): string | undefined {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h === 'platinum.dev' || h.endsWith('.platinum.dev') ? '.platinum.dev' : undefined;
}

export type RefCookie = {
  name: string; value: string; maxAge: number; path: '/'; sameSite: 'lax'; secure: boolean; httpOnly: boolean; domain?: string;
};

export type RefDecision =
  | { kind: 'none' }
  | { kind: 'redirect'; location: string; cookies: RefCookie[] };

/**
 * What the proxy does with a request: nothing, or a redirect that may set cookies.
 * Pure (URL in, decision out) so the tests drive it without a server.
 *
 * - `/r/CODE` → `/?r=CODE` (a malformed code → `/`).
 * - `?r=` on any page → the same URL without it. A valid code sets pt_ref unless
 *   one is already set (first touch wins), and always sets pt_ref_hit so the
 *   landing is counted. A malformed code sets nothing.
 */
export function referralDecision(url: URL, existingRef: string | undefined | null, method = 'GET'): RefDecision {
  if (method !== 'GET' && method !== 'HEAD') return { kind: 'none' };
  const short = SHORT_LINK_RE.exec(url.pathname);
  if (short) {
    let raw = short[1];
    try { raw = decodeURIComponent(raw); } catch { /* malformed escape: fails the shape check */ }
    const code = normalizeRefCode(raw);
    return { kind: 'redirect', location: code ? `/?${REF_PARAM}=${code}` : '/', cookies: [] };
  }
  if (!url.searchParams.has(REF_PARAM)) return { kind: 'none' };
  const code = normalizeRefCode(url.searchParams.get(REF_PARAM));
  const clean = new URL(url.toString());
  clean.searchParams.delete(REF_PARAM);
  // Same-origin only: a path that starts with // or /\ (//evil.example/?r=x)
  // would make the Location protocol-relative, an open redirect. Vercel
  // normalizes such paths before the proxy today; this does not rely on it.
  const path = clean.pathname.replace(/^[\/\\]+/, '/');
  const location = path + (clean.searchParams.size ? `?${clean.searchParams.toString()}` : '') + clean.hash;
  const cookies: RefCookie[] = [];
  if (code) {
    const base = { path: '/' as const, sameSite: 'lax' as const, secure: url.protocol === 'https:', domain: refCookieDomain(url.hostname) };
    if (!normalizeRefCode(existingRef)) {
      cookies.push({ ...base, name: REF_COOKIE, value: code, maxAge: REF_COOKIE_MAX_AGE_S, httpOnly: true });
    }
    cookies.push({ ...base, name: REF_HIT_COOKIE, value: code, maxAge: REF_HIT_MAX_AGE_S, httpOnly: false });
  }
  return { kind: 'redirect', location, cookies };
}

export interface CaptureEnv {
  document: { cookie: string };
  localStorage: Pick<Storage, 'getItem' | 'setItem'> | null;
  fetch: (url: string, init: RequestInit) => Promise<unknown>;
  location: { hostname: string };
  now?: () => number;
}

/**
 * The capture, run once per page load by components/referral-capture.tsx. Does
 * nothing unless pt_ref_hit is set. Then it clears the marker, keeps the first
 * code in localStorage with its time (a live stored code is not replaced), and
 * counts the landing. Returns the code it saw, or null. Never throws.
 *
 * A client effect, not an inline <script>: a page React renders on the client
 * (a not-found answer) never executes an inline script, and those landings
 * were not counted.
 */
export function captureReferralLanding(env: CaptureEnv): string | null {
  try {
    // Every pt_ref_hit the page can see. It is Domain=.platinum.dev, so a
    // sandbox preview (*.sbx.platinum.dev, tenant code) can add its own beside
    // ours with a narrower Path, and the first copy used to be the one kept and
    // sent as the sign-up's `ref`. Copies that disagree are nobody's landing.
    const values = [...env.document.cookie.matchAll(new RegExp(`(?:^|;)\\s*${REF_HIT_COOKIE}=([^;]*)`, 'g'))].map((m) => m[1].trim());
    if (!values.length || values.some((v) => v !== values[0]) || !/^[a-z0-9]{6,16}$/.test(values[0])) return null;
    const code = values[0];
    const now = (env.now ?? Date.now)();
    const domain = refCookieDomain(env.location.hostname);
    env.document.cookie = `${REF_HIT_COOKIE}=; Max-Age=0; Path=/${domain ? `; Domain=${domain}` : ''}`;
    try {
      if (env.localStorage && !storedRefCode(env.localStorage, now)) {
        env.localStorage.setItem(REF_STORAGE_KEY, JSON.stringify({ code, at: now }));
      }
    } catch { /* storage blocked: the cookie still carries the code */ }
    try {
      void env.fetch('/v1/referrals/hit', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }), keepalive: true, credentials: 'omit',
      }).catch(() => {});
    } catch { /* the count is best effort */ }
    return code;
  } catch {
    return null;
  }
}

/** The stored first-touch code, if it is still inside the cookie's 90 days. For the sign-up body's `ref`. */
export function storedRefCode(storage: Pick<Storage, 'getItem'> | null | undefined, now = Date.now()): string | null {
  try {
    const raw = storage?.getItem(REF_STORAGE_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || typeof o.at !== 'number' || !(now - o.at < REF_COOKIE_MAX_AGE_S * 1000)) return null;
    return normalizeRefCode(o.code);
  } catch {
    return null;
  }
}
