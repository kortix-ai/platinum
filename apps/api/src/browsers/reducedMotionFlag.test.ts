// Who gets reduced motion (guest/cdp-proxy.cjs part 11): flags.browser_reduced_motion, off by default, and
// limits.org_overrides[org].browserReducedMotion, true or false for one org either way. The operator writes the
// override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in ORG_OVERRIDE_PATCH_FIELDS and
// validates booleans. The create carries it to the guest as REDUCED_MOTION_ENV, a live image's release in its
// live-opts, and a pooled browser has it in its pool key.
//
// Run: cd apps/api && bun test src/browsers/reducedMotionFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserReducedMotionEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { REDUCED_MOTION_ENV } from './image';
import { poolClass } from './warmPool';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_REDUCED_MOTION, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_REDUCED_MOTION]?.default).toBe(false);
  expect(browserReducedMotionEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserReducedMotion: true }, org_b: { browserReducedMotion: false } });
  expect(browserReducedMotionEnabled('org_a')).toBe(true);
  expect(browserReducedMotionEnabled('org_b')).toBe(false);
  expect(browserReducedMotionEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_REDUCED_MOTION, true);
  expect(browserReducedMotionEnabled('org_a')).toBe(true);
  expect(browserReducedMotionEnabled('org_b')).toBe(false);
  expect(browserReducedMotionEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserReducedMotion')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserReducedMotion: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserReducedMotion: 1 } })).toContain('browserReducedMotion must be a boolean');
});

test('the guest reads the env name the create writes, and a live image\'s release passes it on', () => {
  expect(REDUCED_MOTION_ENV).toBe('PT_BROWSER_REDUCED_MOTION');
  const proxy = readFileSync(join(import.meta.dir, 'guest/cdp-proxy.cjs'), 'utf8');
  expect(proxy).toContain(`process.env.${REDUCED_MOTION_ENV} === '1'`);
  expect(proxy).toContain(`liveOpts().${REDUCED_MOTION_ENV} === '1'`);
  const image = readFileSync(join(import.meta.dir, 'image.ts'), 'utf8');
  expect(image).toMatch(/grep -E '\^\([^)]*\$\{REDUCED_MOTION_ENV\}[^)]*\)=' \$R\/env >\$R\/live-opts\.new/);
});

test('a pooled browser of an org with it has another key; every other org\'s key is as before', () => {
  const b = { kind: 'headless', country: null, restricted: false } as Parameters<typeof poolClass>[1];
  const off = poolClass('org_a', b, 'tpl_x', 'eu-west');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserReducedMotion: true } });
  expect(poolClass('org_a', b, 'tpl_x', 'eu-west')).not.toBe(off);
  expect(poolClass('org_b', b, 'tpl_x', 'eu-west')).toBe(off);
});
