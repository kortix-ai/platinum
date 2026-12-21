// A DELETED SANDBOX GIVES ITS ROOM BACK — AND THE NEXT CREATE FITS.
//
// Capacity is a counter on the hosts row (ram_allocated_mb, cpu_allocated,
// disk_allocated_gb), added by placement and subtracted when the HOST reports
// the sandbox terminal (hosts.ts completion route: state 'deleted' | 'stopped'
// | 'failed-start' → releaseCapacity). Nothing claimed the round trip: that a
// create refused for room is accepted once the box before it is reported gone.
// Driven end to end at the routes against real Postgres: a host with room for
// exactly one box, two creates, the DELETE, the host's own completion, a third
// create. The release itself is the claim the mutant catches (disable the
// releaseCapacity call in the completion route → the counter stays at the
// deleted box's size). The LAST claim is deliberately weaker: schedule() runs a
// deleted_at-aware capacity recompute before it 503s (scheduler.ts, "inline
// capacity recompute"), so the refused create fits again even without the
// release — for a free template. A host-pinned template takes scheduleOnHost,
// which has no such recompute: under the same mutant its third create stayed
// 503 "no capacity" until the 10 s reconciler pass (observed 2026-09-05 with a
// pinned fixture). Both facts are on record here so neither reads as the other.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';
import { flushAudit } from '../audit';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', FIRST = '';
const RAM_TOTAL = 1000;   // 0.8 × 1000 = 800 MB admits ONE 512 MB box, not two — and so does the raw 1000 MB ceiling a host-pinned template would get

const org = new Hono<{ Variables: { auth: any } }>();
org.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_rel', scopes: undefined }); await next(); });
org.route('/v1/sandboxes', sandboxesRoute);
org.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const host = new Hono<{ Variables: { auth: any } }>();
host.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
host.route('/h', hostsRoute);
host.onError((err, c) => c.json({ error: String(err?.message ?? err) }, 500));

const create = () => org.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const allocated = async () => {
  const [r] = await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${HOST}`;
  return { cpu: Number(r.cpu), ram: Number(r.ram), disk: Number(r.disk) };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = ${RAM_TOTAL}, disk_total_gb = 500,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });   // uploaded (manifest set): the free scheduler and its 0.8 reserve
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('the first create takes the host\'s only slot; the second is refused for room', async () => {
  const first = await create();
  expect(first.status, await first.clone().text()).toBe(201);
  FIRST = ((await first.json()) as any).id;
  expect(await allocated()).toEqual({ cpu: 1, ram: 512, disk: 2 });
  const second = await create();
  expect(second.status, await second.clone().text()).toBe(503);
  const refusal = await second.json() as any;
  expect(refusal.code).toBe('capacity');
  expect(refusal.resource).toBe('ram');
  expect(refusal.error).toBe('no capacity: no host has enough free memory (RAM) for this sandbox');
  // The caller learns WHAT ran out, not which hosts or their counters.
  expect(refusal.excluded_hosts).toBeUndefined();
  expect(JSON.stringify(refusal)).not.toContain(HOST);
  expect(JSON.stringify(refusal)).not.toContain('ram_limit_mb');
  await flushAudit();
  const [event] = await pg!`SELECT metadata FROM audit_events
    WHERE org_id = ${ORG} AND action = 'sandbox.create.no_capacity'
    ORDER BY created_at DESC LIMIT 1`;
  expect(event.metadata.requested).toEqual({ cpu: 1, ram_mb: 512, disk_gb: 2, gpus: 0 });
  // The operator record keeps the full per-host diagnosis.
  expect(event.metadata.excluded_hosts).toEqual([{
    host_id: HOST, reason: 'ram_allocation_limit', ram_allocated_mb: 512, ram_limit_mb: 800,
  }]);
  // ...and the org's own audit log (GET /v1/audit) does not hand it back.
  const { auditRoute } = await import('./audit');
  const auditApp = new Hono<{ Variables: { auth: any } }>();
  auditApp.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: 'u_rel' }); await next(); });
  auditApp.route('/v1/audit', auditRoute);
  const log = await auditApp.request('/v1/audit?action=sandbox.create.no_capacity&limit=1');
  expect(log.status, await log.clone().text()).toBe(200);
  const [row] = ((await log.json()) as any).rows;
  expect(row.metadata.requested).toEqual({ cpu: 1, ram_mb: 512, disk_gb: 2, gpus: 0 });
  expect(row.metadata.excluded_hosts).toBeUndefined();
  expect(JSON.stringify(row.metadata)).not.toContain(HOST);
});

dbTest('a concurrent burst refuses safely without leaking capacity or losing the diagnosis', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: org.fetch });
  let responses: Response[];
  try {
    responses = await Promise.all(Array.from({ length: 12 }, () => fetch(`${server.url}v1/sandboxes`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }),
    })));
  } finally {
    await server.stop(true);
  }
  for (const response of responses) {
    expect(response.status).toBe(503);
    const refusal = await response.json() as any;
    expect(refusal.resource).toBe('ram');
    expect(refusal.excluded_hosts).toBeUndefined();
  }
  expect(await allocated()).toEqual({ cpu: 1, ram: 512, disk: 2 });
  await flushAudit();
  const [events] = await pg!`SELECT count(*)::int AS n FROM audit_events
    WHERE org_id = ${ORG} AND action = 'sandbox.create.no_capacity'
      AND metadata->'excluded_hosts'->0->>'reason' = 'ram_allocation_limit'`;
  expect(events.n).toBe(13);
});

dbTest('DELETE alone does not return the room — the host still holds the box', async () => {
  const del = await org.request(`/v1/sandboxes/${FIRST}`, { method: 'DELETE' });
  expect(del.status, await del.clone().text()).toBeLessThan(300);
  const [row] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${FIRST}`;
  expect(row.deleted_at).not.toBeNull();
  expect(await allocated()).toEqual({ cpu: 1, ram: 512, disk: 2 });
});

dbTest('the host reporting the delete done releases exactly that box\'s cpu/ram/disk', async () => {
  // Its create's reservation is no longer in flight (scheduler.ts RESERVATION_GRACE_S): until then its room is held back.
  await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  const [cmd] = await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${FIRST} AND op = 'sandbox.delete' ORDER BY created_at DESC LIMIT 1`;
  expect(cmd?.id, 'the DELETE enqueued sandbox.delete for the host').toBeTruthy();
  const res = await host.request(`/h/${HOST}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: cmd.id, status: 'done', result: {}, sandboxStateUpdate: { sandboxId: FIRST, state: 'deleted' } }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await allocated()).toEqual({ cpu: 0, ram: 0, disk: 0 });
});

dbTest('and the create that was refused now fits (the release did it; the inline recompute would have too, for a free template)', async () => {
  const third = await create();
  expect(third.status, await third.clone().text()).toBe(201);
  expect(await allocated()).toEqual({ cpu: 1, ram: 512, disk: 2 });
});
