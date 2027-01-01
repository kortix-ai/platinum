// One org's sandbox host preference (config.ts sandboxPreferHostsFor, sandboxPreferHosts.ts): its own list of
// hosts, and the fewest vCPUs a create needs to take it, never under 2, so a 1 vCPU create never does.
import { afterEach, expect, test } from 'bun:test';
import {
  __setConfigValueForTest, ORG_OVERRIDE_PATCH_FIELDS, SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR, patchOrgOverride, sandboxPreferHostsFor,
  validateOrgOverrides,
} from './config';
import { sandboxPreferApplies, sandboxPreferHostIds } from './sandboxPreferHosts';

afterEach(() => { __setConfigValueForTest('limits.org_overrides', undefined); });

const P = 'host_01PREFERRED';

test('an org\'s list and its minimum, the minimum 2 when unset and never under 2; no list, [] or a bad list is none', () => {
  __setConfigValueForTest('limits.org_overrides', {
    plain: { sandboxPreferHosts: [P] },
    four: { sandboxPreferHosts: [P, 'zone:vin1'], sandboxPreferHostsMinCpu: 4 },
    low: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 1 },
    zero: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 0 },
    empty: { sandboxPreferHosts: [] },
    minOnly: { sandboxPreferHostsMinCpu: 8 },
    browserOnly: { browserPreferHosts: [P] },
  });
  expect(SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR).toBe(2);
  expect(sandboxPreferHostsFor('plain')).toEqual({ hosts: [P], minCpu: 2, lone: false });
  expect(sandboxPreferHostsFor('four')).toEqual({ hosts: [P, 'zone:vin1'], minCpu: 4, lone: false });
  expect(sandboxPreferHostsFor('low')).toEqual({ hosts: [P], minCpu: 2, lone: false });
  expect(sandboxPreferHostsFor('zero')).toEqual({ hosts: [P], minCpu: 2, lone: false });
  for (const org of ['empty', 'minOnly', 'browserOnly', 'nobody', '', null, undefined]) expect(sandboxPreferHostsFor(org)).toBeNull();
});

test('which creates take it: the org\'s minimum vCPUs or more; a 1 vCPU create never, whatever is stored', async () => {
  __setConfigValueForTest('limits.org_overrides', {
    plain: { sandboxPreferHosts: [P] },
    four: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4 },
    low: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 1 },
  });
  expect([1, 2, 4, 8].map((c) => sandboxPreferApplies('plain', c))).toEqual([false, true, true, true]);
  expect([1, 2, 3, 4, 8, 16].map((c) => sandboxPreferApplies('four', c))).toEqual([false, false, false, true, true, true]);
  expect([1, 2].map((c) => sandboxPreferApplies('low', c))).toEqual([false, true]);
  expect(sandboxPreferApplies('nobody', 8)).toBe(false);
  expect(sandboxPreferApplies('plain', Number.NaN)).toBe(false);
  // Ids only: no zone to look up, so no database read.
  expect(await sandboxPreferHostIds('four', 8)).toEqual([P]);
  expect(await sandboxPreferHostIds('four', 2)).toBeNull();
  expect(await sandboxPreferHostIds('plain', 1)).toBeNull();
  expect(await sandboxPreferHostIds('nobody', 8)).toBeNull();
});

test('the stored map types both fields; the admin PATCH takes them, the minimum only as an integer from 2 to 64', async () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxPreferHosts')).toBe(true);
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxPreferHostsMinCpu')).toBe(true);
  expect(validateOrgOverrides({ o: { sandboxPreferHosts: [P, 'zone:vin1'], sandboxPreferHostsMinCpu: 4 } })).toBeNull();
  expect(validateOrgOverrides({ o: { sandboxPreferHosts: [] } })).toBeNull();
  // Stored under the floor: kept (read as 2), so one value never drops every org's overrides.
  expect(validateOrgOverrides({ o: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 1 } })).toBeNull();
  for (const bad of [P, [P, 7], ['has space'], null]) {
    expect(validateOrgOverrides({ o: { sandboxPreferHosts: bad } })).toContain('sandboxPreferHosts');
  }
  for (const bad of ['4', 2.5, -1, true, null]) {
    expect(validateOrgOverrides({ o: { sandboxPreferHostsMinCpu: bad } })).toContain('sandboxPreferHostsMinCpu');
  }
  for (const v of [1, 0, 65, 2.5, -1, '4', true, null]) {
    await expect(patchOrgOverride('org_x', { set: { sandboxPreferHostsMinCpu: v } }, 'test'))
      .rejects.toThrow('set.sandboxPreferHostsMinCpu must be an integer from 2 to 64');
  }
});

test('sandboxPreferHostsLone: a lone create of any size takes it; a create in a burst is judged by its minimum alone', async () => {
  __setConfigValueForTest('limits.org_overrides', {
    lone: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4, sandboxPreferHostsLone: true },
    notLone: { sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4, sandboxPreferHostsLone: false },
    loneNoList: { sandboxPreferHostsLone: true },
  });
  expect(sandboxPreferHostsFor('lone')).toEqual({ hosts: [P], minCpu: 4, lone: true });
  expect(sandboxPreferHostsFor('notLone')?.lone).toBe(false);
  expect(sandboxPreferHostsFor('loneNoList')).toBeNull();
  // Lone: every size. In a burst: 4 vCPU and up only, as without the setting.
  expect([1, 2, 4, 8].map((c) => sandboxPreferApplies('lone', c, true))).toEqual([true, true, true, true]);
  expect([1, 2, 4, 8].map((c) => sandboxPreferApplies('lone', c, false))).toEqual([false, false, true, true]);
  expect([1, 2, 4, 8].map((c) => sandboxPreferApplies('lone', c))).toEqual([false, false, true, true]);
  // Without the setting a lone create is judged by its minimum, as before.
  expect([1, 2, 4, 8].map((c) => sandboxPreferApplies('notLone', c, true))).toEqual([false, false, true, true]);
  expect(sandboxPreferApplies('loneNoList', 1, true)).toBe(false);
  expect(sandboxPreferApplies('nobody', 1, true)).toBe(false);
  expect(await sandboxPreferHostIds('lone', 1, true)).toEqual([P]);
  expect(await sandboxPreferHostIds('lone', 1, false)).toBeNull();
  expect(await sandboxPreferHostIds('notLone', 1, true)).toBeNull();
});

test('sandboxPreferHostsLone is a patchable boolean: the stored map and the PATCH refuse anything else', async () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('sandboxPreferHostsLone')).toBe(true);
  expect(validateOrgOverrides({ o: { sandboxPreferHostsLone: true } })).toBeNull();
  expect(validateOrgOverrides({ o: { sandboxPreferHostsLone: false } })).toBeNull();
  for (const bad of ['true', 1, null]) {
    expect(validateOrgOverrides({ o: { sandboxPreferHostsLone: bad } })).toContain('sandboxPreferHostsLone must be a boolean');
  }
});
