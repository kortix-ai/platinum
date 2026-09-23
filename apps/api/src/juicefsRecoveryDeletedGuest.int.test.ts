import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { advanceJuicefsFilesystemRecoveryReattach, dispatchPendingJuicefsFilesystemRecoveryIncidentAcks, finalizeJuicefsFilesystemRecoveryEpoch } from './juicefsQuotaRecovery';
import { requestJuicefsQuotaRecoveryHandoff } from './juicefsQuotaRecoveryHandoff';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

// Recovery fixtures below belong to Development; never rely on an ambient lane.
const priorDeploymentEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
beforeAll(() => { process.env.PT_JUICEFS_ENVIRONMENT = 'development'; });
afterAll(() => {
  if (priorDeploymentEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = priorDeploymentEnvironment;
});

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const unique = (kind: string) => `jfdeletedrec_${kind}_${process.pid}_${sequence++}`;
const incidentId = unique('incident'), leaseId = unique('lease'), fingerprint = 'b'.repeat(64), digest = 'a'.repeat(64);
const manifest = { incidentId, previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3',
  quotaRecoveryManifestComplete: true, rootTransportRecoveryManifestComplete: true, gitQuotaRecoveryManifestComplete: true,
  quotaRecoveryCount: 0, rootTransportRecoveryCount: 0, gitQuotaRecoveryCount: 0,
  quotaRecoveryDigest: digest, rootTransportRecoveryDigest: digest, gitQuotaRecoveryDigest: digest };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); orgId = await makeOrg(pg); hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg); sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs
    (namespace, incident_id, source_host_id, lease_id, state, roots_fenced_at, previous_root_generation, root_generation, agent_generation,
      attachment_manifest_complete, git_manifest_complete, quota_recovery_manifest_complete, root_transport_recovery_manifest_complete,
      git_quota_recovery_manifest_complete, quota_recovery_count, root_transport_recovery_count, git_quota_recovery_count,
      quota_recovery_digest, root_transport_recovery_digest, git_quota_recovery_digest)
    VALUES ('development', ${incidentId}, ${hostId}, ${leaseId}, 'repairing', now(), '1', '2', '3', true, true, true, true, true,
      0, 0, 0, ${digest}, ${digest}, ${digest})`;
});

async function clean() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
}
beforeEach(async () => {
  if (!pg) return;
  await clean();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'repairing', incident_ack_command_id = NULL,
    incident_acknowledged_at = NULL, completed_at = NULL, manual_required_at = NULL, manual_resolution = NULL WHERE incident_id = ${incidentId}`;
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`;
});
afterAll(async () => {
  if (!pg) return;
  await clean();
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

async function seed(options: { pending?: boolean; deleted?: boolean; inactive?: 'stopped' | 'failed-start'; proof?: string } = {}) {
  const volumeId = unique('vol'), attachmentId = unique('att'), parentId = unique('parent'), childId = unique('child'), commandId = unique('cmd');
  if (options.deleted !== false) await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandboxId}`;
  else await pg`UPDATE sandboxes SET state = ${options.inactive ?? 'running'}, deleted_at = NULL WHERE id = ${sandboxId}`;
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint,
    write_locked, juicefs_quota_recovery_incident_id, juicefs_quota_recovery_host_id, juicefs_quota_recovery_lease_id,
    juicefs_quota_recovery_operation_id, juicefs_quota_recovery_state, juicefs_quota_recovery_started_at)
    VALUES (${volumeId}, ${orgId}, 1, ${volumeId}, 'shared', 'juicefs', 'available', 1, 1000, ${fingerprint}, true,
      ${incidentId}, ${hostId}, ${leaseId}, ${parentId}, ${options.pending ? 'reattaching' : 'acknowledged'}, now())`;
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state)
    VALUES (${parentId}, ${orgId}, ${volumeId}, ${hostId}, 'quota_repair', ${parentId}, ${digest}, 'pending')`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at)
    VALUES (${commandId}, ${hostId}, NULL, 'volume.juicefs_quiesce', ${pg.json({ operationId: childId })}, 'done', now())`;
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch,
    detached_at, operation_command_id, quota_repair_lease_id)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/recovery', 'rw', ${options.pending ? 'pending' : 'detached'},
      'juicefs', ${options.pending ? 2 : 1}, ${options.pending ? null : new Date()}, ${options.pending ? null : commandId}, ${leaseId})`;
  if (options.proof !== 'missing') await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected, result, completed_at)
    VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'quiesce', ${childId}, ${digest},
      ${options.proof === 'uncertain' ? 'uncertain' : 'succeeded'}, ${commandId},
      ${pg.json({ volumeGeneration: options.proof === 'stale generation' ? 2 : 1, attachEpoch: options.proof === 'stale epoch' ? 9 : 1,
        quotaRepairLeaseId: options.proof === 'wrong lease' ? 'wrong-lease' : leaseId,
        namespaceFingerprint: options.proof === 'wrong namespace' ? 'c'.repeat(64) : fingerprint })},
      ${pg.json({ volumeId, attachmentId, attachEpoch: 1, quiesced: true, detached: options.proof !== 'not detached' })}, now())`;
  if (options.pending) await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'reattaching' WHERE incident_id = ${incidentId}`;
  return { volumeId, attachmentId, parentId, childId, commandId };
}

dbTest('global recovery never rearms a deleted guest after exact quota quiesce and still waits for incident ACK', async () => {
  const f = await seed();
  expect(await advanceJuicefsFilesystemRecoveryReattach()).toBe(1);
  const [attachment] = await pg`SELECT state, detached_at, attach_epoch, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment.state).toBe('detached'); expect(attachment.detached_at).not.toBeNull();
  expect(attachment.attach_epoch).toBe(1); expect(attachment.quota_repair_lease_id).toBeNull();
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
  const [volume] = await pg`SELECT write_locked FROM volumes WHERE id = ${f.volumeId}`;
  expect(volume.write_locked).toBe(true);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json({ ...manifest, acknowledged: true })}, finished_at = now()
    WHERE id = (SELECT incident_ack_command_id FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId})`;
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(true);
  const [epoch] = await pg`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(epoch.state).toBe('completed');
});

dbTest('handoff rejects a predecessor/current incident collision before writing a journal', async () => {
  const f = await seed();
  await pg`UPDATE volumes SET juicefs_quota_recovery_state = 'manual_required' WHERE id = ${f.volumeId}`;
  await expect(requestJuicefsQuotaRecoveryHandoff({ volumeId: f.volumeId, previousOperationId: f.parentId,
    incidentId, sourceHostId: hostId, leaseId })).rejects.toMatchObject({ code: 'juicefs_handoff_not_applicable' });
  const rows = await pg`SELECT id FROM juicefs_recovery_handoffs WHERE previous_operation_id = ${f.parentId}`;
  expect(rows).toHaveLength(0);
});

dbTest('a deletion after rearm retires only an unissued new epoch with its exact prior detach proof', async () => {
  const f = await seed({ pending: true });
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
  const [attachment] = await pg`SELECT state, attach_epoch, detached_at, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detached', attach_epoch: 2, quota_repair_lease_id: null });
  expect(attachment.detached_at).not.toBeNull();
});

for (const state of ['stopped', 'failed-start'] as const) {
  dbTest(`an inactive ${state} guest retires only an unissued new epoch with its exact prior detach proof`, async () => {
    const f = await seed({ pending: true, deleted: false, inactive: state });
    expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
    const [sandbox] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${sandboxId}`;
    const [attachment] = await pg`SELECT state, attach_epoch, detached_at, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
    expect(sandbox).toMatchObject({ state, deleted_at: null });
    expect(attachment).toMatchObject({ state: 'pending', attach_epoch: 2, detached_at: null, quota_repair_lease_id: null });
  });
}

for (const proof of ['missing', 'uncertain', 'stale epoch', 'wrong lease', 'not detached', 'stale generation', 'wrong namespace']) {
  dbTest(`a deleted sandbox cannot retire recovery without exact proof: ${proof}`, async () => {
    const f = await seed({ pending: true, proof });
    expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(0);
    const [attachment] = await pg`SELECT state, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
    expect(attachment).toMatchObject({ state: 'pending', quota_repair_lease_id: leaseId });
  });
}

dbTest('a live guest keeps its reattach intent despite a prior detach proof', async () => {
  const f = await seed({ deleted: false });
  expect(await advanceJuicefsFilesystemRecoveryReattach()).toBe(1);
  const [attachment] = await pg`SELECT state, attach_epoch, detached_at, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'pending', attach_epoch: 2, detached_at: null, quota_repair_lease_id: leaseId });
});

dbTest('a deleted guest without positive proof stays detached and fenced, never rearmed', async () => {
  const f = await seed({ proof: 'missing' });
  expect(await advanceJuicefsFilesystemRecoveryReattach()).toBe(1);
  const [attachment] = await pg`SELECT state, attach_epoch, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detached', attach_epoch: 1, quota_repair_lease_id: leaseId });
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(0);
  expect(await finalizeJuicefsFilesystemRecoveryEpoch()).toBe(false);
  const [epoch] = await pg`SELECT state FROM juicefs_filesystem_recovery_epochs WHERE incident_id = ${incidentId}`;
  expect(epoch.state).toBe('manual_required');
});

dbTest('positive quiesce proof also retires a never-issued duplicate sandbox-delete cleanup intent', async () => {
  const f = await seed({ pending: true });
  const duplicateId = unique('duplicate');
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, expected, manual_required_at)
    VALUES (${duplicateId}, ${orgId}, ${f.volumeId}, ${f.attachmentId}, ${hostId}, 'detach', ${duplicateId}, ${digest}, 'uncertain',
      ${pg.json({ reason: 'sandbox_deleted_without_detach', volumeGeneration: 1, attachEpoch: 2 })}, now())`;
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(1);
  const [duplicate] = await pg`SELECT state, command_id, manual_required_at FROM juicefs_volume_operations WHERE id = ${duplicateId}`;
  expect(duplicate).toMatchObject({ state: 'cancelled', command_id: null, manual_required_at: null });
});

dbTest('any issued command for the new desired epoch prevents using its older detach proof', async () => {
  const f = await seed({ pending: true });
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected)
    VALUES (${unique('issued')}, ${orgId}, ${f.volumeId}, ${f.attachmentId}, ${hostId}, 'attach', ${unique('issued_key')}, ${digest},
      'uncertain', ${f.commandId}, ${pg.json({ volumeGeneration: 1, attachEpoch: 2 })})`;
  expect(await dispatchPendingJuicefsFilesystemRecoveryIncidentAcks()).toBe(0);
  const [attachment] = await pg`SELECT state, quota_repair_lease_id FROM volume_attachments WHERE id = ${f.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'pending', quota_repair_lease_id: leaseId });
});
