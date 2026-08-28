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

dbTest('THE GATE IS INSTALLED: a cell refuses /exec with 501 before it reaches the route', async () => {
  const res = await post(cellId, '/exec', { cmd: ['echo', 'hi'] });
  expect(res.status).toBe(501);
  const body = await res.json() as any;
  expect(body.code).toBe('runtime_capability_unsupported');
  expect(body.runtime).toBe('cell');
  expect(body.capability).toBe('exec');
});

dbTest('every gated family is refused, not only the one that happened to be wired', async () => {
  for (const [path, cap] of [
    ['/resize', 'resize'],
    ['/snapshot', 'snapshot'],
  ] as const) {
    const res = await post(cellId, path, { cpu: 1, ramMb: 512, diskGb: 2 });
    expect(res.status, `POST ${path}`).toBe(501);
    expect((await res.json() as any).capability, `POST ${path}`).toBe(cap);
  }
  for (const [path, cap] of [
    ['/files/list?path=/', 'files'],
    ['/snapshots', 'snapshot'],
  ] as const) {
    const res = await get(cellId, path);
    expect(res.status, `GET ${path}`).toBe(501);
    expect((await res.json() as any).capability, `GET ${path}`).toBe(cap);
  }
});

dbTest('A MICROVM IS UNTOUCHED — the gate cannot have changed today behaviour', async () => {
  // The whole safety claim for shipping this: a microVM must reach its route and
  // answer on that route's own terms, never on the gate's.
  //
  // GET /snapshots is the right probe and the only one here that is: it is
  // GATED (capability 'snapshot') yet answers entirely from control-plane rows.
  // Every other gated route dials the guest, so on a row whose host does not
  // exist they hang — which is itself evidence the gate let them past, but turns
  // the assertion into a timeout instead of a status.
  const res = await get(vmId, '/snapshots');
  expect(res.status, 'a microVM must reach the snapshots route').toBe(200);
  const body = await res.json().catch(() => ({})) as any;
  expect(body.code).not.toBe('runtime_capability_unsupported');

  // …and the SAME route on a cell is refused, so the two answers differ only by
  // the runtime on the row. That is the comparison that proves the gate reads
  // the row rather than the path.
  const cellRes = await get(cellId, '/snapshots');
  expect(cellRes.status).toBe(501);
  expect((await cellRes.json() as any).capability).toBe('snapshot');
});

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
