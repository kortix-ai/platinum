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
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { BROWSER_SANDBOX, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, HEADFUL_SANDBOX, HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_BUILD, browserSpec, envFor } from '../browsers/image';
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
// A template the faked create answers 404 template_not_found for (it went between a lookup and the create).
let goneTemplate: string | null = null;
// While set, the faked create answers what a region still copying the template answers (sandboxes.ts residency).
let notResident = false;
// A create that lands its sandbox without the port-3000 exposure, so the create's last step
// (minting the CDP URL) fails after Chromium answered.
let unexposed = false;
// The sandbox route refuses a delete (a host that does not answer): a failed create's cleanup fails.
let sandboxDeleteRefused = false;
// The sandbox route makes the sandbox, then answers 503 with no id (its database connection lost after the commit).
let errorAfterCreate = false;
let templateId = '';
// Templates a test made besides templateId, removed once their sandboxes are.
const moreTemplates: string[] = [];
// What the in-guest CDP probe answers, and how often it was asked; whether a restored guest's
// CDP proxy listens, and how often that was asked.
let cdpUp = true;
let resumeState = 'running';
let probes = 0;
let listening = true;
let switchesSeen = true;   // whether the running Chromium carries a quick managed proxy's switches
let listens = 0;
// Each listening check's script (image.ts proxyListeningCmd), and a gate every proxy probe waits on.
const listenCmds: string[] = [];
let probeGate: Promise<void> | null = null;
// The exit hold's files in each guest (image.ts EXIT_HOLD_FILE, EXIT_RELEASED_FILE, EXIT_REFUSED_FILE),
// and how many release execs to fail before one lands.
type ExitFiles = { hold: boolean; released: boolean; refused: string | null };
const guestFiles = new Map<string, ExitFiles>();
const filesOf = (sid: string): ExitFiles => { let f = guestFiles.get(sid); if (!f) { f = { hold: false, released: false, refused: null }; guestFiles.set(sid, f); } return f; };
let releaseFailures = 0;
// How many sandbox DELETEs to refuse (500) before one lands.
let deleteFailures = 0;
// While set, every sandbox DELETE waits for it: an instant release's sandbox still going.
let deleteGate: Promise<void> | null = null;
// Guests whose exit-state query does not answer, and a hook run when one is asked (a race to stage).
const silentGuests = new Set<string>();
let onExitState: ((sid: string) => Promise<void>) | null = null;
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
    if (method === 'POST' && path === '/' && notResident) {
      return { status: 409, body: { error: `template ${body.template} is being copied to region 'us-east' — retry shortly`, code: 'template_not_resident',
        template: body.template, region: 'us-east', state: 'replicating', retry_after_s: 15, hint: 'retry the same request; the copy runs on its own' } };
    }
    if (method === 'POST' && path === '/' && goneTemplate && body.template === goneTemplate) {
      return { status: 404, body: { error: 'template not found', code: 'template_not_found', template: body.template } };
    }
    if (method === 'POST' && path === '/') {
      const { browser_id: _callerTag, browser_profile_id: _callerProfile, ...callerMeta } = body.metadata ?? {};
      // As the real create: the service's billing hold goes on the watermark, not the metadata (billingHold.ts).
      const { browserBillingHeld: held, ...serviceMeta } = service ?? {};
      const metadata = { ...callerMeta, ...serviceMeta };
      if (duringCreate) { const f = duringCreate; duringCreate = null; await f(metadata.browser_id); }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: bootState });
      await pg`UPDATE sandboxes SET exposed_ports = ${unexposed ? pg.json([]) : pg.json([3000])},
                 metadata = ${pg.json(unexposed ? metadata : { ...metadata, exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      if (held === true) await pg`UPDATE sandbox_billing_watermark SET held = true WHERE sandbox_id = ${id}`;
      lastSandbox = id;
      if (errorAfterCreate) return { status: 503, body: { error: 'database connection reset, retry', code: 'unavailable' } };
      // A create whose hold saw the box running exposes the port and says so.
      return { status: 201, body: { id, state: bootState, via, ...(bootState === 'running' ? { exposed: [{ port: 3000, public: false }] } : {}) } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    // A resume lands the sandbox in `resumeState` (failed-start: its machine did not come back).
    if (method === 'POST' && path.endsWith('/resume')) {
      await pg`UPDATE sandboxes SET state = ${resumeState} WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: resumeState } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      if (deleteGate) await deleteGate;
      if (deleteFailures > 0) { deleteFailures--; return { status: 500, body: { error: 'host unreachable', code: 'internal_error' } }; }
      if (sandboxDeleteRefused) return { status: 500, body: { error: 'the host did not answer', code: 'internal_error' } };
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
let loadExit: number | undefined;   // overrides the load's exit code (3: Chromium never answered)
// What the in-guest proxy check answers: the exit-IP lookup through the proxy.
let proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
// What a managed proxy's second check answers (proxy.ts EXIT_CHECK_URL): any probe of another URL than the lookups.
let exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
// What the second lookup answers (proxy.ts GEO_FALLBACK_URL), asked when the first names no country.
let fallbackAnswer = '{"ok":true,"status":200,"body":null}';
// The lookup's answer for each exit of a sandbox's session: [k] once the sandbox was moved to its
// k-th next exit (sandboxes.metadata.residentialSession, browsers/exitSession.ts). Null: proxyAnswer.
let exitBySession: string[] | null = null;
// What a managed proxy's DNS-over-HTTPS resolvers answer through the exit (proxy.ts DOH_PROBE_URLS).
let dohAnswer = '{"ok":true,"status":200,"body":null}';
const isDoh = (url?: string) => !!url && url.includes('/dns-query?dns=');
const guestCalls: { op: string; sandboxId: string; argv?: string[]; path?: string; body?: string; mode?: number }[] = [];
// Whether the in-guest request signer says it intercepts (web_bot_auth creates wait for it).
let wbaReady = true;
// Whether the guest's CDP proxy says it loaded the CAPTCHA solver (solve_captchas creates prove it).
let solverLoads = true;
// The exit code the guest's ad-hosts write answers (browsers/proxy.ts adHostsCmd).
let adsExit = 0;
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
      return { ok: true, exit_code: loadExit ?? (loadAnswer.includes('"ok":true') ? 0 : 1), stdout: loadAnswer + '\n' };
    }
    // The proxy check through the in-guest forwarder (browsers/proxy.ts applyProxy).
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) {
      const url = /'([^']+)'$/.exec(cmd[2])?.[1];
      guestCalls.push({ op: 'proxy-probe', sandboxId, argv: cmd, path: url });
      if (probeGate) await probeGate;
      // The exit follows the session number on the sandbox's row, as the host's grant does.
      const n = exitBySession ? Number((await pg`SELECT metadata->>'residentialSession' AS n FROM sandboxes WHERE id = ${sandboxId}`)[0]?.n ?? 0) : 0;
      const answer = url === GEO_LOOKUP_URL ? (exitBySession ? exitBySession[Math.min(n, exitBySession.length - 1)] : proxyAnswer)
        : url === GEO_FALLBACK_URL ? fallbackAnswer : isDoh(url) ? dohAnswer : exitCheckAnswer;
      return { ok: true, exit_code: answer.includes('"ok":true') ? 0 : 1, stdout: answer + '\n' };
    }
    // The residential bytes saver's ad and tracker hosts (browsers/proxy.ts adHostsCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('pt-saver-ads')) { guestCalls.push({ op: 'ads-hosts', sandboxId, argv: cmd }); return { ok: true, exit_code: adsExit, stdout: '448\n' }; }
    // A managed proxy's DNS-over-HTTPS policy (image.ts writeDohPolicyCmd).
    if (cmd[0] === 'sh' && cmd[3] === 'doh-policy') { guestCalls.push({ op: 'doh-policy', sandboxId, argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    // The solver put in place and proven loaded by the CDP proxy (image.ts captchaSolverInstallCmd).
    if (cmd[0] === 'sh' && cmd[2]?.includes('the CAPTCHA solver is loaded')) {
      guestCalls.push({ op: 'solver-prove', sandboxId, argv: cmd });
      return { ok: true, exit_code: solverLoads ? 0 : 4, stdout: '' };
    }
    // The exit hold after an early answer (image.ts exitReleaseCmd, exitRefuseCmd, exitStateCmd).
    if (cmd[0] === 'sh' && /exit-(hold|released|refused)/.test(cmd[2] ?? '') && !cmd[2]?.includes('/proc/net/tcp')) {
      const f = filesOf(sandboxId);
      if (cmd[2].startsWith('rm -f ')) {
        guestCalls.push({ op: 'drop', sandboxId, argv: cmd });
        if (releaseFailures > 0) { releaseFailures--; return { ok: true, exit_code: 1, stdout: '' }; }
        f.hold = false;
        return { ok: true, exit_code: 0, stdout: '' };
      }
      if (cmd[2].startsWith('[ ! -e')) {
        guestCalls.push({ op: 'release', sandboxId, argv: cmd });
        if (releaseFailures > 0) { releaseFailures--; return { ok: true, exit_code: 1, stdout: '' }; }
        if (f.hold) { f.hold = false; f.released = true; }
        return { ok: true, exit_code: 0, stdout: '' };
      }
      if (cmd[2].includes('exit-refused.new')) { guestCalls.push({ op: 'refuse', sandboxId, argv: cmd }); f.refused = cmd[4]; return { ok: true, exit_code: 0, stdout: '' }; }
      guestCalls.push({ op: 'exit-state', sandboxId, argv: cmd });
      if (silentGuests.has(sandboxId)) throw new Error('guest did not answer');
      if (onExitState) await onExitState(sandboxId);
      return { ok: true, exit_code: 0, stdout: `${f.refused ? 'refused' : f.hold ? 'held' : f.released ? 'released' : 'none'}\n` };
    }
    // The proxy's other guest steps: wait for the forwarder, hand its config to nobody, restart Chromium.
    if (cmd[0] === 'sh' && /pt-browser-launch|chromium\*/.test(cmd[2] ?? '') && !cmd[2]?.includes('/proc/net/tcp')) { guestCalls.push({ op: 'sh', sandboxId, argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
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
      listenCmds.push(cmd[2]);
      if (cmd[2].includes('exit-hold.new')) guestFiles.set(sandboxId, { hold: true, released: false, refused: null });
      return { ok: true, exit_code: listening ? 0 : 1, stdout: '' };
    }
    probes++;
    // The CDP probe goes through the guest's CDP proxy, which holds every client while the hold is in.
    if (guestFiles.get(sandboxId)?.hold) return { ok: true, exit_code: 1, stdout: '' };
    return cdpUp
      ? { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' }
      : { ok: true, exit_code: 1, stdout: '' };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array, mode?: number) => {
    guestCalls.push({ op: 'write', sandboxId, path, body: new TextDecoder().decode(body), mode });
  },
  deletePath: async (sandboxId: string, path: string) => { guestCalls.push({ op: 'delete', sandboxId, path }); return { ok: true }; },
}));
// A move to the next exit pushes the sandbox's policy to its host again (browsers/exitSession.ts):
// the host's side is faked here, the session number on the row is real.
const pushes: string[] = [];
let pushOk = true;
const realSecrets = await import('./secrets');
mock.module('./secrets', () => ({
  ...realSecrets,
  pushEffectivePolicy: async (sandboxId: string) => { pushes.push(sandboxId); return pushOk; },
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
const { EARLY_CHECK, LOST_RELEASE_GRACE_MS, STRANDED, drainBrowserFinishes, reapStrandedStarts, resetStrandedLeft, retryLostReleases, retryStrandedCleanups } = await import('../browsers/service');
const { flushAudit } = await import('../audit');
const { GEO_LOOKUP_URL, GEO_FALLBACK_URL, EXIT_CHECK_URL, DOH_PROBE_URLS } = await import('../browsers/proxy');
const { writeDohPolicyCmd } = await import('../browsers/image');
const { profileExitStateKey } = await import('../browsers/exitSession');
const { targetOf } = await import('../residentialTargeting');
const { K, loadConfig, resetConfig, setConfig } = await import('../config');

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
// A create whose client goes away: the request carries an AbortController's signal, as the
// server's request signal is aborted when its client disconnects.
const createLeft = async (orgId: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}) => {
  const res = await appAs(orgId).request('/v1/browsers', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
  });
  return { status: res.status, body: await res.json() as any };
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

dbTest('browsers that read like a person\'s: PT_BROWSER_HUMAN only for an org granted them (override, else flags.browser_human_like), in the sum', async () => {
  await setFlag(true);
  bootState = 'running';
  const overrides = (v: unknown) => setConfig(K.ORG_OVERRIDES, v, 'browsers.int.test');
  const humanOf = async (name: string) => {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', { name });
    expect(r.status).toBe(201);
    const env = calls[0].body.envVars;
    const { PT_BROWSER_SUM: _sum, ...rest } = env;
    expect(withEnvSum(rest).PT_BROWSER_SUM).toBe(env.PT_BROWSER_SUM);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return env.PT_BROWSER_HUMAN;
  };
  try {
    // Default: off.
    expect(await humanOf('human-default')).toBeUndefined();
    // The org's grant.
    await overrides({ [orgA]: { browserHumanLike: true } }); await loadConfig();
    expect(await humanOf('human-granted')).toBe('1');
    // The global flag, and an org switched off under it.
    await setConfig(K.BROWSER_HUMAN_LIKE, true, 'browsers.int.test');
    await overrides({ [orgA]: { browserHumanLike: false } }); await loadConfig();
    expect(await humanOf('human-refused')).toBeUndefined();
    await overrides({}); await loadConfig();
    expect(await humanOf('human-flag')).toBe('1');
  } finally {
    await setConfig(K.BROWSER_HUMAN_LIKE, false, 'browsers.int.test');
    await overrides({}); await loadConfig();
  }
});

dbTest('browser action speed: PT_BROWSER_ACTION_SPEED only for an org granted it (override, else flags.browser_action_speed), in the sum', async () => {
  await setFlag(true);
  bootState = 'running';
  const overrides = (v: unknown) => setConfig(K.ORG_OVERRIDES, v, 'browsers.int.test');
  const speedOf = async (name: string, body: Record<string, unknown> = {}) => {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', { name, ...body });
    expect(r.status).toBe(201);
    const env = calls[0].body.envVars;
    const { PT_BROWSER_SUM: _sum, ...rest } = env;
    expect(withEnvSum(rest).PT_BROWSER_SUM).toBe(env.PT_BROWSER_SUM);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return env.PT_BROWSER_ACTION_SPEED;
  };
  try {
    // Default: off.
    expect(await speedOf('speed-default')).toBeUndefined();
    // The org's grant, a restricted browser's too (its filter reads the same env through the proxy).
    await overrides({ [orgA]: { browserActionSpeed: true } }); await loadConfig();
    expect(await speedOf('speed-granted')).toBe('1');
    expect(await speedOf('speed-granted-restricted', { cdp_access: 'restricted' })).toBe('1');
    // The global flag, and an org switched off under it.
    await setConfig(K.BROWSER_ACTION_SPEED, true, 'browsers.int.test');
    await overrides({ [orgA]: { browserActionSpeed: false } }); await loadConfig();
    expect(await speedOf('speed-refused')).toBeUndefined();
    await overrides({}); await loadConfig();
    expect(await speedOf('speed-flag')).toBe('1');
  } finally {
    await setConfig(K.BROWSER_ACTION_SPEED, false, 'browsers.int.test');
    await overrides({}); await loadConfig();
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
    // answers, and no CDP probe runs in the guest beside the Chromium that is starting.
    via = 'restore'; cdpUp = false; probes = 0; listens = 0;
    const warm = await call(orgA, 'POST', '/v1/browsers', { name: 'warm' });
    expect(warm.status).toBe(201);
    expect(warm.body.status).toBe('running');
    expect(warm.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    expect(listens).toBe(1);
    await Bun.sleep(50);
    expect(probes).toBe(0);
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

// The mark a read's probe (or a resume) writes once Chromium answers. A restored create runs no
// probe of its own (service.ts initialize), so it never writes it.
const answeredAt = async (id: string) =>
  (await pg`SELECT chromium_answered_at FROM browsers WHERE id = ${id}`)[0]?.chromium_answered_at ?? null;

dbTest('a restored browser whose Chromium has not answered yet reads starting and mints a CDP URL; once it answered, a dead one is unresponsive', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // Handed out before Chromium answers, and Chromium is still coming up: nothing restarted.
    via = 'restore'; cdpUp = false;
    const idem = `warm-starting-${Date.now()}`;
    const create = async () => {
      const res = await appAs(orgA).request('/v1/browsers', {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': idem }, body: JSON.stringify({ name: 'warm-starting' }),
      });
      return { status: res.status, body: await res.json() as any };
    };
    const made = await create();
    expect(made.status).toBe(201);
    expect(made.body.status).toBe('running');
    const id = made.body.id;
    await Bun.sleep(50);   // no probe runs at create
    expect(await answeredAt(id)).toBeNull();

    const early = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(early.status).toBe(200);
    expect(early.body.status).toBe('starting');
    expect(early.body.last_error).toBeNull();
    // The guest's proxy holds the client until Chromium answers, so the URL is minted now.
    const mint = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(mint.status).toBe(200);
    expect(mint.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    // The same create again is the made browser with a URL, not "still running".
    const again = await create();
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(id);
    expect(again.body.status).toBe('starting');
    expect(again.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    // A list never asks the guest: it shows the browser running.
    const listed = await call(orgA, 'GET', '/v1/browsers?limit=200');
    expect(listed.body.rows.find((r: any) => r.id === id).status).toBe('running');

    // Chromium answers once: the read marks it.
    cdpUp = true;
    const up = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(up.body.status).toBe('running');
    expect(await answeredAt(id)).not.toBeNull();

    // From then on, a Chromium that stops answering is unresponsive, as before.
    cdpUp = false;
    const down = await call(orgA, 'GET', `/v1/browsers/${id}`);
    expect(down.body.status).toBe('unresponsive');
    expect(down.body.last_error).toContain('Chromium is not answering');
    const refused = await call(orgA, 'POST', `/v1/browsers/${id}/cdp-url`, {});
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('browser_not_ready');
    await call(orgA, 'DELETE', `/v1/browsers/${id}`);
  } finally { via = 'cold-boot'; cdpUp = true; }
}, 20_000);

dbTest('a restored browser: the create marks nothing, a read whose probe gets an answer marks Chromium answered, and a Chromium silent past the create\'s wait is unresponsive', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    // No CDP probe runs beside a restored browser's starting Chromium, so the create marks nothing,
    // even with Chromium up.
    via = 'restore'; cdpUp = true; probes = 0;
    const answered = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-answered' });
    expect(answered.status).toBe(201);
    await Bun.sleep(50);
    expect(probes).toBe(0);
    expect(await answeredAt(answered.body.id)).toBeNull();
    // A read asks the guest, and its answer marks Chromium answered: a later silence is a dead
    // Chromium, not a starting one.
    const up = await call(orgA, 'GET', `/v1/browsers/${answered.body.id}`);
    expect(up.body.status).toBe('running');
    expect(await answeredAt(answered.body.id)).not.toBeNull();
    cdpUp = false;
    const dead = await call(orgA, 'GET', `/v1/browsers/${answered.body.id}`);
    expect(dead.body.status).toBe('unresponsive');

    // Never answered, but handed out longer ago than a create waits for Chromium: unresponsive.
    const silent = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-silent' });
    expect(silent.status).toBe(201);
    await Bun.sleep(50);
    expect(await answeredAt(silent.body.id)).toBeNull();
    await pg`UPDATE browsers SET ready_at = now() - interval '91 seconds' WHERE id = ${silent.body.id}`;
    const stuck = await call(orgA, 'GET', `/v1/browsers/${silent.body.id}`);
    expect(stuck.body.status).toBe('unresponsive');
    expect((await call(orgA, 'POST', `/v1/browsers/${silent.body.id}/cdp-url`, {})).status).toBe(503);
    for (const b of [answered, silent]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; }
}, 20_000);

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
    // The exit was checked before the create answered (the lookup, and the DNS-over-HTTPS resolvers
    // beside it); Chromium was neither waited for nor restarted, and its policy was left as the
    // supervisor wrote it from the env.
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && isDoh(g.path)).map((g) => g.path)).toStrictEqual(DOH_PROBE_URLS);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_DOH).toBe('1');
    expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(false);
    expect(guestCalls.filter((g) => g.op === 'switch-check').length).toBe(1);
    // A guest whose env never arrived (a restore's best-effort env write): Chromium runs without the
    // switches, so they go in the old way, a launch file and a restart, with the DNS-over-HTTPS
    // policy written before it.
    guestCalls.length = 0; switchesSeen = false;
    const bare = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-bare', proxy: { type: 'managed', country: 'de' } });
    expect(bare.status).toBe(201);
    expect(guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'))?.body).toContain('--disable-quic');
    const doh = guestCalls.findIndex((g) => g.op === 'doh-policy');
    const restart = guestCalls.findIndex((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''));
    expect(doh).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(doh);
    expect(guestCalls[doh].argv!.slice(3)).toEqual(writeDohPolicyCmd().slice(3));
    switchesSeen = true;
    await call(orgA, 'DELETE', `/v1/browsers/${bare.body.id}`);
    // A dead exit (no lookup, no resolver, no exit check) still fails the restored create, and
    // nothing is left behind.
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; fallbackAnswer = '{"ok":false,"error":"timeout"}'; dohAnswer = '{"ok":false,"error":"timeout"}';
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-dead', proxy: { type: 'managed', country: 'de' } });
    expect([dead.status, dead.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    // Its failed row would be another file's "the failed browser": this test removes its own.
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'warm-dead'`;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true; switchesSeen = true;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    dohAnswer = '{"ok":true,"status":200,"body":null}';
  }
}, 20_000);

// The exit hold in a guest after the answer (image.ts exitReleaseCmd, exitRefuseCmd).
const holdReleased = (sid: string) => guestFiles.get(sid)?.released === true && guestFiles.get(sid)?.hold === false;
const holdRefused = (sid: string) => guestFiles.get(sid)?.refused ?? null;
// Dropped (a hold never confirmed): gone, and never recorded as a release.
const holdDropped = (sid: string) => guestFiles.get(sid)?.hold === false && guestFiles.get(sid)?.released === false;
const eventually = async (f: () => boolean | Promise<boolean>, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(20); } return f(); };

dbTest('browsers.answer_at_restore: a restored managed create answers before its exit check, its CDP held until the check releases it; a dead exit refuses the held clients and fails the browser', async () => {
  await setFlag(true);
  await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, true, 'browsers.int.test'); await loadConfig();
  bootState = 'running';
  let open = () => {};
  try {
    via = 'restore'; cdpUp = false; listening = true; guestCalls.length = 0; listenCmds.length = 0;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.21","country":"DE","timezone":"Europe/Berlin"}}';
    probeGate = new Promise((r) => { open = r; });
    // The lookup is held open: a create that waits for its exit check does not answer in 5 s.
    const pending = call(orgA, 'POST', '/v1/browsers', { name: 'early', proxy: { type: 'managed', country: 'de' } });
    const early = await Promise.race([pending, Bun.sleep(5000).then(() => null)]);
    if (!early) { open(); await pending.then((x) => call(orgA, 'DELETE', `/v1/browsers/${x.body.id}`)).catch(() => {}); }
    expect(early).not.toBeNull();
    const r = early!;
    expect(r.status).toBe(201);
    // Answered while the exit lookup is still out: starting, a CDP URL, no exit yet.
    expect(r.body.status).toBe('starting');
    expect(r.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    expect(r.body.proxy.exit_ip).toBeNull();
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
    // The hold went in with the one listening check, before the answer, and is still in.
    expect(listenCmds.length).toBe(1);
    expect(listenCmds[0]).toContain(': >/var/lib/pt-browser-launch/exit-hold.new');
    expect(listenCmds[0].indexOf('exit-hold')).toBeLessThan(listenCmds[0].indexOf('/proc/net/tcp'));
    const sid = r.body.sandbox_id;
    expect(holdReleased(sid)).toBe(false);
    // The lookup answers: Chromium's switches are checked, the hold is released, the browser is ready.
    open();
    expect(await eventually(() => holdReleased(sid))).toBe(true);
    const order = guestCalls.filter((g) => g.sandboxId === sid).map((g) => g.op);
    expect(order.slice(-3)).toStrictEqual(['proxy-probe', 'switch-check', 'release']);
    cdpUp = true;
    const got = await call(orgA, 'GET', `/v1/browsers/${r.body.id}`);
    expect(got.body.status).toBe('running');
    expect(got.body.proxy.exit_ip).toBe('198.51.100.21');
    expect(got.body.started_in_ms).toBeGreaterThanOrEqual(0);
    cdpUp = false;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);

    // A dead exit: the create has answered, so the held clients are refused with the check's code,
    // and the browser fails and loses its sandbox, as a failed create does.
    guestCalls.length = 0;
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; fallbackAnswer = '{"ok":false,"error":"timeout"}';
    probeGate = new Promise((r) => { open = r; });
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'early-dead', proxy: { type: 'managed', country: 'de' } });
    expect([dead.status, dead.body.status]).toEqual([201, 'starting']);
    open(); probeGate = null;
    const deadSid = dead.body.sandbox_id;
    expect(await eventually(() => holdRefused(deadSid) === 'proxy_exit_unreachable')).toBe(true);
    expect(holdReleased(deadSid)).toBe(false);
    expect(await eventually(async () => (await pg`SELECT state FROM sandboxes WHERE id = ${deadSid}`)[0]?.state === 'deleted')).toBe(true);
    const failed = await call(orgA, 'GET', `/v1/browsers/${dead.body.id}`);
    expect(failed.body.status).toBe('failed');
    expect(failed.body.last_error).toContain('residential exit carries no connection');
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'early-dead'`;

    // A check that fails before the answer is built: the create's own error, with the check's code.
    guestCalls.length = 0;
    const deadFast = await call(orgA, 'POST', '/v1/browsers', { name: 'early-dead-fast', proxy: { type: 'managed', country: 'de' } });
    if (deadFast.status === 201) {
      // The answer won the race: the check fails after it, as above.
      expect(await eventually(() => holdRefused(deadFast.body.sandbox_id) === 'proxy_exit_unreachable')).toBe(true);
    } else {
      expect([deadFast.status, deadFast.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    }
    await eventually(async () => (await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${orgA} AND name = 'early-dead-fast' AND failed_at IS NOT NULL`)[0].n === 1);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'early-dead-fast'`;

    // A proxy that does not listen in time: the hold asked for is let go and the create checks its
    // exit before it answers, as with the flag off.
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.22","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    listening = false; cdpUp = true; guestCalls.length = 0;
    const slow = await call(orgA, 'POST', '/v1/browsers', { name: 'early-slow', proxy: { type: 'managed', country: 'de' } });
    expect([slow.status, slow.body.status, slow.body.proxy.exit_ip]).toEqual([201, 'running', '198.51.100.22']);
    expect(holdDropped(slow.body.sandbox_id)).toBe(true);
    await call(orgA, 'DELETE', `/v1/browsers/${slow.body.id}`);

    // Off: the create waits for its check and holds nothing.
    await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, false, 'browsers.int.test'); await loadConfig();
    listening = true; cdpUp = false; listenCmds.length = 0; guestCalls.length = 0;
    const off = await call(orgA, 'POST', '/v1/browsers', { name: 'early-off', proxy: { type: 'managed', country: 'de' } });
    expect([off.status, off.body.status, off.body.proxy.exit_ip]).toEqual([201, 'running', '198.51.100.22']);
    expect(listenCmds[0]).not.toContain('exit-hold');
    expect(guestCalls.some((g) => ['release', 'refuse', 'exit-state'].includes(g.op))).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${off.body.id}`);
  } finally {
    open(); probeGate = null;
    via = 'cold-boot'; cdpUp = true; listening = true; switchesSeen = true;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}'; fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, false, 'browsers.int.test'); await loadConfig();
    // Never another test's "failed browser", whatever this one stopped at.
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name LIKE 'early%'`;
  }
}, 30_000);

// Turned on for one test, with the restored managed path and fresh guest state; off after.
async function earlyOn() {
  await setFlag(true);
  await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, true, 'browsers.int.test'); await loadConfig();
  bootState = 'running'; via = 'restore'; cdpUp = false; listening = true; switchesSeen = true;
  guestCalls.length = 0; listenCmds.length = 0; releaseFailures = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.31","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}'; fallbackAnswer = '{"ok":true,"status":200,"body":null}';
}
async function earlyOff() {
  probeGate = null; releaseFailures = 0; deleteFailures = 0; EARLY_CHECK.capMs = 25_000;
  STRANDED.batch = 50; STRANDED.cleanupTries = 5; resetStrandedLeft();
  via = 'cold-boot'; cdpUp = true; listening = true; switchesSeen = true;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}'; fallbackAnswer = '{"ok":true,"status":200,"body":null}';
  await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, false, 'browsers.int.test'); await loadConfig();
  await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name LIKE 'hard-%'`;
}
const managedDe = (name: string) => call(orgA, 'POST', '/v1/browsers', { name, proxy: { type: 'managed', country: 'de' } });
const failedRow = async (id: string) => (await pg`SELECT failed_at, ready_at FROM browsers WHERE id = ${id}`)[0];

dbTest('answer_at_restore: a shutdown waits for a check still running after its answer', async () => {
  await earlyOn();
  let open = () => {};
  try {
    probeGate = new Promise((r) => { open = r; });
    const r = await managedDe('hard-drain');
    expect([r.status, r.body.status]).toEqual([201, 'starting']);
    const drained = drainBrowserFinishes(10_000).then((left) => ({ left }));
    expect(await Promise.race([drained, Bun.sleep(300).then(() => 'still waiting')])).toBe('still waiting');
    open();
    expect(await drained).toEqual({ left: 0 });
    expect(holdReleased(r.body.sandbox_id)).toBe(true);
  } finally { open(); await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: the check after the answer is capped below the clients\' hold, and refuses them with proxy_exit_unreachable', async () => {
  await earlyOn();
  let open = () => {};
  try {
    EARLY_CHECK.capMs = 300;
    probeGate = new Promise((r) => { open = r; });
    const t0 = Date.now();
    const r = await managedDe('hard-cap');
    expect([r.status, r.body.status]).toEqual([201, 'starting']);
    expect(await eventually(() => holdRefused(r.body.sandbox_id) === 'proxy_exit_unreachable', 3000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await eventually(async () => !!(await failedRow(r.body.id))?.failed_at, 3000)).toBe(true);
    expect(holdReleased(r.body.sandbox_id)).toBe(false);
  } finally { open(); await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: once the check passed, a release exec that fails is retried, never a failed browser', async () => {
  await earlyOn();
  try {
    releaseFailures = 2;
    const r = await managedDe('hard-release');
    expect(r.status).toBe(201);
    expect(await eventually(() => holdReleased(r.body.sandbox_id), 8000)).toBe(true);
    expect(guestCalls.filter((g) => g.sandboxId === r.body.sandbox_id && g.op === 'release').length).toBe(3);
    expect(await eventually(async () => !!(await failedRow(r.body.id))?.ready_at, 3000)).toBe(true);
    expect((await failedRow(r.body.id)).failed_at).toBeNull();
  } finally { await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: a proxy that does not listen in time: the hold is dropped (never recorded as released) before anything probes through it, even when the first drop fails', async () => {
  await earlyOn();
  try {
    listening = false; cdpUp = true; releaseFailures = 1;
    const r = await managedDe('hard-fallback');
    expect([r.status, r.body.status, r.body.proxy.exit_ip]).toEqual([201, 'running', '198.51.100.31']);
    const sid = r.body.sandbox_id;
    expect(holdDropped(sid)).toBe(true);
    // Two drops (the first failed), and no release.
    const ops = guestCalls.filter((g) => g.sandboxId === sid).map((g) => g.op);
    expect(ops.filter((o) => o === 'drop').length).toBe(2);
    expect(ops).not.toContain('release');
    // Had its control plane died before the ready mark, the reaper would not take it for a passed check.
    await pg`UPDATE browsers SET ready_at = NULL, created_at = now() - interval '16 minutes' WHERE id = ${r.body.id}`;
    const out = await reapStrandedStarts();
    expect(out.ready).not.toContain(r.body.id);
    expect(out.failed).toContain(r.body.id);
  } finally { await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: the before-answer and after-answer paths make the same exit-step calls', async () => {
  const exitOps = (sid: string) => guestCalls.filter((g) => g.sandboxId === sid && ['proxy-probe', 'switch-check', 'write', 'delete'].includes(g.op))
    .map((g) => `${g.op}:${g.path ?? ''}`);
  await earlyOn();
  try {
    const on = await managedDe('hard-same-on');
    expect(await eventually(() => holdReleased(on.body.sandbox_id))).toBe(true);
    await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, false, 'browsers.int.test'); await loadConfig();
    const off = await managedDe('hard-same-off');
    expect(off.body.status).toBe('running');
    expect(exitOps(on.body.sandbox_id).length).toBeGreaterThan(0);
    expect(exitOps(on.body.sandbox_id)).toStrictEqual(exitOps(off.body.sandbox_id));
    // And with a dead exit, the same calls before failing.
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; fallbackAnswer = '{"ok":false,"error":"timeout"}';
    const offDead = await managedDe('hard-same-off-dead');
    expect([offDead.status, offDead.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    const offSid = (await pg`SELECT sandbox_id FROM browsers WHERE org_id = ${orgA} AND name = 'hard-same-off-dead'`)[0].sandbox_id;
    await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, true, 'browsers.int.test'); await loadConfig();
    let open = () => {};
    probeGate = new Promise((r) => { open = r; });
    const onDead = await managedDe('hard-same-on-dead');
    open(); probeGate = null;
    expect(await eventually(() => holdRefused(onDead.body.sandbox_id) === 'proxy_exit_unreachable')).toBe(true);
    expect(exitOps(onDead.body.sandbox_id)).toStrictEqual(exitOps(offSid));
  } finally { await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: a CDP URL is minted for a starting browser only while its guest holds clients', async () => {
  await earlyOn();
  let open = () => {};
  try {
    probeGate = new Promise((r) => { open = r; });
    const r = await managedDe('hard-mint');
    expect(r.body.status).toBe('starting');
    const minted = await call(orgA, 'POST', `/v1/browsers/${r.body.id}/cdp-url`, {});
    expect(minted.status).toBe(200);
    expect(minted.body.cdp_url).toMatch(/^wss?:\/\/3000-.*\?t=.+/);
    // The same starting browser without a hold in its guest (a create still on its way): refused.
    filesOf(r.body.sandbox_id).hold = false;
    const refused = await call(orgA, 'POST', `/v1/browsers/${r.body.id}/cdp-url`, {});
    expect([refused.status, refused.body.code]).toEqual([409, 'browser_not_running']);
    filesOf(r.body.sandbox_id).hold = true;
  } finally { open(); await earlyOff(); }
}, 30_000);

dbTest('answer_at_restore: a late failure is audited as a failed browser.create', async () => {
  await earlyOn();
  let open = () => {};
  try {
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; fallbackAnswer = '{"ok":false,"error":"timeout"}';
    probeGate = new Promise((r) => { open = r; });
    const r = await managedDe('hard-audit');
    expect(r.status).toBe(201);
    open(); probeGate = null;
    expect(await eventually(() => holdRefused(r.body.sandbox_id) === 'proxy_exit_unreachable')).toBe(true);
    expect(await eventually(async () => {
      await flushAudit();
      const rows = await pg`SELECT status, metadata FROM audit_events WHERE org_id = ${orgA} AND resource_id = ${r.body.id} AND action = 'browser.create'`;
      return rows.some((x: any) => x.status === 'error' && x.metadata?.code === 'proxy_exit_unreachable');
    })).toBe(true);
  } finally { open(); await earlyOff(); }
}, 30_000);

dbTest('stranded starts: released or checked-but-held is made ready, unchecked held or never held is failed and deleted, a silent guest and a fresh start are left, a race is lost safely', async () => {
  await earlyOn();
  let open = () => {};
  try {
    // Released, then the control plane died before its ready mark.
    const released = await managedDe('hard-strand-released');
    expect(await eventually(() => holdReleased(released.body.sandbox_id))).toBe(true);
    await eventually(async () => !!(await failedRow(released.body.id))?.ready_at);
    // Checked (its exit recorded), but every release failed: still held.
    releaseFailures = 3;
    const checked = await managedDe('hard-strand-checked');
    expect(await eventually(() => guestCalls.filter((g) => g.sandboxId === checked.body.sandbox_id && g.op === 'release').length === 3, 8000)).toBe(true);
    expect(filesOf(checked.body.sandbox_id).hold).toBe(true);
    // Held: the control plane died during the check (no exit recorded).
    probeGate = new Promise((r) => { open = r; });
    const held = await managedDe('hard-strand-held');
    const silent = await managedDe('hard-strand-silent');
    const raced = await managedDe('hard-strand-raced');
    const fresh = await managedDe('hard-strand-fresh');
    // Never held (a create without the flag that died before its ready mark).
    await setConfig(K.BROWSERS_ANSWER_AT_RESTORE, false, 'browsers.int.test'); await loadConfig();
    probeGate = null;
    const plain = await managedDe('hard-strand-plain');
    expect(plain.body.status).toBe('running');
    const strand = [released, checked, held, silent, raced, plain];
    for (const b of strand) await pg`UPDATE browsers SET ready_at = NULL, created_at = now() - interval '16 minutes' WHERE id = ${b.body.id}`;
    expect((await pg`SELECT proxy->>'exit_ip' AS ip FROM browsers WHERE id = ${checked.body.id}`)[0].ip).toBe('198.51.100.31');
    expect((await pg`SELECT proxy->>'exit_ip' AS ip FROM browsers WHERE id = ${held.body.id}`)[0].ip).toBeNull();
    silentGuests.add(silent.body.sandbox_id);
    // The raced one becomes ready while the reaper reads its guest.
    onExitState = async (sid) => { if (sid === raced.body.sandbox_id) await pg`UPDATE browsers SET ready_at = now() WHERE id = ${raced.body.id}`; };
    await flushAudit();
    const out = await reapStrandedStarts();
    expect(out.ready.sort()).toEqual([released.body.id, checked.body.id].sort());
    expect(out.failed.sort()).toEqual([held.body.id, plain.body.id].sort());
    expect(out.skipped).toEqual([silent.body.id]);
    expect(holdReleased(checked.body.sandbox_id)).toBe(true);
    for (const b of [released, checked, raced]) {
      expect((await failedRow(b.body.id)).ready_at).not.toBeNull();
      expect((await failedRow(b.body.id)).failed_at).toBeNull();
      expect((await pg`SELECT state FROM sandboxes WHERE id = ${b.body.sandbox_id}`)[0].state).toBe('running');
    }
    for (const b of [held, plain]) {
      expect((await failedRow(b.body.id)).failed_at).not.toBeNull();
      expect((await pg`SELECT state FROM sandboxes WHERE id = ${b.body.sandbox_id}`)[0].state).toBe('deleted');
    }
    for (const b of [silent, fresh]) {
      expect((await failedRow(b.body.id)).failed_at).toBeNull();
      expect((await pg`SELECT state FROM sandboxes WHERE id = ${b.body.sandbox_id}`)[0].state).toBe('running');
    }
    // Audited only what it failed.
    await flushAudit();
    const ids = strand.map((b) => b.body.id);
    const audited = (await pg`SELECT resource_id FROM audit_events WHERE org_id = ${orgA} AND action = 'browser.create'
      AND status = 'error' AND metadata->>'stranded_start' = 'true' AND resource_id = ANY(${ids})`).map((x: any) => x.resource_id).sort();
    expect(audited).toEqual([held.body.id, plain.body.id].sort());
  } finally { open(); silentGuests.clear(); onExitState = null; await earlyOff(); }
}, 40_000);

const sbxState = async (sid: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${sid}`)[0].state;
const deletesOf = (sid: string) => calls.filter((c) => c.method === 'DELETE' && c.path === `/${sid}`).length;
// A stranded start is one past STARTING_STALE_MS (a create may run CREATE_DEADLINE_MS, 10 min, and its failure gets 5 more): 16 min is stale, 6 is a live create.
const stranded = async (b: { body: any }, minutesAgo: number) =>
  pg`UPDATE browsers SET ready_at = NULL, created_at = now() - make_interval(mins => ${minutesAgo}) WHERE id = ${b.body.id}`;

dbTest('stranded starts: oldest first, and one left for later does not take the batch from the ones behind it', async () => {
  await earlyOn();
  let open = () => {};
  try {
    STRANDED.batch = 1;
    probeGate = new Promise((r) => { open = r; });
    const older = await managedDe('hard-starve-silent');
    const newer = await managedDe('hard-starve-held');
    await stranded(older, 18); await stranded(newer, 16);
    silentGuests.add(older.body.sandbox_id);
    const first = await reapStrandedStarts();
    expect(first).toEqual({ ready: [], failed: [], skipped: [older.body.id] });
    const second = await reapStrandedStarts();
    expect(second.failed).toEqual([newer.body.id]);
    expect(await sbxState(newer.body.sandbox_id)).toBe('deleted');
    expect(await sbxState(older.body.sandbox_id)).toBe('running');
  } finally { open(); silentGuests.clear(); await earlyOff(); }
}, 30_000);

dbTest('a cleanup that did not land is retried on the next pass and audited once', async () => {
  await earlyOn();
  let open = () => {};
  try {
    // The stranded-start reaper fails a browser; its first delete is refused.
    probeGate = new Promise((r) => { open = r; });
    const reaped = await managedDe('hard-retry-reaped');
    await stranded(reaped, 16);
    deleteFailures = 1;
    expect((await reapStrandedStarts()).failed).toEqual([reaped.body.id]);
    expect(await sbxState(reaped.body.sandbox_id)).toBe('running');
    // Its own create's check (held open above) finishes before the next case starts.
    open(); probeGate = null;
    expect(await drainBrowserFinishes(5000)).toBe(0);
    // An early answer whose check fails; its delete is refused too.
    proxyAnswer = '{"ok":false,"error":"timeout"}'; exitCheckAnswer = '{"ok":false,"error":"timeout"}'; fallbackAnswer = '{"ok":false,"error":"timeout"}';
    probeGate = new Promise((r) => { open = r; });
    const late = await managedDe('hard-retry-late');
    deleteFailures = 1;
    open(); probeGate = null;
    expect(await eventually(async () => !!(await failedRow(late.body.id))?.failed_at)).toBe(true);
    expect(await eventually(() => deleteFailures === 0)).toBe(true);
    expect(await sbxState(late.body.sandbox_id)).toBe('running');
    // The next pass deletes both, and says so once each.
    const r = await retryStrandedCleanups();
    expect(r.cleaned.sort()).toEqual([reaped.body.id, late.body.id].sort());
    expect([await sbxState(reaped.body.sandbox_id), await sbxState(late.body.sandbox_id)]).toEqual(['deleted', 'deleted']);
    expect(await retryStrandedCleanups()).toEqual({ cleaned: [], gaveUp: [] });
    await flushAudit();
    const audits = await pg`SELECT resource_id, status FROM audit_events WHERE org_id = ${orgA} AND action = 'browser.delete'
      AND metadata->>'cleanup_retry' = 'true' AND resource_id = ANY(${[reaped.body.id, late.body.id]})`;
    expect(audits.map((a: any) => `${a.resource_id}:${a.status}`).sort())
      .toEqual([reaped.body.id, late.body.id].map((id) => `${id}:ok`).sort());
  } finally { open(); await earlyOff(); }
}, 30_000);

dbTest('a cleanup that never lands stops after its tries and audits that it gave up, once', async () => {
  await earlyOn();
  let open = () => {};
  try {
    STRANDED.cleanupTries = 3;
    probeGate = new Promise((r) => { open = r; });
    const never = await managedDe('hard-giveup');
    await stranded(never, 16);
    const sid = never.body.sandbox_id;
    deleteFailures = 1000;
    expect((await reapStrandedStarts()).failed).toEqual([never.body.id]);
    expect(deletesOf(sid)).toBe(1);
    const r1 = await retryStrandedCleanups();
    const r2 = await retryStrandedCleanups();
    const r3 = await retryStrandedCleanups();
    expect([r1.gaveUp, r2.gaveUp, r3.gaveUp]).toEqual([[], [never.body.id], []]);
    // 1 by the reaper + 2 retries = cleanupTries, then no more.
    expect(deletesOf(sid)).toBe(3);
    expect(await sbxState(sid)).toBe('running');
    await flushAudit();
    const audits = await pg`SELECT status FROM audit_events WHERE org_id = ${orgA} AND action = 'browser.delete'
      AND metadata->>'cleanup_retry' = 'true' AND resource_id = ${never.body.id}`;
    expect(audits.map((a: any) => a.status)).toEqual(['error']);
  } finally {
    open(); deleteFailures = 0;
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id IN (SELECT sandbox_id FROM browsers WHERE org_id = ${orgA} AND name = 'hard-giveup')`;
    await earlyOff();
  }
}, 30_000);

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
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('browser_init_failed');

  const created = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  const [row] = await pg`SELECT id, sandbox_id FROM browsers WHERE org_id = ${orgA} AND failed_at IS NOT NULL`;
  expect(row.sandbox_id).toBeTruthy();
  expect(created.service).toEqual({ browser_id: row.id, browserBillingHeld: true });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);

  const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
  expect(got.body.status).toBe('failed');
  expect(got.body.last_error).toContain('failed to start');
  // It never became ready: no start time.
  expect(got.body.started_in_ms).toBeNull();
}, 20_000);

// A failed create leaves nothing behind (docs/browsers-manage.md): its sandbox is deleted, and no list
// or total shows it, since its caller got an error and never its id. Browser Arena on Dev
// (2026-12-04) found 6 `failed` rows under its own tag after creates that had answered errors.
// A read by id still says failed and why.
dbTest('a failed create is not listed or counted, leaves no sandbox, and still reads failed by id', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; calls.length = 0;
  // A dead exit carries nothing through any probe: the lookup, the second lookup (proxy.ts
  // GEO_FALLBACK_URL, which an answering exit would reach) and the exit check.
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  fallbackAnswer = '{"ok":true,"status":0,"body":null}';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit-tagged', metadata: { run: 'failed-create' }, proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.code).toBe('proxy_exit_unreachable');
    const [row] = await pg`SELECT id, sandbox_id, failed_at, deleted_at FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit-tagged'`;
    expect(row.failed_at).toBeTruthy();
    expect(row.deleted_at).toBeTruthy();
    const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
    expect(sbx.deleted_at).toBeTruthy();
    const listed = await call(orgA, 'GET', '/v1/browsers?metadata[run]=failed-create');
    expect([listed.status, listed.body.total, listed.body.rows.length]).toEqual([200, 0, 0]);
    const all = await call(orgA, 'GET', '/v1/browsers?limit=200');
    expect(all.body.rows.map((b: any) => b.id)).not.toContain(row.id);
    const got = await call(orgA, 'GET', `/v1/browsers/${row.id}`);
    expect(got.body.status).toBe('failed');
    expect(got.body.last_error).toContain('residential exit carries no connection');
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
  }
}, 30_000);

// The create's last step fails after Chromium answered (here its CDP URL cannot be minted): it
// answered an error and left the browser running, with an id its caller never got.
dbTest('a create whose last step fails after Chromium answered cleans up like any failed create', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; calls.length = 0; unexposed = true;
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'mint-fails', metadata: { run: 'mint-fails' } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.code).toBeTruthy();
    const [row] = await pg`SELECT id, sandbox_id, ready_at, failed_at, deleted_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'mint-fails'`;
    expect(row.failed_at).toBeTruthy();
    expect(row.deleted_at).toBeTruthy();
    expect(String(row.last_error)).toContain('could not be exposed');
    const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
    expect(sbx.deleted_at).toBeTruthy();
    expect((await call(orgA, 'GET', '/v1/browsers?metadata[run]=mint-fails')).body.total).toBe(0);
  } finally { unexposed = false; }
}, 30_000);

// A cleanup the sandbox route refuses leaves the failed browser listed and undeleted, so its owner
// sees it and DELETE retries the cleanup; once that succeeds it is gone.
dbTest('a failed create whose cleanup is refused stays listed as failed until DELETE cleans it up', async () => {
  await setFlag(true);
  bootState = 'failed-start'; calls.length = 0; sandboxDeleteRefused = true;
  let id = '';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'cleanup-refused', metadata: { run: 'cleanup-refused' } });
    expect(r.body.code).toBe('browser_init_failed');
    const [row] = await pg`SELECT id, sandbox_id, failed_at, deleted_at FROM browsers WHERE org_id = ${orgA} AND name = 'cleanup-refused'`;
    id = row.id;
    expect([!!row.failed_at, row.deleted_at]).toEqual([true, null]);
    const listed = await call(orgA, 'GET', '/v1/browsers?metadata[run]=cleanup-refused');
    expect(listed.body.rows.map((b: any) => [b.id, b.status])).toEqual([[id, 'failed']]);
  } finally { sandboxDeleteRefused = false; bootState = 'running'; }
  expect((await call(orgA, 'DELETE', `/v1/browsers/${id}`)).status).toBe(200);
  expect((await call(orgA, 'GET', '/v1/browsers?metadata[run]=cleanup-refused')).body.total).toBe(0);
}, 30_000);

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

// A client that gives up on a create (Browser Arena's 90 s timeout, 2026-12-04) left the server to
// finish it: 5 browsers ran on that nobody held. A create without an Idempotency-Key stops when
// its request is aborted and deletes what it made.
dbTest('a create its client abandons, with no Idempotency-Key, stops and leaves nothing behind', async () => {
  await setFlag(true);
  bootState = 'running'; via = 'cold-boot'; cdpUp = false; calls.length = 0;
  const ac = new AbortController();
  const t0 = Date.now();
  const pending = createLeft(orgA, { name: 'abandoned', metadata: { run: 'abandoned' } }, ac.signal);
  let row: any;
  for (let i = 0; i < 100 && !row; i++) {
    [row] = await pg`SELECT id, sandbox_id FROM browsers WHERE org_id = ${orgA} AND name = 'abandoned' AND sandbox_id IS NOT NULL`;
    if (!row) await Bun.sleep(50);
  }
  expect(row).toBeDefined();
  ac.abort();
  await Bun.sleep(1000);
  cdpUp = true; // Chromium answers now: a create still going would hand the browser out
  try {
    const r = await pending;
    expect([r.status, r.body.code]).toEqual([499, 'client_closed_request']);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const [b] = await pg`SELECT ready_at, deleted_at, last_error FROM browsers WHERE id = ${row.id}`;
    expect(b.ready_at).toBeNull();
    expect(b.deleted_at).toBeTruthy();
    expect(String(b.last_error)).toContain('closed by its client');
    const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
    expect(sbx.deleted_at).toBeTruthy();
    expect((await call(orgA, 'GET', '/v1/browsers?metadata[run]=abandoned')).body.total).toBe(0);
    expect((await call(orgA, 'GET', `/v1/browsers/${row.id}`)).body.status).toBe('deleted');
  } finally { cdpUp = true; }
}, 30_000);

// Abandoned while its sandbox is still being made: the sweep at the abort finds none yet, and the
// create removes the one it then gets.
dbTest('a create abandoned while its sandbox is being made removes that sandbox once it exists', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; calls.length = 0;
  const ac = new AbortController();
  duringCreate = async () => { ac.abort(); await Bun.sleep(200); };
  const r = await createLeft(orgA, { name: 'abandoned-early' }, ac.signal);
  expect([r.status, r.body.code]).toEqual([499, 'client_closed_request']);
  const [b] = await pg`SELECT id, deleted_at FROM browsers WHERE org_id = ${orgA} AND name = 'abandoned-early'`;
  expect(b.deleted_at).toBeTruthy();
  const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${lastSandbox}`;
  expect(sbx.deleted_at).toBeTruthy();
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${lastSandbox}`)).toBe(true);
}, 30_000);

// A create with an Idempotency-Key is the caller saying it will come back: it keeps going when the
// client leaves, and a retry with the key gets that browser.
dbTest('a create with an Idempotency-Key keeps going when its client leaves, and the retry gets the browser', async () => {
  await setFlag(true);
  bootState = 'running'; via = 'cold-boot'; cdpUp = false; calls.length = 0;
  const key = `abandon-keyed-${Date.now()}`;
  const ac = new AbortController();
  const pending = createLeft(orgA, { name: 'abandoned-keyed' }, ac.signal, { 'idempotency-key': key });
  for (let i = 0; i < 100; i++) {
    const [row] = await pg`SELECT id FROM browsers WHERE org_id = ${orgA} AND name = 'abandoned-keyed' AND sandbox_id IS NOT NULL`;
    if (row) break;
    await Bun.sleep(50);
  }
  ac.abort();
  await Bun.sleep(500);
  cdpUp = true;
  const first = await pending;
  expect(first.status).toBe(201);
  const again = await appAs(orgA).request('/v1/browsers', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ name: 'abandoned-keyed' }),
  });
  const replay = await again.json() as any;
  expect([again.status, replay.id, replay.status]).toEqual([200, first.body.id, 'running']);
  await call(orgA, 'DELETE', `/v1/browsers/${first.body.id}`);
}, 30_000);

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
  expect(create.service).toEqual({ browser_id: made.body.id, browserBillingHeld: true });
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
    expect(create.service).toEqual({ browser_id: made.body.id, browser_profile_id: pid, browserBillingHeld: true });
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
    // A CDP proxy restart, or memory pressure that passes, keeps the tabs: they may be lost, not are.
    expect(down.body.last_error).toContain('the tabs that were open may be lost');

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

const DE_LOOKUP = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
const fpOf = (b64: string) => JSON.parse(Buffer.from(b64.trim(), 'base64').toString());
const createEnv = () => calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
const launched = (suffix: string) => guestCalls.find((g) => g.op === 'write' && g.path?.endsWith(suffix));

// Pixelscan ("timezone spoofed"), Fingerprint ("VPN") and iphey ("location") all flagged this: a
// proxy with a country put the page in a zone drawn at random for that country (America/Los_Angeles)
// while the create answered the exit's (America/New_York). The identity now follows the exit.
dbTest('a proxy with a country: the identity takes the exit\'s timezone inside that country, managed or custom', async () => {
  await setFlag(true);
  try {
    // New York is also the US's main zone, the answer with no lookup at all; Denver and Chicago
    // prove the lookup's zone is the one taken.
    for (const [proxy, zone] of [
      [{ type: 'managed', country: 'US' }, 'America/New_York'],
      [{ type: 'managed', country: 'us' }, 'America/Denver'],
      [{ server: 'http://p.example:3128', country: 'US' }, 'America/Chicago'],
    ] as const) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.21', country: 'US', timezone: zone } });
      const r = await call(orgA, 'POST', '/v1/browsers', { proxy });
      expect(r.status).toBe(201);
      // The answer's zone is the page's.
      expect(r.body.proxy).toMatchObject({ country: 'US', timezone: zone, locale: 'en-US' });
      const drawn = fpOf(createEnv().PT_BROWSER_FP);
      expect(drawn).toEqual(fingerprintFor(r.body.id, { country: 'US' }));
      const want = fingerprintFor(r.body.id, { country: 'US', timezone: zone });
      if (drawn.timezone === zone) {
        // Drawn in the exit's zone already: nothing is redrawn and Chromium keeps its identity.
        expect(drawn).toEqual(want);
        expect(launched('/pt-browser-launch/fp')).toBeUndefined();
      } else {
        // Drawn again at the exit before it is handed out; Chromium's env and switches agree.
        expect(fpOf(launched('/pt-browser-launch/fp')!.body!)).toEqual(want);
        expect(launched('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=en_US.UTF-8`);
        expect(launched('/flags')!.body!.trim()).toEndWith('--disable-quic --lang=en-US --accept-lang=en-US,en');
      }
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
    // A country of one zone settles the identity at create: there is nothing to follow.
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = DE_LOOKUP;
    const de = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'de' } });
    expect(de.status).toBe(201);
    expect(fpOf(createEnv().PT_BROWSER_FP)).toEqual(fingerprintFor(de.body.id, { country: 'DE' }));
    expect(launched('/pt-browser-launch/fp')).toBeUndefined();
    expect(de.body.proxy.timezone).toBe('Europe/Berlin');
    await call(orgA, 'DELETE', `/v1/browsers/${de.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
  }
}, 40_000);

// A managed proxy's switches ride on the create's env and its browser takes the restored path with
// no restart; that must not cost the exit's timezone. A US exit in a zone the browser was not drawn
// in still moves the identity there before the create answers (the launch file and a restart), and
// a profile's browser on that path remembers the zone as on the waited one.
dbTest('a restored browser behind a managed proxy still takes its exit\'s timezone, and its profile remembers it', async () => {
  await setFlag(true);
  bootState = 'running';
  // An empty profile loads nothing, so its browser can take the restored path; it seeds the draw.
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'warm-exit-zone' });
  const zone = ['America/Chicago', 'America/Denver', 'America/Los_Angeles'].find((z) => z !== fingerprintFor(pid, { country: 'US' }).timezone)!;
  try {
    via = 'restore'; cdpUp = false; probes = 0; listens = 0; listening = true; guestCalls.length = 0; calls.length = 0;
    proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.22', country: 'US', timezone: zone } });
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    expect(listens).toBe(1);
    expect(createEnv().PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
    expect(fpOf(launched('/pt-browser-launch/fp')!.body!)).toEqual(fingerprintFor(pid, { country: 'US', timezone: zone }));
    expect(launched('/env')!.body!.trim()).toBe(`TZ=${zone} LANG=en_US.UTF-8`);
    expect(guestCalls.some((g) => g.op === 'sh' && /chromium\*/.test(g.argv?.[2] ?? ''))).toBe(true);
    expect(r.body.proxy).toMatchObject({ exit_ip: '198.51.100.22', country: 'US', timezone: zone });
    const [row] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(row.exit_zones).toEqual({ 'managed:US': { ip: '198.51.100.22', tz: zone, at: expect.any(Number) } });
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true;
    proxyAnswer = DE_LOOKUP;
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 20_000);

// The same exit IP and cookies with another timezone is a strong bot signal, on the login setup the
// docs recommend (a profile and the managed proxy, whose exit is kept per profile). A lookup that
// fails (ipinfo.io rate limits) used to give the US main zone; the profile now keeps its exit's.
dbTest('a profile\'s timezone stays with its exit: a failed lookup keeps the zone the exit last had, a new exit IP takes its own', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-zone' });
  const seeded = fingerprintFor(pid, { country: 'US' }).timezone;
  // Two exit zones the profile is not drawn in, neither the US main zone a failed lookup used to give.
  const [z1, z2] = ['America/Chicago', 'America/Denver', 'America/Los_Angeles'].filter((z) => z !== seeded);
  const ok = (ip: string, tz: string, country = 'US') => JSON.stringify({ ok: true, status: 200, body: { ip, country, timezone: tz } });
  const RATE_LIMITED = '{"ok":true,"status":429,"body":null}';
  // A lookup that names the exit's country and no zone (a managed US exit is placed in the US, so served; its zone is not known).
  const noZone = (ip: string) => JSON.stringify({ ok: true, status: 200, body: { ip, country: 'US' } });
  /** One create of the profile behind the managed US proxy: the zone its page runs, and the answer's. */
  const create = async (lookup: string, proxy: Record<string, unknown> = { type: 'managed', country: 'US' }) => {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy });
    expect(r.status).toBe(201);
    const relaunch = launched('/pt-browser-launch/fp');
    const page = relaunch ? fpOf(relaunch.body!) : fpOf(createEnv().PT_BROWSER_FP);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return { zone: page.timezone as string, shown: r.body.proxy.timezone as string, page };
  };
  try {
    const first = await create(ok('198.51.100.30', z1));
    expect(first).toMatchObject({ zone: z1, shown: z1 });
    expect(first.page).toEqual(fingerprintFor(pid, { country: 'US', timezone: z1 }));
    const [row] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(row.exit_zones).toEqual({ 'managed:US': { ip: '198.51.100.30', tz: z1, at: expect.any(Number) } });
    // The memory is the managed US session's. A managed run that names no country, exiting in the
    // US elsewhere, has no session to remember; a custom proxy exiting in the US has its own.
    // Neither touches the managed US session's zone (the reviewer's sequence: ip1 Chicago, then a
    // no-country run on ip2 Denver, then a rate-limited US run kept Denver).
    for (const [proxy, ip] of [[{ type: 'managed' }, '198.51.100.40'], [{ server: 'http://p.example:3128', country: 'US' }, '198.51.100.41']] as const) {
      guestCalls.length = 0; calls.length = 0;
      proxyAnswer = ok(ip, z2);
      const other = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy });
      expect(other.status).toBe(201);
      expect(other.body.proxy.timezone).toBe(z2);
      await call(orgA, 'DELETE', `/v1/browsers/${other.body.id}`);
    }
    const [sessions] = await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`;
    expect(Object.keys(sessions.exit_zones).sort()).toEqual([expect.stringMatching(/^custom:[0-9a-f]{16}:US$/), 'managed:US']);
    expect(sessions.exit_zones['managed:US']).toMatchObject({ ip: '198.51.100.30', tz: z1 });
    // A lookup that names no zone: the same exit keeps its zone, not New York, nor the other runs' zone.
    expect(await create(noZone('198.51.100.30'))).toMatchObject({ zone: z1, shown: z1 });
    // A managed exit no lookup places (rate limited) is no longer served at all: it fails closed
    // (browsers.int.test.ts "proxy_exit_unverified", the country rule), and the profile's zone is untouched.
    guestCalls.length = 0; calls.length = 0; proxyAnswer = RATE_LIMITED;
    const unplaced = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([unplaced.status, unplaced.body.code]).toEqual([503, 'proxy_exit_unverified']);
    expect((await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`)[0].exit_zones['managed:US']).toMatchObject({ ip: '198.51.100.30', tz: z1 });
    // The same IP placed outside the proxy's country is not served either (it was served with this zone before the country rule).
    proxyAnswer = ok('198.51.100.30', 'America/Toronto', 'CA');
    const outside = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([outside.status, outside.body.code]).toEqual([500, 'proxy_exit_country_mismatch']);
    expect((await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`)[0].exit_zones['managed:US']).toMatchObject({ ip: '198.51.100.30', tz: z1 });
    expect(await create(ok('198.51.100.30', z1))).toMatchObject({ zone: z1, shown: z1 });
    // The provider replaced the exit: the new IP's zone, kept from then on.
    expect(await create(ok('198.51.100.31', z2))).toMatchObject({ zone: z2, shown: z2 });
    expect(await create(noZone('198.51.100.31'))).toMatchObject({ zone: z2, shown: z2 });
    // A managed exit placed outside the country is moved on from, never served (exitSession.ts), so
    // an exit in no zone of the country is a custom proxy's: not another exit's zone, the profile's own.
    expect(await create(ok('198.51.100.32', 'America/Toronto', 'CA'), { server: 'http://p.example:3128', country: 'US' })).toMatchObject({ zone: seeded, shown: seeded });
    // A browser without a profile keeps the zone it was drawn with, and says so.
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = noZone('198.51.100.33');
    const loose = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' } });
    expect(loose.status).toBe(201);
    expect(launched('/pt-browser-launch/fp')).toBeUndefined();
    expect(loose.body.proxy.timezone).toBe(fpOf(createEnv().PT_BROWSER_FP).timezone);
    await call(orgA, 'DELETE', `/v1/browsers/${loose.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 60_000);

// One profile behind a rotating list of custom proxies is one session per host:port. The map is
// capped at 16 sessions on write, custom ones evicted before managed ones and the oldest first, and
// a create reads only its own session, so an oversized map (none can be written now) costs one entry.
dbTest('a profile keeps at most 16 exit sessions: custom ones go first, oldest first; an oversized map reads one entry and is trimmed on the next write', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-cap' });
  const seededZone = fingerprintFor(pid, { country: 'US' }).timezone;
  // The managed session's remembered zone, and a new one: neither the zone the profile is drawn in.
  const [zm, zn] = ['America/Denver', 'America/Los_Angeles', 'America/Chicago'].filter((z) => z !== seededZone);
  const ok = (ip: string, tz: string) => JSON.stringify({ ok: true, status: 200, body: { ip, country: 'US', timezone: tz } });
  type Zones = Record<string, { ip: string; tz: string; at?: number }>;
  const zones = async (): Promise<Zones> => (await pg`SELECT exit_zones FROM browser_profiles WHERE id = ${pid}`)[0].exit_zones;
  const customKey = (i: number) => `custom:${String(i).padStart(16, '0')}:US`;
  const create = async (proxy: object, lookup: string) => {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    const r = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy });
    expect(r.status).toBe(201);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return r.body.proxy.timezone as string;
  };
  try {
    // 15 custom sessions and the managed US one, the managed one the oldest of all.
    const full: Zones = { 'managed:US': { ip: '198.51.100.50', tz: zm, at: 1 } };
    for (let i = 0; i < 15; i++) full[customKey(i)] = { ip: `198.51.100.${60 + i}`, tz: 'America/Chicago', at: 100 + i };
    await pg`UPDATE browser_profiles SET exit_zones = ${pg.json(full)} WHERE id = ${pid}`;
    // A 17th session: the oldest custom one goes; the managed one, older still, stays.
    await create({ server: 'http://p.example:4001', country: 'US' }, ok('198.51.100.90', 'America/Chicago'));
    let z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    expect(z[customKey(0)]).toBeUndefined();
    expect(z[customKey(1)]).toBeDefined();
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.50', tz: zm });
    expect(Object.values(z).find((v) => v.ip === '198.51.100.90')!.at).toBeGreaterThan(1_700_000_000);
    // More custom churn: each new endpoint evicts the oldest custom session, never the managed one.
    for (let i = 2; i <= 6; i++) await create({ server: `http://p.example:${4000 + i}`, country: 'US' }, ok(`198.51.100.${90 + i}`, 'America/Chicago'));
    z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    for (let i = 0; i <= 5; i++) expect(z[customKey(i)]).toBeUndefined();
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.50', tz: zm });

    // A map of 1,001 sessions written by hand: a create reads its own entry only (a lookup that
    // names the US and no zone keeps the managed session's zone; a rate-limited one is no longer
    // served, see the country rule) and writes nothing; its next write trims it to 16.
    const big: Zones = { 'managed:US': { ip: '198.51.100.50', tz: zm, at: 1 } };
    for (let i = 0; i < 1000; i++) big[customKey(i)] = { ip: '203.0.113.1', tz: 'America/Chicago', at: 1000 + i };
    await pg`UPDATE browser_profiles SET exit_zones = ${pg.json(big)} WHERE id = ${pid}`;
    expect(await create({ type: 'managed', country: 'US' }, '{"ok":true,"status":200,"body":{"ip":"198.51.100.50","country":"US"}}')).toBe(zm);
    expect(Object.keys(await zones())).toHaveLength(1001);
    expect(await create({ type: 'managed', country: 'US' }, ok('198.51.100.51', zn))).toBe(zn);
    z = await zones();
    expect(Object.keys(z)).toHaveLength(16);
    expect(z['managed:US']).toMatchObject({ ip: '198.51.100.51', tz: zn });
    // The 15 newest custom sessions are the ones kept.
    expect(Object.keys(z).filter((k) => k.startsWith('custom:')).sort())
      .toEqual(Array.from({ length: 15 }, (_, i) => customKey(985 + i)).sort());
  } finally {
    proxyAnswer = DE_LOOKUP;
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 90_000);

dbTest('a caller who names a country or a timezone keeps it behind a proxy with a country, and in any region', async () => {
  await setFlag(true);
  try {
    proxyAnswer = JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.21', country: 'US', timezone: 'America/New_York' } });
    for (const [fingerprint, tz] of [[{ country: 'CA' }, null], [{ timezone: 'America/Los_Angeles' }, 'America/Los_Angeles']] as const) {
      bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
      const r = await call(orgA, 'POST', '/v1/browsers', { fingerprint, proxy: { type: 'managed', country: 'US' } });
      expect(r.status).toBe(201);
      expect(fpOf(createEnv().PT_BROWSER_FP)).toEqual(fingerprintFor(r.body.id, fingerprint));
      if (tz) expect(createEnv().PT_BROWSER_TZ).toBe(tz);
      // Nothing redrawn at the exit. A launch, when there is one, carries the proxy's switches only.
      expect(launched('/pt-browser-launch/fp')).toBeUndefined();
      expect(launched('/env')?.body?.trim() ?? '').toBe('');
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
    // No proxy: the caller's country wins over the region's.
    calls.length = 0;
    const de = await call(orgA, 'POST', '/v1/browsers', { region: 'eu-west', fingerprint: { country: 'DE' } });
    expect(de.status).toBe(201);
    expect(createEnv().PT_BROWSER_TZ).toBe('Europe/Berlin');
    expect(createEnv().PT_BROWSER_LANG).toBe('de-DE');
    await call(orgA, 'DELETE', `/v1/browsers/${de.body.id}`);
  } finally {
    proxyAnswer = DE_LOOKUP;
  }
}, 40_000);

// With no proxy a browser leaves from its host's address. A US desktop on a Scaleway Paris address
// read as spoofed to the same three sites. The zone comes from where the region's hosts are, by
// zone: the same eu-west is Scaleway Paris on Development and Amsterdam on Production. Only the
// timezone moves: the languages stay US English, which agents want.
const egressHosts: string[] = [];
/** Replaces the hosts this file placed: [datacenter tag, zone, pool?], each ready. */
async function placeHosts(...rows: (readonly [string, string, string?])[]) {
  if (egressHosts.length) await pg`DELETE FROM hosts WHERE id = ANY(${egressHosts})`;
  egressHosts.length = 0;
  for (const [region, zone, pool] of rows) {
    const id = `host_egress_${egressHosts.length}_${Date.now()}`;
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, unarchive_refs_v, pool)
             VALUES (${id}, ${region}, ${zone}, '203.0.113.98', 'ready', 0, 0, 0, now(), now(), 0, ${pool ?? 'general'})`;
    egressHosts.push(id);
  }
}
/** One create's env, the browser deleted after. */
async function createdEnv(body: Record<string, unknown>) {
  calls.length = 0;
  const r = await call(orgA, 'POST', '/v1/browsers', body);
  expect(r.status).toBe(201);
  const env = createEnv();
  const sandboxCalls = calls.map((c) => `${c.method} ${c.path}`);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  return { id: r.body.id as string, env, fp: fpOf(env.PT_BROWSER_FP), sandboxCalls };
}

dbTest('with no proxy, a browser takes the timezone of its region\'s hosts, in US English: Paris on a Development-like eu-west, Amsterdam on a Production-like one', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  // An override this database already had is put back as it was.
  const [prior] = await pg`SELECT value FROM app_config WHERE key = ${K.REGIONS}`;
  try {
    // Development registers its hosts in Scaleway Paris (fr-par / fr-par-2). The region asked for,
    // and with none the template's, as the sandbox create resolves it (nl-ams is a datacenter of eu-west).
    await placeHosts(['fr-par', 'fr-par-2'], ['eu-west', 'fr-par-1']);
    for (const [body, templateRegion] of [[{ region: 'eu-west' }, null], [{}, 'eu-west'], [{}, 'nl-ams']] as const) {
      await pg`UPDATE templates SET region = ${templateRegion} WHERE id = ${templateId}`;
      const { id, env, fp, sandboxCalls } = await createdEnv(body);
      expect(env.PT_BROWSER_TZ).toBe('Europe/Paris');
      expect(env.PT_BROWSER_LANG).toBe('en-US');
      expect(env.PT_BROWSER_ACCEPT_LANG).toBe('en-US,en');
      expect(fp).toEqual(fingerprintFor(id, { timezone: 'Europe/Paris' }));
      // Set at create, in the env: no other sandbox call is made for it.
      expect(sandboxCalls).toEqual(['POST /']);
    }
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;

    // Production tags its hosts eu-west and they sit in Scaleway Amsterdam. A dedicated pool's host
    // whose zone names no country (Production's fast runner box) never takes a browser: not counted.
    await placeHosts(['eu-west', 'nl-ams-2'], ['eu-west', 'nl-ams-2'], ['eu-west', 'eu-west-1', 'fast']);
    const prod = await createdEnv({ region: 'eu-west' });
    expect(prod.env.PT_BROWSER_TZ).toBe('Europe/Amsterdam');
    expect(prod.env.PT_BROWSER_LANG).toBe('en-US');
    expect(prod.fp).toEqual(fingerprintFor(prod.id, { timezone: 'Europe/Amsterdam' }));

    // Hosts in two countries, a general host whose zone names none, or no hosts at all (eu-west's
    // own datacenter list spans countries): the US default.
    for (const rows of [[['fr-par', 'fr-par-2'], ['eu-west', 'nl-ams-2']], [['eu-west', 'nl-ams-2'], ['eu-west', 'eu-west-1']], []] as const) {
      await placeHosts(...rows);
      const { id, fp } = await createdEnv({ region: 'eu-west' });
      expect(fp).toEqual(fingerprintFor(id));
    }

    // The live map's egress_country wins over the hosts, and only a country the fingerprint knows is taken.
    const regions = (egress: string) => ({
      'eu-west': { label: 'EU West', datacenters: ['eu-west', 'fr-par', 'nl-ams'], egress_country: egress },
      'us-east': { label: 'US East', datacenters: ['us-east'] },
    });
    await expect(setConfig(K.REGIONS, regions('UK'), 'browsers.int.test')).rejects.toThrow(/egress_country: "UK"/);
    await placeHosts(['eu-west', 'nl-ams-2']);
    await setConfig(K.REGIONS, regions('DE'), 'browsers.int.test');
    await loadConfig();
    const over = await createdEnv({ region: 'eu-west' });
    expect(over.env.PT_BROWSER_TZ).toBe('Europe/Berlin');
    expect(over.env.PT_BROWSER_LANG).toBe('en-US');
    expect(over.fp).toEqual(fingerprintFor(over.id, { timezone: 'Europe/Berlin' }));
  } finally {
    if (prior) await setConfig(K.REGIONS, prior.value, 'browsers.int.test');
    else await resetConfig(K.REGIONS, 'browsers.int.test');
    await loadConfig();
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;
    await placeHosts();
  }
}, 60_000);

dbTest('a profile\'s browser is the same machine in every region: with no proxy it keeps the US default', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'region-stable' });
  try {
    // Hosts that put any other browser in eu-west in Paris's timezone.
    await placeHosts(['fr-par', 'fr-par-2']);
    expect((await createdEnv({ region: 'eu-west' })).env.PT_BROWSER_TZ).toBe('Europe/Paris');
    const seen: any[] = [];
    for (const [body, templateRegion] of [[{ region: 'eu-west' }, null], [{}, 'eu-west'], [{}, null]] as const) {
      await pg`UPDATE templates SET region = ${templateRegion} WHERE id = ${templateId}`;
      seen.push((await createdEnv({ ...body, profile_id: pid })).fp);
    }
    // Seeded by the profile, placed nowhere but the default: every browser of it is one machine.
    for (const fp of seen) expect(fp).toEqual(fingerprintFor(pid));
    expect(seen[0].timezone).toMatch(/^America\//);
  } finally {
    await pg`UPDATE templates SET region = NULL WHERE id = ${templateId}`;
    await placeHosts();
    // The saved-profile tests below count this org's profiles.
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 40_000);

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

dbTest('an org with the residential bytes saver starts its managed browsers with the saver switches (and its ad hosts with the sub-flag); others without', async () => {
  await setFlag(true);
  const { saverFlags } = await import('../browsers/proxy');
  const { cfgJson } = await import('../config');
  const before = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...before, [orgA]: { ...((before[orgA] as object) ?? {}), proxySaver: true, proxySaverAds: true } }, 'browsers.int.test');
  await loadConfig();
  const envOf = () => calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
  const quick = '--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic';
  try {
    bootState = 'running'; cdpUp = true;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.20","country":"US","timezone":"America/Chicago"}}';
    // Quick path: the switches ride on the create's env, Chromium starts with them, no restart.
    guestCalls.length = 0; calls.length = 0;
    let r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(envOf().PT_BROWSER_LAUNCH_FLAGS).toBe([quick, ...saverFlags()].join(' '));
    // Chromium restarts only when the exit's zone redraws the fingerprint; the launch file then carries the saver too.
    const quickFlags = guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'))?.body;
    if (quickFlags !== undefined) expect(quickFlags).toContain(saverFlags().join(' '));
    // The ad hosts went in before the exit check: no request of the browser's can come before them.
    const hostsAt = guestCalls.findIndex((g) => g.op === 'ads-hosts');
    expect(hostsAt).toBeGreaterThanOrEqual(0);
    expect(hostsAt).toBeLessThan(guestCalls.findIndex((g) => g.op === 'proxy-probe'));
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // No fingerprint: the geo goes in by a launch file and a restart, which carries them too.
    guestCalls.length = 0; calls.length = 0;
    r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' }, fingerprint: false });
    expect(r.status).toBe(201);
    expect(envOf().PT_BROWSER_LAUNCH_FLAGS).toBeUndefined();
    const flags = guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'))?.body ?? '';
    expect(flags).toContain(saverFlags().join(' '));
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // Another org: the switches as before.
    guestCalls.length = 0; calls.length = 0;
    r = await call(orgB, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(envOf().PT_BROWSER_LAUNCH_FLAGS).toBe(quick);
    expect(guestCalls.some((g) => g.op === 'ads-hosts')).toBe(false);
    await call(orgB, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    await setConfig(K.ORG_OVERRIDES, before, 'browsers.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest('block_ads: the ad and tracker hosts go into the guest before the create answers, with or without a proxy; the answer says so; a failed write fails the create', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  try {
    // No proxy: the hosts file is written once, in this browser's guest, and the answer says block_ads true.
    guestCalls.length = 0; calls.length = 0;
    let r = await call(orgA, 'POST', '/v1/browsers', { block_ads: true });
    expect(r.status).toBe(201);
    expect(r.body.block_ads).toBe(true);
    const writes = guestCalls.filter((g) => g.op === 'ads-hosts');
    expect(writes.map((g) => g.sandboxId)).toEqual([r.body.sandbox_id]);
    // The listed hosts, each on an address that never leaves the guest.
    expect(writes[0].argv![2]).toContain('0.0.0.0 pagead2.googlesyndication.com # pt-saver-ads');
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // Through the managed proxy too: an org without the saver still gets the block when the create asks.
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.21","country":"US","timezone":"America/Chicago"}}';
    guestCalls.length = 0; calls.length = 0;
    r = await call(orgB, 'POST', '/v1/browsers', { block_ads: true, proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(r.body.block_ads).toBe(true);
    expect(guestCalls.filter((g) => g.op === 'ads-hosts').map((g) => g.sandboxId)).toEqual([r.body.sandbox_id]);
    await call(orgB, 'DELETE', `/v1/browsers/${r.body.id}`);
    // Left out: no write, and the answer says false.
    guestCalls.length = 0; calls.length = 0;
    r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    expect(r.body.block_ads).toBe(false);
    expect(guestCalls.some((g) => g.op === 'ads-hosts')).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // Not a boolean: a 400 before any sandbox.
    calls.length = 0;
    r = await call(orgA, 'POST', '/v1/browsers', { block_ads: 'yes' });
    expect(r.status).toBe(400);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/')).toBe(false);
    // The write fails: the create fails with its code and the browser is cleaned up, never handed out.
    adsExit = 1;
    guestCalls.length = 0; calls.length = 0;
    r = await call(orgA, 'POST', '/v1/browsers', { block_ads: true });
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('browser_block_ads_failed');
    const made = guestCalls.find((g) => g.op === 'ads-hosts')!.sandboxId;
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${made}`)).toBe(true);
  } finally {
    adsExit = 0;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  }
}, 30_000);

dbTest('a managed proxy whose lookup names no country is located by the second lookup through the same exit', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  fallbackAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.41","country":"United States","country_code":"US","timezone":"America/Denver"}}';
  try {
    // ipinfo.io gives no answer (down, or dropping the connection): the second lookup and the exit check run side by side.
    for (const lookup of ['{"ok":true,"status":0,"body":null}', '{"ok":false,"code":"proxy_unreachable","error":"cannot connect (ENOTFOUND)"}']) {
      guestCalls.length = 0; calls.length = 0;
      proxyAnswer = lookup;
      exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
      const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('running');
      expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.41', country: 'US', timezone: 'America/Denver', locale: 'en-US' });
      // The lookup gets its rising tries (proxy.ts LOOKUP_TRIES_S); the DNS-over-HTTPS probes run beside them.
      const probes = guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path));
      expect(probes.map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_FALLBACK_URL, EXIT_CHECK_URL]);
      expect(probes.every((g) => g.argv!.join(' ').includes('probe direct'))).toBe(true);
      // The proxy's switches were in the create's env. The fingerprint follows the exit it was not drawn
      // in (Denver): Chromium restarts with the new identity (and the same switches) exactly then.
      const created = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars;
      expect(created.PT_BROWSER_LAUNCH_FLAGS).toContain('--disable-quic');
      const flagsWrite = guestCalls.find((g) => g.op === 'write' && g.path?.endsWith('/flags'));
      expect(!!flagsWrite).toBe(fpOf(created.PT_BROWSER_FP).timezone !== 'America/Denver');
      if (flagsWrite) expect(flagsWrite.body).toContain('--disable-quic');
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
    // ipinfo.io refuses residential addresses: its 403 crossed the exit, so only the second lookup is asked.
    guestCalls.length = 0;
    proxyAnswer = '{"ok":true,"status":403,"body":null}';
    exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
    expect(r.status).toBe(201);
    expect(r.body.proxy.exit_ip).toBe('198.51.100.41');
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_FALLBACK_URL]);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // With no country asked for, a failed lookup only leaves the exit unlocated, as before.
    guestCalls.length = 0;
    proxyAnswer = '{"ok":true,"status":0,"body":null}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    const any = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed' } });
    expect(any.status).toBe(201);
    expect(any.body.proxy.exit_ip).toBeNull();
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL, EXIT_CHECK_URL]);
    await call(orgA, 'DELETE', `/v1/browsers/${any.body.id}`);
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
  }
}, 30_000);

dbTest('only a managed proxy gets the DNS-over-HTTPS policy: a custom proxy and no proxy keep the system resolver', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  for (const body of [{ proxy: { server: 'http://p.example:3128' } }, {}]) {
    guestCalls.length = 0; calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(201);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_DOH).toBeUndefined();
    expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  }
}, 20_000);

dbTest('a managed proxy with no country whose lookup fails starts with no exit IP when a DNS-over-HTTPS resolver answers through the exit', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  // ipinfo.io gives no answer (down, or dropping the connection): a resolver's answer, asked beside
  // the lookup, has proved the exit, so the exit check is not needed.
  for (const lookup of ['{"ok":true,"status":0,"body":null}', '{"ok":false,"code":"proxy_unreachable","error":"cannot connect (ENOTFOUND)"}']) {
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = lookup;
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed' } });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    // No zone from the lookup: the page keeps the zone it was drawn with, and the answer says it.
    const drawnZone = fpOf(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_FP).timezone;
    expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: null, country: null, timezone: drawnZone, locale: 'en-US' });
    // The lookup gets its 3 tries, cut off at 4, 6 and 8 s (proxy.ts LOOKUP_TRIES_S), straight out.
    const probes = guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path));
    // The exit check runs after the lookup's tries as for any lookup that got no answer (proxy.test.ts, same case), so a
    // resolver's answer does not skip it: the pre-fold test asserted the lookup alone (#3956) against #4034's second step.
    expect(probes.map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL, EXIT_CHECK_URL]);
    expect(probes.slice(0, 3).map((g) => g.argv![2].split(' ').slice(0, 5).join(' '))).toStrictEqual(['4', '6', '8'].map((s) => `exec timeout -k 1 ${s}`));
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
  const r = await call(orgA, 'POST', '/v1/browsers', { proxy: { type: 'managed' } });
  expect(r.status).toBe(201);
  expect(r.body.proxy.exit_ip).toBeNull();
  expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL]);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

dbTest('a managed exit that reaches neither DNS-over-HTTPS resolver is given up for one fresh exit; the create fails when that one reaches none either, rather than hand out a browser that resolves no name', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.20","country":"US","timezone":"America/Chicago"}}';
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'no-doh', proxy: { type: 'managed', country: 'us' } });
    expect([r.status, r.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(r.body.error).toContain('reaches neither DNS-over-HTTPS resolver');
    expect(r.body.error).toContain('A second exit was tried too');
    // Each exit's resolvers get their tries: two exits, the second on the sandbox's next session.
    expect(guestCalls.filter((g) => isDoh(g.path)).length).toBe(12);
    const [moved] = await pg`SELECT s.metadata FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id WHERE b.org_id = ${orgA} AND b.name = 'no-doh'`;
    expect(moved.metadata.residentialSession).toBe(1);
    expect(guestCalls.some((g) => g.op === 'doh-policy' || (g.op === 'write' && g.path?.endsWith('/flags')))).toBe(false);
    const [row] = await pg`SELECT sandbox_id, failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'no-doh'`;
    expect(row.failed_at).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'no-doh'`;
  } finally {
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
  }
}, 30_000);

dbTest('a managed proxy whose exit answers nothing gets one fresh exit; dead too, the create fails with proxy_exit_unreachable and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  // The host takes the guest's connect and closes it: the residential exit carries nothing.
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  fallbackAnswer = '{"ok":true,"status":0,"body":null}';
  pushes.length = 0;
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit', proxy: { type: 'managed', country: 'us' } });
  dohAnswer = '{"ok":true,"status":200,"body":null}';
  expect(r.status).toBe(500);
  expect(r.body.code).toBe('proxy_exit_unreachable');
  expect(r.body.error).toContain('residential exit carries no connection');
  expect(r.body.error).toContain('Create the browser again for a new exit');
  expect(r.body.error).toContain('A second exit was tried too');
  // On each exit the lookup gets its rising tries, then the second lookup and the exit check; the
  // DNS-over-HTTPS probes run beside them.
  const one = [GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_LOOKUP_URL, GEO_FALLBACK_URL, EXIT_CHECK_URL];
  expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([...one, ...one]);
  // A dead exit is moved on from once: one push, to the sandbox's next session.
  const [sb] = await pg`SELECT sandbox_id FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit'`;
  expect(pushes).toEqual([sb.sandbox_id]);
  // Chromium was never restarted on it.
  expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
  expect(guestCalls.some((g) => g.op === 'doh-policy')).toBe(false);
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
  fallbackAnswer = '{"ok":true,"status":200,"body":null}';
}, 30_000);

// ── the exit's country ─────────────────────────────────────────────────────

// What ipinfo.io answered through the exit seen on Dev 2026-12-04: asked for US, placed in Lisbon.
const LISBON = '{"ok":true,"status":200,"body":{"ip":"23.147.168.75","city":"Lisbon","country":"PT","timezone":"Europe/Lisbon"}}';
const US_EXIT = '{"ok":true,"status":200,"body":{"ip":"198.51.100.60","country":"US","timezone":"America/Los_Angeles"}}';
const sessionOfRow = async (sandboxId: string) =>
  ((await pg`SELECT metadata->'residentialSession' AS n FROM sandboxes WHERE id = ${sandboxId}`)[0]?.n ?? null) as number | null;

dbTest('a managed exit outside the country is moved on from before the browser is handed out, restored or cold', async () => {
  await setFlag(true);
  bootState = 'running';
  try {
    for (const how of ['cold-boot', 'restore'] as const) {
      via = how; cdpUp = how === 'cold-boot'; listening = true; guestCalls.length = 0; calls.length = 0; pushes.length = 0;
      exitBySession = [LISBON, US_EXIT];
      const r = await call(orgA, 'POST', '/v1/browsers', { name: `moved-${how}`, proxy: { type: 'managed', country: 'US' } });
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('running');
      // The browser reads the exit it serves from, never the one it left.
      expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.60', country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' });
      // One move: the row's session number, then the policy pushed to the host again.
      expect(await sessionOfRow(r.body.sandbox_id)).toBe(1);
      expect(pushes).toEqual([r.body.sandbox_id]);
      expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL]);
      // A browser without a profile starts at its own first exit: nothing on the service channel.
      expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: r.body.id, browserBillingHeld: true });
      await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    }
  } finally {
    via = 'cold-boot'; cdpUp = true; listening = true; exitBySession = null;
  }
}, 30_000);

dbTest('no exit in the country after three exits fails the create closed with proxy_exit_country_mismatch and cleans up', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0; pushes.length = 0;
  exitBySession = [LISBON, LISBON, '{"ok":true,"status":200,"body":{"ip":"203.0.113.11","country":"DE"}}', US_EXIT];
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'no-us-exit', proxy: { type: 'managed', country: 'us' } });
    // A coded 500, never a 502 the edge would swallow; a POST gets no retry hint (the SDKs never retried it).
    expect(r.status).toBe(500);
    expect(r.headers?.get?.('should-retry') ?? null).toBeNull();
    expect(r.body.code).toBe('proxy_exit_country_mismatch');
    expect(r.body.error).toContain("no residential exit in US was found after 3 tries (the exits' countries: PT, PT, DE");
    const [row] = await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'no-us-exit'`;
    expect(row.failed_at).toBeTruthy();
    expect(String(row.last_error)).toContain('no residential exit in US was found');
    // Two moves for three exits; the browser was never handed out, Chromium never restarted on any of them.
    expect(pushes).toEqual([row.sandbox_id, row.sandbox_id]);
    expect(guestCalls.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);
    const [sbx] = await pg`SELECT deleted_at FROM sandboxes WHERE id = ${row.sandbox_id}`;
    expect(sbx.deleted_at).toBeTruthy();
    // A host that does not take the move fails it closed on the first exit.
    guestCalls.length = 0; pushes.length = 0; pushOk = false;
    exitBySession = [LISBON, US_EXIT];
    const stuck = await call(orgA, 'POST', '/v1/browsers', { name: 'no-move', proxy: { type: 'managed', country: 'us' } });
    expect([stuck.status, stuck.body.code]).toEqual([500, 'proxy_exit_country_mismatch']);
    expect(stuck.body.error).toContain('no other exit could be set up (the host did not take the new exit in time)');
    expect(pushes).toHaveLength(1);
  } finally {
    exitBySession = null; pushOk = true;
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name IN ('no-us-exit', 'no-move')`;
  }
}, 30_000);

dbTest('a profile keeps its exit only while it is in the country: the next browser starts on the exit the last one moved to', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-moves' });
  const made: string[] = [];
  try {
    // The profile's first exit is in Lisbon: the browser moves to the next one, and the profile keeps it.
    calls.length = 0; pushes.length = 0;
    exitBySession = [LISBON, US_EXIT];
    const first = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(first.status).toBe(201);
    made.push(first.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: first.body.id, browser_profile_id: pid, browserBillingHeld: true });
    expect(await sessionOfRow(first.body.sandbox_id)).toBe(1);
    expect(pushes).toHaveLength(1);
    // The next browser from the profile is created on that exit, through the service channel, and stays on it.
    calls.length = 0; pushes.length = 0;
    const second = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(second.status).toBe(201);
    made.push(second.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: second.body.id, browser_profile_id: pid, residentialSession: 1, browserBillingHeld: true });
    expect(await sessionOfRow(second.body.sandbox_id)).toBe(1);
    expect(second.body.proxy.exit_ip).toBe('198.51.100.60');
    expect(pushes).toEqual([]);
    // The profile in another country starts at that country's first exit.
    calls.length = 0;
    exitBySession = ['{"ok":true,"status":200,"body":{"ip":"203.0.113.12","country":"DE","timezone":"Europe/Berlin"}}'];
    const de = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'DE' } });
    expect(de.status).toBe(201);
    made.push(de.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: de.body.id, browser_profile_id: pid, browserBillingHeld: true });
  } finally {
    exitBySession = null;
    for (const id of made) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
    await pg`DELETE FROM region_state WHERE key LIKE 'residential.exit.%' AND value->>'orgId' = ${orgA}`;
  }
}, 30_000);

dbTest('a dead exit on a browser from a saved profile says the profile keeps that exit, not "create again"', async () => {
  // Browsers from one profile share its residential session (residentialSessionId), so creating
  // again from the same profile reaches the same exit until the provider replaces it.
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'dead-exit-profile' });
  proxyAnswer = '{"ok":true,"status":0,"body":null}';
  exitCheckAnswer = '{"ok":true,"status":0,"body":null}';
  // A dead exit answers no probe: neither lookup (the second one too), nor a resolver (proxy.ts DOH_PROBE_URLS).
  fallbackAnswer = '{"ok":true,"status":0,"body":null}';
  dohAnswer = '{"ok":true,"status":0,"body":null}';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'dead-exit-from-profile', profile_id: pid, proxy: { type: 'managed', country: 'us' } });
    expect([r.status, r.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(r.body.error).toContain('residential exit carries no connection');
    expect(r.body.error).toContain('Browsers from one saved profile share its exit until the provider replaces it');
    expect(r.body.error).toContain('without profile_id');
    expect(r.body.error).not.toContain('Create the browser again for a new exit');
    const [row] = await pg`SELECT failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'dead-exit-from-profile'`;
    expect(row.failed_at).toBeTruthy();
    expect(String(row.last_error)).toContain('share its exit');
  } finally {
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}';
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
  }
}, 30_000);

dbTest('exit race on: the race\'s exit is the check (no lookup in the guest, exit_ip recorded); no exit within its budget, or a dead raced exit, gets one fresh exit checked in the guest, and fails naming both when it is dead too', async () => {
  const { exitRaceSeams, EXIT_RACE_BUDGET_MS } = await import('../browsers/exitRace');
  const { cfgJson } = await import('../config');
  const before = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...before, [orgA]: { ...((before as any)[orgA] ?? {}), browserExitRace: true } }, 'browsers.int.test');
  await loadConfig();
  await setFlag(true);
  bootState = 'running'; cdpUp = true; guestCalls.length = 0; calls.length = 0;
  exitRaceSeams.allowed = async () => true;
  exitRaceSeams.candidates = (_o, _c, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) });
  let asked: string | null | undefined;
  try {
    exitRaceSeams.race = async (c, opts) => {
      asked = opts?.country;
      return { win: { key: c[1]!.key, index: 1, ms: 640, ip: '198.51.100.61', country: 'BA', wrongCountry: false }, tried: 2, seen: ['a', 'b'], ms: 640 };
    };
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'raced', proxy: { type: 'managed', country: 'BA' } });
    expect(r.status).toBe(201);
    expect(asked).toBe('ba');
    expect(r.body.proxy.exit_ip).toBe('198.51.100.61');
    expect(r.body.proxy.country).toBe('BA');
    // No exit lookup or check in the guest: only the DNS-over-HTTPS resolvers are asked through the exit.
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !String(g.path).includes('/dns-query'))).toEqual([]);
    const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
    expect(typeof create.service.residentialExitRaceUntil).toBe('number');
    // Not billed while it starts, billed from its hand-out (billingHold.ts): created held, the hold
    // lifted at its ready mark and the billing watermark moved to exactly that instant.
    expect(create.service.browserBillingHeld).toBe(true);
    const [bill] = await pg`SELECT w.billed_through, b.ready_at, w.held FROM browsers b
      JOIN sandbox_billing_watermark w ON w.sandbox_id = b.sandbox_id WHERE b.id = ${r.body.id}`;
    expect(bill.held).toBeNull();
    expect(new Date(bill.billed_through).getTime()).toBe(new Date(bill.ready_at).getTime());
    const [sbx] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.body.sandbox_id}`;
    expect(sbx.metadata.residentialExitKey).toMatch(/^[0-9a-f]{16}$/);
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);

    // An untargeted race's answer (Cloudflare's trace) names no zone: the winner's own session is looked up
    // once, and the page runs that zone (Dev 2026-12-06: with the race the zone matched the exit 4 of 11
    // times). America/Phoenix is no zone the US draw makes, so only the exit's lookup can have put it there.
    guestCalls.length = 0; calls.length = 0;
    const zoneAsked: string[] = [];
    exitRaceSeams.race = async (c) => ({ win: { key: c[0]!.key, index: 0, ms: 410, ip: '198.51.100.62', country: 'US', wrongCountry: false }, tried: 2, seen: ['a', 'b'], ms: 410 });
    exitRaceSeams.zone = async (url) => { zoneAsked.push(url); return { ms: 80, ip: '198.51.100.62', country: 'US', timezone: 'America/Phoenix', city: 'Phoenix', region: 'Arizona' }; };
    const us = await call(orgA, 'POST', '/v1/browsers', { name: 'raced-us', proxy: { type: 'managed', country: 'US' } });
    expect(us.status).toBe(201);
    expect(zoneAsked).toHaveLength(1);
    expect(us.body.proxy.exit_ip).toBe('198.51.100.62');
    expect(us.body.proxy.timezone).toBe('America/Phoenix');
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !String(g.path).includes('/dns-query'))).toEqual([]);
    exitRaceSeams.zone = undefined;
    await call(orgA, 'DELETE', `/v1/browsers/${us.body.id}`);

    // No exit within the race's budget: one slow pool does not lose the create. Its exit is given up for a
    // fresh session of the sandbox's own (no race key, the next session number, pushed) and checked once
    // more in the guest, as a create without the race is; here that exit is in the country.
    guestCalls.length = 0; calls.length = 0; pushes.length = 0;
    exitRaceSeams.race = async () => ({ win: null, tried: 4, seen: ['no answer within 4000 ms after 4000 ms', 'the proxy answered 502 after 900 ms'], ms: EXIT_RACE_BUDGET_MS });
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.40","country":"ME","timezone":"Europe/Podgorica"}}';
    const second = await call(orgA, 'POST', '/v1/browsers', { name: 'second-exit', proxy: { type: 'managed', country: 'ME' } });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect([second.body.proxy.exit_ip, second.body.proxy.country]).toEqual(['203.0.113.40', 'ME']);
    expect(guestCalls.filter((g) => g.op === 'proxy-probe').map((g) => g.path)).toContain(GEO_LOOKUP_URL);
    const [moved] = await pg`SELECT metadata FROM sandboxes WHERE id = ${second.body.sandbox_id}`;
    expect(moved.metadata.residentialExitKey).toBeUndefined();
    expect(moved.metadata.residentialSession).toBe(1);
    expect(pushes).toContain(second.body.sandbox_id);
    await call(orgA, 'DELETE', `/v1/browsers/${second.body.id}`);

    // The second exit dead too (no lookup, no exit check, no resolver answers through it): the create
    // fails once, naming both. A coded 500, never a 502: the edge swaps a 502's body for its own page.
    guestCalls.length = 0; calls.length = 0;
    proxyAnswer = '{"ok":false,"error":"timed out"}'; exitCheckAnswer = '{"ok":false,"error":"timed out"}';
    fallbackAnswer = '{"ok":false,"error":"timed out"}'; dohAnswer = '{"ok":false,"error":"timed out"}';
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'no-exit', proxy: { type: 'managed', country: 'ME' } });
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    exitCheckAnswer = '{"ok":true,"status":200,"body":null}'; fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    expect([dead.status, dead.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(dead.body.error).toContain('A second exit was tried too');
    expect(dead.body.error).toContain(`no residential exit in ME answered within ${EXIT_RACE_BUDGET_MS} ms (4 tried`);
    expect(dead.body.error).toContain('the proxy answered 502');
    expect(guestCalls.filter((g) => g.op === 'proxy-probe').length).toBeGreaterThan(0);

    const [row] = await pg`SELECT sandbox_id, failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'no-exit'`;
    expect(row.failed_at).toBeTruthy();
    // Never handed out: its start forfeited before its sandbox went (billingHold.ts), so the delete's
    // flush bills from the failure on, nothing of the start (Dev 2026-12-06: ~22 s billed per failure).
    const [forfeit] = await pg`SELECT billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${row.sandbox_id}`;
    expect(new Date(forfeit.billed_through).getTime()).toBeGreaterThanOrEqual(new Date(row.failed_at).getTime());
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${row.sandbox_id}`)).toBe(true);

    // The race's exit reaches neither DNS-over-HTTPS resolver (Dev 2026-12-06: 1 of 50 managed US creates):
    // it is left, race key and all, for the sandbox's own next session, and checked once more.
    guestCalls.length = 0; calls.length = 0;
    exitRaceSeams.race = async (c) => ({ win: { key: c[0]!.key, index: 0, ms: 500, ip: '198.51.100.63', country: 'ME', timezone: 'Europe/Podgorica', wrongCountry: false }, tried: 1, seen: ['a'], ms: 500 });
    dohAnswer = '{"ok":false,"error":"timed out"}';
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.41","country":"ME","timezone":"Europe/Podgorica"}}';
    const noDns = await call(orgA, 'POST', '/v1/browsers', { name: 'raced-no-dns', proxy: { type: 'managed', country: 'ME' } });
    dohAnswer = '{"ok":true,"status":200,"body":null}';
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    expect([noDns.status, noDns.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(noDns.body.error).toContain('reaches neither DNS-over-HTTPS resolver');
    expect(noDns.body.error).toContain('A second exit was tried too');
    const [noDnsRow] = await pg`SELECT b.sandbox_id, s.metadata FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id WHERE b.org_id = ${orgA} AND b.name = 'raced-no-dns'`;
    expect(noDnsRow.metadata.residentialExitKey).toBeUndefined();
    expect(noDnsRow.metadata.residentialSession).toBe(1);
    exitRaceSeams.race = async () => ({ win: null, tried: 4, seen: ['no answer within 4000 ms after 4000 ms', 'the proxy answered 502 after 900 ms'], ms: EXIT_RACE_BUDGET_MS });

    // A profile's browser is not raced: its guest runs the lookup.
    guestCalls.length = 0;
    let raced = 0;
    exitRaceSeams.race = async () => { raced++; return { win: null, tried: 0, seen: [], ms: 0 }; };
    const p = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `race-profile-${Date.now()}` });
    const pr = await call(orgA, 'POST', '/v1/browsers', { name: 'profiled', profile_id: p.body.id, proxy: { type: 'managed', country: 'DE' } });
    expect(pr.status).toBe(201);
    expect(raced).toBe(0);
    expect(guestCalls.filter((g) => g.op === 'proxy-probe').map((g) => g.path)).toContain(GEO_LOOKUP_URL);
    await call(orgA, 'DELETE', `/v1/browsers/${pr.body.id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${p.body.id}`);
  } finally {
    delete exitRaceSeams.race; delete exitRaceSeams.allowed; delete exitRaceSeams.candidates; delete exitRaceSeams.zone;
    await setConfig(K.ORG_OVERRIDES, before, 'browsers.int.test');
    await loadConfig();
  }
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


dbTest('a release builds its browser templates before it takes traffic: every missing kind is built and waited for; a failed build, the timeout or Browsers off end the wait', async () => {
  const { prebuildBrowserTemplates } = await import('../browsers/service');
  // Both kinds' current templates out of the way, as after a release that changed both recipes.
  const moved = await pg`UPDATE templates SET name = name || '-moved' WHERE org_id IS NULL AND name IN (${BROWSER_TEMPLATE}, ${HEADFUL_TEMPLATE}) RETURNING id`;
  let clock = 0;
  const now = () => clock;
  const drive = (then: () => Promise<void>) => async (ms: number) => { clock += ms; await then(); };
  await Bun.sleep(300); // a build an earlier test started in the background has landed: not this test's
  for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
  builds.length = 0;
  try {
    await setFlag(false);
    expect(await prebuildBrowserTemplates({ timeoutMs: 60_000, now, sleep: drive(async () => {}) })).toMatchObject({ outcome: 'skipped', why: 'Browsers are off' });
    expect(builds).toEqual([]);
    await setFlag(true);
    builds.length = 0;

    // Missing: both builds start (the keeper's own request), and the wait ends once both are ready.
    let polls = 0;
    const r = await prebuildBrowserTemplates({ timeoutMs: 600_000, pollMs: 5_000, now, sleep: drive(async () => {
      if (++polls === 2) for (const b of builds) await pg`UPDATE templates SET state = 'ready' WHERE id = ${b.id}`;
    }) });
    expect(r.outcome).toBe('ready');
    expect(r.kinds).toEqual({ headless: 'ready', headful: 'ready' });
    expect(builds.map((b) => [b.route, b.body.name]).sort()).toEqual([['/from-spec', BROWSER_TEMPLATE], ['/from-spec', HEADFUL_TEMPLATE]].sort());
    expect(polls).toBe(2);
    // Ready: nothing built, nothing waited for.
    const built = builds.length;
    expect(await prebuildBrowserTemplates({ timeoutMs: 600_000, now, sleep: drive(async () => { throw new Error('waited'); }) })).toMatchObject({ outcome: 'ready' });
    expect(builds.length).toBe(built);

    // A build that fails ends the wait at once: the release goes out, its keeper retries after the swap.
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    const f = await prebuildBrowserTemplates({ timeoutMs: 600_000, now, sleep: drive(async () => {
      await pg`UPDATE templates SET state = 'failed' WHERE id = ${builds[0].id}`;
    }) });
    expect(f.outcome).toBe('failed');
    expect(Object.values(f.kinds).some((s) => s!.startsWith('failed'))).toBe(true);

    // Still building at the timeout: the wait ends, and the release goes out.
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    const start = clock;
    const t = await prebuildBrowserTemplates({ timeoutMs: 30_000, pollMs: 5_000, now, sleep: drive(async () => {}) });
    expect(t.outcome).toBe('timeout');
    expect(t.kinds).toEqual({ headless: 'building', headful: 'building' });
    expect(clock - start).toBe(30_000);
  } finally {
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    for (const m of moved) await pg`UPDATE templates SET name = regexp_replace(name, '-moved$', '') WHERE id = ${m.id}`;
    await setFlag(true);
  }
}, 30_000);

dbTest('a release prebuilds the 4 vCPU templates too while an org has 4 vCPU browsers, and none while no org does', async () => {
  const { prebuildBrowserTemplates } = await import('../browsers/service');
  const overrides = (v: unknown) => setConfig(K.ORG_OVERRIDES, v, 'browsers.int.test');
  const SIZED = [browserSpec('headless', 4).template, browserSpec('headful', 4).template];
  // Every current template out of the way, as after a release that changed both recipes.
  const moved = await pg`UPDATE templates SET name = name || '-moved' WHERE org_id IS NULL AND name IN (${BROWSER_TEMPLATE}, ${HEADFUL_TEMPLATE}, ${SIZED[0]}, ${SIZED[1]}) RETURNING id`;
  let clock = 0;
  const now = () => clock;
  const drive = (then: () => Promise<void>) => async (ms: number) => { clock += ms; await then(); };
  await Bun.sleep(300); // a build an earlier test started in the background has landed: not this test's
  for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
  builds.length = 0;
  try {
    await setFlag(true);
    await overrides({ [orgA]: { browserVcpu: 4, maxCpu: 4, maxRamMb: 4096 } }); await loadConfig();

    // An org has 4 vCPU browsers: each kind at each size is built and waited for, as the keeper keeps them.
    let polls = 0;
    const r = await prebuildBrowserTemplates({ timeoutMs: 600_000, pollMs: 5_000, now, sleep: drive(async () => {
      if (++polls === 2) for (const b of builds) await pg`UPDATE templates SET state = 'ready' WHERE id = ${b.id}`;
    }) });
    expect(r.outcome).toBe('ready');
    expect(r.kinds).toEqual({ headless: 'ready', 'headless@4': 'ready', headful: 'ready', 'headful@4': 'ready' });
    expect(builds.map((b) => [b.route, b.body.name]).sort()).toEqual([BROWSER_TEMPLATE, HEADFUL_TEMPLATE, ...SIZED].map((n) => ['/from-spec', n]).sort());
    expect(polls).toBe(2);

    // A sized build still running holds the release like any other, and ends the wait at the timeout.
    const sizedRow = builds.find((b) => b.body.name === SIZED[0])!;
    await pg`UPDATE templates SET state = 'building' WHERE id = ${sizedRow.id}`;
    const t = await prebuildBrowserTemplates({ timeoutMs: 30_000, pollMs: 5_000, now, sleep: drive(async () => {}) });
    expect(t.outcome).toBe('timeout');
    expect(t.kinds['headless@4']).toBe('building');
    // A failed one ends it at once, named by its size.
    await pg`UPDATE templates SET state = 'failed' WHERE id = ${sizedRow.id}`;
    const f = await prebuildBrowserTemplates({ timeoutMs: 600_000, now, sleep: drive(async () => { throw new Error('waited'); }) });
    expect(f.outcome).toBe('failed');
    expect(f.kinds['headless@4']).toMatch(/^failed/);
    expect(f.kinds.headless).toBe('ready');

    // No org has 4 vCPU browsers: the default size alone, nothing sized built.
    await overrides({}); await loadConfig();
    for (const b of builds.filter((x) => SIZED.includes(x.body.name))) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    const built = builds.length;
    const d = await prebuildBrowserTemplates({ timeoutMs: 600_000, now, sleep: drive(async () => { throw new Error('waited'); }) });
    expect(d).toMatchObject({ outcome: 'ready', kinds: { headless: 'ready', headful: 'ready' } });
    expect(Object.keys(d.kinds).sort()).toEqual(['headful', 'headless']);
    expect(builds.length).toBe(built);
  } finally {
    await overrides({}); await loadConfig();
    for (const b of builds) await pg`DELETE FROM templates WHERE id = ${b.id}`;
    builds.length = 0;
    for (const m of moved) await pg`UPDATE templates SET name = regexp_replace(name, '-moved$', '') WHERE id = ${m.id}`;
    await setFlag(true);
  }
}, 30_000);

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
  expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-spec', HEADFUL_TEMPLATE_BUILD]]);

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
  // A Windows one keeps its drawn taskbar (48 px at the bottom), which the display then keeps free
  // (image.ts workarea.sh): its env names it, and its window is maximized above it.
  const win = await call(orgA, 'POST', '/v1/browsers', { name: 'headful-windows', headful: true, fingerprint: { platform: 'windows' } });
  expect(win.status).toBe(201);
  const winCreate = calls.filter((c) => c.method === 'POST' && c.path === '/').at(-1)!;
  expect(winCreate.body.template).toBe(headfulId);
  const winFp = JSON.parse(Buffer.from(winCreate.body.envVars.PT_BROWSER_FP, 'base64').toString());
  expect([winFp.screen, winFp.workArea, winFp.window]).toEqual([{ width: 1920, height: 1080 }, { top: 0, bottom: 48 }, { width: 1920, height: 1032 }]);
  expect(winCreate.body.envVars.PT_BROWSER_SCREEN).toBe('{0,0 1920x1080 workAreaTop=0 workAreaBottom=48}');
  expect(winCreate.body.envVars.PT_BROWSER_FONTS).toMatch(/^windows(-11)?$/);
  for (const b of [r.body, plain.body, win.body]) expect((await call(orgA, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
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
    expect(builds.map((b) => [b.route, b.body])).toEqual([['/from-spec', HEADFUL_TEMPLATE_BUILD]]);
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

  // More origins than a capture keeps, or a load opens in its time: refused, naming the limit.
  // Origins with no items are dropped first, so they do not count.
  const origins = (n: number) => Array.from({ length: n }, (_, i) => ({ origin: `https://s${i}.example`, localStorage: [{ name: 'k', value: 'v' }] }));
  const many = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: origins(1500) });
  expect(many.status).toBe(400);
  expect(many.body.code).toBe('bad_request');
  expect(many.body.error).toContain('1500 origins, over the 400');
  const empties = Array.from({ length: 600 }, (_, i) => ({ origin: `https://e${i}.example`, localStorage: [] }));
  const atCap = await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, { origins: [...origins(400), ...empties] });
  expect(atCap.status).toBe(200);
  expect(atCap.body.origins.length).toBe(400);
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
  expect(failed.status).toBe(500);
  expect(failed.body.code).toBe('browser_profile_load_failed');
  const sid = lastSandbox;
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  const [b] = await pg`SELECT failed_at FROM browsers WHERE sandbox_id = ${sid}`;
  expect(b.failed_at).not.toBeNull();
  loadAnswer = '{"ok":true,"cookies":0,"origins":0}';

  // Restored from the template image, a create with a profile does not wait for Chromium first:
  // the load (whose script waits for Chromium in the guest) runs at once, and the create answers
  // once it is in.
  via = 'restore'; cdpUp = false; listening = true; probes = 0; guestCalls.length = 0;
  loadAnswer = '{"ok":true,"cookies":2,"origins":1}';
  try {
    const t0 = Date.now();
    const warm = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-signed-in', profile_id: pid });
    expect(warm.status).toBe(201);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(guestCalls.map((g) => g.op)).toEqual(['write', 'load']);
    // The load waits for Chromium as long as a create does, and its exec outlives that wait.
    expect(guestCalls[1].argv![5]).toBe('90000');
    await call(orgA, 'DELETE', `/v1/browsers/${warm.body.id}`);

    // A load that fails on the restored path fails the create and cleans up.
    loadAnswer = '{"ok":false,"error":"could not open a page of https://app.example.com"}'; calls.length = 0;
    const bad = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-load-fails', profile_id: pid });
    expect([bad.status, bad.body.code]).toEqual([500, 'browser_profile_load_failed']);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${lastSandbox}`)).toBe(true);
    // Chromium never answered (the script exits 3): a start that failed, not the profile.
    loadAnswer = '{"ok":false,"error":"Chromium is not answering on its DevTools endpoint"}'; loadExit = 3;
    const dead = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-no-chromium', profile_id: pid });
    expect([dead.status, dead.body.code]).toEqual([500, 'browser_init_failed']);
    loadExit = undefined; loadAnswer = '{"ok":true,"cookies":2,"origins":1}';
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name IN ('warm-load-fails', 'warm-no-chromium')`;

    // Restored, but its proxy never listens: the create waits for Chromium first, as before.
    listening = false; cdpUp = true; probes = 0; guestCalls.length = 0;
    const slow = await call(orgA, 'POST', '/v1/browsers', { name: 'warm-slow', profile_id: pid });
    expect(slow.status).toBe(201);
    expect(probes).toBeGreaterThanOrEqual(1);
    expect(guestCalls.map((g) => g.op)).toEqual(['write', 'load']);
    // Chromium already answered: the load waits for nothing and keeps the load's own time.
    expect(guestCalls[1].argv![5]).toBe('0');
    await call(orgA, 'DELETE', `/v1/browsers/${slow.body.id}`);
  } finally { via = 'cold-boot'; cdpUp = true; listening = true; loadExit = undefined; loadAnswer = '{"ok":true,"cookies":0,"origins":0}'; }

  // Deleting the profile leaves the browsers started from it alone.
  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/${started.body.id}`)).body.status).toBe('running');
}, 30_000);

// Web Bot Auth (browsers/webBotAuth.ts): the create option, the token the guest gets, and the
// sign route that token opens, for as long as the browser lives.
dbTest('solve_captchas: the create writes the solver into the guest, root\'s, and says so; refused with web_bot_auth or fingerprint false', async () => {
  const { CAPTCHA_SOLVER_FILE, CAPTCHA_SOLVER_JS } = await import('../browsers/image');
  await setFlag(true);
  bootState = 'running';
  guestCalls.length = 0;
  const plain = await call(orgA, 'POST', '/v1/browsers', {});
  expect(plain.status).toBe(201);
  expect(plain.body.solve_captchas).toBe(false);
  expect(guestCalls.some((g) => g.path?.startsWith(CAPTCHA_SOLVER_FILE))).toBe(false);

  guestCalls.length = 0;
  const made = await call(orgA, 'POST', '/v1/browsers', { solve_captchas: true });
  expect(made.status).toBe(201);
  expect(made.body.solve_captchas).toBe(true);
  // Written beside the file it becomes, then moved into place: the proxy never loads half of one.
  const write = guestCalls.find((g) => g.op === 'write' && g.path === `${CAPTCHA_SOLVER_FILE}.new`)!;
  expect(write.sandboxId).toBe(made.body.sandbox_id);
  expect(write.body).toBe(CAPTCHA_SOLVER_JS);
  expect(write.mode).toBe(0o644);
  // Then moved into place, root's, and proven: the proxy is asked to load it and must log that it did.
  const proved = guestCalls.slice(guestCalls.indexOf(write)).find((g) => g.op === 'solver-prove')!;
  expect(proved.argv![2]).toContain(`chown root:root ${CAPTCHA_SOLVER_FILE}.new`);
  expect(proved.argv![2]).toContain(`mv -f ${CAPTCHA_SOLVER_FILE}.new ${CAPTCHA_SOLVER_FILE}`);
  expect(proved.argv![2]).not.toContain('kill');
  // Two guest calls on the create's path: no wait for the launch directory, which the supervisor made before the proxy.
  expect(guestCalls.filter((g) => g.sandboxId === made.body.sandbox_id && (g.op === 'write' || g.op === 'solver-prove' || (g.op === 'sh' && g.argv![2].includes('until [ -d'))))
    .map((g) => g.op)).toEqual(['write', 'solver-prove']);

  // A proxy that never says it loaded the solver fails the create: no browser answers solve_captchas: true without it.
  solverLoads = false;
  calls.length = 0;
  try {
    const failed = await call(orgA, 'POST', '/v1/browsers', { solve_captchas: true });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('browser_init_failed');
    expect(failed.body.error ?? failed.body.message).toContain('CAPTCHA solver');
    const sid = lastSandbox;
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
  } finally { solverLoads = true; }

  for (const body of [{ solve_captchas: true, web_bot_auth: true }, { solve_captchas: true, fingerprint: false }]) {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
    expect(calls).toEqual([]);
  }
}, 30_000);

dbTest('solve_captchas is stored: reads and the list show it; an org creates at most browsers.solve_captchas_per_hour an hour in a region, deleted ones counted; audited', async () => {
  const { flushAudit } = await import('../audit');
  const { __setConfigValueForTest } = await import('../config');
  await setFlag(true);
  bootState = 'running';
  const org = await makeOrg(pg);
  __setConfigValueForTest(K.BROWSERS_SOLVE_CAPTCHAS_PER_HOUR, 2);
  try {
    const a = await call(org, 'POST', '/v1/browsers', { solve_captchas: true });
    const plain = await call(org, 'POST', '/v1/browsers', {});
    expect([a.status, plain.status]).toEqual([201, 201]);
    // Stored on the browser: GET and the list say it, not only the create's answer.
    expect((await call(org, 'GET', `/v1/browsers/${a.body.id}`)).body.solve_captchas).toBe(true);
    expect((await call(org, 'GET', `/v1/browsers/${plain.body.id}`)).body.solve_captchas).toBe(false);
    const list = await call(org, 'GET', '/v1/browsers');
    expect(Object.fromEntries(list.body.rows.map((b: any) => [b.id, b.solve_captchas]))).toEqual({ [a.body.id]: true, [plain.body.id]: false });
    const [row] = await pg`SELECT solve_captchas FROM browsers WHERE id = ${a.body.id}`;
    expect(row.solve_captchas).toBe(true);
    // A deleted one still counts: making and deleting browsers does not reset the hour.
    expect((await call(org, 'DELETE', `/v1/browsers/${a.body.id}`)).status).toBeLessThan(300);
    const b = await call(org, 'POST', '/v1/browsers', { solve_captchas: true });
    expect(b.status).toBe(201);
    calls.length = 0;
    const over = await call(org, 'POST', '/v1/browsers', { solve_captchas: true });
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('solve_captchas_rate_limited');
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    // Refused before anything was made; a browser without solve_captchas is not held by it.
    expect(calls.some((c) => c.method === 'POST' && c.path === '/')).toBe(false);
    expect((await call(org, 'POST', '/v1/browsers', {})).status).toBe(201);
    // An hour later the oldest leaves the count.
    await pg`UPDATE browsers SET created_at = now() - interval '61 minutes' WHERE id = ${a.body.id}`;
    expect((await call(org, 'POST', '/v1/browsers', { solve_captchas: true })).status).toBe(201);
    // Concurrent creates cannot all pass one count: one under the cap, of three at once exactly one is made.
    await pg`UPDATE browsers SET created_at = now() - interval '61 minutes' WHERE id = ${b.body.id}`;
    const many = await Promise.all([0, 1, 2].map(() => call(org, 'POST', '/v1/browsers', { solve_captchas: true })));
    expect(many.map((r) => r.status).sort()).toEqual([201, 429, 429]);
    // 0 = none at all.
    await pg`UPDATE browsers SET created_at = now() - interval '2 hours' WHERE org_id = ${org}`;
    __setConfigValueForTest(K.BROWSERS_SOLVE_CAPTCHAS_PER_HOUR, 0);
    expect((await call(org, 'POST', '/v1/browsers', { solve_captchas: true })).status).toBe(429);
    // Each create says in the audit whether it asked for solve_captchas, the refusals with their code.
    await flushAudit();
    const audits = await pg`SELECT status, metadata FROM audit_events WHERE org_id = ${org} AND action = 'browser.create' ORDER BY created_at`;
    const asked = audits.filter((r: any) => r.metadata?.solve_captchas === true);
    expect(asked.filter((r: any) => r.status === 'ok')).toHaveLength(4);
    expect(asked.filter((r: any) => r.status === 'error').map((r: any) => r.metadata.code)).toEqual(Array(4).fill('solve_captchas_rate_limited'));
    expect(audits.filter((r: any) => !r.metadata?.solve_captchas)).toHaveLength(2);
  } finally {
    __setConfigValueForTest(K.BROWSERS_SOLVE_CAPTCHAS_PER_HOUR, undefined);
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
}, 60_000);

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
    expect(failed.status).toBe(500);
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

// ── live images (browsers/liveImage.ts) ─────────────────────────────────────

dbTest('live images: off (the default), an in-class create takes the regular template with no live line in its env', async () => {
  const { __setConfigValueForTest } = await import('../config');
  const { __setFleetForTest, liveTemplateName } = await import('../browsers/liveImage');
  await setFlag(true);
  bootState = 'running'; via = 'restore'; calls.length = 0;
  await pg`UPDATE templates SET state = 'deprecated' WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
  // A ready live template is there and every host is Intel: only the flag is off.
  const live = await makeTemplate(pg);
  moreTemplates.push(live);
  await pg`UPDATE templates SET name = ${liveTemplateName('us-en-bare', new Date(Date.now() - 20 * 60_000))}, org_id = NULL, state = 'ready',
             created_at = now() - interval '20 minutes' WHERE id = ${live}`;
  __setFleetForTest([true]);
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    const create = calls.find((c) => c.method === 'POST' && c.path === '/')!.body;
    expect(create.template).toBe(templateId);
    expect(Object.keys(create.envVars).filter((k) => k.startsWith('PT_BROWSER_LIVE'))).toEqual([]);
    // What a create sent before live images: the fingerprint's lines, START and SUM.
    const { PT_BROWSER_SUM: _s, ...rest } = create.envVars;
    expect(create.envVars).toEqual(withEnvSum({ ...rest, PT_BROWSER_START: '1' }));
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    // On for another org only: still the regular template here.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgB]: { browserLiveImage: true } });
    calls.length = 0;
    const r2 = await call(orgA, 'POST', '/v1/browsers', {});
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.template).toBe(templateId);
    await call(orgA, 'DELETE', `/v1/browsers/${r2.body.id}`);
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    __setFleetForTest(null);
    via = 'cold-boot';
  }
}, 30_000);

dbTest('live images: on for the org, an in-class create takes the live template most hosts hold, with the guest\'s checks in its summed env; out of class, a template no host holds or too old, or any host that is not Intel with RDRAND: the regular template', async () => {
  const { __setConfigValueForTest } = await import('../config');
  const { __setFleetForTest, liveTemplateName } = await import('../browsers/liveImage');
  await setFlag(true);
  bootState = 'running'; via = 'restore';
  // A ready host, whose heartbeat lists the live images the seed baker captured there.
  const host = await makeHost(pg, { state: 'ready' });
  const baked: string[] = [];
  const seedLive = async (cls: 'us-en-bare' | 'us-en-managed', ageMs: number, onHost = true) => {
    const id = await makeTemplate(pg);
    moreTemplates.push(id);
    await pg`UPDATE templates SET name = ${liveTemplateName(cls, new Date(Date.now() - ageMs))}, org_id = NULL, state = 'ready',
               created_at = now() - ${`${Math.round(ageMs / 1000)} seconds`}::interval WHERE id = ${id}`;
    if (onHost) baked.push(id);
    await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: baked.map((t) => ({ name: `stateful-${t}` })) })} WHERE id = ${host}`;
    return id;
  };
  const created = async (body: object) => {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(201);
    const c = calls.find((x) => x.method === 'POST' && x.path === '/')!.body;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return c;
  };
  await pg`UPDATE templates SET state = 'deprecated' WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
  // Too old (25 h), then the one that serves (2 h), then one just baked that no host holds yet.
  await seedLive('us-en-bare', 25 * 3_600_000);
  const bare = await seedLive('us-en-bare', 2 * 3_600_000);
  const fresh = await seedLive('us-en-bare', 2 * 60_000, false);
  const managed = await seedLive('us-en-managed', 60_000);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true } });
  __setFleetForTest([true, true]);
  try {
    const t0 = Math.floor(Date.now() / 1000);
    const c = await created({});
    expect(c.template).toBe(bare);
    expect(c.envVars).toMatchObject({ PT_BROWSER_LIVE: '1', PT_BROWSER_LIVE_MAX_AGE_S: '86400', PT_BROWSER_START: '2' });
    // The control plane's clock, which the guest counts the image's age to and waits for.
    expect(Number(c.envVars.PT_BROWSER_LIVE_NOW)).toBeGreaterThanOrEqual(t0);
    expect(Number(c.envVars.PT_BROWSER_LIVE_NOW)).toBeLessThanOrEqual(t0 + 5);
    expect(Object.keys(c.envVars).filter((k) => /LIVE_(VENDORS|SELFTEST)/.test(k))).toEqual([]);
    // The live lines are in the whole-env sum the guest checks before it uses the live Chromium.
    const { PT_BROWSER_SUM: _s, ...rest } = c.envVars;
    expect(c.envVars).toEqual(withEnvSum(rest));
    // The managed proxy's class.
    // (The exit is in the US: a managed exit outside the country asked for is refused, so the lookup says US.)
    const lookupBefore = proxyAnswer;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"198.51.100.77","country":"US","timezone":"America/New_York"}}';
    // A fingerprint that names its place does not move with the exit, so the live Chromium's identity is settled
    // at the create (a US exit has several zones: an unplaced fingerprint is redrawn at its exit, which a live image cannot do).
    const m = await created({ proxy: { type: 'managed', country: 'us' }, fingerprint: { timezone: 'America/New_York' } });
    proxyAnswer = lookupBefore;
    expect(m.template).toBe(managed);
    expect(m.envVars.PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
    // Out of class: another locale, platform or country, no fingerprint, restricted CDP, console events.
    for (const body of [{ fingerprint: { locale: 'fr-FR' } }, { fingerprint: { platform: 'windows' } }, { fingerprint: { country: 'GB' } },
      { fingerprint: false }, { cdp_access: 'restricted' }, { console_events: true }]) {
      const x = await created(body);
      expect(x.template).toBe(templateId);
      expect(Object.keys(x.envVars ?? {}).filter((k) => k.startsWith('PT_BROWSER_LIVE'))).toEqual([]);
    }
    // One ready host that does not qualify (AMD, or Intel without RDRAND, or not reported): the
    // regular template for every create; there is no way to let it in.
    __setFleetForTest([true, false]);
    expect((await created({})).template).toBe(templateId);
    __setFleetForTest([]);
    expect((await created({})).template).toBe(templateId);
    __setFleetForTest([true, true]);
    // The newest one, captured on one host while the one before is on two: the one before serves
    // (no herd onto the first host); once as many hold the newest, it does.
    const other = await makeHost(pg, { state: 'ready' });
    try {
      baked.push(fresh);
      await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: baked.map((t) => ({ name: `stateful-${t}` })) })} WHERE id = ${host}`;
      await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: [{ name: `stateful-${bare}` }] })} WHERE id = ${other}`;
      expect((await created({})).template).toBe(bare);
      await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: [{ name: `stateful-${bare}` }, { name: `stateful-${fresh}` }] })} WHERE id = ${other}`;
      expect((await created({})).template).toBe(fresh);
    } finally { await pg`DELETE FROM hosts WHERE id = ${other}`; }
    // The org switched off while the flag is on: the regular template.
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: false } });
    expect((await created({})).template).toBe(templateId);
  } finally {
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    for (const k of [K.ORG_OVERRIDES, K.BROWSERS_LIVE_IMAGE]) __setConfigValueForTest(k, undefined);
    __setFleetForTest(null);
    via = 'cold-boot';
  }
}, 60_000);

dbTest('live images on any CPU: granted to the org, hosts that are not Intel with RDRAND serve, and the summed env asks the guest to reseed; the grant without live images, or for another org, changes nothing', async () => {
  const { __setConfigValueForTest } = await import('../config');
  const { __setFleetForTest, liveTemplateName } = await import('../browsers/liveImage');
  await setFlag(true);
  bootState = 'running'; via = 'restore';
  await pg`UPDATE templates SET state = 'deprecated' WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
  const host = await makeHost(pg, { state: 'ready' });
  const live = await makeTemplate(pg);
  moreTemplates.push(live);
  await pg`UPDATE templates SET name = ${liveTemplateName('us-en-bare', new Date(Date.now() - 3_600_000))}, org_id = NULL, state = 'ready',
             created_at = now() - interval '1 hour' WHERE id = ${live}`;
  await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: [{ name: `stateful-${live}` }] })} WHERE id = ${host}`;
  const created = async () => {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    const c = calls.find((x) => x.method === 'POST' && x.path === '/')!.body;
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
    return c;
  };
  const anyCpu = (c: { envVars?: Record<string, string> }) => c.envVars?.PT_BROWSER_LIVE_ANY_CPU;
  // Every ready host is AMD (none qualifies).
  __setFleetForTest([false, false]);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true } });
    expect((await created()).template).toBe(templateId);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImageAnyCpu: true } });
    expect((await created()).template).toBe(templateId);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true }, [orgB]: { browserLiveImageAnyCpu: true } });
    expect((await created()).template).toBe(templateId);
    // Both for the org: the live template, and the guest is asked to reseed (in the whole-env sum).
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true, browserLiveImageAnyCpu: true } });
    const c = await created();
    expect(c.template).toBe(live);
    expect(c.envVars).toMatchObject({ PT_BROWSER_LIVE: '1', PT_BROWSER_LIVE_ANY_CPU: '1', PT_BROWSER_START: '2' });
    const { PT_BROWSER_SUM: _s, ...rest } = c.envVars;
    expect(c.envVars).toEqual(withEnvSum(rest));
    // The flag grants it to every org that has live images.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true } });
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_ANY_CPU, true);
    expect(anyCpu(await created())).toBe('1');
    // No ready host at all: the regular template, granted or not.
    __setFleetForTest([]);
    expect((await created()).template).toBe(templateId);
    // Intel hosts: live either way; the guest reseeds only when granted.
    __setFleetForTest([true]);
    expect(anyCpu(await created())).toBe('1');
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_ANY_CPU, undefined);
    const i = await created();
    expect(i.template).toBe(live);
    expect(anyCpu(i)).toBeUndefined();
  } finally {
    for (const k of [K.ORG_OVERRIDES, K.BROWSERS_LIVE_IMAGE_ANY_CPU]) __setConfigValueForTest(k, undefined);
    __setFleetForTest(null);
    via = 'cold-boot';
    await pg`DELETE FROM hosts WHERE id = ${host}`;
  }
}, 60_000);

dbTest('live images: a live template gone between the lookup and the create (404, 409): the browser starts on the regular template, with the env of a create without live images', async () => {
  const { __setConfigValueForTest } = await import('../config');
  const { __setFleetForTest, liveTemplateName } = await import('../browsers/liveImage');
  await setFlag(true);
  bootState = 'running'; via = 'restore';
  await pg`UPDATE templates SET state = 'deprecated' WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
  const host = await makeHost(pg, { state: 'ready' });
  const live = await makeTemplate(pg);
  moreTemplates.push(live);
  await pg`UPDATE templates SET name = ${liveTemplateName('us-en-bare', new Date(Date.now() - 3_600_000))}, org_id = NULL, state = 'ready',
             created_at = now() - interval '1 hour' WHERE id = ${live}`;
  await pg`UPDATE hosts SET metadata = ${pg.json({ snapshotTemplates: [{ name: `stateful-${live}` }] })} WHERE id = ${host}`;
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { browserLiveImage: true } });
  __setFleetForTest([true]);
  goneTemplate = live;
  try {
    calls.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', {});
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('running');
    const creates = calls.filter((c) => c.method === 'POST' && c.path === '/').map((c) => c.body);
    expect(creates.map((c) => c.template)).toEqual([live, templateId]);
    expect(Object.keys(creates[1].envVars).filter((k) => k.startsWith('PT_BROWSER_LIVE'))).toEqual([]);
    const { PT_BROWSER_SUM: _s, ...rest } = creates[1].envVars;
    expect(creates[1].envVars).toEqual(withEnvSum(rest));
    await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    goneTemplate = null;
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    __setFleetForTest(null);
    via = 'cold-boot';
    await pg`DELETE FROM hosts WHERE id = ${host}`;
  }
}, 30_000);

dbTest('a template still being copied to the region: 409 with its state and Retry-After, no browser left, and the same create with the same key succeeds once it lands', async () => {
  const key = `replicating-${Date.now()}`;
  const create = () => appAs(orgA).request('/v1/browsers', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ name: 'replicating' }),
  });
  notResident = true;
  try {
    const r = await create();
    const body = await r.json() as any;
    expect([r.status, body.code, body.state, body.retry_after_s]).toEqual([409, 'template_not_resident', 'replicating', 15]);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(15);
    expect(await pg`SELECT id FROM browsers WHERE org_id = ${orgA} AND idempotency_key = ${key}`).toHaveLength(0);
  } finally {
    notResident = false;
  }
  const again = await create();
  const made = await again.json() as any;
  expect(again.status).toBe(201);
  await call(orgA, 'DELETE', `/v1/browsers/${made.id}`);
}, 30_000);

const profileRecord = async (profileId: string, country: string) =>
  ((await pg`SELECT value->'n' AS n FROM region_state WHERE key = ${profileExitStateKey(orgA, profileId, targetOf({ country: country.toLowerCase() }))}`)[0]?.n ?? null) as number | null;
/** The profile's record as { n, u } (u: unplaced refusals in a row on n), or null. */
const profileState = async (profileId: string, country: string) => {
  const v = (await pg`SELECT value FROM region_state WHERE key = ${profileExitStateKey(orgA, profileId, targetOf({ country: country.toLowerCase() }))}`)[0]?.value;
  return v ? { n: v.n ?? null, u: v.u ?? 0 } : null;
};
const UNPLACED_LOOKUP = '{"ok":true,"status":429,"body":null}';

dbTest('a profile whose exits were all elsewhere starts its next browser past every exit it tried', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-refused' });
  const made: string[] = [];
  try {
    // Exits 0, 1 and 2 of the profile's session are in Portugal for days (the provider keeps each
    // key's exit); exit 3 is in the US.
    calls.length = 0; pushes.length = 0;
    exitBySession = [LISBON, LISBON, LISBON, US_EXIT];
    const refused = await call(orgA, 'POST', '/v1/browsers', { name: 'refused-profile', profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([refused.status, refused.body.code]).toEqual([500, 'proxy_exit_country_mismatch']);
    expect(refused.body.error).toContain("the profile's next browser starts on exits not tried here: create it again, or ask for another country");
    expect(pushes).toHaveLength(2);
    // Recorded past the last exit tried (2), though no exit was accepted.
    expect(await profileRecord(pid, 'US')).toBe(3);
    // The next browser from the profile starts there, and is served without a move.
    calls.length = 0; pushes.length = 0;
    const next = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(next.status).toBe(201);
    made.push(next.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: next.body.id, browser_profile_id: pid, residentialSession: 3, browserBillingHeld: true });
    expect(next.body.proxy.exit_ip).toBe('198.51.100.60');
    expect(pushes).toEqual([]);
    expect(await profileRecord(pid, 'US')).toBe(3);
  } finally {
    exitBySession = null;
    for (const id of made) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name = 'refused-profile'`;
    await pg`DELETE FROM region_state WHERE key LIKE 'residential.exit.%' AND value->>'orgId' = ${orgA}`;
  }
}, 30_000);

dbTest('an exit no lookup places fails the create with 503 proxy_exit_unverified and a Retry-After; the profile moves on only after two in a row', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-unplaced' });
  const made: string[] = [];
  try {
    guestCalls.length = 0; pushes.length = 0;
    // The profile's exit 0 is one ipinfo.io rate limits while get.geojs.io is down; exit 1 is in the US.
    exitBySession = [UNPLACED_LOOKUP, US_EXIT];
    fallbackAnswer = '{"ok":true,"status":503,"body":null}';
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'unplaced', profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([r.status, r.body.code]).toEqual([503, 'proxy_exit_unverified']);
    expect(r.body.error).toContain('Create the browser again in a moment');
    // A Retry-After, so a client that retries a 503 waits instead of creating again at once.
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(30);
    expect(guestCalls.filter((g) => g.op === 'proxy-probe' && !isDoh(g.path)).map((g) => g.path)).toStrictEqual([GEO_LOOKUP_URL, GEO_FALLBACK_URL, GEO_LOOKUP_URL, GEO_FALLBACK_URL]);
    expect(pushes).toEqual([]);
    const [row] = await pg`SELECT sandbox_id, failed_at FROM browsers WHERE org_id = ${orgA} AND name = 'unplaced'`;
    expect(row.failed_at).toBeTruthy();
    expect(await sessionOfRow(row.sandbox_id)).toBeNull();
    // The profile keeps the exit after one such refusal, counted against it.
    expect(await profileState(pid, 'US')).toEqual({ n: 0, u: 1 });
    // A second in a row on the same exit moves the profile past it.
    calls.length = 0;
    const again = await call(orgA, 'POST', '/v1/browsers', { name: 'unplaced-2', profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([again.status, again.body.code]).toEqual([503, 'proxy_exit_unverified']);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: expect.any(String), browser_profile_id: pid, browserBillingHeld: true });
    expect(await profileState(pid, 'US')).toEqual({ n: 1, u: 0 });
    // The next browser starts on exit 1, in the US, and is served without a move.
    calls.length = 0; pushes.length = 0;
    const next = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(next.status).toBe(201);
    made.push(next.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: next.body.id, browser_profile_id: pid, residentialSession: 1, browserBillingHeld: true });
    expect(pushes).toEqual([]);
  } finally {
    exitBySession = null;
    proxyAnswer = '{"ok":true,"status":200,"body":{"ip":"203.0.113.7","country":"DE","timezone":"Europe/Berlin"}}';
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    for (const id of made) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name IN ('unplaced', 'unplaced-2')`;
    await pg`DELETE FROM region_state WHERE key LIKE 'residential.exit.%' AND value->>'orgId' = ${orgA}`;
  }
}, 30_000);

dbTest('a profile browser that moved before its exit went unplaced records the exit it reached', async () => {
  await setFlag(true);
  bootState = 'running'; cdpUp = true;
  const { body: { id: pid } } = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'exit-moved-unplaced' });
  const made: string[] = [];
  try {
    // Exit 0 is in Portugal, exit 1 cannot be placed, exit 2 is in the US.
    exitBySession = [LISBON, UNPLACED_LOOKUP, US_EXIT];
    fallbackAnswer = '{"ok":true,"status":503,"body":null}';
    pushes.length = 0;
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'moved-unplaced', profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect([r.status, r.body.code]).toEqual([503, 'proxy_exit_unverified']);
    expect(r.body.error).toContain('(the exits before it were in: PT)');
    expect(pushes).toHaveLength(1);
    // Not back to exit 0, which is known to be elsewhere: the exit it reached, counted once.
    expect(await profileState(pid, 'US')).toEqual({ n: 1, u: 1 });
    // Its next browser starts there; unplaced again, the profile moves on to exit 2.
    const again = await call(orgA, 'POST', '/v1/browsers', { name: 'moved-unplaced-2', profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(again.body.code).toBe('proxy_exit_unverified');
    expect(await profileState(pid, 'US')).toEqual({ n: 2, u: 0 });
    calls.length = 0;
    const next = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, proxy: { type: 'managed', country: 'US' } });
    expect(next.status).toBe(201);
    made.push(next.body.id);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.service).toEqual({ browser_id: next.body.id, browser_profile_id: pid, residentialSession: 2, browserBillingHeld: true });
  } finally {
    exitBySession = null;
    fallbackAnswer = '{"ok":true,"status":200,"body":null}';
    for (const id of made) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`);
    await pg`DELETE FROM browsers WHERE org_id = ${orgA} AND name IN ('moved-unplaced', 'moved-unplaced-2')`;
    await pg`DELETE FROM region_state WHERE key LIKE 'residential.exit.%' AND value->>'orgId' = ${orgA}`;
  }
}, 30_000);

// Deleted while the create waits for Chromium: the create answers 404 at once (the CDP wait sees
// its sandbox gone), not after the whole 90 s wait the edge cut off (e2e 2026-12-03, 3 of 3).
dbTest('a browser deleted while its create waits for Chromium answers 404 at once', async () => {
  cdpUp = false;
  try {
    const t0 = Date.now();
    const pending = call(orgA, 'POST', '/v1/browsers', { name: 'deleted-mid-create' });
    let id: string | undefined;
    for (let i = 0; i < 100 && !id; i++) {
      const [row] = await pg`SELECT id FROM browsers WHERE org_id = ${orgA} AND name = 'deleted-mid-create' AND sandbox_id IS NOT NULL AND deleted_at IS NULL`;
      id = row?.id;
      if (!id) await Bun.sleep(50);
    }
    expect(id).toBeDefined();
    expect((await call(orgA, 'DELETE', `/v1/browsers/${id}`)).status).toBe(200);
    const r = await pending;
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    expect(Date.now() - t0).toBeLessThan(15_000);
  } finally { cdpUp = true; }
}, 30_000);

// A resume whose machine does not come back: 500 browser_failed (readable through the edge, which
// swaps 502/504 bodies), and the browser reads failed, not 'still running'.
dbTest('a resume whose sandbox fails to start answers browser_failed and the browser reads failed', async () => {
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'resume-fails' });
  expect(made.status).toBe(201);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${made.body.sandbox_id}`;
  resumeState = 'failed-start';
  try {
    const r = await call(orgA, 'POST', `/v1/browsers/${made.body.id}/resume`);
    expect([r.status, r.body.code]).toEqual([500, 'browser_failed']);
    expect(r.body.error).toContain('Delete it and create a new one');
    expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.status).toBe('failed');
  } finally {
    resumeState = 'running';
    await call(orgA, 'DELETE', `/v1/browsers/${made.body.id}`);
  }
}, 120_000);

dbTest('the CAPTCHA report of a deleted browser is still read, as its GET is (the docs read it after a trial); a solve on it is not', async () => {
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'captcha-report-after-delete' });
  expect(r.status).toBe(201);
  expect((await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`)).status).toBe(200);
  // Dev 2026-12-06: 404 once deleted, while GET /v1/browsers/:id still answered 200 with its usage.
  const rep = await call(orgA, 'GET', `/v1/browsers/${r.body.id}/captcha`);
  expect(rep.status).toBe(200);
  expect(rep.body.totals).toMatchObject({ solved: 0, failed: 0, spend_usd: 0 });
  expect((await call(orgB, 'GET', `/v1/browsers/${r.body.id}/captcha`)).status).toBe(404);
  expect((await call(orgA, 'POST', `/v1/browsers/${r.body.id}/captcha/solve`, {})).status).toBe(404);
});

// Instant release (flags.browser_instant_release, limits.org_overrides[org].browserInstantRelease).
const deletedEvents = async (id: string) =>
  Number((await pg`SELECT count(*)::int AS n FROM browser_events WHERE browser_id = ${id} AND type = 'browser.deleted'`)[0].n);
const sandboxGone = async (sid: string) => !!(await pg`SELECT deleted_at FROM sandboxes WHERE id = ${sid}`)[0]?.deleted_at;
async function until(what: string, ok: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

dbTest('instant release: DELETE answers deleting before the sandbox goes, a read shows deleting then deleted, browser.deleted once it is gone; an org without it waits', async () => {
  await setFlag(true);
  bootState = 'running';
  const overrides = (v: unknown) => setConfig(K.ORG_OVERRIDES, v, 'browsers.int.test');
  let open: () => void = () => {};
  try {
    await overrides({ [orgA]: { browserInstantRelease: true } }); await loadConfig();
    const b = await call(orgA, 'POST', '/v1/browsers', { name: 'instant' });
    expect(b.status).toBe(201);
    const { id, sandbox_id: sid } = b.body;
    deleteGate = new Promise<void>((r) => { open = r; });
    // Answered while the sandbox delete is held: the answer never waited for it.
    const del = await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ id, status: 'deleting' });
    expect(await sandboxGone(sid)).toBe(false);
    expect((await call(orgA, 'GET', `/v1/browsers/${id}`)).body.status).toBe('deleting');
    expect((await call(orgA, 'GET', '/v1/browsers')).body.rows.map((r: any) => r.id)).not.toContain(id);
    expect(await deletedEvents(id)).toBe(0);
    // A second DELETE meanwhile sweeps itself and answers once the sandbox is gone.
    const again = call(orgA, 'DELETE', `/v1/browsers/${id}`);
    open(); deleteGate = null;
    expect((await again).body).toEqual({ id, status: 'deleted' });
    await until('the background release', async () => (await sandboxGone(sid)) && (await deletedEvents(id)) === 1);
    expect((await call(orgA, 'GET', `/v1/browsers/${id}`)).body.status).toBe('deleted');
    expect(await deletedEvents(id)).toBe(1);

    // Org B has no grant: its DELETE waits for the sandbox and answers deleted, as before.
    const c = await call(orgB, 'POST', '/v1/browsers', { name: 'sync' });
    expect(c.status).toBe(201);
    const d = await call(orgB, 'DELETE', `/v1/browsers/${c.body.id}`);
    expect(d.body).toEqual({ id: c.body.id, status: 'deleted' });
    expect(await sandboxGone(c.body.sandbox_id)).toBe(true);
    expect(await deletedEvents(c.body.id)).toBe(1);

    // Under the flag, an org switched off waits too.
    await setConfig(K.BROWSER_INSTANT_RELEASE, true, 'browsers.int.test');
    await overrides({ [orgA]: { browserInstantRelease: false } }); await loadConfig();
    const e = await call(orgA, 'POST', '/v1/browsers', { name: 'switched-off' });
    expect((await call(orgA, 'DELETE', `/v1/browsers/${e.body.id}`)).body.status).toBe('deleted');
    expect(await sandboxGone(e.body.sandbox_id)).toBe(true);
  } finally {
    open(); deleteGate = null;
    await setConfig(K.BROWSER_INSTANT_RELEASE, false, 'browsers.int.test');
    await overrides({}); await loadConfig();
  }
});

dbTest('instant release: a teardown that did not land is retried by retryLostReleases past the grace, once', async () => {
  await setFlag(true);
  bootState = 'running';
  const overrides = (v: unknown) => setConfig(K.ORG_OVERRIDES, v, 'browsers.int.test');
  try {
    await overrides({ [orgA]: { browserInstantRelease: true } }); await loadConfig();
    const b = await call(orgA, 'POST', '/v1/browsers', { name: 'lost' });
    const { id, sandbox_id: sid } = b.body;
    sandboxDeleteRefused = true;
    const del = await call(orgA, 'DELETE', `/v1/browsers/${id}`);
    expect(del.body).toEqual({ id, status: 'deleting' });
    // The background sandbox delete was refused: the browser stays deleted, its sandbox live.
    await until('the refused background delete', async () => calls.some((x) => x.method === 'DELETE' && x.path === `/${sid}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(await sandboxGone(sid)).toBe(false);
    expect((await call(orgA, 'GET', `/v1/browsers/${id}`)).body.status).toBe('deleting');
    sandboxDeleteRefused = false;
    // Inside the grace the sweep leaves it to the release.
    expect((await retryLostReleases()).released).not.toContain(id);
    expect(await sandboxGone(sid)).toBe(false);
    // Past it, the sweep deletes the sandbox and records browser.deleted, once.
    const later = new Date(Date.now() + LOST_RELEASE_GRACE_MS + 1000);
    expect((await retryLostReleases(later)).released).toContain(id);
    expect(await sandboxGone(sid)).toBe(true);
    expect(await deletedEvents(id)).toBe(1);
    expect((await call(orgA, 'GET', `/v1/browsers/${id}`)).body.status).toBe('deleted');
    expect((await retryLostReleases(later)).released).not.toContain(id);
    expect(await deletedEvents(id)).toBe(1);
  } finally {
    sandboxDeleteRefused = false;
    await overrides({}); await loadConfig();
  }
});

dbTest('a sandbox create that answers 503 after making the sandbox: the browser fails and its sandbox is deleted, never left running without a row', async () => {
  await setFlag(true);
  bootState = 'running';
  calls.length = 0;
  errorAfterCreate = true;
  let r: Awaited<ReturnType<typeof call>>;
  try { r = await call(orgA, 'POST', '/v1/browsers', { name: 'error-after-create' }); }
  finally { errorAfterCreate = false; }
  expect(r.status).toBeGreaterThanOrEqual(500);
  const sid = lastSandbox;
  const [s] = await pg`SELECT deleted_at, metadata->>'browser_id' AS bid FROM sandboxes WHERE id = ${sid}`;
  expect(s.bid).toBeTruthy();
  // The sandbox the create made is deleted through the sandbox route, and the browser row stays, failed.
  expect(s.deleted_at).not.toBeNull();
  expect(calls.some((x) => x.method === 'DELETE' && x.path === `/${sid}`)).toBe(true);
  const [b] = await pg`SELECT failed_at, sandbox_id FROM browsers WHERE id = ${s.bid}`;
  expect(b).toBeTruthy();
  expect(b.failed_at).not.toBeNull();
  expect(b.sandbox_id).toBe(sid);
});
