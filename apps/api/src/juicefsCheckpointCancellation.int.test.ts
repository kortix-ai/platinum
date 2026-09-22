import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dispatchPendingJuicefsCheckpoints, requestJuicefsCheckpointCancellation } from './juicefsCheckpointDispatch';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { juicefsOperationResolveRoute } from './api/cluster';
import { volumesRoute } from './api/volumes';

let pg: ReturnType<typeof postgres>;
let orgId: string, hostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const fingerprint = 'b'.repeat(64);
const unique = (kind: string) => `jfcancel_${kind}_${process.pid}_${sequence++}`;
const priorEnv = {
  PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT,
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'a'.repeat(64) });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${'a'.repeat(64)}, ${fingerprint}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_snapshot_v = 2, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now() WHERE id = ${hostId}`;
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await pg.end();
});

async function seedCheckpoint(withChild = true, legacyParent = false) {
  const volumeId = unique('vol'), attachmentId = unique('att'), parentId = unique('parent'), snapshotId = unique('snap'), childId = unique('child'), commandId = unique('cmd');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation, inode_quota, storage_config_fingerprint,
    write_locked, snapshotting_at, snapshot_operation, snapshot_operation_id, snapshot_operation_run_id)
    VALUES (${volumeId}, ${orgId}, 1, 'available', ${volumeId}, 'shared', 'juicefs', 1, 1000, ${fingerprint}, true, now(), 'create', ${snapshotId}, ${parentId})`;
  await pg`INSERT INTO volume_snapshots (id, org_id, volume_id, type, driver, state, source_generation, reserved_bytes, reserved_inodes)
    VALUES (${snapshotId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 'creating', 1, 1073741824, 1000)`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, snapshot_id, kind, idempotency_key, request_hash, state, manual_required_at, manual_resolution, expected)
    VALUES (${parentId}, ${orgId}, ${volumeId}, ${snapshotId}, 'checkpoint', ${parentId}, ${'a'.repeat(64)}, 'uncertain', now(), 'attachment_transport',
      ${pg.json(legacyParent ? { volumeId, sourceGeneration: 1, volumeGeneration: 1 } : {})})`;
  if (withChild) {
    await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at)
      VALUES (${commandId}, ${hostId}, ${sandboxId}, 'volume.juicefs_checkpoint_quiesce', ${pg.json({ operationId: childId })}, 'retryable', now())`;
    await pg`INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at, operation_command_id, checkpoint_lease_id)
      VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${`/mnt/${attachmentId}`}, 'rw', 'attached', 'juicefs', 1, now(), ${commandId}, ${parentId})`;
    await pg`INSERT INTO juicefs_volume_operations
      (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected, manual_required_at, manual_resolution)
      VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'quiesce', ${childId}, ${'a'.repeat(64)}, 'uncertain', ${commandId},
        ${pg.json({ volumeId, attachmentId, sandboxId, mountPath: `/mnt/${attachmentId}`, subpath: '', mode: 'rw', quotaBytes: 1073741824, inodeQuota: 1000,
          attachEpoch: 1, volumeGeneration: 1, checkpointStage: 'quiesce', checkpointLeaseId: parentId })}, now(), 'attachment_transport')`;
  }
  return { volumeId, attachmentId, parentId, snapshotId, childId, commandId };
}

function app() {
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'admin' }); await next(); });
  app.route('/internal/admin/volumes/operations', juicefsOperationResolveRoute);
  app.route('/v1/volumes', volumesRoute);
  return app;
}

type CheckpointStatusReceipt = Record<string, postgres.JSONValue>;

async function seedRetainedLegacyCheckpoint(mutateReceipt?: (receipt: CheckpointStatusReceipt) => void) {
  const seeded = await seedCheckpoint(true, true);
  const detachId = unique('retained_detach'), detachCommandId = unique('retained_detach_cmd');
  await pg`UPDATE volumes SET deleted_at=now(),snapshotting_at=NULL,snapshot_operation=NULL,snapshot_operation_id=NULL,snapshot_operation_run_id=NULL WHERE id=${seeded.volumeId}`;
  await pg`UPDATE volume_snapshots SET deleted_at=now(),state='deleted' WHERE id=${seeded.snapshotId}`;
  await pg`UPDATE sandboxes SET state='failed-start',deleted_at=NULL WHERE id=${sandboxId}`;
  await pg`UPDATE juicefs_volume_operations SET state='failed',command_id=NULL WHERE id=${seeded.parentId}`;
  await pg`UPDATE juicefs_volume_operations SET state='failed' WHERE id=${seeded.childId}`;
  const receipt: CheckpointStatusReceipt = { operationId: seeded.childId, commandOp:'volume.juicefs_checkpoint_quiesce',state:'manual_required',resolution:'attachment_transport',
    organizationId:orgId,volumeId:seeded.volumeId,attachmentId:seeded.attachmentId,volumeGeneration:1,attachEpoch:1,
    namespaceFingerprint:fingerprint,checkpointLeaseId:seeded.parentId };
  mutateReceipt?.(receipt);
  await pg`UPDATE host_commands SET op='volume.juicefs_status',status='done',payload=${pg.json({ operationId: seeded.childId })},result=${pg.json(receipt)} WHERE id=${seeded.commandId}`;
  await pg`INSERT INTO host_commands (id,host_id,sandbox_id,op,payload,status) VALUES
    (${detachCommandId},${hostId},NULL,'volume.juicefs_detach',${pg.json({ operationId: detachId })},'done')`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,attachment_id,host_id,kind,idempotency_key,request_hash,state,command_id,expected,manual_required_at,manual_resolution)
    VALUES (${detachId},${orgId},${seeded.volumeId},${seeded.attachmentId},${hostId},'detach',${detachId},${'d'.repeat(64)},'uncertain',${detachCommandId},${pg.json({
      volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, sandboxId, mountPath: `/mnt/${seeded.attachmentId}`, volumeGeneration:1,attachEpoch:1,
    })},now(),'attachment_transport')`;
  await pg`UPDATE volume_attachments SET state='detached',detached_at=now(),operation_command_id=${detachCommandId} WHERE id=${seeded.attachmentId}`;
  return { ...seeded, detachId, detachCommandId };
}

dbTest('legacy pre-dispatch checkpoint cancellation never touches an unleased live guest or clears global recovery', async () => {
  const f = await seedCheckpoint(false, true);
  await pg`INSERT INTO volume_attachments
    (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at)
    VALUES (${f.attachmentId}, ${f.volumeId}, ${sandboxId}, ${hostId}, '/mnt/protected-live', 'rw', 'attached', 'juicefs', 1, now())`;
  const incidentId = unique('legacy_incident');
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs (namespace, incident_id, source_host_id, lease_id, state, manual_required_at, manual_resolution)
    VALUES ('development', ${incidentId}, ${hostId}, ${unique('legacy_lease')}, 'manual_required', now(), 'namespace_mutation')`;
  try {
    const response = await app().request(`/internal/admin/volumes/operations/${f.parentId}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
    });
    expect(response.status).toBe(202);
    const [parent] = await pg`SELECT state, command_id, manual_required_at FROM juicefs_volume_operations WHERE id = ${f.parentId}`;
    expect(parent).toMatchObject({ state: 'failed', command_id: null, manual_required_at: null });
    const [snapshot] = await pg`SELECT state, reserved_bytes, reserved_inodes FROM volume_snapshots WHERE id = ${f.snapshotId}`;
    expect(snapshot.state).toBe('failed'); expect(Number(snapshot.reserved_bytes)).toBe(1073741824); expect(Number(snapshot.reserved_inodes)).toBe(1000);
    const [volume] = await pg`SELECT write_locked, snapshotting_at, snapshot_operation_run_id FROM volumes WHERE id = ${f.volumeId}`;
    expect(volume).toMatchObject({ write_locked: true, snapshotting_at: null, snapshot_operation_run_id: null });
    const [attachment] = await pg`SELECT state, attach_epoch, detached_at, checkpoint_lease_id, operation_command_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
    expect(attachment).toMatchObject({ state: 'attached', attach_epoch: 1, detached_at: null, checkpoint_lease_id: null, operation_command_id: null });
    const [guest] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sandboxId}`;
    expect(guest.deleted_at).toBeNull();
    const [commands] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE payload->>'volumeId' = ${f.volumeId}
      OR payload->>'operationId' = ${f.parentId} OR payload->>'snapshotId' = ${f.snapshotId}`;
    expect(commands.n).toBe(0);
    const [epoch] = await pg`SELECT state, incident_id FROM juicefs_filesystem_recovery_epochs WHERE source_host_id = ${hostId}`;
    expect(epoch).toMatchObject({ state: 'manual_required', incident_id: incidentId });
  } finally {
    await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  }
});

dbTest('manual quiesce cancellation waits for exact resume and makes the failed checkpoint deletable', async () => {
  const seeded = await seedCheckpoint();
  const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
  });
  expect(response.status).toBe(202);
  const [resume] = await pg`SELECT c.id, c.op, c.payload, o.id AS operation_id FROM host_commands c
    JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.volume_id = ${seeded.volumeId} AND c.op = 'volume.juicefs_checkpoint_resume'`;
  expect(resume.payload).toMatchObject({ checkpointLeaseId: seeded.parentId, quiesceOperationId: seeded.childId, attachEpoch: 1 });
  const [held] = await pg`SELECT write_locked, snapshot_operation_run_id FROM volumes WHERE id = ${seeded.volumeId}`;
  expect(held).toMatchObject({ write_locked: true, snapshot_operation_run_id: seeded.parentId });
  await requestJuicefsCheckpointCancellation(seeded.parentId);
  await dispatchPendingJuicefsCheckpoints();
  const [once] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
  expect(once.n).toBe(1);

  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
    attachEpoch: 1, checkpointLeaseId: seeded.parentId, resumed: true,
  })} WHERE id = ${resume.id}`;
  await reconcileJuicefsVolumeOperations();
  await dispatchPendingJuicefsCheckpoints();
  const [volume] = await pg`SELECT write_locked, snapshot_operation_run_id FROM volumes WHERE id = ${seeded.volumeId}`;
  expect(volume).toMatchObject({ write_locked: false, snapshot_operation_run_id: null });
  const [snapshot] = await pg`SELECT state, reserved_bytes FROM volume_snapshots WHERE id = ${seeded.snapshotId}`;
  expect(snapshot.state).toBe('failed');
  expect(Number(snapshot.reserved_bytes)).toBe(1073741824); // Keep charged until host deletion proves absence.
  const [child] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${seeded.childId}`;
  expect(child).toMatchObject({ state: 'cancelled', manual_required_at: null });
  const deletion = await app().request(`/v1/volumes/${seeded.volumeId}/snapshots/${seeded.snapshotId}`, {
    method: 'DELETE', headers: { 'idempotency-key': unique('snapshot_delete') },
  });
  expect(deletion.status).toBe(202);
});

for (const omitted of [['attachEpoch', 'checkpointLeaseId'], ['attachEpoch'], ['checkpointLeaseId']] as const) dbTest(`retained legacy checkpoint accepts only absent ${omitted.join('+')} status fields`, async () => {
  const seeded = await seedRetainedLegacyCheckpoint(receipt => { for (const field of omitted) delete receipt[field]; });
  const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'cancel'}),
  });
  expect(response.status).toBe(202);
  const [resume] = await pg`SELECT o.expected FROM juicefs_volume_operations o WHERE o.volume_id=${seeded.volumeId} AND o.expected->>'retainedCheckpointCancellation'='true'`;
  expect(resume.expected).toMatchObject({ retainedCheckpointCancellation:true, displacedDetachOperationId:seeded.detachId, displacedDetachCommandId:seeded.detachCommandId });
  const [attachment] = await pg`SELECT operation_command_id,checkpoint_lease_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  expect(attachment.operation_command_id).not.toBe(seeded.detachCommandId); expect(attachment.checkpoint_lease_id).toBe(seeded.parentId);
  await pg`UPDATE sandboxes SET state='running' WHERE id=${sandboxId}`;
});

for (const [name, mutate] of [
  ['null epoch', (r: CheckpointStatusReceipt) => { r.attachEpoch = null; }],
  ['array epoch', (r: CheckpointStatusReceipt) => { r.attachEpoch = [1]; }],
  ['boolean epoch', (r: CheckpointStatusReceipt) => { r.attachEpoch = true; }],
  ['wrong epoch', (r: CheckpointStatusReceipt) => { r.attachEpoch = 2; }],
  ['null lease', (r: CheckpointStatusReceipt) => { r.checkpointLeaseId = null; }],
  ['wrong lease', (r: CheckpointStatusReceipt) => { r.checkpointLeaseId = 'other_lease'; }],
] as const) dbTest(`retained legacy checkpoint rejects explicit ${name}`, async () => {
  const seeded = await seedRetainedLegacyCheckpoint(mutate);
  const [before] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'cancel'}),
  });
  expect(response.status).toBe(409);
  const [after] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  const [resumes] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id=${seeded.volumeId} AND expected->>'retainedCheckpointCancellation'='true'`;
  expect(after.operation_command_id).toBe(before.operation_command_id); expect(resumes.n).toBe(0);
  await pg`UPDATE sandboxes SET state='running' WHERE id=${sandboxId}`;
});

dbTest('retained legacy checkpoint rejects changed child lease and deleted failed-start guest without changing its pointer', async () => {
  for (const changed of ['child', 'lease', 'deleted-guest'] as const) {
    const seeded = await seedRetainedLegacyCheckpoint(receipt => { delete receipt.attachEpoch; delete receipt.checkpointLeaseId; });
    if (changed === 'child') {
      const other = unique('other_child');
      await pg`INSERT INTO juicefs_volume_operations
        (id,org_id,volume_id,attachment_id,host_id,kind,idempotency_key,request_hash,state,expected,manual_required_at,manual_resolution)
        SELECT ${other},org_id,volume_id,attachment_id,host_id,'quiesce',${other},${'e'.repeat(64)},'uncertain',expected,now(),'attachment_transport'
        FROM juicefs_volume_operations WHERE id=${seeded.childId}`;
    }
    if (changed === 'lease') await pg`UPDATE volume_attachments SET checkpoint_lease_id='other_lease' WHERE id=${seeded.attachmentId}`;
    if (changed === 'deleted-guest') await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${sandboxId}`;
    const [before] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
    const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, { method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'cancel'}) });
    expect(response.status).toBe(409);
    const [after] = await pg`SELECT operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
    expect(after.operation_command_id).toBe(before.operation_command_id);
    const [resumes] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id=${seeded.volumeId} AND expected->>'retainedCheckpointCancellation'='true'`;
    expect(resumes.n).toBe(0);
    await pg`UPDATE sandboxes SET state='running',deleted_at=NULL WHERE id=${sandboxId}`;
  }
});

dbTest('retained legacy checkpoint cancellation restores only its original detach pointer', async () => {
  const seeded = await seedCheckpoint(true, true);
  const detachId = unique('retained_detach'), detachCommandId = unique('retained_detach_cmd');
  await pg`UPDATE volumes SET deleted_at=now(),snapshotting_at=NULL,snapshot_operation=NULL,snapshot_operation_id=NULL,snapshot_operation_run_id=NULL WHERE id=${seeded.volumeId}`;
  await pg`UPDATE volume_snapshots SET deleted_at=now(),state='deleted' WHERE id=${seeded.snapshotId}`;
  await pg`UPDATE sandboxes SET state='failed-start' WHERE id=${sandboxId}`;
  await pg`UPDATE juicefs_volume_operations SET state='failed',command_id=NULL
    WHERE id=${seeded.parentId}`;
  await pg`UPDATE juicefs_volume_operations SET state='failed' WHERE id=${seeded.childId}`;
  await pg`UPDATE host_commands SET op='volume.juicefs_status',status='done',payload=${pg.json({ operationId: seeded.childId })},result=${pg.json({
    operationId: seeded.childId, commandOp:'volume.juicefs_checkpoint_quiesce',state:'manual_required',resolution:'attachment_transport',
    organizationId:orgId,volumeId:seeded.volumeId,attachmentId:seeded.attachmentId,volumeGeneration:1,attachEpoch:1,
    namespaceFingerprint:fingerprint,checkpointLeaseId:seeded.parentId,
  })} WHERE id=${seeded.commandId}`;
  await pg`INSERT INTO host_commands (id,host_id,sandbox_id,op,payload,status) VALUES
    (${detachCommandId},${hostId},NULL,'volume.juicefs_detach',${pg.json({ operationId: detachId })},'done')`;
  await pg`INSERT INTO juicefs_volume_operations (id,org_id,volume_id,attachment_id,host_id,kind,idempotency_key,request_hash,state,command_id,expected,manual_required_at,manual_resolution)
    VALUES (${detachId},${orgId},${seeded.volumeId},${seeded.attachmentId},${hostId},'detach',${detachId},${'d'.repeat(64)},'uncertain',${detachCommandId},${pg.json({
      volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, sandboxId, mountPath: `/mnt/${seeded.attachmentId}`, volumeGeneration:1,attachEpoch:1,
    })},now(),'attachment_transport')`;
  await pg`UPDATE volume_attachments SET state='detached',detached_at=now(),operation_command_id=${detachCommandId} WHERE id=${seeded.attachmentId}`;
  await pg`UPDATE volume_attachments SET operation_command_id=${seeded.commandId} WHERE id=${seeded.attachmentId}`;
  const changedPointer = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'cancel'}),
  });
  expect(changedPointer.status).toBe(409);
  await pg`UPDATE volume_attachments SET operation_command_id=${detachCommandId} WHERE id=${seeded.attachmentId}`;
  const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'cancel'}),
  });
  expect(response.status).toBe(202);
  const [resume] = await pg`SELECT c.id,o.id AS operation_id,o.expected FROM host_commands c JOIN juicefs_volume_operations o ON o.command_id=c.id
    WHERE o.volume_id=${seeded.volumeId} AND o.expected->>'retainedCheckpointCancellation'='true'`;
  expect(resume.expected).toMatchObject({ retainedCheckpointCancellation:true, displacedDetachOperationId:detachId, displacedDetachCommandId:detachCommandId });
  // Past the replayer's WHOLE backoff, never just past a guess at it: from
  // attempt 2 the interval is the exponential base plus a per-operation jitter
  // of hashtext(id)&31 seconds, and the id is a fresh ULID on every run, so a
  // one-minute rewind passed or failed on the draw. 10 minutes clears the
  // 240s ceiling plus the jitter with room to spare.
  await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=NULL,updated_at=now()-interval '10 minutes' WHERE id=${resume.operation_id}`;
  await replayUncertainJuicefsOperations();
  const [automaticStatus] = await pg`SELECT c.id,c.op,c.payload FROM host_commands c JOIN juicefs_volume_operations o ON o.command_id=c.id WHERE o.id=${resume.operation_id}`;
  expect(automaticStatus.op).toBe('volume.juicefs_status');
  expect(automaticStatus.payload).toMatchObject({ operationId:resume.operation_id,kind:'checkpoint_resume',resumeManual:true,
    retainedCheckpointCancellation:true,checkpointLeaseId:seeded.parentId,quiesceOperationId:seeded.childId });
  await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({ operationId:resume.operation_id,kind:'checkpoint_resume',
    commandOp:'volume.juicefs_checkpoint_resume',state:'succeeded',organizationId:orgId,volumeId:seeded.volumeId,attachmentId:seeded.attachmentId,
    volumeGeneration:1,attachEpoch:1,result:{ volumeId:seeded.volumeId,attachmentId:seeded.attachmentId,volumeGeneration:1,attachEpoch:1,
      checkpointLeaseId:seeded.parentId,resumed:true,checkpointCancelled:true,guestTransportAbsent:true } })} WHERE id=${automaticStatus.id}`;
  await reconcileJuicefsVolumeOperations();
  const [attachment] = await pg`SELECT state,detached_at,checkpoint_lease_id,operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  expect(attachment).toMatchObject({ state:'detached',checkpoint_lease_id:null,operation_command_id:detachCommandId });
  expect(attachment.detached_at).not.toBeNull();
  const [resumeOp] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${resume.operation_id}`;
  expect(resumeOp.state).toBe('succeeded');
  await pg`UPDATE sandboxes SET state='running' WHERE id=${sandboxId}`;
});

dbTest('a failed live checkpoint cannot masquerade as a historical tombstone', async () => {
  const seeded = await seedCheckpoint();
  await pg`UPDATE juicefs_volume_operations SET state = 'failed', result = ${pg.json({
    checkpointCloneOutcome: 'failed', checkpointFailure: 'checkpoint_quiesce_failed',
  })} WHERE id = ${seeded.parentId}`;
  const response = await app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
  });
  expect(response.status).toBe(409);
  const [resumes] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations
    WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
  expect(resumes.n).toBe(0);
  const [parent] = await pg`SELECT state, command_id, manual_required_at FROM juicefs_volume_operations WHERE id = ${seeded.parentId}`;
  expect(parent).toMatchObject({ state: 'failed', command_id: null });
});

for (const existingCancellation of [false, true]) {
  dbTest(`cancellation recovers the same interrupted ${existingCancellation ? 'cancellation' : 'normal'} resume receipt`, async () => {
    const seeded = await seedCheckpoint();
    // Exercise both an interrupted cancel and a cancel arriving after the
    // normal resume had already acquired host-side ResumeOperationID.
    await pg`UPDATE juicefs_volume_operations SET state = 'pending', manual_required_at = NULL, manual_resolution = NULL,
      result = ${pg.json({ checkpointCloneOutcome: 'failed', checkpointFailure: 'checkpoint_quiesce_failed',
        ...(existingCancellation ? { checkpointCancellationRequested: true } : {}) })} WHERE id = ${seeded.parentId}`;
    await pg`UPDATE juicefs_volume_operations SET state = 'failed', manual_required_at = NULL, manual_resolution = NULL WHERE id = ${seeded.childId}`;
    await dispatchPendingJuicefsCheckpoints();
    const [firstResume] = await pg`SELECT c.id, c.payload, o.id AS operation_id FROM host_commands c
      JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.volume_id = ${seeded.volumeId} AND c.op = 'volume.juicefs_checkpoint_resume'`;
    expect(firstResume).toBeDefined();
    await pg`UPDATE host_commands SET status = 'done', result = ${pg.json({ operationId: firstResume.operation_id,
      kind: 'checkpoint_resume', commandOp: 'volume.juicefs_checkpoint_resume', state: 'manual_required',
      organizationId: orgId, volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
      resolution: 'attachment_transport' })} WHERE id = ${firstResume.id}`;
    await pg`UPDATE juicefs_volume_operations SET state = 'uncertain', manual_required_at = now(),
      manual_resolution = 'attachment_transport' WHERE id IN (${seeded.parentId}, ${firstResume.operation_id})`;

    const cancel = () => app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
    });
    expect((await cancel()).status).toBe(202);
    expect((await cancel()).status).toBe(202);
    const [status] = await pg`SELECT c.id, c.op, c.sandbox_id, c.payload FROM host_commands c
      JOIN juicefs_volume_operations o ON o.command_id = c.id WHERE o.id = ${firstResume.operation_id}`;
    expect(status.id).not.toBe(firstResume.id);
    expect(status.op).toBe('volume.juicefs_status');
    expect(status.sandbox_id).toBeNull();
    expect(status.payload).toMatchObject({ operationId: firstResume.operation_id, kind: 'checkpoint_resume', resumeManual: true,
      checkpointLeaseId: seeded.parentId, quiesceOperationId: seeded.childId, attachmentId: seeded.attachmentId,
      volumeGeneration: 1, attachEpoch: 1, namespaceFingerprint: fingerprint });
    const [counts] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations
      WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
    expect(counts.n).toBe(1);
    const [held] = await pg`SELECT state, operation_command_id, checkpoint_lease_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
    expect(held).toMatchObject({ state: 'attached', operation_command_id: status.id, checkpoint_lease_id: seeded.parentId });

    await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
      operationId: firstResume.operation_id, kind: 'checkpoint_resume', commandOp: 'volume.juicefs_checkpoint_resume', state: 'succeeded',
      organizationId: orgId, volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
      result: { volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
        attachEpoch: 1, checkpointLeaseId: seeded.parentId, resumed: true },
    })} WHERE id = ${status.id}`;
    await reconcileJuicefsVolumeOperations();
    await dispatchPendingJuicefsCheckpoints();
    const [volume] = await pg`SELECT write_locked, snapshot_operation_run_id FROM volumes WHERE id = ${seeded.volumeId}`;
    expect(volume).toMatchObject({ write_locked: false, snapshot_operation_run_id: null });
    const [parent] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${seeded.parentId}`;
    expect(parent).toMatchObject({ state: 'failed', manual_required_at: null });
    const [resume] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${firstResume.operation_id}`;
    expect(resume).toMatchObject({ state: 'succeeded', manual_required_at: null });
  });
}

for (const recoveryMode of ['status replay', 'manual retry', 'adopted live resume']) {
  dbTest(`deleted checkpoint writer stays detached and requires current host absence through ${recoveryMode}`, async () => {
    const seeded = await seedCheckpoint();
    if (recoveryMode === 'adopted live resume') {
      await requestJuicefsCheckpointCancellation(seeded.parentId);
      await dispatchPendingJuicefsCheckpoints();
      await pg`UPDATE juicefs_volume_operations SET state='uncertain',manual_required_at=now(),manual_resolution='attachment_transport'
        WHERE volume_id=${seeded.volumeId} AND expected->>'checkpointStage'='resume'`;
    }
    await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${sandboxId}`;
    await pg`UPDATE volume_attachments SET state='detached',detached_at=now() WHERE id=${seeded.attachmentId}`;
    try {
      const cancel = () => app().request(`/internal/admin/volumes/operations/${seeded.parentId}/resolve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }),
      });
      expect((await cancel()).status).toBe(202);
      const [resume] = await pg`SELECT c.id,c.sandbox_id,c.payload,o.id AS operation_id,o.expected FROM host_commands c
        JOIN juicefs_volume_operations o ON o.command_id=c.id WHERE o.volume_id=${seeded.volumeId} AND o.expected->>'checkpointStage'='resume'`;
      expect(resume.sandbox_id).toBeNull();
      expect(resume.expected).toMatchObject({ checkpointLeaseId: seeded.parentId, quiesceOperationId: seeded.childId });
      if (recoveryMode === 'adopted live resume') {
        expect(resume.expected.checkpointDeletedAttachment).toBeUndefined(); // immutable original request
        expect(resume.payload.checkpointDeletedAttachment).toBe(true);
      } else expect(resume.expected.checkpointDeletedAttachment).toBe(true);
      const result = { volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
        attachEpoch: 1, checkpointLeaseId: seeded.parentId, resumed: true };
      // A generic/stale live-resume result is not current deleted-guest proof.
      await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json(result)} WHERE id=${resume.id}`;
      await reconcileJuicefsVolumeOperations();
      const [unproven] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${resume.operation_id}`;
      expect(unproven.state).toBe('uncertain');
      const [held] = await pg`SELECT state,checkpoint_lease_id,operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
      expect(held).toMatchObject({ state: 'detached', checkpoint_lease_id: seeded.parentId, operation_command_id: resume.id });
      if (recoveryMode === 'manual retry') {
        await pg`UPDATE juicefs_volume_operations SET manual_required_at=now(),manual_resolution='attachment_transport'
          WHERE id=${resume.operation_id}`;
        await dispatchPendingJuicefsCheckpoints();
        expect((await cancel()).status).toBe(202);
      } else {
        // See the note above: clear the jittered backoff, do not race it.
        await pg`UPDATE juicefs_volume_operations SET updated_at=now()-interval '10 minutes' WHERE id=${resume.operation_id}`;
        await replayUncertainJuicefsOperations();
      }
      const [status] = await pg`SELECT c.id,c.op,c.sandbox_id,c.payload FROM host_commands c
        JOIN juicefs_volume_operations o ON o.command_id=c.id WHERE o.id=${resume.operation_id}`;
      expect(status.id).not.toBe(resume.id);
      expect(status.op).toBe('volume.juicefs_status');
      expect(status.sandbox_id).toBeNull();
      expect(status.payload.operationId).toBe(resume.operation_id);
      await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({
        operationId: resume.operation_id,kind:'checkpoint_resume',commandOp:'volume.juicefs_checkpoint_resume',state:'succeeded',
        organizationId:orgId,volumeId:seeded.volumeId,attachmentId:seeded.attachmentId,volumeGeneration:1,
        result:{...result,attachmentAbsent:true},
      })} WHERE id=${status.id}`;
      await reconcileJuicefsVolumeOperations();
      await dispatchPendingJuicefsCheckpoints();
      const [attachment] = await pg`SELECT state,detached_at,checkpoint_lease_id,operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
      expect(attachment).toMatchObject({ state:'detached',checkpoint_lease_id:null,operation_command_id:null });
      expect(attachment.detached_at).not.toBeNull();
      const [parent] = await pg`SELECT state,manual_required_at FROM juicefs_volume_operations WHERE id=${seeded.parentId}`;
      expect(parent).toMatchObject({ state:'failed',manual_required_at:null });
      const [volume] = await pg`SELECT write_locked,snapshot_operation_run_id FROM volumes WHERE id=${seeded.volumeId}`;
      expect(volume).toMatchObject({ write_locked:false,snapshot_operation_run_id:null });
    } finally {
      await pg`UPDATE sandboxes SET deleted_at=NULL WHERE id=${sandboxId}`;
    }
  });
}

dbTest('a detached checkpoint row is not absence proof while its sandbox remains live', async () => {
  const seeded = await seedCheckpoint();
  await pg`UPDATE volume_attachments SET state='detached',detached_at=now() WHERE id=${seeded.attachmentId}`;
  await requestJuicefsCheckpointCancellation(seeded.parentId);
  await dispatchPendingJuicefsCheckpoints();
  const [parent] = await pg`SELECT state,manual_required_at FROM juicefs_volume_operations WHERE id=${seeded.parentId}`;
  expect(parent.state).toBe('uncertain');
  expect(parent.manual_required_at).not.toBeNull();
  const [children] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id=${seeded.volumeId} AND expected->>'checkpointStage'='resume'`;
  expect(children.n).toBe(0);
});

dbTest('a creating checkpoint reports its dependency instead of false not-found', async () => {
  const seeded = await seedCheckpoint(false);
  const response = await app().request(`/v1/volumes/${seeded.volumeId}/snapshots/${seeded.snapshotId}`, {
    method: 'DELETE', headers: { 'idempotency-key': unique('delete_creating') },
  });
  expect(response.status).toBe(409);
  expect((await response.json() as any).code).toBe('juicefs_checkpoint_in_progress');
  await requestJuicefsCheckpointCancellation(seeded.parentId);
  await dispatchPendingJuicefsCheckpoints();
});

dbTest('cancellation refuses an unresolved dispatched clone and stale volume lease', async () => {
  const seeded = await seedCheckpoint(false);
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES (${seeded.commandId}, ${hostId}, 'volume.juicefs_snapshot', '{}'::jsonb, 'in_progress')`;
  await pg`UPDATE juicefs_volume_operations SET command_id = ${seeded.commandId} WHERE id = ${seeded.parentId}`;
  await expect(requestJuicefsCheckpointCancellation(seeded.parentId)).rejects.toThrow('verify the dispatched checkpoint clone');
  await pg`UPDATE juicefs_volume_operations SET command_id = NULL WHERE id = ${seeded.parentId}`;
  await pg`UPDATE volumes SET snapshot_operation_run_id = 'jfop_new_lease' WHERE id = ${seeded.volumeId}`;
  await expect(requestJuicefsCheckpointCancellation(seeded.parentId)).rejects.toThrow('no longer owns');
});

dbTest('a lost writer epoch keeps cancellation fenced instead of skipping its resume', async () => {
  const seeded = await seedCheckpoint();
  await requestJuicefsCheckpointCancellation(seeded.parentId);
  await pg`UPDATE volume_attachments SET attach_epoch = 2 WHERE id = ${seeded.attachmentId}`;
  await dispatchPendingJuicefsCheckpoints();
  const [parent] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${seeded.parentId}`;
  expect(parent.state).toBe('uncertain');
  expect(parent.manual_required_at).not.toBeNull();
  const [volume] = await pg`SELECT write_locked FROM volumes WHERE id = ${seeded.volumeId}`;
  expect(volume.write_locked).toBe(true);
});

dbTest('checkpoint cancellation can unwind its original enrolled host after capability is retracted', async () => {
  const seeded = await seedCheckpoint();
  await pg`INSERT INTO juicefs_host_enrollments (namespace, host_id, operation_id, state)
    VALUES ('development', ${hostId}, ${unique('enroll')}, 'succeeded')`;
  await pg`UPDATE hosts SET juicefs_volume_v = 0, juicefs_config_fingerprint = NULL WHERE id = ${hostId}`;
  try {
    await requestJuicefsCheckpointCancellation(seeded.parentId);
    await dispatchPendingJuicefsCheckpoints();
    const [resume] = await pg`SELECT host_id, expected FROM juicefs_volume_operations
      WHERE volume_id = ${seeded.volumeId} AND expected->>'checkpointStage' = 'resume'`;
    expect(resume.host_id).toBe(hostId);
    expect(resume.expected.quiesceOperationId).toBe(seeded.childId);
  } finally {
    await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint} WHERE id = ${hostId}`;
  }
});
