import { beforeEach, describe, expect, mock, test } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const {
  K, loadConfig, localVolumeLimits, localVolumesEnabled,
  LOCAL_VOLUME_HARD_CEILINGS, LOCAL_VOLUME_TIER_DEFAULTS,
  validateTiers, validateOrgOverrides,
} = await import('./config');

const ORG = 'org_local_test';


async function seed(rows: Array<{ key: string; value: unknown }> = []) {
  cfgRows = [
    { key: K.VOLUMES_ENABLED, value: true },
    { key: K.LOCAL_VOLUMES_ENABLED, value: true },
    { key: K.LOCAL_VOLUME_CREATION_ENABLED, value: true },
    ...rows,
  ];
  await loadConfig();
}
const org = (entry: Record<string, unknown>) => [{ key: K.ORG_OVERRIDES, value: { [ORG]: entry } }];

beforeEach(async () => { await seed(); });

describe('Local Volume tier defaults', () => {
  test('free is disabled in every dimension, and zero never means unlimited', async () => {
    await seed(org({ tier: 'free', localVolumes: true }));
    const limits = localVolumeLimits(ORG);
    expect(limits.localVolumeMaxCount).toBe(0);
    expect(limits.localVolumeMaxTotalGiB).toBe(0);
    expect(limits.localVolumeMaxSizeGiB).toBe(0);
    expect(limits.localVolumeMaxMountedPerSandbox).toBe(0);
    expect(limits.localVolumeAllowCreate).toBe(false);
    expect(limits.allowCreate).toBe(false);
  });

  test.each([
    ['t1', 1, 5, 5, 0, 1],
    ['t2', 2, 20, 10, 1, 2],
    ['t3', 5, 100, 25, 2, 4],
    ['t4', 10, 250, 50, 3, 6],
    ['enterprise', 20, 1000, 100, 5, 8],
  ])('%s resolves its documented shape', async (tier, count, total, size, snapshots, mounted) => {
    await seed(org({ tier, localVolumes: true }));
    const limits = localVolumeLimits(ORG);
    expect(limits.localVolumeMaxCount).toBe(count as number);
    expect(limits.localVolumeMaxTotalGiB).toBe(total as number);
    expect(limits.localVolumeMaxSizeGiB).toBe(size as number);
    expect(limits.localVolumeMaxSnapshotsPerVolume).toBe(snapshots as number);
    expect(limits.localVolumeMaxMountedPerSandbox).toBe(mounted as number);
    expect(limits.localVolumeAllowCreate).toBe(true);
  });

  test('pro is an alias of t2, so the two products do not drift apart', async () => {
    await seed(org({ tier: 'pro', localVolumes: true }));
    const pro = localVolumeLimits(ORG);
    expect(pro.localVolumeMaxCount).toBe(LOCAL_VOLUME_TIER_DEFAULTS.t2.localVolumeMaxCount);
    expect(pro.localVolumeMaxTotalGiB).toBe(LOCAL_VOLUME_TIER_DEFAULTS.t2.localVolumeMaxTotalGiB);
  });

  test('an unknown tier falls back to free rather than to the last tier read', async () => {
    await seed(org({ tier: 'platinum-plus-ultra', localVolumes: true }));
    expect(localVolumeLimits(ORG).localVolumeMaxCount).toBe(0);
  });
});

describe('override precedence', () => {
  test('an explicit per-org number beats the tier bundle', async () => {
    await seed([{ key: K.TIERS, value: { t3: { localVolumeMaxCount: 7 } } },
                { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't3', localVolumes: true, localVolumeMaxCount: 3 } } }]);
    expect(localVolumeLimits(ORG).localVolumeMaxCount).toBe(3);
  });

  test('a tier bundle beats the code default', async () => {
    await seed([{ key: K.TIERS, value: { t3: { localVolumeMaxCount: 7 } } },
                { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't3', localVolumes: true } } }]);
    expect(localVolumeLimits(ORG).localVolumeMaxCount).toBe(7);
  });

  // An over-ceiling bundle does not get clamped field-by-field: loadConfig
  // validates limits.tiers as a WHOLE and drops the entire key on any error,
  // reverting every tier to the code defaults. That is the repo's deliberate
  // choice (an over-strict validator must not silently keep a bad bundle), and
  // it is strictly safer here — the org lands on `free`-adjacent code defaults
  // rather than on the inflated number.
  test('an over-ceiling tier bundle is rejected wholesale, not partially honoured', async () => {
    await seed([{ key: K.TIERS, value: { t3: { localVolumeMaxCount: 100000, localVolumeMaxSizeGiB: 99999 } } },
                { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't3', localVolumes: true } } }]);
    const limits = localVolumeLimits(ORG);
    expect(limits.localVolumeMaxCount).toBe(LOCAL_VOLUME_TIER_DEFAULTS.t3.localVolumeMaxCount);
    expect(limits.localVolumeMaxCount).toBeLessThanOrEqual(LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxCount);
    expect(limits.localVolumeMaxSizeGiB).toBeLessThanOrEqual(LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxSizeGiB);
  });

  // The read-side clamp is the second line of defence, for a value that was
  // persisted before a ceiling existed and therefore never met this validator.
  test('every resolved limit is at or below its hard ceiling for every tier', async () => {
    for (const tier of Object.keys(LOCAL_VOLUME_TIER_DEFAULTS)) {
      await seed(org({ tier, localVolumes: true }));
      const limits = localVolumeLimits(ORG) as unknown as Record<string, number>;
      for (const [field, ceiling] of Object.entries(LOCAL_VOLUME_HARD_CEILINGS)) {
        expect(limits[field]).toBeLessThanOrEqual(ceiling as number);
      }
    }
  });
});

describe('the Local Volume gate is opt-in, not opt-out', () => {
  test('volumes_enabled alone grants nothing', async () => {
    cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }, { key: K.LOCAL_VOLUMES_ENABLED, value: false }, ...org({ tier: 't3' })]; await loadConfig();
    expect(localVolumesEnabled(ORG, false)).toBe(false);
  });

  test('the master switch without a per-org grant still grants nothing', async () => {
    await seed(org({ tier: 't3' }));
    expect(localVolumesEnabled(ORG, false)).toBe(false);
  });

  test('an explicit grant plus both switches is what opens it', async () => {
    await seed(org({ tier: 't3', localVolumes: true }));
    expect(localVolumesEnabled(ORG, false)).toBe(true);
  });

  test('an administrator does not bypass the grant', async () => {
    await seed(org({ tier: 't3' }));
    expect(localVolumesEnabled(ORG, true)).toBe(false);
  });

  test('turning the master switch off closes it for a granted org too', async () => {
    cfgRows = [{ key: K.VOLUMES_ENABLED, value: false }, { key: K.LOCAL_VOLUMES_ENABLED, value: true }, ...org({ tier: 't3', localVolumes: true })]; await loadConfig();
    expect(localVolumesEnabled(ORG, false)).toBe(false);
  });

  test('the global creation switch tightens allowCreate without touching the grant', async () => {
    cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }, { key: K.LOCAL_VOLUMES_ENABLED, value: true },
               { key: K.LOCAL_VOLUME_CREATION_ENABLED, value: false }, ...org({ tier: 't3', localVolumes: true })];
    await loadConfig();
    expect(localVolumesEnabled(ORG, false)).toBe(true);
    expect(localVolumeLimits(ORG).allowCreate).toBe(false);
  });
});

describe('Admin configuration cannot exceed the hard ceilings', () => {
  test.each(Object.entries(LOCAL_VOLUME_HARD_CEILINGS))('%s is refused one over its ceiling', (field, ceiling) => {
    const error = validateTiers({ t3: { [field]: (ceiling as number) + 1 } });
    expect(error).toContain('hard safety maximum');
  });

  test.each(Object.entries(LOCAL_VOLUME_HARD_CEILINGS))('%s is accepted exactly at its ceiling', (field, ceiling) => {
    // Aggregate has to move with per-volume, or the bundle rule fires instead.
    const bundle: Record<string, number> = { [field]: ceiling as number };
    if (field === 'localVolumeMaxSizeGiB') bundle.localVolumeMaxTotalGiB = LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxTotalGiB;
    if (field === 'localVolumeCreatePerMinute') bundle.localVolumeCreatePerHour = LOCAL_VOLUME_HARD_CEILINGS.localVolumeCreatePerHour;
    if (field === 'localVolumeSnapshotPerTenMinutes') bundle.localVolumeSnapshotPerDay = LOCAL_VOLUME_HARD_CEILINGS.localVolumeSnapshotPerDay;
    expect(validateTiers({ t3: bundle })).toBeNull();
  });

  test('per-volume size cannot exceed the aggregate', () => {
    expect(validateTiers({ t3: { localVolumeMaxSizeGiB: 100, localVolumeMaxTotalGiB: 50 } }))
      .toContain('cannot exceed localVolumeMaxTotalGiB');
  });

  test('a per-minute rate cannot exceed its per-hour rate', () => {
    expect(validateTiers({ t3: { localVolumeCreatePerMinute: 5, localVolumeCreatePerHour: 2 } }))
      .toContain('cannot exceed localVolumeCreatePerHour');
  });

  test('a ten-minute snapshot rate cannot exceed the daily rate', () => {
    expect(validateTiers({ t3: { localVolumeSnapshotPerTenMinutes: 9, localVolumeSnapshotPerDay: 3 } }))
      .toContain('cannot exceed localVolumeSnapshotPerDay');
  });

  test.each([[-1], [1.5], ['4'], [null], [true]])('%p is not a valid numeric limit', (bad) => {
    expect(validateTiers({ t3: { localVolumeMaxCount: bad } })).not.toBeNull();
  });

  test('localVolumeAllowCreate must be a boolean, not a truthy number', () => {
    expect(validateTiers({ t3: { localVolumeAllowCreate: 1 } })).toContain('must be a boolean');
    expect(validateTiers({ t3: { localVolumeAllowCreate: false } })).toBeNull();
  });

  test('the same rules apply to a per-org override, not only to a tier', () => {
    expect(validateOrgOverrides({ [ORG]: { localVolumeMaxCount: 100000 } })).toContain('hard safety maximum');
    expect(validateOrgOverrides({ [ORG]: { localVolumeMaxSizeGiB: 90, localVolumeMaxTotalGiB: 10 } }))
      .toContain('cannot exceed localVolumeMaxTotalGiB');
  });

  test('a valid Local bundle does not disturb Shared Volume validation', () => {
    expect(validateTiers({
      t3: {
        localVolumeMaxCount: 5, localVolumeMaxTotalGiB: 100, localVolumeMaxSizeGiB: 25,
        sharedVolumeMaxCount: 10, sharedVolumeMaxTotalGiB: 250, sharedVolumeMaxSizeGiB: 100,
      },
    })).toBeNull();
  });
});

describe('lowering a limit below current usage', () => {
  test('is a valid configuration — enforcement blocks new allocation, it does not delete', () => {
    // The config layer must accept it; localVolumeUsage().overLimit is what
    // surfaces the condition, and admission is what refuses the next create.
    expect(validateOrgOverrides({ [ORG]: { localVolumeMaxCount: 1, localVolumeMaxTotalGiB: 1, localVolumeMaxSizeGiB: 1 } })).toBeNull();
  });
});
