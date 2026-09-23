// Every organization, on every tier, can use JuiceFS Volumes without an
// operator writing anything for it.
//
// Two things used to stop it. Every tier bundle spread the all-zero `free`
// policy, so even a paying organization resolved to no creates and no
// read-write mounts. And the organization grant was a strict
// `org_overrides[orgId].juicefsVolumes === true` lookup that no tier could
// satisfy, so a brand-new organization was refused before any limit was read.
//
// These tests drive the real admission functions (juicefsVolumeQuota.ts) with
// the limits juicefsVolumeLimits() resolves, rather than reading the tier
// literals back, and hold the one thing that must NOT follow: a second
// concurrent writer stays refused on every tier.
//
// No database. Configuration is served from memory; the admission transaction
// is a stub that reports an empty organization.
// Run: `bun test src/config.juicefsTierGrant.test.ts`
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
// Live RW attachments the stub reports for any volume queried.
let existingWriters: Array<{ volumeId: string; sandboxId: string; mountPath: string }> = [];

const tx: any = {
  execute: async () => [{ count: 0, declared_gib: 0 }],
  delete: () => ({ where: async () => undefined }),
  insert: () => ({ values: async () => undefined }),
  // The live writers read ends at where(); the write-lease count adds a
  // groupBy(), and there are no leases here.
  select: () => ({ from: () => ({ innerJoin: () => ({
    where: () => Object.assign(Promise.resolve(existingWriters), { groupBy: async () => [] }),
  }) }) }),
};
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return {
    db: { select: () => chain, execute: async () => [], transaction: async (fn: (t: any) => unknown) => fn(tx) },
    sql: (s: any) => s,
    url: '',
  };
});

const {
  K, REGISTRY, loadConfig, configValidationError, JUICEFS_VOLUME_TIER_DEFAULTS,
  juicefsVolumeLimits, juicefsVolumesEnabled, juicefsVolumesGranted, juicefsVolumeGrantsActive,
} = await import('./config');
const {
  admitJuicefsVolumeCreate, assertJuicefsAttachLimitsInTransaction, JuicefsVolumeLimitError,
} = await import('./juicefsVolumeQuota');
const { juicefsEffectiveRwAttachmentCap } = await import('./juicefsAttachmentLimits');

// The shipped tier table, exactly as a deployment with no stored row serves it.
const SHIPPED_TIERS = REGISTRY[K.TIERS]!.default as Record<string, Record<string, unknown>>;
const TIERS = Object.keys(SHIPPED_TIERS);

const DEPLOYMENT_ON = [
  { key: K.VOLUMES_ENABLED, value: true },
  { key: K.JUICEFS_VOLUMES_ENABLED, value: true },
  { key: K.JUICEFS_MULTI_RW_ENABLED, value: true },
];

async function seed(rows: Array<{ key: string; value: unknown }> = []) {
  cfgRows = [...DEPLOYMENT_ON, ...rows];
  await loadConfig();
}

/** A fresh organization: nothing but the tier it was put on. `free` is also
 * checked with no entry at all, which is what a brand-new signup has. */
function freshOrg(tier: string): { orgId: string; rows: Array<{ key: string; value: unknown }> } {
  const orgId = `org_fresh_${tier}`;
  return { orgId, rows: [{ key: K.ORG_OVERRIDES, value: { [orgId]: { tier } } }] };
}

const previousLane = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (previousLane === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = previousLane;
});
beforeEach(async () => { existingWriters = []; await seed(); });

async function admitCreate(orgId: string) {
  let inserted = false;
  const result = await admitJuicefsVolumeCreate({
    orgId, sizeGiB: 1, inodeQuota: 1_000,
    insertPending: async () => { inserted = true; },
  });
  return { ...result, inserted };
}

async function admitRwAttach(orgId: string) {
  await assertJuicefsAttachLimitsInTransaction(tx, { orgId, volumeId: 'vol_1', sandboxId: 'sbx_1', mode: 'rw', mountPath: '/mnt/data' });
}

describe('a brand-new organization with no override at all', () => {
  const orgId = 'org_brand_new_signup';

  test('is granted JuiceFS by its tier, with no per-org grant written', async () => {
    expect(juicefsVolumesGranted(orgId)).toBe(true);
    expect(juicefsVolumesEnabled(orgId, false)).toBe(true);
    expect(juicefsVolumeLimits(orgId).tier).toBe('free');
    expect(juicefsVolumeLimits(orgId).juicefsVolumes).toBe(true);
  });

  test('has a volume create admitted', async () => {
    expect(await admitCreate(orgId)).toEqual({ replayed: false, inserted: true });
  });

  test('has a read-write attach admitted', async () => {
    await expect(admitRwAttach(orgId)).resolves.toBeUndefined();
  });

  test('host enrollment sees an active grant without any override', () => {
    expect(juicefsVolumeGrantsActive()).toBe(true);
  });
});

describe.each(TIERS)('a fresh organization on tier %s', (tier) => {
  const { orgId, rows } = freshOrg(tier);
  beforeEach(async () => { await seed(rows); });

  test('resolves to limits that admit a create and a read-write attach', () => {
    const limits = juicefsVolumeLimits(orgId);
    expect(limits.tier).toBe(tier);
    expect(limits.juicefsVolumes).toBe(true);
    expect(juicefsVolumesEnabled(orgId, false)).toBe(true);
    // Every input admitJuicefsVolumeCreate refuses at zero.
    expect(limits.allowCreate).toBe(true);
    for (const field of [
      'juicefsVolumeMaxCount', 'juicefsVolumeMaxSizeGiB', 'juicefsVolumeMaxTotalGiB', 'juicefsVolumeMaxInodes',
      'juicefsVolumeDefaultInodes', 'juicefsVolumeCreatePerMinute', 'juicefsVolumeCreatePerHour',
      // Every input assertJuicefsAttachLimitsInTransaction refuses at zero.
      'juicefsVolumeMaxRwAttachments', 'juicefsVolumeMaxMountedPerSandbox',
      // And the rest of the bundle: nothing is left at a silent zero.
      'juicefsVolumeMaxSnapshotsPerVolume', 'juicefsSnapshotMaxTotalGiB', 'juicefsSnapshotMaxTotalInodes',
      'juicefsSnapshotRetentionDays', 'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
      'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB', 'juicefsGitProjectMaxTotalGiB',
      'juicefsGitProjectMaxInodes',
    ] as const) {
      expect({ field, value: limits[field] }).toEqual({ field, value: expect.any(Number) });
      expect({ field, positive: limits[field] > 0 }).toEqual({ field, positive: true });
    }
    expect(limits.juicefsVolumeAllowRwMount).toBe(true);
    expect(limits.allowRwMount).toBe(true);
    // Many writers are POSSIBLE on every tier; the grant for them is not given.
    expect(limits.juicefsVolumeMaxRwAttachments).toBeGreaterThan(1);
  });

  test('the ceilings are coherent with each other', () => {
    const l = juicefsVolumeLimits(orgId);
    expect(l.juicefsVolumeMaxSizeGiB).toBeLessThanOrEqual(l.juicefsVolumeMaxTotalGiB);
    expect(l.juicefsVolumeDefaultInodes).toBeLessThanOrEqual(l.juicefsVolumeMaxInodes);
    expect(l.juicefsVolumeCreatePerMinute).toBeLessThanOrEqual(l.juicefsVolumeCreatePerHour);
    expect(l.juicefsVolumeSnapshotPerTenMinutes).toBeLessThanOrEqual(l.juicefsVolumeSnapshotPerDay);
    expect(l.juicefsGitProjectMaxSizeGiB).toBeLessThanOrEqual(l.juicefsGitProjectMaxTotalGiB);
  });

  test('has a volume create admitted', async () => {
    expect(await admitCreate(orgId)).toEqual({ replayed: false, inserted: true });
  });

  test('has a read-write attach admitted', async () => {
    await expect(admitRwAttach(orgId)).resolves.toBeUndefined();
  });

  test('is still refused a SECOND concurrent writer on one volume', async () => {
    const limits = juicefsVolumeLimits(orgId);
    expect(limits.juicefsVolumeAllowConcurrentWriters).toBe(false);
    expect(limits.allowConcurrentWriters).toBe(false);
    expect(juicefsEffectiveRwAttachmentCap(limits)).toBe(1);
    // Another sandbox already writes vol_1; this is a genuinely new export.
    existingWriters = [{ volumeId: 'vol_1', sandboxId: 'sbx_other', mountPath: '/mnt/data' }];
    const refused = await admitRwAttach(orgId).then(() => null, (e) => e);
    expect(refused).toBeInstanceOf(JuicefsVolumeLimitError);
    expect(refused.code).toBe('juicefs_concurrent_writers_unsupported');
  });
});

describe('the shipped tier table', () => {
  test('passes the same validator that guards a stored row', () => {
    // loadConfig drops a key that fails validation and falls back to the code
    // default, so an invalid default would be a silent revert to zero.
    expect(configValidationError(REGISTRY[K.TIERS]!, SHIPPED_TIERS)).toBeNull();
  });

  test('never grants concurrent writers, on any tier or in the fallback', () => {
    for (const [tier, bundle] of Object.entries(JUICEFS_VOLUME_TIER_DEFAULTS)) {
      expect({ tier, value: bundle.juicefsVolumeAllowConcurrentWriters }).toEqual({ tier, value: false });
    }
    for (const [tier, bundle] of Object.entries(SHIPPED_TIERS)) {
      expect({ tier, value: bundle.juicefsVolumeAllowConcurrentWriters }).toEqual({ tier, value: false });
    }
  });
});

describe('the grant is still the operator\'s to withhold', () => {
  test('an explicit juicefsVolumes:false switches one organization off', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { org_opted_out: { tier: 'enterprise', juicefsVolumes: false } } }]);
    expect(juicefsVolumesGranted('org_opted_out')).toBe(false);
    expect(juicefsVolumesEnabled('org_opted_out', false)).toBe(false);
    expect(juicefsVolumesEnabled('org_someone_else', false)).toBe(true);
  });

  test('a stored tier that withholds it is honoured', async () => {
    await seed([
      { key: K.TIERS, value: { ...SHIPPED_TIERS, free: { ...SHIPPED_TIERS.free, juicefsVolumes: false } } },
    ]);
    expect(juicefsVolumesEnabled('org_on_free', false)).toBe(false);
  });

  test('an admin request cannot bypass a withheld grant', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { org_opted_out: { juicefsVolumes: false } } }]);
    expect(juicefsVolumesEnabled('org_opted_out', true)).toBe(false);
  });

  test('the deployment-wide switches still decide whether the product is live', async () => {
    cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }];
    await loadConfig();
    expect(juicefsVolumesGranted('org_brand_new_signup')).toBe(true);
    expect(juicefsVolumesEnabled('org_brand_new_signup', false)).toBe(false);
    expect(juicefsVolumeGrantsActive()).toBe(false);
  });

  test('a stored tier row written before this change inherits the working default', async () => {
    // A deployment that saved limits.tiers earlier has no juicefs* fields in it;
    // every organization then resolves to the `free` bundle, not to zero.
    await seed([{ key: K.TIERS, value: { free: { inflight: 10 }, pro: { inflight: 25 } } },
      { key: K.ORG_OVERRIDES, value: { org_pro: { tier: 'pro' } } }]);
    expect(juicefsVolumesEnabled('org_pro', false)).toBe(true);
    expect(await admitCreate('org_pro')).toEqual({ replayed: false, inserted: true });
    await expect(admitRwAttach('org_pro')).resolves.toBeUndefined();
  });
});
