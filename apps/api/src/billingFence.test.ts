// Source guards for the settlement fence.
//
// WHY THIS FILE EXISTS. The behavioural test for open_ver executes a
// separately-written UPDATE, because the interleaving it needs — a segment close
// landing between a settlement's read and its claim — cannot be produced from
// outside sampleUptime. That makes it a test of the SEMANTICS, not of the
// production statement: deleting the fence from billing.ts leaves it green.
// Verified by doing exactly that; the suite still reported 18 pass, 0 fail.
//
// So the two halves are split deliberately:
//   - billingAccumulator.int.test.ts proves the predicate REJECTS a stale fence
//     and ACCEPTS a current one (both directions, against a real database).
//   - this file proves the production compare-and-swap actually CARRIES it.
//
// Neither alone is worth anything. A semantics test with no wiring guard passes
// on dead code; a wiring guard with no semantics test pins a string nobody has
// shown to work.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const BILLING = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');

test('the sampler READS open_ver alongside the anchors', () => {
  expect(/w\.open_ver\s+AS open_ver/.test(BILLING),
    'the candidate query must select open_ver, or the claim has no fence value to carry').toBe(true);
});

test('the settlement CAS carries the open_ver predicate', () => {
  // The fragment is conditional on the accumulator flag, so assert on its
  // definition rather than on the rendered statement.
  expect(/const accFence\s*=\s*accWrite\s*\?\s*sql`[^`]*open_ver\s*=\s*v\.open_ver_observed/.test(BILLING),
    'accFence must compare w.open_ver against the observed value from the VALUES list').toBe(true);
  // ...and it must actually be spliced into the UPDATE, not merely defined.
  expect(/AND w\.finalized_at IS NULL\$\{accFence\}/.test(BILLING),
    'accFence must be interpolated into the CAS predicate — defining it is not enough').toBe(true);
});

test('the observed fence value travels on the VALUES list', () => {
  expect(BILLING.includes('open_ver_observed'),
    'the VALUES column list must expose open_ver_observed for the predicate to compare against').toBe(true);
  expect(/numLit\(c\.openVer, 'open_ver'\)/.test(BILLING),
    'the per-candidate tuple must inline the observed open_ver through numLit').toBe(true);
});

// A fence that is on the wrong side of the flag would be worse than none: it
// would change behaviour with the flag OFF, which is the one thing #553 and this
// PR both promise cannot happen.
test('the fence is gated on the accumulator flag, like everything else', () => {
  const m = BILLING.match(/const accFence\s*=\s*([^;]+);/);
  expect(m, 'accFence not found').toBeTruthy();
  expect(/accWrite\s*\?/.test(m![1]),
    'accFence must be conditional on accWrite, or flag-off behaviour changes').toBe(true);
});
