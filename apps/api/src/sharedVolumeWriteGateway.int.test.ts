import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { db } from './db/client';
import { cfgBool, cfgJson, K, loadConfig, setConfig } from './config';
import { assertSharedAttachLimitsInTransaction, createSharedVolumeWithLimits, lockSharedVolumeOrgInTransaction } from './sharedVolumeQuota';
import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  abortSharedVolumeGatewayMutation,
  activateSharedVolumeWriteGateway,
  closeSharedVolumeWriteGateway,
  commitSharedVolumeGatewayMutation,
  openSharedVolumeWriteGateway,
  resetSharedVolumeWriteGatewayMetricsForTest,
  reserveSharedVolumeGatewayMutation,
  revokeOrphanedOpeningSharedVolumeGateways,
  sharedVolumeWriteGatewayMetricSnapshot,
} from './sharedVolumeWriteGateway';

let pg: ReturnType<typeof postgres> | null = null;
let overrides: Record<string, unknown> = {};
let originalObjectHashKey: string | undefined;
let originalPreviousObjectHashKeys: string | undefined;
let originalRwFlag = false;
const orgs: string[] = [];
// Hosts belong to no org, so the per-org teardown below never reaches them.
// Measured: this file left 20 hosts behind per run while passing 19/0, and
// admin.capacity-shape.int — which reads the hosts table — failed 3 of 5 on
// every run after the first. Tracked here and deleted last.
const hosts: string[] = [];
const fp = 'a'.repeat(64);
const gwfp = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(16);
  overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  originalObjectHashKey = process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  originalPreviousObjectHashKeys = process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS;
  originalRwFlag = cfgBool(K.SHARED_VOLUME_RW_MOUNTS_ENABLED);
  process.env.PT_GATEWAY_OBJECT_HASH_KEY = 'test-only-gateway-object-identity-key';
  await setConfig(K.SHARED_VOLUME_RW_MOUNTS_ENABLED, true, 'sharedVolumeWriteGateway.int.test');
  await loadConfig();
});

beforeEach(async () => {
  if (DB_READY) {
    resetSharedVolumeWriteGatewayMetricsForTest();
    await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, false, 'sharedVolumeWriteGateway.int.test.beforeEach');
  }
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, false, 'sharedVolumeWriteGateway.int.test.restore');
  if (originalObjectHashKey === undefined) delete process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  else process.env.PT_GATEWAY_OBJECT_HASH_KEY = originalObjectHashKey;
  if (originalPreviousObjectHashKeys === undefined) delete process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS;
  else process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS = originalPreviousObjectHashKeys;
  await setConfig(K.SHARED_VOLUME_RW_MOUNTS_ENABLED, originalRwFlag, 'sharedVolumeWriteGateway.int.test.restore');
  await setConfig(K.ORG_OVERRIDES, overrides, 'sharedVolumeWriteGateway.int.test.restore');
  for (const orgId of orgs) {
    // Gateway history is RESTRICT by design, so delete it in evidence order.
    await pg`DELETE FROM shared_volume_rw_targets WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
    await pg`DELETE FROM shared_volume_rw_multipart_parts WHERE capability_id IN (SELECT id FROM shared_volume_rw_capabilities WHERE org_id = ${orgId})`;
    await pg`DELETE FROM shared_volume_rw_multipart_uploads WHERE capability_id IN (SELECT id FROM shared_volume_rw_capabilities WHERE org_id = ${orgId})`;
    await pg`DELETE FROM shared_volume_rw_operations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM shared_volume_rw_capabilities WHERE org_id = ${orgId}`;
    await pg`UPDATE shared_volume_quota_reservations SET state = 'released' WHERE org_id = ${orgId}`;
    await pg`DELETE FROM shared_volume_quota_reservations WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_attachments WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM templates WHERE id LIKE ${`tpl_gw_${orgId}%`}`;
    await pg`DELETE FROM shared_volume_rate_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  for (const id of hosts) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

async function fixture(extra: Record<string, unknown> = {}, activate = true) {
  const orgId = await makeOrg(pg!); orgs.push(orgId);
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [orgId]: {
    tier: 't2', sharedVolumeAllowRwMount: true, sharedVolumeMaxRwAttachments: 1,
    sharedVolumeMaxMountedPerSandbox: 10, sharedVolumeMaxTotalGiB: 8,
    sharedVolumeMaxSizeGiB: 8, ...extra,
  } }, 'sharedVolumeWriteGateway.int.test');
  await loadConfig();
  const hostId = await makeHost(pg!, { state: 'ready' });
  hosts.push(hostId);
  await pg!`UPDATE hosts SET shared_volume_v = 1, shared_volume_config_fingerprint = ${fp},
    shared_volume_write_gateway_v = 1, shared_volume_write_gateway_fingerprint = ${gwfp}, last_heartbeat = now()
    WHERE id = ${hostId}`;
  const templateId = await makeTemplate(pg!, { id: `tpl_gw_${orgId}` });
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId });
  const volumeId = `vol_gw_${orgId}`;
  await createSharedVolumeWithLimits({ id: volumeId, orgId, name: `gateway-${orgId}`, sizeGiB: 1, storageConfigFingerprint: fp });
  const attachmentId = `att_gw_${orgId}`;
  await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/shared', '', 'rw', 'attached')`;
  const cap = await openSharedVolumeWriteGateway({ hostId, organizationId: orgId, volumeId, sandboxId, subpath: '', attachmentId, capabilityFingerprint: gwfp });
  const result = { orgId, hostId, sandboxId, templateId, volumeId, attachmentId, ...cap };
  if (activate) await activateSharedVolumeWriteGateway(identity(result));
  return result;
}

function identity(f: Awaited<ReturnType<typeof fixture>>) {
  return { hostId: f.hostId, organizationId: f.orgId, volumeId: f.volumeId, sandboxId: f.sandboxId, subpath: '', attachmentId: f.attachmentId, sessionId: f.capabilityId, capabilityGeneration: f.generation };
}
function mutation(f: Awaited<ReturnType<typeof fixture>>, spoolId: string, bytes = 10, objectDelta = 1) {
  return { ...identity(f), spoolId, hostRequestId: `req_${spoolId}`, kind: 'put' as const,
    objectKey: `file-${spoolId}`, requestedBytes: bytes, requestedObjectDelta: objectDelta, providerInflight: true };
}

dbTest('derives identity from attachment and fences stale capability generations', async () => {
  const f = await fixture();
  await expect(reserveSharedVolumeGatewayMutation({ ...mutation(f, 'spool_fence'), sessionId: 'svrwcap_wrong' }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });
  const first = await reserveSharedVolumeGatewayMutation(mutation(f, 'spool_fence'));
  expect(first.state).toBe('provider_inflight');
  await expect(reserveSharedVolumeGatewayMutation({ ...mutation(f, 'spool_fence', 11), requestedBytes: 11 }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_idempotency_mismatch' });
});

dbTest('attach and gateway reservation share org-then-volume lock order without deadlock', async () => {
  const f = await fixture();
  let orgLocked!: () => void;
  const orgLockHeld = new Promise<void>((resolve) => { orgLocked = resolve; });
  let releaseAttach!: () => void;
  const mayLockVolume = new Promise<void>((resolve) => { releaseAttach = resolve; });
  const attach = db.transaction(async (tx) => {
    await lockSharedVolumeOrgInTransaction(tx, f.orgId);
    orgLocked();
    await mayLockVolume;
    await tx.execute(sql`SELECT id FROM volumes WHERE id = ${f.volumeId} FOR UPDATE`);
    await assertSharedAttachLimitsInTransaction(tx, {
      orgId: f.orgId, volumeId: f.volumeId, sandboxId: f.sandboxId, mode: 'ro',
    });
  });
  await orgLockHeld;
  const reserve = reserveSharedVolumeGatewayMutation(mutation(f, 'lock_order', 0, 0));
  // Give the reservation transaction time to queue on the org advisory lock;
  // it must not acquire the volume first and form a cycle with attach.
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseAttach();
  const [, operation] = await Promise.race([
    Promise.all([attach, reserve]),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('org-volume lock order deadlocked')), 2_000)),
  ]);
  await abortSharedVolumeGatewayMutation({
    ...identity(f), spoolId: 'lock_order', hostRequestId: 'req_lock_order', operationId: operation.operationId,
    reservationId: operation.reservationId, providerNotApplied: true,
  });
});

dbTest('migration preflight refuses legacy duplicate live RW attachments without choosing a winner', async () => {
  const f = await fixture();
  const secondSandbox = await makeSandbox(pg!, { orgId: f.orgId, templateId: f.templateId, hostId: f.hostId });
  // 0066 is the canonical additive migration. It replaces 0065's global
  // one-writer index with a legacy-driver-only fence, so its own preflight
  // must still reject historical duplicate Local/object-FUSE writers before
  // creating the scoped index.
  const migration = readFileSync(join(import.meta.dir, '../drizzle/migrations/0066_juicefs_shared_volumes.sql'), 'utf8');
  const preflight = migration.match(/DO \$\$[\s\S]*?shared_volume_rw_duplicate_live_attachments[\s\S]*?END \$\$;/)?.[0];
  expect(preflight).toBeTruthy();
  let failure: any;
  try {
    await pg!.begin(async (tx) => {
      await tx`DROP INDEX volume_attachments_one_live_rw_per_legacy_volume_uq`;
      await tx`INSERT INTO volume_attachments
        (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
        VALUES (${`att_duplicate_${f.orgId}`}, ${f.volumeId}, ${secondSandbox}, ${f.hostId}, '/mnt/duplicate', '', 'rw', 'pending')`;
      await tx.unsafe(preflight!);
    });
  } catch (error) {
    failure = error;
  }
  expect(failure?.code).toBe('55000');
  expect(failure?.message).toContain('shared_volume_rw_duplicate_live_attachments');
  // The failed migration transaction rolls back both the synthetic duplicate
  // and DROP INDEX, leaving the current schema/invariant intact.
  const [index] = await pg!`SELECT to_regclass('volume_attachments_one_live_rw_per_legacy_volume_uq')::text AS name`;
  expect(index?.name).toBe('volume_attachments_one_live_rw_per_legacy_volume_uq');
});

dbTest('opening capabilities reject mutations, activate idempotently, and terminal zero-operation openings are revoked', async () => {
  const opening = await fixture({}, false);
  await expect(reserveSharedVolumeGatewayMutation(mutation(opening, 'spool_before_activate')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });
  expect(await activateSharedVolumeWriteGateway(identity(opening))).toEqual({ activated: true });
  expect(await activateSharedVolumeWriteGateway(identity(opening))).toEqual({ activated: true });
  await reserveSharedVolumeGatewayMutation(mutation(opening, 'spool_after_activate'));

  const orphan = await fixture({}, false);
  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = NOW() WHERE id = ${orphan.attachmentId}`;
  expect(await revokeOrphanedOpeningSharedVolumeGateways()).toBe(1);
  const [state] = await pg!`SELECT c.state, a.gateway_session_id
    FROM shared_volume_rw_capabilities c JOIN volume_attachments a ON a.id = c.attachment_id
    WHERE c.id = ${orphan.capabilityId}`;
  expect(state).toMatchObject({ state: 'revoked', gateway_session_id: null });
});

dbTest('activation rechecks direct-writer exclusion and cleanup survives sandbox stopping', async () => {
  const opening = await fixture({}, false);
  await pg!`INSERT INTO volume_write_leases (id, volume_id, expires_at)
    VALUES (${`lease_${opening.orgId}`}, ${opening.volumeId}, NOW() + INTERVAL '5 minutes')`;
  await expect(activateSharedVolumeWriteGateway(identity(opening)))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_write_barrier_active' });
  await pg!`DELETE FROM volume_write_leases WHERE volume_id = ${opening.volumeId}`;
  await expect(activateSharedVolumeWriteGateway(identity(opening))).resolves.toEqual({ activated: true });

  const operation = await reserveSharedVolumeGatewayMutation(mutation(opening, 'stop_cleanup', 0, 0));
  await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${opening.sandboxId}`;
  // New reservations remain fail-closed once lifecycle cleanup starts, while
  // the exact bound generation can still resolve and close existing work.
  await expect(reserveSharedVolumeGatewayMutation(mutation(opening, 'stop_new_write')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });
  await expect(abortSharedVolumeGatewayMutation({
    ...identity(opening), spoolId: 'stop_cleanup', hostRequestId: 'req_stop_cleanup',
    operationId: operation.operationId, reservationId: operation.reservationId, providerNotApplied: true,
  })).resolves.toMatchObject({ state: 'released', reservationHeld: false });
  await expect(closeSharedVolumeWriteGateway(identity(opening))).resolves.toEqual({ closed: true, outstanding: 0 });
});

dbTest('a nonterminal sandbox start replays but cannot mint gateway authority', async () => {
  const recovering = await fixture({}, false);
  await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${recovering.sandboxId}`;
  const replay = await openSharedVolumeWriteGateway({
    hostId: recovering.hostId, organizationId: recovering.orgId, volumeId: recovering.volumeId,
    sandboxId: recovering.sandboxId, subpath: '', attachmentId: recovering.attachmentId,
    capabilityFingerprint: gwfp,
  });
  expect(replay).toEqual({
    capabilityId: recovering.capabilityId, generation: recovering.generation, capabilityFingerprint: gwfp,
  });
  await expect(activateSharedVolumeWriteGateway(identity(recovering))).resolves.toEqual({ activated: true });
  await expect(reserveSharedVolumeGatewayMutation(mutation(recovering, 'starting_write')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });

  const fresh = await fixture({}, false);
  await pg!`UPDATE volume_attachments SET gateway_session_id = NULL WHERE id = ${fresh.attachmentId}`;
  await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${fresh.sandboxId}`;
  await expect(openSharedVolumeWriteGateway({
    hostId: fresh.hostId, organizationId: fresh.orgId, volumeId: fresh.volumeId,
    sandboxId: fresh.sandboxId, subpath: '', attachmentId: fresh.attachmentId,
    capabilityFingerprint: gwfp,
  })).rejects.toMatchObject({ code: 'shared_volume_gateway_host_ineligible' });
});

dbTest('capability-bound object hash key versions fail closed across replica drift and survive explicit rotation overlap', async () => {
  const f = await fixture();
  const oldKey = process.env.PT_GATEWAY_OBJECT_HASH_KEY!;
  try {
    process.env.PT_GATEWAY_OBJECT_HASH_KEY = 'different-test-replica-object-hash-key';
    delete process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS;
    await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_hash_drift')))
      .rejects.toMatchObject({ code: 'shared_volume_gateway_hash_key_version_unavailable' });

    process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS = JSON.stringify([oldKey]);
    const admitted = await reserveSharedVolumeGatewayMutation(mutation(f, 'spool_hash_rotation_overlap'));
    expect(admitted.state).toBe('provider_inflight');
  } finally {
    process.env.PT_GATEWAY_OBJECT_HASH_KEY = oldKey;
    delete process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS;
  }
});

dbTest('committed replays return durable accounting instead of caller-supplied deltas', async () => {
  const f = await fixture();
  const reservation = await reserveSharedVolumeGatewayMutation(mutation(f, 'spool_replay', 10));
  const committed = await commitSharedVolumeGatewayMutation({
    ...identity(f), spoolId: 'spool_replay', hostRequestId: 'req_spool_replay',
    operationId: reservation.operationId, reservationId: reservation.reservationId,
    actualBytesDelta: 10, actualObjectDelta: 1, providerEvidence: true,
  });
  expect(committed).toMatchObject({ state: 'committed', actualBytesDelta: 10, actualObjectDelta: 1 });

  const replay = await commitSharedVolumeGatewayMutation({
    ...identity(f), spoolId: 'spool_replay', hostRequestId: 'req_spool_replay',
    operationId: reservation.operationId, reservationId: reservation.reservationId,
    actualBytesDelta: -999, actualObjectDelta: -999, providerEvidence: true,
  });
  expect(replay).toMatchObject({ state: 'committed', actualBytesDelta: 10, actualObjectDelta: 1 });
  const usage = await pg!`SELECT usage_bytes, object_count FROM volumes WHERE id = ${f.volumeId}`;
  expect(Number(usage[0].usage_bytes)).toBe(10);
  expect(Number(usage[0].object_count)).toBe(1);
});

dbTest('atomic reservations and object-count enforcement reject the losing writer', async () => {
  const f = await fixture({ sharedVolumeMaxTotalGiB: 1, sharedVolumeMaxSizeGiB: 1 });
  const bytes = 700 * 1024 * 1024;
  const outcomes = await Promise.allSettled([
    reserveSharedVolumeGatewayMutation(mutation(f, 'spool_quota_a', bytes)),
    reserveSharedVolumeGatewayMutation(mutation(f, 'spool_quota_b', bytes)),
  ]);
  expect(outcomes.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  await pg!`UPDATE volumes SET object_count = 100000 WHERE id = ${f.volumeId}`;
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_objects', 1, 1)))
    .rejects.toMatchObject({ code: 'shared_volume_object_limit' });
});

dbTest('the database admits only one live RW attachment while two sandboxes race', async () => {
  const f = await fixture();
  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = now() WHERE id = ${f.attachmentId}`;
  const templateId = await makeTemplate(pg!, { id: `tpl_gw_${f.orgId}_race` });
  const otherSandbox = await makeSandbox(pg!, { orgId: f.orgId, templateId, hostId: f.hostId });
  const attempts = await Promise.allSettled([
    pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
      VALUES (${`att_race_a_${f.orgId}`}, ${f.volumeId}, ${otherSandbox}, ${f.hostId}, '/mnt/a', '', 'rw', 'pending')`,
    pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
      VALUES (${`att_race_b_${f.orgId}`}, ${f.volumeId}, ${otherSandbox}, ${f.hostId}, '/mnt/b', '', 'rw', 'pending')`,
  ]);
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
});

dbTest('one RW and one RO can coexist and swap roles only after the writer detaches', async () => {
  const f = await fixture();
  const templateId = await makeTemplate(pg!, { id: `tpl_gw_${f.orgId}_roles` });
  const readerSandbox = await makeSandbox(pg!, { orgId: f.orgId, templateId, hostId: f.hostId });
  const readerAttachment = `att_reader_${f.orgId}`;
  await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
    VALUES (${readerAttachment}, ${f.volumeId}, ${readerSandbox}, ${f.hostId}, '/mnt/shared', '', 'ro', 'attached')`;

  await expect((async () => pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
    VALUES (${`att_second_writer_${f.orgId}`}, ${f.volumeId}, ${readerSandbox}, ${f.hostId}, '/mnt/writer', '', 'rw', 'pending')`)()).rejects.toMatchObject({ code: '23505' });

  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = now() WHERE id = ${f.attachmentId}`;
  await pg!`UPDATE volume_attachments SET state = 'detached', detached_at = now() WHERE id = ${readerAttachment}`;
  await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
    VALUES (${`att_swapped_writer_${f.orgId}`}, ${f.volumeId}, ${readerSandbox}, ${f.hostId}, '/mnt/shared', '', 'rw', 'pending')`;
  await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
    VALUES (${`att_swapped_reader_${f.orgId}`}, ${f.volumeId}, ${f.sandboxId}, ${f.hostId}, '/mnt/shared', '', 'ro', 'pending')`;
});

dbTest('multipart replacement, abort, and ambiguous outcomes retain or release reservations correctly', async () => {
  const f = await fixture();
  const create = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_create', hostRequestId: 'req_create', kind: 'multipart_create', objectKey: 'large', requestedBytes: 0, requestedObjectDelta: 1, existingBytes: 0, existingObject: false, providerInflight: true });
  expect(create.virtualUploadId).toStartWith('svrwup_');
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_create', hostRequestId: 'req_create', operationId: create.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const part1 = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_part_1', hostRequestId: 'req_part_1', kind: 'multipart_upload_part', objectKey: 'large', requestedBytes: 10, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, partNumber: 1, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_part_1', hostRequestId: 'req_part_1', operationId: part1.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const replacement = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_part_1_replace', hostRequestId: 'req_part_1_replace', kind: 'multipart_upload_part', objectKey: 'large', requestedBytes: 15, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, partNumber: 1, providerInflight: true });
  expect(replacement.reservedBytes).toBe(5);
  await abortSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_part_1_replace', hostRequestId: 'req_part_1_replace', operationId: replacement.operationId, ambiguous: true });
  const held = await pg!`SELECT state FROM shared_volume_quota_reservations WHERE id = ${replacement.reservationId}`;
  expect(held[0].state).toBe('ambiguous');
  const abort = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_abort', hostRequestId: 'req_abort', kind: 'multipart_abort', objectKey: 'large', requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_abort', hostRequestId: 'req_abort', operationId: abort.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true, virtualUploadId: create.virtualUploadId! });
  const released = await pg!`SELECT count(*)::int AS n FROM shared_volume_quota_reservations WHERE org_id = ${f.orgId} AND state = 'released'`;
  expect(released[0].n).toBeGreaterThan(0);
  const [createReservation] = await pg!`SELECT r.state FROM shared_volume_rw_operations o JOIN shared_volume_quota_reservations r ON r.id = o.reservation_id WHERE o.id = ${create.operationId}`;
  expect(createReservation.state).toBe('released');
});

dbTest('virtual multipart create commits before provider work, then part and complete account once', async () => {
  const f = await fixture();
  const create = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_create', hostRequestId: 'req_virtual_create', kind: 'multipart_create', objectKey: 'complete-me', requestedBytes: 0, requestedObjectDelta: 1, existingBytes: 0, existingObject: false, providerInflight: true });
  const virtualUploadId = create.virtualUploadId!;
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_create', hostRequestId: 'req_virtual_create', operationId: create.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const part = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_part', hostRequestId: 'req_virtual_part', kind: 'multipart_upload_part', objectKey: 'complete-me', requestedBytes: 12, requestedObjectDelta: 0, virtualUploadId, partNumber: 1, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_part', hostRequestId: 'req_virtual_part', operationId: part.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const other = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_other', hostRequestId: 'req_virtual_other', kind: 'multipart_create', objectKey: 'other-target', requestedBytes: 0, requestedObjectDelta: 1, existingBytes: 0, existingObject: false, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_other', hostRequestId: 'req_virtual_other', operationId: other.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const complete = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_complete', hostRequestId: 'req_virtual_complete', kind: 'multipart_complete', objectKey: 'complete-me', requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId, completionParts: [{ partNumber: 1, etag: 'test-etag' }], providerInflight: true });
  await expect(commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_complete', hostRequestId: 'req_virtual_complete', operationId: complete.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true, virtualUploadId: other.virtualUploadId! }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_multipart_binding_mismatch' });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_virtual_complete', hostRequestId: 'req_virtual_complete', operationId: complete.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true, virtualUploadId });
  const [volume] = await pg!`SELECT usage_bytes, object_count FROM volumes WHERE id = ${f.volumeId}`;
  expect(Number(volume.usage_bytes)).toBe(12);
  expect(Number(volume.object_count)).toBe(1);
});

dbTest('new, overwrite grow/shrink, copy, and delete apply exact logical accounting', async () => {
  const f = await fixture();
  let sequence = 0;
  const write = async (objectKey: string, bytes: number, existingBytes: number, existingObject: boolean) => {
    const id = `account_${sequence++}`;
    const create = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_create`, hostRequestId: `${id}_create`, kind: 'multipart_create', objectKey, requestedBytes: 0, requestedObjectDelta: existingObject ? 0 : 1, existingBytes, existingObject, providerInflight: true });
    await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_create`, hostRequestId: `${id}_create`, operationId: create.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
    const part = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_part`, hostRequestId: `${id}_part`, kind: 'multipart_upload_part', objectKey, requestedBytes: bytes, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, partNumber: 1, providerInflight: true });
    await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_part`, hostRequestId: `${id}_part`, operationId: part.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
    const complete = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_complete`, hostRequestId: `${id}_complete`, kind: 'multipart_complete', objectKey, requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, completionParts: [{ partNumber: 1, etag: `${id}_etag` }], providerInflight: true });
    await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: `${id}_complete`, hostRequestId: `${id}_complete`, operationId: complete.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true, virtualUploadId: create.virtualUploadId! });
  };
  const usage = async () => {
    const [row] = await pg!`SELECT usage_bytes, object_count FROM volumes WHERE id = ${f.volumeId}`;
    return { bytes: Number(row.usage_bytes), objects: Number(row.object_count) };
  };

  await write('primary', 10, 0, false);
  expect(await usage()).toEqual({ bytes: 10, objects: 1 });
  await write('primary', 15, 10, true);
  expect(await usage()).toEqual({ bytes: 15, objects: 1 });
  await write('primary', 4, 15, true);
  expect(await usage()).toEqual({ bytes: 4, objects: 1 });

  const copyNew = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_copy_new', hostRequestId: 'account_copy_new', kind: 'copy', objectKey: 'copy', sourceKey: 'primary', requestedBytes: 4, requestedObjectDelta: 1, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_copy_new', hostRequestId: 'account_copy_new', operationId: copyNew.operationId, actualBytesDelta: 4, actualObjectDelta: 1, providerEvidence: true });
  expect(await usage()).toEqual({ bytes: 8, objects: 2 });

  await write('primary', 9, 4, true);
  const copyOverwrite = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_copy_overwrite', hostRequestId: 'account_copy_overwrite', kind: 'copy', objectKey: 'copy', sourceKey: 'primary', requestedBytes: 5, requestedObjectDelta: 0, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_copy_overwrite', hostRequestId: 'account_copy_overwrite', operationId: copyOverwrite.operationId, actualBytesDelta: 5, actualObjectDelta: 0, providerEvidence: true });
  expect(await usage()).toEqual({ bytes: 18, objects: 2 });

  const remove = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_delete', hostRequestId: 'account_delete', kind: 'delete', objectKey: 'copy', requestedBytes: 0, requestedObjectDelta: 0, providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'account_delete', hostRequestId: 'account_delete', operationId: remove.operationId, actualBytesDelta: -9, actualObjectDelta: -1, providerEvidence: true });
  expect(await usage()).toEqual({ bytes: 9, objects: 1 });
});

dbTest('emergency lock blocks growth but preserves deletion and close refuses unresolved work', async () => {
  const f = await fixture();
  const pending = await reserveSharedVolumeGatewayMutation(mutation(f, 'spool_close'));
  await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, true, 'sharedVolumeWriteGateway.int.test');
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_locked')))
    .rejects.toMatchObject({ code: 'shared_volume_emergency_write_lock' });
  await expect(reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_delete', hostRequestId: 'req_delete', kind: 'delete', objectKey: 'old', requestedBytes: 0, requestedObjectDelta: 0, providerInflight: true })).resolves.toMatchObject({ state: 'provider_inflight' });
  expect((await closeSharedVolumeWriteGateway(identity(f))).closed).toBeFalse();
  await abortSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_close', hostRequestId: 'req_spool_close', operationId: pending.operationId, ambiguous: true });
  await setConfig(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK, false, 'sharedVolumeWriteGateway.int.test.restore');
});

dbTest('a lost close acknowledgement replays the exact generation without reviving its writer', async () => {
  const f = await fixture();
  // The first call models CP committing before the host loses the HTTP reply.
  // Replaying the identical host-bound identity must converge, not make the
  // detached backend look live again or issue another capability generation.
  expect(await closeSharedVolumeWriteGateway(identity(f))).toEqual({ closed: true, outstanding: 0 });
  expect(await closeSharedVolumeWriteGateway(identity(f))).toEqual({ closed: true, outstanding: 0 });
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_after_lost_close')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });
  const [cap] = await pg!`SELECT state, generation, closed_at FROM shared_volume_rw_capabilities WHERE id = ${f.capabilityId}`;
  const [attachment] = await pg!`SELECT gateway_session_id, gateway_generation FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(cap.state).toBe('closed');
  expect(String(cap.generation)).toBe(f.generation);
  expect(cap.closed_at).toBeTruthy();
  expect(attachment.gateway_session_id).toBe(f.capabilityId);
  expect(String(attachment.gateway_generation)).toBe(f.generation);
});

dbTest('lowering quota below accounted usage blocks growth while an authorized delete remains available', async () => {
  const f = await fixture();
  await pg!`UPDATE volumes SET usage_bytes = ${1024 ** 3} WHERE id = ${f.volumeId}`;
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_over_quota', 1)))
    .rejects.toMatchObject({ code: 'shared_volume_volume_quota' });
  await expect(reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_over_quota_delete', hostRequestId: 'req_over_quota_delete', kind: 'delete', objectKey: 'remove-me', requestedBytes: 0, requestedObjectDelta: 0, providerInflight: true }))
    .resolves.toMatchObject({ state: 'provider_inflight' });
});

dbTest('a virtual multipart upload retains its destination fence through completion and binds a durable selected manifest', async () => {
  const f = await fixture();
  const create = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_create', hostRequestId: 'req_target_create', kind: 'multipart_create', objectKey: 'same-target', requestedBytes: 0, requestedObjectDelta: 1, existingBytes: 0, existingObject: false });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_create', hostRequestId: 'req_target_create', operationId: create.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_overtake', 1, 1) as any))
    .resolves.toBeDefined();
  // The above uses a different key. The live upload's own key cannot be
  // overtaken by a direct write after virtual initiation succeeded.
  await expect(reserveSharedVolumeGatewayMutation({ ...mutation(f, 'spool_overtake_same'), objectKey: 'same-target' }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_target_ambiguous' });
  const part = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_part', hostRequestId: 'req_target_part', kind: 'multipart_upload_part', objectKey: 'same-target', requestedBytes: 8, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, partNumber: 1 });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_part', hostRequestId: 'req_target_part', operationId: part.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true });
  const complete = await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_complete', hostRequestId: 'req_target_complete', kind: 'multipart_complete', objectKey: 'same-target', requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, completionParts: [{ partNumber: 1, etag: 'etag-a' }] });
  await expect(reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_complete', hostRequestId: 'req_target_complete', kind: 'multipart_complete', objectKey: 'same-target', requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, completionParts: [{ partNumber: 1, etag: 'etag-b' }] }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_idempotency_mismatch' });
  await reserveSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_complete', hostRequestId: 'req_target_complete', kind: 'multipart_complete', objectKey: 'same-target', requestedBytes: 0, requestedObjectDelta: 0, virtualUploadId: create.virtualUploadId!, completionParts: [{ partNumber: 1, etag: 'etag-a' }], providerInflight: true });
  await commitSharedVolumeGatewayMutation({ ...identity(f), spoolId: 'spool_target_complete', hostRequestId: 'req_target_complete', operationId: complete.operationId, actualBytesDelta: 0, actualObjectDelta: 0, providerEvidence: true, virtualUploadId: create.virtualUploadId! });
  await expect(reserveSharedVolumeGatewayMutation({ ...mutation(f, 'spool_after_complete'), objectKey: 'same-target' }))
    .resolves.toBeDefined();
  const metrics = sharedVolumeWriteGatewayMetricSnapshot();
  expect(metrics.reservations).toBeGreaterThanOrEqual(5);
  expect(metrics.commits).toBeGreaterThanOrEqual(3);
  expect(metrics.rejected.shared_volume_gateway_target_ambiguous).toBe(1);
});

dbTest('fresh ready host, decoded confinement, dedicated hash key, and lifecycle cleanup remain fail-closed', async () => {
  const f = await fixture();
  await expect(reserveSharedVolumeGatewayMutation({ ...mutation(f, 'spool_encoded_escape'), objectKey: '%2e%2e/escape' }))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_invalid_path' });
  const saved = process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  delete process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_no_hash_key')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_hash_key_unavailable' });
  process.env.PT_GATEWAY_OBJECT_HASH_KEY = saved;
  await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${f.hostId}`;
  await expect(reserveSharedVolumeGatewayMutation(mutation(f, 'spool_draining_host')))
    .rejects.toMatchObject({ code: 'shared_volume_gateway_stale_capability' });
  await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${f.hostId}`;
  expect((await closeSharedVolumeWriteGateway(identity(f))).closed).toBeTrue();
  // Capability ledger rows deliberately retain text identity only.  Normal
  // attachment/sandbox/host cleanup therefore remains possible while org and
  // volume history retain their restrictive evidence FKs.
  await pg!`DELETE FROM volume_attachments WHERE id = ${f.attachmentId}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${f.sandboxId}`;
  await pg!`DELETE FROM hosts WHERE id = ${f.hostId}`;
  const [cap] = await pg!`SELECT count(*)::int AS n FROM shared_volume_rw_capabilities WHERE id = ${f.capabilityId}`;
  expect(cap.n).toBe(1);
  expect(sharedVolumeWriteGatewayMetricSnapshot().rejected.shared_volume_gateway_stale_capability).toBeGreaterThan(0);
});
