import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { snapshotRetentionRoute } from './snapshotRetention';
import { flushAudit } from './audit';

const pg = intPg();
let org = '', other = '', template = '', sandbox = '', snapshot = '';
const app = (orgId: string, role = 'org') => new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId, role }); await next(); })
  .route('/v1/sandboxes', snapshotRetentionRoute);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg, { internal: true });
  other = await makeOrg(pg);
  template = await makeTemplate(pg);
  sandbox = await makeSandbox(pg, { orgId: org, templateId: template });
  snapshot = `snap_retention_${process.pid}`;
  await pg`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes)
    VALUES (${snapshot}, ${sandbox}, 'local://fixture', 'fixture', 1024, 1024)`;
});
afterAll(async () => {
  if (DB_READY) {
    await flushAudit();
    await pg`DELETE FROM sandboxes WHERE id=${sandbox}`;
    await pg`DELETE FROM templates WHERE id=${template}`;
    await cleanupOrg(pg, org);
    await cleanupOrg(pg, other);
  }
  await pg.end();
});
dbTest('retention rejects another organization and machine credentials', async () => {
  const path = `/v1/sandboxes/${sandbox}/snapshots/${snapshot}/retain`;
  expect((await app(other).request(path, { method: 'POST' })).status).toBe(404);
  expect((await app(org, 'host').request(path, { method: 'POST' })).status).toBe(403);
  const [row] = await pg`SELECT billing_retained FROM snapshots WHERE id=${snapshot}`;
  expect(row.billing_retained).toBe(false);
});
dbTest('owner can explicitly retain a legacy snapshot and replay safely', async () => {
  const path = `/v1/sandboxes/${sandbox}/snapshots/${snapshot}/retain`;
  for (let i = 0; i < 2; i++) {
    const response = await app(org).request(path, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).billingRetained).toBe(true);
  }
  const [row] = await pg`SELECT billing_retained FROM snapshots WHERE id=${snapshot}`;
  expect(row.billing_retained).toBe(true);
});
dbTest('deleted sandbox cannot acquire retained snapshot charges', async () => {
  await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${sandbox}`;
  const response = await app(org).request(`/v1/sandboxes/${sandbox}/snapshots/${snapshot}/retain`, { method: 'POST' });
  expect(response.status).toBe(404);
});
