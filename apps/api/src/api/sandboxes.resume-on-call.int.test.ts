// `?resume=true` on a call that needs a running sandbox: the call starts a stopped
// sandbox first, through the owner's own POST /:id/start, then serves the call.
// Without the parameter the call keeps answering 409 sandbox_not_running and starts
// nothing. The start is a write, so a key that may only read sandboxes cannot use
// a read call to start one. The test host's address is loopback, so the guest call
// that follows a resume is refused at once rather than waiting on an unroutable address.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let hostAuth: any;
let cidSeq = 0;

const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);

function appAs(auth: () => any) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
}
const owner = appAs(() => ({ role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null }));
const reader = appAs(() => ({ role: 'user', orgId, orgRole: 'owner', apiKeyId: 'key_read', userId: null, scopes: ['sandboxes:read'] }));

/** A stopped box /start can start in place on the test host. */
async function stoppedBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
  const n = cidSeq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${710_000 + n}, internal_ip = ${`10.44.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '2 hours', stopped_at = now() - interval '1 hour'
    WHERE id = ${sandboxId}`;
  return sandboxId;
}

const starts = async (sandboxId: string) =>
  (await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start'` as any[]).length;

/** Play the host agent: claim the next sandbox.start of `sandboxId` and report the box running. */
async function hostCompletesStart(sandboxId: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [cmd] = await pg!`SELECT id FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start' AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
      return hostApp.request(`/${hostId}/commands/complete`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: cmd.id, status: 'done', result: { ok: true, restore: 'memory', ramRestored: true },
          sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.44.200.9' } }),
      });
    }
    await Bun.sleep(25);
  }
  throw new Error('no sandbox.start was enqueued');
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET
    state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`resume-call-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    public_ip = '127.0.0.1',
    last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
      'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${orgId}` as any[]).map((r) => r.id);
  for (const id of ids) await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
                            last_heartbeat = now() WHERE id = ${hostId}`;
});

describe('resume on call', () => {
  dbTest('without resume, a call on a stopped box is 409 and starts nothing', async () => {
    const sandboxId = await stoppedBox();
    const res = await owner.request(`/v1/sandboxes/${sandboxId}/files/stat?path=/etc/hostname`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'sandbox_not_running', state: 'stopped' });
    expect(await starts(sandboxId)).toBe(0);
  });

  dbTest('resume=true starts the box through /start, then the call goes on', async () => {
    const sandboxId = await stoppedBox();
    const resP = owner.request(`/v1/sandboxes/${sandboxId}/files/stat?path=/etc/hostname&resume=true`);
    await hostCompletesStart(sandboxId);
    const res = await resP;
    const body: any = await res.json().catch(() => ({}));
    // The test host has no guest to answer the stat; what matters is that the call
    // got past the running check instead of answering sandbox_not_running.
    expect(body.code).not.toBe('sandbox_not_running');
    expect(await starts(sandboxId)).toBe(1);
    const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}` as any[];
    expect(row.state).toBe('running');
  }, 20_000);

  dbTest('resume=true on exec starts the box as well', async () => {
    const sandboxId = await stoppedBox();
    const resP = owner.request(`/v1/sandboxes/${sandboxId}/exec?resume=1`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['true'], timeout_ms: 1000 }),
    });
    await hostCompletesStart(sandboxId);
    const body: any = await (await resP).json().catch(() => ({}));
    expect(body.code).not.toBe('sandbox_not_running');
    expect(await starts(sandboxId)).toBe(1);
  }, 20_000);

  dbTest('a key that may only read sandboxes cannot start one through resume', async () => {
    const sandboxId = await stoppedBox();
    const res = await reader.request(`/v1/sandboxes/${sandboxId}/files/stat?path=/etc/hostname&resume=true`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'insufficient_scope', required: 'sandboxes:write' });
    expect(await starts(sandboxId)).toBe(0);
  });
});
