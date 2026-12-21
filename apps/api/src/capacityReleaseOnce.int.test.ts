// A sandbox's booking on its host is given back once. Driven at the routes and the reconciler's own passes against
// real Postgres, on one host whose counters must always equal what its live sandboxes hold (scheduler.ts
// releaseSandboxCapacity).
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { invalidateSbx, sandboxesRoute } from './api/sandboxes';
import { hostsRoute } from './api/hosts';
import { flushAudit } from './audit';
import { reconcileHostCapacity } from './scheduler';
import { restoreLostStopSnap, restorePhantomReaped } from './reconciler';

let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', TPL = '';

const org = new Hono<{ Variables: { auth: any } }>();
org.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_once' }); await next(); });
org.route('/v1/sandboxes', sandboxesRoute);
const host = new Hono<{ Variables: { auth: any } }>();
host.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
host.route('/h', hostsRoute);

const send = async (app: typeof org, method: string, path: string, body: unknown = {}) => {
  const r = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(r.status, `${method} ${path}: ${await r.clone().text()}`).toBeLessThan(300);
  return await r.json() as any;
};
/** The host finished the newest command of a sandbox and reports its state. */
async function hostReports(id: string, op: string, state: string) {
  const [cmd] = await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = ${op} ORDER BY created_at DESC, id DESC LIMIT 1`;
  await pg`UPDATE host_commands SET status = 'in_progress' WHERE id = ${cmd.id}`;
  await send(host, 'POST', `/h/${HOST}/commands/complete`, { commandId: cmd.id, status: 'done', sandboxStateUpdate: { sandboxId: id, state } });
  invalidateSbx(id);
}
async function boot() {
  const { id } = await send(org, 'POST', '/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 });
  await hostReports(id, 'sandbox.create', 'running');
  return id as string;
}
const stop = async (id: string) => { await send(org, 'POST', `/v1/sandboxes/${id}/stop`); await hostReports(id, 'sandbox.stop', 'stopped'); };
const booked = async () => {
  const [r] = await pg`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk, gpu_allocated AS gpu FROM hosts WHERE id = ${HOST}`;
  return [r.cpu, r.ram, r.disk, r.gpu].map(Number);
};
const ONE = [1, 512, 2, 0], NONE = [0, 0, 0, 0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
});
beforeEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, last_heartbeat = now(), proxy_reachable = true,
             cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('stop A, start B, delete A: B stays booked', async () => {
  const a = await boot();
  await stop(a);
  expect(await booked()).toEqual(NONE);
  await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  await hostReports(a, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
});

dbTest('a running sandbox deleted: its room comes back when the host confirms, and once', async () => {
  const a = await boot(), b = await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  expect(await booked()).toEqual([2, 1024, 4, 0]);
  await hostReports(a, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
  // A capacity recompute between the DELETE and the host's word has given the room back already.
  await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${b}`);
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await reconcileHostCapacity();
  expect(await booked()).toEqual(ONE);
  await hostReports(b, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
});

for (const [who, error, restore] of [
  ['a lost stop snapshot', 'read stop-meta: open /x/stop-meta.json: no such file or directory', restoreLostStopSnap],
  ['a reaped sandbox', 'reaped: VM not in host ownedSandboxes for >60s (host=h1)', restorePhantomReaped],
] as const) {
  dbTest(`${who} restored from its backup is booked on the host it lands on`, async () => {
    const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'failed-start' });
    await pg`UPDATE sandboxes SET region = 'fr-par', error_message = ${error}, backup_state = 'completed', backup_s3_key = 'b/x', backup_interval_min = 60,
               last_backup_at = now() - interval '10 minutes', stopped_at = now() - interval '5 minutes' WHERE id = ${id}`;
    await restore();
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state).toBe('restoring');
    expect(await booked()).toEqual(ONE);
  });
}
