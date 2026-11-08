// AUTO-RESUME IS THE OWNER'S CALL.
//
// The edge wakes a stopped sandbox for an inbound preview request by POSTing
// /v1/sandboxes/:id/resume with its host's key (sandboxes.resume-by-host.int.test.ts).
// An owner who sets auto_resume=false has said only THEY bring it back: the
// host key is refused and the row stays stopped, while the owner's own
// /resume still works. PATCH is how an existing sandbox changes the setting.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '', OFF = '', ON = '';
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const hostKey = () => appAs({ role: 'host', hostId: HOST, apiKeyId: 'key_host_test', orgId: 'org_admin', scopes: ['host:*'] });
const owner = () => appAs({ role: 'admin', orgId: ORG, apiKeyId: 'key_owner_test' });
const resume = (app: Hono, id: string) => app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' } });
const row = async (id: string) => (await pg!`SELECT state, auto_resume, name FROM sandboxes WHERE id = ${id}`)[0];
const starts = async (id: string) => (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0].n;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = '198.51.100.40', last_heartbeat = now(),
      metadata = jsonb_build_object('volChunkV', 3, 'cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${HOST}`;
  OFF = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  ON = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (${OFF}, ${ON})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a sandbox made before the column existed — or without the field — allows auto-resume', async () => {
  expect((await row(ON)).auto_resume).toBe(true);
});

dbTest('PATCH auto_resume=false persists and leaves the name untouched', async () => {
  await pg!`UPDATE sandboxes SET name = 'kept' WHERE id = ${OFF}`;
  const r = await owner().request(`/v1/sandboxes/${OFF}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ auto_resume: false }),
  });
  expect(r.status, await r.clone().text()).toBe(200);
  expect(((await r.json()) as any).autoResume).toBe(false);
  const s = await row(OFF);
  expect(s.auto_resume).toBe(false);
  expect(s.name).toBe('kept');
});

dbTest("the edge's host key is refused for it: 403 auto_resume_disabled, still stopped, no start enqueued", async () => {
  const r = await resume(hostKey(), OFF);
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).code).toBe('auto_resume_disabled');
  expect((await row(OFF)).state).toBe('stopped');
  expect(await starts(OFF)).toBe(0);
});

dbTest('the same host key still wakes a sandbox that allows it', async () => {
  const r = await resume(hostKey(), ON);
  expect(r.status, await r.text()).toBe(200);
  expect((await row(ON)).state).toBe('starting');
  expect(await starts(ON)).toBe(1);
});

dbTest("the owner's own /resume is unaffected by auto_resume=false", async () => {
  const r = await resume(owner(), OFF);
  expect(r.status, await r.text()).toBe(200);
  expect((await row(OFF)).state).toBe('starting');
  expect(await starts(OFF)).toBe(1);
});
