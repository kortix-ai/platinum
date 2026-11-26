// /v1/browsers against real Postgres: the namespace's off switch, tenant
// isolation, that a failed start deletes its sandbox and leaves the browser
// `failed`, a Chromium that stops answering, and an upgrade to a new template
// recipe. The sandbox layer is faked at its one entry point
// (internalRequest), the in-guest CDP probe at execInvm and the template build
// at the templates route; everything else (the browsers table, status
// derivation, CDP URL minting off the sandbox's exposure) is real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, envFor } from '../browsers/image';

// Profiles are sealed under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any; service?: any };
const calls: Call[] = [];
let bootState = 'running';
// How the faked create says the box came up: 'cold-boot', or 'restore' from the template's image.
let via = 'cold-boot';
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
  // `service`: the reserved metadata only an in-process service may set, which
  // the real create adds after it strips the caller's (sandboxes.ts serviceMetadataOf).
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body, service });
    if (method === 'POST' && path === '/') {
      const { browser_id: _callerTag, ...callerMeta } = body.metadata ?? {};
      const metadata = { ...callerMeta, ...(service ?? {}) };
      if (duringCreate) { const f = duringCreate; duringCreate = null; await f(metadata.browser_id); }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: bootState });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...metadata, exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      lastSandbox = id;
      // A create whose hold saw the box running exposes the port and says so.
      return { status: 201, body: { id, state: bootState, via, ...(bootState === 'running' ? { exposed: [{ port: 3000, public: false }] } : {}) } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The guest as the profile steps see it: the capture script answers with
// `guestState`, the load script with `loadAnswer`; every other exec is the CDP probe.
let guestState: unknown = { cookies: [], origins: [] };
let loadAnswer = '{"ok":true,"cookies":0,"origins":0}';
const guestCalls: { op: string; sandboxId: string; argv?: string[]; path?: string; body?: string }[] = [];
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      guestCalls.push({ op: 'capture', sandboxId, argv: cmd });
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: guestState }) + '\n' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') {
      guestCalls.push({ op: 'load', sandboxId, argv: cmd });
      return { ok: true, exit_code: loadAnswer.includes('"ok":true') ? 0 : 1, stdout: loadAnswer + '\n' };
    }
    probes++;
    return cdpUp
      ? { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' }
      : { ok: true, exit_code: 1, stdout: '' };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array) => {
    guestCalls.push({ op: 'write', sandboxId, path, body: new TextDecoder().decode(body) });
  },
  deletePath: async (sandboxId: string, path: string) => { guestCalls.push({ op: 'delete', sandboxId, path }); return { ok: true }; },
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

function appAs(orgId: string, scopes?: string[]) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org', ...(scopes ? { scopes } : {}) }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const call = async (orgId: string, method: string, path: string, body?: unknown, scopes?: string[]) => {
  const res = await appAs(orgId, scopes).request(path, {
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
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('off: every /v1/browsers route is a 404 before any handler runs', async () => {
  await setFlag(false);
  for (const [m, p] of [['GET', '/v1/browsers'], ['POST', '/v1/browsers'], ['GET', '/v1/browsers/brw_x'],
    ['GET', '/v1/browsers/profiles'], ['POST', '/v1/browsers/profiles']] as const) {
    const r = await call(orgA, m, p, m === 'POST' ? {} : undefined);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'no such route', code: 'not_found' });
  }
});

dbTest('another org cannot read, pause, mint for or delete a browser', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const created = await call(orgA, 'POST', '/v1/browsers', { name: 'mine' });
  expect(created.status).toBe(201);
  expect(created.body.status).toBe('running');
  expect(created.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
  // The create exposed the port while running: no second round trip for it.
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /']);
  // The current image takes only the env that releases a browser restored from its image.
  expect(calls[0].body.envVars).toEqual({ PT_BROWSER_START: '1' });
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

dbTest('a browser restored from the template image is handed out without waiting for Chromium; a cold boot waits', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // Restored: its proxy holds a client until Chromium answers, so the create does not wait
    // on the probe. The probe still runs, unawaited.
    via = 'restore'; cdpUp = false; probes = 0;
    const warm = await call(orgA, 'POST', '/v1/browsers', { name: 'warm' });
    expect(warm.status).toBe(201);
    expect(warm.body.status).toBe('running');
    expect(warm.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    await Bun.sleep(50);
    expect(probes).toBe(1);
    // Cold: the create answers only once Chromium does.
    via = 'cold-boot'; cdpUp = true; probes = 0;
    const cold = await call(orgA, 'POST', '/v1/browsers', { name: 'cold' });
    expect(cold.status).toBe(201);
    expect(probes).toBeGreaterThanOrEqual(1);
    await call(orgA, 'DELETE', `/v1/browsers/${warm.body.id}`);
    await call(orgA, 'DELETE', `/v1/browsers/${cold.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; }
});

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
  expect(created.service).toEqual({ browser_id: row.id });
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

dbTest('deleting a browser deletes its own sandbox, never another sandbox that carries its id', async () => {
  // A key with browsers:write and nothing on sandboxes deleted every live org
  // sandbox whose metadata named the browser, and a caller could put any
  // browser's id in a sandbox's metadata on create.
  await setFlag(true);
  bootState = 'running';
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'owner' });
  expect(made.status).toBe(201);
  const { id, sandbox_id: own } = made.body;
  const other = await makeSandbox(pg, { orgId: orgA, templateId }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: id, team: 'growth' })} WHERE id = ${other}`;
  calls.length = 0;
  const r = await call(orgA, 'DELETE', `/v1/browsers/${id}`, undefined, ['browsers:write']);
  expect(r.status).toBe(200);
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/${own}`]);
  const [kept] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${other}`;
  expect(kept.deleted_at).toBeNull();
  const [gone] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${own}`;
  expect(gone.deleted_at).not.toBeNull();
}, 20_000);

dbTest('the browser\'s tag rides on the service channel, not in the create body a caller could also send', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'channel' });
  expect(made.status).toBe(201);
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.service).toEqual({ browser_id: made.body.id });
  expect(create.body.metadata?.browser_id).toBeUndefined();
  const [row] = await pg`SELECT metadata->>'browser_id' AS b FROM sandboxes WHERE id = ${made.body.sandbox_id}`;
  expect(row.b).toBe(made.body.id);
  await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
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
    const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
    expect(creates.map((c) => c.body.template)).toEqual([templateId, templateId]);
    // The previous image reads its profile path and flags from the sandbox env.
    for (const c of creates) {
      expect(c.body.envVars).toEqual(envFor('steel-browser-9ba1a6d6-00000000'));
      expect(c.body.envVars.CHROME_USER_DATA_DIR).toBe('/var/lib/platinum-browser/profile');
    }
    // Once: the first build's row stops the second create from starting another.
    expect(builds.map((b) => b.body)).toEqual([BROWSER_TEMPLATE_BUILD]);

    // A failed build is not retried at once; one older than the retry interval is.
    await pg`UPDATE templates SET state = 'failed' WHERE id = ${builds[0].id}`;
    expect((await call(orgA, 'POST', '/v1/browsers', { name: 'upgrade-3' })).status).toBe(201);
    await Bun.sleep(200);
    expect(builds.length).toBe(1);
    await pg`UPDATE templates SET created_at = now() - interval '11 minutes' WHERE id = ${builds[0].id}`;
    expect((await call(orgA, 'POST', '/v1/browsers', { name: 'upgrade-4' })).status).toBe(201);
    await Bun.sleep(200);
    expect(builds.length).toBe(2);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE} WHERE id = ${templateId}`;
  }
}, 20_000);


// ── saved profiles ──────────────────────────────────────────────────────────

// What Playwright's storageState() writes.
const PW_STATE = {
  cookies: [
    { name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'pref', value: 'dark', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: false, secure: false, sameSite: 'Strict' },
  ],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};

dbTest('a profile round-trips a Playwright storage state, sealed at rest and invisible to another org', async () => {
  await setFlag(true);
  const made = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'work' });
  expect(made.status).toBe(201);
  expect(made.body.id).toMatch(/^bpf_/);
  expect(made.body.saved_at).toBeNull();
  const pid = made.body.id;
  expect((await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'work' })).body.code).toBe('name_taken');

  const put = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE);
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ cookie_count: 2, origins: ['https://app.example.com'] });
  expect(put.body.saved_at).not.toBeNull();
  expect(JSON.stringify(put.body)).not.toContain('secret-');

  const got = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`);
  expect(got.body).toMatchObject({ id: pid, name: 'work', cookie_count: 2 });
  expect(JSON.stringify(got.body)).not.toContain('secret-');
  expect((await call(orgA, 'GET', '/v1/browsers/profiles')).body.total).toBe(1);

  const down = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`);
  expect(down.status).toBe(200);
  expect(down.body).toEqual(PW_STATE);

  const [row] = await pg`SELECT state_enc::text AS enc FROM browser_profiles WHERE id = ${pid}`;
  expect(row.enc).not.toContain('secret-');

  // A read-only key sees the metadata, never the state.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`, undefined, ['browsers:read'])).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`, undefined, ['browsers:read'])).status).toBe(403);

  for (const [m, p, b] of [['GET', `/v1/browsers/profiles/${pid}`], ['GET', `/v1/browsers/profiles/${pid}/state`],
    ['PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE], ['DELETE', `/v1/browsers/profiles/${pid}`]] as const) {
    expect((await call(orgB, m, p, b)).status).toBe(404);
  }
  expect((await call(orgB, 'GET', '/v1/browsers/profiles')).body.total).toBe(0);
  calls.length = 0;
  const foreign = await call(orgB, 'POST', '/v1/browsers', { profile_id: pid });
  expect(foreign.status).toBe(404);
  expect(calls).toEqual([]);

  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).status).toBe(404);
}, 20_000);

dbTest('a state over the cap or not in the format is refused', async () => {
  await setFlag(true);
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'caps' });
  const huge = { cookies: [], origins: [{ origin: 'https://a.example', localStorage: [{ name: 'k', value: 'x'.repeat(5 * 1024 * 1024) }] }] };
  const over = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, huge);
  expect(over.status).toBe(413);
  expect(over.body.code).toBe('payload_too_large');
  const bad = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { cookies: [{ name: 'a', value: 'b' }] });
  expect(bad.status).toBe(400);
  const badOrigin = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: [{ origin: 'https://a.example/path', localStorage: [] }] });
  expect(badOrigin.status).toBe(400);
});

dbTest('a create with a missing profile is a 404 before any sandbox is made', async () => {
  await setFlag(true);
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: 'bpf_missing' });
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('not_found');
  expect(calls).toEqual([]);
});

dbTest('save-profile captures a running browser; a create with the profile loads it before answering', async () => {
  await setFlag(true);
  bootState = 'running';
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'captured' });
  const source = await call(orgA, 'POST', '/v1/browsers', { name: 'source' });
  expect(source.status).toBe(201);

  guestState = PW_STATE;
  guestCalls.length = 0;
  const saved = await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ id: pid, cookie_count: 2, origins: ['https://app.example.com'] });
  expect(JSON.stringify(saved.body)).not.toContain('secret-');
  expect(guestCalls.map((g) => [g.op, g.sandboxId])).toEqual([['capture', source.body.sandbox_id]]);
  expect(guestCalls[0].argv![4]).toBe('/var/lib/platinum-browser/profile');
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body).toEqual(PW_STATE);

  // A browser whose Chromium is not answering is refused before any capture; the profile keeps its state.
  cdpUp = false;
  guestCalls.length = 0;
  try {
    const refused = await call(orgA, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('browser_not_running');
    expect(guestCalls).toEqual([]);
  } finally { cdpUp = true; }
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body).toEqual(PW_STATE);

  // Another org cannot save into the profile, nor save from this browser.
  expect((await call(orgB, 'POST', `/v1/browsers/${source.body.id}/save-profile`, { profile_id: pid })).status).toBe(404);

  guestCalls.length = 0;
  loadAnswer = '{"ok":true,"cookies":2,"origins":1}';
  const started = await call(orgA, 'POST', '/v1/browsers', { name: 'signed-in', profile_id: pid });
  expect(started.status).toBe(201);
  expect(started.body.status).toBe('running');
  const [write, load] = guestCalls;
  expect(write.op).toBe('write');
  expect(write.sandboxId).toBe(started.body.sandbox_id);
  expect(JSON.parse(write.body!)).toEqual(PW_STATE);
  expect(load.op).toBe('load');
  expect(load.argv![4]).toBe(write.path!);

  // A load the guest refuses fails the create cleanly: the browser ends failed, its sandbox deleted.
  loadAnswer = '{"ok":false,"error":"could not open a page of https://app.example.com"}';
  calls.length = 0;
  const failed = await call(orgA, 'POST', '/v1/browsers', { name: 'load-fails', profile_id: pid });
  expect(failed.status).toBe(502);
  expect(failed.body.code).toBe('browser_profile_load_failed');
  const sid = lastSandbox;
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  const [b] = await pg`SELECT failed_at FROM browsers WHERE sandbox_id = ${sid}`;
  expect(b.failed_at).not.toBeNull();
  loadAnswer = '{"ok":true,"cookies":0,"origins":0}';

  // Deleting the profile leaves the browsers started from it alone.
  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/${started.body.id}`)).body.status).toBe('running');
}, 30_000);
