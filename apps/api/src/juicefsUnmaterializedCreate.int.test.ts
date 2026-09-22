import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { juicefsOperationResolveRoute } from './api/cluster';
import { cancelUnmaterializedJuicefsCreate } from './juicefsUnmaterializedCreate';
import { reconcileJuicefsVolumeOperations, replayUncertainJuicefsOperations } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres>, orgId: string, hostId: string, sandboxId: string, templateId: string;
let sequence = 0;
const unique = (kind: string) => `jfempty_${kind}_${process.pid}_${sequence++}`;
const fingerprint = 'b'.repeat(64), bootstrapHash = 'a'.repeat(64);
const tuple = { incidentId: unique('incident'), sourceHostId: '', leaseId: unique('lease') };
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapHash });
  orgId = await makeOrg(pg); hostId = await makeHost(pg, { state: 'ready' }); tuple.sourceHostId = hostId;
  templateId = await makeTemplate(pg); sandboxId = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapHash}, ${fingerprint}, ${'c'.repeat(64)}, 'platinum-dev', '550e8400-e29b-41d4-a716-446655440000', 'ready')`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs (namespace, incident_id, source_host_id, lease_id, state, manual_resolution, manual_required_at)
    VALUES ('development', ${tuple.incidentId}, ${hostId}, ${tuple.leaseId}, 'manual_required', 'namespace_mutation', now())`;
});

async function cleanFixtures() {
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volume_attachments WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM volume_snapshots WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
}

beforeEach(async () => {
  if (!pg) return;
  await cleanFixtures();
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'manual_required', roots_fenced_at = NULL,
    incident_id = ${tuple.incidentId}, lease_id = ${tuple.leaseId}, manual_resolution = 'namespace_mutation',
    manual_required_at = now() WHERE source_host_id = ${hostId}`;
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now() WHERE id = ${hostId}`;
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  await cleanFixtures();
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id = ${hostId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await pg.end();
});

async function seed() {
  const volumeId = unique('vol'), operationId = unique('op'), commandId = unique('cmd');
  await pg`INSERT INTO volumes (id, org_id, size_gb, name, type, driver, state, generation, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, 1, ${volumeId}, 'shared', 'juicefs', 'failed', 1, 1000, ${fingerprint})`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, finished_at)
    VALUES (${commandId}, ${hostId}, 'volume.juicefs_create', ${pg.json({ operationId, organizationId: orgId, volumeId, volumeGeneration: 1 })}, 'failed', now())`;
  await pg`INSERT INTO juicefs_volume_operations
    (id, org_id, volume_id, host_id, kind, idempotency_key, request_hash, state, command_id, expected)
    VALUES (${operationId}, ${orgId}, ${volumeId}, ${hostId}, 'create', ${operationId}, ${'a'.repeat(64)}, 'failed', ${commandId},
      ${pg.json({ volumeGeneration: 1, quotaBytes: 1073741824, inodeQuota: 1000 })})`;
  return { volumeId, operationId, commandId };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

function app(role = 'admin') {
  const result = new Hono();
  result.use('*', async (c: any, next) => { c.set('auth', { orgId, apiKeyId: null, role }); await next(); });
  result.route('/internal/admin/volumes/operations', juicefsOperationResolveRoute);
  return result;
}

function receipt(f: Fixture) {
  return { operationId: f.operationId, kind: 'create', commandOp: 'volume.juicefs_create', state: 'cancelled',
    organizationId: orgId, volumeId: f.volumeId, volumeGeneration: 1,
    result: { unmaterialized: true, cancelled: true, originalOperationId: f.operationId, organizationId: orgId,
      volumeId: f.volumeId, volumeGeneration: 1, namespaceFingerprint: fingerprint,
      filesystemRecoveryIncidentId: tuple.incidentId, filesystemRecoveryLeaseId: tuple.leaseId } };
}

async function complete(f: Fixture, result: postgres.JSONValue) {
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now()
    WHERE id = (SELECT command_id FROM juicefs_volume_operations WHERE id = ${f.operationId})`;
  await reconcileJuicefsVolumeOperations();
}

async function held(f: Fixture) {
  const [volume] = await pg`SELECT state, deleted_at, write_locked FROM volumes WHERE id = ${f.volumeId}`;
  expect(volume).toMatchObject({ state: 'failed', deleted_at: null, write_locked: true });
  const [epoch] = await pg`SELECT state, roots_fenced_at, incident_id, lease_id FROM juicefs_filesystem_recovery_epochs WHERE source_host_id = ${hostId}`;
  expect(epoch).toMatchObject({ state: 'manual_required', roots_fenced_at: null, incident_id: tuple.incidentId, lease_id: tuple.leaseId });
}

dbTest('failed-create cancellation owns one original status command and only proven absence retires its row', async () => {
  const f = await seed();
  const results = await Promise.all(Array.from({ length: 3 }, () => cancelUnmaterializedJuicefsCreate(f.operationId, tuple)));
  expect(results.filter(value => !value.replayed)).toHaveLength(1);
  expect(new Set(results.map(value => value.operation.commandId)).size).toBe(1);
  const [command] = await pg`SELECT op, sandbox_id, payload FROM host_commands WHERE id = ${results[0]!.operation.commandId!}`;
  expect(command.op).toBe('volume.juicefs_status'); expect(command.sandbox_id).toBeNull();
  expect(command.payload).toMatchObject({ operationId: f.operationId, kind: 'create', cancelUnmaterialized: true,
    organizationId: orgId, volumeId: f.volumeId, volumeGeneration: 1, namespaceFingerprint: fingerprint,
    filesystemRecoveryIncidentId: tuple.incidentId, filesystemRecoveryLeaseId: tuple.leaseId, filesystemRecoverySourceHostId: hostId });
  await held(f);
  await complete(f, receipt(f));
  const [volume] = await pg`SELECT state, deleted_at, deletion_completed_at FROM volumes WHERE id = ${f.volumeId}`;
  expect(volume.state).toBe('deleted'); expect(volume.deleted_at).not.toBeNull(); expect(volume.deletion_completed_at).not.toBeNull();
  const [op] = await pg`SELECT state, result, manual_required_at FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op).toMatchObject({ state: 'cancelled', result: receipt(f).result, manual_required_at: null });
  const again = await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
  expect(again.replayed).toBe(true); expect(again.operation.state).toBe('cancelled');
  const [epoch] = await pg`SELECT state, roots_fenced_at FROM juicefs_filesystem_recovery_epochs WHERE source_host_id = ${hostId}`;
  expect(epoch).toMatchObject({ state: 'manual_required', roots_fenced_at: null });
  const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
  expect(count.n).toBe(2);
});

dbTest('admin cancellation requires exact current recovery tuple and preserves normal authorization', async () => {
  const f = await seed();
  const call = (body: unknown, role = 'admin') => app(role).request(`/internal/admin/volumes/operations/${f.operationId}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  expect((await call({ action: 'cancel' }, 'member')).status).toBe(403);
  const missing = await call({ action: 'cancel' });
  expect(missing.status).toBe(409); expect(await missing.json()).toMatchObject({ code: 'juicefs_recovery_identity_required' });
  const wrong = await call({ action: 'cancel', incident_id: 'stale', source_host_id: hostId, lease_id: tuple.leaseId });
  expect(wrong.status).toBe(409);
  expect((await call({ action: 'cancel', incident_id: tuple.incidentId, source_host_id: hostId, lease_id: tuple.leaseId })).status).toBe(202);
});

for (const invalid of ['generation', 'succeeded', 'available', 'roots captured', 'historical attachment', 'snapshot', 'other operation', 'stale host']) {
  dbTest(`no-materialization admission rejects ${invalid}`, async () => {
    const f = await seed();
    if (invalid === 'generation') await pg`UPDATE volumes SET generation = 2 WHERE id = ${f.volumeId}`;
    if (invalid === 'succeeded') await pg`UPDATE juicefs_volume_operations SET state = 'succeeded' WHERE id = ${f.operationId}`;
    if (invalid === 'available') await pg`UPDATE volumes SET state = 'available' WHERE id = ${f.volumeId}`;
    if (invalid === 'roots captured') await pg`UPDATE juicefs_filesystem_recovery_epochs SET roots_fenced_at = now(), state = 'repairing' WHERE source_host_id = ${hostId}`;
    if (invalid === 'historical attachment') await pg`INSERT INTO volume_attachments
      (id, volume_id, sandbox_id, host_id, mount_path, driver, mode, state, attach_epoch, detached_at)
      VALUES (${unique('att')}, ${f.volumeId}, ${sandboxId}, ${hostId}, '/mnt/history', 'juicefs', 'rw', 'detached', 1, now())`;
    if (invalid === 'snapshot') await pg`INSERT INTO volume_snapshots (id, org_id, volume_id, type, driver, state)
      VALUES (${unique('snap')}, ${orgId}, ${f.volumeId}, 'shared', 'juicefs', 'failed')`;
    if (invalid === 'other operation') await pg`INSERT INTO juicefs_volume_operations
      (id, org_id, volume_id, kind, idempotency_key, request_hash, state)
      VALUES (${unique('other')}, ${orgId}, ${f.volumeId}, 'usage', ${unique('key')}, ${'a'.repeat(64)}, 'succeeded')`;
    if (invalid === 'stale host') await pg`UPDATE hosts SET last_heartbeat = now() - interval '2 minutes' WHERE id = ${hostId}`;
    await expect(cancelUnmaterializedJuicefsCreate(f.operationId, tuple)).rejects.toThrow();
    const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${hostId}`;
    expect(count.n).toBe(1);
    const [volume] = await pg`SELECT deleted_at FROM volumes WHERE id = ${f.volumeId}`;
    expect(volume.deleted_at).toBeNull();
  });
}

for (const invalid of ['old success', 'foreign outer identity', 'foreign inner identity', 'wrong generation', 'wrong incident', 'missing tombstone', 'missing namespace']) {
  dbTest(`no-materialization completion refuses ${invalid} and retains every fence`, async () => {
    const f = await seed(); await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
    const proof = receipt(f);
    if (invalid === 'old success') proof.state = 'succeeded';
    if (invalid === 'foreign outer identity') proof.organizationId = 'foreign-org';
    if (invalid === 'foreign inner identity') proof.result.originalOperationId = 'foreign-operation';
    if (invalid === 'wrong generation') proof.result.volumeGeneration = 2;
    if (invalid === 'wrong incident') proof.result.filesystemRecoveryIncidentId = 'stale-incident';
    if (invalid === 'missing tombstone') proof.result.cancelled = false;
    if (invalid === 'missing namespace') proof.result.namespaceFingerprint = '';
    await complete(f, proof); await held(f);
    const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
    expect(op.state).toBe('uncertain');
  });
}

dbTest('response loss replays the exact cancellation authority and never revives original create execution', async () => {
  const f = await seed(); const first = await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
  await pg`UPDATE host_commands SET status = 'retryable', finished_at = now() WHERE id = ${first.operation.commandId!}`;
  await reconcileJuicefsVolumeOperations(); await held(f);
  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '30 seconds' WHERE id = ${f.operationId}`;
  await replayUncertainJuicefsOperations();
  const [latest] = await pg`SELECT c.op, c.payload, o.command_id FROM juicefs_volume_operations o JOIN host_commands c ON c.id = o.command_id WHERE o.id = ${f.operationId}`;
  expect(latest.command_id).not.toBe(first.operation.commandId);
  expect(latest.op).toBe('volume.juicefs_status');
  expect(latest.payload).toMatchObject({ operationId: f.operationId, cancelUnmaterialized: true,
    organizationId: orgId, volumeId: f.volumeId, volumeGeneration: 1, namespaceFingerprint: fingerprint,
    filesystemRecoveryIncidentId: tuple.incidentId, filesystemRecoveryLeaseId: tuple.leaseId, filesystemRecoverySourceHostId: hostId });
  await complete(f, receipt(f));
  const [op] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('cancelled');
});

dbTest('host inability to prove absence becomes manual and an explicit retry retains the original operation', async () => {
  const f = await seed(); const first = await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
  const { result: ignored, ...identity } = receipt(f);
  await complete(f, { ...identity, state: 'manual_required', resolution: 'namespace_mutation' });
  await held(f);
  const [op] = await pg`SELECT state, manual_required_at, manual_resolution FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('uncertain'); expect(op.manual_required_at).not.toBeNull(); expect(op.manual_resolution).toBe('namespace_mutation');
  await pg`UPDATE juicefs_volume_operations SET updated_at = now() - interval '30 seconds' WHERE id = ${f.operationId}`;
  await replayUncertainJuicefsOperations();
  const [unchanged] = await pg`SELECT command_id FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(unchanged.command_id).toBe(first.operation.commandId);
  const retried = await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
  expect(retried.operation.id).toBe(f.operationId); expect(retried.operation.commandId).not.toBe(first.operation.commandId);
  await complete(f, receipt(f));
  const [resolved] = await pg`SELECT state FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(resolved.state).toBe('cancelled');
});

dbTest('a completion after canonical root capture remains manual instead of changing inventory', async () => {
  const f = await seed(); await cancelUnmaterializedJuicefsCreate(f.operationId, tuple);
  await pg`UPDATE juicefs_filesystem_recovery_epochs SET state = 'repairing', roots_fenced_at = now() WHERE source_host_id = ${hostId}`;
  await complete(f, receipt(f));
  const [volume] = await pg`SELECT state, deleted_at, write_locked FROM volumes WHERE id = ${f.volumeId}`;
  expect(volume).toMatchObject({ state: 'failed', deleted_at: null, write_locked: true });
  const [op] = await pg`SELECT state, manual_required_at FROM juicefs_volume_operations WHERE id = ${f.operationId}`;
  expect(op.state).toBe('uncertain'); expect(op.manual_required_at).not.toBeNull();
});
