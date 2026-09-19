// D2: after an abrupt VM death the volume reads `available` while its
// attachment is still live.
//
// The synthetic CH-death path releases the Local Volume PROJECTION and leaves
// `volume_attachments` untouched, so `GET /v1/volumes/:id` answers
// `state: available` together with `attachment_count: 1` and the next attach
// collides with `volume_attachments_one_live_rw_per_legacy_volume_uq`.
//
// Every case below drives the REAL reconcileOrphanedVolumeAttachments against
// real Postgres. The two that must NOT fire (a running sandbox, a stopped but
// resumable one) matter more than the one that must: a false positive here
// takes a volume away from a live workload.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { flushAudit } from './audit';
import { db } from './db/client';
import { ORPHAN_VOLUME_ATTACHMENT_GRACE_SECONDS, reconcileOrphanedVolumeAttachments } from './reconciler';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
const sandboxIds: string[] = [];
const volumeIds: string[] = [];

const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** A Local Volume plus a live attachment, aged past the grace window. */
async function seedPair(opts: {
  sandboxState: string;
  /** What the volume projection says. 'released' is the D2 shape. */
  projection: 'attached' | 'released';
  stoppedAt?: 'old' | 'fresh' | null;
  deleted?: boolean;
  attachmentAge?: 'old' | 'fresh';
  driver?: 'local' | 'object_fuse';
}): Promise<{ sandboxId: string; volumeId: string; attachmentId: string }> {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: opts.sandboxState });
  sandboxIds.push(sandboxId);
  const volumeId = uniq('vol_d2');
  volumeIds.push(volumeId);
  const attachmentId = uniq('vatt_d2');
  const shared = opts.driver === 'object_fuse';
  await pg!`INSERT INTO volumes
    (id, org_id, host_id, name, type, driver, size_gb, backing_type, backing_path, state,
     attached_to, attached_device_path, attached_at, mount_path)
    VALUES (${volumeId}, ${orgId}, ${hostId}, ${volumeId},
            ${shared ? 'shared' : 'local'}, ${shared ? 'object_fuse' : 'local'}, 1, 'local_nvme',
            ${shared ? null : '/tmp/test-d2.ext4'},
            ${opts.projection === 'attached' ? 'attached' : 'available'},
            ${opts.projection === 'attached' ? sandboxId : null},
            ${opts.projection === 'attached' ? '/dev/vdb' : null},
            ${opts.projection === 'attached' ? new Date() : null},
            '/mnt/data')`;
  await pg!`INSERT INTO volume_attachments
    (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attached_at, updated_at)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/data', '', 'rw',
            ${opts.driver ?? 'local'}, 'attached', NOW(),
            ${opts.attachmentAge === 'fresh' ? pg!`NOW()` : pg!`NOW() - INTERVAL '1 hour'`})`;
  if (opts.deleted) {
    await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = NOW() WHERE id = ${sandboxId}`;
  } else if (opts.stoppedAt === 'old') {
    await pg!`UPDATE sandboxes SET stopped_at = NOW() - INTERVAL '1 hour' WHERE id = ${sandboxId}`;
  } else if (opts.stoppedAt === 'fresh') {
    await pg!`UPDATE sandboxes SET stopped_at = NOW() WHERE id = ${sandboxId}`;
  }
  return { sandboxId, volumeId, attachmentId };
}

const liveAttachments = async (volumeId: string) =>
  (await pg!`SELECT id, state, detached_at, error FROM volume_attachments
              WHERE volume_id = ${volumeId} AND detached_at IS NULL`) as any[];

const volumeRow = async (volumeId: string) =>
  ((await pg!`SELECT state, attached_to, attached_device_path, attached_at
               FROM volumes WHERE id = ${volumeId}`) as any[])[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
});

afterAll(async () => {
  if (!pg) return;
  for (const id of volumeIds) {
    await pg`DELETE FROM volume_attachments WHERE volume_id = ${id}`;
    await pg`DELETE FROM volumes WHERE id = ${id}`;
  }
  for (const id of sandboxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a RUNNING sandbox keeps its attachment and its lease', async () => {
  const { volumeId, attachmentId } = await seedPair({ sandboxState: 'running', projection: 'attached' });
  const settled = await reconcileOrphanedVolumeAttachments(db);
  expect(settled.map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);
  expect(await volumeRow(volumeId)).toMatchObject({ state: 'attached' });
});

dbTest('a STOPPED but resumable sandbox keeps its attachment (matrix case 1)', async () => {
  const { volumeId, attachmentId } = await seedPair({
    sandboxState: 'stopped', projection: 'attached', stoppedAt: 'old',
  });
  const settled = await reconcileOrphanedVolumeAttachments(db);
  expect(settled.map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);
  expect(await volumeRow(volumeId)).toMatchObject({ state: 'attached' });
});

dbTest('a failed-start sandbox that still HOLDS its lease is left alone', async () => {
  // reconcileTerminalLocalVolumeLeases' rule: failed-start is restartable and
  // keeps exclusive ownership of the host-local ext4 image. Nothing here has
  // published the volume as free, so nothing is reconciled.
  const { volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'attached', stoppedAt: 'old',
  });
  const settled = await reconcileOrphanedVolumeAttachments(db);
  expect(settled.map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);
  expect(await volumeRow(volumeId)).toMatchObject({ state: 'attached' });
});

dbTest('D2: an abrupt VM death whose lease was already released is settled', async () => {
  const { sandboxId, volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'released', stoppedAt: 'old',
  });
  // The defect, as observed on the rig: available + attachment_count 1.
  expect(await volumeRow(volumeId)).toMatchObject({ state: 'available', attached_to: null });
  expect(await liveAttachments(volumeId)).toHaveLength(1);

  const settled = await reconcileOrphanedVolumeAttachments(db);
  expect(settled).toContainEqual({
    attachmentId, volumeId, sandboxId, sandboxState: 'failed-start', reason: 'lease_already_released',
  });
  expect(await liveAttachments(volumeId)).toHaveLength(0);
  const [row] = (await pg!`SELECT state, detached_at, error FROM volume_attachments WHERE id = ${attachmentId}`) as any[];
  expect(row.state).toBe('failed');
  expect(row.detached_at).not.toBeNull();
  expect(row.error).toContain('lease was already released');
  expect(await volumeRow(volumeId)).toMatchObject({
    state: 'available', attached_to: null, attached_device_path: null, attached_at: null,
  });

  // Idempotent: the next cycles find nothing left to do and change nothing.
  expect(await reconcileOrphanedVolumeAttachments(db)).not.toContainEqual(expect.objectContaining({ attachmentId }));
  expect(await reconcileOrphanedVolumeAttachments(db)).not.toContainEqual(expect.objectContaining({ attachmentId }));
  expect(await liveAttachments(volumeId)).toHaveLength(0);
});

dbTest('the grace window is honoured: a fresh death is not reconciled yet', async () => {
  const { volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'released', stoppedAt: 'fresh',
  });
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);

  // Age the evidence past the documented window and it qualifies.
  await pg!`UPDATE sandboxes SET stopped_at = NOW() - make_interval(secs => ${ORPHAN_VOLUME_ATTACHMENT_GRACE_SECONDS + 60})
             WHERE id = (SELECT sandbox_id FROM volume_attachments WHERE id = ${attachmentId})`;
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).toContain(attachmentId);
});

dbTest('a live host command for the attachment defers the reconcile', async () => {
  const { volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'released', stoppedAt: 'old',
  });
  const commandId = uniq('cmd_d2');
  const sandboxId = ((await pg!`SELECT sandbox_id FROM volume_attachments WHERE id = ${attachmentId}`) as any[])[0].sandbox_id;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
            VALUES (${commandId}, ${hostId}, ${sandboxId}, 'volume.detach',
                    ${pg!.json({ attachmentId })}, 'in_progress', NOW())`;
  await pg!`UPDATE volume_attachments SET operation_command_id = ${commandId} WHERE id = ${attachmentId}`;
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);

  await pg!`UPDATE host_commands SET status = 'failed', finished_at = NOW() WHERE id = ${commandId}`;
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).toContain(attachmentId);
  await pg!`DELETE FROM host_commands WHERE id = ${commandId}`;
});

dbTest('a terminally DELETED sandbox settles local and object_fuse attachments', async () => {
  const local = await seedPair({ sandboxState: 'running', projection: 'attached', deleted: true });
  const shared = await seedPair({
    sandboxState: 'running', projection: 'released', deleted: true, driver: 'object_fuse',
  });
  const settled = await reconcileOrphanedVolumeAttachments(db);
  const byId = new Map(settled.map((s) => [s.attachmentId, s]));
  expect(byId.get(local.attachmentId)?.reason).toBe('sandbox_deleted');
  expect(byId.get(shared.attachmentId)?.reason).toBe('sandbox_deleted');
  for (const id of [local.attachmentId, shared.attachmentId]) {
    const [row] = (await pg!`SELECT state, detached_at, error FROM volume_attachments WHERE id = ${id}`) as any[];
    expect(row).toMatchObject({ state: 'detached', error: null });
    expect(row.detached_at).not.toBeNull();
  }
  expect(await volumeRow(local.volumeId)).toMatchObject({
    state: 'available', attached_to: null, attached_device_path: null, attached_at: null,
  });
});

dbTest('every reconciled attachment leaves an audit row against the volume', async () => {
  const { sandboxId, volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'released', stoppedAt: 'old',
  });
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).toContain(attachmentId);
  await flushAudit();
  const [event] = (await pg!`SELECT action, resource_type, resource_id, actor_type, status, metadata
                               FROM audit_events
                              WHERE resource_id = ${volumeId} AND action = 'volume.attachment_reconciled'`) as any[];
  expect(event).toMatchObject({
    action: 'volume.attachment_reconciled',
    resource_type: 'volume',
    resource_id: volumeId,
    actor_type: 'system',
    status: 'ok',
  });
  expect(event.metadata).toMatchObject({
    attachment_id: attachmentId,
    sandbox_id: sandboxId,
    sandbox_state: 'failed-start',
    reason: 'lease_already_released',
    driver: 'local',
    mount_path: '/mnt/data',
  });
});

dbTest('a JuiceFS attachment is never touched — its detach has another owner', async () => {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(sandboxId);
  const volumeId = uniq('vol_d2jfs');
  volumeIds.push(volumeId);
  const attachmentId = uniq('vatt_d2jfs');
  await pg!`INSERT INTO volumes (id, org_id, host_id, name, type, driver, size_gb, backing_type, state, mount_path)
            VALUES (${volumeId}, ${orgId}, ${hostId}, ${volumeId}, 'shared', 'juicefs', 1, 'local_nvme', 'available', '/mnt/shared')`;
  await pg!`INSERT INTO volume_attachments
            (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state, attached_at, updated_at)
            VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/shared', '', 'rw', 'juicefs',
                    'attached', NOW(), NOW() - INTERVAL '1 hour')`;
  await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = NOW() WHERE id = ${sandboxId}`;
  expect((await reconcileOrphanedVolumeAttachments(db)).map((s) => s.attachmentId)).not.toContain(attachmentId);
  expect(await liveAttachments(volumeId)).toHaveLength(1);
});

dbTest('a concurrent attach cannot interleave, and an attach AFTER the reconcile succeeds', async () => {
  const { sandboxId, volumeId, attachmentId } = await seedPair({
    sandboxState: 'failed-start', projection: 'released', stoppedAt: 'old',
  });
  // A second sandbox racing for the same volume, admitted exactly the way
  // POST /v1/volumes/:id/attach admits one: lock the volume row, then insert.
  const rival = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(rival);
  const rivalAttachment = uniq('vatt_d2rival');

  // BEFORE the reconcile the rival collides on the live-attachment index. That
  // is the D2 consequence: the volume reads available and cannot be attached.
  let collided = false;
  try {
    await pg!`INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state)
      VALUES (${rivalAttachment}, ${volumeId}, ${rival}, ${hostId}, '/mnt/data', '', 'rw', 'local', 'pending')`;
  } catch (error: any) {
    collided = error?.code === '23505'
      && String(error?.constraint_name ?? error?.constraint ?? error?.message)
        .includes('volume_attachments_one_live_rw_per_legacy_volume_uq');
  }
  expect(collided).toBe(true);

  // Hold the volume row in one transaction while the reconcile runs, and prove
  // the reconcile cannot settle the pair until that attach commits or rolls
  // back — the two never interleave on the same volume.
  const holder = intPg(2);
  let lockReleasedAt = 0;
  let lockAcquired!: () => void;
  const locked = new Promise<void>((resolve) => { lockAcquired = resolve; });
  const held = holder.begin(async (tx) => {
    await tx`SELECT id FROM volumes WHERE id = ${volumeId} FOR UPDATE`;
    lockAcquired();
    await new Promise((resolve) => setTimeout(resolve, 700));
    lockReleasedAt = Date.now();
  });
  await locked;
  const reconciling = reconcileOrphanedVolumeAttachments(db)
    .then((r) => ({ settledAt: Date.now(), r }));
  const raced = await Promise.race([
    reconciling.then(() => ({ done: true })),
    new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 250)),
  ]);
  expect(raced).toMatchObject({ done: false });   // blocked on the volume row lock
  await held;
  const { settledAt, r: settled } = await reconciling;
  await holder.end();
  expect(settledAt).toBeGreaterThanOrEqual(lockReleasedAt);
  expect(settled.map((s) => s.attachmentId)).toContain(attachmentId);
  expect(settled.find((s) => s.attachmentId === attachmentId)?.sandboxId).toBe(sandboxId);

  // AFTER the reconcile the same attach that collided now succeeds.
  await pg!`INSERT INTO volume_attachments
    (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state)
    VALUES (${rivalAttachment}, ${volumeId}, ${rival}, ${hostId}, '/mnt/data', '', 'rw', 'local', 'pending')`;
  const live = await liveAttachments(volumeId);
  expect(live).toHaveLength(1);
  expect(live[0].id).toBe(rivalAttachment);
});
