import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { reconcileSharedVolumeAttachments } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
const ORG = 'org_vatt_generation';
const HOST = 'host_vatt_generation';
const TPL = 'tpl_vatt_generation';
const SBX = 'sbx_vatt_generation';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await makeOrg(pg, { id: ORG });
  await makeHost(pg, { id: HOST, state: 'ready' });
  await makeTemplate(pg, { id: TPL, hostId: HOST });
  await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: SBX, state: 'running' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

async function seedGeneration(type: 'local' | 'shared') {
  const suffix = type;
  const volumeId = `vol_vatt_generation_${suffix}`;
  const attachmentId = `vatt_generation_${suffix}`;
  const oldCommandId = `cmd_vatt_old_${suffix}`;
  const currentCommandId = `cmd_vatt_current_${suffix}`;
  await pg!`DELETE FROM host_commands WHERE id IN (${oldCommandId}, ${currentCommandId})`;
  await pg!`DELETE FROM volume_attachments WHERE id = ${attachmentId}`;
  await pg!`DELETE FROM volumes WHERE id = ${volumeId}`;
  await pg!`
    INSERT INTO volumes (id, org_id, name, type, size_gb, host_id, backing_path, state, attached_to, created_at)
    VALUES (${volumeId}, ${ORG}, ${`generation-${suffix}`}, ${type},
            1, ${type === 'local' ? HOST : null}, ${type === 'local' ? `/var/platinum/data/volumes/${volumeId}.ext4` : null},
            ${type === 'local' ? 'attaching' : 'available'}, ${type === 'local' ? SBX : null}, NOW())`;
  await pg!`
    INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state, operation_command_id, created_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${SBX}, ${HOST}, ${`/mnt/${suffix}`}, '', 'rw', 'pending', ${currentCommandId}, NOW(), NOW())`;
  for (const [id, status] of [[oldCommandId, 'done'], [currentCommandId, 'pending']] as const) {
    await pg!`
      INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, result, created_at, finished_at, max_attempts)
      VALUES (${id}, ${HOST}, ${SBX}, ${type === 'local' ? 'volume.attach' : 'volume.shared_attach'},
              ${pg!.json({ attachmentId, volumeId, sandboxId: SBX })}, ${status},
              ${pg!.json({ device_path: '/dev/vdz' })}, NOW(), ${status === 'done' ? new Date() : null}, 1)`;
  }
  return { volumeId, attachmentId, oldCommandId, currentCommandId };
}

for (const type of ['shared', 'local'] as const) {
  dbTest(`${type} attachment ignores a historical terminal command after the operation generation rotates`, async () => {
    const ids = await seedGeneration(type);
    await reconcileSharedVolumeAttachments();
    let [attachment] = await pg!`SELECT state, operation_command_id FROM volume_attachments WHERE id = ${ids.attachmentId}`;
    expect(attachment.state).toBe('pending');
    expect(attachment.operation_command_id).toBe(ids.currentCommandId);

    await pg!`UPDATE host_commands SET status = 'done', finished_at = NOW() WHERE id = ${ids.currentCommandId}`;
    await reconcileSharedVolumeAttachments();
    [attachment] = await pg!`SELECT state, operation_command_id FROM volume_attachments WHERE id = ${ids.attachmentId}`;
    expect(attachment.state).toBe('attached');
  });
}
