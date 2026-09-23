// The capacity policy against a real database, a real admission transaction,
// and a real race.
//
// The unit suite proves the arithmetic and the precedence. This one proves the
// four things that only a database can answer:
//
//   1. every storage implementation is gated — a rule that covers two of three
//      engines is not a product limit, it is a coincidence;
//   2. lowering the maximum does not reach backwards. An existing larger volume
//      keeps working, stays readable and attachable, and can still be resized
//      DOWN — only growth past the new ceiling is refused;
//   3. concurrency cannot smuggle a volume past the ceiling; and
//   4. an operator's change is AUDITED with its old and new value, through the
//      one generic write path, so the number cannot move unrecorded.
//
// Run: `bun test src/volumeCapacity.int.test.ts`
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { cfgJson, K, loadConfig, setConfig } from './config';
import { db } from './db/client';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { admitLocalVolumeCreate } from './localVolumeQuota';
import { createSharedVolumeWithLimits, resizeSharedVolumeWithLimits } from './sharedVolumeQuota';
import { admitJuicefsVolumeCreate } from './juicefsVolumeQuota';
import { VolumeCapacityLimitError, volumeCapacityUsage } from './volumeCapacity';
import { volumesRoute } from './api/volumes';
import { adminRoute } from './api/admin';

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
const originalFlags: Record<string, unknown> = {};
const orgs: string[] = [];
const hostIds: string[] = [];

const FINGERPRINT = 'f'.repeat(64);

/** Mount a route behind an injectable auth context, exactly as server.ts does. */
const appAs = (auth: Record<string, unknown>, base: string, route: Hono<any>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route(base, route as any);
  return app;
};
const jsonOf = async (r: Response) => ({ status: r.status, body: await r.json() as any });

/** Plenty of disk, fresh telemetry: the host gate is never the thing refusing. */
async function makeCapableHost(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', lastHeartbeat: new Date() });
  hostIds.push(id);
  await pg!`UPDATE hosts SET data_disk_free_gb = 8000, data_disk_total_gb = 8000,
                             data_disk_reported_at = now(), last_heartbeat = now()
             WHERE id = ${id}`;
  return id;
}

/**
 * An organization granted every storage product with generous PER-ENGINE caps,
 * so the only thing that can refuse a size is the capacity policy under test.
 * A per-engine cap doing the refusing would make every assertion here vacuous.
 */
async function grantedOrg(extra: Record<string, unknown> = {}): Promise<string> {
  const orgId = await makeOrg(pg!);
  orgs.push(orgId);
  const current = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, {
    ...current,
    [orgId]: {
      volumes: true,
      localVolumes: true, localVolumeAllowCreate: true,
      localVolumeMaxCount: 100, localVolumeMaxSizeGiB: 500, localVolumeMaxTotalGiB: 1024,
      localVolumeCreatePerMinute: 10, localVolumeCreatePerHour: 100,
      localVolumeMaxMountedPerSandbox: 16,
      sharedVolumes: true,
      sharedVolumeMaxCount: 100, sharedVolumeMaxSizeGiB: 8192, sharedVolumeMaxTotalGiB: 65536,
      sharedVolumeCreatePerMinute: 1000, sharedVolumeCreatePerHour: 10000,
      juicefsVolumes: true,
      juicefsVolumeMaxCount: 100, juicefsVolumeMaxSizeGiB: 8192, juicefsVolumeMaxTotalGiB: 65536,
      juicefsVolumeMaxInodes: 1_000_000,
      juicefsVolumeCreatePerMinute: 1000, juicefsVolumeCreatePerHour: 10000,
      ...extra,
    },
  }, 'volumeCapacity.int.test');
  await loadConfig();
  return orgId;
}

async function setOrgField(orgId: string, fields: Record<string, unknown>): Promise<void> {
  const current = cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, {
    ...current,
    [orgId]: { ...(current[orgId] ?? {}), ...fields },
  }, 'volumeCapacity.int.test');
  await loadConfig();
}

const insertLocalPending = (volumeId: string, orgId: string, sizeGb: number) =>
  async (tx: any, hostId: string) => {
    await tx.execute(sql`
      INSERT INTO volumes (id, org_id, host_id, name, type, driver, kind, size_gb, state, mount_path, created_at)
      VALUES (${volumeId}, ${orgId}, ${hostId}, ${volumeId}, 'local', 'local', 'volume', ${sizeGb},
              'pending', '/mnt/data', now())
    `);
  };

async function createLocal(orgId: string, sizeGb: number, hostId: string) {
  const volumeId = `vol_capint_${Math.random().toString(36).slice(2, 12)}`;
  return admitLocalVolumeCreate({
    orgId, userId: null, isAdmin: false, sizeGb, preferHostId: hostId,
    insertPending: insertLocalPending(volumeId, orgId, sizeGb),
  });
}

async function createJuicefs(orgId: string, sizeGb: number) {
  const volumeId = `vol_capjf_${Math.random().toString(36).slice(2, 12)}`;
  return admitJuicefsVolumeCreate({
    orgId, sizeGiB: sizeGb, inodeQuota: 1024,
    insertPending: async (tx: any) => {
      await tx.execute(sql`
        INSERT INTO volumes (id, org_id, name, type, driver, kind, size_gb, state, inode_quota, storage_config_fingerprint, backing_type)
        VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 'volume', ${sizeGb},
                'pending', 1024, ${FINGERPRINT}, 'juicefs')
      `);
    },
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(16);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  for (const key of [
    K.VOLUMES_ENABLED, K.LOCAL_VOLUMES_ENABLED, K.LOCAL_VOLUME_CREATION_ENABLED,
    K.SHARED_VOLUMES_ENABLED, K.SHARED_VOLUME_CREATION_ENABLED, K.JUICEFS_VOLUMES_ENABLED,
    K.VOLUME_CAPACITY_MAX_GIB, K.VOLUME_CAPACITY_DEFAULT_GIB,
  ]) originalFlags[key] = cfgJson(key);
  for (const key of [
    K.VOLUMES_ENABLED, K.LOCAL_VOLUMES_ENABLED, K.LOCAL_VOLUME_CREATION_ENABLED,
    K.SHARED_VOLUMES_ENABLED, K.SHARED_VOLUME_CREATION_ENABLED, K.JUICEFS_VOLUMES_ENABLED,
  ]) await setConfig(key, true, 'volumeCapacity.int.test');
  await setConfig(K.VOLUME_CAPACITY_MAX_GIB, 5, 'volumeCapacity.int.test');
  await setConfig(K.VOLUME_CAPACITY_DEFAULT_GIB, 5, 'volumeCapacity.int.test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const orgId of orgs) {
    await pg`DELETE FROM local_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM local_volume_quota_reservations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM shared_volume_quota_reservations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM juicefs_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg`DELETE FROM audit_events WHERE resource_id = ${K.VOLUME_CAPACITY_MAX_GIB}`;
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'volumeCapacity.int.test.restore');
  for (const [key, value] of Object.entries(originalFlags)) {
    await setConfig(key, value ?? false, 'volumeCapacity.int.test.restore');
  }
  await loadConfig();
  await pg.end();
});

// ── 1. every implementation is gated ────────────────────────────────────────

dbTest('the maximum refuses a create on the host-local path', async () => {
  const orgId = await grantedOrg();
  const hostId = await makeCapableHost();
  await expect(createLocal(orgId, 6, hostId)).rejects.toThrow(VolumeCapacityLimitError);
  // Refused means NOTHING was written: no row, and no reservation holding host
  // capacity that a later sweep would have to reclaim.
  const rows = await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`;
  expect(rows[0].n).toBe(0);
  const held = await pg!`SELECT count(*)::int AS n FROM local_volume_quota_reservations WHERE org_id = ${orgId}`;
  expect(held[0].n).toBe(0);
  // At the maximum it is admitted, so the refusal above was the ceiling and
  // not some unrelated gate quietly failing the whole path.
  const admitted = await createLocal(orgId, 5, hostId);
  expect(admitted.hostId).toBe(hostId);
});

dbTest('the maximum refuses a create on the object-backed path', async () => {
  const orgId = await grantedOrg();
  await expect(createSharedVolumeWithLimits({
    id: `vol_capshared_${orgId}`, orgId, name: 'too-big', sizeGiB: 6, storageConfigFingerprint: FINGERPRINT,
  })).rejects.toThrow(VolumeCapacityLimitError);
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0].n).toBe(0);
  await createSharedVolumeWithLimits({
    id: `vol_capshared_ok_${orgId}`, orgId, name: 'just-right', sizeGiB: 5, storageConfigFingerprint: FINGERPRINT,
  });
  expect((await pg!`SELECT size_gb FROM volumes WHERE org_id = ${orgId}`)[0].size_gb).toBe(5);
});

dbTest('the maximum refuses a create on the JuiceFS path', async () => {
  const orgId = await grantedOrg();
  await expect(createJuicefs(orgId, 6)).rejects.toThrow(VolumeCapacityLimitError);
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0].n).toBe(0);
  await createJuicefs(orgId, 5);
  expect((await pg!`SELECT size_gb FROM volumes WHERE org_id = ${orgId}`)[0].size_gb).toBe(5);
});

dbTest('an already-accepted durable create stays replayable after the maximum is lowered', async () => {
  // A JuiceFS create accepted at 50 GiB, then the ceiling drops to 5. The
  // client's retry after a lost response must recover its operation, not meet
  // a limit that did not exist when the request was accepted — otherwise a
  // policy change turns an accepted 202 into a permanent failure for a volume
  // that already exists.
  const orgId = await grantedOrg({ volumeCapacityMaxGib: 50 });
  await createJuicefs(orgId, 50);
  await setOrgField(orgId, { volumeCapacityMaxGib: 5 });

  let replayProbed = false;
  const replayed = await admitJuicefsVolumeCreate({
    orgId, sizeGiB: 50, inodeQuota: 1024,
    replay: async () => { replayProbed = true; return true; },
    insertPending: async () => { throw new Error('a replay must not insert a second row'); },
  });
  expect(replayProbed).toBe(true);
  expect(replayed).toEqual({ replayed: true });

  // A genuinely NEW create at the same size is still refused.
  await expect(createJuicefs(orgId, 50)).rejects.toThrow(VolumeCapacityLimitError);
});

// ── 2. not retroactive ──────────────────────────────────────────────────────

dbTest('lowering the maximum leaves an existing larger volume entirely usable', async () => {
  // Created while the organization was allowed 50 GiB.
  const orgId = await grantedOrg({ volumeCapacityMaxGib: 50 });
  const volumeId = `vol_caplegacy_${orgId}`;
  await createSharedVolumeWithLimits({ id: volumeId, orgId, name: 'big-one', sizeGiB: 50, storageConfigFingerprint: FINGERPRINT });

  // The operator now lowers the organization to 5 GiB.
  await setOrgField(orgId, { volumeCapacityMaxGib: 5 });

  const tenant = appAs({ orgId, role: 'user', userId: 'usr_cap', apiKeyId: null }, '/v1/volumes', volumesRoute as any);

  // It is still there, still 50 GiB, and still reports its real capacity.
  const read = await jsonOf(await tenant.request(`/v1/volumes/${volumeId}`));
  expect(read.status).toBe(200);
  expect(read.body.size_gb).toBe(50);
  expect(read.body.capacity).toEqual({ gib: 50, bytes: 53687091200 });

  // Its attachment surface is unaffected — nothing about a lowered ceiling
  // makes an existing mount illegal.
  expect((await tenant.request(`/v1/volumes/${volumeId}/attachments`)).status).toBe(200);

  // It can still shrink to any legal value...
  const shrunk = await jsonOf(await tenant.request(`/v1/volumes/${volumeId}/resize`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size_gb: 20 }),
  }));
  expect(shrunk.status).toBe(200);
  expect((await pg!`SELECT size_gb FROM volumes WHERE id = ${volumeId}`)[0].size_gb).toBe(20);

  // ...and even back down to exactly the new maximum.
  expect((await jsonOf(await tenant.request(`/v1/volumes/${volumeId}/resize`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size_gb: 5 }),
  }))).status).toBe(200);

  // Growing past the new maximum is the one thing refused, with the numbers.
  const grown = await jsonOf(await tenant.request(`/v1/volumes/${volumeId}/resize`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size_gb: 40 }),
  }));
  expect(grown.status).toBe(413);
  expect(grown.body).toEqual({
    error: 'volume capacity of 40 GiB exceeds the 5 GiB maximum for this organization',
    code: 'volume_capacity_above_max', requested_gib: 40, max_gib: 5, unit: 'GiB',
  });
});

dbTest('the admission helper refuses a resize-up even when the route is bypassed', async () => {
  const orgId = await grantedOrg({ volumeCapacityMaxGib: 50 });
  const volumeId = `vol_capresize_${orgId}`;
  await createSharedVolumeWithLimits({ id: volumeId, orgId, name: 'resize-me', sizeGiB: 50, storageConfigFingerprint: FINGERPRINT });
  await setOrgField(orgId, { volumeCapacityMaxGib: 5 });
  // Shrinking through the helper directly stays legal...
  await resizeSharedVolumeWithLimits({ orgId, volumeId, sizeGiB: 10, currentGiB: 50 });
  expect((await pg!`SELECT size_gb FROM volumes WHERE id = ${volumeId}`)[0].size_gb).toBe(10);
  // ...growing does not.
  await expect(resizeSharedVolumeWithLimits({ orgId, volumeId, sizeGiB: 40, currentGiB: 10 }))
    .rejects.toThrow(VolumeCapacityLimitError);
});

// ── 3. concurrency ──────────────────────────────────────────────────────────

dbTest('concurrent creates cannot smuggle a volume past the maximum', async () => {
  const orgId = await grantedOrg();
  const hostId = await makeCapableHost();

  // Eight requests at once, every one of them a GiB over the ceiling. Not one
  // may land: a check that reads policy outside the transaction that inserts
  // the row is exactly how a racing pair both "passes" and both writes.
  const oversized = await Promise.allSettled(
    Array.from({ length: 8 }, () => createLocal(orgId, 6, hostId)),
  );
  expect(oversized.every((r) => r.status === 'rejected')).toBe(true);
  expect(oversized.every((r) => r.status === 'rejected' && r.reason instanceof VolumeCapacityLimitError)).toBe(true);
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0].n).toBe(0);

  // The same concurrency at a LEGAL size must all succeed: a gate that closes
  // under load is as broken as one that opens under load, and a test that only
  // ever asserts refusal would not notice.
  // (Eight, not more: the per-minute create rate for this organization is ten,
  // and a rate refusal here would be a different mechanism answering.)
  const legal = await Promise.allSettled(
    Array.from({ length: 8 }, () => createLocal(orgId, 5, hostId)),
  );
  expect(legal.filter((r) => r.status === 'fulfilled')).toHaveLength(8);

  // The invariant, stated directly: no row anywhere above the ceiling.
  const biggest = await pg!`SELECT COALESCE(MAX(size_gb), 0)::int AS m FROM volumes WHERE org_id = ${orgId}`;
  expect(biggest[0].m).toBeLessThanOrEqual(5);
});

// ── 4. per-org precedence, live ─────────────────────────────────────────────

dbTest('a per-org override raises and lowers the effective maximum', async () => {
  const raised = await grantedOrg({ volumeCapacityMaxGib: 64 });
  const lowered = await grantedOrg({ volumeCapacityMaxGib: 2 });
  const host = await makeCapableHost();

  // Global is 5. The raised org gets 64...
  await createLocal(raised, 64, host);
  expect((await pg!`SELECT size_gb FROM volumes WHERE org_id = ${raised}`)[0].size_gb).toBe(64);

  // ...and the lowered org is refused at 5, which the global default allows.
  await expect(createLocal(lowered, 5, host)).rejects.toThrow(VolumeCapacityLimitError);
  await createLocal(lowered, 2, host);
  expect((await pg!`SELECT size_gb FROM volumes WHERE org_id = ${lowered}`)[0].size_gb).toBe(2);
});

// ── 5. the tenant-facing read ───────────────────────────────────────────────

dbTest('GET /v1/volumes/limits answers per organization and leaks no internals', async () => {
  const raised = await grantedOrg({ volumeCapacityMaxGib: 64, volumeCapacityDefaultGib: 16 });
  const lowered = await grantedOrg({ volumeCapacityMaxGib: 2 });

  const read = async (orgId: string) => jsonOf(await appAs(
    { orgId, role: 'user', userId: 'usr_cap', apiKeyId: null }, '/v1/volumes', volumesRoute as any,
  ).request('/v1/volumes/limits'));

  const a = await read(raised);
  expect(a.status).toBe(200);
  expect(a.body.capacity).toEqual({
    default_gib: 16, max_gib: 64, unit: 'GiB',
    default_bytes: 17179869184, max_bytes: 68719476736,
  });
  // Only JuiceFS volumes can be created or mounted now, whatever the older
  // grants say. JuiceFS additionally requires a development environment, so
  // assert its shape rather than its value.
  expect(a.body.permitted.local).toBe(false);
  expect(a.body.permitted.shared).toBe(false);
  expect(typeof a.body.permitted.juicefs).toBe('boolean');

  // The SAME endpoint, a different organization, a different answer. One
  // hardcoded frontend constant could not have been right for both.
  const b = await read(lowered);
  expect(b.body.capacity.max_gib).toBe(2);

  // Nothing operator-only crosses the boundary: not where the number came
  // from, not the fleet's ceilings, not another organization's policy.
  const serialized = JSON.stringify(a.body);
  expect(a.body).not.toHaveProperty('source');
  expect(a.body).not.toHaveProperty('hard_ceilings');
  expect(a.body).not.toHaveProperty('org_id');
  expect(serialized).not.toContain('org_override');
  expect(serialized).not.toContain(lowered);
});

dbTest('a create above the maximum returns the structured refusal over HTTP', async () => {
  const orgId = await grantedOrg();
  const tenant = appAs({ orgId, role: 'user', userId: 'usr_cap', apiKeyId: null }, '/v1/volumes', volumesRoute as any);
  const refused = await jsonOf(await tenant.request('/v1/volumes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'too-big', type: 'local', driver: 'local', size_gb: 64 }),
  }));
  expect(refused.status).toBe(413);
  expect(refused.body).toEqual({
    error: 'volume capacity of 64 GiB exceeds the 5 GiB maximum for this organization',
    code: 'volume_capacity_above_max', requested_gib: 64, max_gib: 5, unit: 'GiB',
  });
  // Refused BEFORE any driver work: no row, and no host command queued.
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0].n).toBe(0);
});

// ── 6. one product word, and a legacy row that keeps its history ────────────

dbTest('a row written today is a Volume; a row written before the column is badged legacy', async () => {
  const orgId = await grantedOrg();
  const host = await makeCapableHost();
  const tenant = appAs({ orgId, role: 'user', userId: 'usr_cap', apiKeyId: null }, '/v1/volumes', volumesRoute as any);

  // Written through the real admission path, so it carries kind='volume'.
  await createLocal(orgId, 5, host);
  const [fresh] = await pg!`SELECT id FROM volumes WHERE org_id = ${orgId} LIMIT 1`;
  const current = (await jsonOf(await tenant.request(`/v1/volumes/${fresh.id}`))).body;
  expect(current.kind).toBe('volume');
  // A host-local volume is still ONE product; its single-machine backing is
  // published as placement, not as a second kind of thing to learn.
  expect(current.placement).toEqual({ pinned: true, reason: 'single_host_backed' });
  expect(current.capacity).toEqual({ gib: 5, bytes: 5368709120 });
  expect(current.consistency.attachment_model).toBe('single-writer');
  // Every pre-existing field is untouched.
  expect(current.type).toBe('local');
  expect(current.driver).toBe('local');
  expect(current.size_gb).toBe(5);

  // A row from before the column existed: NULL kind is the evidence.
  const legacyId = `vol_caplegacyrow_${orgId}`;
  await pg!`INSERT INTO volumes (id, org_id, host_id, name, type, driver, size_gb, state, mount_path)
            VALUES (${legacyId}, ${orgId}, ${host}, ${legacyId}, 'local', 'local', 3, 'available', '/mnt/data')`;
  const legacy = (await jsonOf(await tenant.request(`/v1/volumes/${legacyId}`))).body;
  expect(legacy.kind).toBe('local-legacy');
  expect(legacy.placement).toEqual({ pinned: true, reason: 'single_host_backed' });

  // The object-backed legacy shape reads as its own badge, and is not pinned.
  const objectId = `vol_capobjlegacy_${orgId}`;
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, backing_type, storage_config_fingerprint)
            VALUES (${objectId}, ${orgId}, ${objectId}, 'shared', 'object_fuse', 3, 'available', 'shared_s3', ${FINGERPRINT})`;
  const object = (await jsonOf(await tenant.request(`/v1/volumes/${objectId}`))).body;
  expect(object.kind).toBe('shared-object-legacy');
  expect(object.placement).toEqual({ pinned: false });
});

// ── 7. the operator surfaces ────────────────────────────────────────────────

dbTest('moving the maximum through the admin config path writes an audit row with old and new', async () => {
  const admin = appAs({ role: 'admin', userId: 'usr_admin_cap', apiKeyId: null, orgId: null }, '/internal/admin', adminRoute as any);
  const put = await jsonOf(await admin.request(`/internal/admin/config/${K.VOLUME_CAPACITY_MAX_GIB}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 9 }),
  }));
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ ok: true, key: K.VOLUME_CAPACITY_MAX_GIB, old: 5, value: 9 });

  const rows = await pg!`SELECT action, resource_type, resource_id, metadata, actor_user_id
                           FROM audit_events
                          WHERE action = 'config.set' AND resource_id = ${K.VOLUME_CAPACITY_MAX_GIB}
                          ORDER BY created_at DESC LIMIT 1`;
  expect(rows).toHaveLength(1);
  expect(rows[0].resource_type).toBe('config');
  expect(rows[0].actor_user_id).toBe('usr_admin_cap');
  // Old AND new. "It changed" is not an audit record; "from what, to what" is.
  expect(rows[0].metadata.old).toBe(5);
  expect(rows[0].metadata.new).toBe(9);

  // The change is live immediately for admission, not only for the panel.
  const orgId = await grantedOrg();
  const host = await makeCapableHost();
  await createLocal(orgId, 9, host);
  expect((await pg!`SELECT size_gb FROM volumes WHERE org_id = ${orgId}`)[0].size_gb).toBe(9);

  // Out-of-bounds values are refused by the same registry that bounds every
  // other key, so the audited path cannot record an impossible ceiling.
  const refused = await jsonOf(await admin.request(`/internal/admin/config/${K.VOLUME_CAPACITY_MAX_GIB}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 999999 }),
  }));
  expect(refused.status).toBe(400);

  await setConfig(K.VOLUME_CAPACITY_MAX_GIB, 5, 'volumeCapacity.int.test');
  await loadConfig();
});

dbTest('the admin capacity panel reports the consequence of a lowered maximum', async () => {
  const orgId = await grantedOrg({ volumeCapacityMaxGib: 50 });
  await createSharedVolumeWithLimits({ id: `vol_capusage_a_${orgId}`, orgId, name: 'a', sizeGiB: 50, storageConfigFingerprint: FINGERPRINT });
  await createSharedVolumeWithLimits({ id: `vol_capusage_b_${orgId}`, orgId, name: 'b', sizeGiB: 4, storageConfigFingerprint: FINGERPRINT });
  await setOrgField(orgId, { volumeCapacityMaxGib: 5 });

  const usage = await volumeCapacityUsage(orgId);
  expect(usage.limits.maxGib).toBe(5);
  expect(usage.volumeCount).toBe(2);
  expect(usage.totalDeclaredGib).toBe(54);
  expect(usage.largestGib).toBe(50);
  expect(usage.overLimitCount).toBe(1);

  const admin = appAs({ role: 'admin', userId: 'usr_admin_cap', apiKeyId: null, orgId: null }, '/internal/admin', adminRoute as any);
  const panel = await jsonOf(await admin.request(`/internal/admin/volume-capacity.json?org_id=${orgId}`));
  expect(panel.status).toBe(200);
  expect(panel.body).toMatchObject({
    org_id: orgId,
    granted: true,
    effective: { default_gib: 5, max_gib: 5, unit: 'GiB', source: 'org_override' },
    usage: { volume_count: 2, total_declared_gib: 54, largest_gib: 50, over_limit_count: 1 },
  });
  expect(panel.body.hard_ceilings.volumeCapacityMaxGib).toBe(8192);
});

// ── 8. the gate is where it says it is ──────────────────────────────────────

dbTest('the capacity assertion runs on create and resize, and nowhere else', async () => {
  // A source assertion rather than a behavioural one, because the property is
  // an ABSENCE: attaching, detaching, reading and deleting a volume must never
  // consult the capacity policy, or a lowered maximum would strand data behind
  // a limit it was never meant to enforce.
  const source = await Bun.file(import.meta.dir + '/api/volumes.ts').text();
  // One assertion, reached through one helper. A second raw call site is how
  // two routes drift into two different rules.
  expect(source.match(/assertVolumeCapacityWithinMax\(/g) ?? []).toHaveLength(1);
  // Three call sites: the JuiceFS branch (after its replay probe), the two
  // drivers with no durable retry identity, and resize.
  expect(source.match(/refuseOversizedCapacity\(c,/g) ?? []).toHaveLength(3);

  const routeBody = (marker: string, end: string) => {
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf(end, start));
  };
  for (const body of [
    routeBody(".post('/:id/attach'", ".post('/:id/detach'"),
    routeBody(".post('/:id/detach'", ".delete('/:id'"),
    routeBody(".delete('/:id', async (c)", ".put('/:id/files'"),
  ]) {
    expect(body).not.toContain('refuseOversizedCapacity');
    expect(body).not.toContain('assertVolumeCapacityWithinMax');
  }

  // An already-accepted JuiceFS create must stay recoverable: the ceiling is
  // asserted AFTER the idempotency replay probe returns, never before it.
  const createRoute = routeBody(".post('/', async (c)", ".post('/bootstrap'");
  const replayAt = createRoute.indexOf('if (earlyReplay)');
  const assertAt = createRoute.indexOf('refuseOversizedCapacity(c,');
  expect(replayAt).toBeGreaterThan(-1);
  expect(assertAt).toBeGreaterThan(replayAt);
});
