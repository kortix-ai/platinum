// GET /v1/sandboxes/:id/logs, at the route, against real Postgres.
//
// sandboxLogs.test.ts claims the pure parts (source table, tail parsing, argv).
// This is the other half — the ORDER of the route's refusals and their shapes,
// which the dashboard's Logs panel keys on: an unknown source is a 400 that
// lists the sources even for a stopped cell (so the panel can build its tabs
// before the cell runs), a stopped cell is a 409 that names its state (so the
// panel offers "start it"), a runtime with no log table is a 501, and a
// microVM does not get a cell's source names.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '', CELL = '', VM = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const logs = (id: string, qs = '') => app.request(`/v1/sandboxes/${id}/logs${qs}`);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { orgId: ORG } as any);
  HOST = await makeHost(pg, { state: 'ready' });
  CELL = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped', runtime: 'cell' });
  VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped', runtime: 'microvm' });
});
afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

dbTest('a stopped cell answers 409 naming its state — the panel offers "start it" instead of a dead read', async () => {
  const res = await logs(CELL);
  expect(res.status).toBe(409);
  const body = (await res.json()) as any;
  expect(body.code).toBe('sandbox_not_running');
  expect(body.state).toBe('stopped');
});

dbTest("an unknown source is a 400 that lists the cell's sources — checked BEFORE the state, so a stopped cell still yields its tabs", async () => {
  const res = await logs(CELL, '?source=nope');
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).sources).toEqual(['celld', 'boot']);
});

dbTest('a tail outside 1..2000 is a 400', async () => {
  expect((await logs(CELL, '?source=celld&tail=0')).status).toBe(400);
  expect((await logs(CELL, '?source=celld&tail=2001')).status).toBe(400);
  expect((await logs(CELL, '?source=celld&tail=abc')).status).toBe(400);
});

dbTest("a microVM does not get a cell's source names, and its own default source exists", async () => {
  expect((await logs(VM, '?source=celld')).status).toBe(400);
  // The default source for a microVM (pt-app) resolves; the box is stopped, so 409 — not 400/501.
  expect((await logs(VM)).status).toBe(409);
});

dbTest('a sandbox that does not exist is 404, never a guess', async () => {
  expect((await logs('sbx_does_not_exist')).status).toBe(404);
});
