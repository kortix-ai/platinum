// An org that archives after every stop must be refused, not queued, and a
// queued archive must never hold a /start hostage.
//
// Prod 2026-09-22/23: one org sent 1,000-4,700 archives an hour; ~2,400
// sandboxes sat in 'archiving' behind a pending command no host would reach for
// hours, and every /start on them answered 409.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { ARCHIVE_OPEN_PER_ORG } from '../archiveAdmission';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
let seq = 0;
const app = new Hono();
app.use('*', async (c: any, next: any) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_archadm', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const post = (id: string, verb: string) => app.request(`/v1/sandboxes/${id}/${verb}`, { method: 'POST' });

async function archiveCmd(sbx: string, status: string, picked: boolean): Promise<string> {
  const id = `cmd_archadm_${Date.now().toString(36)}_${seq++}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, picked_at, acked_at)
            VALUES (${id}, ${HOST}, ${sbx}, 'sandbox.archive', ${pg!.json({ sandboxId: sbx })}, ${status},
                    ${picked ? new Date() : null}, ${picked ? new Date() : null})`;
  return id;
}
const stateOf = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state;
const cmd = async (id: string) => (await pg!`SELECT status, finished_at, error_message FROM host_commands WHERE id = ${id}`)[0]!;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = '198.51.100.40', last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('POST /archive answers 429 at the org limit and queues nothing', async () => {
  // The org already has the limit open: half never picked, half on the host.
  const open: string[] = [];
  for (let i = 0; i < ARCHIVE_OPEN_PER_ORG; i++) {
    const s = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
    open.push(await archiveCmd(s, i % 2 ? 'pending' : 'in_progress', i % 2 === 0));
  }
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });

  const r = await post(sbx, 'archive');
  expect(r.status).toBe(429);
  expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(((await r.json()) as any).code).toBe('archive_queue_full');
  // Refused before the flip: still stopped, still startable, nothing queued.
  expect(await stateOf(sbx)).toBe('stopped');
  expect((await pg!`SELECT count(*)::int n FROM host_commands WHERE sandbox_id = ${sbx}`)[0]!.n).toBe(0);

  // One finishes: the next archive is admitted.
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${open[0]}`;
  const ok = await post(sbx, 'archive');
  expect(ok.status, await ok.text()).toBe(200);
  expect(await stateOf(sbx)).toBe('archiving');
  expect((await pg!`SELECT count(*)::int n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'sandbox.archive'`)[0]!.n).toBe(1);

  await pg!`UPDATE host_commands SET status = 'done', finished_at = now()
             WHERE host_id = ${HOST} AND finished_at IS NULL`;
});

dbTest('/start cancels an archive no host has picked, and not one a host has', async () => {
  // Queued only here: cancelled, and the sandbox starts from its local files.
  const queued = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 hour', stopped_at = now() - interval '1 minute' WHERE id = ${queued}`;
  const qCmd = await archiveCmd(queued, 'pending', false);
  const r = await post(queued, 'start');
  expect(r.status, await r.text()).toBe(200);
  const q = await cmd(qCmd);
  expect(q.status).toBe('cancelled');
  expect(q.finished_at).not.toBeNull();
  expect(String(q.error_message).toLowerCase()).not.toContain('cannot stat');
  expect(await stateOf(queued)).toBe('starting');
  expect((await pg!`SELECT count(*)::int n FROM host_commands WHERE sandbox_id = ${queued} AND op = 'sandbox.start'`)[0]!.n).toBe(1);

  // Already on the host: the host may be tearing the files down, so 409 and
  // nothing moves.
  const running = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
  const rCmd = await archiveCmd(running, 'in_progress', true);
  const r2 = await post(running, 'start');
  expect(r2.status).toBe(409);
  expect((await cmd(rCmd)).status).toBe('in_progress');
  expect(await stateOf(running)).toBe('archiving');

  // Re-queued by the visibility reaper (pending, picked_at cleared) after a
  // host held it: the host may still be running it, so it is not cancelled.
  const reaped = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'archiving' });
  const reCmd = await archiveCmd(reaped, 'pending', false);
  await pg!`UPDATE host_commands SET attempts = 1 WHERE id = ${reCmd}`;
  expect((await post(reaped, 'start')).status).toBe(409);
  expect((await cmd(reCmd)).status).toBe('pending');
  expect(await stateOf(reaped)).toBe('archiving');
});
