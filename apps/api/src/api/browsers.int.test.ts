// /v1/browsers against real Postgres: the namespace's off switch, tenant
// isolation, that a failed start deletes its sandbox and leaves the browser
// `failed`, a Chromium that stops answering, and an upgrade to a new template
// recipe. The sandbox layer is faked at its one entry point
// (internalRequest), the in-guest CDP probe at execInvm and the template build
// at the templates route; everything else (the browsers table, status
// derivation, CDP URL minting off the sandbox's exposure) is real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { withEnvSum } from '../browsers/service';
import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_SANDBOX, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, HEADFUL_SANDBOX, HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_BUILD, envFor } from '../browsers/image';
import { fingerprintFor } from '../browsers/fingerprint';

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
// Templates a test made besides templateId, removed once their sandboxes are.
const moreTemplates: string[] = [];
// What the in-guest CDP probe answers, and how often it was asked; whether a restored guest's
// CDP proxy listens, and how often that was asked.
let cdpUp = true;
let probes = 0;
let listening = true;
let switchesSeen = true;   // whether the running Chromium carries a quick managed proxy's switches
let listens = 0;
// The template builds the browsers module started, with the templates route each
// went to: each lands a `building` row of its name, as the real route does.
const builds: { route: string; body: any; id: string }[] = [];

// The sandbox layer as the browsers module sees it: create lands a row with the
// private port-3000 exposure the real create writes; delete tombstones it.
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  // `service`: the reserved metadata only an in-process service may set, which
  // the real create adds after it strips the caller's (sandboxes.ts serviceMetadataOf).
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body, service });
    if (method === 'POST' && path === '/') {
      const { browser_id: _callerTag, browser_profile_id: _callerProfile, ...callerMeta } = body.metadata ?? {};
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
// What the in-guest proxy check answers: the exit-IP lookup through the proxy.
let proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
// What a managed proxy's second check answers (proxy.ts EXIT_CHECK_URL): any probe of another URL than the lookup.
let exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
const guestCalls: { op: string; sandboxId: string; argv?: string[]; path?: string; body?: string; mode?: number }[] = [];
// Whether the in-guest request signer says it intercepts (web_bot_auth creates wait for it).
let wbaReady = true;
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
    // The proxy check through the in-guest forwarder (browsers/proxy.ts applyProxy).
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) {
      const url = /'([^']+)'$/.exec(cmd[2])?.[1];
      guestCalls.push({ op: 'proxy-probe', sandboxId, argv: cmd, path: url });
      const answer = url === GEO_LOOKUP_URL ? proxyAnswer : exitCheckAnswer;
      return { ok: true, exit_code: answer.includes('"ok":true') ? 0 : 1, stdout: answer + '\n' };
    }
    // The proxy's other guest steps: wait for the forwarder, hand its config to nobody, restart Chromium.
    if (cmd[0] === 'sh' && /pt-browser-launch|chromium\*/.test(cmd[2] ?? '')) { guestCalls.push({ op: 'sh', sandboxId, argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('wba-ready')) {
      guestCalls.push({ op: 'wba-ready', sandboxId, argv: cmd });
      return { ok: true, exit_code: wbaReady ? 0 : 1, stdout: '' };
    }
    // A quick managed proxy's check that Chromium carries its switches (proxy.ts switchesInForceCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('*--disable-quic*')) {
      guestCalls.push({ op: 'switch-check', sandboxId, argv: cmd });
      return { ok: true, exit_code: switchesSeen ? 0 : 1, stdout: '' };
    }
    // A restored create's check that the CDP proxy listens (image.ts proxyListeningCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) {
      listens++;
      return { ok: true, exit_code: listening ? 0 : 1, stdout: '' };
    }
    probes++;
    return cdpUp
      ? { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' }
      : { ok: true, exit_code: 1, stdout: '' };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    guestCalls.push({ op: 'write', sandboxId, path, body: new TextDecoder().decode(body), mode });
  },
  deletePath: async (sandboxId: string, path: string) => { guestCalls.push({ op: 'delete', sandboxId, path }); return { ok: true }; },
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  const build = (route: string) => async (c: any) => {
    const body = await c.req.json();
    const id = await makeTemplate(pg);
    await pg`UPDATE templates SET name = ${body.name}, org_id = NULL, state = 'building' WHERE id = ${id}`;
    builds.push({ route, body, id });
    return c.json({ id, state: 'building' }, 202);
  };
  return { templatesRoute: new H().post('/from-image', build('/from-image')).post('/from-spec', build('/from-spec')) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { GEO_LOOKUP_URL, EXIT_CHECK_URL } = await import('../browsers/proxy');
const { K, loadConfig, setConfig } = await import('../config');

function appAs(orgId: string, scopes?: string[], role = 'org') {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role, ...(scopes ? { scopes } : {}) }); await next(); });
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
  for (const t of [templateId, ...moreTemplates]) await pg`DELETE FROM templates WHERE id = ${t}`;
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

dbTest('a fingerprint follows the caller\'s country, false sends none of it, and a bad one is a 400 before any sandbox', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  const de = await call(orgA, 'POST', '/v1/browsers', { name: 'fp-de', fingerprint: { country: 'DE' } });
  expect(de.status).toBe(201);
  expect(calls[0].body.envVars.PT_BROWSER_TZ).toBe('Europe/Berlin');
  expect(calls[0].body.envVars.PT_BROWSER_LANG).toBe('de-DE');
  calls.length = 0;
  const none = await call(orgA, 'POST', '/v1/browsers', { name: 'fp-none', fingerprint: false });
  expect(none.status).toBe(201);
  // Only the env that releases a browser restored from the template's image.
  // No fingerprint: only the release line, with the sum of the lines it sends (image.ts ENV_COMPLETE_WAIT).
  expect(calls[0].body.envVars).toEqual(withEnvSum({ PT_BROWSER_START: '1' }));
  expect(calls[0].body.envVars.PT_BROWSER_START).toBe('2');
  calls.length = 0;
  for (const fingerprint of [{ country: 'XX' }, { timezone: 'Mars/Base' }, { platform: 'beos' }, { extra: 1 }, true]) {
    const bad = await call(orgA, 'POST', '/v1/browsers', { fingerprint });
    expect(bad.status).toBe(400);
  }
  expect(calls).toHaveLength(0);
  for (const b of [de, none]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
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
  // The current image takes the fingerprint, drawn from the browser (no profile), and the env
  // that releases a browser restored from its image.
  const env = calls[0].body.envVars;
  expect(Object.keys(env).sort()).toEqual(['PT_BROWSER_ACCEPT_LANG', 'PT_BROWSER_FP', 'PT_BROWSER_LANG', 'PT_BROWSER_SCREEN', 'PT_BROWSER_START', 'PT_BROWSER_SUM', 'PT_BROWSER_TZ', 'PT_BROWSER_UA', 'PT_BROWSER_WINDOW', 'PT_BROWSER_WINDOW_POS']);
  // The sum is of exactly these lines: the guest exports them only once the file it reads matches.
  const { PT_BROWSER_SUM: _sum, ...rest } = env;
  expect(withEnvSum(rest).PT_BROWSER_SUM).toBe(env.PT_BROWSER_SUM);
  expect(env.PT_BROWSER_START).toBe('2');
  expect(env.PT_BROWSER_UA).not.toContain('Headless');
  expect(JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString())).toEqual(fingerprintFor(created.body.id));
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
    // Restored: once its proxy listens, which holds a client until Chromium answers, the create
    // does not wait on the probe. The probe still runs, unawaited.
    via = 'restore'; cdpUp = false; probes = 0; listens = 0;
    const warm = await call(orgA, 'POST', '/v1/browsers', { name: 'warm' });
    expect(warm.status).toBe(201);
    expect(warm.body.status).toBe('running');
    expect(warm.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    expect(listens).toBe(1);
    await Bun.sleep(50);
    expect(probes).toBe(1);
    // Restored, but its proxy does not listen: the create waits for Chromium as a cold one does.
    via = 'restore'; cdpUp = true; probes = 0; listens = 0; listening = false;
    const slow = await call(orgA, 'POST', '/v1/browsers', { name: 'slow' });
    expect(slow.status).toBe(201);
    expect(listens).toBe(1);
    expect(probes).toBeGreaterThanOrEqual(1);
    // Cold: the create answers only once Chromium does, and never asks for the listener.
    via = 'cold-boot'; cdpUp = true; probes = 0; listens = 0; listening = true;
    const cold = await call(orgA, 'POST', '/v1/browsers', { name: 'cold' });
    expect(cold.status).toBe(201);
    expect(probes).toBeGreaterThanOrEqual(1);
    expect(listens).toBe(0);
    for (const b of [warm, slow, cold]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; listening = true; }
});

dbTest('a restored browser with a managed proxy is handed out without waiting for Chromium, after its exit check, with no restart', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    via = 'restore'; cdpUp = false; probes = 0; listens = 0; listening = true; guestCalls.length = 0; calls.length = 0;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.21","country":"DE","timezone":"Europe/Berlin"}}';
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-proxy', proxy: { type: 'managed', country: 'de' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    expect(r.body.proxy.exit_ip).toBe('198.51.100.21');
    expect(listens).toBe(1);
    // The exit was checked before the create answered; Chromium was neither waited for nor restarted.
    expect(guestCalls.filter((g) => g.op === 'proxy-probe').map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(false);
    expect(guestCalls.filter((g) => g.op === 'switch-check').length).toBe(1);
    // A guest whose env never arrived (a restore's best-effort env write): Chromium runs without the
    // switches, so they go in the old way, a launch file and a restart.
    guestCalls.length = 0; switchesSeen = false;
    const bare = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-bare', proxy: { type: 'managed', country: 'de' } });
    expect(bare.status).toBe(201);
    expect(guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'))?.body).toContain('--disable-quic');
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(true);
    switchesSeen = true;
    await call(orgA, 'DELETE', `/v1/browsers/${bare.body.id}`);
    // A dead exit still fails the restored create, and nothing is left behind.
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}';
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-dead', proxy: { type: 'managed', country: 'de' } });
    expect([dead.status, dead.body.code]).toEqual([502, 'proxy_exit_unreachable']);
    // Its failed row would be another file's "the failed browser": this test removes its own.
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'warm-dead'`;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true; switchesSeen = true;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
  }
}, 20_000);

dbTest('a create while the template builds says to wait, without naming it or the operator route', async () => {
  await setFlag(true);
  await pg`UPDATE templates SET state = 'building' WHERE id = ${templateId}`;
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('browser_template_unavailable');
    expect(r.body.error).toBe('Browsers are being set up for this release (a few minutes). Try again in a minute.');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(60);
  } finally {
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${templateId}`;
  }
});

dbTest('a browser read shows how long its create took: ready_at less created_at, on a get and a list', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'timed' });
  expect(r.status).toBe(201);
  const [row] = await pg`SELECT created_at, ready_at FROM browsers WHERE id = ${r.body.id}`;
  const want = new Date(row.ready_at).getTime() - new Date(row.created_at).getTime();
  expect(want).toBeGreaterThanOrEqual(0);
  expect(r.body.started_in_ms).toBe(want);
  const got = await call(orgA, 'GET', `/v1/browsers/${r.body.id}`);
  expect(got.body.started_in_ms).toBe(want);
  const list = await call(orgA, 'GET', '/v1/browsers?limit=50');
  expect(list.body.rows.find((b: any) => b.id === r.body.id)?.started_in_ms).toBe(want);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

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
  // It never became ready: no start time.
  expect(got.body.started_in_ms).toBeNull();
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

dbTest('a browser started from a profile carries the profile on the service channel, which keys its residential exit', async () => {
  await setFlag(true);
  bootState = 'running';
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-key' });
  let made: { status: number; body: any } | null = null;
  try {
    calls.length = 0;
    made = await call(orgA, 'POST', '/v1/browsers', { name: 'from-profile', profile_id: pid });
    expect(made.status).toBe(201);
    const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
    expect(create.service).toEqual({ browser_id: made.body.id, browser_profile_id: pid });
    expect(create.body.metadata?.browser_profile_id).toBeUndefined();
    const [row] = await pg`SELECT metadata->>'browser_profile_id' AS p FROM sandboxes WHERE id = ${made.body.sandbox_id}`;
    expect(row.p).toBe(pid);
  } finally {
    // The saved-profile tests below count this org's profiles.
    if (made?.body?.id) await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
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

const PROXY_PASS = 'pr0xy-int-s3cret';

dbTest('a custom proxy: the browser starts on it, and no read, list or row shows its password', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: 'socks5://p.example:1080', username: 'alice', password: PROXY_PASS } });
  expect(r.status).toBe(201);
  expect(r.body.proxy).toEqual({ type: 'custom', server: 'socks5://p.example:1080', authenticated: true, exit_ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE' });
  // A custom proxy does not touch the sandbox network.
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.network).toBeUndefined();
  const got = await call(orgA, 'GET', `/v1/browsers/${r.body.id}`);
  const list = await call(orgA, 'GET', '/v1/browsers');
  for (const body of [r.body, got.body, list.body]) expect(JSON.stringify(body)).not.toMatch(/pr0xy-int|alice/);
  expect(got.body.proxy.server).toBe('socks5://p.example:1080');
  const [row] = await pg`SELECT proxy, proxy_enc FROM browsers WHERE id = ${r.body.id}`;
  expect(row.proxy_enc.v).toBe(2);
  expect(JSON.stringify(row)).not.toMatch(/pr0xy-int|alice/);
  // The guest got the forwarder config (credentials only there), the flags and the env.
  const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
  expect(JSON.parse(wrote('/upstream.json.new')!.body!)).toMatchObject({ s: 'socks5', h: 'p.example', p: 1080, u: 'alice', w: PROXY_PASS });
  // The fingerprint named no place and the proxy no country: the whole identity follows the exit
  // the check found (DE), Chromium's switches and env and the CDP proxy's fingerprint alike.
  expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --lang=de-DE --accept-lang=de-DE,de,en-US,en');
  expect(wrote('/env')!.body!.trim()).toBe('TZ=Europe/Berlin LANG=de_DE.UTF-8');
  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
  const followed = JSON.parse(Buffer.from(wrote('/pt-browser-launch/fp')!.body!.trim(), 'base64').toString());
  expect(followed).toEqual(fingerprintFor(r.body.id, { country: 'DE', timezone: 'Europe/Berlin' }));
  // The same machine, now in Germany: the drawn identity apart from its place is unchanged.
  expect(followed.userAgent).toBe(JSON.parse(Buffer.from(created.PT_BROWSER_FP, 'base64').toString()).userAgent);
  expect(created.PT_BROWSER_TZ).not.toBe('Europe/Berlin');
  // Nothing the guest was asked to run carries the password: it is in the file alone.
  expect(JSON.stringify(guestCalls.filter((g) => g.op !== 'write'))).not.toContain(PROXY_PASS);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('the identity follows an exit in Thailand or Kazakhstan, outside the first 33 countries', async () => {
  await setFlag(true);
  try {
    // Kazakhstan is in the fingerprint's table only: the lookup's zone still comes through.
    for (const [cc, zone, lang] of [['TH', 'Asia/Bangkok', 'th'], ['KZ', 'Asia/Aqtobe', 'ru']]) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '203.0.113.8', country: cc, timezone: zone } });
      const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: 'http://p.example:3128' } });
      expect(r.status).toBe(201);
      expect(r.body.proxy).toMatchObject({ country: cc, timezone: zone, locale: `${lang}-${cc}` });
      const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
      expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp '
        + `--disable-quic --lang=${lang}-${cc} --accept-lang=${lang}-${cc},${lang},en-US,en`);
      expect(wrote('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=${lang}_${cc}.UTF-8`);
      const followed = JSON.parse(Buffer.from(wrote('/pt-browser-launch/fp')!.body!.trim(), 'base64').toString());
      expect(followed).toEqual(fingerprintFor(r.body.id, { country: cc, timezone: zone }));
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  }
}, 30_000);

dbTest('a fingerprint that names its place keeps it behind a proxy that exits elsewhere', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { fingerprint: { country: 'FR' }, proxy: { server: 'http://p.example:3128' } });
  expect(r.status).toBe(201);
  const wrote = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));
  expect(wrote('/flags')!.body!.trim()).toBe('--proxy-server=http://127.0.0.1:18120 --webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
  expect(wrote('/env')!.body!.trim()).toBe('');
  expect(wrote('/pt-browser-launch/fp')).toBeUndefined();
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_TZ).toBe('Europe/Paris');
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('a proxy that refuses the password fails the create with proxy_auth_failed and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":false,"code":"proxy_auth_failed","error":"the proxy refused the username and password (407)"}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { server: `http://bob:${PROXY_PASS}@p.example:3128` } });
  expect(r.status).toBe(400);
  expect(r.body.code).toBe('proxy_auth_failed');
  expect(JSON.stringify(r.body)).not.toContain(PROXY_PASS);
  const [row] = await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} ORDER BY created_at DESC LIMIT 1`;
  expect(row.failed_at).toBeTruthy();
  expect(String(row.last_error)).not.toContain(PROXY_PASS);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
  // The credentials are taken back out of the guest.
  expect(guestCalls.some((g) => g.op === 'delete' && g.path?.endsWith('/upstream.json'))).toBe(true);
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
}, 20_000);

dbTest('a malformed proxy is a 400 before any sandbox is made, and never echoes the password', async () => {
  await setFlag(true);
  calls.length = 0;
  for (const proxy of [
    { server: 'ftp://p:1', username: 'u', password: PROXY_PASS },
    { server: `http://u:${PROXY_PASS}@p:1`, username: 'u', password: PROXY_PASS },
    { type: 'managed', country: 'USA' },
    { server: 'http://p:1', username: 'u', password: PROXY_PASS, extra: 1 },
  ]) {
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain(PROXY_PASS);
  }
  expect(calls.some((c) => c.method === 'POST' && c.path === '/')).toBe(false);
});

dbTest('a managed proxy is the sandbox residential proxy, with the geo of its country', async () => {
  await setFlag(true);
  bootState = 'running'; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.20","country":"US","timezone":"America/Chicago"}}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(201);
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.network).toEqual({ residential_proxy: { country: 'us' } });
  expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.20', country: 'US', timezone: 'America/Chicago', locale: 'en-US' });
  // The fingerprint is on and the place is named: the proxy's two switches ride on the create's env,
  // Chromium starts with them, and no launch file is written nor Chromium restarted.
  const env = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
  expect(env.PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
  expect(env.PT_BROWSER_LAUNCH_FLAGS).not.toContain('--proxy-server');
  expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
  expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(false);
  expect(guestCalls.some((g) => g.path?.includes('upstream.json'))).toBe(false);
  // The lookup ran straight out: the host carries it through the residential exit. It answered,
  // so it was the only request.
  const probes = guestCalls.filter((g) => g.op === 'proxy-probe');
  expect(probes.map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
  expect(probes[0].argv!.join(' ')).toContain('probe direct');
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 20_000);

dbTest('a managed proxy whose lookup fails starts with no exit IP when the exit answers elsewhere', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  // ipinfo.io gives no answer (down, or dropping the connection): the exit check through the same exit decides.
  for (const lookup of ['{"ok":true,"status":0,"body":null}', '{"ok":false,"code":"proxy_unreachable","error":"cannot connect (ENOTFOUND)"}']) {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: null, country: 'US', timezone: 'America/New_York', locale: 'en-US' });
    const probes = guestCalls.filter((g) => g.op === 'proxy-probe');
    expect(probes.map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, EXIT_CHECK_URL]);
    expect(probes.every((g) => g.argv!.join(' ').includes('probe direct'))).toBe(true);
    // The proxy's switches were in the create's env; nothing is written and Chromium is not restarted.
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_LAUNCH_FLAGS).toContain('--disable-quic');
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  }
  // ipinfo.io refuses residential addresses: its 403 crossed the exit, so nothing else is asked.
  guestCalls.length = 0;
  proxyAnswer = '{"ok":true,"status":403,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(201);
  expect(r.body.proxy.exit_ip).toBeNull();
  expect(guestCalls.filter((g) => g.op === 'proxy-probe').map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

dbTest('a managed proxy whose exit answers nothing fails the create with proxy_exit_unreachable and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  // The host takes the guest's connect and closes it: the residential exit carries nothing.
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit', proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(502);
  expect(r.body.code).toBe('proxy_exit_unreachable');
  expect(r.body.error).toContain('residential exit carries no connection');
  expect(guestCalls.filter((g) => g.op === 'proxy-probe').map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, EXIT_CHECK_URL]);
  // Chromium was never restarted on it.
  expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
  const [row] = await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit'`;
  expect(row.failed_at).toBeTruthy();
  expect(String(row.last_error)).toContain('residential exit carries no connection');
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
  const [sbx] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
  expect(sbx.deleted_at).toBeTruthy();
  const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
  expect(got.body.status).toBe('failed');
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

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
    expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-spec', BROWSER_TEMPLATE_BUILD]]);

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


dbTest('a headful create runs on the headful template alone and reads back headful', async () => {
  await setFlag(true);
  bootState = 'running';
  // No headful template yet: the create waits (the headless one does not stand in for it), told
  // plainly, an admin as much as anyone, and starts the headful build itself.
  calls.length = 0;
  builds.length = 0;
  for (const role of ['org', 'admin']) {
    const res = await appAs(orgA, undefined, role).request('/v1/browsers', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ headful: true }),
    });
    const none = await res.json() as any;
    expect(res.status).toBe(503);
    expect(none.code).toBe('browser_template_unavailable');
    expect(none.error).toBe('Headful browsers are being set up for this release (a few minutes). Try again in a minute.');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(60);
    await Bun.sleep(200); // the build starts in the background
  }
  expect(calls).toEqual([]);
  // Once: the first create's building row stops the second from starting another.
  expect(builds.map((b) => b.body)).toEqual([HEADFUL_TEMPLATE_BUILD]);

  // The build it started finishes, and the next headful create runs on it.
  const headfulId = builds[0].id;
  moreTemplates.push(headfulId);
  builds.length = 0;
  await pg`UPDATE templates SET state = 'ready' WHERE id = ${headfulId}`;
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'headful', headful: true });
  expect(r.status).toBe(201);
  expect(r.body.headful).toBe(true);
  const plain = await call(orgA, 'POST', '/v1/browsers', { name: 'headless' });
  expect(plain.status).toBe(201);
  expect(plain.body.headful).toBe(false);
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
  expect(creates.map((c) => c.body.template)).toEqual([headfulId, templateId]);
  expect(creates[0].body).toMatchObject({ cpu: HEADFUL_SANDBOX.cpu, ram_mb: HEADFUL_SANDBOX.ram_mb, disk_gb: HEADFUL_SANDBOX.disk_gb });
  // The headful fingerprint is the display's: its screen, a top bar's work area, and the window maximized below it.
  const headfulFp = JSON.parse(Buffer.from(creates[0].body.envVars.PT_BROWSER_FP, 'base64').toString());
  expect([headfulFp.screen, headfulFp.workArea, headfulFp.window]).toEqual([{ width: 1920, height: 1080 }, { top: 32, bottom: 0 }, { width: 1920, height: 1048 }]);
  expect(creates[1].body).toMatchObject({ cpu: BROWSER_SANDBOX.cpu, ram_mb: BROWSER_SANDBOX.ram_mb, disk_gb: BROWSER_SANDBOX.disk_gb });

  expect((await call(orgA, 'GET', `/v1/browsers/${r.body.id}`)).body.headful).toBe(true);
  const list = (await call(orgA, 'GET', '/v1/browsers')).body.rows as any[];
  expect(list.find((b) => b.id === r.body.id)?.headful).toBe(true);
  expect(list.find((b) => b.id === plain.body.id)?.headful).toBe(false);
  for (const b of [r.body, plain.body]) expect((await call(orgA, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
}, 20_000);

dbTest('the operator builds the headful template with {"headful": true}, once', async () => {
  await setFlag(true);
  const asAdmin = async (body?: unknown) => {
    const res = await appAs(orgA, undefined, 'admin').request('/v1/browsers/template', {
      method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
  builds.length = 0;
  // Out of the way for this test: a ready headful template another test made.
  const moved = `${HEADFUL_TEMPLATE}-moved`;
  await pg`UPDATE templates SET name = ${moved} WHERE name = ${HEADFUL_TEMPLATE} AND org_id IS NULL`;
  try {
    expect((await call(orgA, 'POST', '/v1/browsers/template', { headful: true })).status).toBe(403);
    expect((await asAdmin({ headful: 'yes' })).status).toBe(400);
    const first = await asAdmin({ headful: true });
    expect(first.status).toBe(202);
    expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-image', HEADFUL_TEMPLATE_BUILD]]);
    const again = await asAdmin({ headful: true });
    expect(again.body).toMatchObject({ name: HEADFUL_TEMPLATE, state: 'building' });
    // No body is the headless template, as before: already there, nothing built.
    expect((await asAdmin()).body).toMatchObject({ id: templateId, name: BROWSER_TEMPLATE, state: 'ready' });
    expect(builds.length).toBe(1);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    await pg`UPDATE templates SET name = ${HEADFUL_TEMPLATE} WHERE name = ${moved} AND org_id IS NULL`;
  }
});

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

// Web Bot Auth (browsers/webBotAuth.ts): the create option, the token the guest gets, and the
// sign route that token opens, for as long as the browser lives.
dbTest('web_bot_auth: refused with no key; with one, the guest gets a token that signs until the browser is deleted', async () => {
  const { webBotAuthRoute } = await import('../browsers/webBotAuth');
  const { WBA_CONFIG } = await import('../browsers/image');
  const sign = async (token: string, authority = 'shop.example.com') => {
    const res = await webBotAuthRoute.request('/v1/web-bot-auth/sign', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ authority }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const prev = process.env.PT_WEB_BOT_AUTH_KEYS;
  await setFlag(true);
  bootState = 'running';
  try {
    delete process.env.PT_WEB_BOT_AUTH_KEYS;
    calls.length = 0;
    const off = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(off.status).toBe(400);
    expect(off.body.code).toBe('web_bot_auth_unavailable');
    expect(calls).toEqual([]);
    expect((await webBotAuthRoute.request('/.well-known/http-message-signatures-directory')).status).toBe(404);

    process.env.PT_WEB_BOT_AUTH_KEYS = Buffer.alloc(32, 3).toString('base64url');
    guestCalls.length = 0;
    const plain = await call(orgA, 'POST', '/v1/browsers', {});
    expect(plain.status).toBe(201);
    expect(plain.body.web_bot_auth).toBe(false);
    expect(guestCalls.filter((g) => g.op === 'write' || g.op === 'wba-ready')).toEqual([]);

    guestCalls.length = 0;
    const made = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(made.status).toBe(201);
    expect(made.body.web_bot_auth).toBe(true);
    const write = guestCalls.find((g) => g.op === 'write')!;
    expect(write.path).toBe(WBA_CONFIG);
    expect(write.mode).toBe(0o600);
    expect(write.sandboxId).toBe(made.body.sandbox_id);
    const cfg = JSON.parse(write.body!);
    expect(cfg.endpoint).toMatch(/\/v1\/web-bot-auth\/sign$/);
    expect(guestCalls.map((g) => g.op).slice(-2)).toEqual(['write', 'wba-ready']);
    // Only the token's hash is kept.
    const [row] = await pg`SELECT web_bot_auth_token_hash AS h FROM browsers WHERE id = ${made.body.id}`;
    expect(row.h).toMatch(/^[0-9a-f]{64}$/);
    expect(row.h).not.toContain(cfg.token);
    expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.web_bot_auth).toBe(true);

    const ok = await sign(cfg.token);
    expect(ok.status).toBe(200);
    expect(ok.body.headers['Signature-Input']).toMatch(/^sig1=\("@authority" "signature-agent"\);/);
    expect((await sign(cfg.token, 'Not A Host')).status).toBe(400);
    expect((await sign(cfg.token.slice(0, -1) + (cfg.token.endsWith('A') ? 'B' : 'A'))).status).toBe(401);
    expect((await sign('wba_not_a_token')).status).toBe(401);

    expect((await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`)).status).toBe(200);
    expect((await sign(cfg.token)).status).toBe(401);

    // A signer that never says it intercepts fails the create: no browser that sends unsigned.
    wbaReady = false;
    calls.length = 0;
    const failed = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true });
    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe('browser_web_bot_auth_failed');
    const sid = lastSandbox;
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
    const [f] = await pg`SELECT failed_at FROM browsers WHERE sandbox_id = ${sid}`;
    expect(f.failed_at).not.toBeNull();
  } finally {
    wbaReady = true;
    if (prev === undefined) delete process.env.PT_WEB_BOT_AUTH_KEYS; else process.env.PT_WEB_BOT_AUTH_KEYS = prev;
  }
}, 30_000);
