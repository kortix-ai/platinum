import { expect, test } from 'bun:test';
import { rpoOverrideOf } from './mounts';
import { RPO_OVERRIDE_MAX_S, RPO_OVERRIDE_MIN_S, validRpoOverride } from './rpoOverride';
import { VOL_V_ASYNC_INDEX } from './meta';

test('an override is seconds in range, -1 (off) or null (the configured target)', () => {
  for (const v of [null, -1, RPO_OVERRIDE_MIN_S, 60, 600, RPO_OVERRIDE_MAX_S]) expect(validRpoOverride(v)).toBe(true);
  for (const v of [undefined, 0, -2, 4, RPO_OVERRIDE_MAX_S + 1, 1.5, '60', {}]) expect(validRpoOverride(v)).toBe(false);
});

test("a mount's override reaches its policy on a host from M0 on, never a read-only mount's", () => {
  const v = VOL_V_ASYNC_INDEX;
  expect(rpoOverrideOf({ readOnly: false, rpoTargetOverrideS: 300 }, v)).toBe(300);
  expect(rpoOverrideOf({ readOnly: false, rpoTargetOverrideS: -1 }, v)).toBe(-1);
  expect(rpoOverrideOf({ readOnly: false, rpoTargetOverrideS: null }, v)).toBeUndefined();
  expect(rpoOverrideOf({ readOnly: true, rpoTargetOverrideS: 300 }, v)).toBeUndefined();
  expect(rpoOverrideOf({ readOnly: false, rpoTargetOverrideS: 300 }, v - 1)).toBeUndefined();
});
