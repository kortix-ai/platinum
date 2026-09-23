// GET /v1/volumes/limits published only `capacity`, while every Shared Volume
// create is REQUIRED to carry an `inode_quota` that a per-organization ceiling
// refuses above with 413 `juicefs_volume_max_inodes`. That ceiling appeared in
// no response, no schema and no error a caller could read in advance, so the
// only way to learn it was to fail a create and parse the sentence.
//
// The rule these tests hold to: the number published is the number
// juicefsVolumeLimits hands admission. Not a copy of it, not a constant that
// looked right when it was written — the same resolver, so an operator moving
// the limit moves both at once.
//
// No database. Everything below is decided from configuration alone.
// Run: `bun test src/api/volumes.limitsInodes.test.ts`
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { K, loadConfig, juicefsVolumeLimits } = await import('../config');
const { volumeInodeQuota, volumesEntitlement } = await import('../volumesEntitlement');
const { volumesRoute } = await import('./volumes');

const ORG = 'org_inode_limits_test';

const app = new Hono()
  .use('*', async (c: any, next: any) => { c.set('auth', { orgId: ORG, apiKeyId: null, role: 'user' }); await next(); })
  .route('/v1/volumes', volumesRoute as any);

async function seed(rows: Array<{ key: string; value: unknown }> = []) {
  cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }, ...rows];
  await loadConfig();
}

/** An organization granted JuiceFS with a specific inode ceiling. */
const granted = (over: Record<string, unknown> = {}) => [
  { key: K.JUICEFS_VOLUMES_ENABLED, value: true },
  { key: K.ORG_OVERRIDES, value: { [ORG]: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 5,
    juicefsVolumeMaxSizeGiB: 10,
    juicefsVolumeMaxTotalGiB: 50,
    juicefsVolumeMaxInodes: 100_000,
    ...over,
  } } },
];

async function limits() {
  const res = await app.request('/v1/volumes/limits');
  expect(res.status).toBe(200);
  return await res.json() as any;
}

beforeEach(async () => { await seed(); });

describe('the inode ceiling is published, not discovered by failing', () => {
  test('the response carries an inodes block beside capacity', async () => {
    await seed(granted());
    const body = await limits();
    expect(body.inodes).toBeDefined();
    expect(body.inodes.unit).toBe('inodes');
    // inode_quota is not optional, and saying so is the point of the block.
    expect(body.inodes.required).toBe(true);
    expect(body.capacity).toBeDefined();
  });

  test('the published maximum is the number admission enforces', async () => {
    await seed(granted());
    const body = await limits();
    // The refusal reads `inode quota exceeds the N organization limit`, and N
    // is this field. One resolver, so the two cannot drift.
    expect(body.inodes.max).toBe(juicefsVolumeLimits(ORG).juicefsVolumeMaxInodes);
    expect(body.inodes.max).toBe(100_000);
  });

  test('moving the organization ceiling moves the published number with it', async () => {
    await seed(granted({ juicefsVolumeMaxInodes: 2_500_000 }));
    const body = await limits();
    expect(body.inodes.max).toBe(2_500_000);
    expect(body.inodes.max).toBe(juicefsVolumeLimits(ORG).juicefsVolumeMaxInodes);
  });
});

describe('the default is a pre-fill, and always a usable one', () => {
  test('a form default is offered and never exceeds the maximum', async () => {
    await seed(granted());
    const body = await limits();
    expect(body.inodes.default).toBeGreaterThan(0);
    expect(body.inodes.default).toBeLessThanOrEqual(body.inodes.max);
  });

  test('a global default above the organization ceiling is clamped, not published', async () => {
    // Otherwise the form opens pre-filled with a quota the very next call
    // refuses with 413 — the exact failure this endpoint exists to prevent.
    await seed([...granted(), { key: K.VOLUME_INODE_DEFAULT, value: 50_000_000 }]);
    const body = await limits();
    expect(body.inodes.default).toBe(100_000);
  });

  test('the default is the inode quota a default-size volume is given', async () => {
    await seed(granted({ juicefsVolumeMaxInodes: 5_000_000 }));
    const ent = volumesEntitlement(ORG);
    const body = await limits();
    expect(body.inodes.default).toBe(volumeInodeQuota(ent.default_size_gib, ent));
    expect(body.capacity.default_gib).toBe(ent.default_size_gib);
  });

  test('the response is the entitlement the volumes API enforces', async () => {
    await seed(granted({ juicefsVolumeMaxSizeGiB: 40 }));
    const ent = volumesEntitlement(ORG);
    const body = await limits();
    expect(ent.max_size_gib).toBe(40);
    expect({ max_gib: body.capacity.max_gib, inodes: body.inodes.max }).toEqual({ max_gib: ent.max_size_gib, inodes: ent.max_inodes });
  });
});

describe('zero is the disabled state, not a tiny allowance', () => {
  test('an organization that may not create Shared Volumes publishes zero, not a tempting default', async () => {
    // 0 means "no creates", never "unlimited". Publishing a nonzero pre-fill
    // here would advertise a create that admission refuses outright.
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { juicefsVolumeMaxInodes: 0 } } }]);
    const body = await limits();
    expect(body.inodes.max).toBe(0);
    expect(body.inodes.default).toBe(0);
    expect(body.inodes.max).toBe(juicefsVolumeLimits(ORG).juicefsVolumeMaxInodes);
  });

  test('an organization with no override publishes its tier\'s usable ceiling', async () => {
    // Every tier now carries a working JuiceFS bundle, so a fresh organization
    // inherits a real inode ceiling and a pre-fill admission would accept.
    const body = await limits();
    expect(body.inodes.max).toBeGreaterThan(0);
    expect(body.inodes.default).toBeGreaterThan(0);
    expect(body.inodes.default).toBeLessThanOrEqual(body.inodes.max);
    expect(body.inodes.max).toBe(juicefsVolumeLimits(ORG).juicefsVolumeMaxInodes);
  });
});
