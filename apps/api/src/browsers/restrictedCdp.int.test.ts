// POST /v1/browsers with cdp_access "restricted", against real Postgres: the create puts the CDP
// filter and the managed policy into the guest before Chromium is first asked, proves from inside
// the guest that Chromium enforces the policy and a client of the proxy is refused the cookies
// before a profile loads (restarting Chromium once when the policy is not yet in force, as for a
// guest restored without the create's env), says so in its answer, and fails (cleaned up) when any
// step fails; a create on the previous template, whose proxy has no filter, waits instead. The
// sandbox layer is faked at internalRequest, the guest at execInvm and writeFile.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CONSOLE_EVENTS_ENV, CONSOLE_EVENTS_FILE, RESTRICTED_POLICY_FILE, restrictedPolicy } from './image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const creates: any[] = [];
let via = 'cold-boot';
let templateId = '';
// What the in-guest proof answers, in turn (the last one repeats): 0 proven, 3 the cookies came
// back, 4 Chromium does not enforce the policy.
let proofExits: number[] = [0];
let writeFails = false;
let markFails = false;
// Every guest step, in order.
const steps: { op: string; path?: string; mode?: number; body?: string }[] = [];

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      creates.push(body);
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      // The port is exposed by the create only when it asked (body.expose), as the sandbox layer does.
      const asked = Array.isArray(body.expose) && body.expose.some((x: any) => x.port === 3000);
      await pg`UPDATE sandboxes SET exposed_ports = ${asked ? pg.json([3000]) : pg.json([])},
                 metadata = ${pg.json({ ...(service ?? {}), ...(asked ? { exposures: { 3000: { public: false, has_token: true, generation: 0 } } } : {}) })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via, exposed: asked ? [{ port: 3000, public: false }] : [] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) {
      steps.push({ op: 'expose' });
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([3000])},
                 metadata = metadata || ${pg.json({ exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: {} };
    }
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
  execInvm: async (_sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'load') { steps.push({ op: 'profile-load' }); return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":1,"origins":0}\n' }; }
    if (cmd[3] === 'restricted-cdp-probe') { steps.push({ op: 'proof' }); return { ok: true, exit_code: proofExits.length > 1 ? proofExits.shift()! : proofExits[0], stdout: '' }; }
    if (cmd[3] === 'restricted-policy') { steps.push({ op: 'policy', path: cmd[6], body: cmd[5] }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('kill -9') && cmd[2]?.includes('chromium*')) { steps.push({ op: 'restart' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) { steps.push({ op: 'proxy-listening' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes(`: >${CONSOLE_EVENTS_FILE} && chmod 644 ${CONSOLE_EVENTS_FILE}`)) { steps.push({ op: 'console-events' }); return { ok: true, exit_code: markFails ? 1 : 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('until [ -d /var/lib/pt-browser-launch ]')) { steps.push({ op: 'launch-dir' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes(`mv -f ${CDP_FILTER_FILE}.new ${CDP_FILTER_FILE}`)) { steps.push({ op: 'move', body: cmd[2] }); return { ok: true, exit_code: 0, stdout: '' }; }
    steps.push({ op: 'cdp-probe' });
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async (_sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    // The filter, or the profile's state on its way to the load.
    steps.push({ op: path.startsWith(CDP_FILTER_FILE) ? 'write' : 'state-write', path, mode, body: new TextDecoder().decode(body) });
    if (writeFails) throw new Error('guest write refused');
  },
  deletePath: async () => ({ ok: true }),
}));
const builds: string[] = [];
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return {
    // The headless template builds from a spec (image.ts BROWSER_KINDS), the headful one from its image.
    templatesRoute: ['/from-spec', '/from-image'].reduce((app, route) => app.post(route, async (c: any) => {
      const body = await c.req.json();
      const id = await makeTemplate(pg);
      await pg`UPDATE templates SET name = ${body.name}, org_id = NULL, state = 'building' WHERE id = ${id}`;
      builds.push(id);
      return c.json({ id, state: 'building' }, 202);
    }), new H()),
  };
});

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, loadConfig, setConfig } = await import('../config');

let org = '';
const call = async (method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'restrictedCdp.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'restrictedCdp.int.test');
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const t of [templateId, ...builds]) await pg`DELETE FROM templates WHERE id = ${t}`;
  await pg.end();
});

const reset = () => { creates.length = 0; steps.length = 0; proofExits = [0]; writeFails = false; markFails = false; via = 'cold-boot'; };

dbTest('restricted: the filter goes in before Chromium is first asked, and is proven before a profile loads', async () => {
  reset();
  const made = await call('POST', '/v1/browsers/profiles', { name: 'restricted-profile' });
  const pid = made.body.id;
  expect((await call('PUT', `/v1/browsers/profiles/${pid}/state`, {
    cookies: [{ name: 'sid', value: 'v', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [],
  })).status).toBe(200);
  // A restore would be handed out as soon as its proxy listens; a restricted create waits for its filter.
  via = 'restore';
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted', profile_id: pid });
  expect(r.status).toBe(201);
  expect(r.body.cdp_access).toBe('restricted');
  expect(r.body.cdp_url).toMatch(/^wss?:\/\//);
  expect(creates[0].envVars[CDP_ACCESS_ENV]).toBe('restricted');
  // The CDP port is not exposed by the sandbox create; only once the filter is in and proven.
  expect(creates[0].expose).toBeUndefined();
  expect(steps.map((s) => s.op)).toEqual(['launch-dir', 'write', 'move', 'policy', 'cdp-probe', 'proof', 'state-write', 'profile-load', 'expose']);
  const policy = steps.find((s) => s.op === 'policy')!;
  expect([policy.path, JSON.parse(policy.body!)]).toEqual([RESTRICTED_POLICY_FILE, restrictedPolicy(9222)]);
  const write = steps.find((s) => s.op === 'write')!;
  expect(write.path).toBe(`${CDP_FILTER_FILE}.new`);
  expect(write.mode).toBe(0o644);
  expect(write.body).toBe(CDP_FILTER_JS);
  expect(steps.find((s) => s.op === 'move')!.body).toContain('chown root:root');
});

dbTest('full access, the default: nothing is written, no env, and the answer says full', async () => {
  reset();
  for (const body of [{}, { cdp_access: 'full' }]) {
    steps.length = 0; creates.length = 0;
    const r = await call('POST', '/v1/browsers', body);
    expect(r.status).toBe(201);
    expect(r.body.cdp_access).toBe('full');
    expect(creates[0].envVars[CDP_ACCESS_ENV]).toBeUndefined();
    // Full access keeps its fast path: the sandbox create exposes the port itself.
    expect(creates[0].expose).toEqual([{ port: 3000, public: false }]);
    expect(steps.some((s) => ['write', 'move', 'proof', 'expose'].includes(s.op))).toBe(false);
  }
  expect((await call('POST', '/v1/browsers', { cdp_access: 'open' })).status).toBe(400);
});

// console_events (guest/cdp-proxy.cjs part 4): in the sandbox env, which every start and resume
// of the box keeps, as a file written before the create answers (so a guest restored before the
// host wrote its env still has it), and in the create's answer. Off by default; with restricted
// CDP, both. A marker that cannot be written fails the create and deletes its sandbox.
dbTest('console_events: off by default; true is in the env, written into the guest before the answer, and in the answer', async () => {
  for (const [body, env, said] of [[{}, undefined, false], [{ console_events: false }, undefined, false], [{ console_events: true }, '1', true]] as const) {
    for (const how of ['cold-boot', 'restore']) {
      reset();
      via = how;
      const r = await call('POST', '/v1/browsers', body);
      expect(r.status).toBe(201);
      expect(r.body.console_events).toBe(said);
      expect(creates[0].envVars[CONSOLE_EVENTS_ENV]).toBe(env);
      expect(steps.filter((s) => s.op === 'console-events')).toHaveLength(said ? 1 : 0);
    }
  }
  reset();
  via = 'restore';
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted', console_events: true });
  expect(r.status).toBe(201);
  expect([r.body.cdp_access, r.body.console_events]).toEqual(['restricted', true]);
  expect(creates[0].envVars).toMatchObject({ [CDP_ACCESS_ENV]: 'restricted', [CONSOLE_EVENTS_ENV]: '1' });
  const ops = steps.map((s) => s.op);
  expect(ops).toContain('write');
  expect(ops.indexOf('console-events')).toBeGreaterThan(ops.indexOf('proof'));
  expect((await call('POST', '/v1/browsers', { console_events: 'yes' })).status).toBe(400);
});

dbTest('console_events: a marker that cannot be written fails the create and deletes its sandbox', async () => {
  reset();
  markFails = true;
  const r = await call('POST', '/v1/browsers', { console_events: true });
  // 500, not 502: Cloudflare in front of the API replaces a 502's body with its own page.
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('browser_console_events_failed');
  const [sbx] = await pg`SELECT state FROM sandboxes WHERE org_id = ${org} ORDER BY created_at DESC LIMIT 1`;
  expect(sbx.state).toBe('deleted');
});

dbTest('restricted: a proof that gets the cookies, or a write that fails, fails the create and deletes its sandbox', async () => {
  for (const fail of ['proof', 'write'] as const) {
    reset();
    if (fail === 'proof') proofExits = [3]; else writeFails = true;
    const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('browser_cdp_restrict_failed');
    const [row] = await pg`SELECT b.failed_at, b.last_error, s.state FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                           WHERE b.org_id = ${org} ORDER BY b.created_at DESC LIMIT 1`;
    expect(row.failed_at).not.toBeNull();
    expect(row.state).toBe('deleted');
    expect(steps.some((s) => s.op === 'profile-load')).toBe(false);
    // Never exposed: no URL could ever reach it.
    expect(steps.some((s) => s.op === 'expose')).toBe(false);
  }
});

dbTest('restricted: a guest restored without the create\'s env ends with the policy proven: written by the create, Chromium restarted', async () => {
  reset();
  // Restored from the template's image, its hold released by a probe before the host wrote the
  // env: its supervisor wrote no policy and its Chromium started without one. The proof says 4.
  via = 'restore';
  proofExits = [4, 0];
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
  expect(r.status).toBe(201);
  expect(steps.map((s) => s.op)).toEqual(['launch-dir', 'write', 'move', 'policy', 'cdp-probe', 'proof', 'restart', 'proof', 'expose']);
});

dbTest('restricted: a policy still not in force after the restart fails the create, never hands it out filter-only', async () => {
  reset();
  via = 'restore';
  proofExits = [4];
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
  expect(r.status).toBe(502);
  expect(r.body.code).toBe('browser_cdp_restrict_failed');
  expect(steps.filter((s) => s.op === 'restart')).toHaveLength(1);
  expect(steps.filter((s) => s.op === 'proof')).toHaveLength(2);
  expect(steps.some((s) => s.op === 'expose')).toBe(false);
  const [row] = await pg`SELECT b.failed_at, s.state FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                         WHERE b.org_id = ${org} ORDER BY b.created_at DESC LIMIT 1`;
  expect([row.failed_at !== null, row.state]).toEqual([true, 'deleted']);
});

dbTest('restricted: while only the previous template is ready, the create waits rather than start without a filter', async () => {
  reset();
  const old = 'browser-00000000-00000000';
  await pg`UPDATE templates SET name = ${old} WHERE id = ${templateId}`;
  try {
    const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('browser_template_unavailable');
    expect(creates).toEqual([]);
    // A full-access create is served by the previous template meanwhile.
    expect((await call('POST', '/v1/browsers', {})).status).toBe(201);
  } finally {
    // The full create started the current template's build (unawaited): let it land, then undo it.
    await Bun.sleep(300);
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b}`;
    builds.length = 0;
    await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE} WHERE id = ${templateId}`;
  }
});
