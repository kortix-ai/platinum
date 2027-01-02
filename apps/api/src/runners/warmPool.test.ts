// runners.warm_pool: what the validator accepts, and what the controller reads.

import { test, expect } from 'bun:test';
import { RUNNER_WARM_POOL_DEFAULT, validateRunnerWarmPool } from '../config';
import { warmWanted } from './warmPool';

const L4 = 'platinum-4vcpu-ubuntu-2404';

test('runners.warm_pool accepts the documented shape and refuses anything else', () => {
  expect(validateRunnerWarmPool(RUNNER_WARM_POOL_DEFAULT)).toBeNull();
  expect(validateRunnerWarmPool({ on: true, orgs: { org_01ABC: { [L4]: 2 } }, activeMinutes: 120, idleMinutes: 20, reserveSlots: 0 })).toBeNull();
  expect(validateRunnerWarmPool([])).toContain('OBJECT');
  expect(validateRunnerWarmPool({ on: 'yes' })).toContain('on must be a boolean');
  expect(validateRunnerWarmPool({ size: 2 })).toContain('unknown key');
  expect(validateRunnerWarmPool({ idleMinutes: 0 })).toContain('1-1440');
  expect(validateRunnerWarmPool({ reserveSlots: -1 })).toContain('0-1000');
  expect(validateRunnerWarmPool({ orgs: { acme: {} } })).toContain('org id');
  expect(validateRunnerWarmPool({ orgs: { org_01ABC: { 'Not A Label': 1 } } })).toContain('runner label');
  expect(validateRunnerWarmPool({ orgs: { org_01ABC: { [L4]: 21 } } })).toContain('0-20');
  expect(validateRunnerWarmPool({ orgs: { org_01ABC: { [L4]: 1.5 } } })).toContain('0-20');
});

test('an org asks for warm VMs only while the pool is on, and only for counts above 0', () => {
  const cfg = { ...RUNNER_WARM_POOL_DEFAULT, orgs: { org_01ABC: { [L4]: 2, 'platinum-2vcpu-ubuntu-2404': 0 } } };
  expect(warmWanted('org_01ABC', cfg).size).toBe(0);
  expect([...warmWanted('org_01ABC', { ...cfg, on: true })]).toEqual([[L4, 2]]);
  expect(warmWanted('org_other', { ...cfg, on: true }).size).toBe(0);
});
