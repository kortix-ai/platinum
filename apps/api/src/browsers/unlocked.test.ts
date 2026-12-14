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
import { LIST_STEP_ENVS, UNLOCKED_ENV } from './image';
import { browserUnlockedFor, unlockInputOf, unlockRefusal } from './unlocked';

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

test('the create asks with its own restricted, sealed, credentials, profile, CAPTCHA and pool; one answer is its env, its row and its live-image exclusion', () => {
  expect(UNLOCKED_ENV).toBe('PT_BROWSER_UNLOCKED');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserUnlocked: true } });
  const ask = (input: Parameters<typeof unlockInputOf>[0]) => unlockRefusal('org_a', unlockInputOf(input));
  expect(ask({})).toBeNull();
  expect(ask({ cdp_access: 'full' })).toBeNull();
  expect(ask({ cdp_access: 'restricted' })).toBe('restricted CDP');
  expect(ask({ sealed: true })).toBe('a sealed profile');
  expect(ask({ credentialIds: ['cred_1'] })).toBe('saved credentials');
  expect(ask({ credentialIds: [] })).toBeNull();
  expect(ask({ profileId: 'bpf_1' })).toBe('a profile');
  expect(ask({ captcha: { solve: 'manual' } })).toBe('CAPTCHA solving');
  expect(ask({ solve_captchas: true })).toBe('CAPTCHA solving');
  expect(ask({ auto: { captcha: true } })).toBe('CAPTCHA solving');
  expect(ask({ pool: { kind: 'headless' } })).toBe('a warm pool fill');
  // service.ts decides once (createBrowser) and hands that answer on: the guest's env, which liveEligible's guestSteps
  // reads, so a granted org's create that stays locked (a profile, credentials, CAPTCHA) keeps its
  // live image. Before, guestSteps asked again with only restricted and pool.
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service.match(/browserUnlockedFor\(/g)?.length).toBe(1);
  expect(service).toContain('const unlocked = browserUnlockedFor(auth.orgId, unlockInputOf(input));');
  expect(service).toContain('...(unlocked ? { [UNLOCKED_ENV]: \'1\' } : {}),');
  // The env is a list step's (image.ts LIST_STEP_ENVS), which keeps the create off a live image: the same decision.
  expect(LIST_STEP_ENVS.has(UNLOCKED_ENV)).toBe(true);
  expect(service).toMatch(/guestSteps: [^\n]*\|\| \[\.\.\.LIST_STEP_ENVS\]\.some\(\(k\) => baseEnv\[k\] === '1'\),/);
  expect(service).toContain('...(unlocked ? { unlockedAt: new Date() } : {}),');
});
