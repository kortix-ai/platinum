import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { cleanupOrg, makeOrg } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cfgJson, K, loadConfig, setConfig } from './config';
import {
  admitSharedSnapshot,
  createSharedVolumeWithLimits,
  refreshSharedVolumeReservation,
  releaseSharedVolumeReservation,
  reserveSharedVolumeBytes,
  SharedVolumeLimitError,
} from './sharedVolumeQuota';

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
const orgs: string[] = [];
const quotaStorageConfigFingerprint = 'a'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'sharedVolumeQuota.int.test.restore');
  for (const orgId of orgs) {
    await pg`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM shared_volume_quota_reservations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

async function fixture(tier: string, extra: Record<string, unknown> = {}) {
  const orgId = await makeOrg(pg!);
  orgs.push(orgId);
  await setConfig(K.ORG_OVERRIDES, { ...originalOverrides, [orgId]: { tier, ...extra } }, 'sharedVolumeQuota.int.test');
  await loadConfig();
  return orgId;
}

function createQuotaVolume(input: Omit<Parameters<typeof createSharedVolumeWithLimits>[0], 'storageConfigFingerprint'>) {
  return createSharedVolumeWithLimits({ ...input, storageConfigFingerprint: quotaStorageConfigFingerprint });
}

dbTest('concurrent creates cannot exceed the volume count', async () => {
  const orgId = await fixture('t2', { sharedVolumeCreatePerMinute: 1000, sharedVolumeCreatePerHour: 10000 });
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => createQuotaVolume({
    id: `vol_quota_create_${i}_${Date.now()}`, orgId, name: `quota-${i}`, sizeGiB: 1,
  })));
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
  const count = await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId} AND type = 'shared'`;
  expect(count[0].n).toBe(3);
});

dbTest('concurrent physical-byte reservations cannot exceed aggregate capacity', async () => {
  const orgId = await fixture('t2', { sharedVolumeMaxTotalGiB: 1, sharedVolumeMaxSizeGiB: 1 });
  const bytes = 700 * 1024 * 1024;
  const results = await Promise.allSettled([
    reserveSharedVolumeBytes({ orgId, kind: 'upload', bytes }),
    reserveSharedVolumeBytes({ orgId, kind: 'copy', bytes }),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  for (const result of results) if (result.status === 'fulfilled') await releaseSharedVolumeReservation(result.value);
});

dbTest('concurrent final-byte reservations cannot exceed one volume maximum', async () => {
  const orgId = await fixture('t2', { sharedVolumeMaxTotalGiB: 50, sharedVolumeMaxSizeGiB: 1 });
  const volumeId = `vol_final_growth_${Date.now()}`;
  await createQuotaVolume({ id: volumeId, orgId, name: 'final-growth', sizeGiB: 1 });
  await pg!`UPDATE volumes SET usage_bytes = ${400 * 1024 * 1024} WHERE id = ${volumeId}`;
  const growth = 400 * 1024 * 1024;
  const results = await Promise.allSettled([
    reserveSharedVolumeBytes({ orgId, volumeId, kind: 'upload', bytes: growth, volumeBytes: growth }),
    reserveSharedVolumeBytes({ orgId, volumeId, kind: 'copy', bytes: growth, volumeBytes: growth }),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  for (const result of results) if (result.status === 'fulfilled') await releaseSharedVolumeReservation(result.value);
});

dbTest('an active reservation heartbeat prevents slow operations from losing quota admission', async () => {
  const orgId = await fixture('t2');
  const reservation = await reserveSharedVolumeBytes({ orgId, kind: 'upload', bytes: 123, ttlSeconds: 60 });
  const before = await pg!`SELECT expires_at FROM shared_volume_quota_reservations WHERE id = ${reservation}`;
  await Bun.sleep(5);
  expect(await refreshSharedVolumeReservation(reservation, 3600)).toBeTrue();
  const after = await pg!`SELECT expires_at FROM shared_volume_quota_reservations WHERE id = ${reservation}`;
  expect(new Date(after[0].expires_at).getTime()).toBeGreaterThan(new Date(before[0].expires_at).getTime());
  await releaseSharedVolumeReservation(reservation);
});

dbTest('a deleted volume continues consuming count and bytes until purge completes', async () => {
  const orgId = await fixture('t1');
  const id = `vol_pending_delete_${Date.now()}`;
  await createQuotaVolume({ id, orgId, name: 'pending-delete', sizeGiB: 1 });
  await pg!`UPDATE volumes SET deleted_at = now(), deletion_started_at = now(), usage_bytes = ${4 * 1024 * 1024} WHERE id = ${id}`;
  await expect(createQuotaVolume({ id: `${id}_new`, orgId, name: 'blocked', sizeGiB: 1 })).rejects.toMatchObject({ code: 'shared_volume_max_count' });
  await pg!`UPDATE volumes SET deletion_completed_at = now() WHERE id = ${id}`;
  await pg!`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
  await expect(createQuotaVolume({ id: `${id}_new`, orgId, name: 'allowed', sizeGiB: 1 })).resolves.toBeUndefined();
});

dbTest('snapshots reserve aggregate bytes and enforce count plus database rate windows', async () => {
  const orgId = await fixture('t2');
  const volumeId = `vol_snapshot_quota_${Date.now()}`;
  await createQuotaVolume({ id: volumeId, orgId, name: 'snapshot-quota', sizeGiB: 1 });
  await pg!`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
  const reservation = await admitSharedSnapshot({ snapshotId: `vsnap_${Date.now()}a`, volumeId, orgId, bytes: 10, objectCount: 1 });
  await releaseSharedVolumeReservation(reservation);
  await expect(admitSharedSnapshot({ snapshotId: `vsnap_${Date.now()}b`, volumeId, orgId, bytes: 10, objectCount: 1 })).rejects.toMatchObject({ code: 'shared_volume_snapshot_rate_ten_minutes' });
  await pg!`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
  await pg!`INSERT INTO volume_snapshots (id, volume_id, org_id, type, state) VALUES
    (${`vsnap_${Date.now()}c`}, ${volumeId}, ${orgId}, 'shared', 'ready'),
    (${`vsnap_${Date.now()}d`}, ${volumeId}, ${orgId}, 'shared', 'ready')`;
  await expect(admitSharedSnapshot({ snapshotId: `vsnap_${Date.now()}e`, volumeId, orgId, bytes: 10, objectCount: 1 })).rejects.toMatchObject({ code: 'shared_volume_snapshot_count' });
});

dbTest('emergency lock rejects writes while leaving destructive cleanup tables untouched', async () => {
  const orgId = await fixture('t2');
  await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, true, 'sharedVolumeQuota.int.test');
  await expect(reserveSharedVolumeBytes({ orgId, kind: 'upload', bytes: 1 })).rejects.toBeInstanceOf(SharedVolumeLimitError);
  // The quota module has no read/delete gate by design; tombstone and object
  // purge paths remain callable and do not consult the emergency switch.
  const reservations = await pg!`SELECT count(*)::int AS n FROM shared_volume_quota_reservations WHERE org_id = ${orgId}`;
  expect(reservations[0].n).toBe(0);
  await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, false, 'sharedVolumeQuota.int.test');
});
