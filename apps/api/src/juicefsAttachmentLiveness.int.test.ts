import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { dispatchPendingJuicefsAttachments } from './juicefsAttachmentDispatch';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, otherHostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const unique = (kind: string) => `jfliveness_${kind}_${process.pid}_${sequence++}`;
const fingerprint = 'b'.repeat(64), bootstrapHash = 'a'.repeat(64);
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); orgId = await makeOrg(pg); hostId = await makeHost(pg, { state: 'ready' });
  otherHostId = await makeHost(pg, { state: 'ready' }); templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapHash });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapHash}, ${fingerprint}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
});

async function clean() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHostId})`;
}
beforeEach(async () => {
  if (!pg) return;
  await clean();
  await pg`UPDATE sandboxes SET state = 'running', deleted_at = NULL, host_id = ${hostId} WHERE id = ${sandboxId}`;
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now() WHERE id = ${hostId}`;
});
afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await clean();
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHostId})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await pg.end();
});

async function seed() {
  const volumeId = unique('vol'), attachmentId = unique('att');
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, 1, ${volumeId}, 'shared', 'juicefs', 'available', 1, 1000, ${fingerprint})`;
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/mnt/liveness', 'rw', 'pending', 'juicefs', 1)`;
  return { volumeId, attachmentId };
}

async function waitForBlockedBackend(blockerPid: number): Promise<number> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const [waiting] = await pg`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ${blockerPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`;
    if (waiting) return waiting.pid;
    await Bun.sleep(10);
  }
  throw new Error('expected concurrent PostgreSQL lock wait did not occur');
}

dbTest('an unchanged live desired guest still dispatches exactly one attach', async () => {
  const f = await seed();
  expect(await dispatchPendingJuicefsAttachments()).toBe(1);
  expect(await dispatchPendingJuicefsAttachments()).toBe(0);
  const [count] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id = ${f.volumeId}`;
  expect(count.n).toBe(1);
});

for (const transition of ['delete', 'stop', 'move']) {
  dbTest(`the real attachment dispatcher rejects a concurrent guest ${transition} after its candidate scan`, async () => {
    const f = await seed();
    let unlock!: () => void, locked!: (pid: number) => void;
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<number>(resolve => { locked = resolve; });
    const blocker = pg.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-volume-admission:' + orgId}, 0))`;
      const [backend] = await tx`SELECT pg_backend_pid() AS pid`;
      locked(backend!.pid);
      await release;
    });
    const pid = await acquired;
    const dispatch = dispatchPendingJuicefsAttachments();
    try {
      // PostgreSQL proves that the real dispatcher has read the original
      // live candidate and is now waiting on its org lock. No source mock or
      // fixed delay is used to manufacture the critical ordering.
      expect(await waitForBlockedBackend(pid)).toBeGreaterThan(0);
      if (transition === 'delete') await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${sandboxId}`;
      if (transition === 'stop') await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${sandboxId}`;
      if (transition === 'move') await pg`UPDATE sandboxes SET host_id = ${otherHostId} WHERE id = ${sandboxId}`;
    } finally { unlock(); await blocker; }
    expect(await dispatch).toBe(0);
    const [attachment] = await pg`SELECT state, operation_command_id, attach_epoch FROM volume_attachments WHERE id = ${f.attachmentId}`;
    expect(attachment).toMatchObject({ state: 'pending', operation_command_id: null, attach_epoch: 1 });
    const [count] = await pg`SELECT count(*)::int AS n FROM juicefs_volume_operations WHERE volume_id = ${f.volumeId}`;
    expect(count.n).toBe(0);
  });
}

dbTest('a deletion after the fresh guest check waits until attach admission commits', async () => {
  const f = await seed();
  let unlock!: () => void, locked!: (pid: number) => void;
  const release = new Promise<void>(resolve => { unlock = resolve; });
  const acquired = new Promise<number>(resolve => { locked = resolve; });
  // Pause the real dispatcher at its next resource lock, after it has pinned
  // the live guest. A delete cannot pass that SHARE lock before command commit.
  const blocker = pg.begin(async tx => {
    await tx`SELECT id FROM volumes WHERE id = ${f.volumeId} FOR UPDATE`;
    const [backend] = await tx`SELECT pg_backend_pid() AS pid`;
    locked(backend!.pid); await release;
  });
  const pid = await acquired;
  const dispatch = dispatchPendingJuicefsAttachments();
  let deletion: Promise<unknown> = Promise.resolve(), deleteCommitted = false;
  try {
    const dispatcherPid = await waitForBlockedBackend(pid);
    deletion = pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${sandboxId}`
      .then(() => { deleteCommitted = true; });
    expect(await waitForBlockedBackend(dispatcherPid)).toBeGreaterThan(0);
    expect(deleteCommitted).toBe(false);
  } finally { unlock(); await blocker; await Promise.all([dispatch, deletion]); }
  expect(await dispatch).toBe(1); expect(deleteCommitted).toBe(true);
  const [guest] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sandboxId}`;
  expect(guest.deleted_at).not.toBeNull();
});
