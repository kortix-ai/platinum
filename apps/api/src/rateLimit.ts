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

import { BlockList, isIP } from 'node:net';
import { dashboardCorsHeaders } from './dashboardOrigins';
// sheddingBrake is a leaf (it imports nothing), so this cannot close a cycle.
import { spreadRetryAfterSeconds } from './sheddingBrake';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
  // The rate and burst it was last checked with, so eviction can tell a bucket
  // that has refilled to full (forgetting it changes nothing) from one that is
  // holding a caller back.
  ratePerS: number;
  burst: number;
}

const buckets = new Map<string, Bucket>();

// Hard ceiling on the map. The periodic sweep below is not enough on its own:
// a caller that rotates its bucket key every request (trivial behind a proxy,
// where the forwarded chain is client-supplied) inserts a fresh entry per
// request and can outrun a 5-minute sweep by millions of entries.
const maxBuckets = (): number => envInt('PT_RATE_MAX_BUCKETS', 200_000);
const EVICT_SAMPLE = 16;

/** Has this bucket refilled to its burst by `now`? */
function isFull(b: Bucket, now: number): boolean {
  return b.tokens + (Math.max(0, now - b.lastRefillMs) / 1000) * b.ratePerS >= b.burst;
}

// Map order is LEAST RECENTLY USED first: rateCheck moves a key to the back on
// every use. (It used to mutate in place, so the order was insertion order, and
// a sample of the first entries was a sample of the longest-lived, most active
// limiters: with 16 of them at the head, a flood of one-shot keys evicted every
// one of them, a fresh full bucket each, while the flood's own keys survived.)
// Among the EVICT_SAMPLE least recently used, drop the first that has refilled
// to full, since a new bucket starts full anyway; with none full, drop the least
// recently used.
function evictOneBucket(now: number): void {
  let lru: string | undefined;
  let seen = 0;
  for (const [k, b] of buckets) {
    lru ??= k;
    if (isFull(b, now)) { buckets.delete(k); return; }
    if (++seen >= EVICT_SAMPLE) break;
  }
  if (lru !== undefined) buckets.delete(lru);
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
    if (buckets.size >= maxBuckets()) evictOneBucket(now);
    buckets.set(key, { tokens: burst - 1, lastRefillMs: now, ratePerS, burst });
    return { ok: true, retryAfterS: 0 };
  }
  // To the back: Map order is the recency order eviction reads.
  buckets.delete(key);
  buckets.set(key, b);
  b.ratePerS = ratePerS;
  b.burst = burst;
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
 * The per-IP spawn bucket's key for one create. An org with its own per-IP limits has its own bucket
 * (`<ip>@<org>`), as before. A create with no client address (clientIp's 'unknown': a create made
 * in-process, the browsers service's, a compat layer's, a warm-pool fill, or a request that reached
 * this process with no address headers) has nothing to key an IP on, so it keys on its org: before,
 * every org's such creates shared one bucket, `spawn:unknown`, and one org's burst (a browser
 * benchmark's 50 creates at once) refused every other org's browser creates until it refilled. The org
 * axis (spawn-org:<org>) still bounds each org as it did.
 */
export function spawnIpKey(ip: string, orgId: string, ownBucket: boolean): string {
  return ownBucket || ip === 'unknown' ? `${ip}@${orgId}` : ip;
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
 * `ip` is the IP bucket's identity: a bare rateIpKey, shared by every org behind
 * that address, or `<ip>@<org>` for an org with its own per-IP limits
 * (orgSpawnLimits().ipOwnBucket).
 * Returns which bucket denied, and its key, so the caller can label the 429 and
 * sample the audit row on the bucket that actually refused.
 */
export function spawnAdmit(
  orgId: string, ip: string,
  orgRate: number, orgBurst: number, ipRate: number, ipBurst: number,
  now: number = Date.now(),
): { ok: true } | { ok: false; bucket: 'org' | 'ip'; key: string; retryAfterS: number; limitPerS: number; burst: number } {
  if (orgRate > 0) {
    const key = `spawn-org:${orgId}`;
    const r = rateCheck(key, orgRate, orgBurst, now);
    if (!r.ok) return { ok: false, bucket: 'org', key, retryAfterS: r.retryAfterS, limitPerS: orgRate, burst: orgBurst };
  }
  if (ipRate > 0) {
    const key = `spawn:${ip}`;
    const r = rateCheck(key, ipRate, ipBurst, now);
    if (!r.ok) return { ok: false, bucket: 'ip', key, retryAfterS: r.retryAfterS, limitPerS: ipRate, burst: ipBurst };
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

// ─────────────────────────────────────────────────────────────────────────────
// Client IP
//
// ONE answer for every caller that keys, audits or gates on the client address:
// the per-IP rate limits, the sign-in gate, audit rows, the admin IP allowlist.
//
// A forwarded header is only as good as the hop that wrote it, so the address
// is resolved from the TCP peer outward, trusting a header only when the hop
// that set it is a known proxy layer:
//
//   1. The TCP peer (x-pt-peer-ip, stamped by server.ts from srv.requestIP and
//      stripped of any client-supplied value). A peer that is not on loopback or
//      a private network IS the client; nothing it sends about anyone else is
//      read.
//   2. A loopback / private peer is our own reverse proxy: the same-host Caddy
//      on a hosted CP, the Caddy container on the Compose network. Its view of
//      ITS peer is X-Real-IP (both Caddyfiles set it from {remote_host},
//      overwriting any client value), else the RIGHTMOST X-Forwarded-For entry,
//      the one the proxy appended. Further private hops (an internal load
//      balancer) are walked past, right to left.
//   3. When that hop is a Cloudflare edge (published ranges below) the client is
//      cf-connecting-ip, which Cloudflare overwrites and a client cannot set
//      through it. PT_TRUST_CF=1 trusts cf-connecting-ip from any hop (an origin
//      reachable only through Cloudflare from addresses not listed here).
//
// Everything LEFT of the first untrusted hop was written by the client and is
// never read: the leftmost X-Forwarded-For entry is whatever the caller typed.
// ─────────────────────────────────────────────────────────────────────────────

function blockList(v4: string[], v6: string[]): BlockList {
  const b = new BlockList();
  for (const c of v4) { const [a, n] = c.split('/'); b.addSubnet(a, Number(n), 'ipv4'); }
  for (const c of v6) { const [a, n] = c.split('/'); b.addSubnet(a, Number(n), 'ipv6'); }
  return b;
}

// Loopback, RFC 1918, link-local, IPv6 ULA. Same set a reverse proxy on the box
// or the container network sits in. CGNAT 100.64/10 is deliberately absent.
const INTERNAL = blockList(
  ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16'],
  ['::1/128', 'fc00::/7', 'fe80::/10'],
);

// https://www.cloudflare.com/ips/ (stable; last changed 2021).
const CLOUDFLARE = blockList(
  ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
    '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
    '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'],
  ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
    '2a06:98c0::/29', '2c0f:f248::/32'],
);

/** A forwarded hop as an address: trimmed, `[v6]:port` and `v4:port` unwrapped. '' if not an IP. */
function hopAddr(raw: string | null | undefined): string {
  let s = (raw ?? '').trim();
  const br = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (br) s = br[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  return isIP(s) ? s : '';
}

function inList(list: BlockList, ip: string): boolean {
  const fam = isIP(ip);
  return fam === 4 ? list.check(ip, 'ipv4') : fam === 6 ? list.check(ip, 'ipv6') : false;
}

/** Loopback or private: one of our own proxy layers, not a client. */
export function isInternalIp(ip: string): boolean { return inList(INTERNAL, ip); }

const LOOPBACK = blockList(['127.0.0.0/8'], ['::1/128']);
/** 127/8 or ::1 (IPv4-mapped forms included): a proxy on this same box. */
export function isLoopbackIp(ip: string): boolean { return inList(LOOPBACK, ip); }

const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip', 'true-client-ip'];
/**
 * The TCP peer (x-pt-peer-ip, stamped by server.ts) of a request nobody
 * forwarded; '' when a proxy sent it on for someone else, or the peer is not
 * known. For what only this machine may do: a proxy on this
 * box passes the whole internet on from loopback, with the client in a header.
 */
export function directPeer(headers: Headers): string {
  return FORWARDED_HEADERS.some((h) => headers.has(h)) ? '' : hopAddr(headers.get('x-pt-peer-ip'));
}

/**
 * The client's IP address (see the block above), or 'unknown'. Never throws.
 * A request built in-process carries no x-pt-peer-ip and is read like one
 * that came through our own proxy.
 */
export function clientIp(headers: Headers): string {
  const peer = hopAddr(headers.get('x-pt-peer-ip'));
  if (peer && !isInternalIp(peer)) return peer;

  const cf = hopAddr(headers.get('cf-connecting-ip'));
  if (cf && process.env.PT_TRUST_CF === '1') return cf;

  // Hops our proxies recorded, nearest last. X-Real-IP is the nearest proxy's
  // own peer; it is the rightmost XFF entry too, so it is not counted twice.
  const xff = (headers.get('x-forwarded-for') ?? '').split(',').map(hopAddr).filter(Boolean);
  const real = hopAddr(headers.get('x-real-ip'));
  const hops = real && xff[xff.length - 1] !== real ? [...xff, real] : xff;
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i];
    if (isInternalIp(hop)) continue;
    return cf && inList(CLOUDFLARE, hop) ? cf : hop;
  }
  return hops[hops.length - 1] || peer || 'unknown';
}

/**
 * The address a per-IP LIMITER keys on: IPv4 as is, an IPv4-mapped IPv6
 * address (::ffff:a.b.c.d, how a dual-stack socket reports an IPv4 peer) as
 * its IPv4, and any other IPv6 address as its /64. One subscriber, one LAN or
 * one VM is routinely handed a whole /64, so keyed on the full /128 an IPv6
 * client got a fresh, full bucket for every address it rotated to:
 * api.platinum.dev has AAAA records, and Cloudflare passes the client's /128 in
 * cf-connecting-ip. Anything that is not an IP ('unknown') comes back as is.
 *
 * Bucket keys only. Logs, audit rows and allowlists (isInternalIp,
 * isLoopbackIp, the admin IP allowlist) keep the exact clientIp.
 */
export function rateIpKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const h = ipv6Groups(ip);
  if (!h) return ip;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
  }
  return `${h.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

/** The eight 16-bit groups of an IPv6 address isIP already accepted; null if it does not expand to eight. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.split('%')[0].toLowerCase();
  const last = s.lastIndexOf(':');
  const tail = s.slice(last + 1);
  if (tail.includes('.')) {
    const o = tail.split('.').map(Number);
    s = `${s.slice(0, last + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, rest] = s.split('::');
  const hs = head ? head.split(':') : [];
  let groups = hs;
  if (rest !== undefined) {
    const ts = rest ? rest.split(':') : [];
    if (hs.length + ts.length > 7) return null;
    groups = [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts];
  }
  if (groups.length !== 8) return null;
  const n = groups.map((g) => parseInt(g, 16));
  return n.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? n : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pre-auth admission gate
//
// Runs at the Bun.serve entry point, before Hono and before every pre-Hono
// short-circuit (e2b hosts, sandbox preview, terminal upgrade). That placement
// is the whole point: no Hono middleware can cover those branches.
//
// READ THIS BEFORE TREATING IT AS A SECURITY CONTROL. It is not one. The key is
// the client IP (clientIp), which a caller cannot forge but can rotate by
// owning many addresses, and it is per process. This is a courtesy limiter
// against accidents, runaway scripts and unsophisticated floods. The
// load-bearing defences are the reserved control-loop DB pool (db/client.ts)
// and the auth concurrency caps (authSemaphore.ts).
// ─────────────────────────────────────────────────────────────────────────────

type PreAuthMode = 'off' | 'log' | 'enforce';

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

function preAuthMode(): PreAuthMode {
  const m = process.env.PT_PREAUTH_MODE;
  return m === 'off' || m === 'enforce' ? m : 'log';
}

// /internal/hosts/<id>/… → <id>. Host agents behind one NAT egress must not
// share a bucket, so the internal tier keys on the host id from the path, not
// on the IP. This is a runaway-agent guard, not a security control: /internal/*
// is already ADMIN_TOKEN / host-key gated with host confinement on top.
function internalBucketKey(pathname: string, headers: Headers): string {
  const m = /^\/internal\/hosts\/([^/]+)/.exec(pathname);
  return m ? `int-host:${m[1]}` : `int-ip:${rateIpKey(clientIp(headers))}`;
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
      `pre-login:${rateIpKey(clientIp(headers))}`,
      envInt('PT_PREAUTH_LOGIN_RATE_PER_S', 5), envInt('PT_PREAUTH_LOGIN_BURST', 30), now,
    );
  } else {
    reason = 'preauth_default';
    ok = rateAllow(
      `pre:${rateIpKey(clientIp(headers))}`,
      envInt('PT_PREAUTH_RATE_PER_S', 50), envInt('PT_PREAUTH_BURST', 200), now,
    );
  }
  if (ok) return null;

  noteRateDenial(reason);
  sampledWarn(reason, clientIp(headers), pathname, headers.get('host') ?? '');
  // 'log' mode counts the denial and lets the request through. This is how the
  // defaults get validated against real traffic before anything is enforced.
  if (mode !== 'enforce') return null;
  return deniedResponse(req);
}
