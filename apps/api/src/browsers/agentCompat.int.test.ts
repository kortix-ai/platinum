// POST /v1/browsers for an org with flags.browser_agent_compat (config.ts browserAgentCompatEnabled), against
// real Postgres: a browser restored from the template's image answers its create only once the in-guest
// CDP probe (a client's upgrade through the proxy, Browser.getVersion) answered, so a client with a short
// connect deadline (agent-browser: 5 s) is never held behind a Chromium still starting. Without the flag
// the create answers first and the probe runs unawaited, as before. The env carries
// PT_BROWSER_AGENT_COMPAT=1 for the guest's half (guest/cdp-proxy.cjs AGENT_COMPAT) only with the flag.
// The sandbox layer is faked at internalRequest, the guest at execInvm and writeFile (as in
// restrictedCdp.int.test.ts).
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { AGENT_COMPAT_ENV, BROWSER_TEMPLATE, CDP_FILTER_FILE, CONSOLE_EVENTS_FILE } from './image';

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
// The in-guest CDP probe answers this long after it was asked; when each answered.
let probeDelayMs = 0;
const probeAnsweredAt: number[] = [];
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
    await Bun.sleep(probeDelayMs);
    probeAnsweredAt.push(Date.now());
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
  await setConfig(K.BROWSERS_ENABLED, true, 'agentCompat.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'agentCompat.int.test');
  await setConfig(K.ORG_OVERRIDES, {}, 'agentCompat.int.test');
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const t of [templateId, ...builds]) await pg`DELETE FROM templates WHERE id = ${t}`;
  await pg.end();
});

const reset = () => { creates.length = 0; steps.length = 0; proofExits = [0]; writeFails = false; markFails = false; via = 'cold-boot'; probeDelayMs = 0; probeAnsweredAt.length = 0; };
const override = async (on: boolean | undefined) => {
  await setConfig(K.ORG_OVERRIDES, on === undefined ? {} : { [org]: { browserAgentCompat: on } }, 'agentCompat.int.test');
  await loadConfig();
};

dbTest('agent compat on: a restored create answers only after the in-guest CDP probe answered', async () => {
  reset();
  await override(true);
  via = 'restore';
  probeDelayMs = 400;
  const r = await call('POST', '/v1/browsers', {});
  const answeredAt = Date.now();
  expect(r.status).toBe(201);
  expect(creates[0].envVars[AGENT_COMPAT_ENV]).toBe('1');
  // The restored path (its proxy listens), and the probe was awaited: it answered before the create did.
  expect(steps.map((s) => s.op)).toEqual(['proxy-listening', 'cdp-probe']);
  expect(probeAnsweredAt).toHaveLength(1);
  expect(probeAnsweredAt[0]).toBeLessThanOrEqual(answeredAt);
});

dbTest('agent compat off (the default): a restored create answers without waiting for Chromium; no env', async () => {
  reset();
  await override(undefined);
  via = 'restore';
  probeDelayMs = 1500;
  const t0 = Date.now();
  const r = await call('POST', '/v1/browsers', {});
  expect(r.status).toBe(201);
  expect(creates[0].envVars?.[AGENT_COMPAT_ENV]).toBeUndefined();
  // Handed out once its proxy listens, with no CDP probe in the guest (service.ts: the restored path
  // runs none beside Chromium's start; a read's own probe marks it answered).
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(steps.map((s) => s.op)).toEqual(['proxy-listening']);
  await Bun.sleep(1600);
  expect(probeAnsweredAt).toHaveLength(0);
});

dbTest('the org override off wins over the flag on', async () => {
  reset();
  await setConfig(K.ORG_OVERRIDES, { [org]: { browserAgentCompat: false } }, 'agentCompat.int.test');
  await setConfig('flags.browser_agent_compat', true, 'agentCompat.int.test');
  await loadConfig();
  try {
    via = 'restore';
    const r = await call('POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    expect(creates[0].envVars?.[AGENT_COMPAT_ENV]).toBeUndefined();
  } finally {
    await setConfig('flags.browser_agent_compat', false, 'agentCompat.int.test');
    await override(undefined);
  }
});
