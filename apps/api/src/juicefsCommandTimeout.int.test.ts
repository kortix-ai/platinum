import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { reapExpiredHostCommands } from './hostCommandReaper';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>;
let orgId: string, hostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const unique = (kind: string) => `jftime_${kind}_${process.pid}_${sequence++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

async function seedDetach() {
  const volumeId = unique('vol'), attachmentId = unique('att'), operationId = unique('op'), commandId = unique('cmd');
  await pg`INSERT INTO volumes (id, org_id, size_gb, state, name, type, driver, generation)
    VALUES (${volumeId}, ${orgId}, 1, 'available', ${volumeId}, 'shared', 'juicefs', 1)`;
  await pg`INSERT INTO host_commands
    (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at, visibility_timeout_s, max_attempts)
    VALUES (${commandId}, ${hostId}, ${sandboxId}, 'volume.juicefs_detach',
      ${pg.json({ operationId, attachmentId })}, 'in_progress', now() - interval '6 minutes', now() - interval '6 minutes', 300, 3)`;
  await pg`INSERT INTO volume_attachments
    (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch, attached_at, operation_command_id)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${`/mnt/${attachmentId}`}, 'rw', 'detaching', 'juicefs', 1, now(), ${commandId})`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'detach', ${operationId}, ${'a'.repeat(64)},
      'dispatched', ${commandId}, ${pg.json({ attachEpoch: 1, volumeGeneration: 1 })})`;
  return { volumeId, attachmentId, operationId, commandId };
}

dbTest('an acknowledged expired detach preserves its fence and converges from the exact host receipt', async () => {
  const seeded = await seedDetach();
  await reapExpiredHostCommands();
  const [expired] = await pg`SELECT status FROM host_commands WHERE id = ${seeded.commandId}`;
  expect(expired.status).toBe('timeout'); // Never a blind mutation retry, even with max_attempts > 1.
  await reconcileJuicefsVolumeOperations();
  const [uncertain] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${seeded.operationId}`;
  expect(uncertain.state).toBe('uncertain');
  const [held] = await pg`SELECT state, detached_at, operation_command_id FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(held).toMatchObject({ state: 'detaching', detached_at: null, operation_command_id: seeded.commandId });

  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '1 minute' WHERE id = ${seeded.operationId}`;
  await replayUncertainJuicefsOperations();
  const [replay] = await pg`SELECT command_id FROM juicefs_volume_operations WHERE id = ${seeded.operationId}`;
  const [status] = await pg`SELECT op, sandbox_id, payload FROM host_commands WHERE id = ${replay.command_id}`;
  expect(status).toMatchObject({ op: 'volume.juicefs_status', sandbox_id: null, payload: { operationId: seeded.operationId, kind: 'detach' } });
  const receipt = {
    operationId: seeded.operationId, kind: 'detach', state: 'succeeded', commandOp: 'volume.juicefs_detach',
    organizationId: orgId, volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1,
    result: { volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true },
  };
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(receipt)}, finished_at = now() WHERE id = ${replay.command_id}`;
  await reconcileJuicefsVolumeOperations();
  const [finished] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${seeded.operationId}`;
  expect(finished.state).toBe('succeeded');
  const [detached] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(detached.state).toBe('detached');
  expect(detached.detached_at).not.toBeNull();
});

dbTest('legacy expired failed commands remain ambiguous during a mixed-version CP rollout', async () => {
  const seeded = await seedDetach();
  await pg`UPDATE host_commands SET status = 'failed', finished_at = now(),
    error_message = ' [reconcile: in_progress past visibility_timeout, host-agent crash?]' WHERE id = ${seeded.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${seeded.operationId}`;
  expect(operation.state).toBe('uncertain');
  const [attachment] = await pg`SELECT state, detached_at FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detaching', detached_at: null });
});

dbTest('a mismatched failed status cannot restore the attachment projection or release its pending detach', async () => {
  const seeded = await seedDetach();
  const receipt = { operationId: seeded.operationId, kind: 'detach', state: 'failed', commandOp: 'volume.juicefs_detach',
    organizationId: orgId, volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 2 };
  await pg`UPDATE host_commands SET op='volume.juicefs_status', status='done', finished_at=now(),
    result=${pg.json(receipt)} WHERE id=${seeded.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${seeded.operationId}`;
  expect(operation.state).toBe('uncertain');
  const [held] = await pg`SELECT state,detached_at,operation_command_id FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  expect(held).toMatchObject({ state: 'detaching', detached_at: null, operation_command_id: seeded.commandId });
  // A later correctly fenced host failure is still a real terminal failure.
  await pg`UPDATE juicefs_volume_operations SET state='dispatched' WHERE id=${seeded.operationId}`;
  await pg`UPDATE host_commands SET result=${pg.json({ ...receipt, volumeGeneration: 1 })} WHERE id=${seeded.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [failed] = await pg`SELECT state FROM juicefs_volume_operations WHERE id=${seeded.operationId}`;
  const [attached] = await pg`SELECT state FROM volume_attachments WHERE id=${seeded.attachmentId}`;
  expect(failed.state).toBe('failed');
  expect(attached.state).toBe('attached');
});

dbTest('an old detach receipt cannot clear a newer attachment epoch', async () => {
  const seeded = await seedDetach();
  await pg`UPDATE volume_attachments SET attach_epoch = 2 WHERE id = ${seeded.attachmentId}`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now(), result = ${pg.json({
    volumeId: seeded.volumeId, attachmentId: seeded.attachmentId, volumeGeneration: 1, attachEpoch: 1, detached: true,
  })} WHERE id = ${seeded.commandId}`;
  await reconcileJuicefsVolumeOperations();
  const [operation] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${seeded.operationId}`;
  expect(operation.state).toBe('uncertain');
  expect(operation.manual_required_at).not.toBeNull();
  const [attachment] = await pg`SELECT state, attach_epoch, detached_at FROM volume_attachments WHERE id = ${seeded.attachmentId}`;
  expect(attachment).toMatchObject({ state: 'detaching', attach_epoch: 2, detached_at: null });
});

dbTest('ordinary command retries and failures retain their existing policy', async () => {
  const retryId = unique('retry'), failId = unique('fail');
  for (const [id, maxAttempts] of [[retryId, 3], [failId, 1]] as const) {
    await pg`INSERT INTO host_commands (id, host_id, op, payload, status, picked_at, visibility_timeout_s, max_attempts)
      VALUES (${id}, ${hostId}, 'sandbox.exec', '{}'::jsonb, 'in_progress', now() - interval '2 minutes', 60, ${maxAttempts})`;
  }
  await reapExpiredHostCommands();
  const [retry] = await pg`SELECT status, picked_at FROM host_commands WHERE id = ${retryId}`;
  const [failed] = await pg`SELECT status FROM host_commands WHERE id = ${failId}`;
  expect(retry).toMatchObject({ status: 'pending', picked_at: null });
  expect(failed.status).toBe('failed');
});
