// A sandbox deleted while its JuiceFS attachment was still `pending` never
// reached `attached`, so the attachment carries no detachedAt and its detach
// operation carries no command. dispatchDeletedSandboxJuicefsDetaches selects
// exactly that shape, and resumeJuicefsOperation used to refuse exactly that
// shape -- the dispatcher picked these up every tick, every resume was refused
// with juicefs_operation_fence_changed, and the refusal was swallowed by that
// loop's bare catch. Measured on the two-host rig: twelve attachments stuck
// `pending` for over an hour behind deleted sandboxes, their volumes
// permanently undeletable (409 juicefs_volume_lifecycle_busy) with no log line
// anywhere naming the cause.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { JuicefsOperationRecoveryError, resumeJuicefsOperation } from './juicefsOperationRecovery';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const unique = (kind: string) => `jforphan_${kind}_${process.pid}_${sequence++}`;
const fingerprint = 'b'.repeat(64);
const bootstrapHash = 'a'.repeat(64), storageHash = 'c'.repeat(64);
const filesystemUuid = '550e8400-e29b-41d4-a716-446655440077';
const digest = 'a'.repeat(64);
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development',
    PT_JUICEFS_FILESYSTEM_NAME: 'platinum-orphan-test', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapHash });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapHash}, ${fingerprint}, ${storageHash}, 'platinum-orphan-test', ${filesystemUuid}, 'ready')
    ON CONFLICT (namespace) DO UPDATE SET config_fingerprint = EXCLUDED.config_fingerprint, state = 'ready'`;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint},
    juicefs_bootstrap_v = 1, juicefs_bootstrap_config_fingerprint = ${bootstrapHash} WHERE id = ${hostId}`;
  templateId = await makeTemplate(pg);
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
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
  await pg`UPDATE hosts SET last_heartbeat = now(), state = 'ready' WHERE id = ${hostId}`;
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
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND filesystem_uuid = ${filesystemUuid}`;
  await pg.end();
});

/** The exact shape a sandbox delete leaves behind when the attachment never
 * finished attaching: no detachedAt, no owning command, orphan reason. */
async function seedOrphan(opts: { state?: string; deleted?: boolean } = {}) {
  const volumeId = unique('vol'), attachmentId = unique('att'), operationId = unique('op');
  const mountPath = '/mnt/orphan';
  const attachEpoch = 1;
  await pg`UPDATE sandboxes SET state = ${opts.deleted === false ? 'running' : 'deleted'},
    deleted_at = ${opts.deleted === false ? null : new Date()} WHERE id = ${sandboxId}`;
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, 1, ${volumeId}, 'shared', 'juicefs', 'available', 1, 1000, ${fingerprint})`;
  await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, driver, attach_epoch)
    VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, ${mountPath}, 'rw', ${opts.state ?? 'pending'}, 'juicefs', ${attachEpoch})`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, attachment_id, host_id, kind, idempotency_key, request_hash, state, manual_required_at, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${attachmentId}, ${hostId}, 'detach', ${operationId}, ${digest}, 'uncertain', now(),
      ${pg.json({ reason: 'sandbox_deleted_without_detach', attachmentId, sandboxId, mountPath, attachEpoch, volumeGeneration: 1 })})`;
  return { volumeId, attachmentId, operationId };
}

dbTest('an orphan detach is admitted when its sandbox was deleted mid-attach', async () => {
  const seeded = await seedOrphan({ state: 'pending' });
  const result: any = await resumeJuicefsOperation(seeded.operationId);
  expect(result.hostId).toBe(hostId);
  expect(result.replayed).toBe(false);
  // It must issue a real first detach, not merely claim success.
  const [command] = await pg`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at DESC LIMIT 1`;
  expect(command?.op).toBe('volume.juicefs_detach');
});

// `failed` is the other state an attachment can hold when its sandbox dies
// before the mount is live; it is equally an orphan and equally blocks the
// volume. The schema admits only pending/attached/detaching/detached/failed,
// and attached/detaching/detached are already covered by the branches above.
dbTest('an attachment that failed to attach before its sandbox died is admitted too', async () => {
  const seeded = await seedOrphan({ state: 'failed' });
  const result: any = await resumeJuicefsOperation(seeded.operationId);
  expect(result.hostId).toBe(hostId);
});

// The relaxation is scoped to a genuinely dead guest. A live sandbox is not an
// orphan, and admitting one would detach a volume out from under a running VM.
dbTest('a pending attachment on a LIVE sandbox is still refused', async () => {
  const seeded = await seedOrphan({ state: 'pending', deleted: false });
  let code = '';
  try { await resumeJuicefsOperation(seeded.operationId); }
  catch (error) { code = error instanceof JuicefsOperationRecoveryError ? error.code : 'unexpected'; }
  expect(code).toBe('juicefs_operation_fence_changed');
});
