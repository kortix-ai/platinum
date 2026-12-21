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
import { expiredRecentReservations, reconcileHostCapacity, reserveCapacity, reserveHost, scheduleOnHost } from './scheduler';
import { db } from './db/client';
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
/** A minute later: past the grace in which a reservation counts as in flight. */
const settled = () => pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
const reserve = (tx?: any) => reserveHost({ cpu: 1, ramMb: 512, diskGb: 2 }, tx);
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
  await settled();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  expect(await booked()).toEqual([2, 1024, 4, 0]);
  await hostReports(a, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
  // A capacity recompute between the DELETE and the host's word has given the room back already.
  await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${b}`);
  await settled();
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

dbTest('a late DELETE completion leaves a reservation that has no sandbox yet', async () => {
  const a = await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  await settled();
  await reconcileHostCapacity();
  expect(await booked()).toEqual(NONE);
  expect((await reserve())?.id).toBe(HOST);
  await hostReports(a, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
});

dbTest('...and one whose transaction is still open when the host reports', async () => {
  const a = await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  await settled();
  await reconcileHostCapacity();
  let done: Promise<void> | undefined;
  await db.transaction(async (tx) => {
    expect((await reserve(tx))?.id).toBe(HOST);
    done = hostReports(a, 'sandbox.delete', 'deleted');
    // Until the report waits for this transaction's lock on the host.
    for (let i = 0; i < 100; i++) {
      const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (w.n > 0) break;
      await Bun.sleep(20);
    }
  });
  await done;
  expect(await booked()).toEqual(ONE);
});

dbTest('a delete keeps the scratch disks of the sandboxes that stay', async () => {
  const a = await boot(), b = await boot();
  await pg`INSERT INTO sandbox_scratch_disks (id, org_id, size_gb, host_id, state) VALUES (${b}, ${ORG}, 40, ${HOST}, 'present')`;
  try {
    await send(org, 'DELETE', `/v1/sandboxes/${a}`);
    await settled();
    await reconcileHostCapacity();
    expect(await booked()).toEqual([1, 512, 42, 0]);
    await hostReports(a, 'sandbox.delete', 'deleted');
    expect(await booked()).toEqual([1, 512, 42, 0]);
  } finally { await pg`DELETE FROM sandbox_scratch_disks WHERE id = ${b}`; }
});

// A /resume in place books nothing until the next recompute: what ends that sandbox first gives back nothing either.
for (const [what, end, left] of [
  ['stopped', async (id: string) => stop(id), ONE],
  ['deleted', async (id: string) => { await send(org, 'DELETE', `/v1/sandboxes/${id}`); await hostReports(id, 'sandbox.delete', 'deleted'); }, ONE],
  ['restored from its backup', async (id: string) => {
    await pg`UPDATE sandboxes SET region = 'fr-par', backup_state = 'completed', backup_s3_key = 'b/x', last_backup_at = now() WHERE id = ${id}`;
    invalidateSbx(id);
    await send(org, 'POST', `/v1/sandboxes/${id}/restore-from-backup`);
  }, [2, 1024, 4, 0]],
] as const) {
  dbTest(`a sandbox ${what} right after its resume leaves its neighbour booked`, async () => {
    const a = await boot();
    await stop(a);
    await boot();
    await settled();
    expect(await booked()).toEqual(ONE);
    await send(org, 'POST', `/v1/sandboxes/${a}/resume`);
    await hostReports(a, 'sandbox.start', 'running');
    await end(a);
    expect(await booked()).toEqual([...left]);
  });
}

dbTest('a sandbox stopped right after its resume leaves a reservation that has no sandbox yet', async () => {
  const a = await boot();
  await stop(a);
  await settled();
  await reconcileHostCapacity();
  expect(await booked()).toEqual(NONE);
  await send(org, 'POST', `/v1/sandboxes/${a}/resume`);
  await hostReports(a, 'sandbox.start', 'running');
  expect((await reserve())?.id).toBe(HOST);
  await stop(a);
  expect(await booked()).toEqual(ONE);
});

dbTest('a delete leaves an older, larger reservation of a sandbox still being created', async () => {
  expect((await reserveHost({ cpu: 1, ramMb: 512, diskGb: 20 }))?.id).toBe(HOST);
  const a = await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  await hostReports(a, 'sandbox.delete', 'deleted');
  await reconcileHostCapacity();
  const [cpu, ram, disk] = await booked();
  expect([cpu! >= 1, ram! >= 512, disk! >= 20]).toEqual([true, true, true]);
});

dbTest('what a release holds back within the grace, the next recompute after it frees', async () => {
  const a = await boot();
  await send(org, 'DELETE', `/v1/sandboxes/${a}`);
  await hostReports(a, 'sandbox.delete', 'deleted');
  expect(await booked()).toEqual(ONE);
  await settled();
  await reconcileHostCapacity();
  expect(await booked()).toEqual(NONE);
});

dbTest('a restore leaves its old host to the recompute: a clone that has booked and has no row yet keeps its room', async () => {
  // 4 GB, all of it promised: A 2 GB, resumed in place and so not booked, and the clone's 2 GB.
  const { id: a } = await send(org, 'POST', '/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 2048, disk_gb: 2 });
  await hostReports(a, 'sandbox.create', 'running');
  await stop(a);
  await settled();
  await reconcileHostCapacity();
  await pg`UPDATE sandboxes SET region = 'fr-par', backup_state = 'completed', backup_s3_key = 'b/x', last_backup_at = now() WHERE id = ${a}`;
  await pg`UPDATE hosts SET ram_total_mb = 5120 WHERE id = ${HOST}`; // 4096 for new placements, at 0.8
  invalidateSbx(a);
  await send(org, 'POST', `/v1/sandboxes/${a}/resume`);
  await hostReports(a, 'sandbox.start', 'running');
  // POST /:id/clone books a named host and writes its row in a later transaction.
  expect(await reserveCapacity(HOST, { cpu: 1, ramMb: 2048, diskGb: 2, newPlacement: true })).toBe(true);
  await send(org, 'POST', `/v1/sandboxes/${a}/restore-from-backup`);
  expect(await booked()).toEqual([2, 4096, 4, 0]);
  const third = await org.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 2048, disk_gb: 2 }) });
  expect(third.status).toBe(503);
});

dbTest('a recount keeps a clone that has booked its named host and has no row yet', async () => {
  await pg`UPDATE hosts SET ram_total_mb = 6400 WHERE id = ${HOST}`; // 5120 for new placements, at 0.8
  const make = (ram_mb: number) => org.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: TPL, cpu: 1, ram_mb, disk_gb: 2 }) });
  const started = async (ram_mb: number) => {
    const r = await make(ram_mb);
    expect(r.status).toBe(201);
    const { id } = await r.json() as any;
    await hostReports(id, 'sandbox.create', 'running');
    return id as string;
  };
  await started(2048);
  await settled();
  const small = await started(512);
  await send(org, 'DELETE', `/v1/sandboxes/${small}`);
  await hostReports(small, 'sandbox.delete', 'deleted');
  // POST /:id/clone, between its booking and its row.
  expect(await reserveCapacity(HOST, { cpu: 1, ramMb: 2048, diskGb: 2, newPlacement: true })).toBe(true);
  // Refused, and so a recount: the deleted sandbox's own reservation is still in flight.
  expect((await make(1024)).status).toBe(503);
  expect((await booked())[1]).toBeGreaterThanOrEqual(4096);
  await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'resuming' })
    .then((id) => pg`UPDATE sandboxes SET ram_mb = 2048 WHERE id = ${id}`);
  expect((await make(1536)).status).toBe(503);
  // Past the grace only the two that run are booked, and what fits beside them is taken.
  await settled();
  await reconcileHostCapacity();
  expect((await booked())[1]).toBe(4096);
  expect((await make(1024)).status).toBe(201);
});

dbTest('a named host reservation is on record exactly when it is booked', async () => {
  const rows = async () => (await pg`SELECT cpu, ram_mb, disk_gb FROM host_recent_reservations WHERE host_id = ${HOST}`).map((r) => [r.cpu, r.ram_mb, r.disk_gb]);
  const ask = { cpu: 1, ramMb: 512, diskGb: 2 };
  expect(await reserveCapacity(HOST, { ...ask, ramMb: 1 << 30 })).toBe(false);
  expect(await rows()).toEqual([]);
  await db.transaction(async (tx) => { await reserveCapacity(HOST, ask, tx); throw new Error('undo'); }).catch(() => {});
  expect([await rows(), await booked()]).toEqual([[], NONE]);
  expect(await reserveCapacity(HOST, ask)).toBe(true);
  expect(await rows()).toEqual([[1, 512, 2]]);
  expect((await scheduleOnHost(HOST, ask))?.hostId).toBe(HOST);
  expect(await rows()).toEqual([[1, 512, 2], [1, 512, 2]]);
  expect(await booked()).toEqual([2, 1024, 4, 0]);
  // A create the scheduler places writes the one it always did.
  await settled();
  await send(org, 'POST', '/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 });
  expect(await rows()).toEqual([[1, 512, 2]]);
  // The reconciler's cleanup leaves none past the grace.
  await pg`UPDATE host_recent_reservations SET at = at - interval '16 seconds' WHERE host_id = ${HOST}`;
  await db.execute(expiredRecentReservations());
  expect(await rows()).toEqual([]);
});
