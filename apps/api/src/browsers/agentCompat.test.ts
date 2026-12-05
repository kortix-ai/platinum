// Agent-client compatibility for a browser's CDP clients (flags.browser_agent_compat, config.ts browserAgentCompatEnabled):
// off by default, on for one org through its override, the override a boolean and nothing else and
// patchable from the Admin UI. The guest side (the proxy putting a page in front) is
// guest/cdp-proxy.input-focus.test.ts and its e2e.

import { afterEach, expect, test } from 'bun:test';
import { K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, __setConfigValueForTest, browserAgentCompatEnabled, configValidationError } from '../config';
import { AGENT_COMPAT_ENV } from './image';

const FLAG = 'flags.browser_agent_compat';
afterEach(() => { __setConfigValueForTest(FLAG, undefined); __setConfigValueForTest(K.ORG_OVERRIDES, undefined); });

test('off by default: a registered boolean flag, default false', () => {
  expect(REGISTRY[FLAG]).toMatchObject({ type: 'boolean', default: false });
  expect(browserAgentCompatEnabled('org_a')).toBe(false);
  expect(browserAgentCompatEnabled(null)).toBe(false);
});

test("one org's override wins over the flag either way; any other value reads as the flag", () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_kortix: { browserAgentCompat: true }, org_off: { browserAgentCompat: false } });
  expect(browserAgentCompatEnabled('org_kortix')).toBe(true);
  expect(browserAgentCompatEnabled('org_other')).toBe(false);
  __setConfigValueForTest(FLAG, true);
  expect(browserAgentCompatEnabled('org_other')).toBe(true);
  expect(browserAgentCompatEnabled('org_off')).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_kortix: { tier: 'pro' } });
  expect(browserAgentCompatEnabled('org_kortix')).toBe(true);
});

test('the override is a boolean and nothing else, and patchable', () => {
  expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserAgentCompat: true } })).toBeNull();
  for (const v of [1, 'true', null, {}]) {
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserAgentCompat: v } })).toContain('browserAgentCompat must be a boolean');
  }
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserAgentCompat')).toBe(true);
});

test('the env the create sets is a PT_BROWSER_ name, so a restored guest exports it before its proxy starts', () => {
  expect(AGENT_COMPAT_ENV).toBe('PT_BROWSER_AGENT_COMPAT');
});
