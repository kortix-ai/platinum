// Pure-function tests for the automatic tier-upgrade engine — no DB. Covers
// pickTier's qualification/ranking rules against the shipped default ladder
// (free < t1 < t2 < t3 < t4) plus deliberately adversarial custom ladders, and
// readLadder's defensive parsing of a malformed billing.tier_ladder value.
//
// readLadder() reads billing.tier_ladder through cfgJson(), which is backed by
// config.ts's in-memory cache — there is no seam to hand it a raw value
// directly. To exercise its malformed-input tolerance without a real Postgres,
// this file mocks './db/client' (the same technique as retention.clamp.test.ts /
// orgLimits.caps.test.ts / orgSpecLimits.caps.test.ts) so loadConfig() can be
// driven from an in-memory row list instead of a database. That is why the
// module under test is imported dynamically, AFTER the mock is registered: a
// static top-level import would resolve './db/client' before mock.module runs.
//
// Run: `bun test src/tierUpgrade.test.ts`

import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';
import type { Rung, Signals } from './tierUpgrade';

// Mutable seed of app_config rows that loadConfig() will read. No Postgres.
let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { pickTier, readLadder, limitsForTier, getTierStatus } = await import('./tierUpgrade');
const { loadConfig, K } = await import('./config');

// Reseed the config cache from cfgRows for the current case.
async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

beforeAll(async () => { await seed([]); });
// CRITICAL: reset the SHARED config cache back to defaults after this file — bun runs
// the whole unit suite in ONE process, and limits.tiers/limits.org_overrides/
// flags.tier_auto_upgrade are read by config.ts's other resolvers too (see
// orgSpecLimits.caps.test.ts's identical note).
afterAll(async () => { await seed([]); });

// ── signals helper ──────────────────────────────────────────────────────────

const sig = (overrides: Partial<Signals> = {}): Signals => ({
  emailVerified: false,
  hasCard: false,
  cashCumCents: 0,
  cashRolling30dCents: 0,
  ownerUserId: null,
  ...overrides,
});

// ── pickTier: matrix over the SHIPPED DEFAULT ladder ────────────────────────
// free(rank0, requires:{}) < t1(rank1, email) < t2(rank2, email+card+$25
// cumulative) < t3(rank3, $500 cumulative) < t4(rank4, $2000 rolling30d).
// Sourced live via readLadder() (cache empty ⇒ the REGISTRY default) rather
// than re-typed by hand, so this matrix fails loudly if the shipped default
// ever drifts out from under it.

describe('pickTier: the default ladder', () => {
  const LADDER = readLadder();

  test('sanity: the default ladder really is the 5 rungs this matrix assumes', () => {
    expect(LADDER.map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
    expect(LADDER.map((r) => r.rank)).toEqual([0, 1, 2, 3, 4]);
  });

  test('no signals at all → free', () => {
    expect(pickTier(LADDER, sig())?.tier).toBe('free');
  });

  test('email verified only → t1', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true }))?.tier).toBe('t1');
  });

  test('email + card but $0 paid → stays t1 (card alone is not enough)', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true, hasCard: true }))?.tier).toBe('t1');
  });

  test('email + card + $25 cumulative → t2', () => {
    expect(pickTier(LADDER, sig({ emailVerified: true, hasCard: true, cashCumCents: 2500 }))?.tier).toBe('t2');
  });

  test('t2 boundary: $24.99 stays t1, exactly $25.00 reaches t2', () => {
    const base = { emailVerified: true, hasCard: true };
    expect(pickTier(LADDER, sig({ ...base, cashCumCents: 2499 }))?.tier).toBe('t1');
    expect(pickTier(LADDER, sig({ ...base, cashCumCents: 2500 }))?.tier).toBe('t2');
  });

  test('$500 cumulative alone (no email, no card) → t3 — t3 carries no email/card requirement', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 50_000 }))?.tier).toBe('t3');
  });

  test('$2000 cumulative but NOT within the rolling 30d window → stays t3 (t4 needs rolling)', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 0 }))?.tier).toBe('t3');
  });

  test('t4 boundary: $1999.99 rolling stays t3, exactly $2000.00 rolling reaches t4', () => {
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 199_999 }))?.tier).toBe('t3');
    expect(pickTier(LADDER, sig({ cashCumCents: 200_000, cashRolling30dCents: 200_000 }))?.tier).toBe('t4');
  });

  test('always the HIGHEST qualifying rung: an org meeting every rung still lands on t4, any array order', () => {
    const maxedOut = sig({ emailVerified: true, hasCard: true, cashCumCents: 1_000_000, cashRolling30dCents: 1_000_000 });
    expect(pickTier(LADDER, maxedOut)?.tier).toBe('t4');
    // Order must not matter — pickTier tracks the max rank seen, not the
    // first or last match in iteration order.
    expect(pickTier([...LADDER].reverse(), maxedOut)?.tier).toBe('t4');
    expect(pickTier([LADDER[2], LADDER[0], LADDER[4], LADDER[1], LADDER[3]], maxedOut)?.tier).toBe('t4');
  });

  test('empty ladder → null (never invents a tier)', () => {
    expect(pickTier([], sig({ emailVerified: true, hasCard: true, cashCumCents: 1_000_000 }))).toBeNull();
  });
});

// ── pickTier: hand-built ladders (edge cases the default ladder can't reach) ─

describe('pickTier: custom ladders', () => {
  test('a rung whose requirement is unmet never qualifies — returns null, not the "closest" rung', () => {
    const ladder: Rung[] = [{ tier: 'x', rank: 1, requires: { savedCard: true } }];
    expect(pickTier(ladder, sig({ hasCard: false }))).toBeNull();
    expect(pickTier(ladder, sig({ hasCard: true }))?.tier).toBe('x');
  });

  test('rank decides "highest", not array position or tier name', () => {
    const ladder: Rung[] = [
      { tier: 'named-high-but-ranked-low', rank: 1, requires: {} },
      { tier: 'named-low-but-ranked-high', rank: 99, requires: {} },
    ];
    expect(pickTier(ladder, sig())?.tier).toBe('named-low-but-ranked-high');
  });

  test('a negative rank is a valid floor', () => {
    const ladder: Rung[] = [{ tier: 'sub-free', rank: -5, requires: {} }];
    expect(pickTier(ladder, sig())?.tier).toBe('sub-free');
  });

  test('requires.window omitted defaults to cumulative (matches readLadder\'s own defensive fill)', () => {
    const ladder: Rung[] = [{ tier: 'x', rank: 1, requires: { cashPaidCents: 1000 } }]; // no window key
    expect(pickTier(ladder, sig({ cashCumCents: 1000, cashRolling30dCents: 0 }))?.tier).toBe('x');
    expect(pickTier(ladder, sig({ cashCumCents: 999, cashRolling30dCents: 999_999 }))).toBeNull(); // rolling is ignored
  });

  test('tie on rank: the FIRST rung in array order to satisfy it wins (no re-pick on an equal rank)', () => {
    const ladder: Rung[] = [
      { tier: 'first', rank: 5, requires: {} },
      { tier: 'second', rank: 5, requires: {} },
    ];
    expect(pickTier(ladder, sig())?.tier).toBe('first');
    expect(pickTier([...ladder].reverse(), sig())?.tier).toBe('second');
  });

  test('requires:{} (a free-style rung) always qualifies, regardless of signals', () => {
    const ladder: Rung[] = [{ tier: 'anyone', rank: 0, requires: {} }];
    expect(pickTier(ladder, sig())?.tier).toBe('anyone');
    expect(pickTier(ladder, sig({ emailVerified: true, hasCard: true, cashCumCents: 999_999 }))?.tier).toBe('anyone');
  });
});

// ── readLadder: defensive parsing of billing.tier_ladder ────────────────────

describe('readLadder', () => {
  test('cache empty (no config row) → the REGISTRY default: 5 rungs, strictly sorted by rank', async () => {
    await seed([]);
    const ladder = readLadder();
    expect(ladder.map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
    for (let i = 1; i < ladder.length; i++) expect(ladder[i].rank).toBeGreaterThan(ladder[i - 1].rank);
  });

  // NOTE: config.ts now ships a dedicated REGISTRY validator for this key
  // (validateTierLadder), run by loadConfig() on every load — not just on
  // write. It fails CLOSED on the whole array (any one malformed rung rejects
  // the lot; the row is ignored and the code default is used), so a malformed
  // value never reaches the cache at all. readLadder()'s own per-rung
  // defensive parsing below is therefore a second line of defense — belt and
  // suspenders behind config.ts's own fail-safe — rather than the only guard,
  // as it was before validateTierLadder existed. These tests assert what
  // readLadder() actually sees today: either a validator-approved array, or
  // the untouched default.

  test('a non-array JSON value (an operator typo: {} instead of []) is rejected by validateTierLadder at config-load — readLadder() falls back to the default ladder', async () => {
    await seed([{ key: K.TIER_LADDER, value: {} }]);
    expect(readLadder().map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
  });

  test('an explicit empty array → [] (a trivially valid ladder — zero rungs, zero violations)', async () => {
    await seed([{ key: K.TIER_LADDER, value: [] }]);
    expect(readLadder()).toEqual([]);
  });

  test('a rung that legitimately omits `requires` is defensively filled with all-false/zero/cumulative defaults', async () => {
    // validateTierLadder only inspects `requires` when the key is PRESENT, so a
    // rung that omits it entirely (or omits individual fields inside it) is a
    // validator-approved shape — this is the coercion readLadder() still
    // performs on every real load.
    await seed([{
      key: K.TIER_LADDER,
      value: [
        { tier: 'free', rank: 0 },                                    // requires omitted entirely
        { tier: 'paid', rank: 1, requires: { cashPaidCents: 1000 } },  // window omitted → defaults cumulative
      ],
    }]);
    const ladder = readLadder();
    expect(ladder.map((r) => r.tier)).toEqual(['free', 'paid']);
    expect(ladder[0].requires).toEqual({ emailVerified: false, savedCard: false, cashPaidCents: 0, window: 'cumulative' });
    expect(ladder[1].requires).toEqual({ emailVerified: false, savedCard: false, cashPaidCents: 1000, window: 'cumulative' });
  });

  const TAINTED = [
    { tier: 'good', rank: 5, requires: { emailVerified: true } },
    { tier: 'bad-rank', rank: 'oops' },  // one non-numeric rank...
  ];

  test('one malformed rung invalidates the WHOLE array (fail-closed) — never a partial/garbage ladder', async () => {
    // WHOLESALE REJECTION is the property. validateTierLadder rejects the array
    // rather than dropping just the bad rung, so 'good' is lost too — a ladder
    // assembled from the rungs that happened to parse is not a ladder anybody
    // wrote.
    //
    // From a cache with no previously loaded ladder there is nothing to keep, so
    // the code default stands.
    await seed([]);
    await seed([{ key: K.TIER_LADDER, value: TAINTED }]);
    expect(readLadder().map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
  });

  test('a malformed row does not revert a ladder that was already in force', async () => {
    // WHAT CHANGED, and why. loadConfig used to drop a rejected row and apply
    // the SHIPPED DEFAULT. For this key that is the wrong direction: an operator
    // who deliberately shortened the ladder — to stop auto-granting tiers — had
    // a later bad edit silently restore the full five-rung default and resume
    // granting. A refused row must change nothing, so the ladder already in
    // force stays in force.
    //
    // The fail-closed property is untouched: the malformed rung never reaches
    // readLadder() by either route, and the ladder is always one somebody wrote
    // in full.
    await seed([]);
    await seed([{ key: K.TIER_LADDER, value: [{ tier: 'free', rank: 0 }, { tier: 'paid', rank: 1 }] }]);
    expect(readLadder().map((r) => r.tier)).toEqual(['free', 'paid']);

    await seed([{ key: K.TIER_LADDER, value: TAINTED }]);
    const after = readLadder().map((r) => r.tier);
    expect(after).toEqual(['free', 'paid']);
    expect(after).not.toContain('bad-rank');
    expect(after).not.toContain('good');
  });

  test('a value that makes the validator itself throw is rejected, never propagates, never a partial/garbage ladder', async () => {
    // A hostile shape that throws when read (well past what real jsonb could
    // round-trip). configValidationError's own try/catch around the validator
    // call catches this — proving the fail-safe holds even when the validator
    // itself misbehaves, not just when it returns a normal rejection.
    // Cleared first: with nothing previously loaded there is nothing to keep, so
    // the code default is what stands. (The "already in force" half of this
    // policy has its own case above.)
    await seed([]);
    await seed([{ key: K.TIER_LADDER, value: [{ tier: 'x', get rank() { throw new Error('boom'); } }] }]);
    expect(readLadder().map((r) => r.tier)).toEqual(['free', 't1', 't2', 't3', 't4']);
  });
});

// ── limitsForTier: the resource bundle a RUNG advertises (new, additive) ────
// Reads limits.tiers[tier] with the SAME per-field fallback as orgPoolLimits /
// orgSpecLimits / orgLimits (see orgSpecLimits.caps.test.ts for the resolver-side
// numbers this mirrors), but deliberately WITHOUT an org-override layer — it
// describes what the PLAN grants, not a specific org's effective limits. Global
// REGISTRY defaults exercised here: maxCpu=2, maxRamMb=2048, maxDiskGb=10,
// maxTotalCpu=32, maxTotalRamMb=65536, maxTotalDiskGb=320, inflight=10, templates=10.

describe('limitsForTier', () => {
  test('a tier absent from limits.tiers → the all-default bundle (never thrown, never NaN, never omitted)', async () => {
    await seed([]);
    expect(limitsForTier('nonexistent-tier')).toEqual({
      poolCpu: 32, poolRamMb: 65536, poolDiskGb: 320,
      maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10,
      inflight: 10, templates: 10,
    });
  });

  test('a tier defined in limits.tiers → its bundle is reflected; fields it omits fall through to default', async () => {
    await seed([{
      key: K.TIERS,
      value: { pro: { maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 128, maxTotalRamMb: 262144, inflight: 50, templates: 50 } },
    }]);
    expect(limitsForTier('pro')).toEqual({
      poolCpu: 128, poolRamMb: 262144, poolDiskGb: 320,   // poolDiskGb unset on the tier → default
      maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50,
      inflight: 50, templates: 50,
    });
  });

  test('pool 0 survives as UNLIMITED — not replaced by the default (0 is authoritative for pool fields only)', async () => {
    await seed([{ key: K.TIERS, value: { enterprise: { maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0 } } }]);
    const lim = limitsForTier('enterprise');
    expect(lim.poolCpu).toBe(0);
    expect(lim.poolRamMb).toBe(0);
    expect(lim.poolDiskGb).toBe(0);
    // the spec/count fields are untouched by the tier entry → still default
    expect(lim.maxCpu).toBe(2);
    expect(lim.inflight).toBe(10);
  });

  test('spec/count 0 does NOT survive — unlike pool fields, 0 means "unset" here and falls back to default', async () => {
    await seed([{ key: K.TIERS, value: { odd: { maxCpu: 0, maxRamMb: 0, inflight: 0, templates: 0 } } }]);
    expect(limitsForTier('odd')).toEqual({
      poolCpu: 32, poolRamMb: 65536, poolDiskGb: 320,
      maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10,
      inflight: 10, templates: 10,
    });
  });

  test('a malformed limits.tiers (wrong type entirely) degrades to the all-default bundle, never throws', async () => {
    await seed([{ key: K.TIERS, value: 'not-an-object' as any }]);
    expect(limitsForTier('anything')).toEqual({
      poolCpu: 32, poolRamMb: 65536, poolDiskGb: 320,
      maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10,
      inflight: 10, templates: 10,
    });
  });

  test("a tier entry that is itself the wrong type (e.g. a string) is ignored, not indexed into", async () => {
    await seed([{ key: K.TIERS, value: { weird: 'oops' } }]);
    expect(limitsForTier('weird').maxCpu).toBe(2);
  });
});

// ── getTierStatus: the untouched early-return shapes (flag-off / non-managed) ──
// Both paths return BEFORE any DB read (effectiveTier/limitsOf are config-cache-only:
// no `ladder` key at all is ever built), so they run fine under this file's
// DB-mocked harness and prove the new `limits`-on-rung field cannot leak in where
// no ladder exists — zero change to what these responses looked like before.

describe('getTierStatus: unchanged when the flag is off or the org is not managed', () => {
  test('flag off (default) → no ladder, no signals, no next — plan limits only', async () => {
    await seed([]);   // flags.tier_auto_upgrade defaults to false
    const status = await getTierStatus('org_flag_off_test');
    expect(status.enabled).toBe(false);
    expect(status.managed).toBe(true);
    expect(status.currentTier).toBe('free');
    expect(status.limits).toEqual({
      poolCpu: 32, poolRamMb: 65536, poolDiskGb: 320,
      maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10,
      inflight: 10, templates: 10,
    });
    expect('ladder' in status).toBe(false);
    expect('next' in status).toBe(false);
    expect('signals' in status).toBe(false);
    expect(Object.keys(status).sort()).toEqual(['currentTier', 'enabled', 'limits', 'managed']);
  });

  test('a manual override expressing a tier → managed:false, its own tier, no ladder (even with the flag on)', async () => {
    const ORG = 'org_manual_override_test';
    await seed([
      { key: K.TIER_AUTO_UPGRADE, value: true },
      { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 'enterprise' } } },
    ]);
    const status = await getTierStatus(ORG);
    expect(status.enabled).toBe(true);
    expect(status.managed).toBe(false);
    expect(status.currentTier).toBe('enterprise');
    expect('ladder' in status).toBe(false);
    expect('next' in status).toBe(false);
    expect('signals' in status).toBe(false);
    expect(Object.keys(status).sort()).toEqual(['currentTier', 'enabled', 'limits', 'managed']);
  });
});
