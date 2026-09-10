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




dbTest("a microVM does not get a cell's source names, and its own default source exists", async () => {
  expect((await logs(VM, '?source=celld')).status).toBe(400);
  // The default source for a microVM (pt-app) resolves; the box is stopped, so 409 — not 400/501.
  expect((await logs(VM)).status).toBe(409);
});

dbTest('a sandbox that does not exist is 404, never a guess', async () => {
  expect((await logs('sbx_does_not_exist')).status).toBe(404);
});

// COVERAGE THAT LEFT WITH THE CELL RUNTIME. These cases drive the excluded
// runtime through the real route; without a cell entry in RUNTIMES there is no
// subject to gate. Recoverable verbatim from the commit that removed them.
