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
import { fingerprintFor, HEADLESS_FRAME_HEIGHT, viewportFitsScreen } from './fingerprint';
import { BROWSER_TEMPLATE, browserSpec, CAMO_ENV, CAPTCHA_AGENT_FILE, CAPTCHA_AGENT_IDLE_FILE, CAPTCHA_AGENT_STARTED_FILE, CAPTCHA_CONFIG, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CONSOLE_EVENTS_ENV, CONSOLE_EVENTS_FILE, RESTRICTED_GENERATION, RESTRICTED_POLICY_FILE, RESTRICTED_STATE, restrictedNetScript, restrictedPolicy } from './image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const creates: any[] = [];
let via = 'cold-boot';
let templateId = '';
// What the in-guest proof answers, in turn (the last one repeats): 0 proven, 3 the cookies came
// back, 4 Chromium does not enforce the policy.
let proofExits: number[] = [0];
let writeFails = false;
// The CAPTCHA agent's install (image.ts captchaAgentInstallCmd): what it exits, and a gate it waits on first.
let captchaExit = 0;
let captchaGate: Promise<void> | null = null;
// A warm pool's agent (image.ts captchaAgentIdleCmd at the fill, captchaAgentClaimCmd at the claim): what each exits.
let captchaIdleExit = 0;
let captchaClaimExit = 0;
// A warm-pool fill's name probe (image.ts poolNameProbeCmd): what it exits.
let nameProbeExit = 0;
// A warm-pool claim's viewport (image.ts claimViewportCmd): what it exits.
let viewportExit = 0;
// The create's install of the guest's network rules (image.ts restrictedNetCmd) fails.
let netFails = false;
let markFails = false;
// What the guest's state check answers (image.ts RESTRICTED_STATE) and the generation it prints,
// and what the upgrade under the guest lock answers (image.ts restrictedUpgradeCmd).
let stateExit = 0;
let stateGen = String(RESTRICTED_GENERATION);
let upgradeExit = 0;
let upgradeSays = `upgraded ${RESTRICTED_GENERATION}`;
let upgradeThrows = false;
let sweepExit = 0;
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
      // The env as the sandbox create keeps it (api/sandboxes.ts): what says the browser is restricted.
      await pg`UPDATE sandboxes SET env_vars = ${pg.json(body.envVars ?? {})} WHERE id = ${id}`;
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
    if (method === 'POST' && path.endsWith('/resume')) {
      steps.push({ op: 'resume' });
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: 'running' } };
    }
    if (method === 'DELETE' && path.endsWith('/expose/3000')) {
      steps.push({ op: 'unexpose' });
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([])}, metadata = metadata - 'exposures' WHERE id = ${path.split('/')[1]}`;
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
    if (cmd[0] === 'sh' && cmd[2]?.includes('kill -USR2 $p')) {
      steps.push({ op: 'claim-viewport', body: cmd[2] });
      return { ok: true, exit_code: viewportExit, stdout: '' };
    }
    if (cmd[0] === 'sh' && cmd[2]?.includes(CAPTCHA_AGENT_STARTED_FILE)) {
      steps.push({ op: 'captcha-claim', body: cmd[2] });
      if (captchaGate) await captchaGate;
      return { ok: true, exit_code: captchaClaimExit, stdout: '' };
    }
    if (cmd[0] === 'sh' && cmd[2]?.includes(CAPTCHA_AGENT_IDLE_FILE)) {
      steps.push({ op: 'captcha-idle' });
      return { ok: true, exit_code: captchaIdleExit, stdout: '' };
    }
    if (cmd[0] === 'sh' && cmd[2]?.includes(`mv -f ${CAPTCHA_AGENT_FILE}.new ${CAPTCHA_AGENT_FILE}`)) {
      steps.push({ op: 'captcha-install' });
      if (captchaGate) await captchaGate;
      return { ok: true, exit_code: captchaExit, stdout: '' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') { steps.push({ op: 'profile-load' }); return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":1,"origins":0}\n' }; }
    if (cmd[3] === 'restricted-cdp-probe') { steps.push({ op: 'proof' }); return { ok: true, exit_code: proofExits.length > 1 ? proofExits.shift()! : proofExits[0], stdout: '' }; }
    if (cmd[3] === 'restricted-policy') { steps.push({ op: 'policy', path: cmd[6], body: cmd[5] }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[3] === 'restricted-net') { steps.push({ op: 'net', body: cmd[2] }); return { ok: true, exit_code: netFails ? 1 : 0, stdout: '' }; }
    if (cmd[3] === 'restricted-state') { steps.push({ op: 'state' }); return { ok: true, exit_code: stateExit, stdout: `${stateGen}\n` }; }
    if (cmd[3] === 'restricted-mark') { steps.push({ op: 'mark', body: cmd[5] }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[3] === 'restricted-sweep-restart') { steps.push({ op: 'kill-proxy' }); return { ok: true, exit_code: sweepExit, stdout: '' }; }
    if (cmd[3] === 'restricted-upgrade' && upgradeThrows) { steps.push({ op: 'upgrade', path: cmd[8] }); throw new Error('exec timed out'); }
    if (cmd[3] === 'restricted-upgrade') { steps.push({ op: 'upgrade', path: cmd[8] }); return { ok: true, exit_code: upgradeExit, stdout: upgradeExit ? '' : `${upgradeSays}\n` }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('kill -9') && cmd[2]?.includes('chromium*')) { steps.push({ op: 'restart' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) { steps.push({ op: 'proxy-listening' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes(`: >${CONSOLE_EVENTS_FILE} && chmod 644 ${CONSOLE_EVENTS_FILE}`)) { steps.push({ op: 'console-events' }); return { ok: true, exit_code: markFails ? 1 : 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('until [ -d /var/lib/pt-browser-launch ]')) { steps.push({ op: 'launch-dir' }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes(`mv -f ${CDP_FILTER_FILE}.new ${CDP_FILTER_FILE}`)) { steps.push({ op: 'move', body: cmd[2] }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'node' && cmd[1] === '-e' && cmd[2]?.includes('Target.createBrowserContext') && cmd[2]?.includes('ERR_NAME_NOT_RESOLVED')) {
      steps.push({ op: 'name-probe', body: cmd[3] });
      return { ok: true, exit_code: nameProbeExit, stdout: nameProbeExit ? 'no name resolved in 8000 ms: net::ERR_NAME_NOT_RESOLVED (33 tries)\n' : 'resolved after 1 tries\n' };
    }
    steps.push({ op: 'cdp-probe' });
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async (_sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    // The filter, or the profile's state on its way to the load.
    steps.push({ op: path.startsWith(CDP_FILTER_FILE) ? 'write' : 'state-write', path, mode, body: new TextDecoder().decode(body) });
    if (writeFails) throw new Error('guest write refused');
  },
  deletePath: async (_sandboxId: string, path: string) => { steps.push({ op: 'delete', path }); return { ok: true }; },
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
const { K, cfgJson, loadConfig, setConfig } = await import('../config');

let org = '';
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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

const reset = () => {
  creates.length = 0; steps.length = 0; proofExits = [0]; writeFails = false; netFails = false; markFails = false; via = 'cold-boot';
  stateExit = 0; stateGen = String(RESTRICTED_GENERATION); upgradeExit = 0; upgradeSays = `upgraded ${RESTRICTED_GENERATION}`;
  upgradeThrows = false; sweepExit = 0; captchaExit = 0; captchaGate = null; viewportExit = 0; captchaIdleExit = 0; captchaClaimExit = 0; nameProbeExit = 0;
};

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
  // The policy, then the guest's network rules (image.ts restrictedNetScript), before Chromium is first asked.
  expect(steps.map((s) => s.op)).toEqual(['launch-dir', 'write', 'move', 'policy', 'net', 'cdp-probe', 'proof', 'mark', 'state-write', 'profile-load', 'expose']);
  expect(steps.find((s) => s.op === 'net')!.body).toBe(restrictedNetScript());
  // Recorded as this control plane's generation once proven, in the guest and on the browser.
  expect(steps.find((s) => s.op === 'mark')!.body).toBe(String(RESTRICTED_GENERATION));
  const [rec] = await pg`SELECT restricted_cdp_version, restricted_upgrade_failures FROM browsers WHERE id = ${r.body.id}`;
  expect([rec.restricted_cdp_version, rec.restricted_upgrade_failures]).toEqual([RESTRICTED_GENERATION, 0]);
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

dbTest('restricted: a proof that gets the cookies, a write that fails, or network rules that do not go in, fail the create and delete its sandbox', async () => {
  for (const fail of ['proof', 'write', 'net'] as const) {
    reset();
    if (fail === 'proof') proofExits = [3]; else if (fail === 'write') writeFails = true; else netFails = true;
    const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('browser_cdp_restrict_failed');
    const [row] = await pg`SELECT b.failed_at, b.last_error, s.state FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                           WHERE b.org_id = ${org} ORDER BY b.created_at DESC LIMIT 1`;
    expect(row.failed_at).not.toBeNull();
    expect(row.state).toBe('deleted');
    expect(steps.some((s) => s.op === 'profile-load')).toBe(false);
    // Never exposed: no URL could ever reach it.
    expect(steps.some((s) => s.op === 'expose')).toBe(false);
    // Rules that did not go in: Chromium is never asked, nor proven.
    if (fail === 'net') expect(steps.map((s) => s.op)).toEqual(['launch-dir', 'write', 'move', 'policy', 'net']);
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
  expect(steps.map((s) => s.op)).toEqual(['launch-dir', 'write', 'move', 'policy', 'net', 'cdp-probe', 'proof', 'restart', 'proof', 'mark', 'expose']);
});

dbTest('restricted: a policy still not in force after the restart fails the create, never hands it out filter-only', async () => {
  reset();
  via = 'restore';
  proofExits = [4];
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
  expect(r.status).toBe(500);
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

// ── an existing restricted browser kept current (service.ts keepRestrictedCurrent) ───────────

/** A running restricted browser made by this control plane (recorded at this generation), the steps reset. */
async function restrictedBrowser(): Promise<string> {
  reset();
  const r = await call('POST', '/v1/browsers', { cdp_access: 'restricted' });
  expect(r.status).toBe(201);
  steps.length = 0;
  return r.body.id;
}
const record = async (id: string) => (await pg`SELECT restricted_cdp_version AS v, restricted_upgrade_failures AS f FROM browsers WHERE id = ${id}`)[0] as { v: number | null; f: number };
/** The record, the failures counted and how long ago the last one was (null: none). */
const setRecord = (id: string, v: number | null, f = 0, agoMs: number | null = f ? 0 : null) =>
  pg`UPDATE browsers SET restricted_cdp_version = ${v}, restricted_upgrade_failures = ${f},
       restricted_upgrade_failed_at = ${agoMs === null ? null : new Date(Date.now() - agoMs)} WHERE id = ${id}`;
const exposed = async (id: string) => (await pg`SELECT s.exposed_ports FROM sandboxes s JOIN browsers b ON b.sandbox_id = s.id WHERE b.id = ${id}`)[0].exposed_ports;
const setState = (id: string, state: string) => pg`UPDATE sandboxes SET state = ${state} WHERE id = (SELECT sandbox_id FROM browsers WHERE id = ${id})`;

dbTest('restricted: a running guest an older control plane set up is upgraded under its lock before a CDP URL is handed out', async () => {
  const id = await restrictedBrowser();
  // Current: one look, nothing written.
  let r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, steps.map((s) => s.op)]).toEqual([200, ['cdp-probe', 'state']]);
  // Older (an upgrade path for either answer): the filter under a name of this upgrade's own, then
  // one exec under the guest's lock; recorded.
  for (const answer of [RESTRICTED_STATE.older, RESTRICTED_STATE.policyStale]) {
    await setRecord(id, null);
    steps.length = 0; stateExit = answer; stateGen = '0';
    r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
    expect([r.status, typeof r.body.cdp_url]).toEqual([200, 'string']);
    expect(steps.map((s) => s.op)).toEqual(['cdp-probe', 'state', 'write', 'upgrade']);
    const tmp = steps.find((s) => s.op === 'write')!;
    expect(tmp.path).toMatch(new RegExp(`^${CDP_FILTER_FILE.replace(/\./g, '\\.')}\\.[0-9A-Z]{26}\\.new$`));
    expect([tmp.body, steps.find((s) => s.op === 'upgrade')!.path]).toEqual([CDP_FILTER_JS, tmp.path]);
    expect(await record(id)).toEqual({ v: RESTRICTED_GENERATION, f: 0 });
  }
  // Another control plane, a newer one, got there first: under the lock the guest is current at its
  // generation, recorded as that (never lowered).
  await setRecord(id, null);
  steps.length = 0; stateExit = RESTRICTED_STATE.older; upgradeSays = `current ${RESTRICTED_GENERATION + 1}`;
  r = await call('POST', `/v1/browsers/${id}/cdp-url`, { rotate: true });
  expect([r.status, steps.map((s) => s.op)]).toEqual([200, ['state', 'write', 'upgrade', 'unexpose', 'expose']]);
  expect(await record(id)).toEqual({ v: RESTRICTED_GENERATION + 1, f: 0 });
  // A guest at a higher generation than this control plane's is current: nothing is done to it.
  steps.length = 0; stateExit = RESTRICTED_STATE.current; stateGen = String(RESTRICTED_GENERATION + 1);
  expect((await call('POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(200);
  expect(steps.map((s) => s.op)).toEqual(['cdp-probe', 'state']);
});

dbTest('restricted: a failed upgrade revokes every URL, restarts the guest\'s CDP proxy and answers 503 to retry; three in a row answer 409, recreate', async () => {
  const id = await restrictedBrowser();
  await setRecord(id, null);
  stateExit = RESTRICTED_STATE.older; stateGen = '0'; upgradeExit = 35;
  for (const [n, status, code] of [[1, 503, 'browser_not_ready'], [2, 503, 'browser_not_ready'], [3, 409, 'browser_cdp_restrict_stale']] as const) {
    steps.length = 0;
    const r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
    expect([n, r.status, r.body.code, r.body.cdp_url]).toEqual([n, status, code, undefined]);
    expect(r.body.error).toContain(status === 503 ? 'its proof exited 5' : 'Create a new browser');
    // The proxy restarted too: no WebSocket stays open through the older filter (review of #4063).
    expect(steps.map((s) => s.op)).toEqual(['cdp-probe', 'state', 'write', 'upgrade', 'unexpose', 'kill-proxy']);
    expect([await record(id), await exposed(id)]).toEqual([{ v: null, f: n }, []]);
  }
  // Given up on: refused at once, the guest not asked again, its port kept unexposed.
  steps.length = 0;
  const r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, r.body.code, steps.map((s) => s.op)]).toEqual([409, 'browser_cdp_restrict_stale', ['cdp-probe', 'unexpose']]);
  // A guest that does not answer the check is not handed out either.
  const other = await restrictedBrowser();
  stateExit = 255;
  expect((await call('POST', `/v1/browsers/${other}/cdp-url`, {})).body.code).toBe('browser_not_ready');
  // One that recovers: recorded, the count cleared.
  stateExit = RESTRICTED_STATE.older; upgradeExit = 0;
  await setRecord(other, null, 2);
  expect((await call('POST', `/v1/browsers/${other}/cdp-url`, {})).status).toBe(200);
  expect(await record(other)).toEqual({ v: RESTRICTED_GENERATION, f: 0 });
});

dbTest('restricted: a paused browser recorded current gets its URL without a resume; one recorded stale is refused, its URLs revoked, until its resume upgrades it', async () => {
  const id = await restrictedBrowser();
  await setState(id, 'stopped');
  // Current: minted as it is, nothing resumed (no compute billed for a URL nobody uses yet).
  let r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, steps.map((s) => s.op)]).toEqual([200, []]);
  // Stale: not resumed either; refused, and every URL revoked.
  await setRecord(id, null);
  r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, r.body.code, steps.map((s) => s.op)]).toEqual([409, 'browser_not_running', ['unexpose']]);
  expect(r.body.error).toContain('resume it');
  // Its resume: URLs revoked before the box wakes, then the upgrade, then a URL.
  steps.length = 0; stateExit = RESTRICTED_STATE.older; stateGen = '0';
  r = await call('POST', `/v1/browsers/${id}/resume`);
  expect([r.status, typeof r.body.cdp_url]).toEqual([200, 'string']);
  expect(steps.map((s) => s.op)).toEqual(['unexpose', 'resume', 'cdp-probe', 'state', 'write', 'upgrade', 'expose']);
  expect(await record(id)).toEqual({ v: RESTRICTED_GENERATION, f: 0 });
  // Full access: neither a mint nor a resume asks the guest about restricted CDP.
  reset();
  const full = await call('POST', '/v1/browsers', {});
  steps.length = 0;
  expect((await call('POST', `/v1/browsers/${full.body.id}/cdp-url`, {})).status).toBe(200);
  expect(steps.some((s) => ['state', 'upgrade', 'unexpose', 'resume'].includes(s.op))).toBe(false);
});

dbTest('restricted: the operator\'s revoke after a deploy: a dry run counts; acting unexposes every stale browser and restarts the running ones\' CDP proxy', async () => {
  const { revokeStaleRestricted } = await import('./service');
  const admin = { role: 'admin', orgId: org, apiKeyId: null } as any;
  const [running, paused, current] = [await restrictedBrowser(), await restrictedBrowser(), await restrictedBrowser()];
  reset();
  const full = (await call('POST', '/v1/browsers', {})).body.id;
  await setRecord(running, null); await setRecord(paused, 1); await setState(paused, 'stopped');
  steps.length = 0;
  // Only this test's org counts here; other tests' stale browsers may exist too.
  const mine = async (dry: boolean) => {
    const r = await revokeStaleRestricted(admin, dry);
    return { ...r, failed: r.failed.filter((f) => [running, paused, current, full].some((b) => f.startsWith(b))) };
  };
  const dry = await mine(true);
  expect(dry.dry_run).toBe(true);
  expect(dry.stale).toBeGreaterThanOrEqual(2);
  expect(steps).toEqual([]);
  const done = await mine(false);
  expect(done.failed).toEqual([]);
  const ops = steps.map((s) => s.op);
  expect(ops.filter((o) => o === 'unexpose').length).toBeGreaterThanOrEqual(2);
  expect(ops.filter((o) => o === 'kill-proxy').length).toBeGreaterThanOrEqual(1);
  expect([await exposed(running), await exposed(paused), await exposed(current), await exposed(full)]).toEqual([[], [], [3000], [3000]]);
});

dbTest('restricted: a lock wait or an exec that never answers is not counted; an hour after the last failure the count starts over', async () => {
  const id = await restrictedBrowser();
  await setRecord(id, null);
  stateExit = RESTRICTED_STATE.older; stateGen = '0';
  // Another upgrade held the guest too long (exit 20), three times: 503 each time, nothing counted.
  upgradeExit = 20;
  for (let i = 0; i < 3; i++) {
    steps.length = 0;
    const r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
    expect([r.status, r.body.code]).toEqual([503, 'browser_not_ready']);
    expect(r.body.error).toContain('another upgrade held the guest too long');
    // The proxy restart is asked for, and left to the upgrade that holds the guest (its own exit restarts it).
    expect(steps.map((s) => s.op).slice(-2)).toEqual(['unexpose', 'kill-proxy']);
  }
  expect(await record(id)).toEqual({ v: null, f: 0 });
  // The exec never answers: not counted either, and its temporary filter is removed.
  upgradeExit = 0; upgradeThrows = true; steps.length = 0;
  let r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, r.body.code]).toEqual([503, 'browser_not_ready']);
  // Whatever the guest got to, the connections open through the older filter close: the proxy restarts.
  expect(steps.map((s) => s.op).slice(-2)).toEqual(['unexpose', 'kill-proxy']);
  const tmp = steps.find((s) => s.op === 'write')!.path;
  expect(steps.filter((s) => s.op === 'delete').map((s) => s.path)).toEqual([tmp]);
  expect(await record(id)).toEqual({ v: null, f: 0 });
  // Three counted failures over an hour ago: tried again rather than refused, and counted from 1.
  upgradeThrows = false; upgradeExit = 35;
  await setRecord(id, null, 3, 2 * 3600_000);
  steps.length = 0;
  r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, steps.map((s) => s.op).includes('upgrade')]).toEqual([503, true]);
  expect(await record(id)).toEqual({ v: null, f: 1 });
  // Within the hour, three answer 409 at once.
  await setRecord(id, null, 3, 60_000);
  steps.length = 0;
  r = await call('POST', `/v1/browsers/${id}/cdp-url`, {});
  expect([r.status, r.body.code, steps.map((s) => s.op).includes('upgrade')]).toEqual([409, 'browser_cdp_restrict_stale', false]);
});

dbTest('restricted: a resume whose upgrade fails tells the caller the browser runs and to ask for a CDP URL, not to resume again', async () => {
  const id = await restrictedBrowser();
  await setRecord(id, null);
  await setState(id, 'stopped');
  stateExit = RESTRICTED_STATE.older; stateGen = '0'; upgradeExit = 35;
  const r = await call('POST', `/v1/browsers/${id}/resume`);
  expect([r.status, r.body.code]).toEqual([503, 'browser_not_ready']);
  expect(r.body.error).toContain('the browser resumed and is running');
  expect(r.body.error).toContain('POST /v1/browsers/{id}/cdp-url');
  expect(r.body.error).toContain('do not resume it again');
  // As told: the CDP URL, once the upgrade goes through.
  upgradeExit = 0;
  expect((await call('POST', `/v1/browsers/${id}/cdp-url`, {})).status).toBe(200);
});

dbTest('restricted: the operator\'s sweep leaves a guest an upgrade holds to that upgrade', async () => {
  const { revokeStaleRestricted } = await import('./service');
  const id = await restrictedBrowser();
  await setRecord(id, null);
  sweepExit = 75;
  const r = await revokeStaleRestricted({ role: 'admin', orgId: org, apiKeyId: null } as any, false);
  expect(r.failed.filter((f) => f.startsWith(id))).toEqual([]);
  expect(r.proxies_upgrading).toBeGreaterThanOrEqual(1);
  expect(await exposed(id)).toEqual([]);
});

// Camouflage wave 3 (browsers.camo_wave3, image.ts CAMO_ENV): off by default, so a create's env and
// its drawn machine are what they were; the org's camoWave3 grant puts PT_BROWSER_CAMO=3 in the env
// (every start and resume of the box keeps it) and draws the wave-3 machine.
dbTest('camouflage wave 3: off by default; an org grant puts it in the create\'s env with the wave-3 draw', async () => {
  const fpOf = (env: Record<string, string>) => JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString('utf8'));
  reset();
  expect((await call('POST', '/v1/browsers', {})).status).toBe(201);
  expect(creates[0].envVars[CAMO_ENV]).toBeUndefined();
  expect('jsHeapSizeLimit' in fpOf(creates[0].envVars)).toBe(false);
  const before = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...before, [org]: { camoWave3: true } }, 'restrictedCdp.int.test');
  await loadConfig();
  try {
    reset();
    expect((await call('POST', '/v1/browsers', {})).status).toBe(201);
    expect(creates[0].envVars[CAMO_ENV]).toBe('3');
    const fp = fpOf(creates[0].envVars);
    expect([fp.hardwareConcurrency, typeof fp.jsHeapSizeLimit, typeof fp.webgl.params]).toEqual([4, 'number', 'object']);
  } finally {
    await setConfig(K.ORG_OVERRIDES, before, 'restrictedCdp.int.test');
    await loadConfig();
  }
});

// Camouflage wave 4 (browsers.camo_wave4): off by default; the org's camoWave4 grant puts
// PT_BROWSER_CAMO=4 in the env with wave 3's draw (wave 4 includes wave 3, whatever camoWave3 says);
// camoWave4 false with camoWave3 true is wave 3.
dbTest('camouflage wave 4: an org grant puts PT_BROWSER_CAMO=4 in the create\'s env with the wave-3 draw; false leaves wave 3 to its own grant', async () => {
  const fpOf = (env: Record<string, string>) => JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString('utf8'));
  const before = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  try {
    for (const [grant, want] of [[{ camoWave4: true }, '4'], [{ camoWave4: true, camoWave3: false }, '4'], [{ camoWave4: false, camoWave3: true }, '3'], [{ camoWave4: false }, undefined]] as const) {
      await setConfig(K.ORG_OVERRIDES, { ...before, [org]: grant }, 'restrictedCdp.int.test');
      await loadConfig();
      reset();
      expect((await call('POST', '/v1/browsers', {})).status).toBe(201);
      expect([grant, creates[0].envVars[CAMO_ENV]]).toEqual([grant, want]);
      const fp = fpOf(creates[0].envVars);
      expect([grant, typeof fp.jsHeapSizeLimit]).toEqual([grant, want ? 'number' : 'undefined']);
    }
  } finally {
    await setConfig(K.ORG_OVERRIDES, before, 'restrictedCdp.int.test');
    await loadConfig();
  }
});

// #4124's lane (2026-12-06): every real fill failed at its own last read ("browser not found": the
// pooled row was left out like a caller's read), so no create was ever served from a pool. A fill
// is made here through the whole create path, as the keeper makes it.
dbTest('a warm-pool fill finishes, a full one and a restricted one: pooled, ready, never exposed, no caller sees it', async () => {
  const { fillPoolBrowser } = await import('./service');
  for (const bucket of [{ kind: 'headless' as const, country: null }, { kind: 'headless' as const, country: null, restricted: true }]) {
    reset();
    via = 'restore';
    const id = await fillPoolBrowser(org, bucket);
    const [row] = await pg`SELECT pool_key, deleted_at, failed_at, ready_at, chromium_answered_at, cdp_access FROM browsers WHERE id = ${id}`;
    expect(row.pool_key).toBeTruthy();
    expect([row.deleted_at, row.failed_at]).toEqual([null, null]);
    expect(row.ready_at).toBeTruthy();
    expect(row.chromium_answered_at).toBeTruthy();
    expect(row.cdp_access).toBe(bucket.restricted ? 'restricted' : 'full');
    // Never exposed: its claim exposes it and mints its first URL.
    expect(creates[0].expose).toBeUndefined();
    expect(steps.some((s) => s.op === 'expose')).toBe(false);
    if (bucket.restricted) expect(steps.map((s) => s.op)).toContain('proof');
    expect((await call('GET', `/v1/browsers/${id}`)).status).toBe(404);
    // Its events and recordings answer as for any id the org has no browser of (re-check G2).
    expect(await (await import('./events')).browserVisible({ orgId: org, apiKeyId: null, role: 'org' } as any, id)).toBe(false);
    expect((await call('GET', `/v1/browsers/${id}/recordings`)).status).toBe(404);
  }
});

// Re-check G1: a fill's create path never marks Chromium answered. Only fillPoolBrowser does, once that
// path has returned, so the claim (which takes only an answered fill) never gets one still being made.
dbTest('a warm-pool fill is claimable only once its create path has returned', async () => {
  const { createBrowser } = await import('./service');
  reset();
  via = 'cold-boot';
  const out = await createBrowser({ orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' } as any,
    { headful: false, idle_timeout_minutes: 0, pool: { kind: 'headless' } } as any, null);
  const [row] = await pg`SELECT pool_key, ready_at, chromium_answered_at FROM browsers WHERE id = ${String(out.body.id)}`;
  expect(row.pool_key).toBeTruthy();
  expect(row.ready_at).toBeTruthy();
  expect(row.chromium_answered_at).toBeNull();
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${String(out.body.id)}`;
});

// Lane 2026-12-07 (1fa9ae80b's gate): a plain claim 1.2 s after its fill's restore navigated to example.com
// and got net::ERR_NAME_NOT_RESOLVED. A fill now marks its browser claimable only once Chromium's own
// resolver has answered a name (image.ts poolNameProbeCmd); one that never does is retired.
dbTest('a fill proves its browser resolves a name before it is claimable; one that never does is retired, never handed out', async () => {
  const { fillPoolBrowser } = await import('./service');
  const { __setConfigValueForTest } = await import('../config');
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  try {
    await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
    // Resolves: probed after Chromium answers, then claimable.
    reset();
    via = 'restore';
    const ok = await fillPoolBrowser(org, { kind: 'headless', country: null });
    const ops = steps.map((x) => x.op);
    expect(ops).toContain('name-probe');
    expect(ops.lastIndexOf('cdp-probe')).toBeLessThan(ops.indexOf('name-probe'));
    expect(steps.find((x) => x.op === 'name-probe')!.body).toBe('https://example.com/');
    expect((await pg`SELECT chromium_answered_at FROM browsers WHERE id = ${ok}`)[0].chromium_answered_at).not.toBeNull();
    await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${ok}`;
    // Never resolves: the fill fails, the browser is retired (deleted, never marked answered), nothing to claim.
    reset();
    via = 'restore';
    nameProbeExit = 7;
    await expect(fillPoolBrowser(org, { kind: 'headless', country: null })).rejects.toThrow('resolved no name (exit 7)');
    const [bad] = await pg`SELECT id, pool_key, chromium_answered_at, deleted_at, last_error FROM browsers WHERE org_id = ${org} AND pool_key IS NOT NULL ORDER BY created_at DESC LIMIT 1`;
    expect(bad.chromium_answered_at).toBeNull();
    expect(bad.deleted_at).not.toBeNull();
    expect(bad.last_error).toContain('resolved no name');
    nameProbeExit = 0;
    reset();
    const cold = await call('POST', '/v1/browsers', {});
    expect(cold.status).toBe(201);
    expect(cold.body.id).not.toBe(bad.id);
    await call('DELETE', `/v1/browsers/${cold.body.id}`);
  } finally {
    nameProbeExit = 0;
    for (const k of [K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  }
});

// The lane check's own path: the org's pool on, a fill made as the keeper makes it, then a plain create
// of the org is served from it (the fill's sandbox, made before the create), and a second is not.
dbTest('a plain create claims the browser a real fill pooled', async () => {
  const { fillPoolBrowser } = await import('./service');
  const { __setConfigValueForTest } = await import('../config');
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  try {
    await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND pool_key IS NOT NULL`;
    reset();
    via = 'restore';
    const id = await fillPoolBrowser(org, { kind: 'headless', country: null });
    const [{ sandbox_id: pooledSbx }] = await pg`SELECT sandbox_id FROM browsers WHERE id = ${id}`;
    const r = await call('POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    expect(r.body.id).toBe(id);
    expect(r.body.sandbox_id).toBe(pooledSbx);
    expect(r.body.cdp_url).toMatch(/^wss?:\/\//);
    expect((await pg`SELECT pool_key FROM browsers WHERE id = ${id}`)[0].pool_key).toBeNull();
    // The pool held one: the next create is a regular one.
    reset();
    const cold = await call('POST', '/v1/browsers', {});
    expect(cold.status).toBe(201);
    expect(cold.body.id).not.toBe(id);
  } finally {
    for (const k of [K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  }
});

// Dev 2026-12-06: every create with CAPTCHA settings or a fingerprint missed the pool. A create asking for
// the built-in CAPTCHA solving and the pool's own platform now claims a pooled browser; the claim writes the
// solving with the claim and installs its agent before the hand-out, as a cold create does.
async function withPool(run: (pooled: { id: string; sandboxId: string; fill: Array<{ op: string; path?: string; body?: string }> }) => Promise<void>) {
  const { fillPoolBrowser } = await import('./service');
  const { __setConfigValueForTest } = await import('../config');
  const env = { key: process.env.PT_CAPTCHA_SOLVER_KEY, url: process.env.PT_CAPTCHA_SOLVER_URL };
  process.env.PT_CAPTCHA_SOLVER_KEY = 'test-key-not-real';
  process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid';
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true, captchaSolving: true } });
  __setConfigValueForTest(K.CAPTCHA_SOLVING_ENABLED, true);
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  try {
    // The tests above leave the org's sandboxes running: the claim checks the org's resource pool, so
    // start from an org that holds none.
    await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
    reset();
    via = 'restore';
    const id = await fillPoolBrowser(org, { kind: 'headless', country: null });
    const [{ sandbox_id: sandboxId }] = await pg`SELECT sandbox_id FROM browsers WHERE id = ${id}`;
    // Billing went through the fill's hand-out; as a pooled sandbox it is never sampled.
    expect((await pg`SELECT held FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`)[0]?.held ?? null).toBeNull();
    const fill = steps.slice();
    steps.length = 0;
    await run({ id, sandboxId, fill });
  } finally {
    for (const k of [K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.CAPTCHA_SOLVING_ENABLED, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
    if (env.key === undefined) delete process.env.PT_CAPTCHA_SOLVER_KEY; else process.env.PT_CAPTCHA_SOLVER_KEY = env.key;
    if (env.url === undefined) delete process.env.PT_CAPTCHA_SOLVER_URL; else process.env.PT_CAPTCHA_SOLVER_URL = env.url;
    captchaGate = null; captchaExit = 0; captchaIdleExit = 0; captchaClaimExit = 0;
  }
}
// A pooled browser records no events (events.ts browserVisible): the claim's are its first.
const eventsOf = async (id: string) => (await pg`SELECT type FROM browser_events WHERE browser_id = ${id} ORDER BY seq`).map((e: any) => e.type);

dbTest('a create with captcha settings and the pool\'s platform claims a pooled browser, its CAPTCHA agent started at the claim', async () => {
  await withPool(async ({ id, sandboxId, fill }) => {
    // The fill put the agent in place idle (preinstallCaptchaAgent): its file, never a config or a token.
    expect(fill.some((x) => x.op === 'captcha-idle')).toBe(true);
    expect(fill.some((x) => x.op === 'state-write' && x.path === `${CAPTCHA_AGENT_FILE}.new`)).toBe(true);
    expect(fill.some((x) => x.path?.startsWith(CAPTCHA_CONFIG))).toBe(false);
    const t = Date.now();
    const r = await call('POST', '/v1/browsers', { captcha: { solve: 'auto' }, fingerprint: { platform: 'linux' } });
    expect(r.status).toBe(201);
    expect([r.body.id, r.body.sandbox_id]).toEqual([id, sandboxId]);
    const [row] = await pg`SELECT pool_key, captcha, captcha_token_hash, ready_at FROM browsers WHERE id = ${id}`;
    expect(row.pool_key).toBeNull();
    expect(row.captcha).toMatchObject({ solve: 'auto' });
    expect(row.captcha_token_hash).toMatch(/^[0-9a-f]{64}$/);
    // At the claim only the config went in, with a token that names this browser and a nonce the agent's
    // start line names (image.ts captchaAgentClaimCmd): no agent file, no install.
    const config = steps.find((x) => x.op === 'state-write' && x.path === `${CAPTCHA_CONFIG}.new`);
    expect(config).toBeTruthy();
    expect(JSON.parse(config!.body!).token).toMatch(new RegExp(`^ptc_${id}_`));
    expect(JSON.parse(config!.body!).mode).toBe('auto');
    const nonce = JSON.parse(config!.body!).nonce;
    expect(nonce).toMatch(/^[\w-]{1,64}$/);
    expect(steps.find((x) => x.op === 'captcha-claim')?.body).toContain(`= '${nonce}'`);
    expect(steps.some((x) => x.op === 'captcha-install' || x.path === `${CAPTCHA_AGENT_FILE}.new`)).toBe(false);
    // Ready and billed from the agent's proof on, as a cold create from its ready mark.
    const [w] = await pg`SELECT held, billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
    expect(w.held).toBeNull();
    expect(new Date(w.billed_through).getTime()).toBeGreaterThanOrEqual(new Date(row.ready_at).getTime() - 1);
    expect(new Date(row.ready_at).getTime()).toBeGreaterThanOrEqual(t);
    expect(await eventsOf(id)).toEqual(['browser.created', 'browser.ready']);
  });
});

// Review of #4209: the claim marked the browser ready and billed it before its agent was proven, so an agent
// that failed left it running and billed (failAndClean refuses a ready browser), a retry with its key got it,
// and the install was billed. Now as a cold create: unready and held till the proof.
dbTest('a claim whose CAPTCHA agent cannot start fails the create: the browser deleted, browser.failed sent, nothing billed', async () => {
  await withPool(async ({ id, sandboxId }) => {
    captchaClaimExit = 4;
    const r = await call('POST', '/v1/browsers', { captcha: { solve: 'auto' } }, { 'idempotency-key': `cap-fail-${Date.now()}` });
    expect([r.status, r.body.code]).toEqual([500, 'browser_captcha_failed']);
    const [row] = await pg`SELECT pool_key, ready_at, failed_at, deleted_at FROM browsers WHERE id = ${id}`;
    expect(row.pool_key).toBeNull();
    expect(row.ready_at).toBeNull();
    expect(row.failed_at).not.toBeNull();
    expect(row.deleted_at).not.toBeNull();
    const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sandboxId}`;
    expect(sbx.deleted_at).not.toBeNull();
    // Never ready: created, then failed, as a cold create whose agent did not start.
    expect(await eventsOf(id)).toEqual(['browser.created', 'browser.failed']);
    // Nothing of the claim billed: the hold the claim set was never lifted, and the delete forfeited to its end.
    const [w] = await pg`SELECT held, billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
    expect(w.held).toBe(true);
    expect(new Date(w.billed_through).getTime()).toBeGreaterThanOrEqual(new Date(row.failed_at).getTime() - 1);
  });
});

dbTest('a retry with the same Idempotency-Key while the claimed browser\'s agent goes in answers 409 in_progress, then the browser', async () => {
  await withPool(async ({ id, sandboxId }) => {
    let open!: () => void;
    captchaGate = new Promise<void>((r) => { open = r; });
    const key = `cap-retry-${Date.now()}`;
    const first = call('POST', '/v1/browsers', { captcha: { solve: 'auto' } }, { 'idempotency-key': key });
    for (let i = 0; i < 200 && !steps.some((x) => x.op === 'captcha-claim'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(steps.some((x) => x.op === 'captcha-claim')).toBe(true);
    // Mid-install: not handed out, never billed, and the same key is a create still running.
    const [mid] = await pg`SELECT ready_at FROM browsers WHERE id = ${id}`;
    expect(mid.ready_at).toBeNull();
    expect((await pg`SELECT held FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`)[0].held).toBe(true);
    const again = await call('POST', '/v1/browsers', { captcha: { solve: 'auto' } }, { 'idempotency-key': key });
    expect([again.status, again.body.code]).toEqual([409, 'in_progress']);
    open();
    const r = await first;
    expect([r.status, r.body.id]).toEqual([201, id]);
    // Once proven, the same key replays the browser.
    const replay = await call('POST', '/v1/browsers', { captcha: { solve: 'auto' } }, { 'idempotency-key': key });
    expect([replay.status, replay.body.id]).toEqual([200, id]);
  });
});

// A viewport: the claim sizes the running browser's windows (image.ts claimViewportCmd, proven by
// guest/cdp-proxy-refit.test.ts) when the pooled browser's own screen holds the window; else, or when
// that cannot be applied, the regular path.
const pooledScreen = async (id: string) => {
  const [{ fingerprint: m }] = await pg`SELECT fingerprint FROM browsers WHERE id = ${id}`;
  return fingerprintFor(m.seed ?? id, { platform: m.platform });
};

dbTest('a create with a viewport the pooled browser\'s screen holds claims it, its windows sized before the hand-out', async () => {
  await withPool(async ({ id, sandboxId }) => {
    const vp = { width: 800, height: 400 };
    expect(viewportFitsScreen(await pooledScreen(id), vp)).toBe(true);
    const t = Date.now();
    const r = await call('POST', '/v1/browsers', { viewport: vp });
    expect([r.status, r.body.id, r.body.sandbox_id]).toEqual([201, id, sandboxId]);
    const sizing = steps.filter((x) => x.op === 'claim-viewport');
    expect(sizing.length).toBe(1);
    // The window the viewport needs: the viewport and the headless frame.
    expect(sizing[0].body).toContain(`--window-size=${vp.width},${vp.height + HEADLESS_FRAME_HEIGHT}\\n`);
    const [row] = await pg`SELECT pool_key, viewport, ready_at FROM browsers WHERE id = ${id}`;
    expect([row.pool_key, row.viewport]).toEqual([null, vp]);
    expect(new Date(row.ready_at).getTime()).toBeGreaterThanOrEqual(t);
    // Billed from the hand-out, after the sizing.
    const [w] = await pg`SELECT held, billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
    expect(w.held).toBeNull();
    expect(new Date(w.billed_through).getTime()).toBeGreaterThanOrEqual(new Date(row.ready_at).getTime() - 1);
    expect(await eventsOf(id)).toEqual(['browser.created', 'browser.ready']);
    const read = await call('GET', `/v1/browsers/${id}`);
    expect(read.body.viewport).toEqual(vp);
  });
});

dbTest('a viewport the pooled browser\'s screen does not hold is the regular path; the pooled browser stays pooled', async () => {
  await withPool(async ({ id }) => {
    const fp = await pooledScreen(id);
    // The largest viewport there is; a screen that holds even that (a 2560x1440 draw) leaves nothing to refuse.
    const vp = { width: 1920, height: 1080 };
    if (viewportFitsScreen(fp, vp)) return;
    const r = await call('POST', '/v1/browsers', { viewport: vp });
    expect(r.status).toBe(201);
    expect(r.body.id).not.toBe(id);
    expect(steps.some((x) => x.op === 'claim-viewport')).toBe(false);
    expect((await pg`SELECT pool_key FROM browsers WHERE id = ${id}`)[0].pool_key).not.toBeNull();
    await call('DELETE', `/v1/browsers/${r.body.id}`);
  });
});

dbTest('a viewport the claimed browser cannot take: that browser goes, unbilled, and the create takes the regular path with its key', async () => {
  await withPool(async ({ id, sandboxId }) => {
    viewportExit = 8;
    const key = `vp-fail-${Date.now()}`;
    const r = await call('POST', '/v1/browsers', { viewport: { width: 800, height: 400 } }, { 'idempotency-key': key });
    expect(r.status).toBe(201);
    expect(r.body.id).not.toBe(id);
    const [claimed] = await pg`SELECT ready_at, failed_at, deleted_at, idempotency_key FROM browsers WHERE id = ${id}`;
    expect(claimed.ready_at).toBeNull();
    expect(claimed.failed_at).not.toBeNull();
    expect(claimed.deleted_at).not.toBeNull();
    expect(claimed.idempotency_key).toBeNull();
    expect((await pg`SELECT held FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`)[0].held).toBe(true);
    // Its caller never got its id: none of its events went out (an org's webhooks would see a browser nobody was given).
    expect(await eventsOf(id)).toEqual([]);
    // The key now names the regular path's browser.
    const again = await call('POST', '/v1/browsers', { viewport: { width: 800, height: 400 } }, { 'idempotency-key': key });
    expect([again.status, again.body.id]).toEqual([200, r.body.id]);
    await call('DELETE', `/v1/browsers/${r.body.id}`);
  });
});

// A pooled browser whose agent is not idle there (a fill of the org before it could solve CAPTCHAs, or one
// whose agent did not idle): the claim finds none (exit 5) and installs it as at a create.
dbTest('a claim with captcha settings on a pooled browser with no idle agent installs the agent the regular way', async () => {
  await withPool(async ({ id }) => {
    captchaClaimExit = 5;
    const r = await call('POST', '/v1/browsers', { captcha: { solve: 'auto' } });
    expect([r.status, r.body.id]).toEqual([201, id]);
    expect(steps.map((x) => x.op).filter((o) => o.startsWith('captcha'))).toEqual(['captcha-claim', 'captcha-install']);
    // Written beside its place and moved in by the install (never half-written where an agent reads it).
    const config = steps.find((x) => x.op === 'state-write' && x.path === `${CAPTCHA_CONFIG}.new`);
    expect(JSON.parse(config!.body!).token).toMatch(new RegExp(`^ptc_${id}_`));
    expect(steps.some((x) => x.op === 'state-write' && x.path === CAPTCHA_CONFIG)).toBe(false);
    expect(await eventsOf(id)).toEqual(['browser.created', 'browser.ready']);
  });
});

dbTest('an org without CAPTCHA solving gets no agent in its pooled browsers', async () => {
  const { fillPoolBrowser } = await import('./service');
  const { __setConfigValueForTest } = await import('../config');
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  try {
    await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
    await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${org} AND deleted_at IS NULL`;
    reset();
    via = 'restore';
    await fillPoolBrowser(org, { kind: 'headless', country: null });
    expect(steps.some((x) => x.op === 'captcha-idle' || x.path === `${CAPTCHA_AGENT_FILE}.new`)).toBe(false);
  } finally {
    for (const k of [K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED]) __setConfigValueForTest(k, undefined);
  }
});

// A fill whose agent does not idle is still a pooled browser (a claim installs the agent then).
dbTest('a fill whose CAPTCHA agent does not idle still pools the browser', async () => {
  captchaIdleExit = 4;
  try {
    await withPool(async ({ id, fill }) => {
      expect(fill.some((x) => x.op === 'captcha-idle')).toBe(true);
      expect((await pg`SELECT pool_key, chromium_answered_at FROM browsers WHERE id = ${id}`)[0].chromium_answered_at).not.toBeNull();
    });
  } finally { captchaIdleExit = 0; }
});

// A per-org browser size (config.ts browserVcpuFor, image.ts browserSpec): an org granted browserVcpu 4
// gets 4 vCPU, 4 GiB browsers, on their own template once it is built (its capture is taken at that size,
// so a create restores it), and on the kind's template at that size until then (a cold boot).
dbTest('an org with 4 vCPU browsers: its own template at 4 vCPU and 4 GiB once built, the kind\'s at that size while it builds', async () => {
  const { __setConfigValueForTest } = await import('../config');
  const sized = browserSpec('headless', 4).template;
  const sizedId = await makeTemplate(pg);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserVcpu: 4, maxCpu: 4, maxRamMb: 4096 } });
    // Building: the kind's own template serves it, at 4 vCPU and 4 GiB.
    await pg`UPDATE templates SET name = ${sized}, org_id = NULL, state = 'building' WHERE id = ${sizedId}`;
    reset();
    const a = await call('POST', '/v1/browsers', {});
    expect(a.status).toBe(201);
    expect([creates.at(-1).template, creates.at(-1).cpu, creates.at(-1).ram_mb]).toEqual([templateId, 4, 4096]);
    // Ready: its own.
    await pg`UPDATE templates SET state = 'ready' WHERE id = ${sizedId}`;
    reset();
    const b = await call('POST', '/v1/browsers', {});
    expect(b.status).toBe(201);
    expect([creates.at(-1).template, creates.at(-1).cpu, creates.at(-1).ram_mb, creates.at(-1).disk_gb]).toEqual([sizedId, 4, 4096, 10]);
    // On its own template a browser is the current recipe's: fingerprinted, as on the default one.
    expect(Object.keys(creates.at(-1).envVars ?? {})).toContain('PT_BROWSER_UA');
    // Every other org: 2 vCPU, 2 GiB, on the default template, as before.
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    reset();
    const c = await call('POST', '/v1/browsers', {});
    expect(c.status).toBe(201);
    expect([creates.at(-1).template, creates.at(-1).cpu, creates.at(-1).ram_mb]).toEqual([templateId, 2, 2048]);
    for (const x of [a, b, c]) await call('DELETE', `/v1/browsers/${x.body.id}`);
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    await pg`UPDATE templates SET state = 'failed', name = ${'gone-' + sizedId} WHERE id = ${sizedId}`;
  }
});
