// Host pools — the pure rules (src/hostPools.ts) and the two non-scheduler
// gates that read them: the cross-pool migration refusal (migration.ts) and the
// per-org pool grant (config.ts). The scheduler's behaviour against a real
// fleet is in scheduler.pools.int.test.ts; the routes in
// api/sandboxes.pool.int.test.ts.

import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GENERAL_POOL, isDedicatedPool, normalizePool, poolFallbackSchema, poolNameSchema,
  poolPlacementOf, poolTiers,
} from './hostPools';
import { migrationCompatReason } from './migration';
import { defaultPoolFrom, grantedPoolsFrom } from './config';

describe('pool request rules', () => {
  test("'general', '', null and undefined all mean the general fleet", () => {
    for (const v of [null, undefined, '', ' ', 'general', 'GENERAL']) expect(normalizePool(v as any)).toBeNull();
    expect(normalizePool('Fast')).toBe('fast');
  });

  test('tiers: a pool then general by default; strict stays in the pool; no pool is general ONLY', () => {
    expect(poolTiers({})).toEqual([GENERAL_POOL]);
    expect(poolTiers({ pool: null, poolFallback: 'none' })).toEqual([GENERAL_POOL]);
    expect(poolTiers({ pool: 'fast' })).toEqual(['fast', GENERAL_POOL]);
    expect(poolTiers({ pool: 'fast', poolFallback: 'any' })).toEqual(['fast', GENERAL_POOL]);
    expect(poolTiers({ pool: 'fast', poolFallback: 'none' })).toEqual(['fast']);
    expect(poolTiers({ pool: 'general', poolFallback: 'none' })).toEqual([GENERAL_POOL]);
  });

  test('a stored row maps back to the same request (drizzle or raw SQL shape)', () => {
    expect(poolPlacementOf({ pool: 'fast', poolFallback: 'none' })).toEqual({ pool: 'fast', poolFallback: 'none' });
    expect(poolPlacementOf({ pool: 'fast', pool_fallback: 'none' })).toEqual({ pool: 'fast', poolFallback: 'none' });
    expect(poolPlacementOf({ pool: 'fast', poolFallback: null })).toEqual({ pool: 'fast', poolFallback: 'any' });
    expect(poolPlacementOf({ pool: null })).toEqual({ pool: null, poolFallback: 'any' });
    expect(poolPlacementOf(undefined)).toEqual({ pool: null, poolFallback: 'any' });
  });

  test('a sandbox still in a warm pool is re-placed off GPU hosts; a claimed or ordinary one is not', () => {
    expect(poolPlacementOf({ pool: null, metadata: { pool: true, pool_key: 'k' } })).toEqual({ pool: null, poolFallback: 'any', excludeGpuHosts: true });
    expect(poolPlacementOf({ pool: null, metadata: { keep: 1 } })).toEqual({ pool: null, poolFallback: 'any' });
    expect(poolPlacementOf({ pool: null, metadata: { pool: 'true' } })).toEqual({ pool: null, poolFallback: 'any' });
  });

  test('every pool but general is dedicated', () => {
    expect(isDedicatedPool('general')).toBe(false);
    expect(isDedicatedPool(null)).toBe(false);
    expect(isDedicatedPool('')).toBe(false);
    expect(isDedicatedPool('fast')).toBe(true);
  });

  test('pool names are short lowercase slugs; fallback is any|none', () => {
    expect(poolNameSchema.parse('Fast-9950X')).toBe('fast-9950x');
    for (const bad of ['', '-fast', 'has space', 'a'.repeat(33), 'fast_pool', 'ünicode']) {
      expect(poolNameSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(poolFallbackSchema.safeParse('any').success).toBe(true);
    expect(poolFallbackSchema.safeParse('none').success).toBe(true);
    expect(poolFallbackSchema.safeParse('general').success).toBe(false);
  });
});

describe('per-org pool grant (limits.org_overrides[org].pools)', () => {
  test('only listed pools are granted; absent or malformed is no grant', () => {
    const map = { org_a: { pools: ['fast', 'GPU'] }, org_b: { pools: 'fast' }, org_c: {} };
    expect(grantedPoolsFrom(map, 'org_a')).toEqual(['fast', 'gpu']);
    expect(grantedPoolsFrom(map, 'org_b')).toEqual([]);
    expect(grantedPoolsFrom(map, 'org_c')).toEqual([]);
    expect(grantedPoolsFrom(map, 'org_x')).toEqual([]);
    expect(grantedPoolsFrom(null, 'org_a')).toEqual([]);
    expect(grantedPoolsFrom(map, null)).toEqual([]);
  });

  test("an org's default pool counts only when it is also granted; 'general' or absent is none", () => {
    const map = {
      org_a: { pools: ['fast'], defaultPool: 'FAST' },
      org_b: { defaultPool: 'fast' },                       // no grant: ignored
      org_c: { pools: ['fast'], defaultPool: 'gpu' },       // another pool than the grant
      org_d: { pools: ['fast'], defaultPool: 'general' },
      org_e: { pools: ['fast'], defaultPool: 7 },
      org_f: { pools: ['fast'] },
    };
    expect(defaultPoolFrom(map, 'org_a')).toBe('fast');
    for (const o of ['org_b', 'org_c', 'org_d', 'org_e', 'org_f', 'org_x']) expect(defaultPoolFrom(map, o), o).toBeNull();
    expect(defaultPoolFrom(null, 'org_a')).toBeNull();
    expect(defaultPoolFrom(map, null)).toBeNull();
  });
});

describe('drain / rebalance / operator migrate stay inside a pool', () => {
  const h = (id: string, pool?: string | null) => ({ id, family: 'amd-zen5-eu-west', region: 'eu-west', metadata: {}, pool });

  test('same pool is compatible; general and an absent pool are the same pool', () => {
    expect(migrationCompatReason(h('a', 'fast'), h('b', 'fast'))).toBeNull();
    expect(migrationCompatReason(h('a', 'general'), h('b', undefined))).toBeNull();
    expect(migrationCompatReason(h('a', null), h('b', ''))).toBeNull();
  });

  test('cross-pool is refused in both directions, naming both pools', () => {
    const out = migrationCompatReason(h('a', 'general'), h('b', 'fast'));
    expect(out).toContain("cross-pool migration refused");
    expect(out).toContain("'general'");
    expect(out).toContain("'fast'");
    expect(migrationCompatReason(h('a', 'fast'), h('b', 'general'))).toContain('cross-pool');
  });

  test('the microarch refusal still wins when both differ (it is the harder failure)', () => {
    const out = migrationCompatReason(
      { ...h('a', 'general'), family: 'intel-haswell-eu-west' }, h('b', 'fast'));
    expect(out).toContain('cross-microarch');
  });
});

// Source guards: the two placement paths that bypass schedule() must keep their
// pool fence, or a general box can be resumed / rebalanced onto a fast host.
describe('source guards', () => {
  const SBX = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const REC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const SCHED = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');

  test('the scheduler fences the candidate select, the allocating UPDATE and the set-wise apply\'s host gates', () => {
    // The third is reservationSetwise's `gate` (flags.create_reserve_setwise): the same WHERE terms as the UPDATE.
    expect((SCHED.match(/AND \$\{hosts\.pool\} = \$\{pool\}/g) ?? []).length).toBe(3);
  });

  test('the replica-aware resume picker filters on the same pool tiers', () => {
    expect(SBX).toMatch(/AND h\.pool = ANY\(ARRAY\[\$\{sqlExpr\.join\(poolTiers\(poolPlacementOf\(sbx\)\)/);
  });

  test('rebalance only levels the general fleet', () => {
    expect(REC).toMatch(/AND h\.pool = 'general'\n\s*AND \$\{regionScope\(sql`h\.region`\)\}`\) as any\[\];\n\n\s*const plan = planRebalance\(/);
  });

  test('every reconciler relocation passes the sandbox pool request to schedule()', () => {
    const calls = REC.match(/await schedule\(\{/g) ?? [];
    const pooled = REC.match(/await schedule\(\{\n(?:\s*\/\/[^\n]*\n)*\s*\.\.\.\(await poolPlacementForSandbox\(/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    expect(pooled.length).toBe(calls.length);
  });
});
