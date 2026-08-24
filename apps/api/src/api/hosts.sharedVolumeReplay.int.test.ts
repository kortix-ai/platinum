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
import { SHARED_ATTACHMENT_REPLAY_ERROR } from '../sharedVolumeAttachmentDispatch';
import { hostsRoute } from './hosts';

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

dbTest('late source-host failed start cannot rearm target-owned Shared rows', async () => {
  const sandboxId = await sandbox(hostB);
  const before = new Date(Date.now() - 60_000);
  const sharedId = await volume('shared', sandboxId, hostB, '/mnt/target', before);
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(hostA, {
    commandId,
    status: 'failed',
    errorMessage: 'late source completion',
    sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: 'late source completion' },
  });
  expect(response.status).toBe(200);
  const [row] = await pg!`
    SELECT state, host_id, attached_at, operation_command_id, error
      FROM volume_attachments WHERE id = ${sharedId}`;
  expect(row.state).toBe('attached');
  expect(row.host_id).toBe(hostB);
  expect(row.attached_at).not.toBeNull();
  expect(row.operation_command_id).not.toBeNull();
  expect(row.error).toBeNull();
});
