// /v1/browsers against real Postgres: the namespace's off switch, tenant
// isolation, that a failed start deletes its sandbox and leaves the browser
// `failed`, the memory size, a Chromium that stops answering, and an upgrade
// to a new template recipe. The sandbox layer is faked at its one entry point
// (internalRequest), the in-guest CDP probe at execInvm and the template build
// at the templates route; everything else (the browsers table, status
// derivation, CDP URL minting off the sandbox's exposure) is real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { STEEL_TEMPLATE, STEEL_TEMPLATE_BUILD } from '../browsers/steel';

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any };
const calls: Call[] = [];
let bootState = 'running';
// Runs inside the faked sandbox create, before it answers: a DELETE that lands
// while the sandbox is still being made.
let duringCreate: ((browserId: string) => Promise<void>) | null = null;
let lastSandbox = '';
let templateId = '';
// What the in-guest CDP probe answers, and how often it was asked.
let cdpUp = true;
let probes = 0;
// The template builds the browsers module started: each lands a `building` row
// of its name, as the real route does.
const builds: { body: any; id: string }[] = [];

// The sandbox layer as the browsers module sees it: create lands a row with the
// private port-3000 exposure the real create writes; delete tombstones it.
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body });
    if (method === 'POST' && path === '/') {
      if (duringCreate) { const f = duringCreate; duringCreate = null; await f(body.metadata.browser_id); }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: bootState });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb, cpu = ${body.cpu}, ram_mb = ${body.ram_mb},
                 metadata = ${pg.json({ ...body.metadata, exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      lastSandbox = id;
      return { status: 201, body: { id, state: bootState } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async () => {
    probes++;
    return cdpUp
      ? { ok: true, exit_code: 0, stdout: '{"Browser":"Chrome/131","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/browser/x"}' }
      : { ok: true, exit_code: 7, stdout: '', stderr: 'curl: (7) Failed to connect to 127.0.0.1 port 9222' };
  },
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return {
    templatesRoute: new H().post('/from-image', async (c: any) => {
      const body = await c.req.json();
      const id = await makeTemplate(pg);
      await pg`UPDATE templates SET name = ${body.name}, org_id = NULL, state = 'building' WHERE id = ${id}`;
      builds.push({ body, id });
      return c.json({ id, state: 'building' }, 202);
    }),
  };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');

function appAs(orgId: string) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const call = async (orgId: string, method: string, path: string, body?: unknown) => {
  const res = await appAs(orgId).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: await res.json() as any };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browsers.int.test'); await loadConfig(); };

let orgA = '';
let orgB = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${STEEL_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('off: every /v1/browsers route is a 404 before any handler runs', async () => {
  await setFlag(false);
  for (const [m, p] of [['GET', '/v1/browsers'], ['POST', '/v1/browsers'], ['GET', '/v1/browsers/brw_x']] as const) {
    const r = await call(orgA, m, p, m === 'POST' ? {} : undefined);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'no such route', code: 'not_found' });
  }
});

dbTest('another org cannot read, pause, mint for or delete a browser', async () => {
  await setFlag(true);
  bootState = 'running';
  const created = await call(orgA, 'POST', '/v1/browsers', { name: 'mine' });
  expect(created.status).toBe(201);
  expect(created.body.status).toBe('running');
  expect(created.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
  const id = created.body.id;

  calls.length = 0;
  expect((await call(orgB, 'GET', `/v1/browsers/${id}`)).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${id}/pause`)).status).toBe(404);
  expect((await call(orgB, 'POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(404);
  expect((await call(orgB, 'DELETE', `/v1/browsers/${id}`)).status).toBe(404);
  expect((await call(orgB, 'GET', '/v1/browsers')).body.total).toBe(0);
  // Nothing reached the sandbox layer on org B's behalf.
  expect(calls).toEqual([]);

  const mine = await call(orgA, 'GET', `/v1/browsers/${id}`);
  expect(mine.status).toBe(200);
  expect(mine.body.status).toBe('running');
}, 20_000);

dbTest('a create while the template builds says to wait, without naming it or the operator route', async () => {
  await setFlag(true);
  await pg`UPDATE templates SET state = 'building' WHERE id = ${templateId}`;
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('browser_template_unavailable');
    expect(r.body.error).toBe('Browsers are being set up. Try again in a minute.');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(60);
  } finally {
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${templateId}`;
  }
});

dbTest('a failed start deletes its sandbox and the browser ends failed', async () => {
  await setFlag(true);
  bootState = 'failed-start';
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', {});
  expect(r.status).toBe(502);
  expect(r.body.code).toBe('browser_init_failed');

  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  const [row] = await pg`SELECT id, sandbox_id FROM browsers WHERE org_id = ${orgA} AND failed_at IS NOT NULL`;
  expect(row.sandbox_id).toBeTruthy();
  expect(created.body.metadata.browser_id).toBe(row.id);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);

  const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
  expect(got.body.status).toBe('failed');
  expect(got.body.last_error).toContain('failed to start');
}, 20_000);

dbTest('a browser deleted while it starts leaves no sandbox behind', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  let deleted: { status: number; body: any } | null = null;
  duringCreate = async (browserId) => { deleted = await call(orgA, 'DELETE', `/v1/browsers/${browserId}`); };
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'deleted-while-starting' });
  expect(deleted!.status).toBe(200);
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('not_found');

  const sid = lastSandbox;
  const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sid}`;
  expect(sbx.deleted_at).not.toBeNull();
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
}, 20_000);

dbTest('deleting a deleted browser again still removes a sandbox left behind', async () => {
  await setFlag(true);
  bootState = 'running';
  const created = await call(orgA, 'POST', '/v1/browsers', { name: 'leftover' });
  expect(created.status).toBe(201);
  const { id, sandbox_id: sid } = created.body;
  // A browser already marked deleted whose sandbox is still alive (an older
  // build left these behind): DELETE must clean it up, not skip it.
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${id}`;
  calls.length = 0;
  const r = await call(orgA, 'DELETE', `/v1/browsers/${id}`);
  expect(r.status).toBe(200);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sid}`;
  expect(sbx.deleted_at).not.toBeNull();
}, 20_000);

dbTest('a browser is the memory size it was created with, and only the offered sizes are accepted', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const bad = await call(orgA, 'POST', '/v1/browsers', { ram_mb: 3000 });
  expect(bad.status).toBe(400);
  expect(bad.body).toEqual({ error: 'ram_mb: must be one of 2048, 4096, 8192', code: 'bad_request' });
  expect(calls).toEqual([]);

  const plain = await call(orgA, 'POST', '/v1/browsers', {});
  expect(plain.status).toBe(201);
  expect(plain.body.ram_mb).toBe(2048);
  const big = await call(orgA, 'POST', '/v1/browsers', { ram_mb: 8192 });
  expect(big.status).toBe(201);
  expect(big.body.ram_mb).toBe(8192);
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
  expect(creates.map((c) => [c.body.cpu, c.body.ram_mb])).toEqual([[2, 2048], [2, 8192]]);
  expect((await call(orgA, 'GET', `/v1/browsers/${big.body.id}`)).body.ram_mb).toBe(8192);
}, 20_000);

dbTest('a browser whose Chromium stops answering reads unresponsive and refuses a CDP URL until it answers again', async () => {
  await setFlag(true);
  bootState = 'running';
  cdpUp = true;
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'oom' });
  expect(made.status).toBe(201);
  const id = made.body.id;
  try {
    cdpUp = false;
    const down = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(down.body.status).toBe('unresponsive');
    expect(down.body.last_error).toContain('Chromium is not answering');

    const mint = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(mint.status).toBe(503);
    expect(mint.body.code).toBe('browser_not_ready');
    expect(Number(mint.headers.get('retry-after'))).toBeGreaterThanOrEqual(5);
    // Cutting off earlier URLs does not wait on Chromium.
    expect((await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, { rotate: true })).status).toBe(200);

    // A list never asks the guest.
    probes = 0;
    const listed = await call(orgA, 'GET', '/v1/browsers?limit=200');
    expect(listed.body.rows.find((r: any) => r.id === id).status).toBe('running');
    expect(probes).toBe(0);

    cdpUp = true;
    const back = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(back.body.status).toBe('running');
    expect(back.body.last_error).toBeNull();
    expect((await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(200);
  } finally {
    cdpUp = true;
  }
}, 20_000);

dbTest('after an upgrade changes the recipe, creates use the previous template and build the current one once', async () => {
  await setFlag(true);
  bootState = 'running';
  await pg`UPDATE templates SET name = 'steel-browser-9ba1a6d6-00000000' WHERE id = ${templateId}`;
  try {
    builds.length = 0;
    calls.length = 0;
    for (const n of [1, 2]) {
      const r = await call(orgA, 'POST', '/v1/browsers', { name: `upgrade-${n}` });
      expect(r.status).toBe(201);
      await Bun.sleep(200); // the build starts in the background
    }
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/').map((c) => c.body.template)).toEqual([templateId, templateId]);
    // Once: the first build's row stops the second create from starting another.
    expect(builds.map((b) => b.body)).toEqual([STEEL_TEMPLATE_BUILD]);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    await pg`UPDATE templates SET name = ${STEEL_TEMPLATE} WHERE id = ${templateId}`;
  }
}, 20_000);
