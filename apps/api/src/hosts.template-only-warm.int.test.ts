import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { hostsRoute } from './api/hosts';

const bucket = process.env.PT_S3_BUCKET;
process.env.PT_S3_BUCKET = 'pt-test';
let pg: ReturnType<typeof intPg>;
let orgId = '', target = '', source = '', tpl = '', sbx = '';
const region = `warm-test-${process.pid}`;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: target, orgId: 'org_admin', apiKeyId: 'test' });
  await next();
});
app.route('/', hostsRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  target = await makeHost(pg, { state: 'ready', region });
  source = await makeHost(pg, { state: 'ready', region });
  tpl = await makeTemplate(pg, { region });
  await pg`UPDATE templates SET org_id = ${orgId}, manifest_s3_key = 'test/template/manifest.json',
    total_size_bytes = 1048576 WHERE id = ${tpl}`;
  sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: source }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET region = ${region}, snap_refs_uploaded_at = now(),
    snap_refs_rootfs_key = 'test/snapshot/rootfs.manifest', snap_refs_rootfs_size = 1048576,
    snap_refs_mem_key = 'test/snapshot/memory.manifest', snap_refs_mem_size = 1048576 WHERE id = ${sbx}`;
});
afterAll(async () => {
  if (bucket === undefined) delete process.env.PT_S3_BUCKET;
  else process.env.PT_S3_BUCKET = bucket;
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sbx}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id IN (${target}, ${source})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('heartbeat warms a used template without copying another host’s stopped sandbox', async () => {
  const res = await app.request(`/${target}/heartbeat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.warm).toEqual([{ templateId: tpl, manifestS3Key: 'test/template/manifest.json', totalSizeBytes: 1048576 }]);
  const [row] = await pg`SELECT snap_refs_rootfs_key, snap_refs_mem_key FROM sandboxes WHERE id = ${sbx}`;
  expect(row).toEqual({ snap_refs_rootfs_key: 'test/snapshot/rootfs.manifest', snap_refs_mem_key: 'test/snapshot/memory.manifest' });
});
