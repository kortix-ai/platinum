// The credit gate's admit cache (org setting spawnFewerRoundTrips): what it may
// keep, for how long, and that a refusal always wins over an older admit.
// Pure: a scripted lookup and a scripted clock (creditGateCache.ts THE ADMIT CACHE).
import { test, expect } from 'bun:test';
import { createCreditGateCache, CREDIT_GATE_CACHE_MS } from './creditGateCache';
import type { GateBlockReason } from './billingGate';

type Answer = { reason: GateBlockReason | null; looked: boolean };
function harness(script: Answer[]) {
  let t = 1_000;
  const asked: number[] = [];
  const pending: Array<(a: Answer) => void> = [];
  let manual = false;
  const ask = async (_org: string): Promise<Answer> => {
    asked.push(t);
    if (manual) return new Promise((r) => pending.push(r));
    return script.shift() ?? { reason: null, looked: true };
  };
  const cache = createCreditGateCache(ask, () => t, () => 1_000_000 + t);
  return {
    cache, asked, pending,
    at: (ms: number) => { t = ms; },
    manual: (on: boolean) => { manual = on; },
  };
}
const admit: Answer = { reason: null, looked: true };
const broke: Answer = { reason: 'insufficient_credits', looked: true };
const failed: Answer = { reason: null, looked: false };
const flush = () => new Promise((r) => setTimeout(r, 0));

test('an admit is reused until CREDIT_GATE_CACHE_MS after its query was sent, never longer', async () => {
  const h = harness([admit, admit]);
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(h.asked).toEqual([1_000]);
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2 - 1);
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(h.asked.length).toBe(1); // young: no query at all
  h.at(1_000 + CREDIT_GATE_CACHE_MS);
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(h.asked).toEqual([1_000, 1_000 + CREDIT_GATE_CACHE_MS]); // expired: asked again, in line
});

test('a refusal is never kept, and the next call asks again', async () => {
  const h = harness([broke, broke, admit]);
  expect(await h.cache.gate('org_a')).toBe('insufficient_credits');
  expect(await h.cache.gate('org_a')).toBe('insufficient_credits');
  expect(await h.cache.gate('org_a')).toBeNull(); // paid: admitted at once
  expect(h.asked.length).toBe(3);
});

test('the fail-open null of a failed lookup is answered, never kept', async () => {
  const h = harness([failed, broke]);
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(await h.cache.gate('org_a')).toBe('insufficient_credits');
  expect(h.asked.length).toBe(2);
});

test('half way, a hit also refreshes in the background; a refusal from it removes the admit at once', async () => {
  const h = harness([admit, broke, broke]);
  await h.cache.gate('org_a');
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2);
  expect(await h.cache.gate('org_a')).toBeNull(); // still the admit
  await flush();
  expect(h.asked.length).toBe(2);                  // the refresh went out
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2 + 1);
  expect(await h.cache.gate('org_a')).toBe('insufficient_credits'); // well inside the old admit's life
});

test('one background refresh at a time; an older admit never overwrites a newer refusal', async () => {
  const h = harness([admit]);
  await h.cache.gate('org_a');                     // admit sent at 1000
  h.manual(true);
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2);
  await h.cache.gate('org_a');                     // refresh A sent at 2000, pending
  await h.cache.gate('org_a');
  expect(h.pending.length).toBe(1);                // no second refresh while A is out
  h.at(1_000 + CREDIT_GATE_CACHE_MS);              // the admit has expired: in-line query B
  const b = h.cache.gate('org_a');
  expect(h.pending.length).toBe(2);
  h.pending[1]!(broke);                            // B (newer) refuses first
  expect(await b).toBe('insufficient_credits');
  h.pending[0]!(admit);                            // A (older) admits late
  await flush();
  h.manual(false);
  h.at(1_000 + CREDIT_GATE_CACHE_MS + 1);
  expect(await h.cache.gate('org_a')).toBeNull();  // asked again (scripted admit), not served from A
  expect(h.asked.length).toBe(4);                  // the admit, A, B, and this one
});

test('orgs are kept apart', async () => {
  const h = harness([admit, broke]);
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(await h.cache.gate('org_b')).toBe('insufficient_credits');
  expect(await h.cache.gate('org_a')).toBeNull();
  expect(h.asked.length).toBe(2);
});

test('every answer says when its query was SENT: a cached admit is as old as its query, not as the call', async () => {
  const h = harness([admit, admit]);
  expect(await h.cache.gateAt('org_a')).toEqual({ reason: null, askedAt: 1_000_000 + 1_000 });
  h.at(1_000 + 900);
  expect(await h.cache.gateAt('org_a')).toEqual({ reason: null, askedAt: 1_000_000 + 1_000 }); // a hit: the old send time
  h.at(1_000 + CREDIT_GATE_CACHE_MS);
  expect(await h.cache.gateAt('org_a')).toEqual({ reason: null, askedAt: 1_000_000 + 1_000 + CREDIT_GATE_CACHE_MS });
});

test('forget drops the admit at once, and an admit whose query was sent before it can never come back', async () => {
  const h = harness([admit]);
  await h.cache.gate('org_a');                    // admit sent at 1000
  h.manual(true);
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2);
  await h.cache.gate('org_a');                    // background refresh sent at 2000, pending
  h.at(1_000 + CREDIT_GATE_CACHE_MS / 2 + 10);
  h.cache.forget('org_a');                        // this process wrote a suspension
  h.pending[0]!(admit);                           // the refresh, sent before it, admits late
  await flush();
  const next = h.cache.gate('org_a');             // not served from either admit: asked again
  expect(h.pending.length).toBe(2);
  h.pending[1]!({ reason: 'org_suspended', looked: true });
  expect(await next).toBe('org_suspended');
});
