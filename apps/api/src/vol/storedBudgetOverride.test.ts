import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, K, VOL_STORED_BUDGET_MAX, volStoredBudgetError } from '../config';
import { volumeStoredBudget } from './limits';

const GIB = 1024 ** 3;
const id = 'vol_01KZE200000000000000000001';
const v = { id, orgId: 'org_budget', fsType: 'block', mountPath: null, deletedAt: null, maxBytes: GIB, sizeGb: 1, retention: null };
afterEach(() => __setConfigValueForTest(K.ORG_OVERRIDES, undefined));
const set = (grant: unknown) => __setConfigValueForTest(K.ORG_OVERRIDES, { org_budget: { volStoredBudget: grant } });

test('grant validation is total, exact-id only, bounded and never unlimited', () => {
  expect(volStoredBudgetError({ volumeId: id, bytes: GIB })).toBeNull();
  expect(volStoredBudgetError({ volumeId: id, bytes: VOL_STORED_BUDGET_MAX })).toBeNull();
  for (const bad of [undefined, null, [], {}, true, 'all', { volumeId: '*', bytes: GIB },
    { volumeId: id, bytes: Infinity }, { volumeId: id, bytes: NaN }, { volumeId: id, bytes: Number.MAX_SAFE_INTEGER },
    { volumeId: id, bytes: 0 }, { volumeId: id, bytes: GIB, extra: true }]) expect(volStoredBudgetError(bad)).not.toBeNull();
});

test('only the exact live block data volume gets a raise; reset and other orgs inherit', () => {
  expect(volumeStoredBudget(v, 4)).toBe(4 * GIB);
  set({ volumeId: id, bytes: 8 * GIB });
  expect(volumeStoredBudget(v, 4)).toBe(8 * GIB);
  expect(volumeStoredBudget({ ...v, id: 'vol_01KZE200000000000000000002' }, 4)).toBe(4 * GIB);
  expect(volumeStoredBudget({ ...v, orgId: 'org_other' }, 4)).toBe(4 * GIB);
  expect(volumeStoredBudget({ ...v, fsType: 'sharedfs' }, 4)).toBe(4 * GIB);
  expect(volumeStoredBudget({ ...v, mountPath: '/' }, 4)).toBe(4 * GIB);
  expect(volumeStoredBudget({ ...v, deletedAt: new Date() }, 4)).toBe(4 * GIB);
  set({ volumeId: id, bytes: 2 * GIB });
  expect(volumeStoredBudget(v, 4)).toBe(4 * GIB);
  expect(() => set({ volumeId: id, bytes: Infinity })).toThrow('bytes must be an integer');
  expect(volumeStoredBudget(v, 4)).toBe(4 * GIB);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  expect(volumeStoredBudget(v, 4)).toBe(4 * GIB);
});
