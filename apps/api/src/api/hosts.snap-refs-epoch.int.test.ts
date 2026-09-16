// Immutable stop-generation publication against real Postgres and the real
// hostsRoute. The command id recorded by sandbox.stop completion is the capture
// epoch: an older async uploader may finish late, but it cannot publish or clear
// the current generation.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './hosts';
import { DB_READY, dbTest, intPg } from '../test/integration';
import {
  cleanupOrg,
  makeCreditAccount,
  makeHost,
  makeHostCommand,
  makeOrg,
  makeSandbox,
  makeTemplate,
} from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let sandboxId = '';

const captureA = 'cmd_01KZQFF8GS0000000000000000';
const captureB = 'cmd_01KZQFF8GS0000000000000001';
const generation = '1786663000123-0123456789abcdef0123456789abcdef';

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const post = (path: string, body: any) => app.request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function refsBody(captureToken: string) {
  const prefix = `dev/vms/${sandboxId}/generations/${generation}`;
  return {
    rootfsManifestKey: `${prefix}/rootfs.manifest`,
    rootfsSizeBytes: 8 * 1024 ** 3,
    memManifestKey: `${prefix}/memory.manifest`,
    memSizeBytes: 4 * 1024 ** 3,
    sidecarS3Key: `${prefix}/sidecar.tar`,
    sidecarSizeBytes: 4096,
    s3Bucket: 'platinum-epoch-test',
    descriptorKey: `${prefix}/resume-v2.json`,
    descriptorETag: 'descriptor-etag',
    generation,
    captureToken,
  };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
  orgId = await makeOrg(pg);
  await makeCreditAccount(pg, orgId, 1_000_000_000);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  sandboxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopping' });
  await makeHostCommand(pg, { hostId, sandboxId }, {
    id: captureA,
    op: 'sandbox.stop',
    status: 'in_progress',
  });
  currentAuth = { orgId: 'org_admin', apiKeyId: 'host-key', role: 'host', hostId, scopes: ['host:*'] };
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandbox_replicas WHERE sandbox_id = ${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('only the latest completed stop command can publish or clear snap refs', async () => {
  const forgedCompletion = await post(`/${hostId}/commands/complete`, {
    commandId: captureA,
    status: 'done',
    sandboxStateUpdate: {
      sandboxId,
      state: 'stopped',
      snapCaptureToken: captureB,
    },
  });
  expect(forgedCompletion.status).toBe(400);
  const [uncompleted] = await pg!`
    SELECT finished_at FROM host_commands WHERE id = ${captureA}`;
  expect(uncompleted.finished_at).toBeNull();

  const complete = await post(`/${hostId}/commands/complete`, {
    commandId: captureA,
    status: 'done',
    result: { ok: true },
    sandboxStateUpdate: {
      sandboxId,
      state: 'stopped',
      snapCaptureToken: captureA,
    },
  });
  expect(complete.status).toBe(200);
  let [row] = await pg!`
    SELECT state, snap_capture_token, snap_version, snap_refs_rootfs_key
      FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.state).toBe('stopped');
  expect(row.snap_capture_token).toBe(captureA);

  // A token that was never the completed capture cannot publish, even though
  // the host and every S3 key are otherwise valid.
  const premature = await post(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, refsBody(captureB));
  expect(premature.status).toBe(409);
  [row] = await pg!`SELECT snap_refs_rootfs_key, snap_version FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.snap_refs_rootfs_key).toBeNull();
  expect(Number(row.snap_version)).toBe(0);

  const published = await post(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, refsBody(captureA));
  expect(published.status).toBe(200);
  [row] = await pg!`
    SELECT snap_refs_rootfs_key, snap_refs_sidecar_size, snap_refs_descriptor_key,
           snap_refs_generation, snap_version
      FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.snap_refs_rootfs_key).toContain(`/generations/${generation}/`);
  expect(Number(row.snap_refs_sidecar_size)).toBe(4096);
  expect(row.snap_refs_descriptor_key).toContain('/resume-v2.json');
  expect(row.snap_refs_generation).toBe(generation);
  expect(Number(row.snap_version)).toBe(1);
  // The refs record the stop epoch they were published under.
  expect((await pg!`SELECT snap_refs_capture_token FROM sandboxes WHERE id = ${sandboxId}`)[0].snap_refs_capture_token)
    .toBe(captureA);

  // A later stop has become current. The first uploader can neither overwrite
  // nor clear what belongs to that newer epoch.
  await pg!`UPDATE sandboxes SET snap_capture_token = ${captureB} WHERE id = ${sandboxId}`;
  const stalePublish = await post(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, refsBody(captureA));
  expect(stalePublish.status).toBe(409);
  const staleClear = await post(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, {
    cleared: true,
    captureToken: captureA,
  });
  expect(staleClear.status).toBe(409);
  [row] = await pg!`SELECT snap_refs_descriptor_key, snap_version FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.snap_refs_descriptor_key).not.toBeNull();
  expect(Number(row.snap_version)).toBe(1);
  // The refused publish did not rebind the refs to the newer epoch either.
  expect((await pg!`SELECT snap_refs_capture_token FROM sandboxes WHERE id = ${sandboxId}`)[0].snap_refs_capture_token)
    .toBe(captureA);

  const currentClear = await post(`/${hostId}/sandboxes/${sandboxId}/snap-refs`, {
    cleared: true,
    captureToken: captureB,
  });
  expect(currentClear.status).toBe(200);
  [row] = await pg!`
    SELECT snap_refs_rootfs_key, snap_refs_sidecar_size, snap_refs_descriptor_key,
           snap_refs_generation, snap_version
      FROM sandboxes WHERE id = ${sandboxId}`;
  expect(row.snap_refs_rootfs_key).toBeNull();
  expect(row.snap_refs_sidecar_size).toBeNull();
  expect(row.snap_refs_descriptor_key).toBeNull();
  expect(row.snap_refs_generation).toBeNull();
  expect(Number(row.snap_version)).toBe(2);
  expect((await pg!`SELECT snap_refs_capture_token FROM sandboxes WHERE id = ${sandboxId}`)[0].snap_refs_capture_token)
    .toBeNull();
});
