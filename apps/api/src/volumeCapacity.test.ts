// The capacity policy, without a database.
//
// Everything here is decided from configuration alone: what the maximum is,
// where it came from, and whether a particular request is admitted. The
// integration suite (volumeCapacity.int.test.ts) proves the same rules survive
// the real admission transactions and a real concurrent race.

import { beforeEach, describe, expect, mock, test } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { K, loadConfig, effectiveVolumeCapacityLimits, VOLUME_CAPACITY_HARD_CEILINGS, validateOrgOverrides, validateTiers } =
  await import('./config');
const {
  VOLUME_CAPACITY_GIB_BYTES,
  VolumeCapacityLimitError,
  assertVolumeCapacityWithinMax,
  volumeCapacityBytes,
  volumeCapacityLimitResponse,
} = await import('./volumeCapacity');

const ORG = 'org_capacity_test';
const OTHER = 'org_capacity_other';

async function seed(rows: Array<{ key: string; value: unknown }> = []) {
  cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }, ...rows];
  await loadConfig();
}
const overrides = (map: Record<string, unknown>) => [{ key: K.ORG_OVERRIDES, value: map }];

beforeEach(async () => { await seed(); });

describe('units', () => {
  // The whole product speaks one unit. A single place where 10^9 crept in would
  // under-provision every volume by 7% and nothing would report it.
  test('a GiB is 2^30 bytes, so 5 GiB is 5368709120 bytes', () => {
    expect(VOLUME_CAPACITY_GIB_BYTES).toBe(1_073_741_824);
    expect(volumeCapacityBytes(5)).toBe(5_368_709_120);
    expect(volumeCapacityBytes(5)).not.toBe(5_000_000_000);
  });

  test('the shipped default is 5 GiB in both directions', async () => {
    const limits = effectiveVolumeCapacityLimits(ORG);
    expect(limits.maxGib).toBe(5);
    expect(limits.defaultGib).toBe(5);
    expect(volumeCapacityBytes(limits.maxGib)).toBe(5_368_709_120);
  });
});

describe('resolution', () => {
  test('the global key is the default, and says so', async () => {
    await seed([{ key: K.VOLUME_CAPACITY_MAX_GIB, value: 40 }, { key: K.VOLUME_CAPACITY_DEFAULT_GIB, value: 10 }]);
    expect(effectiveVolumeCapacityLimits(ORG)).toEqual({ defaultGib: 10, maxGib: 40, source: 'global' });
  });

  test('a per-org override RAISES the maximum above the global default', async () => {
    await seed([
      { key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 },
      ...overrides({ [ORG]: { volumeCapacityMaxGib: 200 } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 200, source: 'org_override' });
    // Raising one organization must not move anybody else.
    expect(effectiveVolumeCapacityLimits(OTHER)).toMatchObject({ maxGib: 5, source: 'global' });
  });

  test('a per-org override LOWERS it too', async () => {
    await seed([
      { key: K.VOLUME_CAPACITY_MAX_GIB, value: 100 },
      ...overrides({ [ORG]: { volumeCapacityMaxGib: 2 } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 2, source: 'org_override' });
  });

  test('a tier bundle supplies it when the org entry does not', async () => {
    await seed([
      { key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 },
      { key: K.TIERS, value: { gold: { volumeCapacityMaxGib: 64 } } },
      ...overrides({ [ORG]: { tier: 'gold' } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 64, source: 'tier' });
  });

  test('an explicit org number beats its own tier bundle', async () => {
    await seed([
      { key: K.TIERS, value: { gold: { volumeCapacityMaxGib: 64 } } },
      ...overrides({ [ORG]: { tier: 'gold', volumeCapacityMaxGib: 8 } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 8, source: 'org_override' });
  });

  test('the hard ceiling is honoured exactly', async () => {
    const ceiling = VOLUME_CAPACITY_HARD_CEILINGS.volumeCapacityMaxGib;
    await seed(overrides({ [ORG]: { volumeCapacityMaxGib: ceiling } }));
    expect(effectiveVolumeCapacityLimits(ORG).maxGib).toBe(ceiling);
  });

  test('a stored row past the ceiling fails CLOSED rather than clamping up', async () => {
    // loadConfig refuses the whole key and keeps what it had, which here is the
    // shipped default. The organization loses a raise it should never have been
    // able to store, instead of gaining an un-sanctioned one.
    await seed([
      { key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 },
      ...overrides({ [ORG]: { volumeCapacityMaxGib: 999_999 } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 5, source: 'global' });
  });

  test('a pre-fill larger than the maximum is clamped, not served', async () => {
    // Otherwise the create form opens pre-filled with a value the very next
    // call refuses — the exact failure this endpoint exists to prevent.
    await seed([
      { key: K.VOLUME_CAPACITY_DEFAULT_GIB, value: 100 },
      ...overrides({ [ORG]: { volumeCapacityMaxGib: 10 } }),
    ]);
    const limits = effectiveVolumeCapacityLimits(ORG);
    expect(limits.maxGib).toBe(10);
    expect(limits.defaultGib).toBe(10);
  });

  test('a garbage override is ignored rather than believed', async () => {
    await seed([
      { key: K.VOLUME_CAPACITY_MAX_GIB, value: 7 },
      ...overrides({ [ORG]: { volumeCapacityMaxGib: -5 } }),
    ]);
    expect(effectiveVolumeCapacityLimits(ORG)).toMatchObject({ maxGib: 7, source: 'global' });
  });
});

describe('configuration validation', () => {
  test('the fields must be non-negative whole numbers', () => {
    expect(validateOrgOverrides({ [ORG]: { volumeCapacityMaxGib: 'big' } }))
      .toContain('must be a non-negative safe integer');
    expect(validateOrgOverrides({ [ORG]: { volumeCapacityMaxGib: 10 } })).toBeNull();
  });

  test('a maximum past the hard ceiling is refused at write time', () => {
    expect(validateTiers({ gold: { volumeCapacityMaxGib: 999_999 } }))
      .toContain('exceeds the hard safety maximum 8192');
  });

  test('a pre-fill above the maximum is a contradiction, not a preference', () => {
    expect(validateOrgOverrides({ [ORG]: { volumeCapacityMaxGib: 5, volumeCapacityDefaultGib: 50 } }))
      .toContain('volumeCapacityDefaultGib cannot exceed volumeCapacityMaxGib');
  });
});

describe('admission', () => {
  test('at the maximum is admitted; one GiB past it is not', async () => {
    await seed([{ key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 }]);
    expect(assertVolumeCapacityWithinMax(ORG, 5).maxGib).toBe(5);
    expect(() => assertVolumeCapacityWithinMax(ORG, 6)).toThrow(VolumeCapacityLimitError);
  });

  test('the refusal carries what was asked for, the ceiling, and the unit', async () => {
    await seed([{ key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 }]);
    let thrown: unknown;
    try { assertVolumeCapacityWithinMax(ORG, 64); } catch (error) { thrown = error; }
    const mapped = volumeCapacityLimitResponse(thrown);
    expect(mapped).toEqual({
      status: 413,
      body: {
        error: 'volume capacity of 64 GiB exceeds the 5 GiB maximum for this organization',
        code: 'volume_capacity_above_max',
        requested_gib: 64,
        max_gib: 5,
        unit: 'GiB',
      },
    });
    // It must survive JSON, which is the only form a caller ever sees.
    expect(JSON.parse(JSON.stringify(mapped!.body)).max_gib).toBe(5);
  });

  test('unrelated errors are not claimed by the capacity mapper', () => {
    expect(volumeCapacityLimitResponse(new Error('something else'))).toBeNull();
    expect(volumeCapacityLimitResponse(undefined)).toBeNull();
  });

  // The rule is an admission control, not a quota imposed on data already
  // written. Lowering the maximum must never make an existing volume illegal.
  test('lowering the maximum does not reach backwards', async () => {
    await seed([{ key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 }]);
    // A 50 GiB volume created under an older, larger policy:
    expect(() => assertVolumeCapacityWithinMax(ORG, 50, { currentGib: 50 })).not.toThrow(); // no-op resize
    expect(() => assertVolumeCapacityWithinMax(ORG, 20, { currentGib: 50 })).not.toThrow(); // shrink
    expect(() => assertVolumeCapacityWithinMax(ORG, 5, { currentGib: 50 })).not.toThrow();  // shrink to the max
    expect(() => assertVolumeCapacityWithinMax(ORG, 51, { currentGib: 50 })).toThrow();     // grow
  });

  test('a create has no current capacity, so every byte is measured', async () => {
    await seed([{ key: K.VOLUME_CAPACITY_MAX_GIB, value: 5 }]);
    expect(() => assertVolumeCapacityWithinMax(ORG, 6)).toThrow();
    expect(() => assertVolumeCapacityWithinMax(ORG, 6, {})).toThrow();
  });
});
