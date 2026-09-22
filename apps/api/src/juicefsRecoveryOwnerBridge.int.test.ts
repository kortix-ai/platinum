import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { juicefsOperationResolveRoute } from './api/cluster';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';
import { reconcileJuicefsVolumeOperations } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>;
let orgId: string, hostId: string, templateId: string;
let sequence = 0;
const bootstrapFingerprint = 'a'.repeat(64);
const fingerprint = 'b'.repeat(64);
const unique = (kind: string) => `jfbridge_${kind}_${process.pid}_${sequence++}`;
const priorEnv = {
  PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT,
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, {
    PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev',
    PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapFingerprint,
  });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapFingerprint}, ${fingerprint}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')
    ON CONFLICT (namespace) DO UPDATE SET bootstrap_config_fingerprint = EXCLUDED.bootstrap_config_fingerprint,
      config_fingerprint = EXCLUDED.config_fingerprint, storage_identity_hash = EXCLUDED.storage_identity_hash,
      filesystem_name = EXCLUDED.filesystem_name, filesystem_uuid = EXCLUDED.filesystem_uuid, state = EXCLUDED.state`;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_snapshot_v = 2, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now(),
    cpu_allocated = 7, ram_allocated_mb = 900, disk_allocated_gb = 11 WHERE id = ${hostId}`;
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await pg.end();
});

function app() {
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'admin' }); await next(); });
  app.route('/internal/admin/volumes/operations', juicefsOperationResolveRoute);
  app.route('/internal/admin/volumes/recovery', juicefsRecoveryAdminRoute);
  return app;
}

type HistoricalSeed = {
  sandboxId: string; volumeId: string; attachmentId: string; parentId: string; snapshotId: string; childId: string; commandId: string;
};

async function seedHistoricalDeletedCheckpoint(options: { parentSnapshotId?: string; childExpected?: Record<string, unknown>; legacyWithoutNamespaceFingerprint?: boolean; statusFingerprint?: string } = {}): Promise<HistoricalSeed> {
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'deleted' });
  const volumeId = unique('vol'), attachmentId = unique('att'), parentId = unique('parent');
  const snapshotId = unique('snap'), childId = unique('child'), commandId = unique('status');
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${sandboxId}`;
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation, inode_quota, storage_config_fingerprint,
    write_locked, deleted_at, snapshotting_at, snapshot_operation, snapshot_operation_id, snapshot_operation_run_id)
    VALUES (${volumeId}, ${orgId}, 5, 'deleted', ${volumeId}, 'shared', 'juicefs', 1, 100000, ${fingerprint},
      false, now(), NULL, NULL, NULL, NULL)`;
  await pg`INSERT INTO volume_snapshots (id, org_id, volume_id, type, driver, state, source_generation, reserved_bytes, reserved_inodes, deleted_at)
    VALUES (${snapshotId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 'deleted', 1, 1073741824, 1000, now())`;
  await pg`INSERT INTO volume_attachments
    (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at, detached_at, checkpoint_lease_id, operation_command_id)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/shared', 'rw', 'detached', 'juicefs', 1, now(), now(), ${parentId}, ${commandId})`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, snapshot_id, kind, idempotency_key, request_hash, state, manual_required_at, manual_resolution, expected, result)
    VALUES (${parentId}, ${orgId}, ${volumeId}, ${options.parentSnapshotId ?? snapshotId}, 'checkpoint', ${parentId}, ${'d'.repeat(64)}, 'failed', now(), 'attachment_transport',
      ${pg.json({ volumeId, sourceGeneration: 1, volumeGeneration: 1 })}, NULL)`;
  const expected = { attachmentId, volumeId, sandboxId, mountPath: '/mnt/shared', subpath: '', mode: 'rw',
    quotaBytes: 5 * 1073741824, inodeQuota: 100000, volumeGeneration: 1, attachEpoch: 1, checkpointLeaseId: parentId,
    checkpointStage: 'quiesce', namespaceFingerprint: fingerprint, ...options.childExpected };
  if (options.legacyWithoutNamespaceFingerprint) Reflect.deleteProperty(expected, 'namespaceFingerprint');
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected, manual_required_at, manual_resolution)
    VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'quiesce', ${childId}, ${'e'.repeat(64)}, 'uncertain', ${commandId},
      ${pg.json(expected)}, now(), 'attachment_transport')`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, finished_at)
    VALUES (${commandId}, ${hostId}, 'volume.juicefs_status', ${pg.json({ operationId: childId })}, 'done',
      ${pg.json({ operationId: childId, kind: 'checkpoint_quiesce', commandOp: 'volume.juicefs_checkpoint_quiesce', state: 'manual_required',
        resolution: 'attachment_transport', organizationId: orgId, volumeId, attachmentId, volumeGeneration: 1, attachEpoch: 1,
        namespaceFingerprint: options.statusFingerprint ?? fingerprint, checkpointLeaseId: parentId })}, now())`;
  return { sandboxId, volumeId, attachmentId, parentId, snapshotId, childId, commandId };
}

const resolveHistorical = (parentId: string) => app().request(`/internal/admin/volumes/operations/${parentId}/resolve`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
});

dbTest('a tombstoned failed checkpoint resumes exactly one historical barrier and never republishes it', async () => {
  const seeded = await seedHistoricalDeletedCheckpoint();
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  const [resume] = await pg`SELECT o.id AS operation_id, o.expected, c.id AS command_id, c.op, c.payload
    FROM juicefs_volume_operations o JOIN host_commands c ON c.id = o.command_id
    WHERE o.volume_id = ${seeded.volumeId} AND o.expected->>'checkpointStage' = 'resume'`;
  expect(resume).toBeDefined();
  expect(resume.op).toBe('volume.juicefs_checkpoint_resume');
  expect(resume.expected).toMatchObject({ historicalDeletedCheckpoint: true, checkpointLeaseId: seeded.parentId,
    quiesceOperationId: seeded.childId, attachmentId: seeded.attachmentId, attachEpoch: 1 });
  const [counts] = await pg`SELECT count(*)::int AS operations, count(DISTINCT command_id)::int AS commands
    FROM juicefs_volume_operations WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
  expect(counts).toMatchObject({ operations: 1, commands: 1 });
  const [parent] = await pg`SELECT state, command_id, result FROM juicefs_volume_operations WHERE id = ${seeded.parentId}`;
  expect(parent).toMatchObject({ state: 'failed', command_id: null, result: null });
  const [before] = await pg`SELECT state, deleted_at, write_locked, snapshot_operation_run_id FROM volumes WHERE id = ${seeded.volumeId}`;
  expect(before).toMatchObject({ state: 'deleted', write_locked: false, snapshot_operation_run_id: null });
  expect(before.deleted_at).not.toBeNull();
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    attachmentId: seeded.attachmentId, volumeId: seeded.volumeId, organizationId: orgId, volumeGeneration: 1, attachEpoch: 1,
    checkpointLeaseId: seeded.parentId, resumed: true, attachmentAbsent: true,
  })} WHERE id = ${resume.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [completed] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${resume.operation_id}`;
  expect(completed.state).toBe('succeeded');
  const [released] = await pg`SELECT state, checkpoint_lease_id, operation_command_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(released).toMatchObject({ state: 'detached', checkpoint_lease_id: null, operation_command_id: null });
  const [volume] = await pg`SELECT state, deleted_at, write_locked, snapshot_operation_run_id FROM volumes WHERE id = ${seeded.volumeId}`;
  const [snapshot] = await pg`SELECT state, deleted_at FROM volume_snapshots WHERE id = ${seeded.snapshotId}`;
  expect(volume).toMatchObject({ state: 'deleted', write_locked: false, snapshot_operation_run_id: null });
  expect(volume.deleted_at).not.toBeNull(); expect(snapshot.state).toBe('deleted'); expect(snapshot.deleted_at).not.toBeNull();
});

dbTest('a fingerprint-absent legacy child resumes only through its authenticated status receipt and replays after lease release', async () => {
  const seeded = await seedHistoricalDeletedCheckpoint({ legacyWithoutNamespaceFingerprint: true });
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  const [resume] = await pg`SELECT o.id AS operation_id, c.id AS command_id FROM juicefs_volume_operations o
    JOIN host_commands c ON c.id = o.command_id WHERE o.volume_id = ${seeded.volumeId} AND o.expected->>'checkpointStage' = 'resume'`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    attachmentId: seeded.attachmentId, volumeId: seeded.volumeId, organizationId: orgId, volumeGeneration: 1, attachEpoch: 1,
    checkpointLeaseId: seeded.parentId, resumed: true, attachmentAbsent: true,
  })} WHERE id = ${resume.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [completed] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${resume.operation_id}`;
  const [released] = await pg`SELECT checkpoint_lease_id, operation_command_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(completed.state).toBe('succeeded');
  expect(released).toMatchObject({ checkpoint_lease_id: null, operation_command_id: null });
  // The historical parent still has no lease. Replay must return its completed
  // child rather than attempting a new dispatch or treating that cleared lease
  // as evidence that the original authenticated recovery changed.
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  const [counts] = await pg`SELECT count(*)::int AS operations, count(DISTINCT command_id)::int AS commands
    FROM juicefs_volume_operations WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
  expect(counts).toMatchObject({ operations: 1, commands: 1 });

  const conflicting = await seedHistoricalDeletedCheckpoint({ childExpected: { namespaceFingerprint: 'f'.repeat(64) } });
  expect((await resolveHistorical(conflicting.parentId)).status).toBe(409);
  const unauthenticated = await seedHistoricalDeletedCheckpoint({ legacyWithoutNamespaceFingerprint: true, statusFingerprint: 'e'.repeat(64) });
  expect((await resolveHistorical(unauthenticated.parentId)).status).toBe(409);
});

dbTest('historical recovery fails closed for a substituted child tuple, duplicate child, or newer publication', async () => {
  const tuple = await seedHistoricalDeletedCheckpoint({ childExpected: { attachmentId: 'att_substituted' } });
  expect((await resolveHistorical(tuple.parentId)).status).toBe(409);

  const ambiguous = await seedHistoricalDeletedCheckpoint();
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, expected, manual_required_at, manual_resolution)
    VALUES (${unique('child_duplicate')}, ${orgId}, ${ambiguous.volumeId}, ${ambiguous.attachmentId}, ${hostId}, 'quiesce', ${unique('dup')}, ${'f'.repeat(64)},
      'uncertain', ${pg.json({ attachmentId: ambiguous.attachmentId, volumeId: ambiguous.volumeId, volumeGeneration: 1, attachEpoch: 1,
        checkpointLeaseId: ambiguous.parentId, checkpointStage: 'quiesce', namespaceFingerprint: fingerprint })}, now(), 'attachment_transport')`;
  expect((await resolveHistorical(ambiguous.parentId)).status).toBe(409);

  const newer = await seedHistoricalDeletedCheckpoint();
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, kind, idempotency_key, request_hash, state, expected, result, created_at)
    VALUES (${unique('newer_checkpoint')}, ${orgId}, ${newer.volumeId}, 'checkpoint', ${unique('newer')}, ${'1'.repeat(64)}, 'succeeded',
      ${pg.json({ volumeId: newer.volumeId, volumeGeneration: 1, sourceGeneration: 1 })}, ${pg.json({ checkpointCloneOutcome: 'succeeded' })}, now() + interval '1 second')`;
  expect((await resolveHistorical(newer.parentId)).status).toBe(409);
});

dbTest('historical completion leaves a detached tombstone fenced without authenticated absence', async () => {
  const seeded = await seedHistoricalDeletedCheckpoint();
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  const [resume] = await pg`SELECT o.id AS operation_id, c.id AS command_id FROM juicefs_volume_operations o
    JOIN host_commands c ON c.id = o.command_id WHERE o.volume_id = ${seeded.volumeId} AND o.expected->>'checkpointStage' = 'resume'`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    attachmentId: seeded.attachmentId, volumeId: seeded.volumeId, organizationId: orgId, volumeGeneration: 1, attachEpoch: 1,
    checkpointLeaseId: seeded.parentId, resumed: true,
  })} WHERE id = ${resume.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${resume.operation_id}`;
  const [attachment] = await pg`SELECT state, checkpoint_lease_id, operation_command_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(operation.state).toBe('uncertain');
  expect(attachment).toMatchObject({ state: 'detached', checkpoint_lease_id: seeded.parentId, operation_command_id: resume.command_id });
});

dbTest('historical completion CASes only the original deleted attachment lease', async () => {
  const seeded = await seedHistoricalDeletedCheckpoint();
  expect((await resolveHistorical(seeded.parentId)).status).toBe(202);
  const [resume] = await pg`SELECT o.id AS operation_id, c.id AS command_id FROM juicefs_volume_operations o
    JOIN host_commands c ON c.id = o.command_id WHERE o.volume_id = ${seeded.volumeId} AND o.expected->>'checkpointStage' = 'resume'`;
  await pg`UPDATE volume_attachments SET checkpoint_lease_id = 'checkpoint_newer_lease' WHERE id = ${seeded.attachmentId}`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    attachmentId: seeded.attachmentId, volumeId: seeded.volumeId, organizationId: orgId, volumeGeneration: 1, attachEpoch: 1,
    checkpointLeaseId: seeded.parentId, resumed: true, attachmentAbsent: true,
  })} WHERE id = ${resume.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${resume.operation_id}`;
  const [attachment] = await pg`SELECT state, checkpoint_lease_id, operation_command_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(operation.state).toBe('uncertain');
  expect(attachment).toMatchObject({ state: 'detached', checkpoint_lease_id: 'checkpoint_newer_lease', operation_command_id: resume.command_id });
});

dbTest('deleted sandbox cleanup retries its exact owner once without releasing host capacity', async () => {
  const sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'deleted' });
  const commandId = unique('cleanup');
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandboxId}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, attempts, error_message, finished_at)
    VALUES (${commandId}, ${hostId}, ${sandboxId}, 'sandbox.delete', ${pg.json({ sandboxId })}, 'failed', 2, 'lost callback', now())`;
  const retry = () => app().request(`/internal/admin/volumes/recovery/sandboxes/${sandboxId}/delete-retry`, { method: 'POST' });
  expect((await retry()).status).toBe(202);
  expect((await retry()).status).toBe(200);
  const [owner] = await pg`SELECT id, status, attempts, payload FROM host_commands WHERE id = ${commandId}`;
  expect(owner).toMatchObject({ id: commandId, status: 'pending', attempts: 3 });
  expect(owner.payload).toMatchObject({ sandboxId, recoveryRetry: { priorStatus: 'failed' } });
  const [counts] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.delete'`;
  const [capacity] = await pg`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${hostId}`;
  expect(counts.n).toBe(1); expect(capacity).toMatchObject({ cpu_allocated: 7, ram_allocated_mb: 900, disk_allocated_gb: 11 });
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${commandId}`;
  expect((await retry()).status).toBe(200);
  const [after] = await pg`SELECT attempts FROM host_commands WHERE id = ${commandId}`;
  expect(after.attempts).toBe(3);
});
