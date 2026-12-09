// Who gets the unlocked browser (browsers/unlocked.ts, image.ts UNLOCKED_ENV): flags.browser_unlocked, off by default,
// and limits.org_overrides[org].browserUnlocked, true or false for one org either way; and then only a create that holds
// nothing the in-VM isolation protects: no restricted CDP, sealed profile, credentials, profile or CAPTCHA solving, and
// never a warm pool's fill. The create path asks with its own input, and the pool guard knows why the key leaves it out.
//
// Run: cd apps/api && bun test src/browsers/unlocked.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserUnlockedEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { UNLOCKED_ENV } from './image';
import { browserUnlockedFor, unlockRefusal } from './unlocked';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_UNLOCKED, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

const plain = { restricted: false };

test('off by default, for every org and every create', () => {
  expect(REGISTRY[K.BROWSER_UNLOCKED]?.default).toBe(false);
  expect(browserUnlockedEnabled('org_a')).toBe(false);
  expect(unlockRefusal('org_a', plain)).toBe('not granted');
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserUnlocked: true }, org_b: { browserUnlocked: false } });
  expect([browserUnlockedFor('org_a', plain), browserUnlockedFor('org_b', plain), browserUnlockedFor('org_c', plain)]).toEqual([true, false, false]);
  __setConfigValueForTest(K.BROWSER_UNLOCKED, true);
  expect([browserUnlockedFor('org_a', plain), browserUnlockedFor('org_b', plain), browserUnlockedFor('org_c', plain)]).toEqual([true, false, true]);
});

test('a granted org\'s create stays locked whenever it holds what the in-VM layers protect, or fills the pool', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserUnlocked: true } });
  expect(unlockRefusal('org_a', plain)).toBeNull();
  expect(unlockRefusal('org_a', { restricted: true })).toBe('restricted CDP');
  expect(unlockRefusal('org_a', { restricted: false, sealed: true })).toBe('a sealed profile');
  expect(unlockRefusal('org_a', { restricted: false, credentials: true })).toBe('saved credentials');
  expect(unlockRefusal('org_a', { restricted: false, profile: true })).toBe('a profile');
  expect(unlockRefusal('org_a', { restricted: false, captcha: true })).toBe('CAPTCHA solving');
  expect(unlockRefusal('org_a', { restricted: false, pool: true })).toBe('a warm pool fill');
  // A sealed profile always comes with restricted CDP: either refuses.
  expect(browserUnlockedFor('org_a', { restricted: true, sealed: true })).toBe(false);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserUnlocked')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserUnlocked: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserUnlocked: 1 } })).toContain('browserUnlocked must be a boolean');
});

test('the create asks with its own restricted, sealed, credentials, profile, CAPTCHA and pool, and passes the env the supervisor reads', () => {
  expect(UNLOCKED_ENV).toBe('PT_BROWSER_UNLOCKED');
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service).toContain(`...(browserUnlockedFor(auth.orgId, { restricted, sealed: !!input.sealed, credentials: !!input.credentialIds?.length, profile: !!input.profileId,
        captcha: !!input.captcha || !!input.solve_captchas || !!input.auto, pool: !!input.pool }) ? { [UNLOCKED_ENV]: '1' } : {}),`);
});
