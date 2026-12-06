// flags.exec_long_stream and limits.org_overrides[org].execLongStream
// (config.ts execLongStreamEnabled): long commands over one /exec, per org, off
// by default. The route reads only this resolver (api/sandboxes.ts); its effect
// on a call is pinned in src/api/exec-stream.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, __setConfigValueForTest, configValidationError, execLongStreamEnabled } from './config';

const ORG = 'org_long_1';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.EXEC_LONG_STREAM, undefined);
});

describe('execLongStreamEnabled', () => {
  test('off by default', () => {
    expect(REGISTRY[K.EXEC_LONG_STREAM]).toMatchObject({ type: 'boolean', default: false, category: 'flags' });
    expect(execLongStreamEnabled(ORG)).toBe(false);
  });

  test('the global flag turns it on for every org', () => {
    __setConfigValueForTest(K.EXEC_LONG_STREAM, true);
    expect(execLongStreamEnabled(ORG)).toBe(true);
    expect(execLongStreamEnabled('org_other')).toBe(true);
  });

  test("an org's true turns it on for that org only while the flag is off", () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { execLongStream: true } });
    expect(execLongStreamEnabled(ORG)).toBe(true);
    expect(execLongStreamEnabled('org_other')).toBe(false);
  });

  test("an org's false turns it off for that org while the flag is on", () => {
    __setConfigValueForTest(K.EXEC_LONG_STREAM, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { execLongStream: false } });
    expect(execLongStreamEnabled(ORG)).toBe(false);
    expect(execLongStreamEnabled('org_other')).toBe(true);
  });

  test('an org entry without the field follows the flag', () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { tier: 'pro' } });
    expect(execLongStreamEnabled(ORG)).toBe(false);
    __setConfigValueForTest(K.EXEC_LONG_STREAM, true);
    expect(execLongStreamEnabled(ORG)).toBe(true);
  });

  test('no org (a cross-org operator token) is never on', () => {
    __setConfigValueForTest(K.EXEC_LONG_STREAM, true);
    expect(execLongStreamEnabled(null)).toBe(false);
    expect(execLongStreamEnabled(undefined)).toBe(false);
    expect(execLongStreamEnabled('')).toBe(false);
  });
});

describe('limits.org_overrides[org].execLongStream', () => {
  // A number or a string would read as "no override" and look applied.
  test('is a boolean and nothing else', () => {
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { [ORG]: { execLongStream: true } })).toBeNull();
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { [ORG]: { execLongStream: false, tier: 'pro' } })).toBeNull();
    for (const bad of [1, 0, 'true', null, {}, []]) {
      expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { [ORG]: { execLongStream: bad } }))
        .toContain('execLongStream must be a boolean');
    }
  });

  test('is patchable, so the admin PATCH /internal/admin/org-overrides/:orgId can set it', () => {
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('execLongStream')).toBe(true);
  });
});
