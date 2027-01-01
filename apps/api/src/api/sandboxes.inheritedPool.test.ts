// What a copy (fork, clone) of a sandbox asks for (inheritedPoolFrom): its source's pool while the org may still
// use it; else nothing, so a grant (or an org default, orgDefaultPool) taken away never turns a copy into a 403.
import { describe, expect, test } from 'bun:test';
import { inheritedPoolFrom } from './sandboxes';

describe('inheritedPoolFrom', () => {
  const granted = { org_a: { pools: ['fast'], defaultPool: 'fast' } };
  test('a source in a pool the org may use: the same pool and fallback', () => {
    expect(inheritedPoolFrom(granted, { orgId: 'org_a', pool: 'fast', poolFallback: 'none' })).toEqual({ pool: 'fast', pool_fallback: 'none' });
    expect(inheritedPoolFrom(granted, { orgId: 'org_a', pool: 'fast', poolFallback: null })).toEqual({ pool: 'fast', pool_fallback: 'any' });
  });
  test('a pool whose grant is gone, or no pool: nothing asked (the create names no pool)', () => {
    expect(inheritedPoolFrom({ org_a: {} }, { orgId: 'org_a', pool: 'fast', poolFallback: 'any' })).toEqual({});
    expect(inheritedPoolFrom({}, { orgId: 'org_a', pool: 'fast' })).toEqual({});
    expect(inheritedPoolFrom(granted, { orgId: 'org_b', pool: 'fast' })).toEqual({});
    expect(inheritedPoolFrom(granted, { orgId: 'org_a', pool: null })).toEqual({});
  });
});
