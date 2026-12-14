// The spawn-slot burst room is an org setting, off by default (owner, 2026-12-05:
// no default behaviour change). The org's own spawnBurstQueue wins over
// flags.spawn_burst_queue both ways.
import { expect, test } from 'bun:test';
import { __setConfigValueForTest, orgSpawnBurstQueue, validateOrgOverrides } from './config';

test('off by default; the org setting wins over the global flag both ways', () => {
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('flags.spawn_burst_queue', undefined);
  expect(orgSpawnBurstQueue('org_x')).toBe(false);
  __setConfigValueForTest('limits.org_overrides', { on: { spawnBurstQueue: true }, off: { spawnBurstQueue: false } });
  __setConfigValueForTest('flags.spawn_burst_queue', false);
  expect(orgSpawnBurstQueue('on')).toBe(true);
  expect(orgSpawnBurstQueue('other')).toBe(false);
  __setConfigValueForTest('flags.spawn_burst_queue', true);
  expect(orgSpawnBurstQueue('off')).toBe(false);
  expect(orgSpawnBurstQueue('other')).toBe(true);
  __setConfigValueForTest('flags.spawn_burst_queue', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the override field is a boolean', () => {
  expect(validateOrgOverrides({ org_x: { spawnBurstQueue: true } })).toBeNull();
  expect(validateOrgOverrides({ org_x: { spawnBurstQueue: 'yes' } })).toContain('spawnBurstQueue');
});
