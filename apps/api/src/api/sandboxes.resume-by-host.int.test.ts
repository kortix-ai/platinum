// THE HOST EDGE WAKES WHAT IT HOSTS — AND NOTHING ELSE.
//
// A request for a stopped sandbox's preview URL reaches the edge on the host
// that last ran it; the edge POSTs /v1/sandboxes/:id/resume with the host's own
// key. Host keys are confined machine credentials (hostConfinement.ts), so the
// handler admits one only for a sandbox placed on that host: the edge can wake
// its own tenants, a stolen host key still cannot touch another host's.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST_A = '', HOST_B = '', SBX = '';
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const hostKey = (hostId: string) => appAs({ role: 'host', hostId, apiKeyId: 'key_host_test', orgId: 'org_admin', scopes: ['host:*'] });
const resume = (app: Hono, id: string) => app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' } });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); TPL = await makeTemplate(pg);
  HOST_A = await makeHost(pg, { state: 'ready' }); HOST_B = await makeHost(pg, { state: 'ready' });
  // A host the scheduler will resume onto: capacity, a fresh heartbeat, a proxy.
  for (const [i, h] of [HOST_A, HOST_B].entries()) await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${'198.51.100.' + (20 + i)}, last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${h}`;
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { state: 'stopped' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST_A}, ${HOST_B})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest("another host's key does not even see the sandbox — 404, as for a stranger", async () => {
  const r = await resume(hostKey(HOST_B), SBX);
  expect(r.status).toBe(404);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('stopped');
});

dbTest("the key of the host that holds the sandbox wakes it — the row moves to starting and a start is enqueued for THAT host", async () => {
  const r = await resume(hostKey(HOST_A), SBX);
  expect(r.status, await r.text()).toBe(200);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('starting');
  const cmds = await pg!`SELECT host_id, op FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.start'`;
  expect(cmds.length).toBe(1);
  expect(cmds[0].host_id).toBe(HOST_A);
});

dbTest('a claim lost to a start that was itself refused is a 409 to ask again, and only auto_resume turned off meanwhile a 403', async () => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { state: 'stopped' });
  // The other start won the claim and gave it back: this one's matches no row, and the box is down again.
  await pg!.unsafe(`CREATE FUNCTION lose_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER lose_claim BEFORE UPDATE ON sandboxes FOR EACH ROW WHEN (OLD.id = '${id}' AND NEW.state = 'starting') EXECUTE FUNCTION lose_claim()`);
  try {
    const r = await resume(hostKey(HOST_A), id);
    expect([r.status, ((await r.json()) as any).code]).toEqual([409, 'in_progress']);
  } finally { await pg!.unsafe('DROP TRIGGER lose_claim ON sandboxes; DROP FUNCTION lose_claim()'); }

  // The owner turns auto_resume off while the claim waits for the row.
  const owner = await pg!.reserve();
  try {
    await owner`BEGIN`;
    await owner`UPDATE sandboxes SET auto_resume = false WHERE id = ${id}`;
    const waking = resume(hostKey(HOST_A), id);
    for (let i = 0; !(await pg!`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%lifecycle_claimed_at = NOW()%' AND datname = current_database()`).length; i++) {
      if (i > 300) throw new Error('the claim never waited for the row');
      await Bun.sleep(10);
    }
    await owner`COMMIT`;
    const r = await waking;
    expect([r.status, ((await r.json()) as any).code]).toEqual([403, 'auto_resume_disabled']);
  } finally { await owner`ROLLBACK`.catch(() => {}); owner.release(); }
  expect((await pg!`SELECT 1 FROM host_commands WHERE sandbox_id = ${id}`).length).toBe(0);
});

dbTest('a wake that asks to be held is answered when the host reports the VM running, not at the next look', async () => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST_A }, { state: 'stopped' });
  const { hostsRoute } = await import('./hosts');
  const agent = new Hono<{ Variables: { auth: any } }>();
  agent.use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: HOST_A, scopes: ['host:*'] }); await next(); });
  agent.route('/', hostsRoute);
  let answered = false;
  // As the edge asks (apps/edge/src/autoResume.ts).
  const waking = Promise.resolve(hostKey(HOST_A).request(`/v1/sandboxes/${id}/resume?wait_for_state=running&wait_timeout_ms=10000`, { method: 'POST' })).finally(() => { answered = true; });
  let cmd: any;
  for (let i = 0; !cmd; i++) {
    if (i > 500) throw new Error('no start was queued');
    [cmd] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`;
    await Bun.sleep(10);
  }
  await Bun.sleep(700);
  expect(answered).toBe(false);
  const at = performance.now();
  const done = await agent.request(`/${HOST_A}/commands/complete`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: cmd.id, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.42.1.9' } }) });
  expect(done.status).toBe(200);
  const r = await waking;
  console.log(`held /resume answered ${Math.round(performance.now() - at)} ms after the host began to report`);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ id, state: 'running' });
  // And the read the edge makes next has all it needs.
  expect(await (await hostKey(HOST_A).request(`/v1/sandboxes/${id}`)).json()).toMatchObject({ id, state: 'running' });
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
});
