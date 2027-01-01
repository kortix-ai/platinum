// Who may open an app's URL, judged by the control plane's proxy before a
// request goes anywhere near the app (sandboxProxy.ts).
//
//   public    anyone (the default).
//   password  a browser shows a password page; the right password sets a signed
//             cookie for 24 h. Any other client gets a 401.
//   token     every request carries the secret, as `Authorization: Bearer` or
//             `x-pt-app-token`.
//   none      nobody: no name leads to the app (routeSql.ts), so its visitors never get here.
//
// The gate runs before the proxy counts activity, signs a route or dials the
// host, so a visitor who is turned away never wakes the app or costs its owner
// anything. The access cookie and the token header never reach the app; the
// app's own cookies pass byte-for-byte.
//
// A cookie names the app, a fingerprint of the password it was issued for and
// its expiry, under an HMAC of the apps root secret. Changing the password
// changes the fingerprint, so every cookie issued for the old one stops
// working at once.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { resolveAppsRootSecret } from '../bootSecrets';
import { clientIp, rateCheck, rateIpKey } from '../rateLimit';
import { decrypt, type EncryptedSecret } from '../secrets';
import type { AppAccessMode } from './schema';

export const APP_ACCESS_MODES = ['public', 'password', 'token', 'none'] as const satisfies readonly AppAccessMode[];
/** Why an open WebSocket was closed, as its client reads it. */
export const APP_ACCESS_CHANGED = "the app's access changed";
export const APP_DELETED = 'the app was deleted';
/** What the proxy knows about an app route's gate. Absent on sandbox routes. */
export type AppAccess = { appId: string; mode: AppAccessMode; secretEnc: EncryptedSecret | null };

export const APP_TOKEN_HEADER = 'x-pt-app-token';
export const ACCESS_LOGIN_PATH = '/__pt_access/login';
/** Plain-HTTP name (a localhost apps domain); `__Host-` needs Secure, which needs HTTPS. */
export const ACCESS_COOKIE = 'pt_app_access';
export const ACCESS_COOKIE_HTTPS = '__Host-pt_app_access';
export const ACCESS_COOKIE_TTL_S = 24 * 60 * 60;
export const LOGIN_BODY_MAX_BYTES = 8 * 1024;
/** Password attempts per client address and app: 10 at once, then 10 a minute. */
export const LOGIN_BURST = 10;
export const LOGIN_RATE_PER_S = 10 / 60;

export type AccessVerdict =
  /** Forward it. `dropAuthorization`: the Authorization header carries this gate's token, so it is not the app's. */
  | { kind: 'allow'; dropAuthorization: boolean }
  /** Answer with this; nothing is forwarded. */
  | { kind: 'respond'; response: Response };

/** The route row's columns as the app route query selects them. */
export function appAccessOf(r: { app_id: string; access_mode: string | null; access_secret_enc: EncryptedSecret | null }): AppAccess {
  return { appId: r.app_id, mode: (r.access_mode ?? 'public') as AppAccessMode, secretEnc: r.access_secret_enc ?? null };
}

/** The rule itself: the mode and what the secret is. The same for the same secret sealed again. */
export function accessRule(access: Pick<AppAccess, 'mode' | 'secretEnc'>): string {
  if (access.mode === 'public') return 'public';
  const secret = openSecret(access.secretEnc);
  return `${access.mode}:${secret === null ? '' : secretFp(secret)}`;
}

/**
 * Equal strings, in time that tells neither their content nor their length:
 * the comparison is of their SHA-256 digests, which are always 32 bytes.
 */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** The secret, or null when there is none or it cannot be read. */
export function openSecret(enc: EncryptedSecret | null): string | null {
  if (!enc) return null;
  try { return decrypt(enc); } catch { return null; }
}

const mac = (purpose: string, data: string) => createHmac('sha256', resolveAppsRootSecret()).update(`app-access:${purpose}:v1:${data}`).digest('hex');
/** 16 hex of a keyed hash of the password: changes with it, and says nothing about it without the root secret. */
const secretFp = (secret: string) => mac('fp', secret).slice(0, 16);

export function mintAccessCookie(appId: string, secret: string, nowS = Math.floor(Date.now() / 1000)): string {
  const payload = `${appId}.${secretFp(secret)}.${nowS + ACCESS_COOKIE_TTL_S}`;
  return `v1.${payload}.${mac('cookie', payload)}`;
}

export function verifyAccessCookie(value: string, appId: string, secret: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  const parts = value.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return false;
  const [, id, fp, exp, sig] = parts as [string, string, string, string, string];
  if (!/^\d{1,12}$/.test(exp)) return false;
  // Every check runs whatever the others found.
  const signed = sameSecret(sig, mac('cookie', `${id}.${fp}.${exp}`));
  const forApp = sameSecret(id, appId);
  const forSecret = sameSecret(fp, secretFp(secret));
  return signed && forApp && forSecret && Number(exp) > nowS;
}

/** The scheme the visitor used: the CP sits behind a TLS-terminating proxy that says so. */
export function isHttps(req: Request, url: URL): boolean {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto ? proto === 'https' : url.protocol === 'https:';
}

/** A pair's name as a browser sends it back (platformCookies.ts cookieNameOf: a nameless `=x=y` returns as `x=y`). */
const cookieNameOf = (pair: string) => {
  const p = pair.replace(/^[\s=]+/, '');
  const eq = p.indexOf('=');
  return eq < 0 ? p : p.slice(0, eq);
};
const isAccessCookieName = (name: string) => {
  const n = name.trim().toLowerCase();
  return n === ACCESS_COOKIE || n === ACCESS_COOKIE_HTTPS.toLowerCase();
};

/**
 * The request `Cookie` header without the access cookie, or null when nothing
 * is left. A header without one is returned exactly as given.
 */
export function stripAccessCookies(cookieHeader: string | null): string | null {
  if (cookieHeader == null) return null;
  const pairs = cookieHeader.split(';');
  const kept = pairs.filter((p) => !isAccessCookieName(cookieNameOf(p)));
  if (kept.length === pairs.length) return cookieHeader.trim() ? cookieHeader : null;
  return kept.map((p) => p.trim()).filter(Boolean).join('; ') || null;
}

function cookieValues(cookieHeader: string | null, name: string): string[] {
  if (!cookieHeader) return [];
  const out: string[] = [];
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === name) out.push(pair.slice(eq + 1).trim());
    if (out.length >= 4) break;
  }
  return out;
}

/** Stands for the app's own origin: a path that resolves here resolves to whatever host serves it. */
const APP_ORIGIN = 'http://next.invalid';
const isLocalPath = (p: string) => p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/\\') && !/[\x00-\x1f\x7f]/.test(p);

/**
 * A same-origin path to return to after the login, or '/'. Only a path on this
 * host: never `//host`, `/\host`, a scheme, or a control character a browser
 * strips (a tab or newline in `/\t/host` makes it `//host`). What is judged is
 * the path as it is sent: resolving dot segments turns `/.//host` into `//host`.
 */
export function safeNext(next: string | null | undefined): string {
  if (typeof next !== 'string' || next.length > 2048 || !isLocalPath(next)) return '/';
  try {
    const u = new URL(next, APP_ORIGIN);
    const path = `${u.pathname}${u.search}${u.hash}`;
    return isLocalPath(path) && new URL(path, APP_ORIGIN).origin === APP_ORIGIN ? path : '/';
  } catch { return '/'; }
}

const json = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const unauthorized = (headers: Record<string, string> = {}) => json(401, { error: 'authentication required', code: 'app_unauthorized' }, headers);

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const LOGIN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** The password page: no script, no outside resource, nothing to frame it. */
export function loginPage(next: string, status: number, error?: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Password required</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f6f6f7;color:#18181b}
form{width:min(340px,90vw);background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px}
h1{font-size:18px;margin:0 0 4px}p{margin:0 0 18px;color:#52525b}
input{width:100%;padding:10px 12px;border:1px solid #d4d4d8;border-radius:8px;font:inherit}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#18181b;color:#fff;font:inherit;cursor:pointer}
.err{color:#b91c1c;margin:0 0 12px}
@media (prefers-color-scheme:dark){body{background:#09090b;color:#fafafa}form{background:#18181b;border-color:#27272a}p{color:#a1a1aa}input{background:#09090b;color:#fafafa;border-color:#3f3f46}button{background:#fafafa;color:#09090b}.err{color:#f87171}}
</style></head><body>
<form method="post" action="${ACCESS_LOGIN_PATH}">
<h1>Password required</h1><p>This app is protected. Enter its password to continue.</p>
${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
<input type="hidden" name="next" value="${escapeHtml(next)}">
<input type="password" name="password" aria-label="Password" placeholder="Password" autocomplete="current-password" required autofocus>
<button type="submit">Continue</button>
</form></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': LOGIN_PAGE_CSP, 'x-content-type-options': 'nosniff',
      // same-origin, not no-referrer: under that one a browser posts this form with `Origin: null`, which login() refuses.
      'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
    },
  });
}

/** At most `max` bytes of the body as text, or null when it is longer. */
async function readBounded(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * A login posted from another origin is refused: nobody signs a visitor in on
 * someone else's behalf. The whole origin counts, scheme and port included.
 * A front door that sets `Referrer-Policy: no-referrer` on every answer makes
 * a browser post the app's own form with `Origin: null`: then Sec-Fetch-Site
 * decides, which the browser sets and no page can.
 */
function crossSite(req: Request, url: URL): boolean {
  const site = req.headers.get('sec-fetch-site')?.toLowerCase();
  if (site === 'cross-site') return true;
  const origin = req.headers.get('origin');
  if (origin === null || (origin === 'null' && site === 'same-origin')) return false;
  try { return new URL(origin).origin !== new URL(`${isHttps(req, url) ? 'https' : 'http'}://${req.headers.get('host') ?? ''}`).origin; }
  catch { return true; }
}

async function login(req: Request, url: URL, access: AppAccess, secret: string | null): Promise<Response> {
  if (crossSite(req, url)) {
    void req.body?.cancel().catch(() => {});
    return json(403, { error: 'a login must be posted from the app\'s own page', code: 'app_login_cross_site' });
  }
  const limit = rateCheck(`app-login:${access.appId}:${rateIpKey(clientIp(req.headers))}`, LOGIN_RATE_PER_S, LOGIN_BURST);
  if (!limit.ok) {
    void req.body?.cancel().catch(() => {});
    return json(429, { error: 'too many attempts; wait a minute and try again', code: 'app_login_rate_limited' }, { 'retry-after': String(limit.retryAfterS) });
  }
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    void req.body?.cancel().catch(() => {});
    return json(415, { error: 'send the login as a form', code: 'app_login_bad_body' });
  }
  const body = await readBounded(req, LOGIN_BODY_MAX_BYTES);
  if (body === null) return json(413, { error: 'request body too large', code: 'payload_too_large' });
  const form = new URLSearchParams(body);
  const next = safeNext(form.get('next'));
  // No stored password (it could not be read): nothing can match, and the page says only that it was wrong.
  if (secret === null || !sameSecret(form.get('password') ?? '', secret)) return loginPage(next, 401, 'Wrong password.');
  const https = isHttps(req, url);
  const cookie = `${https ? ACCESS_COOKIE_HTTPS : ACCESS_COOKIE}=${mintAccessCookie(access.appId, secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ACCESS_COOKIE_TTL_S}${https ? '; Secure' : ''}`;
  return new Response(null, { status: 303, headers: { location: next, 'set-cookie': cookie, 'cache-control': 'no-store' } });
}

/**
 * Whether a token arrives as it was sent: visible ASCII, spaces only inside. A
 * header's value is trimmed on the way, control characters are refused, and
 * beyond ASCII clients and proxies do not agree on the bytes.
 */
export const fitsHeader = (token: string): boolean => /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(token);

const bearerOf = (h: string | null): string | null => {
  const m = h ? /^Bearer[ \t]+(\S.*)$/i.exec(h) : null;
  return m ? m[1]!.trim() : null;
};

/**
 * Judge one request to an app route (HTTP or a WebSocket upgrade). `access`
 * absent: a sandbox route, which this gate does not cover. An unknown mode, or
 * a protected app whose secret cannot be read, lets nobody in.
 */
export async function checkAppAccess(req: Request, access: AppAccess | undefined, url: URL): Promise<AccessVerdict> {
  if (!access || access.mode === 'public') return { kind: 'allow', dropAuthorization: false };
  const secret = openSecret(access.secretEnc);

  if (access.mode === 'token') {
    if (secret !== null) {
      const header = req.headers.get(APP_TOKEN_HEADER);
      const bearer = bearerOf(req.headers.get('authorization'));
      const byHeader = header !== null && sameSecret(header.trim(), secret);
      const byBearer = bearer !== null && sameSecret(bearer, secret);
      // Judged apart: a client that sends the token both ways leaves neither for the app.
      if (byHeader || byBearer) return { kind: 'allow', dropAuthorization: byBearer };
    }
    void req.body?.cancel().catch(() => {});
    return { kind: 'respond', response: unauthorized({ 'www-authenticate': 'Bearer realm="app"' }) };
  }

  if (access.mode === 'password') {
    if (url.pathname === ACCESS_LOGIN_PATH) {
      if (req.method === 'POST') return { kind: 'respond', response: await login(req, url, access, secret) };
      return { kind: 'respond', response: loginPage(safeNext(url.searchParams.get('next')), 200) };
    }
    if (secret !== null) {
      const name = isHttps(req, url) ? ACCESS_COOKIE_HTTPS : ACCESS_COOKIE;
      for (const v of cookieValues(req.headers.get('cookie'), name)) {
        if (verifyAccessCookie(v, access.appId, secret)) return { kind: 'allow', dropAuthorization: false };
      }
    }
    void req.body?.cancel().catch(() => {});
    const page = (req.method === 'GET' || req.method === 'HEAD')
      && req.headers.get('upgrade')?.toLowerCase() !== 'websocket'
      && (req.headers.get('accept') ?? '').toLowerCase().includes('text/html');
    return { kind: 'respond', response: page ? loginPage(safeNext(`${url.pathname}${url.search}`), 401) : unauthorized() };
  }

  void req.body?.cancel().catch(() => {});
  return { kind: 'respond', response: unauthorized() };
}
