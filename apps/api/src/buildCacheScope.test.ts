// buildCacheScope names the directory a build's cache mounts live in on the
// build host (buildCacheScope.ts, host-agent build_cache.go). It must be the
// same for every build of one org, differ between orgs, look like what the host
// accepts, and never carry the org id itself.

import { test, expect } from 'bun:test';
import { buildCacheScope } from './buildCacheScope';

test('pinned: the first 16 hex chars of sha256("pt-build-cache:" + org)', () => {
  // Computed outside this code (python3 hashlib), so a change to the formula,
  // which would cold-start every org's cache on every host, fails here first.
  expect(buildCacheScope('org_test')).toBe('1031ca1a893a9f54');
  expect(buildCacheScope('org_other')).toBe('e0e8e0b1c1484950');
  expect(buildCacheScope(null)).toBe('92fe7da7682f5e1a');
});

test('a global template (org_id null or absent) has the one "global" scope', () => {
  expect(buildCacheScope(undefined)).toBe(buildCacheScope(null));
  expect(buildCacheScope(null)).toBe(buildCacheScope('global'));
});

test('same org same scope, different orgs different scopes', () => {
  expect(buildCacheScope('org_01JA')).toBe(buildCacheScope('org_01JA'));
  const orgs = Array.from({ length: 500 }, (_, i) => `org_${i}`);
  expect(new Set(orgs.map(buildCacheScope)).size).toBe(orgs.length);
  expect(buildCacheScope('org_test')).not.toBe(buildCacheScope(null));
});

test('the shape the host accepts, and nothing of the org id in it', () => {
  for (const org of ['org_test', 'ORG_UPPER_01JABCDEF', null, '', 'x'.repeat(200)]) {
    const s = buildCacheScope(org);
    expect(s).toMatch(/^[a-f0-9]{16}$/);
    if (org) expect(s.includes(org.toLowerCase())).toBe(false);
  }
});
