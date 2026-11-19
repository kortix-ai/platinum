// Volume limits against a real schema: every org gets the same limits
// whatever its tier, a per-org override wins over them, and the count and
// stored-bytes checks follow the result.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newVolumeId } from './paths';

const pg = intPg();
const GIB = 1024 ** 3;
let orgId = '';
let host = '';
const vols: string[] = [];
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ('limits.org_overrides', 'limits.tiers')` as any;
  const { setConfig, K } = await import('../config');
  // A stored tier map without ultra, as every deployment that saved its tiers has.
  await setConfig(K.TIERS, { free: { inflight: 10 } }, 'volLimits.int.test');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) await pg`DELETE FROM volumes WHERE id = ${v}`;
  await pg`DELETE FROM app_config WHERE key IN ('limits.org_overrides', 'limits.tiers')`;
  for (const row of saved) {
    await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${row.key}, ${pg.json(row.value as any)}, NOW(), ${row.updated_by})`;
  }
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, orgId);
  const { loadConfig } = await import('../config');
  await loadConfig();
  await pg.end();
});

async function volume(uniqueBytes = 0): Promise<any> {
  const id = newVolumeId();
  vols.push(id);
  const [row] = await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, unique_bytes)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'c'.repeat(64)}, ${host}, 1, 1, ${uniqueBytes})
           RETURNING *`;
  return { ...row, orgId, maxBytes: GIB, sizeGb: 1, uniqueBytes, name: row!.name };
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.code}:${e.extra?.limit ?? ''}`);

dbTest('free, t1 and ultra get the same volume limits by default, and an override wins over them', async () => {
  const { patchOrgOverride, volLimits } = await import('../config');
  const want = { volMaxCount: null, volMaxGiB: 1024, volNewGiB: 100, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 };
  const seen: unknown[] = [];
  for (const tier of ['free', 't1', 'ultra'] as const) {
    await patchOrgOverride(orgId, { set: { tier } }, 'test');
    expect(volLimits(orgId)).toMatchObject(want);
    seen.push(volLimits(orgId));
  }
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[2]).toEqual(seen[0]);
  // An override wins, on any tier.
  await patchOrgOverride(orgId, { set: { volMaxCount: 3, volMaxGiB: 10, volCommitsPerMinute: 30, volMaxStoredGiB: 51200 } }, 'test');
  expect(volLimits(orgId)).toMatchObject({ volMaxCount: 3, volMaxGiB: 10, volNewGiB: 10, volCommitsPerMinute: 30, volMaxStoredGiB: 51200 });
  await patchOrgOverride(orgId, { set: { tier: 'free' }, unset: ['volMaxCount', 'volMaxGiB', 'volCommitsPerMinute', 'volMaxStoredGiB'] }, 'test');
  expect(volLimits(orgId)).toMatchObject(want);
});

dbTest('the count and stored-bytes checks follow the limits, and an override wins over them', async () => {
  const { patchOrgOverride, volLimits } = await import('../config');
  const { assertCountQuota, assertStoredBudget } = await import('./service');
  const { db } = await import('../db/client');
  const count = () => code(db.transaction(async (tx: any) => assertCountQuota(tx, orgId)));

  // An override of 3 volumes.
  await patchOrgOverride(orgId, { set: { volMaxCount: 3 } }, 'test');
  for (let i = 0; i < 3; i++) await volume();
  expect(await count()).toBe('quota_exceeded:volumes');

  // A larger override lifts it.
  await patchOrgOverride(orgId, { set: { volMaxCount: 5 } }, 'test');
  expect(await count()).toBe('ok');

  // The tier changes nothing: the override still wins on ultra.
  await patchOrgOverride(orgId, { set: { tier: 'ultra' } }, 'test');
  expect(volLimits(orgId).volMaxCount).toBe(5);
  // Without it the count is uncapped.
  await patchOrgOverride(orgId, { unset: ['volMaxCount'] }, 'test');
  expect(volLimits(orgId)).toMatchObject({ volMaxCount: null, volMaxStoredGiB: 10000, volMaxMountsPerSandbox: 8 });
  for (let i = 0; i < 4; i++) await volume();
  expect(await count()).toBe('ok');

  // Stored bytes: an override below what the org would hold refuses the write.
  const v = await volume(0);
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('ok');
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 1 } }, 'test');
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('quota_exceeded:stored_bytes');
  // 0 = unlimited.
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 0 } }, 'test');
  expect(volLimits(orgId).volMaxStoredGiB).toBeNull();
  expect(await code(assertStoredBudget(v, 2 * GIB))).toBe('ok');
});

dbTest('the defaults: unlimited count, 1024 GiB ceiling, new volumes at 100 GiB, 10000 GiB stored, on every tier', async () => {
  const { patchOrgOverride, volLimits, VOL_SIZE_CLASSES_GIB } = await import('../config');
  expect([...VOL_SIZE_CLASSES_GIB]).toEqual([10, 50, 100, 250, 500, 1024, 16384, 40960, 131072, 1048576, 10485760]);
  await patchOrgOverride(orgId, { unset: ['volMaxCount', 'volMaxGiB', 'volMaxStoredGiB'] }, 'test');
  for (const tier of ['free', 't1', 't2', 't3', 't4', 'pro', 'enterprise', 'ultra'] as const) {
    await patchOrgOverride(orgId, { set: { tier } }, 'test');
    expect(volLimits(orgId)).toMatchObject({ volMaxCount: null, volMaxGiB: 1024, volNewGiB: 100, volCommitsPerMinute: 600, volMaxStoredGiB: 10000 });
  }
});

dbTest('volMaxGiB rounds up to a size class and needs no stored budget of its own; past 1024 only an exact class is taken', async () => {
  const { patchOrgOverride, volLimits } = await import('../config');
  await patchOrgOverride(orgId, { set: { tier: 'free', volMaxGiB: 10 }, unset: ['volMaxCount', 'volMaxStoredGiB'] }, 'test');
  expect(volLimits(orgId)).toMatchObject({ volMaxGiB: 10, volNewGiB: 10, volMaxStoredGiB: 10000 });
  for (const [asked, cls] of [[11, 50], [100, 100], [101, 250], [251, 500], [501, 1024], [1024, 1024]] as const) {
    await patchOrgOverride(orgId, { set: { volMaxGiB: asked } }, 'test');
    expect(volLimits(orgId).volMaxGiB).toBe(cls);
  }
  // A new volume never starts past 100, whatever the ceiling; the stored
  // budget stays the default (nothing is derived from the size).
  expect(volLimits(orgId)).toMatchObject({ volMaxGiB: 1024, volNewGiB: 100, volMaxStoredGiB: 10000 });
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 4096 } }, 'test');
  expect(volLimits(orgId).volMaxStoredGiB).toBe(4096);
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'] }, 'test');
  await expect(patchOrgOverride(orgId, { set: { volMaxGiB: 1025 } }, 'test')).rejects.toThrow(/volMaxGiB must be at most 1024, or exactly one of the size classes/);
  await patchOrgOverride(orgId, { set: { volMaxGiB: 250 } }, 'test');
  expect(volLimits(orgId)).toMatchObject({ volMaxGiB: 250, volNewGiB: 100, volMaxStoredGiB: 10000 });
  await patchOrgOverride(orgId, { unset: ['volMaxGiB'] }, 'test');
  expect(volLimits(orgId).volMaxGiB).toBe(1024);
});

dbTest('a size class past 1024 GiB is reached only by an org override, never by a tier, and a volume is made at it', async () => {
  const { patchOrgOverride, setConfig, volLimits, K } = await import('../config');
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'], set: { tier: 't2' } }, 'test');
  // A volume field in a tier bundle is not read.
  await setConfig(K.TIERS, { free: { inflight: 10 }, t2: { volMaxGiB: 5000, volMaxCount: 2, volMaxStoredGiB: 1 } }, 'volLimits.int.test');
  expect(volLimits(orgId)).toMatchObject({ volMaxGiB: 1024, volMaxCount: null, volMaxStoredGiB: 10000 });
  const at = async (gib: number) => {
    await patchOrgOverride(orgId, { set: { volMaxGiB: gib } }, 'test');
    return volLimits(orgId).volMaxGiB;
  };
  expect(await at(60)).toBe(100);
  expect(await at(500)).toBe(500);
  const storedAt1024 = (await at(1024), volLimits(orgId).volMaxStoredGiB);
  // A class past 1024 is made at its size, and the stored budget does not grow with it.
  expect(await at(10485760)).toBe(10485760);
  expect(volLimits(orgId)).toMatchObject({ volNewGiB: 10485760, volMaxStoredGiB: storedAt1024 });
  expect(await at(16384)).toBe(16384);
  // Past 1024 only an exact class is taken.
  await expect(patchOrgOverride(orgId, { set: { volMaxGiB: 20000 } }, 'test')).rejects.toThrow(/exactly one of the size classes/);
  await expect(patchOrgOverride(orgId, { set: { volMaxGiB: 2 ** 30 } }, 'test')).rejects.toThrow(/exactly one of the size classes/);
  expect(volLimits(orgId).volMaxGiB).toBe(16384);
  await patchOrgOverride(orgId, { unset: ['volMaxGiB'] }, 'test');
  await setConfig(K.TIERS, { free: { inflight: 10 } }, 'volLimits.int.test');
});
