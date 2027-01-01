// A browser's maximum run time through the real POST /v1/sandboxes/:id/start and /resume
// (browsers/lifetimeKey.ts): an explicit start restarts the clock and cancels a pending expiry
// delete; a start during an active restart does not; a start or resume while the expiry sweep
// holds its delete mark answers 409 sandbox_deleting and starts nothing; a mark dated more than
// 60 s ahead of the database clock holds nothing. The harness is sandboxes.resume-on-call.int.test.ts's.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let cidSeq = 0;

const owner = new Hono<{ Variables: { auth: any } }>();
owner.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
owner.route('/v1/sandboxes', sandboxesRoute);

const HOUR_AGO = () => Date.now() - 3_600_000;

/** A stopped browser sandbox /start and /resume can start in place on the test host. */
async function stoppedBrowserBox(lifetime: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
  const n = cidSeq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${720_000 + n}, internal_ip = ${`10.45.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '2 hours', stopped_at = now() - interval '1 hour',
      metadata = ${pg!.json({ browser_lifetime: { max_duration_minutes: 30, on_expire: 'delete', ...lifetime }, ...extra })}
    WHERE id = ${sandboxId}`;
  return sandboxId;
}
const lifetimeOf = async (id: string) => (await pg!`SELECT metadata -> 'browser_lifetime' AS l FROM sandboxes WHERE id = ${id}` as any[])[0].l;
const starts = async (id: string) =>
  (await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'` as any[]).length;
const post = (id: string, verb: 'start' | 'resume') =>
  owner.request(`/v1/sandboxes/${id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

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
    family = ${`browser-lifetime-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    public_ip = '127.0.0.1', last_heartbeat = now(),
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

describe('a browser\'s maximum run time on the sandbox start routes', () => {
  dbTest('a resume restarts the clock and cancels a pending expiry delete', async () => {
    const id = await stoppedBrowserBox({ started_ms: HOUR_AGO(), delete_pending: HOUR_AGO() });
    const t0 = Date.now();
    const res = await post(id, 'resume');
    expect(res.status).toBeLessThan(300);
    const l = await lifetimeOf(id);
    expect(l.started_ms).toBeGreaterThanOrEqual(t0 - 1000);
    expect(l.delete_pending).toBeUndefined();
    expect(await starts(id)).toBe(1);
  });

  dbTest('a start during an active restart leaves the clock; a start after a finished one restarts it', async () => {
    const started = HOUR_AGO();
    const active = await stoppedBrowserBox({ started_ms: started }, { restart: { reason: 'heal', phase: 'starting' } });
    expect((await post(active, 'start')).status).toBeLessThan(300);
    expect((await lifetimeOf(active)).started_ms).toBe(started);
    const done = await stoppedBrowserBox({ started_ms: started }, { restart: { reason: 'user', phase: 'done' } });
    expect((await post(done, 'start')).status).toBeLessThan(300);
    expect((await lifetimeOf(done)).started_ms).toBeGreaterThan(started);
  });

  dbTest('while the expiry sweep holds its delete mark, start and resume answer 409 sandbox_deleting and start nothing', async () => {
    for (const verb of ['start', 'resume'] as const) {
      const id = await stoppedBrowserBox({ started_ms: HOUR_AGO(), delete_pending: HOUR_AGO(), deleting: Date.now() });
      const res = await post(id, verb);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'sandbox_deleting' });
      expect(await starts(id)).toBe(0);
      expect((await pg!`SELECT state FROM sandboxes WHERE id = ${id}` as any[])[0].state).toBe('stopped');
    }
  });

  dbTest('a mark dated more than 60 s ahead of the database clock holds nothing', async () => {
    const id = await stoppedBrowserBox({ started_ms: HOUR_AGO(), deleting: Date.now() + 86_400_000 });
    const res = await post(id, 'resume');
    expect(res.status).toBeLessThan(300);
    expect(await starts(id)).toBe(1);
  });
});
