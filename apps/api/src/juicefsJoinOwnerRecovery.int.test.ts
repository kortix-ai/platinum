import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';
import { DB_READY, intPg, isDisposableTestDatabaseUrl } from './test/integration';
import { makeHost } from './test/factories';
import { resumeJuicefsHostJoin } from './juicefsOperationRecovery';

const TARGET_DB = process.env.DATABASE_URL ?? '';
const databaseName = (() => {
  try { return decodeURIComponent(new URL(TARGET_DB).pathname.replace(/^\//, '')).toLowerCase(); }
  catch { return ''; }
})();
const RUN_JOIN_OWNER_FIXTURE = (process.env.CI === 'true' && databaseName === 'platinum_test')
  || (process.env.PT_JUICEFS_JOIN_OWNER_TEST_DB === '1'
  && isDisposableTestDatabaseUrl(TARGET_DB)
  && /^platinum_ci_join_owner_20260907_[ab]$/.test(databaseName));
const joinOwnerDbTest = (name: string, fn: () => void | Promise<void>) => test.skipIf(!DB_READY || !RUN_JOIN_OWNER_FIXTURE)(name, fn);
const id = (s: string) => `jfenroll_test_${process.pid}_${s}`;
let pg: ReturnType<typeof postgres>;
let hostId = '';
let operationId = id('operation');
let commandId = id('command');
let insertedBootstrap = false;
let filesystemUuid = '';
let bootstrapFingerprint = '';
let configFingerprint = '';
const priorEnv = { PT_JUICEFS_ENVIRONMENT: process.env.PT_JUICEFS_ENVIRONMENT,
  PT_JUICEFS_FILESYSTEM_NAME: process.env.PT_JUICEFS_FILESYSTEM_NAME,
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: process.env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT };
let configuredEnv = false;

beforeAll(async () => {
  if (!DB_READY || !RUN_JOIN_OWNER_FIXTURE) return;
  pg = intPg();
  const [existingBootstrap] = await pg`SELECT namespace FROM juicefs_filesystem_bootstraps WHERE namespace='development'`;
  if (!existingBootstrap) {
    await pg`INSERT INTO juicefs_filesystem_bootstraps(namespace,bootstrap_config_fingerprint,config_fingerprint,storage_identity_hash,filesystem_name,filesystem_uuid,state)
      VALUES ('development',${'a'.repeat(64)},${'b'.repeat(64)},${'c'.repeat(64)},'platinum-dev','550e8400-e29b-41d4-a716-446655440000','ready')`;
    insertedBootstrap = true;
  }
  Object.assign(process.env, { PT_JUICEFS_ENVIRONMENT: 'development', PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev', PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'a'.repeat(64) });
  configuredEnv = true;
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET last_heartbeat = now(), juicefs_volume_v = 1, juicefs_snapshot_v = 1,
    juicefs_config_fingerprint = (SELECT config_fingerprint FROM juicefs_filesystem_bootstraps WHERE namespace='development')
    WHERE id=${hostId}`;
  await pg`INSERT INTO juicefs_host_enrollments(namespace,host_id,operation_id,state,attempt)
    VALUES ('development',${hostId},${operationId},'succeeded',1360)`;
  const [bootstrap] = await pg`SELECT filesystem_uuid, bootstrap_config_fingerprint, config_fingerprint FROM juicefs_filesystem_bootstraps WHERE namespace='development' AND state='ready' LIMIT 1`;
  if (!bootstrap) throw new Error('dedicated DB has no ready Development JuiceFS bootstrap');
  filesystemUuid = bootstrap.filesystem_uuid;
  bootstrapFingerprint = bootstrap.bootstrap_config_fingerprint;
  configFingerprint = bootstrap.config_fingerprint;
  for (let n = 0; n < 17; n++) {
    const idForAttempt = n === 0 ? commandId : id(`retry_${n}`);
    await pg`INSERT INTO host_commands(id,host_id,sandbox_id,op,payload,status,attempts)
      VALUES (${idForAttempt},${hostId},NULL,'volume.juicefs_join',${pg.json({ operationId, filesystemUuid: bootstrap.filesystem_uuid, bootstrapFingerprint: bootstrap.bootstrap_config_fingerprint, configFingerprint: bootstrap.config_fingerprint })},'retryable',${1360 + n})`;
  }
});

afterAll(async () => {
  if (configuredEnv) {
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id=${hostId}`;
  await pg`DELETE FROM juicefs_host_enrollments WHERE host_id=${hostId}`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  if (insertedBootstrap) await pg`DELETE FROM juicefs_filesystem_bootstraps WHERE namespace='development'`;
  await pg.end();
});

joinOwnerDbTest('retained Jang-shaped join replays its owner and is idempotent', async () => {
  const [before] = await pg`SELECT state,command_id,operation_id FROM juicefs_host_enrollments WHERE host_id=${hostId}`;
  expect(before).toMatchObject({ state: 'succeeded', operation_id: operationId });
  const [receipt] = await pg`SELECT result FROM host_commands WHERE id=${commandId}`;
  expect(receipt.result).toBeNull();
  const [retained] = await pg`SELECT count(*)::int AS count FROM host_commands WHERE host_id=${hostId} AND op='volume.juicefs_join'`;
  expect(retained.count).toBe(17);
  const first = await resumeJuicefsHostJoin(hostId, operationId);
  expect(first.operationId).toBe(operationId);
  expect(first.commandId).toBe(commandId);
  const [after] = await pg`SELECT state,operation_id,command_id FROM juicefs_host_enrollments WHERE host_id=${hostId}`;
  expect(after).toMatchObject({ state: 'dispatched', operation_id: operationId, command_id: first.commandId });
  const [rearmed] = await pg`SELECT id,status,payload,attempts,max_attempts FROM host_commands WHERE id=${commandId}`;
  expect(rearmed).toMatchObject({ id: commandId, status: 'pending' });
  expect((rearmed.payload as any).recovery).toEqual({ retainedOwner: true });
  // Explicit retained-owner recovery reuses the original immutable command
  // after its automatic retry budget is exhausted. Pending is still eligible
  // for the normal poll claim; it must not silently create a new command ID.
  expect(rearmed.attempts).toBeGreaterThan(rearmed.max_attempts);
  const second = await resumeJuicefsHostJoin(hostId, operationId);
  expect(second.operationId).toBe(operationId);
  expect(second.commandId).toBe(commandId);
  expect(second.replayed).toBe(true);
  await pg`UPDATE host_commands SET status='done', result=${pg.json({ filesystemUuid, bootstrapConfigFingerprint: bootstrapFingerprint, configFingerprint })}, finished_at=now() WHERE id=${commandId}`;
  await pg`UPDATE juicefs_host_enrollments SET state='succeeded' WHERE host_id=${hostId} AND operation_id=${operationId}`;
  const completed = await resumeJuicefsHostJoin(hostId, operationId);
  expect(completed).toMatchObject({ operationId, commandId, replayed: true, completed: true });
  const [afterCompleted] = await pg`SELECT status,attempts FROM host_commands WHERE id=${commandId}`;
  expect(afterCompleted).toMatchObject({ status: 'done', attempts: rearmed.attempts });
});

joinOwnerDbTest('recovery rejects a foreign retained-owner tuple without changing the original receipt', async () => {
  await pg`UPDATE host_commands SET payload = payload || ${pg.json({ filesystemUuid: '660e8400-e29b-41d4-a716-446655440000' })} WHERE host_id=${hostId} AND id <> ${commandId}`;
  await expect(resumeJuicefsHostJoin(hostId, operationId)).rejects.toMatchObject({ code: 'juicefs_join_recovery_identity_changed' });
  const [command] = await pg`SELECT id,status,payload FROM host_commands WHERE id=${commandId}`;
  expect(command).toMatchObject({ id: commandId, status: 'done' });
  expect((command.payload as any).recovery).toEqual({ retainedOwner: true });
});
