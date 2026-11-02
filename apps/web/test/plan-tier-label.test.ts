// The Plan panel names tiers by number. The bottom rung's config key is 'free',
// a name for its ceilings, not a price: a paying customer must never read "Free".
// node:test like the other web .ts tests (the web tsconfig has no bun types).
import test from 'node:test';
import assert from 'node:assert/strict';
import { tierLabel } from '../app/dashboard/PlanPanel';

test('the ladder reads as numbered tiers, never "free"', () => {
  assert.equal(tierLabel('free'), 'Tier 0');
  assert.equal(tierLabel(''), 'Tier 0');
  assert.equal(tierLabel(null), 'Tier 0');
  assert.equal(tierLabel('t1'), 'Tier 1');
  assert.equal(tierLabel('t4'), 'Tier 4');
});

test('manually assigned tiers keep their names', () => {
  assert.equal(tierLabel('pro'), 'Pro');
  assert.equal(tierLabel('enterprise'), 'Enterprise');
  assert.equal(tierLabel('ultra'), 'Ultra');
});
