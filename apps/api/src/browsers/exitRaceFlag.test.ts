// Who gets the exit race (browsers/exitRace.ts): flags.browser_exit_race, off by default, and
// limits.org_overrides[org].browserExitRace, true or false for one org either way. The operator
// writes the override through PATCH /internal/admin/org-overrides/:orgId, which only takes
// fields in ORG_OVERRIDE_PATCH_FIELDS and validates booleans.
//
// Run: cd apps/api && bun test src/browsers/exitRaceFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, browserExitRaceEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_EXIT_RACE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_EXIT_RACE]?.default).toBe(false);
  expect(browserExitRaceEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserExitRace: true }, org_b: { browserExitRace: false } });
  expect(browserExitRaceEnabled('org_a')).toBe(true);
  expect(browserExitRaceEnabled('org_b')).toBe(false);
  expect(browserExitRaceEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_EXIT_RACE, true);
  expect(browserExitRaceEnabled('org_a')).toBe(true);
  expect(browserExitRaceEnabled('org_b')).toBe(false);
  expect(browserExitRaceEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserExitRace')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserExitRace: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserExitRace: 1 } })).toContain('browserExitRace must be a boolean');
});
