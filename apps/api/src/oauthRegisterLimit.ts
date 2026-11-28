// Admission control and redirect-URI policy for OAuth dynamic client
// registration (POST /api/auth/oauth2/register).
//
// Registration is deliberately open (auth/index.ts:
// allowUnauthenticatedClientRegistration) so an agent can self-register a public
// client; PKCE S256 and explicit user consent gate every grant. Two things around
// it were not true:
//
// 1. It was not rate limited, although auth.md tells agents "Anonymous
//    registration is rate limited" and oauth-provider.test.ts is named for it.
//    The plugin ships a 5/60s rule for this path, but it rides better-auth's own
//    limiter, which is enabled only when NODE_ENV=production, and nothing in this
//    repo sets NODE_ENV (the same gap verifyEmailGate.ts documents; turning that
//    limiter on would also put 3/10s on /sign-in). preAuthGate does see the path
//    (POST /api/auth/* at 5/s per IP) but defaults to log mode. So one caller
//    could insert bauth_oauth_client rows, each carrying a name of its choosing
//    for a consent screen, as fast as the CP could write them.
//
// 2. A redirect URI with a wildcard host was stored. better-auth matches
//    redirect URIs by exact string (RFC 9700 §4.1.3), so the wildcard can never
//    match a real request, but it is still what a consent page would show as the
//    destination. Everything else the review asked for (javascript:/data:/
//    vbscript:, fragments, http off loopback) better-auth's SafeUrlSchema already
//    refuses; oauth-register-hardening.int.test.ts pins those.
//
// The limiter runs from better-auth's before-hook (auth/index.ts), at the
// endpoint itself, so no mount, host or upgrade path can route around it. Like
// verifyEmailGate it always enforces: no mode, no NODE_ENV. The magnitudes are
// incident dials read per call (rateLimit.ts contract); a 0 or junk value falls
// back to the default rather than switching the limit off.
//
// Multi-CP caveat (rateLimit.ts header): buckets are per process, so the
// effective ceiling is N × the configured one.

import { envFloat, noteRateDenial, rateCheck } from './rateLimit';

// better-auth's ctx.path for the registration endpoint (route template, no /api/auth).
export const OAUTH_REGISTER_PATH = '/oauth2/register';

// Defaults. An agent registers once and keeps its client_id; a developer
// iterating on one re-registers a handful of times. Per IP: 20 at once, then one
// a minute. Process-wide: 100 at once, then one every 3 s, which is room for a
// hosted agent platform registering a client per user from shared egress, while
// a flood writes at most ~29k rows a day per process instead of unbounded.
export const OAUTH_REGISTER_DEFAULTS = {
  ipBurst: 20, ipPerHour: 60,
  globalBurst: 100, globalPerHour: 1200,
} as const;

function positive(name: string, dflt: number): number {
  const v = envFloat(name, dflt);
  return v > 0 ? v : dflt;
}

export function oauthRegisterLimits() {
  const d = OAUTH_REGISTER_DEFAULTS;
  return {
    ipBurst: positive('PT_OAUTH_REGISTER_IP_BURST', d.ipBurst),
    ipRatePerS: positive('PT_OAUTH_REGISTER_IP_PER_HOUR', d.ipPerHour) / 3600,
    globalBurst: positive('PT_OAUTH_REGISTER_GLOBAL_BURST', d.globalBurst),
    globalRatePerS: positive('PT_OAUTH_REGISTER_GLOBAL_PER_HOUR', d.globalPerHour) / 3600,
  };
}

/**
 * Admission decision for one registration from `ip`.
 *
 * The IP bucket is checked FIRST, the opposite of spawnAdmit and verifyEmailGate,
 * and on purpose. There the un-rotatable axis (an org, a mailbox) is one tenant's
 * own budget. Here it is a ceiling shared by every legitimate agent in the world,
 * so a flooder that does not rotate must be stopped at its own bucket before it
 * can spend a single shared token; checked the other way round, one IP alone
 * could hold registration shut for everybody. A flooder that DOES rotate (one
 * that owns many addresses; see clientIp) passes every IP bucket, and the
 * ceiling is precisely what bounds it.
 */
export function oauthRegisterAdmit(
  ip: string, now: number = Date.now(),
): { ok: true } | { ok: false; bucket: 'ip' | 'global'; retryAfterS: number } {
  const l = oauthRegisterLimits();
  const byIp = rateCheck(`oauth-register:ip:${ip}`, l.ipRatePerS, l.ipBurst, now);
  if (!byIp.ok) {
    noteRateDenial('oauth_register_ip');
    return { ok: false, bucket: 'ip', retryAfterS: byIp.retryAfterS };
  }
  const global = rateCheck('oauth-register:global', l.globalRatePerS, l.globalBurst, now);
  if (!global.ok) {
    noteRateDenial('oauth_register_global');
    return { ok: false, bucket: 'global', retryAfterS: global.retryAfterS };
  }
  return { ok: true };
}

// The URL-valued client fields better-auth stores and later redirects to. They
// arrive top-level on register/create-client and under `update` on the
// update-client routes.
const REDIRECT_FIELDS = ['redirect_uris', 'post_logout_redirect_uris'] as const;

/**
 * The first redirect URI in a client registration/update body whose host is a
 * wildcard, or null. Parsed with WHATWG URL so a percent-encoded `%2A` (decoded
 * during host parsing) is caught too. Anything unparseable is left to
 * better-auth's own schema, which owns that 400.
 */
export function wildcardRedirectUri(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  for (const src of [b, b.update]) {
    if (!src || typeof src !== 'object') continue;
    for (const field of REDIRECT_FIELDS) {
      const list = (src as Record<string, unknown>)[field];
      if (!Array.isArray(list)) continue;
      for (const uri of list) {
        if (typeof uri !== 'string') continue;
        try {
          if (new URL(uri).hostname.includes('*')) return uri;
        } catch { /* better-auth's schema refuses it */ }
      }
    }
  }
  return null;
}

// ── Client metadata size caps ───────────────────────────────────────────────
//
// better-auth's client schema puts no length on any metadata field, so the only
// bound on what an anonymous registration stores (and every consent screen then
// renders) was the 1 MiB /api/auth body cap (auth/bodyLimit.ts): a client_name
// of a megabyte, ten thousand redirect URIs, or a 900 KB software_statement were
// all one bauth_oauth_client row. These caps sit far above every real client:
// on prod (2026-11-15) 137 clients, longest client_name 51, at most 1 contact,
// largest row 564 B.

// better-auth's ctx.path for every route that writes client metadata. The admin
// pair is SERVER_ONLY (in-process only) and capped all the same.
export const OAUTH_CLIENT_WRITE_PATHS: ReadonlySet<string> = new Set([
  OAUTH_REGISTER_PATH,
  '/oauth2/create-client',
  '/oauth2/update-client',
  '/admin/oauth2/create-client',
  '/admin/oauth2/update-client',
]);

export const OAUTH_CLIENT_CAPS = Object.freeze({
  bodyBytes: 16 * 1024,
  redirectUris: 10,
  uriChars: 2048,
  clientNameChars: 200,
  contacts: 10,
  contactChars: 320,              // RFC 5321 address maximum, with room
  softwareStatementChars: 8 * 1024,
});

const URI_LIST_FIELDS = ['redirect_uris', 'post_logout_redirect_uris'] as const;
const URI_FIELDS = ['client_uri', 'logo_uri', 'tos_uri', 'policy_uri', 'jwks_uri', 'backchannel_logout_uri'] as const;

export type ClientMetadataRefusal =
  | { status: 413; field: null; description: string }
  | { status: 400; field: string; description: string };

const tooLong = (v: unknown, max: number) => typeof v === 'string' && v.length > max;

/**
 * Why a client registration / create / update body is refused, or null.
 *
 * `declaredBytes` is the request's Content-Length when there is one; the parsed
 * body is measured too, so a chunked or in-process body is held to the same
 * cap. Only sizes are judged: a field of the wrong type is left to better-auth's
 * own schema, which owns that 400. Fields are read top-level (register,
 * create-client) and under `update` (update-client), like wildcardRedirectUri.
 */
export function oauthClientMetadataRefusal(body: unknown, declaredBytes?: number): ClientMetadataRefusal | null {
  const C = OAUTH_CLIENT_CAPS;
  const big = { status: 413 as const, field: null, description: `client metadata must be at most ${C.bodyBytes} bytes` };
  if (typeof declaredBytes === 'number' && Number.isFinite(declaredBytes) && declaredBytes > C.bodyBytes) return big;
  if (!body || typeof body !== 'object') return null;
  let measured = 0;
  try { measured = Buffer.byteLength(JSON.stringify(body) ?? '', 'utf8'); } catch { /* cyclic: not a parsed body */ }
  if (measured > C.bodyBytes) return big;
  const b = body as Record<string, unknown>;
  for (const src of [b, b.update]) {
    if (!src || typeof src !== 'object') continue;
    const s = src as Record<string, unknown>;
    const bad = (field: string, description: string): ClientMetadataRefusal => ({ status: 400, field, description });
    if (Array.isArray(s.redirect_uris) && s.redirect_uris.length > C.redirectUris) {
      return bad('redirect_uris', `at most ${C.redirectUris} redirect_uris may be registered`);
    }
    for (const field of URI_LIST_FIELDS) {
      const list = s[field];
      if (Array.isArray(list) && list.some((u) => tooLong(u, C.uriChars))) {
        return bad(field, `each of ${field} must be at most ${C.uriChars} characters`);
      }
    }
    for (const field of URI_FIELDS) {
      if (tooLong(s[field], C.uriChars)) return bad(field, `${field} must be at most ${C.uriChars} characters`);
    }
    if (tooLong(s.client_name, C.clientNameChars)) {
      return bad('client_name', `client_name must be at most ${C.clientNameChars} characters`);
    }
    if (Array.isArray(s.contacts)) {
      if (s.contacts.length > C.contacts) return bad('contacts', `at most ${C.contacts} contacts may be registered`);
      if (s.contacts.some((x) => tooLong(x, C.contactChars))) {
        return bad('contacts', `each contact must be at most ${C.contactChars} characters`);
      }
    }
    if (tooLong(s.software_statement, C.softwareStatementChars)) {
      return bad('software_statement', `software_statement must be at most ${C.softwareStatementChars} characters`);
    }
    // Back-channel logout makes the control plane POST to this URL on every
    // sign-out of a session the client holds a token for, inline, with a 5 s
    // timeout. The library checks only how the URL is spelled (no DNS, no IP
    // pin), so an ANONYMOUS registration could name a public host that resolves
    // to a private address and time its own sign-outs to map internal ports.
    // No client uses it (prod 2026-11-16: 0 of 137); clearing it stays allowed.
    if (s.backchannel_logout_uri !== undefined && s.backchannel_logout_uri !== null && s.backchannel_logout_uri !== '') {
      return bad('backchannel_logout_uri', 'backchannel_logout_uri is not supported');
    }
  }
  return null;
}
