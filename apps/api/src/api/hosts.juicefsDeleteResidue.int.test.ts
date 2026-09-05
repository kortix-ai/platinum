// A host-reported sandbox delete must not tombstone a live JuiceFS
// attachment the way it tombstones Local/object-FUSE ones: JuiceFS keeps
// host-side attachment state (the state file, the virtiofsd export, the
// cross-host RW marker) that a sandbox delete never asks the host to clean
// up. Marking the CP row `detached` here would make the CP believe the
// volume is free while the host still holds it live.
//
// This drives the real host completion route (`/commands/complete`) against
// Postgres and asserts:
//   - the JuiceFS attachment row survives the sandbox delete undetached
//     (so DELETE /v1/volumes/:id keeps refusing the volume, not silently
//     permitting a delete whose host residue is still live)
//   - a durable juicefs_volume_operations row is minted for it, already
//     `uncertain` + `manual_required_at` set, so the admin resolve escape
//     hatch has something to act on
//   - a Local attachment on the SAME sandbox is still tombstoned exactly as
//     before (this fix must not touch non-JuiceFS drivers)

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let templateId = '';
let hostA = '';
let seq = 0;
const sandboxIds: string[] = [];
const volumeIds: string[] = [];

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
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(id);
  return id;
}

async function juicefsAttachment(sandboxId: string, hostId: string, mountPath: string) {
  const volumeId = unique('vol_jfsres');
  const attachmentId = unique('vatt_jfsres');
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1, 1000, ${'0'.repeat(64)})`;
  volumeIds.push(volumeId);
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attach_epoch,
       created_at, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, '', 'rw', 'juicefs', 'attached', 1,
            now(), now(), now())`;
  return { volumeId, attachmentId };
}

async function localAttachment(sandboxId: string, hostId: string, mountPath: string) {
  const volumeId = unique('vol_jfsres_local');
  const attachmentId = unique('vatt_jfsres_local');
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, driver, size_gb, host_id, backing_path, state, attached_to)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'local', 'local', 1, ${hostId},
            ${`/var/platinum/data/volumes/${volumeId}.ext4`}, 'attached', ${sandboxId})`;
  volumeIds.push(volumeId);
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state,
       created_at, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, '', 'rw', 'local', 'attached',
            now(), now(), now())`;
  return { volumeId, attachmentId };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId: hostA });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  for (const sandboxId of sandboxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  }
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  for (const sandboxId of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostA}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('sandbox delete leaves a live JuiceFS attachment undetached and mints a manual-required detach operation, while a Local attachment on the same sandbox still tombstones', async () => {
  const sandboxId = await sandbox(hostA);
  const { volumeId: jfsVolumeId, attachmentId: jfsAttachmentId } = await juicefsAttachment(sandboxId, hostA, '/mnt/jfs-residue');
  const { attachmentId: localAttachmentId } = await localAttachment(sandboxId, hostA, '/mnt/local-residue');
  const commandId = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.delete', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(hostA, {
    commandId,
    status: 'done',
    result: {},
    sandboxStateUpdate: { sandboxId, state: 'deleted' },
  });
  expect(response.status).toBe(200);

  const [jfsRow] = await pg!`
    SELECT state, detached_at FROM volume_attachments WHERE id = ${jfsAttachmentId}`;
  expect(jfsRow.detached_at).toBeNull();
  expect(jfsRow.state).toBe('attached');

  const [localRow] = await pg!`
    SELECT state, detached_at FROM volume_attachments WHERE id = ${localAttachmentId}`;
  expect(localRow.detached_at).not.toBeNull();
  expect(localRow.state).toBe('detached');

  const [op] = await pg!`
    SELECT kind, state, manual_required_at, attachment_id, volume_id, org_id
      FROM juicefs_volume_operations
     WHERE attachment_id = ${jfsAttachmentId}`;
  expect(op).toBeDefined();
  expect(op.kind).toBe('detach');
  expect(op.state).toBe('uncertain');
  expect(op.manual_required_at).not.toBeNull();
  expect(op.volume_id).toBe(jfsVolumeId);
  expect(op.org_id).toBe(orgId);

  // Idempotent: a duplicate host report for the same delete must not mint a
  // second stranded operation for the same attachment.
  const commandId2 = await makeHostCommand(pg!, { hostId: hostA, sandboxId }, {
    op: 'sandbox.delete', status: 'in_progress', createdAt: new Date(),
  });
  await complete(hostA, { commandId: commandId2, status: 'done', result: {}, sandboxStateUpdate: { sandboxId, state: 'deleted' } });
  const ops = await pg!`SELECT id FROM juicefs_volume_operations WHERE attachment_id = ${jfsAttachmentId}`;
  expect(ops.length).toBe(1);
});
