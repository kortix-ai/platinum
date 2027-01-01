// PATCH /v1/sandboxes/:id { auto_stop_minutes } against a real Postgres: the
// owner changes the idle timer in place (PTXP keeps a user's primary machine
// on with 0, ptxp/CONTEXT.md "Idle"), another org cannot, and the change is
// audited under the action the compat planes' setLifecycleTimers writes.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '', TPL = '', SBX = '';
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const patch = (orgId: string, body: unknown) => appAs({ role: 'org', orgId, apiKeyId: `key_${orgId}` })
  .request(`/v1/sandboxes/${SBX}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const autoStop = async () => (await pg!`SELECT auto_stop_minutes, name FROM sandboxes WHERE id = ${SBX}`)[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); OTHER = await makeOrg(pg); TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL }, { state: 'running' });
  await pg`UPDATE sandboxes SET auto_stop_minutes = 60, name = 'box-main' WHERE id = ${SBX}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM audit_events WHERE resource_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, OTHER);
  await pg.end();
});

dbTest("another org's key cannot change it: 404, the timer unchanged", async () => {
  const r = await patch(OTHER, { auto_stop_minutes: 0 });
  expect(r.status).toBe(404);
  expect((await autoStop()).auto_stop_minutes).toBe(60);
});

dbTest('out of range is refused and changes nothing', async () => {
  const r = await patch(ORG, { auto_stop_minutes: 43201 });
  expect(r.status).toBe(400);
  expect((await autoStop()).auto_stop_minutes).toBe(60);
});

dbTest('the owner sets 0 (never idle-stopped): persisted, the name kept, audited', async () => {
  const r = await patch(ORG, { auto_stop_minutes: 0 });
  expect(r.status, await r.clone().text()).toBe(200);
  expect(((await r.json()) as any).autoStopMinutes).toBe(0);
  const s = await autoStop();
  expect([s.auto_stop_minutes, s.name]).toEqual([0, 'box-main']);
  await new Promise((res) => setTimeout(res, 20));
  await flushAudit();
  const rows = await pg!`SELECT action, org_id, metadata FROM audit_events WHERE resource_id = ${SBX} AND action = 'sandbox.lifecycle_timers.update'`;
  expect(rows.length).toBe(1);
  expect(rows[0].org_id).toBe(ORG);
  expect(rows[0].metadata).toMatchObject({ autoStopMinutes: 0, from: 60 });
});

dbTest('setting it again is a no-op: no second audit row', async () => {
  const r = await patch(ORG, { auto_stop_minutes: 0 });
  expect(r.status).toBe(200);
  await new Promise((res) => setTimeout(res, 20));
  await flushAudit();
  const rows = await pg!`SELECT 1 FROM audit_events WHERE resource_id = ${SBX} AND action = 'sandbox.lifecycle_timers.update'`;
  expect(rows.length).toBe(1);
});
