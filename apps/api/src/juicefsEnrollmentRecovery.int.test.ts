import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { reconcileJuicefsHostEnrollments } from './reconciler';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg } from './test/factories';
import { cfgBool, cfgJson, K, loadConfig, setConfig } from './config';

let pg: ReturnType<typeof postgres>, orgId: string, sourceId: string;
let sequence = 0;
const madeHosts: string[] = [];
const unique = (kind: string) => `jfenrollrec_${kind}_${process.pid}_${sequence++}`;
const bootstrapHash = 'a'.repeat(64), fingerprint = 'b'.repeat(64), storageHash = 'c'.repeat(64);
const uuid = '550e8400-e29b-41d4-a716-446655440000';
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };
let priorConfig: Array<[string, unknown]> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrapHash });
  orgId = await makeOrg(pg);
  sourceId = await makeHost(pg, { state: 'ready' }); madeHosts.push(sourceId);
  await pg`INSERT INTO juicefs_filesystem_bootstraps
    (namespace, bootstrap_config_fingerprint, config_fingerprint, storage_identity_hash, filesystem_name, filesystem_uuid, state)
    VALUES ('development', ${bootstrapHash}, ${fingerprint}, ${storageHash}, 'platinum-dev', ${uuid}, 'ready')`;
  await pg`INSERT INTO juicefs_filesystem_recovery_epochs (namespace, incident_id, source_host_id, lease_id, state, manual_resolution, manual_required_at)
    VALUES ('development', ${unique('incident')}, ${sourceId}, ${unique('lease')}, 'manual_required', 'namespace_mutation', now())`;
  await loadConfig();
  priorConfig = [[K.VOLUMES_ENABLED, cfgBool(K.VOLUMES_ENABLED)], [K.JUICEFS_VOLUMES_ENABLED, cfgBool(K.JUICEFS_VOLUMES_ENABLED)], [K.ORG_OVERRIDES, cfgJson(K.ORG_OVERRIDES)]];
  await setConfig(K.VOLUMES_ENABLED, true, 'enrollment-recovery-test');
  await setConfig(K.JUICEFS_VOLUMES_ENABLED, true, 'enrollment-recovery-test');
  await setConfig(K.ORG_OVERRIDES, { [orgId]: { juicefsVolumes: true } }, 'enrollment-recovery-test');
  await loadConfig();
});

afterAll(async () => {
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!pg) return;
  for (const [key, value] of priorConfig) await setConfig(key, value, 'enrollment-recovery-test-restore');
  await loadConfig();
  await pg`DELETE FROM juicefs_filesystem_recovery_epochs WHERE source_host_id = ${sourceId}`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id = ANY(${madeHosts})`;
  await pg`DELETE FROM juicefs_volume_operations WHERE org_id = ${orgId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ANY(${madeHosts})`;
  await pg`DELETE FROM hosts WHERE id = ANY(${madeHosts})`;
  await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace = 'development' AND config_fingerprint = ${fingerprint}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function member(state?: string) {
  const hostId = await makeHost(pg, { state: 'ready' }); madeHosts.push(hostId);
  await pg`UPDATE hosts SET juicefs_volume_v = 0, juicefs_config_fingerprint = NULL, juicefs_bootstrap_v = 1,
    juicefs_bootstrap_config_fingerprint = ${bootstrapHash}, last_heartbeat = now() WHERE id = ${hostId}`;
  const operationId = unique('operation');
  if (state) await pg`INSERT INTO juicefs_host_enrollments (namespace, host_id, operation_id, state, completed_at)
    VALUES ('development', ${hostId}, ${operationId}, ${state}, ${state === 'succeeded' ? new Date() : null})`;
  return { hostId, operationId };
}

async function joinReceipt(hostId: string, operationId: string, configFingerprint = fingerprint) {
  const commandId = unique('join');
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, finished_at)
    VALUES (${commandId}, ${hostId}, 'volume.juicefs_join', ${pg.json({ operationId })}, 'done',
      ${pg.json({ filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrapHash, configFingerprint, storageIdentityHash: storageHash })}, now())`;
  return commandId;
}

dbTest('root recovery preserves successful membership while normal capability is deliberately zero', async () => {
  const f = await member('succeeded');
  await reconcileJuicefsHostEnrollments();
  await reconcileJuicefsHostEnrollments();
  const [row] = await pg`SELECT state, command_id FROM juicefs_host_enrollments WHERE host_id = ${f.hostId}`;
  expect(row).toMatchObject({ state: 'succeeded', command_id: null });
  const [commands] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${f.hostId}`;
  expect(commands.n).toBe(0);
});

dbTest('a historical exact successful join repairs legacy uncertain membership without remounting', async () => {
  const f = await member('uncertain');
  const commandId = await joinReceipt(f.hostId, f.operationId);
  await reconcileJuicefsHostEnrollments();
  const [row] = await pg`SELECT state, command_id FROM juicefs_host_enrollments WHERE host_id = ${f.hostId}`;
  expect(row).toMatchObject({ state: 'succeeded', command_id: commandId });
  const [host] = await pg`SELECT juicefs_volume_v, juicefs_config_fingerprint FROM hosts WHERE id = ${f.hostId}`;
  expect(host).toMatchObject({ juicefs_volume_v: 0, juicefs_config_fingerprint: null });
  const [commands] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${f.hostId}`;
  expect(commands.n).toBe(1);
});

dbTest('an exact validated formatter receipt repairs membership that was originally learned from a mounted heartbeat', async () => {
  const f = await member('uncertain');
  await pg`INSERT INTO juicefs_volume_operations (id, org_id, host_id, kind, idempotency_key, request_hash, state, result)
    VALUES (${unique('bootstrap')}, ${orgId}, ${f.hostId}, 'bootstrap', ${unique('bootstrap_key')}, ${'d'.repeat(64)}, 'succeeded',
      ${pg.json({ filesystemUuid: uuid, bootstrapConfigFingerprint: bootstrapHash, configFingerprint: fingerprint, storageIdentityHash: storageHash })})`;
  await reconcileJuicefsHostEnrollments();
  const [row] = await pg`SELECT state FROM juicefs_host_enrollments WHERE host_id = ${f.hostId}`;
  expect(row.state).toBe('succeeded');
});

dbTest('a mounted heartbeat preserves the dispatched retained join owner until its exact receipt completes', async () => {
  const f = await member('dispatched');
  const commandId = unique('retained_join');
  await pg`UPDATE hosts SET juicefs_volume_v = 3, juicefs_config_fingerprint = ${fingerprint}, last_heartbeat = now() WHERE id = ${f.hostId}`;
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, attempts, max_attempts)
    VALUES (${commandId}, ${f.hostId}, 'volume.juicefs_join', ${pg.json({ operationId: f.operationId, filesystemUuid: uuid, bootstrapFingerprint: bootstrapHash, configFingerprint: fingerprint })}, 'retryable', 9, 1)`;
  await pg`UPDATE juicefs_host_enrollments SET command_id = ${commandId} WHERE host_id = ${f.hostId} AND operation_id = ${f.operationId}`;
  await reconcileJuicefsHostEnrollments();
  const [enrollment] = await pg`SELECT state, command_id FROM juicefs_host_enrollments WHERE host_id = ${f.hostId}`;
  expect(enrollment).toMatchObject({ state: 'dispatched', command_id: commandId });
  const [command] = await pg`SELECT status, attempts FROM host_commands WHERE id = ${commandId}`;
  expect(command).toMatchObject({ status: 'retryable', attempts: 9 });
});

dbTest('a carrier or mismatched/foreign receipt cannot establish recovery membership', async () => {
  const fresh = await member(), wrong = await member('uncertain'), foreign = await member('uncertain');
  await joinReceipt(wrong.hostId, wrong.operationId, 'd'.repeat(64));
  await joinReceipt(wrong.hostId, foreign.operationId);
  await reconcileJuicefsHostEnrollments();
  const newRows = await pg`SELECT state FROM juicefs_host_enrollments WHERE host_id = ${fresh.hostId}`;
  expect(newRows).toHaveLength(0);
  const rows = await pg`SELECT state FROM juicefs_host_enrollments WHERE host_id IN (${wrong.hostId}, ${foreign.hostId})`;
  expect(rows.map(row => row.state)).toEqual(['uncertain', 'uncertain']);
});
