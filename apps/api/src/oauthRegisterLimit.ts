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
 * could hold registration shut for everybody. A flooder that DOES rotate (behind
 * our proxy the key is the client-supplied XFF[0], see rateLimitIp) passes every
 * IP bucket, and the ceiling is precisely what bounds it.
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
