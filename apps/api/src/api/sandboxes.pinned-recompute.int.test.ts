// A PINNED CREATE REFUSED BY A STALE COUNTER RECOMPUTES ONCE — A FULL HOST IS STILL FULL.
//
// schedule() has always run a deleted_at-aware capacity recompute before it
// 503s ("zero recovery window for user-visible 503s"). scheduleOnHost — the
// path a host-pinned template, /start, /resume, the seed baker and replica
// placement take — did not: measured 2026-09-05 in
// sandboxes.delete-releases-capacity.int.test.ts with the release disabled, a
// free template's next create fit while a pinned template's stayed 503 until
// the 10 s reconciler. Same leak, two recovery windows. Now both paths
// recompute once and retry the same attempt. Two claims at the create route
// against real Postgres, a pinned template on a host with room for exactly one
// 512 MB box: a counter that says "full" with NO live box behind it does not
// refuse; a counter that says "full" with a live box behind it still does.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const RAM_TOTAL = 1000;   // raw pinned ceiling: one 512 MB box fits, two do not

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_recompute', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const allocated = async () => Number((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${HOST}`)[0].ram_allocated_mb);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = ${RAM_TOTAL}, disk_total_gb = 500,
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });   // pinned: host_id set, no manifest → scheduleOnHost
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a LEAKED allocation (counter says full, no live box) does not refuse a pinned create — the counter is recomputed and the box placed', async () => {
  await pg!`UPDATE hosts SET ram_allocated_mb = 512, cpu_allocated = 1, disk_allocated_gb = 2 WHERE id = ${HOST}`;   // a delete whose completion never came
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await allocated()).toBe(512);   // the counter now describes exactly the box just placed, not the ghost plus it
});

dbTest('a LIVE allocation (counter says full, a provisioning box behind it) still refuses — the recompute frees nothing real', async () => {
  expect(await allocated()).toBe(512);   // held by the box from the previous claim, state provisioning
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(503);
  const body = await res.json() as any;
  expect(body.code).toBe('capacity');
  expect(body.resource).toBe('ram');
  expect(body.error).toBe('no capacity: not enough free memory (RAM) on the host this template is pinned to');
  expect(body.pinned_host).toBe(HOST);
  expect(await allocated()).toBe(512);
});
