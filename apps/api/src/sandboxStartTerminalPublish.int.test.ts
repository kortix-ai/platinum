// Real publication policy, in addition to the terminal checkout contract.
import { beforeAll, afterAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { readSandboxStartOpening } from './sandboxStartOpening';
import { prepareResidentTerminal } from './sandboxStartTerminal';
import { claimResidentStart } from './sandboxStartClaim';
import { flushAudit } from './audit';
const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    proxy_reachable = true, last_heartbeat = now(), metadata = '{"cpu_used_pct":1,"mem_used_pct":1}' WHERE id = ${host}`;
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(ids)}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(ids)}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
async function fixture() {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'stopped' }); ids.push(id);
  const gen = '1786663000123-0123456789abcdef0123456789abcdef', prefix = `vms/${id}/generations/${gen}`;
  await pg`UPDATE sandboxes SET started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour',
    cpu = 1, ram_mb = 512, disk_gb = 2, env_vars = '{"TEST":"terminal"}',
    internal_ip = ${`10.42.199.${ids.length}`}, vsock_cid = ${980000 + ids.length},
    snap_refs_generation = ${gen}, snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
    snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
    snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
    snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'etag',
    snap_refs_bucket = 'test', snap_refs_uploaded_at = now() WHERE id = ${id}`;
  const row = await readSandboxStartOpening(org, id);
  const terminal = await prepareResidentTerminal(row!);
  expect(terminal).toBeDefined();
  return { id, terminal: terminal! };
}
const claim = (id: string) => sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
 WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL
 RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`;
const commands = (id: string) => pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
dbTest('resident terminal publishes atomic booking and full replay payload after its claim', async () => {
  const { id, terminal } = await fixture();
  const out = await claimResidentStart(id, claim(id), true, terminal);
  expect(out.publication?.status).toBe('fulfilled');
  if (out.publication?.status === 'rejected') throw out.publication.reason;
  expect(out.publication?.status === 'fulfilled' && out.publication.value).toHaveLength(1);
  expect((await commands(id))[0]!.payload).toMatchObject({ sandboxId: id, envVars: { TEST: 'terminal' }, cpu: 1, ramMb: 512 });
});
for (const change of ['env', 'snapshot', 'secret_epoch', 'full', 'wedged', 'neighbour'] as const) dbTest(`resident terminal ${change} miss takes no booking or publication`, async () => {
  const { id, terminal } = await fixture();
  const [before] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  if (change === 'env') await pg`UPDATE sandboxes SET env_vars = '{"NEW":"env"}' WHERE id = ${id}`;
  if (change === 'snapshot') await pg`UPDATE sandboxes SET snap_refs_mem_key = 'stale' WHERE id = ${id}`;
  if (change === 'secret_epoch') await pg`UPDATE sandboxes SET secrets_epoch = secrets_epoch + 1 WHERE id = ${id}`;
  if (change === 'full') await pg`UPDATE hosts SET cpu_total = 0 WHERE id = ${host}`;
  if (change === 'wedged') await pg`UPDATE hosts SET metadata = jsonb_set(metadata, '{wedgedSandboxes}', ${pg.json([id])}) WHERE id = ${host}`;
  if (change === 'neighbour') {
    const peer = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'running' }); ids.push(peer);
    await pg`UPDATE sandboxes SET internal_ip = (SELECT internal_ip FROM sandboxes WHERE id = ${id}) WHERE id = ${peer}`;
  }
  try {
    const out = await claimResidentStart(id, claim(id), true, terminal);
    if (out.publication?.status === 'rejected') throw out.publication.reason;
    expect(out.publication?.status === 'fulfilled' && out.publication.value).toHaveLength(0);
    expect(await commands(id)).toHaveLength(0);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(before!.cpu_allocated);
  } finally { await pg`UPDATE hosts SET cpu_total = 64, metadata = '{"cpu_used_pct":1,"mem_used_pct":1}' WHERE id = ${host}`; }
});

function routeApp() {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { role: 'user', orgId: org, orgRole: 'owner', apiKeyId: null, userId: null });
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
}

dbTest('real START route drains a twenty-request resident burst with exactly one command', async () => {
  const { id } = await fixture();
  const app = routeApp();
  const replies = await Promise.all(Array.from({ length: 20 }, () =>
    app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' })));
  for (const reply of replies) expect([200, 202, 409]).toContain(reply.status);
  expect(replies.some(reply => reply.status === 200)).toBe(true);
  expect(await commands(id)).toHaveLength(1);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('starting');
  await flushAudit();
  expect((await pg`SELECT count(*)::int AS n FROM audit_events WHERE action = 'sandbox.start' AND resource_id = ${id}`)[0]!.n).toBe(1);
}, 30_000);

dbTest('real START route publishes the terminal candidate and retains its response/audit contract', async () => {
  const { id } = await fixture();
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { role: 'user', orgId: org, orgRole: 'owner', apiKeyId: null, userId: null });
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  const r = await app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ id, state: 'starting', host_id: host });
  expect(await commands(id)).toHaveLength(1);
});
