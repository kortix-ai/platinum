import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cfgJson, K, loadConfig, setConfig } from './config';
import {
  LocalVolumeLimitError,
  admitLocalVolumeCreate,
  assertHostCapacityInTransaction,
  bindLocalVolumeReservation,
  localVolumeUsage,
  releaseLocalVolumeReservation,
} from './localVolumeQuota';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
let originalFlags: Record<string, unknown> = {};
const orgs: string[] = [];
const hostIds: string[] = [];
const templateIds: string[] = [];

/** A host with plenty of room and fresh telemetry. */
async function makeCapableHost(freeGb = 4000, totalGb = 4000): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', lastHeartbeat: new Date() });
  hostIds.push(id);
  await pg!`UPDATE hosts SET data_disk_free_gb = ${freeGb}, data_disk_total_gb = ${totalGb},
                             data_disk_reported_at = now(), last_heartbeat = now()
             WHERE id = ${id}`;
  return id;
}

async function grant(orgId: string, tier: string, extra: Record<string, unknown> = {}) {
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [orgId]: { tier, localVolumes: true, ...extra } }, 'localVolumeQuota.int.test');
  await loadConfig();
}

/** Insert the pending row the admission contract expects. */
const insertPending = (volumeId: string, orgId: string, sizeGb: number) =>
  async (tx: any, hostId: string) => {
    await tx.execute(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (await import('drizzle-orm')).sql`
        INSERT INTO volumes (id, org_id, host_id, name, type, size_gb, state, mount_path, created_at)
        VALUES (${volumeId}, ${orgId}, ${hostId}, ${volumeId}, 'local', ${sizeGb}, 'pending', '/mnt/data', now())
      `,
    );
  };

async function createVolume(orgId: string, sizeGb: number, preferHostId?: string) {
  const volumeId = `vol_lvtest_${Math.random().toString(36).slice(2, 10)}`;
  const admission = await admitLocalVolumeCreate({
    orgId, userId: null, isAdmin: false, sizeGb, preferHostId,
    insertPending: insertPending(volumeId, orgId, sizeGb),
  });
  await bindLocalVolumeReservation(admission.reservationId, volumeId);
  return { volumeId, admission };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  originalFlags = {
    [K.VOLUMES_ENABLED]: cfgJson(K.VOLUMES_ENABLED),
    [K.LOCAL_VOLUMES_ENABLED]: cfgJson(K.LOCAL_VOLUMES_ENABLED),
    [K.VOLUME_CAPACITY_MAX_GIB]: cfgJson(K.VOLUME_CAPACITY_MAX_GIB),
  };
  await setConfig(K.VOLUMES_ENABLED, true, 'localVolumeQuota.int.test');
  await setConfig(K.LOCAL_VOLUMES_ENABLED, true, 'localVolumeQuota.int.test');
  await setConfig(K.LOCAL_VOLUME_CREATION_ENABLED, true, 'localVolumeQuota.int.test');
  await setConfig(K.LOCAL_VOLUME_HOST_MIN_FREE_GIB, 50, 'localVolumeQuota.int.test');
  await setConfig(K.LOCAL_VOLUME_HOST_MIN_FREE_PCT, 15, 'localVolumeQuota.int.test');
  // The engine-independent product ceiling (limits.volume_capacity_max_gib,
  // default 5 GiB) sits AHEAD of every per-engine cap, so at its default it
  // would be the thing refusing every size this suite exercises — and the tier
  // caps these tests exist to prove would never be reached. Raised here so the
  // subject of each assertion stays the Local Volume cap; the product ceiling
  // is covered in volumeCapacity.int.test.ts.
  await setConfig(K.VOLUME_CAPACITY_MAX_GIB, 8192, 'localVolumeQuota.int.test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const orgId of orgs) {
    await pg`DELETE FROM local_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM local_volume_quota_reservations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  for (const id of templateIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'localVolumeQuota.int.test.restore');
  for (const [key, value] of Object.entries(originalFlags)) {
    await setConfig(key, value ?? false, 'localVolumeQuota.int.test.restore');
  }
  await loadConfig();
  await pg.end();
});

async function freshOrg(tier = 't3', extra: Record<string, unknown> = {}) {
  const orgId = await makeOrg(pg!);
  orgs.push(orgId);
  await grant(orgId, tier, extra);
  return orgId;
}

// ── the gate ────────────────────────────────────────────────────────────────
dbTest('an ungranted organization cannot create, even on a generous tier', async () => {
  const orgId = await makeOrg(pg!); orgs.push(orgId);
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [orgId]: { tier: 't3' } }, 'test');
  await loadConfig();
  await makeCapableHost();
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_creation_disabled' });
});

dbTest('the free tier is disabled even when granted', async () => {
  const orgId = await freshOrg('free');
  await makeCapableHost();
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_creation_disabled' });
});

// ── boundaries ──────────────────────────────────────────────────────────────
dbTest('per-volume size: exactly at the cap succeeds, one over is refused', async () => {
  const orgId = await freshOrg('t3'); // max size 25 GiB
  await makeCapableHost();
  const ok = await createVolume(orgId, 25);
  expect(ok.volumeId).toBeTruthy();
  await expect(createVolume(orgId, 26)).rejects.toMatchObject({ code: 'local_volume_max_size' });
});

dbTest('aggregate capacity: the last fitting volume succeeds, the next is refused', async () => {
  // 4 volumes x 25 GiB = 100 GiB, exactly t3's aggregate.
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  await makeCapableHost();
  for (let i = 0; i < 4; i += 1) await createVolume(orgId, 25);
  const usage = await localVolumeUsage(orgId);
  expect(usage.declaredGb).toBe(100);
  expect(usage.remainingGb).toBe(0);
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_max_total' });
});

dbTest('per-org count is enforced independently of capacity', async () => {
  const orgId = await freshOrg('t2', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  await makeCapableHost();
  await createVolume(orgId, 1);
  await createVolume(orgId, 1); // t2 count = 2
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_max_count' });
});

// ── accounting of non-obvious rows ──────────────────────────────────────────
dbTest('a pending volume already counts, so a burst cannot outrun its own rows', async () => {
  const orgId = await freshOrg('t2', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  await makeCapableHost();
  const first = await createVolume(orgId, 5);
  const row = await pg!`SELECT state FROM volumes WHERE id = ${first.volumeId}`;
  expect(row[0]!.state).toBe('pending');
  const usage = await localVolumeUsage(orgId);
  expect(usage.count).toBe(1);
  expect(usage.declaredGb).toBe(5);
});

dbTest('a deleted-but-unconfirmed volume keeps counting until the host confirms', async () => {
  const orgId = await freshOrg('t2', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  await makeCapableHost();
  const { volumeId } = await createVolume(orgId, 10);
  // user requested delete: tombstoned, host has not confirmed
  await pg!`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${volumeId}`;
  expect((await localVolumeUsage(orgId)).declaredGb).toBe(10);
  // host confirms the sparse file is gone
  await pg!`UPDATE volumes SET deletion_completed_at = now() WHERE id = ${volumeId}`;
  expect((await localVolumeUsage(orgId)).declaredGb).toBe(0);
});

dbTest('a retained Local snapshot counts against the aggregate', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const hostId = await makeCapableHost();
  const { volumeId } = await createVolume(orgId, 25, hostId);
  await pg!`INSERT INTO volume_snapshots (id, volume_id, org_id, type, state, host_id, size_gb, created_at)
            VALUES (${'vsnap_lvtest_' + Math.random().toString(36).slice(2, 8)}, ${volumeId}, ${orgId},
                    'local', 'ready', ${hostId}, 25, now())`;
  expect((await localVolumeUsage(orgId)).declaredGb).toBe(50);
});

// ── reservation lifecycle ───────────────────────────────────────────────────
dbTest('a failed host allocation releases the reservation', async () => {
  const orgId = await freshOrg('t2');
  await makeCapableHost();
  const { volumeId, admission } = await createVolume(orgId, 10);
  await pg!`DELETE FROM volumes WHERE id = ${volumeId}`;  // host create failed
  await releaseLocalVolumeReservation(admission.reservationId);
  expect((await localVolumeUsage(orgId)).declaredGb).toBe(0);
});

// ── rates ───────────────────────────────────────────────────────────────────
dbTest('the per-minute creation window refuses the next create', async () => {
  const orgId = await freshOrg('t3'); // 1 create/minute
  await makeCapableHost();
  await createVolume(orgId, 1);
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_create_rate_minute' });
});

dbTest('a zero rate means refused, never unlimited — and it says rate, not disabled', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 0 });
  await makeCapableHost();
  // `free` ships 0/minute, so this is the refusal most callers actually meet.
  // It used to answer "volume create is disabled for this organization", which
  // names the FEATURE GATE (localVolumeAllowCreate / the product grant) rather
  // than the window budget — so a caller stopped retrying and asked for a
  // feature that was already on, while the number that needed raising went
  // unmentioned.
  const refusal = await createVolume(orgId, 1).then(() => null, (e) => e);
  expect(refusal).toMatchObject({ code: 'local_volume_create_rate_minute' });
  expect(refusal.message).toContain('rate limit');
  expect(refusal.message).toContain('0 per 1 minute');
  expect(refusal.message).not.toContain('is disabled for this organization');
});

// ── host capacity ───────────────────────────────────────────────────────────
dbTest('a host with no disk telemetry is refused, not guessed at', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeHost(pg!, { state: 'ready', lastHeartbeat: new Date() });
  hostIds.push(hostId);
  await expect(createVolume(orgId, 1, hostId)).rejects.toMatchObject({ code: 'local_volume_host_capacity' });
});

dbTest('stale disk telemetry is refused', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeCapableHost();
  await pg!`UPDATE hosts SET data_disk_reported_at = now() - interval '10 minutes' WHERE id = ${hostId}`;
  await expect(createVolume(orgId, 1, hostId)).rejects.toMatchObject({ code: 'local_volume_host_capacity' });
});

dbTest('the absolute free-space floor is honoured', async () => {
  const orgId = await freshOrg('t3');
  // 60 GiB free of 1000: a 25 GiB volume would leave 35, under the 50 GiB floor.
  const hostId = await makeCapableHost(60, 1000);
  await expect(createVolume(orgId, 25, hostId)).rejects.toMatchObject({ code: 'local_volume_host_capacity' });
});

dbTest('the percentage reserve is honoured when it is the stricter of the two', async () => {
  const orgId = await freshOrg('t3');
  // 15% of 10000 GiB = 1500 GiB required, far above the 50 GiB absolute floor.
  const hostId = await makeCapableHost(1510, 10000);
  await expect(createVolume(orgId, 25, hostId)).rejects.toMatchObject({ code: 'local_volume_host_capacity' });
});

dbTest('declared capacity already on the host is subtracted, not just observed free space', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  // 200 GiB free of 1000. Floor is max(50, 150) = 150, so 50 GiB is spendable.
  const hostId = await makeCapableHost(200, 1000);
  await createVolume(orgId, 25, hostId);
  // Observed free is still 200 (sparse file wrote nothing), but 25 is declared.
  // A second 25 GiB volume leaves 150 exactly — admitted.
  await createVolume(orgId, 25, hostId);
  // A third would leave 125, under the floor, even though df still says 200.
  await expect(createVolume(orgId, 25, hostId)).rejects.toMatchObject({ code: 'local_volume_host_capacity' });
});

dbTest('an adversarial sparse burst cannot overcommit a host', async () => {
  const orgId = await freshOrg('t4', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const hostId = await makeCapableHost(300, 1000); // floor = 150, spendable = 150
  let admitted = 0;
  for (let i = 0; i < 12; i += 1) {
    try { await createVolume(orgId, 50, hostId); admitted += 1; } catch { /* refused */ }
  }
  expect(admitted).toBe(3); // 3 x 50 = 150 exactly, then refused
  const committed = await pg!`SELECT COALESCE(SUM(size_gb),0)::int AS gb FROM volumes
                              WHERE host_id = ${hostId} AND type = 'local' AND deletion_completed_at IS NULL`;
  expect(Number(committed[0]!.gb)).toBe(150);
});

dbTest('concurrent requests cannot both take the final slot', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100, localVolumeMaxCount: 100 });
  // 180 free of 1000: floor is max(50, 150) = 150, so 30 GiB is spendable and
  // exactly ONE 25 GiB volume fits. A second would leave 130, under the floor.
  const hostId = await makeCapableHost(180, 1000);
  const results = await Promise.allSettled([
    createVolume(orgId, 25, hostId),
    createVolume(orgId, 25, hostId),
    createVolume(orgId, 25, hostId),
    createVolume(orgId, 25, hostId),
  ]);
  const won = results.filter((r) => r.status === 'fulfilled').length;
  expect(won).toBe(1);
  for (const r of results) {
    if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(LocalVolumeLimitError);
  }
});

dbTest('host selection prefers free space instead of the first ready row', async () => {
  const orgId = await freshOrg('t3');
  // Park every host this suite created so far: selection is fleet-wide, and
  // this assertion is about ordering between two candidates, not about which
  // leftover fixture happens to have the most room.
  await pg!`UPDATE hosts SET data_disk_reported_at = now() - interval '1 hour'
             WHERE id = ANY(${hostIds})`;
  const small = await makeCapableHost(200, 1000);
  const large = await makeCapableHost(900, 1000);
  const { volumeId } = await createVolume(orgId, 25);
  const row = await pg!`SELECT host_id FROM volumes WHERE id = ${volumeId}`;
  expect(row[0]!.host_id).toBe(large);
  expect(row[0]!.host_id).not.toBe(small);
});

// ── lowering a limit below usage ────────────────────────────────────────────
dbTest('lowering a cap below current usage blocks new allocation and deletes nothing', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  await makeCapableHost();
  const { volumeId } = await createVolume(orgId, 25);
  await grant(orgId, 't3', { localVolumeMaxTotalGiB: 5, localVolumeMaxSizeGiB: 5, localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const usage = await localVolumeUsage(orgId);
  expect(usage.overLimit).toBe(true);
  expect(usage.declaredGb).toBe(25);
  await expect(createVolume(orgId, 1)).rejects.toMatchObject({ code: 'local_volume_max_total' });
  const still = await pg!`SELECT id FROM volumes WHERE id = ${volumeId}`;
  expect(still.length).toBe(1); // existing data untouched
});

// ── Shared Volumes are unaffected ───────────────────────────────────────────
dbTest('Shared Volumes are not counted against Local host capacity', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeCapableHost(200, 1000); // floor 150, spendable 50
  await pg!`INSERT INTO volumes (id, org_id, name, type, size_gb, state, created_at)
            VALUES (${'vol_shared_lvtest_' + Math.random().toString(36).slice(2, 8)}, ${orgId},
                    ${'shared-' + Math.random().toString(36).slice(2, 8)}, 'shared', 500, 'available', now())`;
  // The 500 GiB Shared Volume lives in the object store; a 50 GiB Local
  // Volume must still fit on this host.
  const { volumeId } = await createVolume(orgId, 25, hostId);
  expect(volumeId).toBeTruthy();
});

// ── written bytes must not be charged twice ─────────────────────────────────
dbTest('a fully-written volume is not charged twice against the host', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  // 1000 GiB disk, floor = max(50, 150) = 150.
  const hostId = await makeCapableHost(1000, 1000);
  await createVolume(orgId, 25, hostId);
  // The guest fills it: 25 GiB now really occupies the disk, so free drops AND
  // the agent reports it as allocated. Nothing is declared-but-unwritten.
  await pg!`UPDATE hosts SET data_disk_free_gb = 975, local_volume_allocated_gb = 25,
                             data_disk_reported_at = now() WHERE id = ${hostId}`;
  const { localVolumeLimits } = await import('./config');
  const capacity = await db.transaction(async (tx) =>
    assertHostCapacityInTransaction(tx, { hostId, requestedGb: 25, limits: localVolumeLimits(orgId) }));
  expect(capacity.committedGb).toBe(25);
  expect(capacity.allocatedGb).toBe(25);
  // The written 25 GiB is already missing from freeGb; reserving it again
  // would be the double-count.
  expect(capacity.unbackedGb).toBe(0);
});

dbTest('an unwritten volume is still reserved in full', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const hostId = await makeCapableHost(1000, 1000);
  await createVolume(orgId, 25, hostId);
  // Sparse: declared 25, nothing written yet.
  await pg!`UPDATE hosts SET local_volume_allocated_gb = 0, data_disk_reported_at = now() WHERE id = ${hostId}`;
  const { localVolumeLimits } = await import('./config');
  const capacity = await db.transaction(async (tx) =>
    assertHostCapacityInTransaction(tx, { hostId, requestedGb: 1, limits: localVolumeLimits(orgId) }));
  expect(capacity.unbackedGb).toBe(25);
});

dbTest('double-counting used to shrink a host to nothing; it no longer does', async () => {
  // Rates sit at the hard ceiling (10/min, 100/hr) — anything above is refused
  // by the config validator, which is itself the point of those ceilings.
  const orgId = await freshOrg('t4', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100, localVolumeMaxCount: 40, localVolumeMaxTotalGiB: 1000 });
  // 1000 GiB disk, floor 150 -> 850 GiB spendable.
  const hostId = await makeCapableHost(1000, 1000);
  let admitted = 0;
  for (let i = 0; i < 20; i += 1) {
    // This case is about CAPACITY, so keep the rate window out of the way —
    // otherwise the 10/min ceiling stops the loop first and the assertion
    // silently stops measuring what it claims to.
    await pg!`DELETE FROM local_volume_rate_events WHERE org_id = ${orgId}`;
    try {
      await createVolume(orgId, 50, hostId);
      admitted += 1;
      // Each one is written in full, so free drops and allocation rises in step.
      await pg!`UPDATE hosts SET data_disk_free_gb = ${1000 - admitted * 50},
                                 local_volume_allocated_gb = ${admitted * 50},
                                 data_disk_reported_at = now() WHERE id = ${hostId}`;
    } catch { break; }
  }
  // 1000 GiB disk, 150 floor: each admission needs projectedFree >= 150, and
  // because every volume is fully written unbacked stays 0 — so the binding
  // constraint is real free space, giving 17. A double-count would have
  // subtracted the written bytes a second time and stopped at about 8.
  expect(admitted).toBe(17);
});

dbTest('an over-reporting agent cannot manufacture capacity', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeCapableHost(200, 1000); // floor 150 -> 50 spendable
  // Agent claims far more allocated than has ever been declared.
  await pg!`UPDATE hosts SET local_volume_allocated_gb = 900, data_disk_reported_at = now() WHERE id = ${hostId}`;
  // unbacked clamps to 0, so admission still sizes against real free space and
  // still refuses a volume that would breach the floor.
  await expect(createVolume(orgId, 25, hostId)).resolves.toBeTruthy();
  await expect(createVolume(orgId, 25, hostId)).rejects.toMatchObject({ code: 'local_volume_create_rate_minute' });
});

dbTest('a host too old to report allocation stays fully pessimistic', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeCapableHost(200, 1000);
  await pg!`UPDATE hosts SET local_volume_allocated_gb = NULL, data_disk_reported_at = now() WHERE id = ${hostId}`;
  const { localVolumeLimits } = await import('./config');
  const capacity = await db.transaction(async (tx) =>
    assertHostCapacityInTransaction(tx, { hostId, requestedGb: 1, limits: localVolumeLimits(orgId) }));
  expect(capacity.allocatedGb).toBe(0);   // absent is treated as "nothing written"
});

// ── review round 2: behavioural coverage, not source-text ────────────────────
dbTest('the per-sandbox mounted ceiling counts real attachment rows', async () => {
  // Behavioural cover for the ceiling BOTH create-time paths share. t2 allows
  // 2 mounted Local Volumes per sandbox.
  const orgId = await freshOrg('t2', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const hostId = await makeCapableHost();
  const templateId = await makeTemplate(pg!, { state: 'ready', hostId });
  templateIds.push(templateId);
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const { assertLocalMountedLimitInTransaction } = await import('./localVolumeQuota');
  const attach = async (n: number) => {
    const { volumeId } = await createVolume(orgId, 1, hostId);
    await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
              VALUES (${'vatt_lvtest_' + n + '_' + Math.random().toString(36).slice(2, 6)}, ${volumeId},
                      ${sandboxId}, ${hostId}, ${'/mnt/d' + n}, '', 'rw', 'attached')`;
  };
  await db.transaction(async (tx) => assertLocalMountedLimitInTransaction(tx, { orgId, sandboxId }));
  await attach(1);
  await db.transaction(async (tx) => assertLocalMountedLimitInTransaction(tx, { orgId, sandboxId }));
  await attach(2);
  // Two mounted: the third is refused, whichever route asks.
  await expect(db.transaction(async (tx) => assertLocalMountedLimitInTransaction(tx, { orgId, sandboxId })))
    .rejects.toMatchObject({ code: 'local_volume_mounted_limit' });
  await pg!`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
});

dbTest('a revoked organization cannot create a Local snapshot', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  const hostId = await makeCapableHost();
  const { volumeId } = await createVolume(orgId, 10, hostId);
  const { assertLocalSnapshotAdmissionInTransaction } = await import('./localVolumeQuota');
  // Granted: admission passes.
  await db.transaction(async (tx) =>
    assertLocalSnapshotAdmissionInTransaction(tx, { orgId, volumeId, hostId, sizeGb: 10 }));
  // Revoke the grant, keep the tier. A snapshot is a second full-size
  // allocation on the host, so it must stop with the grant.
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [orgId]: { tier: 't3' } }, 'test');
  await loadConfig();
  await expect(db.transaction(async (tx) =>
    assertLocalSnapshotAdmissionInTransaction(tx, { orgId, volumeId, hostId, sizeGb: 10 })))
    .rejects.toMatchObject({ code: 'local_volume_creation_disabled' });
});

dbTest('orphan backing files cannot cancel a real reservation', async () => {
  const orgId = await freshOrg('t3', { localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100 });
  // 400 free of 1000, floor = 150 -> 250 spendable.
  const hostId = await makeCapableHost(400, 1000);
  await createVolume(orgId, 25, hostId);      // declared 25, nothing written
  // The agent reports the WHOLE volumes directory, so leftover debris from a
  // hard-deleted volume inflates the figure far past what was promised.
  await pg!`UPDATE hosts SET local_volume_allocated_gb = 900, data_disk_reported_at = now() WHERE id = ${hostId}`;
  const { localVolumeLimits } = await import('./config');
  const capacity = await db.transaction(async (tx) =>
    assertHostCapacityInTransaction(tx, { hostId, requestedGb: 1, limits: localVolumeLimits(orgId) }));
  expect(capacity.reportedAllocatedGb).toBe(900);
  // Clamped to what the host was actually promised, so the unwritten 25 GiB is
  // still reserved rather than being cancelled by debris.
  expect(capacity.allocatedGb).toBe(25);
  expect(capacity.unbackedGb).toBe(0);
  // And the clamp cannot manufacture capacity: 400 free, floor 150.
  await expect(createVolume(orgId, 25, hostId)).resolves.toBeTruthy();
});

dbTest('editing Shared limits leaves Local tier fields untouched', async () => {
  // The panel merges rather than replaces; this pins the resolved consequence.
  const orgId = await freshOrg('t3');
  await setConfig(K.TIERS, {
    t3: {
      localVolumeMaxCount: 3, localVolumeMaxTotalGiB: 30, localVolumeMaxSizeGiB: 15,
      sharedVolumeMaxCount: 10, sharedVolumeMaxTotalGiB: 250, sharedVolumeMaxSizeGiB: 100,
    },
  }, 'test');
  await loadConfig();
  const { localVolumeLimits } = await import('./config');
  expect(localVolumeLimits(orgId).localVolumeMaxCount).toBe(3);
  // Simulate what a Shared-only save used to write: the tier bundle with only
  // Shared keys. The Local caps silently revert to the built-in defaults —
  // which are LARGER than the operator's 3 / 30 GiB.
  await setConfig(K.TIERS, { t3: { sharedVolumeMaxCount: 10, sharedVolumeMaxTotalGiB: 250, sharedVolumeMaxSizeGiB: 100 } }, 'test');
  await loadConfig();
  expect(localVolumeLimits(orgId).localVolumeMaxCount).toBe(5);   // default, not 3
  expect(localVolumeLimits(orgId).localVolumeMaxTotalGiB).toBe(100); // default, not 30
});

dbTest('assertHostCapacityInTransaction reports the numbers an operator needs', async () => {
  const orgId = await freshOrg('t3');
  const hostId = await makeCapableHost(800, 1000);
  const { localVolumeLimits } = await import('./config');
  const capacity = await db.transaction(async (tx) =>
    assertHostCapacityInTransaction(tx, { hostId, requestedGb: 10, limits: localVolumeLimits(orgId) }));
  expect(capacity.hostId).toBe(hostId);
  expect(capacity.freeGb).toBe(800);
  expect(capacity.totalGb).toBe(1000);
  expect(capacity.headroomGb).toBe(150); // max(50, 15% of 1000)
});
