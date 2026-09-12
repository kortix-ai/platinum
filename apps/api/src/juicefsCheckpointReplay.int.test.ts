import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

// A checkpoint writer barrier holds its attachment `attached` for the whole
// quiesce/resume pair — dispatch requires it, and both stages leave it that
// way. The uncertain-operation replay used to accept only `pending`/`detaching`
// attachments, so a retryable quiesce child was never re-driven: the child sat
// `uncertain` for ever and its checkpoint parent stayed `pending` with
// manual_required unset, which is invisible to both the operator and the host.
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';
let volumeId = '';
let attachmentId = '';
let sequence = 0;

const uniq = (kind: string) => `jfcr_${kind}_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
const hash = () => 'a'.repeat(64);

/** One checkpoint parent plus its dispatched quiesce/resume child, wired the
 * way juicefsCheckpointDispatch leaves them: the attachment stays attached and
 * carries the child's command id as its fence. */
const seedCheckpointStage = async (stage: 'quiesce' | 'resume') => {
  const leaseId = uniq(`lease_${stage}`);
  const parentId = uniq(`parent_${stage}`);
  const childId = uniq(`child_${stage}`);
  const commandId = uniq(`cmd_${stage}`);
  const commandOp = stage === 'quiesce' ? 'volume.juicefs_checkpoint_quiesce' : 'volume.juicefs_checkpoint_resume';
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${commandId}, ${hostId}, ${sandboxId}, ${commandOp},
                    ${pg!.json({ operationId: childId, attachmentId, checkpointLeaseId: leaseId })},
                    'retryable', now(), now())`;
  await pg!`INSERT INTO juicefs_volume_operations
              (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, expected)
            VALUES (${parentId}, ${orgId}, ${volumeId}, NULL, ${hostId}, 'checkpoint',
                    ${parentId}, ${hash()}, 'pending',
                    ${pg!.json({ checkpointLeaseId: leaseId })})`;
  await pg!`INSERT INTO juicefs_volume_operations
              (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected)
            VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'quiesce',
                    ${childId}, ${hash()}, 'dispatched', ${commandId},
                    ${pg!.json({ attachEpoch: 1, checkpointStage: stage, checkpointLeaseId: leaseId })})`;
  await pg!`UPDATE volume_attachments
               SET state = 'attached', detached_at = NULL, operation_command_id = ${commandId},
                   checkpoint_lease_id = ${leaseId}
             WHERE id = ${attachmentId}`;
  return { parentId, childId, commandId, leaseId };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  volumeId = uniq('vol');
  attachmentId = uniq('att');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation)
           VALUES (${volumeId}, ${orgId}, 1, 'available', ${volumeId}, 'shared', 'juicefs', 1)`;
  await pg`INSERT INTO volume_attachments
             (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at)
           VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/shared', 'rw', 'attached',
                   'juicefs', 1, now())`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE volume_id = ${volumeId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

for (const stage of ['quiesce', 'resume'] as const) {
  dbTest(`a retryable checkpoint ${stage} on an attached attachment is re-driven`, async () => {
    const { childId, commandId, leaseId } = await seedCheckpointStage(stage);

    await reconcileJuicefsVolumeOperations();
    const [reconciled] = await pg!`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${childId}`;
    expect(reconciled?.state).toBe('uncertain');
    // Nothing marked it manual, so the replay is the only thing that can ever
    // move it — which is exactly why it must not skip an attached attachment.
    expect(reconciled?.manual_required_at).toBeNull();

    // The replay deliberately waits out a short settling window.
    await pg!`UPDATE juicefs_volume_operations SET updated_at = now() - interval '1 minute' WHERE id = ${childId}`;
    await replayUncertainJuicefsOperations();

    const [replayed] = await pg!`SELECT state, command_id, attempt FROM juicefs_volume_operations WHERE id = ${childId}`;
    expect(replayed?.state).toBe('dispatched');
    expect(replayed?.command_id).not.toBe(commandId);
    expect(replayed?.attempt).toBe(1);

    const [status] = await pg!`SELECT op, payload, status FROM host_commands WHERE id = ${replayed!.command_id}`;
    expect(status?.op).toBe('volume.juicefs_status');
    expect(status?.payload).toMatchObject({ operationId: childId, kind: 'quiesce' });

    // The new command id is the attachment's fence, or the host's reply would
    // no longer match when it lands.
    const [attachment] = await pg!`SELECT state, operation_command_id, checkpoint_lease_id
                                     FROM volume_attachments WHERE id = ${attachmentId}`;
    expect(attachment?.state).toBe('attached');
    expect(attachment?.operation_command_id).toBe(replayed!.command_id);
    expect(attachment?.checkpoint_lease_id).toBe(leaseId);
  });
}

// The widening is scoped to the two checkpoint stages. An emergency quiesce
// leaves its attachment `detaching`, and no other kind may be re-driven off an
// attached attachment merely because it shares the durable attachment id.
dbTest('a non-checkpoint operation is still not replayed off an attached attachment', async () => {
  const childId = uniq('child_plain');
  const commandId = uniq('cmd_plain');
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
            VALUES (${commandId}, ${hostId}, ${sandboxId}, 'volume.juicefs_detach',
                    ${pg!.json({ operationId: childId, attachmentId })}, 'retryable', now(), now())`;
  await pg!`INSERT INTO juicefs_volume_operations
              (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected)
            VALUES (${childId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'detach',
                    ${childId}, ${hash()}, 'dispatched', ${commandId},
                    ${pg!.json({ attachEpoch: 1 })})`;
  await pg!`UPDATE volume_attachments SET state = 'attached', detached_at = NULL, operation_command_id = ${commandId}
             WHERE id = ${attachmentId}`;

  await reconcileJuicefsVolumeOperations();
  await pg!`UPDATE juicefs_volume_operations SET updated_at = now() - interval '1 minute' WHERE id = ${childId}`;
  await replayUncertainJuicefsOperations();

  const [row] = await pg!`SELECT state, command_id FROM juicefs_volume_operations WHERE id = ${childId}`;
  expect(row?.state).toBe('uncertain');
  expect(row?.command_id).toBe(commandId);
});
