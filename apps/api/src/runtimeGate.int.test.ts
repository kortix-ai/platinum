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

dbTest('a cell without a worker is refused as malformed (400 worker_required) before any environment gate', async () => {
  // Without a worker the cell would live at the org ROOT and share state with
  // every other worker-less cell in the org (the pre-#825 layout).
  const create = (body: unknown) => app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const bare = await create({ template: tplId, runtime: 'cell' });
  expect(bare.status, await bare.clone().text()).toBe(400);
  expect(((await bare.json()) as any).code).toBe('worker_required');
  // With a worker the request is well-formed: whatever happens next is the
  // environment's answer (501 if the cell runtime is off here), never this code.
  const named = await create({ template: tplId, runtime: 'cell', worker: 'shop' });
  expect(((await named.clone().json().catch(() => ({}))) as any).code).not.toBe('worker_required');
  // A microVM never needs one.
  const vm = await create({ template: tplId, runtime: 'microvm' });
  expect(((await vm.clone().json().catch(() => ({}))) as any).code).not.toBe('worker_required');
});

dbTest('an unknown sandbox is the ROUTE\'s 404, not the gate\'s 501', async () => {
  // The gate only speaks about runtimes. Answering for a missing row would take
  // over an error message that belongs to the route, and would leak that the
  // gate runs first.
  const res = await post(`${cellId}_nope`, '/exec', { cmd: ['x'] });
  expect(res.status).not.toBe(501);
});

dbTest('THE GATE CANNOT BE WALKED PAST BY ENCODING A ROUTE CHARACTER', async () => {
  // Hono routes on the DECODED path. A gate that read the raw pathname saw
  // `%65xec` where the router saw `exec`, so one encoded character reached a
  // guest-touching route with nothing checking whether the runtime supports it.
  //
  // Measured before the fix: /sbx/%65xec routed to the exec handler while the
  // gate stayed silent.
  for (const path of [
    '/%65xec',              // e
    '/ex%65c',              // e, later in the word
    '/%72%65size',          // re
    '/files/%6cist',        // l, one segment deeper
    '/./exec',              // dot segment the router normalises away
    '/x/../exec',           // traversal the router normalises away
  ]) {
    const res = await app.request(`/v1/sandboxes/${cellId}${path}`, {
      method: path.includes('files') ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: path.includes('files') ? undefined : JSON.stringify({ cmd: ['x'], cpu: 1, ram_mb: 512, disk_gb: 2 }),
    });
    // 501 = the gate fired. 404 = the router did not resolve it to a real route,
    // which is equally safe. Anything else means it reached a guest-touching
    // handler on a runtime that never claimed the capability.
    if (res.status !== 501 && res.status !== 404) {
      const body = await res.text().catch(() => '');
      throw new Error(`${path} reached a route with status ${res.status}: ${body.slice(0, 200)}`);
    }
  }
});

dbTest('a microVM is still not gated on those same paths', async () => {
  // The fix must not have turned the gate into something that refuses by
  // accident: the same encoded spelling on a microVM must still reach its route.
  const res = await app.request(`/v1/sandboxes/${vmId}/%73napshots`, { method: 'GET' });
  expect(res.status).not.toBe(501);
});

// ── the operator gate, on the real create path ──────────────────────────────

dbTest('a cell create is REFUSED while the operator flag is off (the default)', async () => {
  // This is what makes a deploy of the cell runtime inert. `cell` is
  // status:'available' and every host with PT_S3_* advertises the isolate
  // runner, so without the flag the only thing between a deploy and a live cell
  // is nobody having built a template called pt-celld.
  //
  // Driven through the real route so the refusal is the one a caller receives,
  // not the one a unit test infers.
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runtime: 'cell', template: 'pt-celld', cpu: 1, ram_mb: 512, disk_gb: 2, worker: 'shop' }),
  });
  expect(res.status).toBe(501);
  const body = await res.json() as any;
  expect(body.code).toBe('runtime_not_enabled');
  // Distinguishable from "the backend does not exist", which is a different
  // situation with a different fix.
  expect(body.code).not.toBe('runtime_not_implemented');
});

dbTest('the gate fires BEFORE the template is looked up', async () => {
  // Ordering matters for the message a caller gets. With a nonexistent template
  // the answer must still be "this runtime is not enabled here" rather than
  // "template not found" — otherwise enabling the flag would surface a second,
  // unrelated error and look like the gate never worked.
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runtime: 'cell', template: 'no-such-template-here', cpu: 1, ram_mb: 512, disk_gb: 2, worker: 'shop' }),
  });
  expect(res.status).toBe(501);
  expect((await res.json() as any).code).toBe('runtime_not_enabled');
});

dbTest('the gate answers per org: the override wins over the flag, both ways', async () => {
  const { K, patchOrgOverride, setConfig } = await import('./config');
  const create = () => app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runtime: 'cell', template: 'no-such-template-here', cpu: 1, ram_mb: 512, disk_gb: 2, worker: 'shop' }),
  });
  const code = async () => ((await (await create()).json()) as any).code;
  try {
    await patchOrgOverride(orgId, { set: { cell: true } }, 'runtimeGate.int');
    expect(await code()).not.toBe('runtime_not_enabled');
    await setConfig(K.CELL_RUNTIME, true, 'runtimeGate.int');
    await patchOrgOverride(orgId, { set: { cell: false } }, 'runtimeGate.int');
    expect(await code()).toBe('runtime_not_enabled');
  } finally {
    await setConfig(K.CELL_RUNTIME, false, 'runtimeGate.int');
    await patchOrgOverride(orgId, { unset: ['cell'] }, 'runtimeGate.int');
  }
});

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

dbTest('a cell create with a GPU is refused through the real route', async () => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runtime: 'cell', template: 'pt-celld', cpu: 1, ram_mb: 512, disk_gb: 2, gpus: 2, worker: 'shop' }),
  });
  // The operator flag fires first — it is deliberately the outermost gate — so
  // assert on what a caller actually gets rather than on which gate spoke.
  expect(res.status).toBe(501);
  expect((await res.json() as any).code).toBe('runtime_not_enabled');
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
