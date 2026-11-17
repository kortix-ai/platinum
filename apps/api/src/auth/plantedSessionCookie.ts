// A session cookie a preview page planted is never the one that signs a request.
//
// Sandbox previews are served from <port>-<id>.sbx.platinum.dev, the same
// registrable domain as the dashboard and the API, and the session cookie is
// `Domain=.platinum.dev` (auth/index.ts, crossSubDomainCookies). A tenant's
// preview page can therefore run
//
//   document.cookie = "__Secure-pt.session_token=<the attacker's own signed
//     session>; Domain=platinum.dev; Path=/v1/secrets; Secure"
//
// in a visitor's browser. The edge and the CP only filter Set-Cookie HEADERS
// (edge platformCookies.ts, sandboxProxy.ts), never script. HttpOnly only stops
// an overwrite of the same name, domain AND path, so the planted cookie sits
// beside the visitor's Path=/ one, and RFC 6265 sends the longer path FIRST:
// `Cookie: __Secure-pt.session_token=ATTACKER; __Secure-pt.session_token=VICTIM`.
// better-call's parser keeps the first, so on those paths the visitor's own
// dashboard ran in the attacker's account: secrets saved, a GitHub install
// connected (defeating the signed connect state), a CLI key minted (`pt login`
// via /v1/auth/api-keys) all landed in the attacker's org (security review
// 2026-11-16, edge + web reviews independently).
//
// A browser holds two cookies of one session name only when something other
// than this API set one of them: the API sets exactly one, Path=/. So a request
// carrying any session cookie name twice is treated as signed out. Ingress
// (server.ts) strips every session cookie from it before anything reads it, and
// the response expires the copies at every path the request could have carried
// them from, so the browser is clean after one request. The visitor signs in
// again; the planted cookie is gone.
//
// What this cannot stop: a planted cookie when the visitor has NO session (one
// cookie, no duplicate; the dashboard then shows the attacker's account and
// email), and junk cookies that push headers past limits. Both end only when
// previews move to their own registrable domain (or sbx.platinum.dev joins the
// Public Suffix List).

/** better-auth's session cookies (cookiePrefix 'pt'): the token, the cache and the cache's chunks. */
const SESSION_COOKIE = /^(?:__Secure-|__Host-)?pt\.session_(?:token|data)(?:\.\d{1,3})?$/;

/** Ingress marks a request whose session cookies it stripped; the value lists their names. */
export const PLANTED_SESSION_HEADER = 'x-pt-planted-session-cookie';

function cookieName(part: string): string {
  const eq = part.indexOf('=');
  return (eq < 0 ? part : part.slice(0, eq)).trim();
}

export type PlantedSessionCookies = {
  /** Every session cookie name the request carried (each once). */
  names: string[];
  /** The Cookie header without any session cookie; '' when nothing else is left. */
  stripped: string;
};

/**
 * Null unless the Cookie header carries some session cookie name more than
 * once. Then every session cookie is dropped (not just the repeated one: a
 * token from one session beside a cache from another is no session at all).
 */
export function plantedSessionCookies(cookieHeader: string | null | undefined): PlantedSessionCookies | null {
  if (!cookieHeader || !cookieHeader.includes('pt.session_')) return null;
  const parts = cookieHeader.split(';').map((p) => p.trim()).filter(Boolean);
  const seen = new Set<string>();
  let repeated = false;
  for (const p of parts) {
    const n = cookieName(p);
    if (!SESSION_COOKIE.test(n)) continue;
    if (seen.has(n)) repeated = true;
    seen.add(n);
  }
  if (!repeated) return null;
  return {
    names: [...seen],
    stripped: parts.filter((p) => !SESSION_COOKIE.test(cookieName(p))).join('; '),
  };
}

/** Most path prefixes one response expires: a deeper request path still clears its first 16 levels. */
const MAX_PATH_LEVELS = 16;

/**
 * The paths a cookie sent with `path` could have been set for, Path=/ aside:
 * each prefix at a segment boundary, with and without its trailing slash
 * (RFC 6265 5.1.4: both "/v1" and "/v1/" match "/v1/secrets").
 */
export function cookiePathsFor(path: string): string[] {
  const out: string[] = [];
  const clean = path.startsWith('/') ? path : `/${path}`;
  let levels = 0;
  for (let i = 1; i <= clean.length && levels < MAX_PATH_LEVELS; i++) {
    if (i === clean.length || clean[i] === '/') {
      const p = clean.slice(0, i);
      if (p !== '/' && !out.includes(p)) { out.push(p); levels++; }
      if (i < clean.length && !out.includes(`${p}/`)) out.push(`${p}/`);
    }
  }
  return out;
}

/**
 * Set-Cookie values that expire `names` everywhere this request could have
 * carried them from: every path prefix on the shared cookie domain, plus Path=/
 * there and host-only, unless the response itself sets that name (a sign-in
 * answered on a request that still carried the planted copies must keep the
 * fresh session it issues).
 */
export function expirePlantedSessionCookies(names: string[], path: string, cookieDomain: string | undefined, setByResponse: Set<string>): string[] {
  const out: string[] = [];
  for (const name of names) {
    // A __Secure-/__Host- name is only accepted with Secure; a plain one (a
    // local http dev profile) must not carry it or the browser ignores it.
    const secure = name.startsWith('__Secure-') || name.startsWith('__Host-') ? '; Secure' : '';
    const expire = (p: string, domain?: string) =>
      `${name}=; Path=${p}${domain ? `; Domain=${domain}` : ''}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}; HttpOnly; SameSite=Lax`;
    // A sibling host can only plant on the shared cookie domain; without one
    // (a self-hosted single host) the copies are host-only.
    for (const p of cookiePathsFor(path)) out.push(expire(p, cookieDomain));
    if (setByResponse.has(name)) continue;
    if (cookieDomain) out.push(expire('/', cookieDomain));
    out.push(expire('/'));
  }
  return out;
}

/** Names a response's Set-Cookie headers set. */
export function namesSetBy(headers: Headers): Set<string> {
  const set = new Set<string>();
  const all = typeof (headers as any).getSetCookie === 'function' ? (headers as any).getSetCookie() as string[] : [];
  for (const v of all) set.add(cookieName(v.split(';')[0] ?? ''));
  return set;
}

// One line a minute at most: a page can plant on every visit, and the line is
// an attack signal, not a per-request log.
let lastLogAt = 0;
let suppressed = 0;
export function logPlantedSessionCookies(names: string[], path: string, host: string, origin: string | null, referer: string | null): void {
  const now = Date.now();
  if (now - lastLogAt < 60_000) { suppressed++; return; }
  const more = suppressed ? ` (+${suppressed} since the last line)` : '';
  lastLogAt = now;
  suppressed = 0;
  const from = (origin ?? referer ?? '').slice(0, 200);
  console.warn(`[auth] repeated session cookie: treated as signed out and expired; names=${names.join(',')} host=${host.slice(0, 200)} path=${path.slice(0, 200)} from=${from || '-'}${more}`);
}

/**
 * Hono middleware: the answer to a request ingress marked (PLANTED_SESSION_HEADER)
 * expires every copy of its session cookies it could have come from.
 */
export function plantedSessionExpiry(cookieDomain: () => string | undefined) {
  return async (c: { req: { header(name: string): string | undefined; path: string }; res: Response }, next: () => Promise<void>) => {
    const names = c.req.header(PLANTED_SESSION_HEADER);
    await next();
    if (!names) return;
    try {
      for (const v of expirePlantedSessionCookies(names.split(','), c.req.path, cookieDomain(), namesSetBy(c.res.headers))) {
        c.res.headers.append('set-cookie', v);
      }
    } catch (e: any) {
      // An immutable Response (a proxied stream) cannot take headers; the
      // request was still signed out, which is the part that matters.
      console.warn(`[auth] planted-cookie expiry not set on ${c.req.path.slice(0, 200)}: ${e?.message ?? e}`);
    }
  };
}
