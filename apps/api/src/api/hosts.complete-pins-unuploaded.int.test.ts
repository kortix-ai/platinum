// A TEMPLATE WHOSE ROOTFS NEVER REACHED S3 IS PINNED TO THE HOST THAT HOLDS IT.
//
// host-agent uploads a built rootfs to S3 as content-addressed chunks and
// hands the manifest back in the build command's completion; the control plane
// then clears the host pin so any host can spawn it. When the upload fails (or
// S3 is not configured) no manifest comes back and the only copy is on the
// builder. The completion used to leave such a template ready AND unpinned —
// placeable anywhere, materializable nowhere. Measured on dev 2026-09-05: a
// 20 GB Kortix base template completed with every chunk PUT cancelled,
// host_id stayed NULL, and it later vanished with "rootfs missing on this host
// (not built here)". Driven through the real completion route against real
// Postgres; the pin is read back from the templates row the scheduler uses.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL_NOUPLOAD = '', TPL_UPLOADED = '', CMD_NOUPLOAD = '', CMD_UPLOADED = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);
app.onError((err, c) => c.json({ error: String(err?.message ?? err) }, 500));

const complete = (commandId: string, result: Record<string, unknown>) =>
  app.request(`/h/${HOST}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId, status: 'done', result }),
  });
const row = async (id: string) => (await pg!`SELECT state, host_id, manifest_s3_key FROM templates WHERE id = ${id}`)[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL_NOUPLOAD = await makeTemplate(pg, { state: 'building' });
  TPL_UPLOADED = await makeTemplate(pg, { state: 'building' });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id IN (${TPL_NOUPLOAD}, ${TPL_UPLOADED})`;
  CMD_NOUPLOAD = await makeHostCommand(pg, { hostId: HOST, templateId: TPL_NOUPLOAD }, { op: 'template.build_from_image', status: 'in_progress' });
  CMD_UPLOADED = await makeHostCommand(pg, { hostId: HOST, templateId: TPL_UPLOADED }, { op: 'template.build_from_image', status: 'in_progress' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${TPL_NOUPLOAD}, ${TPL_UPLOADED})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a build that completes WITHOUT a manifest is ready and PINNED to the completing host', async () => {
  const res = await complete(CMD_NOUPLOAD, { templateId: TPL_NOUPLOAD, rootfsPath: '/var/platinum/data/templates/x/rootfs.ext4' });
  expect(res.status).toBe(200);
  const t = await row(TPL_NOUPLOAD);
  expect(t.state).toBe('ready');
  expect(t.manifest_s3_key).toBeNull();
  expect(t.host_id).toBe(HOST);
});

dbTest('a build that completes WITH a manifest is ready and UNPINNED — any host can materialize it', async () => {
  const res = await complete(CMD_UPLOADED, {
    templateId: TPL_UPLOADED, rootfsPath: '/var/platinum/data/templates/y/rootfs.ext4',
    manifestS3Key: `templates/${TPL_UPLOADED}/manifest.json`, manifestSha256: 'a'.repeat(64), chunkSize: 1048576, totalSizeBytes: 4096, chunkCount: 1,
  });
  expect(res.status).toBe(200);
  const t = await row(TPL_UPLOADED);
  expect(t.state).toBe('ready');
  expect(t.manifest_s3_key).toBe(`templates/${TPL_UPLOADED}/manifest.json`);
  expect(t.host_id).toBeNull();
});
