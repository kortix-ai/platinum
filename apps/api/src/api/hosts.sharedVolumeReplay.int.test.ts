// Shared attachment rows are the lifecycle replay authority.
//
// These tests drive the real host completion route against Postgres. They pin
// the failure that left a running sandbox with `state=attached` rows but no
// guest mounts: failed lifecycle recovery retained only an error string, while
// every dispatcher selects pending rows exclusively.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import {
  repairLegacySharedVolumeReplayAttachments,
  SHARED_ATTACHMENT_REPLAY_ERROR,
} from '../sharedVolumeAttachmentDispatch';
import { hostsRoute } from './hosts';
import { policyFor } from '../hostCommandPolicy';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let templateId = '';
let hostA = '';
let hostB = '';
let seq = 0;
const sandboxIds: string[] = [];

let hostAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
app.route('/', hostsRoute);

const unique = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

async function complete(hostId: string, body: Record<string, unknown>) {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'key_host', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function sandbox(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'starting' });
  sandboxIds.push(id);
  await pg!`UPDATE sandboxes SET state = 'starting', started_at = now() - interval '1 hour',
                                stopped_at = now() - interval '5 minutes'
             WHERE id = ${id}`;
  return id;
}

async function volume(type: 'local' | 'shared', sandboxId: string, hostId: string, mountPath: string,
  createdAt: Date, operationCommandId: string | null = unique('cmd_old')) {
  const volumeId = unique(`vol_replay_${type}`);
  const attachmentId = unique(`vatt_replay_${type}`);
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, size_gb, host_id, backing_path, state, attached_to, created_at)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, ${type}, 1,
            ${type === 'local' ? hostId : null},
            ${type === 'local' ? `/var/platinum/data/volumes/${volumeId}.ext4` : null},
            ${type === 'local' ? 'attached' : 'available'},
            ${type === 'local' ? sandboxId : null}, ${createdAt})`;
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state,
       operation_command_id, created_at, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, '', 'rw', 'attached',
            ${operationCommandId}, ${createdAt}, ${createdAt}, ${createdAt})`;
  return attachmentId;
}

const sandboxLifecycle = async (sandboxId: string) =>
  (await pg!`
    SELECT state, host_id, internal_ip, error_message, deleted_at, stopped_at, started_at
      FROM sandboxes WHERE id = ${sandboxId}`)[0] as any;

const hostCapacity = async (hostId: string) =>
  (await pg!`
    SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb, gpu_allocated
      FROM hosts WHERE id = ${hostId}`)[0] as any;

const billingState = async (sandboxId: string) =>
  (await pg!`
    SELECT billed_through, storage_billed_through, finalized_at, updated_at
      FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`)[0] as any;

const attachmentState = async (attachmentIds: string[]) => pg!`
  SELECT a.id, a.state, a.host_id, a.attached_at, a.detached_at,
         a.operation_command_id, a.error,
         v.state AS volume_state, v.host_id AS volume_host_id, v.attached_to
    FROM volume_attachments a
    JOIN volumes v ON v.id = a.volume_id
   WHERE a.id = ANY(${pg!.array(attachmentIds)})
   ORDER BY a.id`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId: hostA });
});

afterAll(async () => {
  if (!pg) return;
  for (const sandboxId of sandboxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  }
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  for (const sandboxId of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('failed start rearms only current-host Shared attached rows', async () => {
  const sandboxId = await sandbox(hostA);
  const before = new Date(Date.now() - 60_000);
  const sharedId = await volume('shared', sandboxId, hostA, '/mnt/shared', before);
  const localId = await volume('local', sandboxId, hostA, '/mnt/local', before);
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(hostA, {
    commandId,
    status: 'failed',
    errorMessage: 'shared-volume recovery failed',
    sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: 'shared-volume recovery failed' },
  });
  expect(response.status).toBe(200);

  const [shared] = await pg!`
    SELECT state, attached_at, operation_command_id, detached_at, error
      FROM volume_attachments WHERE id = ${sharedId}`;
  expect(shared).toMatchObject({
    state: 'pending', attached_at: null, operation_command_id: null,
    detached_at: null, error: SHARED_ATTACHMENT_REPLAY_ERROR,
  });
  const [local] = await pg!`
    SELECT state, attached_at, operation_command_id, detached_at, error
      FROM volume_attachments WHERE id = ${localId}`;
  expect(local.state).toBe('attached');
  expect(local.attached_at).not.toBeNull();
  expect(local.operation_command_id).not.toBeNull();
  expect(local.detached_at).toBeNull();
  expect(local.error).toBeNull();
});

dbTest('successful graph rebuild rearms prior Shared rows but not a concurrent hot attach', async () => {
  const sandboxId = await sandbox(hostA);
  const commandAt = new Date(Date.now() - 30_000);
  const priorId = await volume('shared', sandboxId, hostA, '/mnt/prior', new Date(commandAt.getTime() - 30_000));
  const concurrentId = await volume('shared', sandboxId, hostA, '/mnt/concurrent', new Date(commandAt.getTime() + 10_000));
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', createdAt: commandAt,
  });

  const response = await complete(hostA, {
    commandId,
    status: 'done',
    result: {},
    sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.42.1.200' },
  });
  expect(response.status).toBe(200);
  const rows = await pg!`
    SELECT id, state, attached_at, operation_command_id
      FROM volume_attachments WHERE id IN (${priorId}, ${concurrentId})`;
  const byId = new Map(rows.map((row: any) => [row.id, row]));
  expect(byId.get(priorId)).toMatchObject({ state: 'pending', attached_at: null, operation_command_id: null });
  expect(byId.get(concurrentId)?.state).toBe('attached');
  expect(byId.get(concurrentId)?.attached_at).not.toBeNull();
});

dbTest('periodic backup completion preserves the JuiceFS driver discriminator', async () => {
  const sandboxId = await sandbox(hostA);
  const commandId = unique('cmd_backup_juicefs_driver');
  const manifest = [{
    volumeId: unique('vol_backup_juicefs'), type: 'shared', driver: 'juicefs',
    mountPath: '/mnt/juicefs', subpath: 'workspace', mode: 'rw',
  }];
  await pg!`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, max_attempts)
    VALUES (${commandId}, ${hostA}, ${sandboxId}, 'sandbox.backup',
      ${pg!.json({ sandboxId, volumeAttachmentManifest: manifest })}, 'in_progress', NOW(), 1)`;

  const response = await complete(hostA, { commandId, status: 'done', result: { s3Key: 'backups/test.tar' } });
  expect(response.status).toBe(200);
  const [row] = await pg!`SELECT backup_volume_attachment_manifest FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.backup_volume_attachment_manifest).toEqual(manifest);
});

dbTest('shared command visibility outlives the 60 second HTTP wait', async () => {
  const sandboxId = await sandbox(hostA);
  for (const op of ['volume.shared_attach', 'volume.shared_detach'] as const) {
    const commandId = unique(`cmd_visibility_${op.replaceAll('.', '_')}`);
    const visibilityTimeoutS = policyFor(op).visibilityTimeoutS;
    expect(visibilityTimeoutS).toBeGreaterThan(60);
    await pg!`
      INSERT INTO host_commands
        (id, host_id, sandbox_id, op, payload, status, created_at, picked_at,
         visibility_timeout_s, max_attempts)
      VALUES (${commandId}, ${hostA}, ${sandboxId}, ${op}, '{}'::jsonb,
              'in_progress', NOW() - INTERVAL '61 seconds',
              NOW() - INTERVAL '61 seconds', ${visibilityTimeoutS}, 1)`;
    const reaped = await pg!`
      UPDATE host_commands
         SET status = 'failed', finished_at = NOW()
       WHERE id = ${commandId}
         AND status = 'in_progress'
         AND COALESCE(picked_at, created_at)
             < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
      RETURNING id`;
    expect(reaped).toHaveLength(0);
    const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${commandId}`;
    expect(row.status).toBe('in_progress');
  }
});

dbTest('late source-host failed start finalizes only its command and cannot alter the relocated sandbox', async () => {
  const sandboxId = await sandbox(hostB);
  await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.42.7.9', error_message = NULL
             WHERE id = ${sandboxId}`;
  await pg!`UPDATE hosts SET cpu_allocated = 9, ram_allocated_mb = 8192,
                             disk_allocated_gb = 100, gpu_allocated = 0
             WHERE id = ${hostB}`;
  const before = new Date(Date.now() - 60_000);
  const sharedId = await volume('shared', sandboxId, hostB, '/mnt/target', before);
  const localId = await volume('local', sandboxId, hostB, '/mnt/local-target', before);
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', createdAt: new Date(),
  });

  const sandboxBefore = await sandboxLifecycle(sandboxId);
  const capacityBefore = await hostCapacity(hostB);
  const billingBefore = await billingState(sandboxId);
  const attachmentsBefore = await attachmentState([sharedId, localId]);

  try {
    const response = await complete(hostA, {
      commandId,
      status: 'failed',
      errorMessage: 'late source completion',
      sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: 'late source completion' },
    });
    expect(response.status).toBe(200);

    const [command] = await pg!`SELECT status, finished_at FROM host_commands WHERE id = ${commandId}`;
    expect(command.status).toBe('failed');
    expect(command.finished_at).not.toBeNull();
    expect(await sandboxLifecycle(sandboxId)).toEqual(sandboxBefore);
    expect(await hostCapacity(hostB)).toEqual(capacityBefore);
    expect(await billingState(sandboxId)).toEqual(billingBefore);
    expect(await attachmentState([sharedId, localId])).toEqual(attachmentsBefore);
  } finally {
    await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0,
                               disk_allocated_gb = 0, gpu_allocated = 0
               WHERE id = ${hostB}`;
  }
});

dbTest('late source-host delete finalizes only its command and cannot tombstone the relocated sandbox', async () => {
  const sandboxId = await sandbox(hostB);
  await pg!`UPDATE sandboxes SET state = 'running', internal_ip = '10.42.7.10', error_message = NULL
             WHERE id = ${sandboxId}`;
  await pg!`UPDATE hosts SET cpu_allocated = 7, ram_allocated_mb = 4096,
                             disk_allocated_gb = 80, gpu_allocated = 0
             WHERE id = ${hostB}`;
  const before = new Date(Date.now() - 60_000);
  const sharedId = await volume('shared', sandboxId, hostB, '/mnt/delete-target', before);
  const localId = await volume('local', sandboxId, hostB, '/mnt/delete-local', before);
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.delete', status: 'in_progress', createdAt: new Date(),
  });

  const sandboxBefore = await sandboxLifecycle(sandboxId);
  const capacityBefore = await hostCapacity(hostB);
  const billingBefore = await billingState(sandboxId);
  const attachmentsBefore = await attachmentState([sharedId, localId]);

  try {
    const response = await complete(hostA, {
      commandId,
      status: 'done',
      result: {},
      sandboxStateUpdate: { sandboxId, state: 'deleted' },
    });
    expect(response.status).toBe(200);

    const [command] = await pg!`SELECT status, finished_at FROM host_commands WHERE id = ${commandId}`;
    expect(command.status).toBe('done');
    expect(command.finished_at).not.toBeNull();
    expect(await sandboxLifecycle(sandboxId)).toEqual(sandboxBefore);
    expect(await hostCapacity(hostB)).toEqual(capacityBefore);
    expect(await billingState(sandboxId)).toEqual(billingBefore);
    expect(await attachmentState([sharedId, localId])).toEqual(attachmentsBefore);
  } finally {
    await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0,
                               disk_allocated_gb = 0, gpu_allocated = 0
               WHERE id = ${hostB}`;
  }
});

dbTest('bounded legacy repair rearms only the exact phantom marker', async () => {
  const sandboxId = await sandbox(hostA);
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${sandboxId}`;
  const before = new Date(Date.now() - 60_000);
  const phantomId = await volume('shared', sandboxId, hostA, '/mnt/phantom', before);
  const unrelatedId = await volume('shared', sandboxId, hostA, '/mnt/unrelated', before);
  await pg!`UPDATE volume_attachments SET error = ${SHARED_ATTACHMENT_REPLAY_ERROR} WHERE id = ${phantomId}`;
  await pg!`UPDATE volume_attachments SET error = 'detach failed but mount remains live' WHERE id = ${unrelatedId}`;

  const repaired = await repairLegacySharedVolumeReplayAttachments(db, { sandboxId, limit: 1 });
  expect(repaired).toEqual([phantomId]);
  const rows = await pg!`
    SELECT id, state, attached_at, operation_command_id, error
      FROM volume_attachments WHERE id IN (${phantomId}, ${unrelatedId})`;
  const byId = new Map(rows.map((row: any) => [row.id, row]));
  expect(byId.get(phantomId)).toMatchObject({
    state: 'pending', attached_at: null, operation_command_id: null,
    error: SHARED_ATTACHMENT_REPLAY_ERROR,
  });
  expect(byId.get(unrelatedId)?.state).toBe('attached');
  expect(byId.get(unrelatedId)?.error).toBe('detach failed but mount remains live');
});
