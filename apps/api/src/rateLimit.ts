// In-memory token bucket for per-(IP, route) rate limit. Used to bound DoS
// against the spawn endpoint — stolen-token or rogue-script can otherwise
// flood the scheduler before PT_ORG_MAX_INFLIGHT throttles them.
//
// Why in-memory: at 10k users on a single CP we're talking ≤10k buckets;
// ~80 bytes each = ~800 KB. No Redis dependency, no extra process.
// On CP restart, buckets reset — acceptable: bursts re-allowed for a few
// seconds, which is less of a concern than a hard external dep.
//
// Multi-CP HA caveat: each CP keeps its own buckets, so the effective
// global rate is N × the configured rate. Document if/when HA lands.

import { dashboardCorsHeaders } from './dashboardOrigins';
// sheddingBrake is a leaf (it imports nothing), so this cannot close a cycle.
import { spreadRetryAfterSeconds } from './sheddingBrake';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

const buckets = new Map<string, Bucket>();

// Hard ceiling on the map. The periodic sweep below is not enough on its own:
// a caller that rotates its bucket key every request (trivial behind a proxy,
// where the forwarded chain is client-supplied) inserts a fresh entry per
// request and can outrun a 5-minute sweep by millions of entries.
const maxBuckets = (): number => envInt('PT_RATE_MAX_BUCKETS', 200_000);
const EVICT_SAMPLE = 16;

// Sampled-LRU eviction. Deliberately NOT `buckets.keys().next().value`: rateCheck
// mutates entries in place and never re-inserts, so Map order is INSERTION order.
// Evicting the head therefore drops the longest-lived legitimate limiter while a
// key-rotation flood's freshly inserted keys survive — exactly backwards. Sample
// a handful of entries and drop the least recently used one instead. Same shape
// as the adminTokenAuditTouch cap in auth.ts.
function evictOneBucket(): void {
  let victim: string | undefined;
  let oldest = Infinity;
  let seen = 0;
  for (const [k, b] of buckets) {
    if (b.lastRefillMs < oldest) { oldest = b.lastRefillMs; victim = k; }
    if (++seen >= EVICT_SAMPLE) break;
  }
  if (victim !== undefined) buckets.delete(victim);
}

// Periodic eviction so stale IPs don't accumulate. 10 min idle → drop.
// At ~80B/bucket × 10k IPs = 800 KB, no urgency, but keeps the map clean.
// .unref() so it never holds the process open during a graceful shutdown.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, b] of buckets) if (b.lastRefillMs < cutoff) buckets.delete(k);
  for (const [k, t] of lastAuditMs) if (t < cutoff) lastAuditMs.delete(k);
}, 5 * 60 * 1000).unref();

/** Test-only: drop all bucket state so a suite can assert on map size. */
export function __resetBucketsForTest(): void {
  buckets.clear();
}
/** Test-only: is this key still resident (proves the eviction picked someone else)? */
export function __hasBucketForTest(key: string): boolean {
  return buckets.has(key);
}
/** Test-only: current bucket count, for the memory-bound test. */
export function __bucketCountForTest(): number {
  return buckets.size;
}

/**
 * Token-bucket rate check. Returns true if the request is allowed (and
 * deducts a token). Returns false if rate-limited.
 *
 * @param key      Unique identifier (typically `ip:route`).
 * @param ratePerS Refill rate in tokens per second (e.g. 5 = 5 req/s sustained).
 * @param burst    Max bucket size (e.g. 20 = allow short 20-req burst).
 * @param now      Current time in ms; defaults to Date.now(). Injectable so
 *                 refill behaviour is testable without sleeping (flaky) — prod
 *                 callers never pass it.
 */
export function rateAllow(key: string, ratePerS: number, burst: number, now: number = Date.now()): boolean {
  return rateCheck(key, ratePerS, burst, now).ok;
}

/**
 * Same token bucket as rateAllow, but it also reports how long the caller
 * should wait before the bucket has a whole token again. Exposed so a 429 can
 * carry a Retry-After instead of a bare refusal.
 */
export function rateCheck(
  key: string, ratePerS: number, burst: number, now: number = Date.now(),
): { ok: boolean; retryAfterS: number } {
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= maxBuckets()) evictOneBucket();
    buckets.set(key, { tokens: burst - 1, lastRefillMs: now });
    return { ok: true, retryAfterS: 0 };
  }
  // A wall-clock correction must not turn available tokens into refill debt.
  const elapsedS = Math.max(0, now - b.lastRefillMs) / 1000;
  b.tokens = Math.min(burst, b.tokens + elapsedS * ratePerS);
  b.lastRefillMs = now;
  if (b.tokens < 1) return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - b.tokens) / ratePerS)) };
  b.tokens -= 1;
  return { ok: true, retryAfterS: 0 };
}

/**
 * Give one token back to `key` (capped at `burst`): for a request the bucket
 * charged that turned out to change nothing. A bucket that no longer exists
 * (evicted) is left alone: a fresh one starts full anyway.
 */
export function rateRefund(key: string, burst: number): void {
  const b = buckets.get(key);
  if (b) b.tokens = Math.min(burst, b.tokens + 1);
}

/**
 * Spawn admission for endpoints that mint a brand-new billed VM.
 *
 * The ORG bucket is checked FIRST and deliberately so: rateCheck always allows
 * (and creates a Map entry for) a never-seen key, so a rotating-IP caller
 * otherwise buys one free create plus one unevicted bucket per IP. Failing on
 * the un-rotatable org key first closes both windows. Note the ordering does
 * burn an org token on a request the IP bucket then denies: accepted, since an
 * IP-denied request is abusive traffic anyway.
 *
 * Either axis is independently disabled by passing a rate of 0.
 * Returns which bucket denied so the caller can label the 429 and the audit row.
 */
export function spawnAdmit(
  orgId: string, ip: string,
  orgRate: number, orgBurst: number, ipRate: number, ipBurst: number,
  now: number = Date.now(),
): { ok: true } | { ok: false; bucket: 'org' | 'ip'; retryAfterS: number; limitPerS: number; burst: number } {
  if (orgRate > 0) {
    const r = rateCheck(`spawn-org:${orgId}`, orgRate, orgBurst, now);
    if (!r.ok) return { ok: false, bucket: 'org', retryAfterS: r.retryAfterS, limitPerS: orgRate, burst: orgBurst };
  }
  if (ipRate > 0) {
    const r = rateCheck(`spawn:${ip}`, ipRate, ipBurst, now);
    if (!r.ok) return { ok: false, bucket: 'ip', retryAfterS: r.retryAfterS, limitPerS: ipRate, burst: ipBurst };
  }
  return { ok: true };
}

// Last time we wrote a throttle audit row for a given bucket key. Swept by the
// same interval as the buckets themselves so it cannot grow unbounded.
const lastAuditMs = new Map<string, number>();

/**
 * True at most once per 10s per key. A 429 audit row is a signal that an org or
 * an IP is flooding, not a per-request log stream: unsampled, a flood evicts the
 * org's genuine audit history (limits.audit_max_rows) and sheds unrelated
 * buffered rows fleet-wide. Dashboards must read these rows as an occurrence
 * signal, never as a denial count.
 */
export function shouldAuditThrottle(key: string, now: number = Date.now()): boolean {
  const prev = lastAuditMs.get(key) ?? 0;
  if (now - prev < 10_000) return false;
  lastAuditMs.set(key, now);
  return true;
}

/**
 * Extract caller IP from Hono context headers.
 *
 * x-pt-peer-ip is stamped by Bun.serve at the request entry (server.ts) from
 * `srv.requestIP(req)`. That's the actual TCP peer — can't be spoofed by a
 * client because Bun overwrites whatever the client sent. Prefer it.
 *
 * The other headers are upstream-supplied: cf-connecting-ip (Cloudflare),
 * x-real-ip (Caddy), x-forwarded-for (general). Trusted only as a fallback
 * for when CP runs behind a chain that does NOT carry the x-pt-peer-ip we
 * stamp ourselves — practically: dev mode talking direct to Bun without the
 * server.ts wrapper, which shouldn't happen in prod.
 *
 * Falls back to "unknown" so the bucket key stays consistent — better to
 * share-limit unknown callers than to silently disable.
 */
// A loopback peer means the request arrived through our OWN same-host reverse
// proxy (Caddy → 127.0.0.1:3000), so x-pt-peer-ip is the proxy, NOT the client —
// this is why audit rows all showed ::ffff:127.0.0.1. In that case the real
// client lives in the proxy-set headers (Caddy overwrites X-Real-IP with the
// immediate peer + preserves the X-Forwarded-For chain, so they're trustworthy).
const isLoopbackPeer = (ip: string): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' ||
  ip.startsWith('127.') || ip.startsWith('::ffff:127.');

/**
 * Env knobs are read PER CALL, never cached at module load. Every number here is
 * an incident dial: an operator who has to restart the CP to loosen a limiter
 * that is mis-tuned during a flood has no escape hatch at all.
 */
export function envInt(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/**
 * The same rule for a rate, which is a float.
 *
 * Exported alongside envInt so a limiter knob defined in another file obeys the
 * rule stated above rather than re-deriving it — the per-IP spawn bucket read
 * its two knobs with a bare parseFloat/parseInt at module load, which is the
 * exact "no escape hatch" this contract exists to forbid.
 */
export function envFloat(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

export function clientIpFromHeaders(headers: Headers): string {
  const peer = headers.get('x-pt-peer-ip');
  // Direct-to-Bun (dev, or any non-proxied path): the TCP peer IS the client and
  // can't be spoofed — trust it. Behind our proxy the peer is loopback, so fall
  // through to the proxy-forwarded client IP.
  if (peer && !isLoopbackPeer(peer)) return peer;
  const forwarded =
    headers.get('cf-connecting-ip') ??
    headers.get('x-real-ip') ??
    // .trim() yields '' (not nullish) when x-forwarded-for is absent, so coalesce
    // on emptiness, not nullishness. Leftmost = original client.
    ((headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || '');
  return forwarded || peer || 'unknown';
}

// ─────────────────────────────────────────────────────────────────────────────
// Pre-auth admission gate
//
// Runs at the Bun.serve entry point, before Hono and before every pre-Hono
// short-circuit (e2b hosts, sandbox preview, terminal upgrade). That placement
// is the whole point: no Hono middleware can cover those branches.
//
// READ THIS BEFORE TREATING IT AS A SECURITY CONTROL. It is not one. Behind our
// own reverse proxy the TCP peer is loopback and the forwarded chain is
// client-supplied, so an attacker can rotate the bucket key at will. This is a
// courtesy limiter against accidents, runaway scripts and unsophisticated
// floods. The load-bearing defences are the reserved control-loop DB pool
// (db/client.ts) and the auth concurrency caps (authSemaphore.ts).
// ─────────────────────────────────────────────────────────────────────────────

export type PreAuthMode = 'off' | 'log' | 'enforce';

/**
 * Denial counters by reason, exported for /metrics. In 'log' mode these still
 * increment — that is the whole point of log mode. Seeded at zero so the series
 * exists before the first denial and an alert can be written against it.
 */
const denials: Record<string, number> = { preauth_default: 0, preauth_login: 0, internal: 0 };

export function noteRateDenial(reason: string): void {
  denials[reason] = (denials[reason] ?? 0) + 1;
}

/** Snapshot of the denial counters (monotonic per process). */
export function rateLimitCounters(): Record<string, number> {
  return { ...denials };
}

export function preAuthMode(): PreAuthMode {
  const m = process.env.PT_PREAUTH_MODE;
  return m === 'off' || m === 'enforce' ? m : 'log';
}

/**
 * Client IP for RATE LIMITING only.
 *
 * Deliberately separate from clientIpFromHeaders: that one feeds audit rows and
 * the /internal/admin allowlist and must keep its current semantics.
 *
 * Order:
 *  1. x-pt-peer-ip when it is NOT loopback — the real TCP peer, stamped by
 *     Bun.serve and stripped of any client-supplied value, so unspoofable.
 *  2. Loopback peer means we are behind our OWN reverse proxy. Take the
 *     LEFTMOST x-forwarded-for entry: the proxy appends and never replaces the
 *     chain, and the upstream CDN sets XFF[0] to the real client. x-real-ip is
 *     the immediate hop (the CDN egress), which is why it must NOT win here —
 *     preferring it collapses every dashboard user in the world into one bucket.
 *  3. x-real-ip, then cf-connecting-ip but ONLY with PT_TRUST_CF=1. Nothing
 *     proves the origin is only reachable through Cloudflare, and an untrusted
 *     cf-connecting-ip is fully client-controlled.
 */
export function rateLimitIp(headers: Headers): string {
  const peer = headers.get('x-pt-peer-ip');
  if (peer && !isLoopbackPeer(peer)) return peer;
  const xff = (headers.get('x-forwarded-for') ?? '').split(',')[0].trim();
  if (xff) return xff;
  const real = headers.get('x-real-ip')?.trim();
  if (real) return real;
  if (process.env.PT_TRUST_CF === '1') {
    const cf = headers.get('cf-connecting-ip')?.trim();
    if (cf) return cf;
  }
  return peer || 'unknown';
}

// /internal/hosts/<id>/… → <id>. Host agents behind one NAT egress must not
// share a bucket, so the internal tier keys on the host id from the path, not
// on the IP. This is a runaway-agent guard, not a security control: /internal/*
// is already ADMIN_TOKEN / host-key gated with host confinement on top.
function internalBucketKey(pathname: string, headers: Headers): string {
  const m = /^\/internal\/hosts\/([^/]+)/.exec(pathname);
  return m ? `int-host:${m[1]}` : `int-ip:${rateLimitIp(headers)}`;
}

const EXEMPT_PATHS = new Set(['/health', '/status', '/status.json']);

let warnSample = 0;
function sampledWarn(reason: string, ip: string, pathname: string, host: string): void {
  if (warnSample++ % 100 !== 0) return;
  console.warn(`[preauth] ${preAuthMode()} deny reason=${reason} ip=${ip} host=${host} path=${pathname}`);
}

function deniedResponse(req: Request): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // Spread over [1, 3] rather than a constant 1. A constant is the value every
    // well-behaved client honours in the same millisecond, which re-synchronises
    // the denied population into one wavefront one second later — the shape
    // sheddingBrake.ts exists to damp, arriving through the header instead of
    // through the delay. The DELAY on this response is applied by the caller in
    // server.ts, which is the only path a denied request can leave by.
    'retry-after': String(spreadRetryAfterSeconds(1)),
  };
  // Mirror the dashboard CORS headers. ensureErrorCode / the Hono CORS
  // middleware never run for this response, so without this a browser sees an
  // opaque network error instead of a 429 it can surface.
  Object.assign(headers, dashboardCorsHeaders(req.headers.get('origin')));
  return new Response(JSON.stringify({ error: 'rate limited', code: 'rate_limited' }), { status: 429, headers });
}

/**
 * Pre-auth admission decision.
 *
 * Pure and synchronous by construction — no awaits, no DB, no throws we don't
 * control. It runs on 100% of ingress ahead of Hono's onError, so the caller
 * ALSO wraps it in try/catch: a bug here would 429 or 500 everything, including
 * host-agent traffic, which is the exact outage it exists to prevent. That is
 * why it defaults to 'log' mode.
 *
 * @param isPreviewHost caller-computed: true when the Host header belongs to a
 *        sandbox preview / e2b service / envd host. Passed in rather than
 *        re-derived so this module stays a leaf (no import cycle through the
 *        proxy) and cannot disagree with the routing the fetch handler does.
 * @returns a 429 Response to short-circuit with, or null to continue.
 */
export function preAuthGate(
  req: Request, method: string, url: URL, isPreviewHost: boolean, now: number = Date.now(),
): Response | null {
  const mode = preAuthMode();
  if (mode === 'off') return null;

  // CORS preflights are never counted and never denied. server.ts deliberately
  // passes preflights through for sandbox hosts, and counting them halves a
  // browser's effective budget for no security gain (a preflight does no work).
  if (method === 'OPTIONS') return null;

  // Tenant application traffic. One SPA page load is 100+ subresources and it
  // never touches auth.ts, so API rates are the wrong shape entirely.
  if (isPreviewHost) return null;

  const pathname = url.pathname;
  // What you need DURING an incident. Exempt rather than tiered; their cost is
  // bounded at the handler instead (/health memoizes its `select 1`, /status is
  // 15s-cached).
  if (EXEMPT_PATHS.has(pathname)) return null;

  const headers = req.headers;
  let reason: string;
  let ok: boolean;
  if (pathname.startsWith('/internal/')) {
    reason = 'internal';
    ok = rateAllow(
      internalBucketKey(pathname, headers),
      envInt('PT_INTERNAL_RATE_PER_S', 200), envInt('PT_INTERNAL_BURST', 600), now,
    );
  } else if (method === 'POST' && pathname.startsWith('/api/auth/')) {
    reason = 'preauth_login';
    ok = rateAllow(
      `pre-login:${rateLimitIp(headers)}`,
      envInt('PT_PREAUTH_LOGIN_RATE_PER_S', 5), envInt('PT_PREAUTH_LOGIN_BURST', 30), now,
    );
  } else {
    reason = 'preauth_default';
    ok = rateAllow(
      `pre:${rateLimitIp(headers)}`,
      envInt('PT_PREAUTH_RATE_PER_S', 50), envInt('PT_PREAUTH_BURST', 200), now,
    );
  }
  if (ok) return null;

  noteRateDenial(reason);
  sampledWarn(reason, rateLimitIp(headers), pathname, headers.get('host') ?? '');
  // 'log' mode counts the denial and lets the request through. This is how the
  // defaults get validated against real traffic before anything is enforced.
  if (mode !== 'enforce') return null;
  return deniedResponse(req);
}
