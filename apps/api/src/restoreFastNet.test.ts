// Skipping the in-guest shell MAC stamp on a restore is an org setting, off by
// default (owner, 2026-12-05: no default behaviour change). The org's own
// restoreFastNet wins over flags.restore_fast_net both ways. The create path
// adds `fastNet: true` to the restore_clone payload only when it resolves on,
// so every other restore's payload is byte-for-byte what it was.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, restoreFastNetEnabled, validateOrgOverrides } from './config';

test('off by default; the org setting wins over the flag both ways; no org is off', () => {
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('flags.restore_fast_net', undefined);
  expect(restoreFastNetEnabled('org_x')).toBe(false);
  expect(restoreFastNetEnabled(null)).toBe(false);
  __setConfigValueForTest('limits.org_overrides', { on: { restoreFastNet: true }, off: { restoreFastNet: false } });
  __setConfigValueForTest('flags.restore_fast_net', false);
  expect(restoreFastNetEnabled('on')).toBe(true);
  expect(restoreFastNetEnabled('other')).toBe(false);
  __setConfigValueForTest('flags.restore_fast_net', true);
  expect(restoreFastNetEnabled('off')).toBe(false);
  expect(restoreFastNetEnabled('other')).toBe(true);
  __setConfigValueForTest('flags.restore_fast_net', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the override field is a boolean', () => {
  expect(validateOrgOverrides({ org_x: { restoreFastNet: true } })).toBeNull();
  expect(validateOrgOverrides({ org_x: { restoreFastNet: 'yes' } })).toContain('restoreFastNet');
});

test('the restore_clone payload carries fastNet only when the resolver says so', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...(restoreFastNetEnabled(auth.orgId) ? { fastNet: true } : {}),');
  expect(src.match(/fastNet/g)?.length).toBe(1);
});
