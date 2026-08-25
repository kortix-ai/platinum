import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { db } from './db/client';
import { reconcileTerminalLocalVolumeLeases } from './reconciler';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';
let volumeId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'failed-start' });
  volumeId = `vol_local_lease_${process.pid}_${Date.now().toString(36)}`;
  await pg`INSERT INTO volumes
    (id, org_id, host_id, name, type, size_gb, backing_type, backing_path, state, attached_to, mount_path)
    VALUES (${volumeId}, ${orgId}, ${hostId}, ${volumeId}, 'local', 1, 'local_nvme', '/tmp/test-local.ext4',
            'attached', ${sandboxId}, '/mnt/local')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('failed-start retains the Local Volume lease until terminal deletion', async () => {
  expect(await reconcileTerminalLocalVolumeLeases(db)).not.toContain(volumeId);
  let [row] = await pg!`SELECT state, attached_to FROM volumes WHERE id = ${volumeId}`;
  expect(row).toMatchObject({ state: 'attached', attached_to: sandboxId });

  await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = NOW() WHERE id = ${sandboxId}`;
  expect(await reconcileTerminalLocalVolumeLeases(db)).toContain(volumeId);
  [row] = await pg!`SELECT state, attached_to FROM volumes WHERE id = ${volumeId}`;
  expect(row).toMatchObject({ state: 'available', attached_to: null });
});
