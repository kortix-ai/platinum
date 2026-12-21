// POST /:id/restore-from-backup restores once: a second call while the first is under way is refused and changes
// nothing, whether it comes after the first or beside it. Real Postgres, at the route.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';
import { reconcileRestoringFailures } from '../reconciler';

let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', TPL = '', SBX = '';

const org = new Hono<{ Variables: { auth: any } }>();
org.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_restore' }); await next(); });
org.route('/v1/sandboxes', sandboxesRoute);
const restore = async () => {
  const r = await org.request(`/v1/sandboxes/${SBX}/restore-from-backup`, { method: 'POST' });
  return { status: r.status, code: (await r.json() as any).code };
};
/** What one restore leaves: one command, one booking. */
async function restoredOnce() {
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.restore_from_backup'`;
  const [h] = await pg`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk, gpu_allocated AS gpu FROM hosts WHERE id = ${HOST}`;
  expect([n, Number(h.cpu), Number(h.ram), Number(h.disk), Number(h.gpu)]).toEqual([1, 1, 512, 2, 0]);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state).toBe('restoring');
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
});
beforeEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${ORG}`;
  await pg`UPDATE hosts SET state = 'ready', cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, last_heartbeat = now(), proxy_reachable = true,
             cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET region = 'fr-par', backup_state = 'completed', backup_s3_key = 'b/x', last_backup_at = now() WHERE id = ${SBX}`;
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

dbTest('a second restore while the first is under way is refused', async () => {
  expect(await restore()).toEqual({ status: 200, code: undefined });
  expect(await restore()).toEqual({ status: 409, code: 'restore_in_progress' });
  await restoredOnce();
});

dbTest('of restores sent together, one is admitted and the rest give their booking back', async () => {
  const all = await Promise.all(Array.from({ length: 4 }, restore));
  expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
  await restoredOnce();
});

// EVERY RESTORE ENDS: on the one host there is, a restore that cannot land goes back to a state that can be restored
// again, its room given back and its backup kept.
const look = async () => {
  const [s] = await pg`SELECT state, backup_s3_key AS key, deleted_at, error_message AS error FROM sandboxes WHERE id = ${SBX}`;
  const [h] = await pg`SELECT cpu_allocated AS cpu FROM hosts WHERE id = ${HOST}`;
  return { ...s, cpu: Number(h.cpu) } as any;
};
/** The first failure was `min` minutes ago. */
const failedAgo = (min: number) => pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ restoreFailedSince: Date.now() - min * 60_000 })} WHERE id = ${SBX}`;
const command = async () => (await pg`SELECT id, status FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.restore_from_backup' ORDER BY created_at DESC LIMIT 1`)[0];

for (const [what, fail] of [
  ['its host failed it', async () => { await pg`UPDATE host_commands SET status = 'failed', attempts = 1, error_message = 'boom', finished_at = now() WHERE id = ${(await command()).id}`; }],
  ['its failed command was purged', async () => { await pg`DELETE FROM host_commands WHERE id = ${(await command()).id}`; }],
  ['its host was lost before it claimed the command', async () => { await pg`UPDATE hosts SET state = 'lost', last_heartbeat = now() - interval '20 minutes' WHERE id = ${HOST}`; }],
] as const) {
  dbTest(`a restore ends when ${what}`, async () => {
    expect((await restore()).status).toBe(200);
    // Under way: left alone.
    await reconcileRestoringFailures();
    expect(await look()).toMatchObject({ state: 'restoring', cpu: 1 });
    await fail();
    // No other host yet: it waits, and the window is counted from now.
    await reconcileRestoringFailures();
    await reconcileRestoringFailures();
    expect(await look()).toMatchObject({ state: 'restoring', cpu: 1 });
    await failedAgo(29);
    await reconcileRestoringFailures();
    expect((await look()).state).toBe('restoring');
    await failedAgo(31);
    await reconcileRestoringFailures();
    const end = await look();
    expect(end).toMatchObject({ state: 'failed-start', cpu: 0, key: 'b/x', deleted_at: null });
    expect(end.error).toContain('found no other host in 30 minutes');
    // A host that comes back does not run what was given up.
    const left = await command();
    if (left) expect(left.status).toBe('failed');
    // And it can be asked again, with a window and a host list of its own.
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`;
    expect((await restore()).status).toBe(200);
    const [{ md }] = await pg`SELECT metadata AS md FROM sandboxes WHERE id = ${SBX}`;
    expect([md.restoreFailedSince, md.restoreFailedHosts]).toEqual([undefined, undefined]);
  });
}
