// Who gets browser action speed (guest/cdp-proxy.cjs part 9, cdp-filter.cjs passesUnread):
// flags.browser_action_speed, off by default, and limits.org_overrides[org].browserActionSpeed,
// true or false for one org either way. The operator writes the override through
// PATCH /internal/admin/org-overrides/:orgId, which only takes fields in ORG_OVERRIDE_PATCH_FIELDS
// and validates booleans. The create carries it to the guest as ACTION_SPEED_ENV.
//
// Run: cd apps/api && bun test src/browsers/actionSpeedFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, browserActionSpeedEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { ACTION_SPEED_ENV } from './image';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_ACTION_SPEED, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_ACTION_SPEED]?.default).toBe(false);
  expect(browserActionSpeedEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserActionSpeed: true }, org_b: { browserActionSpeed: false } });
  expect(browserActionSpeedEnabled('org_a')).toBe(true);
  expect(browserActionSpeedEnabled('org_b')).toBe(false);
  expect(browserActionSpeedEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_ACTION_SPEED, true);
  expect(browserActionSpeedEnabled('org_a')).toBe(true);
  expect(browserActionSpeedEnabled('org_b')).toBe(false);
  expect(browserActionSpeedEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserActionSpeed')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserActionSpeed: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserActionSpeed: 1 } })).toContain('browserActionSpeed must be a boolean');
});

test('the guest reads the env name the create writes', () => {
  // cdp-proxy.cjs reads process.env.PT_BROWSER_ACTION_SPEED === '1' at each client (a live image's
  // proxy, the release's live-opts: cdp-proxy-action-speed.test.ts).
  expect(ACTION_SPEED_ENV).toBe('PT_BROWSER_ACTION_SPEED');
  const proxy = require('node:fs').readFileSync(require('node:path').join(import.meta.dir, 'guest/cdp-proxy.cjs'), 'utf8') as string;
  expect(proxy).toContain(`process.env.${ACTION_SPEED_ENV} === '1'`);
});
