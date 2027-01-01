// Who reads the files guard's row from the exec row cache (api/sandboxes.ts loadRunning):
// flags.files_fast_path, off by default, and limits.org_overrides[org].filesFastPath, true or
// false for one org either way. Also the opt-in Server-Timing breakdown (filesTiming.ts).
//
// Run: cd apps/api && bun test ./src/filesFastPathFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, filesFastPathEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';
import { filesMark, filesOpDesc, filesTimingStart, filesTimingValue, FILES_TIMING_HEADER } from './filesTiming';

afterEach(() => {
  __setConfigValueForTest(K.FILES_FAST_PATH, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.FILES_FAST_PATH]?.default).toBe(false);
  expect(filesFastPathEnabled('org_a')).toBe(false);
  expect(filesFastPathEnabled(null)).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { filesFastPath: true }, org_b: { filesFastPath: false } });
  expect(filesFastPathEnabled('org_a')).toBe(true);
  expect(filesFastPathEnabled('org_b')).toBe(false);
  expect(filesFastPathEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.FILES_FAST_PATH, true);
  expect(filesFastPathEnabled('org_a')).toBe(true);
  expect(filesFastPathEnabled('org_b')).toBe(false);
  expect(filesFastPathEnabled('org_c')).toBe(true);
  // A caller with no org (a bare admin token) never takes it.
  expect(filesFastPathEnabled(undefined)).toBe(false);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('filesFastPath')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { filesFastPath: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { filesFastPath: 'yes' } })).toContain('filesFastPath must be a boolean');
});

/** The slice of a Hono context filesTiming reads and writes. */
function ctx(header?: string) {
  const vars = new Map<string, unknown>();
  return {
    req: { header: (name: string) => (name === FILES_TIMING_HEADER ? header : undefined) },
    set: (k: string, v: unknown) => { vars.set(k, v); },
    get: (k: string) => vars.get(k),
  };
}

test('a request that did not ask records nothing and gets no Server-Timing', () => {
  for (const asked of [undefined, '0', 'true']) {
    const c = ctx(asked);
    filesTimingStart(c, 0);
    filesMark(c, 'mw');
    filesOpDesc(c, 'route-hit');
    expect(filesTimingValue(c, 10)).toBeNull();
  }
});

test('a request that asked gets each phase in order, the last ending at the answer', () => {
  const c = ctx('1');
  const t0 = performance.now();
  filesTimingStart(c, t0);
  // Nothing reached a files handler: no header.
  expect(filesTimingValue(c, t0 + 1)).toBeNull();
  filesMark(c, 'mw');
  filesMark(c, 'row', 'prefetch');
  filesOpDesc(c, 'route-miss');
  const v = filesTimingValue(c, performance.now() + 5)!;
  expect(v).toMatch(/^mw;dur=\d+\.\d, row;dur=\d+\.\d;desc=prefetch, op;dur=\d+\.\d;desc=route-miss$/);
  const op = Number(/op;dur=([\d.]+)/.exec(v)![1]);
  expect(op).toBeGreaterThanOrEqual(5);
});
