import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './api/hosts';
import { reconcileLocalVolumeSnapshotOperations, reconcileSharedVolumeAttachments } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';
let sequence = 0;

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const complete = (commandId: string, status: 'done' | 'failed', result?: Record<string, unknown>) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId,
      status,
      result,
      errorMessage: status === 'failed' ? 'transient volume host failure' : undefined,
    }),
  });
};

const nextIds = (kind: string) => {
  const suffix = `${process.pid}_${Date.now().toString(36)}_${sequence++}`;
  return {
    volumeId: `vol_retry_${kind}_${suffix}`,
    attachmentId: `vatt_retry_${kind}_${suffix}`,
    snapshotId: `vsnap_retry_${kind}_${suffix}`,
    commandId: `cmd_retry_${kind}_${suffix}`,
  };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

type AttachmentRetryCase = {
  op: 'volume.attach' | 'volume.detach' | 'volume.shared_detach';
  type: 'local' | 'shared';
  attachmentState: 'pending' | 'detaching';
  volumeState: 'attaching' | 'detaching' | 'available';
  expectedAttachmentState: 'attached' | 'detached';
  expectedVolumeState: 'attached' | 'available';
  maxAttempts: number;
};

const attachmentCases: AttachmentRetryCase[] = [
  {
    op: 'volume.attach', type: 'local', attachmentState: 'pending', volumeState: 'attaching',
    expectedAttachmentState: 'attached', expectedVolumeState: 'attached', maxAttempts: 3,
  },
  {
    op: 'volume.detach', type: 'local', attachmentState: 'detaching', volumeState: 'detaching',
    expectedAttachmentState: 'detached', expectedVolumeState: 'available', maxAttempts: 3,
  },
  {
    op: 'volume.shared_detach', type: 'shared', attachmentState: 'detaching', volumeState: 'available',
    expectedAttachmentState: 'detached', expectedVolumeState: 'available', maxAttempts: 2,
  },
];

for (const testCase of attachmentCases) {
  dbTest(`${testCase.op} retry rotates its attachment generation and reconciles success`, async () => {
    const ids = nextIds(testCase.op.replaceAll('.', '_'));
    const attachedTo = testCase.type === 'local' ? sandboxId : null;
    const backingPath = testCase.type === 'local' ? `/var/platinum/data/volumes/${ids.volumeId}.ext4` : null;
    await pg!`
      INSERT INTO volumes
        (id, org_id, name, type, size_gb, host_id, backing_path, state, attached_to, created_at)
      VALUES
        (${ids.volumeId}, ${orgId}, ${ids.volumeId}, ${testCase.type}, 1,
         ${testCase.type === 'local' ? hostId : null}, ${backingPath}, ${testCase.volumeState},
         ${attachedTo}, NOW())`;
    await pg!`
      INSERT INTO volume_attachments
        (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state,
         operation_command_id, attached_at, created_at, updated_at)
      VALUES
        (${ids.attachmentId}, ${ids.volumeId}, ${sandboxId}, ${hostId},
         ${`/mnt/${ids.attachmentId}`}, '', 'rw', ${testCase.attachmentState},
         ${ids.commandId}, ${testCase.attachmentState === 'detaching' ? new Date() : null}, NOW(), NOW())`;
    await pg!`
      INSERT INTO host_commands
        (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at,
         attempts, max_attempts, created_at)
      VALUES
        (${ids.commandId}, ${hostId}, ${sandboxId}, ${testCase.op},
         ${pg!.json({ attachmentId: ids.attachmentId, volumeId: ids.volumeId, sandboxId })},
         'in_progress', NOW(), NOW(), 0, ${testCase.maxAttempts}, NOW())`;

    const failed = await complete(ids.commandId, 'failed');
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ ok: true, retry: true, attempts: 1 });

    const [retry] = await pg!`
      SELECT id, status, attempts FROM host_commands
       WHERE payload->>'attachmentId' = ${ids.attachmentId}`;
    expect(retry.id).not.toBe(ids.commandId);
    expect(retry.status).toBe('pending');
    expect(retry.attempts).toBe(1);
    const [afterRotation] = await pg!`
      SELECT state, operation_command_id FROM volume_attachments WHERE id = ${ids.attachmentId}`;
    expect(afterRotation.operation_command_id).toBe(retry.id);
    expect(afterRotation.state).toBe(testCase.attachmentState);

    const succeeded = await complete(retry.id, 'done', { device_path: '/dev/vdz' });
    expect(succeeded.status).toBe(200);
    expect(await succeeded.json()).toMatchObject({ ok: true });
    await reconcileSharedVolumeAttachments();

    const [attachment] = await pg!`
      SELECT state, detached_at FROM volume_attachments WHERE id = ${ids.attachmentId}`;
    expect(attachment.state).toBe(testCase.expectedAttachmentState);
    expect(attachment.detached_at === null).toBe(testCase.expectedAttachmentState === 'attached');
    const [volume] = await pg!`
      SELECT state, attached_to, attached_device_path FROM volumes WHERE id = ${ids.volumeId}`;
    expect(volume.state).toBe(testCase.expectedVolumeState);
    if (testCase.op === 'volume.attach') {
      expect(volume.attached_to).toBe(sandboxId);
      expect(volume.attached_device_path).toBe('/dev/vdz');
    } else if (testCase.type === 'local') {
      expect(volume.attached_to).toBeNull();
      expect(volume.attached_device_path).toBeNull();
    }
  });
}

dbTest('volume.local_snapshot_delete retry rotates its snapshot generation and reconciles success', async () => {
  const ids = nextIds('local_snapshot_delete');
  const backingPath = `/var/platinum/data/volumes/${ids.volumeId}.ext4`;
  await pg!`
    INSERT INTO volumes
      (id, org_id, name, type, size_gb, host_id, backing_path, state, created_at,
       snapshotting_at, snapshot_operation, snapshot_operation_id, snapshot_operation_run_id)
    VALUES
      (${ids.volumeId}, ${orgId}, ${ids.volumeId}, 'local', 1, ${hostId}, ${backingPath}, 'available', NOW(),
       NOW(), 'delete', ${ids.snapshotId}, ${ids.commandId})`;
  await pg!`
    INSERT INTO volume_snapshots
      (id, volume_id, org_id, type, state, object_count, size_bytes, created_at, completed_at)
    VALUES
      (${ids.snapshotId}, ${ids.volumeId}, ${orgId}, 'local', 'ready', 1, 4096, NOW(), NOW())`;
  await pg!`
    INSERT INTO host_commands
      (id, host_id, op, payload, status, picked_at, acked_at, attempts, max_attempts, created_at)
    VALUES
      (${ids.commandId}, ${hostId}, 'volume.local_snapshot_delete',
       ${pg!.json({ volumeId: ids.volumeId, snapshotId: ids.snapshotId, backingPath })},
       'in_progress', NOW(), NOW(), 0, 2, NOW())`;

  const failed = await complete(ids.commandId, 'failed');
  expect(failed.status).toBe(200);
  expect(await failed.json()).toMatchObject({ ok: true, retry: true, attempts: 1 });

  const [retry] = await pg!`
    SELECT id, status, attempts FROM host_commands
     WHERE payload->>'snapshotId' = ${ids.snapshotId}`;
  expect(retry.id).not.toBe(ids.commandId);
  expect(retry.status).toBe('pending');
  const [afterRotation] = await pg!`
    SELECT snapshot_operation, snapshot_operation_id, snapshot_operation_run_id
      FROM volumes WHERE id = ${ids.volumeId}`;
  expect(afterRotation.snapshot_operation).toBe('delete');
  expect(afterRotation.snapshot_operation_id).toBe(ids.snapshotId);
  expect(afterRotation.snapshot_operation_run_id).toBe(retry.id);

  const succeeded = await complete(retry.id, 'done');
  expect(succeeded.status).toBe(200);
  expect(await succeeded.json()).toMatchObject({ ok: true });
  await reconcileLocalVolumeSnapshotOperations();

  const [snapshot] = await pg!`
    SELECT state, deleted_at FROM volume_snapshots WHERE id = ${ids.snapshotId}`;
  expect(snapshot.state).toBe('deleted');
  expect(snapshot.deleted_at).not.toBeNull();
  const [volume] = await pg!`
    SELECT snapshotting_at, snapshot_operation, snapshot_operation_id, snapshot_operation_run_id,
           snapshot_operation_error
      FROM volumes WHERE id = ${ids.volumeId}`;
  expect(volume.snapshotting_at).toBeNull();
  expect(volume.snapshot_operation).toBeNull();
  expect(volume.snapshot_operation_id).toBeNull();
  expect(volume.snapshot_operation_run_id).toBeNull();
  expect(volume.snapshot_operation_error).toBeNull();
});
