// hosts.capacity_giveback_setwise (scheduler.ts foldCapacityGivebacksSql, api/hosts.ts): who it reaches, and the shape
// of the statements that give a host's room back set-wise. The behaviour against a real database is proven by
// src/api/hosts.capacity-giveback.int.test.ts.
//
// Run: cd apps/api && bun test ./src/capacityGivebackFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { __setConfigValueForTest, capacityGivebackSetwiseEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

afterEach(() => {
  __setConfigValueForTest(K.CAPACITY_GIVEBACK_SETWISE, undefined);
  __setConfigValueForTest(K.CREATE_GATE_BATCH, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.CAPACITY_GIVEBACK_SETWISE]?.default).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true } });
  expect(capacityGivebackSetwiseEnabled('org_gb')).toBe(false);
  expect(capacityGivebackSetwiseEnabled('org_x')).toBe(false);
  expect(capacityGivebackSetwiseEnabled(null)).toBe(false);
});

test('the flag on reaches only orgs that batch their create gates', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true } });
  __setConfigValueForTest(K.CAPACITY_GIVEBACK_SETWISE, true);
  expect(capacityGivebackSetwiseEnabled('org_gb')).toBe(true);
  expect(capacityGivebackSetwiseEnabled('org_other')).toBe(false);
});

test('the org override opts one batching org in while the flag is off, and one out while it is on; never another org', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_in: { createGateBatch: true, capacityGivebackSetwise: true },
    org_out: { createGateBatch: true, capacityGivebackSetwise: false },
    org_nogb: { capacityGivebackSetwise: true },
  });
  const all = () => ['org_in', 'org_out', 'org_nogb', 'org_other'].map(capacityGivebackSetwiseEnabled);
  expect(all()).toEqual([true, false, false, false]);
  __setConfigValueForTest(K.CAPACITY_GIVEBACK_SETWISE, true);
  expect(all()).toEqual([true, false, false, false]);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('capacityGivebackSetwise')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { capacityGivebackSetwise: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { capacityGivebackSetwise: 'yes' } })).toContain('capacityGivebackSetwise must be a boolean');
});

test('every capacity recompute takes the given-back rows of the hosts it recomputes, in the same statement', () => {
  // A recompute that sets a host's counters from its live sum without taking its rows would let a later fold give the
  // same room back a second time (the recompute already left the deleted sandbox out).
  const sched = readFileSync(new URL('./scheduler.ts', import.meta.url), 'utf8');
  const recon = readFileSync(new URL('./reconciler.ts', import.meta.url), 'utf8');
  const body = (src: string, start: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf('\n}\n', i)); };
  for (const fn of [body(sched, 'export async function reconcileHostCapacity('), body(recon, 'export async function recomputeRegionHostCapacity(')]) {
    const updates = fn.match(/UPDATE hosts h/g) ?? [];
    expect(updates.length).toBe(2);
    expect((fn.match(/givebacksTakenFor\(/g) ?? []).length).toBe(2);
    expect((fn.match(/recomputedAllocation\('[a-z_]+', sql`[^`]*`, sql`COALESCE\(gs\.[a-z_]+, 0\)`\)/g) ?? []).length).toBe(8);
  }
  // And the reconciler's cycle runs that recompute.
  expect(body(recon, 'async function cycle(')).toContain('await recomputeRegionHostCapacity();');
});
