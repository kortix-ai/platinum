import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Match the ordinary prod shape: volumes ON, young running row with pending
// readiness and no warm per-sandbox proxy entry. The stand-in actually receives
// the ping (503 is no opinion); never trade the database wave for a skipped RPC.
process.env.PT_S3_BUCKET = 'get-side-test';
process.env.PT_S3_ENDPOINT = 'http://127.0.0.1:1';
process.env.PT_S3_ACCESS_KEY = 'test'; process.env.PT_S3_SECRET_KEY = 'test';
process.env.PT_REGION = 'eu-west';
const dir = mkdtempSync(join(tmpdir(), 'get-side-'));
writeFileSync(join(dir, 'ca.pem'), hostA_CERT);
let calls = 0;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: hostA_CERT, key: hostA_KEY }, fetch() {
  calls++; return new Response('no readiness opinion', { status: 503 });
} });
process.env.PT_VSOCK_PROXY_PORT = String(server.port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'ca.pem');
const { sandboxesRoute } = await import('./api/sandboxes');
const { prefetchSandboxGetOpening } = await import('./sandboxGetOpening');
const { sandboxMounts } = await import('./vol/mounts');
const { DB_READY, dbTest, intPg } = await import('./test/integration');
const { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } = await import('./test/factories');
const { roundTrips } = await import('./test/roundTrips');
const { NoopLogger } = await import('drizzle-orm/logger');
const pg = intPg();
let org = '', other = '', host = '', tpl = '', id = '', foreign = '', volume = '', mount = '';
let failure = false;
const logger: import('drizzle-orm/logger').Logger = NoopLogger.prototype, original = logger.logQuery;
const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, { role: 'org', orgId: org, scopes: ['*'] } as never);
  prefetchSandboxGetOpening(c.req.raw, org); await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET public_ip='127.0.0.1', internal_ip=NULL, region='fr-par', last_heartbeat=now() WHERE id=${host}`;
  id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl });
  foreign = await makeSandbox(pg, { orgId: other, hostId: host, templateId: tpl });
  await pg`UPDATE sandboxes SET started_at=now() - interval '1 minute' WHERE id IN (${id},${foreign})`;
  volume = `vol_${crypto.randomUUID().replaceAll('-', '')}`; mount = `vm_${crypto.randomUUID().replaceAll('-', '')}`;
  await pg`INSERT INTO volumes (id,org_id,name,type,driver,kind,state,size_gb,max_bytes,storage_config_fingerprint,gateway_host_id,vol_format,commit_seq,mount_path)
    VALUES (${volume},${org},${volume},'vol','vold','volume','available',1,1073741824,${'f'.repeat(64)},${host},1,0,'/data')`;
  await pg`INSERT INTO volume_mounts (id,volume_id,org_id,sandbox_id,host_id,mount_path,state,dirty_bytes)
    VALUES (${mount},${volume},${org},${id},${host},'/data','mounted',1234)`;
  logger.logQuery = function(query, params) {
    if (failure && query.includes('from "volume_mounts"') && query.includes('inner join "volumes"')) throw new Error('mount projection refused');
    original.call(this, query, params);
  };
});
afterAll(async () => {
  logger.logQuery = original;
  if (DB_READY) {
    await pg`DELETE FROM volume_mounts WHERE id=${mount}`; await pg`DELETE FROM volumes WHERE id=${volume}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${id},${foreign})`;
    await pg`DELETE FROM sandboxes WHERE id IN (${id},${foreign})`;
    await pg`DELETE FROM templates WHERE id=${tpl}`; await pg`DELETE FROM hosts WHERE id=${host}`;
    await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  }
  await pg.end(); server.stop(true); rmSync(dir, { recursive: true, force: true });
});
dbTest('GET side reads overlap the org opening while mounts and readiness still work', async () => {
  const before = calls;
  const { result: response, rt, stmts } = await roundTrips(async () => app.request(`/v1/sandboxes/${id}`), 40);
  expect(response.status).toBe(200);
  const body = await response.json() as any;
  expect(body.volume_mounts).toEqual(await sandboxMounts(id));
  expect(body.volume_mounts[0].id).toBe(mount);
  expect(calls).toBe(before + 1);
  expect(stmts.some(s => s.sql.includes('SELECT h.public_ip, h.internal_ip'))).toBe(false);
  expect(rt, stmts.map(s => `d=${s.depth} ${s.sql}`).join('\n')).toBe(1);
  expect(Object.keys(body).some(k => k.startsWith('__'))).toBe(false);
});
dbTest('failed early mounts still return mounts_unavailable, not a failed or empty sandbox', async () => {
  failure = true;
  try {
    const response = await app.request(`/v1/sandboxes/${id}`); expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.mounts_unavailable).toBe(true); expect(body.volume_mounts).toBeUndefined();
    expect(body.id).toBe(id); expect(body).toHaveProperty('live_resize');
  } finally { failure = false; }
});
dbTest('side reads cannot disclose a different org sandbox or probe its guest', async () => {
  const before = calls;
  expect((await app.request(`/v1/sandboxes/${foreign}`)).status).toBe(404);
  expect(calls).toBe(before);
});
