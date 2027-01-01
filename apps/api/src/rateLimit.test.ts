// Token-bucket invariants — the property that makes /exec and /sandboxes
// flood-safe: a burst is allowed up to `burst`, then throttled, then refills at
// exactly `ratePerS`. Clock is injected so refill is tested without sleeping
// (a real-time test would be flaky). Each test uses a unique key so the shared
// module-level bucket map can't leak state between cases.
// Run: `bun test src/rateLimit.test.ts`.
import { test, expect, afterEach } from 'bun:test';
import {
  rateAllow, rateCheck, clientIp, preAuthGate, rateLimitCounters,
  __resetBucketsForTest, __bucketCountForTest, __hasBucketForTest, rateIpKey,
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

// ── client IP ───────────────────────────────────────────────────────────────
// One function for every caller. A forwarded header is read only from a hop
// that is one of our own proxy layers; the leftmost X-Forwarded-For entry is
// whatever the caller typed and must never decide the key.

const LOOP = '::ffff:127.0.0.1'; // our same-host reverse proxy, as Bun sees it

test('clientIp: a public TCP peer wins verbatim, forwarded headers ignored', () => {
  const h = new Headers({ 'x-pt-peer-ip': '198.51.100.4', 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.8', 'cf-connecting-ip': '203.0.113.9' });
  expect(clientIp(h)).toBe('198.51.100.4');
});

test('clientIp: behind our proxy, a forged leftmost X-Forwarded-For entry is ignored', () => {
  // The caller sent "X-Forwarded-For: 1.2.3.4"; Caddy appended the peer it saw.
  const h = new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '1.2.3.4, 198.51.100.20', 'x-real-ip': '198.51.100.20' });
  expect(clientIp(h)).toBe('198.51.100.20');
  // Rotating the forged entry does not rotate the key.
  h.set('x-forwarded-for', '5.6.7.8, 198.51.100.20');
  expect(clientIp(h)).toBe('198.51.100.20');
});

test('clientIp: X-Real-IP (set by our proxy) counts as the nearest hop', () => {
  expect(clientIp(new Headers({ 'x-pt-peer-ip': LOOP, 'x-real-ip': '198.51.100.21' }))).toBe('198.51.100.21');
  // A proxy that overwrote XFF and set X-Real-IP to the same hop.
  expect(clientIp(new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '198.51.100.21', 'x-real-ip': '198.51.100.21' }))).toBe('198.51.100.21');
});

test('clientIp: the Compose network (private peer) is a proxy too', () => {
  const h = new Headers({ 'x-pt-peer-ip': '172.18.0.5', 'x-forwarded-for': '203.0.113.30', 'x-real-ip': '203.0.113.30' });
  expect(clientIp(h)).toBe('203.0.113.30');
});

test('clientIp: private hops are walked past, right to left', () => {
  const h = new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '9.9.9.9, 203.0.113.31, 10.0.0.7', 'x-real-ip': '10.0.0.7' });
  expect(clientIp(h)).toBe('203.0.113.31');
});

test('clientIp: a LAN client with no public hop is its own address', () => {
  expect(clientIp(new Headers({ 'x-pt-peer-ip': '172.18.0.5', 'x-forwarded-for': '192.168.1.40', 'x-real-ip': '192.168.1.40' }))).toBe('192.168.1.40');
});

test('clientIp: cf-connecting-ip is read only when the hop is a Cloudflare edge', () => {
  // Through Cloudflare: the hop our proxy saw is a Cloudflare address.
  const viaCf = new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '1.2.3.4, 203.0.113.40, 172.68.10.1', 'x-real-ip': '172.68.10.1', 'cf-connecting-ip': '203.0.113.40' });
  expect(clientIp(viaCf)).toBe('203.0.113.40');
  const viaCf6 = new Headers({ 'x-pt-peer-ip': LOOP, 'x-real-ip': '2606:4700:10::1', 'cf-connecting-ip': '2001:db8::5' });
  expect(clientIp(viaCf6)).toBe('2001:db8::5');
  // Straight to the origin with a forged cf-connecting-ip: not a Cloudflare hop.
  const direct = new Headers({ 'x-pt-peer-ip': LOOP, 'x-real-ip': '198.51.100.50', 'cf-connecting-ip': '203.0.113.99' });
  expect(clientIp(direct)).toBe('198.51.100.50');
});

test('clientIp: PT_TRUST_CF=1 trusts cf-connecting-ip from any hop', () => {
  const h = new Headers({ 'x-pt-peer-ip': LOOP, 'x-real-ip': '198.51.100.50', 'cf-connecting-ip': '203.0.113.9' });
  delete process.env.PT_TRUST_CF;
  expect(clientIp(h)).toBe('198.51.100.50');
  process.env.PT_TRUST_CF = '1';
  try { expect(clientIp(h)).toBe('203.0.113.9'); }
  finally { delete process.env.PT_TRUST_CF; }
});

test('clientIp: junk hops are skipped, ports unwrapped, nothing left is unknown', () => {
  expect(clientIp(new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '203.0.113.60:4431, not-an-ip' }))).toBe('203.0.113.60');
  expect(clientIp(new Headers({ 'x-pt-peer-ip': LOOP, 'x-forwarded-for': '[2001:db8::9]:443' }))).toBe('2001:db8::9');
  expect(clientIp(new Headers({ 'x-pt-peer-ip': LOOP }))).toBe(LOOP);
  expect(clientIp(new Headers())).toBe('unknown');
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

// ── per-IP limiter keys: rateIpKey ─────────────────────────────────────────
// api.platinum.dev has AAAA records and Cloudflare hands the client's /128 in
// cf-connecting-ip. A client holds a whole /64, so keyed on the /128 every
// per-IP limiter gave it a fresh, full bucket per rotated address.

test('rateIpKey: IPv6 to its /64, IPv4-mapped to the IPv4, IPv4 and junk untouched', () => {
  expect(rateIpKey('203.0.113.5')).toBe('203.0.113.5');
  expect(rateIpKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
  expect(rateIpKey('::FFFF:cb00:7105')).toBe('203.0.113.5');
  expect(rateIpKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
  expect(rateIpKey('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
  expect(rateIpKey('2001:db8:1:2:aaaa:bbbb:1.2.3.4')).toBe('2001:db8:1:2::/64');
  expect(rateIpKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
  expect(rateIpKey('2001:db8::')).toBe('2001:db8:0:0::/64');
  expect(rateIpKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  expect(rateIpKey('unknown')).toBe('unknown');
  expect(rateIpKey('')).toBe('');
});

test('preAuthGate: rotating addresses inside one IPv6 /64 spends one bucket', () => {
  process.env.PT_PREAUTH_MODE = 'enforce';
  process.env.PT_PREAUTH_LOGIN_BURST = '3';
  process.env.PT_PREAUTH_LOGIN_RATE_PER_S = '1';
  let allowed = 0;
  for (let i = 1; i <= 10; i++) {
    if (!gate(req('/api/auth/sign-in/email', { method: 'POST', ip: `2001:db8:77:1::${i.toString(16)}` }))) allowed++;
  }
  expect(allowed).toBe(3);
  // The next /64 is someone else.
  expect(gate(req('/api/auth/sign-in/email', { method: 'POST', ip: '2001:db8:77:2::1' }))).toBeNull();
});

test('every per-IP limiter keys on rateIpKey, never the raw clientIp', async () => {
  const read = (f: string) => Bun.file(new URL(f, import.meta.url)).text();
  const sites: Array<[string, RegExp]> = [
    ['./api/contact.ts', /rateAllow\(`contact:\$\{rateIpKey\(ip\)\}`/],
    ['./api/cardLinksAdmin.ts', /card-link-\$\{kind\}:ip:\$\{rateIpKey\(clientIp\(/],
    ['./api/billing.ts', /const ip = rateIpKey\(clientIp\(c\.req\.raw\.headers\)\)[^\n]*\n[^\n]*promo:ip:\$\{ip\}/],
    ['./api/auth.ts', /const ip = rateIpKey\(clientIp\(c\.req\.raw\.headers\)\)[^\n]*\n[^\n]*promo-preview:ip:\$\{ip\}/],
    ['./api/auth.ts', /const ip = rateIpKey\(clientIp\(c\.req\.raw\.headers\)\)[^\n]*\n[^\n]*invite-preview:ip:\$\{ip\}/],
    ['./auth/index.ts', /oauthRegisterAdmit\(rateIpKey\(clientIp\(/],
    ['./api/sandboxes.ts', /const ip = rateIpKey\(clientIp\(c\.req\.raw\.headers\)\);\n\s*const r = spawnAdmit\(/],
    ['./verifyEmailGate.ts', /:ip:\$\{rateIpKey\(clientIp\(headers\)\)\}/],
  ];
  for (const [file, re] of sites) expect([file, re.test(await read(file))]).toEqual([file, true]);
});

// ── eviction under a full map ──────────────────────────────────────────────
// rateCheck mutated buckets in place, so Map order was INSERTION order and the
// eviction sample was always the oldest entries: the long-lived limiters of
// active callers. With 16 of them at the head, a flood of one-shot keys evicted
// every one (handing each a fresh, full bucket) while the flood's keys lived.

test('active buckets survive a flood of one-shot keys, drained state and all', () => {
  process.env.PT_RATE_MAX_BUCKETS = '200';
  const HOT = Array.from({ length: 40 }, (_, i) => `hot:${i}`);
  let now = 1_000;
  // Each active caller is drained to zero: a reset would show as a fresh burst.
  for (const h of HOT) for (let i = 0; i < 5; i++) rateAllow(h, 0.001, 5, now);
  for (let i = 0; i < 20_000; i++) {
    now += 1;
    rateAllow(`oneshot:${i}`, 0.001, 5, now);
    if (i % 100 === 0) for (const h of HOT) rateAllow(h, 0.001, 5, now);
  }
  expect(__bucketCountForTest()).toBeLessThanOrEqual(200);
  for (const h of HOT) expect([h, __hasBucketForTest(h)]).toEqual([h, true]);
  // Still drained: none of them was evicted and recreated along the way.
  expect(HOT.filter((h) => rateAllow(h, 0.001, 5, now)).length).toBe(0);
});

test('a bucket that has refilled to full is evicted before an older drained one', () => {
  process.env.PT_RATE_MAX_BUCKETS = '3';
  rateAllow('drained', 0.001, 1, 1_000);         // 0 tokens left, refills over 1000 s
  rateAllow('refilled', 10, 1, 1_000);           // full again 0.1 s later
  rateAllow('third', 0.001, 1, 1_000);
  rateAllow('newcomer', 1, 1, 2_000);            // map full: one must go
  expect(__hasBucketForTest('refilled')).toBe(false);
  expect(__hasBucketForTest('drained')).toBe(true);
  expect(rateAllow('drained', 0.001, 1, 2_000)).toBe(false);
});
