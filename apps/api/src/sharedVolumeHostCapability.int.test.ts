import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { releaseCapacity, scheduleOnHost } from './scheduler';
import { loadConfig } from './config';
import { volumesRoute } from './api/volumes';
import { sandboxVolumeMountPathCollision } from './volumeMountPaths';
import { db } from './db/client';
import { sql as sqlExpr } from 'drizzle-orm';

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
let orgId = '';
let templateId = '';
let sandboxId = '';
const volumeId = `vol_cap_${process.pid}`;
const fingerprint = '1'.repeat(64);
let savedConfig: Array<{ key: string; value: any; updated_by: string | null }> = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId, userId: 'usr_capability', apiKeyId: 'key_capability', role: 'member', scopes: ['volumes:read', 'volumes:write'] });
  await next();
});
app.route('/v1/volumes', volumesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  const [database] = await pg`SELECT current_database() AS name`;
  const [migrationColumn] = await pg`SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'volumes' AND column_name = 'storage_config_fingerprint'`;
  expect(migrationColumn?.column_name, `migration missing from ${database?.name}`).toBe('storage_config_fingerprint');
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts
              SET cpu_total = 8, ram_total_mb = 16384, disk_total_gb = 200,
                  cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                  metadata = ${pg.json({ cpu_used_pct: 1 })}, proxy_reachable = true,
                  last_heartbeat = NOW()
            WHERE id = ${hostId}`;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  savedConfig = await pg`SELECT key, value, updated_by FROM app_config
    WHERE key IN ('flags.volumes_enabled', 'flags.shared_volumes_enabled', 'limits.org_overrides')` as any;
  await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES
      ('flags.volumes_enabled', ${pg.json(true)}, NOW(), 'capability-test'),
      ('flags.shared_volumes_enabled', ${pg.json(true)}, NOW(), 'capability-test'),
      ('limits.org_overrides', ${pg.json({ [orgId]: { sharedVolumes: true } })}, NOW(), 'capability-test')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`;
  await loadConfig();
  await pg`INSERT INTO volumes (id, org_id, name, type, size_gb, backing_type, state, storage_config_fingerprint)
           VALUES (${volumeId}, ${orgId}, 'capability-test', 'shared', 1, 'shared_s3', 'available', ${fingerprint})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  if (sandboxId) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  }
  if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg`DELETE FROM app_config WHERE key IN ('flags.volumes_enabled', 'flags.shared_volumes_enabled', 'limits.org_overrides')`;
  for (const row of savedConfig) {
    await pg`INSERT INTO app_config (key, value, updated_at, updated_by)
      VALUES (${row.key}, ${pg.json(row.value)}, NOW(), ${row.updated_by})`;
  }
  await loadConfig();
  await pg.end();
});

dbTest('migration defaults an unadvertised host to Shared Volume v0/null', async () => {
  const [row] = await pg!`SELECT shared_volume_v, shared_volume_config_fingerprint FROM hosts WHERE id = ${hostId}`;
  expect(row.shared_volume_v).toBe(0);
  expect(row.shared_volume_config_fingerprint).toBeNull();
});

dbTest('the database placement predicate admits only v1 with the exact namespace', async () => {
  const eligible = () => pg!`SELECT id FROM hosts WHERE id = ${hostId}
    AND shared_volume_v = 1 AND shared_volume_config_fingerprint = ${fingerprint}`;
  expect((await eligible()).length).toBe(0);
  await pg!`UPDATE hosts SET shared_volume_v = 1, shared_volume_config_fingerprint = ${'2'.repeat(64)} WHERE id = ${hostId}`;
  expect((await eligible()).length).toBe(0);
  await pg!`UPDATE hosts SET shared_volume_config_fingerprint = ${fingerprint} WHERE id = ${hostId}`;
  expect((await eligible()).length).toBe(1);
  await pg!`UPDATE hosts SET shared_volume_v = 0, shared_volume_config_fingerprint = NULL WHERE id = ${hostId}`;
  expect((await eligible()).length).toBe(0);
});

dbTest('real named-host scheduling refuses rolled-back/mismatched hosts and admits an exact match', async () => {
  await pg!`UPDATE hosts SET shared_volume_v = 0, shared_volume_config_fingerprint = NULL WHERE id = ${hostId}`;
  expect(await scheduleOnHost(hostId, { cpu: 1, ramMb: 512, diskGb: 1, requiredSharedVolumeFingerprint: fingerprint })).toBeNull();
  await pg!`UPDATE hosts SET shared_volume_v = 1, shared_volume_config_fingerprint = ${'2'.repeat(64)} WHERE id = ${hostId}`;
  expect(await scheduleOnHost(hostId, { cpu: 1, ramMb: 512, diskGb: 1, requiredSharedVolumeFingerprint: fingerprint })).toBeNull();
  await pg!`UPDATE hosts SET shared_volume_config_fingerprint = ${fingerprint} WHERE id = ${hostId}`;
  const placement = await scheduleOnHost(hostId, { cpu: 1, ramMb: 512, diskGb: 1, requiredSharedVolumeFingerprint: fingerprint });
  expect(placement?.hostId).toBe(hostId);
  if (placement) await releaseCapacity(hostId, 1, 512, 1, 0);
});

dbTest('migration constraints reject malformed host and volume fingerprints', async () => {
  const errorCode = async (query: PromiseLike<unknown>): Promise<string | null> => {
    try { await query; return null; }
    catch (error: any) { return error?.code ?? null; }
  };
  expect(await errorCode(pg!`UPDATE hosts SET shared_volume_config_fingerprint = 'BAD' WHERE id = ${hostId}`)).toBe('23514');
  expect(await errorCode(pg!`UPDATE volumes SET storage_config_fingerprint = 'BAD' WHERE id = ${volumeId}`)).toBe('23514');
});

dbTest('sandbox-locked collision lookup spans Local and Shared path hierarchies', async () => {
  const localId = `vol_cap_local_${process.pid}`;
  const attachmentId = `vatt_cap_${process.pid}`;
  await pg!`INSERT INTO volumes (id, org_id, host_id, name, type, size_gb, backing_type, backing_path, state, attached_to, mount_path)
    VALUES (${localId}, ${orgId}, ${hostId}, 'capability-local', 'local', 1, 'sparse_file', '/tmp/capability-local.ext4', 'attached', ${sandboxId}, '/mnt/project')`;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sqlExpr`SELECT id FROM sandboxes WHERE id = ${sandboxId} FOR UPDATE`);
      expect(await sandboxVolumeMountPathCollision(tx, sandboxId, '/mnt/project/cache')).toBe('/mnt/project');
      expect(await sandboxVolumeMountPathCollision(tx, sandboxId, '/mnt')).toBe('/mnt/project');
      expect(await sandboxVolumeMountPathCollision(tx, sandboxId, '/mnt/project-two')).toBeNull();
    });
    await pg!`UPDATE volumes SET state = 'available', attached_to = NULL WHERE id = ${localId}`;
    await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state)
      VALUES (${attachmentId}, ${volumeId}, ${sandboxId}, ${hostId}, '/workspace/data', '', 'rw', 'attached')`;
    await db.transaction(async (tx) => {
      await tx.execute(sqlExpr`SELECT id FROM sandboxes WHERE id = ${sandboxId} FOR UPDATE`);
      expect(await sandboxVolumeMountPathCollision(tx, sandboxId, '/workspace')).toBe('/workspace/data');
      expect(await sandboxVolumeMountPathCollision(tx, sandboxId, '/workspace/database')).toBeNull();
    });
  } finally {
    await pg!`DELETE FROM volume_attachments WHERE id = ${attachmentId}`;
    await pg!`DELETE FROM volumes WHERE id = ${localId}`;
  }
});

dbTest('direct file and hot-attach APIs reject a persisted volume namespace drift', async () => {
  const direct = await app.request(`/v1/volumes/${volumeId}/files?path=readme.txt`);
  expect(direct.status).toBe(503);
  expect((await direct.json() as any).code).toBe('shared_volume_storage_mismatch');
  const attach = await app.request(`/v1/volumes/${volumeId}/attach`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sandbox_id: sandboxId, mount_path: '/mnt/project', subpath: '', mode: 'rw' }),
  });
  // Object-storage volumes can no longer be mounted at all.
  expect(attach.status).toBe(410);
  expect((await attach.json() as any).code).toBe('volume_driver_removed');
});
