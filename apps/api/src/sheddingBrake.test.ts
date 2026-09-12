// A refusal that costs nothing to issue costs everything to issue.
//
// Both of this control plane's instant 503s — the auth-lane shed and the
// in-flight admission shed — were answered in about a millisecond. A client
// refused in a millisecond retries in a millisecond, so the refusal RATE was set
// by how fast the process could refuse. Measured against a real control plane on
// :3081 at concurrency 400, with the brake disabled: 239,150 requests in 15 s,
// 15,830 rps, of which 238,865 were shed 503s and 285 — 0.12% — were real
// answers. With the brake at its 250 ms default and nothing else changed:
// 23,864 requests, 1,549 rps, 7,645 shed and 16,219 real answers, 67.96%.
//
// The second number is the point. The brake did not merely reduce the 503 count;
// it turned a control plane that could only refuse into one that mostly served.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brakeShed, shedDelayMs, shedMaxDelayed, shedRetryAfterSeconds,
  shedBrakeCounters, __resetShedBrakeForTest,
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

test('a shed is held, not answered instantly', async () => {
  const t0 = Date.now();
  await brakeShed();
  const took = Date.now() - t0;
  // Jitter is ±50% of the 250 ms base, so the floor is 125 ms. Anything near
  // zero is the unbraked behaviour that set its own arrival rate.
  expect(took).toBeGreaterThanOrEqual(100);
  expect(took).toBeLessThan(1_000);
  expect(shedBrakeCounters().braked).toBe(1);
});

test('the delay is jittered, so a retrying population does not re-synchronise', async () => {
  const takes: number[] = [];
  for (let i = 0; i < 12; i++) {
    const t = Date.now();
    await brakeShed();
    takes.push(Date.now() - t);
  }
  // A fixed delay would put every client back on the door in the same
  // millisecond one delay later — the shape being damped, arriving later.
  expect(new Set(takes).size).toBeGreaterThan(3);
  expect(Math.max(...takes) - Math.min(...takes)).toBeGreaterThan(20);
});

test('the delayed set is bounded — past the bound the brake stops braking, it does not grow', async () => {
  process.env.PT_SHED_MAX_DELAYED = '4';
  expect(shedMaxDelayed()).toBe(4);
  // Ten at once against a bound of four. A delay holds the request, its URL and
  // its socket alive, so an unbounded delayed set is the memory problem being
  // fixed, arrived at from the other side.
  const all = Array.from({ length: 10 }, () => brakeShed());
  await Bun.sleep(10);
  expect(shedBrakeCounters().delayed).toBeLessThanOrEqual(4);
  await Promise.all(all);
  const c = shedBrakeCounters();
  expect(c.braked).toBe(4);
  expect(c.unbraked).toBe(6);          // the rest were answered immediately
  expect(c.peakDelayed).toBeLessThanOrEqual(4);
});

test('the brake has a kill switch and reads it per call', async () => {
  process.env.PT_SHED_DELAY_MS = '0';
  expect(shedDelayMs()).toBe(0);
  const t0 = Date.now();
  await brakeShed();
  expect(Date.now() - t0).toBeLessThan(50);
  expect(shedBrakeCounters().unbraked).toBe(1);
  // Per call: an operator must be able to turn it off — or back on — during the
  // flood, without restarting the process it is braking.
  delete process.env.PT_SHED_DELAY_MS;
  expect(shedDelayMs()).toBeGreaterThan(0);
});

test('Retry-After is spread over a window rather than constant', () => {
  const seen = new Set<number>();
  for (let i = 0; i < 200; i++) {
    const s = shedRetryAfterSeconds();
    expect(Number.isInteger(s)).toBe(true);   // the header carries whole seconds
    expect(s).toBeGreaterThanOrEqual(1);
    expect(s).toBeLessThanOrEqual(3);
    seen.add(s);
  }
  // A constant Retry-After is honoured by every well-behaved client at the same
  // instant, which converts a co-operative client population into a thundering
  // herd. Correct clients must not be the ones that finish the job.
  expect(seen.size).toBeGreaterThan(1);
});

// ── source guard ────────────────────────────────────────────────────────────
// The brake only matters where the instant 503s are ISSUED, and neither site is
// reachable from a unit test without standing up the server. Pin them by source:
// both refusals must go through the brake, and neither may hand back a constant
// Retry-After.
const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

test('the in-flight admission shed is braked', () => {
  const i = SERVER.indexOf('if (inFlight >= MAX_INFLIGHT');
  expect(i, 'the in-flight admission shed must still exist').toBeGreaterThan(-1);
  const site = SERVER.slice(i, i + 400);
  expect(site).toContain('await brakeShed()');
  expect(site).toContain('shedRetryAfterSeconds()');
  expect(site, 'a constant Retry-After re-synchronises every client that honours it')
    .not.toMatch(/'Retry-After',\s*'\d+'/);
});

test('the auth-lane overload shed is braked', () => {
  const i = SERVER.indexOf('err instanceof AuthOverloadedError');
  expect(i, 'the auth-lane shed must still exist').toBeGreaterThan(-1);
  const site = SERVER.slice(i, i + 400);
  expect(site).toContain('await brakeShed()');
  expect(site).toContain('shedRetryAfterSeconds()');
  expect(site).not.toMatch(/'Retry-After',\s*'\d+'/);
});
