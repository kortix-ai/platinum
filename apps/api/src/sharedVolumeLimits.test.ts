import { beforeAll, expect, mock, test } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return {
    db: {
      select: () => chain,
      execute: async () => [],
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn({ execute: async () => [] }),
    },
    sql: (s: any) => s,
    url: '',
  };
});

const { K, loadConfig, sharedVolumeLimits, SHARED_VOLUME_TIER_DEFAULTS, validateTiers, validateOrgOverrides } = await import('./config');
const ORG = 'org_shared_limits';

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

beforeAll(() => seed([]));

for (const [tier, expected] of Object.entries(SHARED_VOLUME_TIER_DEFAULTS)) {
  test(`${tier} receives exact Shared Volume defaults`, async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { tier } } }]);
    expect(sharedVolumeLimits(ORG)).toMatchObject(expected);
  });
}

test('an explicit organization override wins and reset restores its tier', async () => {
  await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't2', sharedVolumeMaxCount: 2, sharedVolumeMaxTotalGiB: 12 } } }]);
  expect(sharedVolumeLimits(ORG).sharedVolumeMaxCount).toBe(2);
  expect(sharedVolumeLimits(ORG).sharedVolumeMaxTotalGiB).toBe(12);
  await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't2' } } }]);
  expect(sharedVolumeLimits(ORG).sharedVolumeMaxCount).toBe(3);
  expect(sharedVolumeLimits(ORG).sharedVolumeMaxTotalGiB).toBe(50);
});

test('legacy tier bundles inherit new Shared Volume defaults field by field', async () => {
  await seed([
    { key: K.TIERS, value: { t3: { inflight: 99, maxCpu: 64 } } },
    { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't3' } } },
  ]);
  expect(sharedVolumeLimits(ORG)).toMatchObject(SHARED_VOLUME_TIER_DEFAULTS.t3);
});

test('global emergency lock preserves reads/deletes but disables every admitted write class', async () => {
  await seed([
    { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't4' } } },
    { key: K.SHARED_VOLUME_RW_MOUNTS_ENABLED, value: true },
    { key: K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, value: true },
  ]);
  const limits = sharedVolumeLimits(ORG);
  expect(limits.allowCreate).toBeFalse();
  expect(limits.allowRwMount).toBeFalse();
  expect(limits.allowSnapshots).toBeFalse();
});

test('validation rejects negative, unlimited, contradictory, and dangerous values', () => {
  expect(validateTiers({ x: { sharedVolumeMaxCount: -1 } })).toContain('non-negative');
  expect(validateTiers({ x: { sharedVolumeMaxCount: Infinity } })).toContain('safe integer');
  expect(validateTiers({ x: { sharedVolumeMaxCount: 1001 } })).toContain('hard safety maximum');
  expect(validateTiers({ x: { sharedVolumeMaxSizeGiB: 100, sharedVolumeMaxTotalGiB: 50 } })).toContain('cannot exceed');
  expect(validateOrgOverrides({ [ORG]: { sharedVolumeMaxRwAttachments: 2 } })).toContain('hard safety maximum');
  expect(validateTiers({ x: { sharedVolumeMaxMountedPerSandbox: 0, sharedVolumeMaxRwAttachments: 1 } })).toContain('cannot exceed');
  expect(validateOrgOverrides({ [ORG]: { sharedVolumeCreatePerMinute: 11, sharedVolumeCreatePerHour: 10 } })).toContain('cannot exceed');
});

test('snapshot manifest reservation accounts for physical metadata bytes', async () => {
  const { sharedSnapshotManifestReservationBytes } = await import('./sharedVolumeQuota');
  expect(sharedSnapshotManifestReservationBytes(0)).toBeGreaterThan(0);
  expect(sharedSnapshotManifestReservationBytes(100_000)).toBeGreaterThan(800_000_000);
  expect(() => sharedSnapshotManifestReservationBytes(-1)).toThrow();
});

test('RW private beta remains denied for every tier without an explicit org grant', async () => {
  await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't4' } } }]);
  expect(sharedVolumeLimits(ORG).sharedVolumeAllowRwMount).toBeFalse();
  expect(sharedVolumeLimits(ORG).allowRwMount).toBeFalse();
});

test('RW requires both the explicit global switch and an explicit org grant', async () => {
  await seed([
    { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't4', sharedVolumeAllowRwMount: true } } },
    { key: K.SHARED_VOLUME_RW_MOUNTS_ENABLED, value: true },
  ]);
  expect(sharedVolumeLimits(ORG).allowRwMount).toBeTrue();
});

test('RW attachment admission is default-off and requires the explicit two-part grant', async () => {
  const { assertSharedAttachLimits } = await import('./sharedVolumeQuota');
  await seed([]);
  let error: any;
  try {
    await assertSharedAttachLimits({ orgId: ORG, volumeId: 'vol_rw_gate', sandboxId: 'sbx_rw_gate', mode: 'rw' });
  } catch (caught) {
    error = caught;
  }
  expect(error?.code).toBe('shared_volume_rw_mount_disabled');
  expect(error?.status).toBe(503);
  await seed([
    { key: K.ORG_OVERRIDES, value: { [ORG]: { tier: 't4', sharedVolumeAllowRwMount: true } } },
    { key: K.SHARED_VOLUME_RW_MOUNTS_ENABLED, value: true },
  ]);
  await expect(assertSharedAttachLimits({ orgId: ORG, volumeId: 'vol_rw_gate', sandboxId: 'sbx_rw_gate', mode: 'rw' })).resolves.toBeUndefined();
});
