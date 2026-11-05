// The per-org mutation ceiling, and the two ways it was not what it said it was.
//
// FOUND DURING AN OVERLOAD EXPERIMENT. `PT_ORG_MUT_RATE` and `PT_ORG_MUT_BURST`
// were both raised to 100000 through a systemd drop-in, confirmed with
// `systemctl show -p Environment`, and the refusals kept reading
// `too many write requests for this org (20/s sustained)`.
//
// Two separate things were wrong and only one of them is in this file.
//
// The one that IS: the knob was parsed with a bare `parseInt`, so any value it
// could not parse became NaN, `NaN > 0` was false, and the only layer that
// constrains an AUTHENTICATED flood turned itself off — silently, with no log
// and no counter. A typo in an incident dial must never open the gate.
//
// The one that is NOT, recorded here because it is what the experiment actually
// hit: `systemctl show -p Environment` reports a unit's `Environment=`
// directives and says nothing about `EnvironmentFile=`, whose values WIN over
// them. Proven on the rig — a unit with EnvironmentFile setting X=from_file and
// a drop-in `Environment=X=from_dropin` shows `Environment=X=from_dropin` and
// hands the process `from_file`. No code change can fix a value that never
// reaches the process; what the control plane owes the operator is a way to SEE
// what it is enforcing, which is orgMutationCounters() on /metrics.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  orgMutationCheck, orgMutRatePerS, orgMutBurst, orgMutationCounters, orgMutationRefund,
  __resetOrgMutationForTest,
} from './orgMutationLimit';
import { __resetBucketsForTest } from './rateLimit';

const SAVED = { r: process.env.PT_ORG_MUT_RATE, b: process.env.PT_ORG_MUT_BURST };
beforeEach(() => {
  __resetOrgMutationForTest();
  __resetBucketsForTest();
  delete process.env.PT_ORG_MUT_RATE;
  delete process.env.PT_ORG_MUT_BURST;
});
afterEach(() => {
  for (const [k, v] of [['PT_ORG_MUT_RATE', SAVED.r], ['PT_ORG_MUT_BURST', SAVED.b]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

/** Spend `n` requests for one org at a fixed instant, and count the refusals. */
function spend(orgId: string, n: number, atMs = 1_000_000): number {
  let denied = 0;
  for (let i = 0; i < n; i++) if (!orgMutationCheck(orgId, atMs).ok) denied++;
  return denied;
}

test('the documented defaults are what is enforced when nothing is set', () => {
  expect(orgMutRatePerS()).toBe(20);
  expect(orgMutBurst()).toBe(60);
  // 60 burst tokens, then refusals — the OPS.md contract, held at one instant so
  // no refill can muddy the count.
  expect(spend('org_a', 60)).toBe(0);
  expect(spend('org_a', 10)).toBe(10);
});

test('a value the knob cannot parse keeps the default — it does not disable the limiter', () => {
  // THE DEFECT. `parseInt('20/s')` is 20, but `parseInt('twenty')`, `parseInt('')`
  // after a shell strips a quote, or a stray unit suffix that starts non-numeric
  // is NaN — and the old site's `if (rate > 0 && …)` reads NaN as "no limiter".
  // The single layer that bounds an authenticated flood was one typo away from
  // being off, on the exact knob an operator edits during an incident.
  process.env.PT_ORG_MUT_RATE = 'twenty';
  expect(orgMutRatePerS()).toBe(20);
  expect(spend('org_b', 60)).toBe(0);
  expect(spend('org_b', 25), 'a garbage rate must not admit an unbounded flood').toBe(25);
});

test('a garbage burst is refused the same way', () => {
  // A NaN burst is the quieter half: `Math.min(NaN, tokens) < 1` is false, so
  // every request is admitted no matter how many have been.
  process.env.PT_ORG_MUT_BURST = 'lots';
  expect(orgMutBurst()).toBe(60);
  expect(spend('org_c', 60)).toBe(0);
  expect(spend('org_c', 5)).toBe(5);
});

test('a negative value is refused too, and does not become a disabled limiter', () => {
  process.env.PT_ORG_MUT_RATE = '-1';
  expect(orgMutRatePerS()).toBe(20);
  expect(spend('org_d', 60)).toBe(0);
  expect(spend('org_d', 5)).toBe(5);
});

test('0 still disables it — an explicit kill switch is not a typo', () => {
  process.env.PT_ORG_MUT_RATE = '0';
  expect(orgMutRatePerS()).toBe(0);
  expect(spend('org_e', 500)).toBe(0);
});

test('both knobs are read per call, so an operator can retune during the flood', () => {
  expect(spend('org_f', 60)).toBe(0);
  expect(spend('org_f', 5)).toBe(5);          // wedged at the shipped default
  process.env.PT_ORG_MUT_RATE = '100000';
  process.env.PT_ORG_MUT_BURST = '100000';
  // No restart, no re-import: the very next request sees the new ceiling. A
  // limiter that needs a restart to loosen has no escape hatch at all, which is
  // the rule rateLimit.ts states for every dial in it.
  expect(orgMutRatePerS()).toBe(100_000);
  // Ten milliseconds later, because a token bucket refills with TIME: raising
  // the knob does not retroactively mint the tokens the old ceiling refused.
  // At 100k/s that is 1,000 tokens, so 500 requests go straight through.
  expect(spend('org_f', 500, 1_000_010)).toBe(0);
});

test('the refusal carries the effective rate and a usable Retry-After', () => {
  spend('org_g', 60);
  const d = orgMutationCheck('org_g', 1_000_000);
  expect(d.ok).toBe(false);
  if (d.ok) throw new Error('unreachable');
  expect(d.ratePerS).toBe(20);
  expect(d.burst).toBe(60);
  // Whole seconds, at least one: the bucket's own statement about when it will
  // have a token again, which the caller spreads jitter on TOP of.
  expect(d.retryAfterS).toBeGreaterThanOrEqual(1);
  expect(Number.isInteger(d.retryAfterS)).toBe(true);
});

test('the process publishes what it is actually enforcing', () => {
  // The operator-facing half of the incident: the knob was set, visible in
  // systemctl, and not in the process. The answer has to come FROM the process.
  process.env.PT_ORG_MUT_RATE = '333';
  process.env.PT_ORG_MUT_BURST = '444';
  expect(orgMutationCounters().ratePerS).toBe(333);
  expect(orgMutationCounters().burst).toBe(444);
  delete process.env.PT_ORG_MUT_RATE;
  delete process.env.PT_ORG_MUT_BURST;
  spend('org_h', 70);
  expect(orgMutationCounters().denied).toBeGreaterThan(0);
  expect(orgMutationCounters().ratePerS).toBe(20);
});

// ── source guards ───────────────────────────────────────────────────────────
// The limiter is applied in a Hono middleware that no unit test can reach
// without standing up the control plane, so the two properties that matter at
// the call site are pinned by source.
const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

test('the middleware goes through this module and not a bare parseInt', () => {
  const i = SERVER.indexOf('too many write requests for this org');
  expect(i, 'the per-org mutation ceiling must still exist').toBeGreaterThan(-1);
  const site = SERVER.slice(Math.max(0, i - 1400), i + 300);
  // The middleware now decides through writeLimit.orgWriteDecision, which calls
  // orgMutationCheck for every write that is not process I/O (writeLimit.test.ts).
  expect(site).toContain('orgWriteDecision(');
  expect(site, 'a bare parseInt is the NaN-disables-the-limiter defect')
    .not.toContain("parseInt(process.env.PT_ORG_MUT");
});

test('the refusal is braked and its Retry-After is not a constant', () => {
  const i = SERVER.indexOf('too many write requests for this org');
  const site = SERVER.slice(Math.max(0, i - 1400), i + 300);
  // 99.2% of the refusals in the measured overload came out of this one branch,
  // at 2,636 rps and a p50 of 3 ms. See sheddingBrake.ts.
  expect(site).toContain("await brakeShed('ratelimit')");
  expect(site).toContain('spreadRetryAfterSeconds(');
  expect(site).not.toMatch(/'Retry-After',\s*'\d+'/);
});

test('the effective ceiling is published on /metrics', () => {
  expect(SERVER).toContain('platinum_org_mut_rate_per_s');
  expect(SERVER).toContain('platinum_org_mut_burst');
});

// A write that changed nothing (a no-op re-expose) hands its token back, so one
// client's periodic re-expose sweep cannot starve the same org's real writes.
test('a refund gives back exactly one token, never above the burst', () => {
  process.env.PT_ORG_MUT_RATE = '1';
  process.env.PT_ORG_MUT_BURST = '3';
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) expect(orgMutationCheck('org_r', t0).ok).toBe(true);
  expect(orgMutationCheck('org_r', t0).ok).toBe(false); // drained
  orgMutationRefund('org_r', 'sbx_a', t0);
  expect(orgMutationCheck('org_r', t0).ok).toBe(true);  // the refunded token
  expect(orgMutationCheck('org_r', t0).ok).toBe(false);
  for (let i = 0; i < 5; i++) orgMutationRefund('org_r', `sbx_${i}`, t0); // capped at the burst
  for (let i = 0; i < 3; i++) expect(orgMutationCheck('org_r', t0).ok).toBe(true);
  expect(orgMutationCheck('org_r', t0).ok).toBe(false);
});

test('refunds are bounded per sandbox: repeated no-ops on one box are not a free budget', () => {
  process.env.PT_ORG_MUT_RATE = '1';
  process.env.PT_ORG_MUT_BURST = '100';
  const t0 = 2_000_000;
  for (let i = 0; i < 100; i++) orgMutationCheck('org_b', t0); // drain
  for (let i = 0; i < 20; i++) orgMutationRefund('org_b', 'sbx_same', t0);
  let allowed = 0;
  for (let i = 0; i < 20; i++) if (orgMutationCheck('org_b', t0).ok) allowed++;
  expect(allowed).toBe(5); // the per-sandbox refund bucket's burst
});

test('no refund when the limiter is off', () => {
  process.env.PT_ORG_MUT_RATE = '0';
  expect(() => orgMutationRefund('org_off', 'sbx_x')).not.toThrow();
});
