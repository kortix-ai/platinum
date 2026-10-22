// Token-bucket invariants — the property that makes /exec and /sandboxes
// flood-safe: a burst is allowed up to `burst`, then throttled, then refills at
// exactly `ratePerS`. Clock is injected so refill is tested without sleeping
// (a real-time test would be flaky). Each test uses a unique key so the shared
// module-level bucket map can't leak state between cases.
// Run: `bun test src/rateLimit.test.ts`.
import { test, expect, afterEach } from 'bun:test';
import {
  rateAllow, rateCheck, clientIpFromHeaders, rateLimitIp, preAuthGate, rateLimitCounters,
  __resetBucketsForTest, __bucketCountForTest, __hasBucketForTest,
} from './rateLimit';
import { dashboardOrigins } from './dashboardOrigins';

let n = 0;
const k = () => `t${n++}:${Math.round(performance.now())}`; // unique-enough per case

test('first call on a fresh key is always allowed', () => {
  expect(rateAllow(k(), 5, 20, 1000)).toBe(true);
});

test('burst cap: exactly `burst` calls allowed at one instant, then throttled', () => {
  const key = k();
  const t = 1000;
  let allowed = 0;
  for (let i = 0; i < 25; i++) if (rateAllow(key, 5, 20, t)) allowed++; // same instant → no refill
  expect(allowed).toBe(20);                      // full bucket, not 21
  expect(rateAllow(key, 5, 20, t)).toBe(false);  // still throttled at same instant
});

test('refill is exactly ratePerS: 20-burst drained, +1s @5/s → 5 more allowed', () => {
  const key = k();
  for (let i = 0; i < 20; i++) rateAllow(key, 5, 20, 1000); // drain at t=1000
  expect(rateAllow(key, 5, 20, 1000)).toBe(false);
  let allowed = 0;
  for (let i = 0; i < 10; i++) if (rateAllow(key, 5, 20, 2000)) allowed++; // +1s → +5 tokens
  expect(allowed).toBe(5);
});

test('clock rollback preserves unspent burst capacity without minting tokens', () => {
  const key = k();
  expect(rateAllow(key, 10, 2, 10_000)).toBe(true);
  expect(rateAllow(key, 10, 2, 1_000)).toBe(true);
  expect(rateAllow(key, 10, 2, 1_000)).toBe(false);
});

test('a drained bucket refills after rollback without inflated Retry-After debt', () => {
  const key = k();
  expect(rateAllow(key, 10, 2, 10_000)).toBe(true);
  expect(rateAllow(key, 10, 2, 10_000)).toBe(true);
  expect(rateCheck(key, 10, 2, 1_000)).toEqual({ ok: false, retryAfterS: 1 });
  expect(rateCheck(key, 10, 2, 1_100)).toEqual({ ok: true, retryAfterS: 0 });
  expect(rateAllow(key, 10, 2, 1_100)).toBe(false);
});

test('refill never exceeds burst (idle longer than burst/rate stays capped)', () => {
  const key = k();
  for (let i = 0; i < 20; i++) rateAllow(key, 5, 20, 1000); // drain
  let allowed = 0;
  for (let i = 0; i < 50; i++) if (rateAllow(key, 5, 20, 1_000_000)) allowed++; // huge idle
  expect(allowed).toBe(20); // capped at burst, not 50
});

test('keys are independent — one sandbox flooding does not throttle another', () => {
  const a = k(), b = k();
  for (let i = 0; i < 20; i++) rateAllow(a, 5, 20, 1000); // drain a
  expect(rateAllow(a, 5, 20, 1000)).toBe(false);
  expect(rateAllow(b, 5, 20, 1000)).toBe(true); // b untouched
});

test('clientIpFromHeaders prefers the un-spoofable x-pt-peer-ip', () => {
  const h = new Headers({ 'x-pt-peer-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9, 8.8.8.8' });
  expect(clientIpFromHeaders(h)).toBe('1.2.3.4');
});
test('clientIpFromHeaders falls back to first x-forwarded-for hop, else unknown', () => {
  expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '9.9.9.9, 8.8.8.8' }))).toBe('9.9.9.9');
  expect(clientIpFromHeaders(new Headers())).toBe('unknown');
});

// ── Stage B: client-IP derivation for rate limiting ─────────────────────────
// The bug this exists to prevent: preferring x-real-ip (or any single-hop
// header) behind our proxy collapses every dashboard user on the internet into
// ONE bucket, which is how a "rate limiter" becomes a global outage switch.

test('rateLimitIp: real prod header triple resolves to the CLIENT, not the proxy', () => {
  const h = new Headers({
    'x-pt-peer-ip': '::ffff:127.0.0.1',            // our own reverse proxy
    'x-real-ip': '76.76.21.9',                     // CDN egress (immediate hop)
    'x-forwarded-for': '203.0.113.7, 76.76.21.9',  // real client, then the hop
  });
  expect(rateLimitIp(h)).toBe('203.0.113.7');
});

test('rateLimitIp: a public TCP peer wins verbatim (direct-to-Bun, unspoofable)', () => {
  const h = new Headers({ 'x-pt-peer-ip': '198.51.100.4', 'x-forwarded-for': '203.0.113.7' });
  expect(rateLimitIp(h)).toBe('198.51.100.4');
});

test('rateLimitIp: falls back to x-real-ip, then unknown', () => {
  expect(rateLimitIp(new Headers({ 'x-real-ip': '76.76.21.9' }))).toBe('76.76.21.9');
  expect(rateLimitIp(new Headers())).toBe('unknown');
});

test('rateLimitIp: cf-connecting-ip is ignored unless PT_TRUST_CF=1', () => {
  const h = new Headers({ 'cf-connecting-ip': '203.0.113.9' });
  delete process.env.PT_TRUST_CF;
  expect(rateLimitIp(h)).toBe('unknown');
  process.env.PT_TRUST_CF = '1';
  try { expect(rateLimitIp(h)).toBe('203.0.113.9'); }
  finally { delete process.env.PT_TRUST_CF; }
});

// ── Stage C: the pre-auth gate ─────────────────────────────────────────────

const PREAUTH_ENV = [
  'PT_PREAUTH_MODE', 'PT_PREAUTH_RATE_PER_S', 'PT_PREAUTH_BURST',
  'PT_PREAUTH_LOGIN_RATE_PER_S', 'PT_PREAUTH_LOGIN_BURST',
  'PT_INTERNAL_RATE_PER_S', 'PT_INTERNAL_BURST', 'PT_RATE_MAX_BUCKETS',
];
afterEach(() => {
  for (const k of PREAUTH_ENV) delete process.env[k];
  __resetBucketsForTest();
});

// Distinct client per case so the module-global bucket map can't leak state.
let ipN = 0;
const req = (path: string, init: { method?: string; ip?: string; host?: string; origin?: string } = {}) => {
  const h = new Headers({ host: init.host ?? 'api.platinum.dev' });
  h.set('x-pt-peer-ip', '::ffff:127.0.0.1');
  h.set('x-forwarded-for', init.ip ?? `203.0.113.${(ipN += 1) % 250}`);
  if (init.origin) h.set('origin', init.origin);
  const r = new Request(`https://api.platinum.dev${path}`, { method: init.method ?? 'GET', headers: h });
  return { r, url: new URL(r.url), method: init.method ?? 'GET' };
};
const gate = (x: ReturnType<typeof req>, preview = false, now = 1000) =>
  preAuthGate(x.r, x.method, x.url, preview, now);

test('preAuthGate: OPTIONS preflights are never counted or denied', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_BURST = '2';
  const ip = '203.0.113.200';
  for (let i = 0; i < 50; i++) expect(gate(req('/v1/sandboxes', { method: 'OPTIONS', ip }))).toBeNull();
  // …and the budget for real requests is untouched.
  expect(gate(req('/v1/sandboxes', { ip }))).toBeNull();
});

test('preAuthGate: health/status are exempt even under a flood', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_BURST = '1';
  const ip = '203.0.113.201';
  for (const p of ['/health', '/status', '/status.json']) {
    for (let i = 0; i < 40; i++) expect(gate(req(p, { ip }))).toBeNull();
  }
});

test('preAuthGate: preview-host traffic is exempt (a page load is 100+ subresources)', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_BURST = '2';
  const x = req('/assets/app.js', { ip: '203.0.113.202', host: '3000-sbx1.sbx.platinum.dev' });
  for (let i = 0; i < 200; i++) expect(preAuthGate(x.r, 'GET', x.url, true, 1000)).toBeNull();
});

test('preAuthGate: PT_PREAUTH_MODE=off short-circuits entirely', () => {
  process.env.PT_PREAUTH_MODE = 'off';
  process.env.PT_PREAUTH_BURST = '1';
  const ip = '203.0.113.203';
  for (let i = 0; i < 20; i++) expect(gate(req('/v1/sandboxes', { ip }))).toBeNull();
});

test('preAuthGate: log mode counts the denial but lets the request through', () => {
  process.env.PT_PREAUTH_MODE = 'log';
  process.env.PT_PREAUTH_BURST = '2';
  process.env.PT_PREAUTH_RATE_PER_S = '1';
  const ip = '203.0.113.204';
  const before = rateLimitCounters().preauth_default ?? 0;
  for (let i = 0; i < 10; i++) expect(gate(req('/v1/sandboxes', { ip }))).toBeNull();
  expect(rateLimitCounters().preauth_default).toBe(before + 8);   // 2 allowed, 8 would-block
});

test('preAuthGate: enforce mode allows the burst then 429s with Retry-After and code', async () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_BURST = '5';
  process.env.PT_PREAUTH_RATE_PER_S = '1';
  const ip = '203.0.113.205';
  let allowed = 0;
  let denied: Response | null = null;
  for (let i = 0; i < 8; i++) {
    const r = gate(req('/v1/sandboxes', { ip }));
    if (r) denied = r; else allowed++;
  }
  expect(allowed).toBe(5);
  expect(denied?.status).toBe(429);
  // Spread over [1, 3], not a constant 1: a constant is the value every
  // well-behaved client honours in the same millisecond, which turns a
  // co-operative population into one wavefront a second later. The DELAY on this
  // response is applied by the caller in server.ts, which is the only path a
  // denied request leaves by — see sheddingBrake.ts.
  const ra = Number(denied?.headers.get('retry-after'));
  expect(Number.isInteger(ra)).toBe(true);
  expect(ra).toBeGreaterThanOrEqual(1);
  expect(ra).toBeLessThanOrEqual(3);
  expect(await denied!.json()).toEqual({ error: 'rate limited', code: 'rate_limited' });
});

test('preAuthGate: the 429 carries CORS headers for a configured dashboard origin', () => {
  // dashboardOrigins.ts reads the env at module load, so assert on whatever the
  // suite was started with rather than mutating it here: with no allowlist
  // configured the response must simply not claim one.
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_BURST = '1';
  const ip = '203.0.113.206';
  const origin = dashboardOrigins()[0] ?? 'https://platinum.dev';
  gate(req('/v1/sandboxes', { ip, origin }));
  const denied = gate(req('/v1/sandboxes', { ip, origin }))!;
  expect(denied.status).toBe(429);
  if (dashboardOrigins().length) {
    expect(denied.headers.get('access-control-allow-origin')).toBe(origin);
    expect(denied.headers.get('access-control-allow-credentials')).toBe('true');
    expect(denied.headers.get('vary')).toBe('Origin');
  } else {
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  }
});

test('preAuthGate: POST /api/auth/* uses the tighter login tier', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_LOGIN_BURST = '3';
  process.env.PT_PREAUTH_LOGIN_RATE_PER_S = '1';
  process.env.PT_PREAUTH_BURST = '500';
  const ip = '203.0.113.207';
  let allowed = 0;
  for (let i = 0; i < 10; i++) {
    if (!gate(req('/api/auth/sign-in/email', { method: 'POST', ip }))) allowed++;
  }
  expect(allowed).toBe(3);
  // A GET on the same prefix is NOT the login tier (session reads must survive).
  expect(gate(req('/api/auth/get-session', { ip }))).toBeNull();
});

test('preAuthGate: a host agent polling at 60 req/s for 10s is never denied', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  const path = '/internal/hosts/h_abc123/commands/poll';
  let denied = 0;
  for (let s = 0; s < 10; s++) {
    for (let i = 0; i < 60; i++) {
      const now = 1000 + s * 1000 + i * 16;
      if (gate(req(path, { ip: '198.51.100.10' }), false, now)) denied++;
    }
  }
  expect(denied).toBe(0);
});

test('preAuthGate: two host ids do not share an internal bucket', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_INTERNAL_BURST = '4';
  process.env.PT_INTERNAL_RATE_PER_S = '1';
  // Same source IP (one NAT egress), different hosts.
  const flood = () => gate(req('/internal/hosts/h_noisy/commands/poll', { ip: '198.51.100.11' }));
  for (let i = 0; i < 20; i++) flood();
  expect(flood()).not.toBeNull();                                   // h_noisy is throttled
  expect(gate(req('/internal/hosts/h_quiet/heartbeat', { ip: '198.51.100.11' }))).toBeNull();
});

test('bucket map is bounded and evicts by recency, not insertion order', () => {
  process.env.PT_RATE_MAX_BUCKETS = '2000';
  const HOT = 'hot-legit-client';
  let now = 1_000;
  rateAllow(HOT, 5, 20, now);                    // inserted FIRST — head of the Map
  for (let i = 0; i < 300_000; i++) {
    now += 1;
    rateAllow(`flood:${i}`, 5, 20, now);         // key-rotation flood
    if (i % 50 === 0) rateAllow(HOT, 5, 20, now); // the legit client keeps working
  }
  expect(__bucketCountForTest()).toBeLessThanOrEqual(2000);
  // Insertion-order eviction would have dropped HOT in the first few hundred
  // inserts; sampled-LRU keeps it because it is the most recently used entry.
  expect(__bucketCountForTest()).toBeGreaterThan(0);
  // Check residency BEFORE touching it again — rateAllow would recreate it.
  expect(__hasBucketForTest(HOT)).toBe(true);
});
