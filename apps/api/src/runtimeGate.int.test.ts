// Is the capability gate ACTUALLY INSTALLED?
//
// runtimeGate.test.ts proves the decision function. It cannot prove the thing
// that would really go wrong: a middleware registered on the wrong path pattern,
// or after the routes it is meant to guard, is INERT — and every unit test still
// passes. That failure mode is the whole reason this file exists.
//
// So this drives the real router over a real database: a cell row, a real HTTP
// request, and the status the caller would actually receive.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

const { sandboxesRoute } = await import('./api/sandboxes');

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', cellId = '', vmId = '';

let ACTOR = { role: 'org' as const, orgId: '', apiKeyId: null, userId: 'u_gate', scopes: undefined };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { ...ACTOR }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  ACTOR = { ...ACTOR, orgId };
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  cellId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  vmId   = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  await pg`UPDATE sandboxes SET runtime = 'cell'    WHERE id = ${cellId}`;
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${vmId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${cellId}, ${vmId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const post = (id: string, path: string, body?: unknown) =>
  app.request(`/v1/sandboxes/${id}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
const get = (id: string, path: string) => app.request(`/v1/sandboxes/${id}${path}`);




dbTest('ungated routes on a cell still reach their own route', async () => {
  // The gate must be narrow. /:id itself is meaningful for every runtime, and a
  // gate that refused it would make a cell unreadable as well as unexecutable.
  const res = await get(cellId, '');
  expect(res.status).toBe(200);
  expect((await res.json() as any).id).toBe(cellId);
});


dbTest('an unknown sandbox is the ROUTE\'s 404, not the gate\'s 501', async () => {
  // The gate only speaks about runtimes. Answering for a missing row would take
  // over an error message that belongs to the route, and would leak that the
  // gate runs first.
  const res = await post(`${cellId}_nope`, '/exec', { cmd: ['x'] });
  expect(res.status).not.toBe(501);
});


dbTest('a microVM is still not gated on those same paths', async () => {
  // The fix must not have turned the gate into something that refuses by
  // accident: the same encoded spelling on a microVM must still reach its route.
  const res = await app.request(`/v1/sandboxes/${vmId}/%73napshots`, { method: 'GET' });
  expect(res.status).not.toBe(501);
});

// ── the operator gate, on the real create path ──────────────────────────────



dbTest('a microVM create is completely unaffected by the cell gate', async () => {
  // The gate must not have become a general create refusal.
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'no-such-template-here', cpu: 1, ram_mb: 512, disk_gb: 2 }),
  });
  const body = await res.json().catch(() => ({})) as any;
  expect(body.code).not.toBe('runtime_not_enabled');
});


dbTest('a microVM create with a GPU still reaches its own org gate', async () => {
  // The create-time capability check must not have become a general GPU
  // refusal: a microVM declares gpu:true and must fall through to the org
  // access gate, which is a different decision with a different message.
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'no-such-template', cpu: 1, ram_mb: 512, disk_gb: 2, gpus: 2 }),
  });
  const body = await res.json().catch(() => ({})) as any;
  expect(body.capability).not.toBe('gpu');
  if (res.status === 403) expect(body.code).toBe('gpu_not_enabled');
});

// COVERAGE THAT LEFT WITH THE CELL RUNTIME. These cases drive the excluded
// runtime through the real route; without a cell entry in RUNTIMES there is no
// subject to gate. Recoverable verbatim from the commit that removed them.
