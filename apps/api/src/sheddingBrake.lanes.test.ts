// The 429 lane.
//
// The brake was measured, on Linux with cgroup v2 and MemoryMax=2G, to stop the
// control plane's OOM — and an ablation proved it was not the brake that did it.
// What the brake demonstrably delivered was fewer refusals and a Retry-After a
// client can act on; what actually removed the runaway was the deferred capacity
// recompute unwedging the create pool.
//
// Then the same rig was run again with that wedge gone, and the arm that
// survived still answered 148,245 refusals in 60 s at up to 2,636 rps. 99.2% of
// them were `429 too many write requests for this org`, decided by an in-memory
// token bucket, answered in a p50 of 3 ms, carrying a constant `Retry-After: 1`.
// The brake had removed the amplifier from the 503 lane and left it running in
// the 429 lane beside it, on a path the change did not cover.
//
// So the brake takes a LANE, and every refusal a token bucket can produce
// without touching the database goes through it.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brakeShed, shedBrakeCounters, shedRetryAfterSeconds, spreadRetryAfterSeconds,
  __resetShedBrakeForTest,
} from './sheddingBrake';

const SAVED = { d: process.env.PT_SHED_DELAY_MS, m: process.env.PT_SHED_MAX_DELAYED };
beforeEach(() => {
  __resetShedBrakeForTest();
  delete process.env.PT_SHED_DELAY_MS;
  delete process.env.PT_SHED_MAX_DELAYED;
});
afterEach(() => {
  for (const [k, v] of [['PT_SHED_DELAY_MS', SAVED.d], ['PT_SHED_MAX_DELAYED', SAVED.m]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('a rate-limit refusal is held exactly like a shed', async () => {
  const t0 = Date.now();
  await brakeShed('ratelimit');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
  const c = shedBrakeCounters();
  expect(c.brakedByLane.ratelimit).toBe(1);
  expect(c.brakedByLane.shed).toBe(0);
  expect(c.braked, 'the total covers every lane').toBe(1);
});

test('the lanes are counted apart, so an alert can tell overload from a flooding tenant', async () => {
  await Promise.all([brakeShed('shed'), brakeShed('ratelimit'), brakeShed('ratelimit')]);
  const c = shedBrakeCounters();
  expect(c.brakedByLane.shed).toBe(1);
  expect(c.brakedByLane.ratelimit).toBe(2);
  expect(c.braked).toBe(3);
});

test('the delayed-set bound is shared, not per lane', async () => {
  // A per-lane bound would multiply the brake's own footprint by the number of
  // lanes — reintroducing, inside the brake, the memory problem it exists to
  // remove. Four slots, eight arrivals split across two lanes: four are held.
  process.env.PT_SHED_MAX_DELAYED = '4';
  const all = [
    ...Array.from({ length: 4 }, () => brakeShed('shed')),
    ...Array.from({ length: 4 }, () => brakeShed('ratelimit')),
  ];
  await Bun.sleep(10);
  expect(shedBrakeCounters().delayed).toBeLessThanOrEqual(4);
  await Promise.all(all);
  const c = shedBrakeCounters();
  expect(c.braked).toBe(4);
  expect(c.unbraked).toBe(4);
  expect(c.brakedByLane.shed + c.brakedByLane.ratelimit).toBe(4);
  expect(c.unbrakedByLane.shed + c.unbrakedByLane.ratelimit).toBe(4);
});

test('the kill switch covers every lane', async () => {
  process.env.PT_SHED_DELAY_MS = '0';
  const t0 = Date.now();
  await brakeShed('ratelimit');
  expect(Date.now() - t0).toBeLessThan(50);
  expect(shedBrakeCounters().unbrakedByLane.ratelimit).toBe(1);
});

test('Retry-After is spread UPWARD from a limiter floor, never below it', () => {
  // This is what makes the spread safe to put on a rate limiter. A token bucket
  // computes the moment it will have a token again; answering earlier hands the
  // caller a number it can honour exactly and still be refused, which is how
  // clients learn to ignore the header. So the bucket's answer is the floor.
  for (let i = 0; i < 500; i++) {
    const s = spreadRetryAfterSeconds(7);
    expect(Number.isInteger(s)).toBe(true);
    expect(s).toBeGreaterThanOrEqual(7);
    expect(s).toBeLessThanOrEqual(9);
  }
  const seen = new Set(Array.from({ length: 200 }, () => spreadRetryAfterSeconds(7)));
  expect(seen.size, 'a constant is a thundering herd one interval later').toBeGreaterThan(1);
});

test('a floor of 0, 1, NaN or a fraction all land on the same [1, 3] window', () => {
  for (const floor of [0, 1, NaN, Number.POSITIVE_INFINITY, -5, 0.4]) {
    for (let i = 0; i < 50; i++) {
      const s = spreadRetryAfterSeconds(floor as number);
      expect(s).toBeGreaterThanOrEqual(1);
      if (Number.isFinite(floor) && floor <= 1) expect(s).toBeLessThanOrEqual(3);
    }
  }
  // A fractional floor rounds UP, never down: 1.2 s means one whole second is
  // not enough.
  for (let i = 0; i < 50; i++) expect(spreadRetryAfterSeconds(1.2)).toBeGreaterThanOrEqual(2);
});

test('the shed keeps its own [1, 3] window', () => {
  for (let i = 0; i < 200; i++) {
    const s = shedRetryAfterSeconds();
    expect(s).toBeGreaterThanOrEqual(1);
    expect(s).toBeLessThanOrEqual(3);
  }
});

// ── source guards ───────────────────────────────────────────────────────────
// Every instant-refusal path that a client can drive at high rate. None is
// reachable from a unit test without standing up the control plane, so each is
// pinned where it is issued. The rule: a refusal decided from memory goes
// through the brake. A refusal that had to run a query to be decided does not —
// it already paces itself at the cost of that query.
const read = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');
const SERVER = read('server.ts');
const SANDBOXES = read('api/sandboxes.ts');
const HOSTS = read('api/hosts.ts');
const CONTACT = read('api/contact.ts');
const VERIFY = read('verifyEmailGate.ts');
const RATELIMIT = read('rateLimit.ts');

function site(src: string, needle: string, before = 0, after = 600): string {
  const i = src.indexOf(needle);
  expect(i, `${needle} must still exist`).toBeGreaterThan(-1);
  return src.slice(Math.max(0, i - before), i + after);
}

test('the per-org mutation 429 is braked — the lane that carried 99.2% of refusals', () => {
  const s = site(SERVER, 'too many write requests for this org', 900, 300);
  expect(s).toContain("await brakeShed('ratelimit')");
});

test('both spawn 429 buckets are braked', () => {
  const s = site(SANDBOXES, 'spawn rate limit exceeded', 700, 500);
  expect(s).toContain("await brakeShed('ratelimit')");
  expect(s, "the bucket's own figure stays in the body")
    .toContain('retry_after_seconds: r.retryAfterS');
  expect(s, 'the header is spread above it')
    .toContain('spreadRetryAfterSeconds(r.retryAfterS)');
});

test('the pre-auth gate 429 is braked at the caller, and the gate stays synchronous', () => {
  // preAuthGate runs on 100% of ingress ahead of Hono and its docblock promises
  // it is pure and synchronous — a bug there 429s or 500s everything, host-agent
  // traffic included. The brake belongs to the RESPONSE, so it is applied where
  // the denial leaves the process, not inside the decision.
  const s = site(SERVER, 'const limited = preAuthGate(', 0, 900);
  expect(s).toContain("await brakeShed('ratelimit')");
  expect(RATELIMIT, 'deniedResponse must not hand back a constant Retry-After')
    .not.toMatch(/'retry-after':\s*'1'/);
  const gate = site(RATELIMIT, 'export function preAuthGate(', 0, 2200);
  expect(gate, 'the gate itself must not become async').not.toContain('await ');
});

test('the per-sandbox exec flood 429s are braked', () => {
  const hits = SANDBOXES.split('if (execFlood(').length - 1;
  expect(hits, 'the exec flood guard must still exist').toBeGreaterThan(2);
  // Every refusal site; the SSE streaming path is not one — it naps and keeps
  // the stream open rather than answering a 429.
  for (const m of SANDBOXES.matchAll(/if \(execFlood\([^)]*\)\) \{?[^\n]*/g)) {
    if (m[0].includes('interval = PROC_STREAM_MAX_MS')) continue;
    if (!/return|\{/.test(m[0])) continue;
    const tail = SANDBOXES.slice(m.index!, m.index! + 400);
    if (!tail.includes('429')) continue;   // not a refusal response
    expect(tail, `unbraked exec refusal: ${m[0].slice(0, 80)}`).toContain("brakeShed('ratelimit')");
  }
});

test('the in-memory internal host buckets are braked', () => {
  // A runaway agent otherwise sets its own retry rate against the control plane.
  // Every one of these is an in-process token bucket answered before any DB work.
  const n = HOSTS.split("return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);").length - 1;
  expect(n, 'the nine internal host buckets must still exist (sealing-advert, secrets-lease, tcp-bindings, egress-policies, runner-cache-binding, runner-cache-git-source, direct-sync, direct-fleet, edge-tls)').toBe(9);
  for (const m of HOSTS.matchAll(/return c\.json\(\{ error: 'rate limited', code: 'rate_limited' \}, 429\);/g)) {
    const before = HOSTS.slice(Math.max(0, m.index! - 500), m.index!);
    expect(before).toContain("await brakeShed('ratelimit')");
  }
});

test('the unauthenticated contact 429 is braked', () => {
  const s = site(CONTACT, "rateAllow(`contact:", 0, 700);
  expect(s).toContain("await brakeShed('ratelimit')");
});

test('the verification-email, password-reset and sign-in 429s are braked', () => {
  // One gate serves every path (verifyEmailGate.ts GATED); the buckets differ.
  // Both buckets are taken in takeAttempt, which the /api/auth gate and the
  // OAuth login door (signInAttemptGate) both call.
  const s = site(VERIFY, 'const d = rateCheck(`${gate.bucket}:addr:', 0, 600);
  expect(s).toContain("await brakeShed('ratelimit')");
  expect(s).toContain("return { retryAfterS: d.retryAfterS, reason: `${gate.reason}_ip` }");
  const both = (s.match(/await brakeShed\('ratelimit'\)/g) ?? []).length;
  expect(both, 'both the address bucket and the IP bucket').toBe(2);
  // Every refusal goes through it: no bucket is taken anywhere else.
  expect((VERIFY.match(/rateCheck\(/g) ?? []).length).toBe(2);
  const sendGate = site(VERIFY, 'export async function verifyEmailSendGate(', 0, 900);
  expect(sendGate).toContain('await takeAttempt(');
  const oauthGate = site(VERIFY, 'export async function signInAttemptGate(', 0, 500);
  expect(oauthGate).toContain('await takeAttempt(');
});

test('a refusal that costs a query is deliberately NOT braked', () => {
  // The template quota and the create in-flight cap are decided by counting rows.
  // They already pace themselves at the cost of that count, so braking them
  // would add latency without removing an amplifier. Pinned so the distinction
  // stays a decision rather than an oversight.
  const quota = site(read('api/templates.ts'), 'org template quota reached', 400, 300);
  expect(quota).not.toContain('brakeShed');
  const inflight = site(SANDBOXES, 'too many starts in flight', 300, 200);
  expect(inflight).not.toContain('brakeShed');
});
