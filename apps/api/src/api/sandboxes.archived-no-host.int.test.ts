// An archived box whose host is gone still starts.
//
// sandboxes.host_id is ON DELETE SET NULL, so retiring a host leaves its archived
// boxes with no host, and their bytes are in S3. /start only picked a new host
// when the box still named one, then enqueued on null. Prod 2026-11-07: a 500 on
// host_commands.host_id (23502) for every start of 29 Kortix boxes from July.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const post = (id: string, path: string) => app.request(`/v1/sandboxes/${id}/${path}`, { method: 'POST' });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`no-host-${process.pid}`}, region = 'test-dc',
      secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** Archived in S3, its host deleted: host_id NULL, as the foreign key leaves it. */
async function orphan(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: null }, { state: 'archived' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes SET
      state = 'archived', host_id = NULL, archive_s3_key = ${`archive/${id}.tar.zst`},
      internal_ip = '10.42.2.27', vsock_cid = ${900_000 + sbxIds.length},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      stopped_at = now() - interval '100 days'
    WHERE id = ${id}`;
  return id;
}

/** Stands in for the host: fails the unarchive as soon as it appears, so the route returns. */
function failUnarchive(id: string) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const [cmd] = await pg!`SELECT id, host_id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'`;
      if (cmd) {
        await pg!`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'test stand-in' WHERE id = ${cmd.id}`;
        return cmd.host_id as string;
      }
      await Bun.sleep(10);
    }
    return null;
  })();
  return { hostId: loop, end: () => { stop = true; } };
}

for (const route of ['start', 'resume']) {
  dbTest(`/${route} places an archived box with no host on a live one`, async () => {
    const id = await orphan();
    const standIn = failUnarchive(id);
    try {
      const res = await post(id, route);
      expect(await standIn.hostId).toBe(HOST);
      expect(res.status, await res.clone().text()).not.toBe(503);
      expect(await res.clone().text()).not.toContain('23502');
    } finally { standIn.end(); }
  }, 60_000);

  dbTest(`/${route} answers 503 and leaves the box archived when no host fits`, async () => {
    const id = await orphan();
    await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${HOST}`;
    try {
      const res = await post(id, route);
      expect(res.status, await res.clone().text()).toBe(503);
      expect((await res.json() as any).code).toBe('relocation_unavailable');
      const [row] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${id}`;
      expect(row!.state).toBe('archived');
      expect(row!.host_id).toBeNull();
    } finally { await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${HOST}`; }
  }, 60_000);
}
