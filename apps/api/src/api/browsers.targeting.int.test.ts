// POST /v1/browsers with a targeted managed proxy against real Postgres
// (residentialTargeting.ts, browsers/proxy.ts): the sandbox create carries the
// state, city, ASN and mobile pool as its residential policy; a targeted state
// sets the fingerprint's timezone before Chromium starts (no restart); a city
// whose zone no state names lets the fingerprint follow the exit the lookup
// found; reads report the exit's city and region and whether they matched, best
// effort, without failing the create on a mismatch; a malformed field and a
// combination no configured provider serves are 400s before any sandbox exists.
// The sandbox layer is faked at internalRequest and the guest at execInvm, as
// in browsers.int.test.ts; the browsers table and the service are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';

const ENV = ['RESIDENTIAL_PROXY_PROVIDERS', 'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD', 'MASSIVE_PROXY_USERNAME', 'MASSIVE_API_KEY'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  RESIDENTIAL_PROXY_PROVIDERS: 'iproyal,massive',
  IPROYAL_PROXY_USERNAME: 'u', IPROYAL_PROXY_PASSWORD: 'p', MASSIVE_PROXY_USERNAME: 'm', MASSIVE_API_KEY: 'k',
});

const pg = intPg();
const calls: { method: string; path: string; body?: any }[] = [];
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ method, path, body });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE') {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The exit-IP lookup through the managed exit answers `lookup`; every other probe (the exit check) answers.
let lookup: unknown = { ip: '198.51.100.30', country: 'US', timezone: 'America/Los_Angeles', city: 'Los Angeles', region: 'California' };
const guest: { op: string; path?: string; body?: string; argv?: string[] }[] = [];
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sid: string, cmd: string[]) => {
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) {
      const url = /'([^']+)'$/.exec(cmd[2])?.[1];
      guest.push({ op: 'probe', path: url });
      const body = url === GEO_LOOKUP_URL ? lookup : null;
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body }) + '\n' };
    }
    if (cmd[0] === 'sh' && /pt-browser-launch|chromium\*/.test(cmd[2] ?? '')) { guest.push({ op: 'sh', argv: cmd }); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'sh' && cmd[2]?.includes('*--disable-quic*')) return { ok: true, exit_code: 0, stdout: '' };
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) return { ok: true, exit_code: 0, stdout: '' };
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async (_sid: string, path: string, body: Uint8Array) => { guest.push({ op: 'write', path, body: new TextDecoder().decode(body) }); },
  deletePath: async () => ({ ok: true }),
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H().post('/from-image', (c: any) => c.json({ error: 'unused' }, 500)) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { GEO_LOOKUP_URL } = await import('../browsers/proxy');
const { K, loadConfig, setConfig } = await import('../config');

let org = '';
let templateId = '';
const call = async (method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
const sandboxCreate = () => calls.find((c) => c.method === 'POST' && c.path === '/');
/** The zone Chromium runs with: the launch files' when the exit made the fingerprint move (a redraw
 *  writes them and restarts Chromium), else the create's own env. A city's first draw is any zone of
 *  the country, so it may already be the exit's: then nothing is written, and the create's env has it. */
const launchedTz = () => {
  const env = guest.find((g) => g.op === 'write' && g.path?.endsWith('/env'))?.body;
  return env ? /TZ=(\S+)/.exec(env)?.[1] : sandboxCreate()?.body.envVars?.PT_BROWSER_TZ;
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.targeting.int.test');
  await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, true, 'browsers.targeting.int.test');
  await loadConfig();
});
afterAll(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.targeting.int.test');
  await pg`DELETE FROM app_config WHERE key = ${K.RESIDENTIAL_TARGETING_ENABLED}`;
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('a targeted state alone: the fingerprint runs in the state\'s zone from the start, with no restart', async () => {
  calls.length = 0; guest.length = 0;
  lookup = { ip: '198.51.100.29', country: 'US', timezone: 'America/Los_Angeles', city: 'Sacramento', region: 'California' };
  const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', state: 'US-CA' } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  // The state names the zone: the fingerprint is drawn in it before Chromium starts, and the
  // proxy's switches ride on the env (no launch file, no restart).
  const env = sandboxCreate()!.body.envVars;
  expect(env.PT_BROWSER_TZ).toBe('America/Los_Angeles');
  expect(env.PT_BROWSER_LAUNCH_FLAGS).toContain('--disable-quic');
  expect(guest.some((g) => g.op === 'write' && g.path?.endsWith('/flags'))).toBe(false);
  expect([r.body.proxy.state, r.body.proxy.exit_region, r.body.proxy.exit_in_target]).toEqual(['US-CA', 'California', true]);
  await call('DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('a targeted state and city: the sandbox carries the targeting, the fingerprint follows the exit, reads show it', async () => {
  calls.length = 0; guest.length = 0;
  lookup = { ip: '198.51.100.30', country: 'US', timezone: 'America/Los_Angeles', city: 'Los Angeles', region: 'California' };
  const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', state: 'US-CA', city: 'Los Angeles', network: 'mobile' } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(sandboxCreate()!.body.network).toEqual({ residential_proxy: { country: 'us', state: 'US-CA', city: 'Los Angeles', network: 'mobile' } });
  // A city follows the exit: Chromium runs the lookup's zone.
  expect(launchedTz()).toBe('America/Los_Angeles');
  expect(r.body.proxy).toEqual({
    type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.30', country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US',
    state: 'US-CA', city: 'Los Angeles', asn: null, network: 'mobile', exit_city: 'Los Angeles', exit_region: 'California', exit_asn: null, exit_in_target: true,
  });
  const read = await call('GET', `/v1/browsers/${r.body.id}`);
  expect(read.body.proxy).toEqual(r.body.proxy);
  await call('DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('an exit elsewhere in the country is served and reported, not refused: city and state are best effort', async () => {
  calls.length = 0; guest.length = 0;
  lookup = { ip: '198.51.100.31', country: 'US', timezone: 'America/Los_Angeles', city: 'Fresno', region: 'California' };
  const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', state: 'US-CA', city: 'Los Angeles', network: 'mobile' } });
  expect(r.status).toBe(201);
  expect(r.body.status).toBe('running');
  expect([r.body.proxy.exit_city, r.body.proxy.exit_region, r.body.proxy.exit_in_target]).toEqual(['Fresno', 'California', false]);
  await call('DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('a city whose zone no state names: the fingerprint follows the exit the lookup found', async () => {
  calls.length = 0; guest.length = 0;
  lookup = { ip: '198.51.100.32', country: 'US', timezone: 'America/Denver', city: 'Denver', region: 'Colorado' };
  const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Denver' } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(sandboxCreate()!.body.network).toEqual({ residential_proxy: { country: 'us', city: 'Denver' } });
  // Follows the exit: Chromium runs the lookup's zone (drawn again for it when the first draw had another).
  expect(launchedTz()).toBe('America/Denver');
  expect(r.body.proxy.timezone).toBe('America/Denver');
  expect([r.body.proxy.exit_city, r.body.proxy.exit_in_target]).toEqual(['Denver', true]);
  await call('DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('no targeting: the create and the read are exactly what they were', async () => {
  calls.length = 0; guest.length = 0;
  lookup = { ip: '198.51.100.33', country: 'US', timezone: 'America/Chicago', city: 'Chicago', region: 'Illinois' };
  const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'us' } });
  expect(r.status).toBe(201);
  expect(sandboxCreate()!.body.network).toEqual({ residential_proxy: { country: 'us' } });
  expect(r.body.proxy).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.33', country: 'US', timezone: 'America/Chicago', locale: 'en-US' });
  await call('DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('L6: a city follows the exit\'s zone even where its state has another (El Paso, TX), the state\'s only as a fallback', async () => {
  for (const [tz, want] of [['America/Denver', 'America/Denver'], [null, 'America/Chicago']] as const) {
    calls.length = 0; guest.length = 0;
    lookup = { ip: '198.51.100.34', country: 'US', ...(tz ? { timezone: tz } : {}), city: 'El Paso', region: 'Texas' };
    const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', state: 'US-TX', city: 'El Paso' } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // Not settled at create from the state's zone (the quick path writes no launch files): the
    // fingerprint is drawn again for the exit, and its zone written to the launch files.
    expect(launchedTz()).toBe(want);
    expect(r.body.proxy.timezone).toBe(want);
    await call('DELETE', `/v1/browsers/${r.body.id}`);
  }
}, 60_000);

dbTest('L5: with residential.targeting_enabled off, a targeted proxy is a 400 before any sandbox; a country alone is not', async () => {
  await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, false, 'browsers.targeting.int.test');
  await loadConfig();
  try {
    calls.length = 0;
    const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Austin' } });
    expect([r.status, r.body.code]).toEqual([400, 'residential_targeting_unsupported']);
    expect(r.body.error).toContain('residential.targeting_enabled');
    expect(sandboxCreate()).toBeUndefined();
    lookup = { ip: '198.51.100.35', country: 'US', timezone: 'America/Chicago' };
    const plain = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' } });
    expect(plain.status).toBe(201);
    await call('DELETE', `/v1/browsers/${plain.body.id}`);
  } finally {
    await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, true, 'browsers.targeting.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest('a malformed field, or a combination no configured provider serves, is a 400 before any sandbox', async () => {
  calls.length = 0;
  const cases: Array<[unknown, number, string, string]> = [
    [{ type: 'managed', country: 'US', state: 'US-ZZ' }, 400, 'proxy_invalid', 'state US-ZZ is not an ISO 3166-2 subdivision of US'],
    [{ type: 'managed', country: 'DE', state: 'US-CA' }, 400, 'proxy_invalid', 'state US-CA is not in country DE'],
    [{ type: 'managed', city: 'Paris' }, 400, 'proxy_invalid', 'city needs a country'],
    [{ type: 'managed', country: 'US', asn: 'ASX' }, 400, 'proxy_invalid', 'autonomous system number'],
    [{ type: 'managed', country: 'FR', city: 'P\u0430ris' }, 400, 'proxy_invalid', 'mixes Latin and Cyrillic letters'],
    // M2: a city with no ASCII form never reaches IPRoyal as an empty _city-, nor Massive as a name that cannot match.
    [{ type: 'managed', country: 'RU', city: 'Москва' }, 400, 'residential_targeting_unsupported', 'iproyal: a city name in Latin letters'],
    // iproyal (no ASN) and massive (ASNs up to 65536) are configured here.
    [{ type: 'managed', country: 'US', asn: 200454 }, 400, 'residential_targeting_unsupported',
      'proxy: no residential provider on this deployment can target country US, ASN 200454 (iproyal: no ASN targeting; massive: ASNs up to 65536)'],
  ];
  for (const [proxy, status, code, error] of cases) {
    const r = await call('POST', '/v1/browsers', { proxy });
    expect([r.status, r.body.code]).toEqual([status, code]);
    expect(r.body.error).toContain(error);
  }
  expect(calls.some((c) => c.method === 'POST' && c.path === '/')).toBe(false);
  expect(Number((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org} AND deleted_at IS NULL`)[0]!.n)).toBe(0);
});

// A refused create keeps its browser row as failed (failed_at, last_error), as for a dead exit.
const liveBrowsers = async () => Number((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org} AND deleted_at IS NULL AND failed_at IS NULL`)[0]!.n);
const liveSandboxes = async () => Number((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org} AND deleted_at IS NULL`)[0]!.n);

dbTest('re-review 2: an exit in another AS is not handed out (502 proxy_exit_asn_mismatch, cleaned up); one in the AS reads exit_in_target true', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = 'massive';
  try {
    calls.length = 0; guest.length = 0;
    const [b0, s0] = [await liveBrowsers(), await liveSandboxes()];
    lookup = { ip: '198.51.100.40', country: 'US', timezone: 'America/New_York', org: 'AS701 Verizon Business' };
    const bad = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', asn: 7922 } });
    expect([bad.status, bad.body.code]).toEqual([500, 'proxy_exit_asn_mismatch']);
    expect(bad.body.error).toContain('AS701, not AS7922');
    // The browser failed and its sandbox is gone, as for a dead exit.
    expect([await liveBrowsers(), await liveSandboxes()]).toEqual([b0, s0]);

    lookup = { ip: '198.51.100.41', country: 'US', timezone: 'America/New_York', org: 'AS7922 Comcast Cable Communications, LLC' };
    const ok = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', asn: 7922 } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect([ok.body.proxy.asn, ok.body.proxy.exit_asn, ok.body.proxy.exit_in_target]).toEqual([7922, 7922, true]);
    await call('DELETE', `/v1/browsers/${ok.body.id}`);
  } finally {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,massive';
  }
}, 60_000);

dbTest('re-review 2: strict_target refuses an exit the lookup places outside the city (502 proxy_exit_outside_target); without it, reported', async () => {
  calls.length = 0; guest.length = 0;
  const [b0, s0] = [await liveBrowsers(), await liveSandboxes()];
  lookup = { ip: '198.51.100.42', country: 'US', timezone: 'America/Chicago', city: 'Dallas', region: 'Texas' };
  const strict = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Austin', strict_target: true } });
  expect([strict.status, strict.body.code]).toEqual([500, 'proxy_exit_outside_target']);
  expect(strict.body.error).toContain('Dallas, Texas');
  expect(sandboxCreate()!.body.network).toEqual({ residential_proxy: { country: 'us', city: 'Austin', strict_target: true } });
  expect([await liveBrowsers(), await liveSandboxes()]).toEqual([b0, s0]);
  const loose = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Austin' } });
  expect(loose.status).toBe(201);
  expect([loose.body.proxy.exit_city, loose.body.proxy.exit_in_target, loose.body.proxy.strict_target]).toEqual(['Dallas', false, undefined]);
  await call('DELETE', `/v1/browsers/${loose.body.id}`);
  lookup = { ip: '198.51.100.43', country: 'US', timezone: 'America/Chicago', city: 'Austin', region: 'Texas' };
  const inside = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Austin', strict_target: true } });
  expect(inside.status, JSON.stringify(inside.body)).toBe(201);
  expect([inside.body.proxy.strict_target, inside.body.proxy.exit_in_target]).toEqual([true, true]);
  await call('DELETE', `/v1/browsers/${inside.body.id}`);
}, 60_000);

dbTest('re-review 5: the org\'s residentialTargeting override turns targeting on for it alone while the flag is off', async () => {
  const [prev] = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, false, 'browsers.targeting.int.test');
  await setConfig(K.ORG_OVERRIDES, { ...((prev?.value as object) ?? {}), [org]: { residentialTargeting: true } }, 'browsers.targeting.int.test');
  await loadConfig();
  try {
    // Another org is still refused.
    expect((await import('../residentialGrants')).residentialTargetingEnabled('org_someone_else')).toBe(false);
    lookup = { ip: '198.51.100.44', country: 'US', timezone: 'America/Chicago', city: 'Austin', region: 'Texas' };
    const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Austin' } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await call('DELETE', `/v1/browsers/${r.body.id}`);
  } finally {
    if (prev) await setConfig(K.ORG_OVERRIDES, prev.value, 'browsers.targeting.int.test');
    else await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
    await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, true, 'browsers.targeting.int.test');
    await loadConfig();
  }
}, 30_000);

// With the exit race on (#4106, browsers/exitRace.ts), a targeted create races the TARGETED session: the
// candidates are asked with the targeting (only a provider that serves it), each exit is looked up in
// full in the same one GET, and one outside the ASN is passed over inside the race's budget. The exit it
// kept is the browser's, recorded as used (exit_ip, exit_asn, exit_city, exit_region, exit_in_target),
// and the guest makes no lookup of its own. Only the network probe is faked; the race and its rules are real.
dbTest('exit race on: a targeted race keeps the exit inside the target and records it; every raced exit outside the ASN fails at once with its code', async () => {
  const { exitRaceSeams, EXIT_RACE_LOOKUP_TARGET } = await import('../browsers/exitRace');
  const { cfgJson } = await import('../config');
  const before = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...before, [org]: { ...((before as any)[org] ?? {}), browserExitRace: true } }, 'browsers.targeting.int.test');
  await loadConfig();
  process.env.RESIDENTIAL_PROXY_PROVIDERS = 'massive';
  exitRaceSeams.allowed = async () => true;
  const asked: string[] = [];
  const targets: unknown[] = [];
  // Each candidate's exit by its index: the first is outside the AS, the second inside.
  let answers: Array<Record<string, unknown>> = [];
  const { raceExits } = await import('../browsers/exitRace');
  exitRaceSeams.race = (c, opts) => {
    targets.push(opts?.target);
    asked.push(...c.map((x) => decodeURIComponent(new URL(x.url).username)));
    return raceExits(c, { ...opts, budgetMs: 2000, probe: async (url) => {
      const i = c.findIndex((x) => x.url === url);
      const a = answers[i];
      if (!a) throw new Error('no answer');
      await Bun.sleep(10 * (i + 1));
      return { ms: 10, ip: String(a.ip), country: 'US', timezone: 'America/Los_Angeles', ...(a.city ? { city: String(a.city) } : {}), region: 'California', asn: Number(a.asn) };
    } });
  };
  try {
    calls.length = 0; guest.length = 0;
    answers = [{ ip: '198.51.100.70', asn: 701 }, { ip: '198.51.100.71', asn: 7922, city: 'Los Angeles' }];
    const r = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', asn: 7922 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(targets[0]).toBe(EXIT_RACE_LOOKUP_TARGET);
    // The candidates were asked with the targeting, as the grant will be.
    expect(asked.length).toBeGreaterThan(0);
    for (const u of asked) expect(u).toContain('-asn-7922');
    expect([r.body.proxy.exit_ip, r.body.proxy.exit_asn, r.body.proxy.exit_city, r.body.proxy.exit_in_target]).toEqual(['198.51.100.71', 7922, 'Los Angeles', true]);
    // No lookup in the guest: the race's answer is the exit check.
    expect(guest.filter((g) => g.op === 'probe' && g.path === GEO_LOOKUP_URL)).toEqual([]);
    const [sbx] = await pg`SELECT metadata FROM sandboxes WHERE id = ${r.body.sandbox_id}`;
    expect(sbx.metadata.residentialExitKey).toMatch(/^[0-9a-f]{16}$/);
    await call('DELETE', `/v1/browsers/${r.body.id}`);

    // Every raced exit outside the AS: no exit is handed out, with the target's own code, and the browser is cleaned up.
    calls.length = 0; guest.length = 0;
    answers = [{ ip: '198.51.100.72', asn: 701 }, { ip: '198.51.100.73', asn: 3356 }, { ip: '198.51.100.74', asn: 701 }, { ip: '198.51.100.75', asn: 701 }];
    const t0 = Date.now();
    const bad = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', asn: 7922 } });
    expect([bad.status, bad.body.code]).toEqual([500, 'proxy_exit_asn_mismatch']);
    expect(bad.body.error).toContain('not AS7922');
    expect(bad.body.error).toContain('4 tried');
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(guest.filter((g) => g.op === 'probe' && g.path === GEO_LOOKUP_URL)).toEqual([]);

    // A city the provider refuses on every session at once (IPRoyal `_city-newyork`, Dev 2026-12-06: 503
    // within ~80 ms each): the create says the provider refused the target and what to ask instead, not
    // that an exit was slow.
    calls.length = 0; guest.length = 0;
    exitRaceSeams.race = (c, opts) => raceExits(c, { ...opts, budgetMs: 2000, probe: async () => { await Bun.sleep(5); throw new Error('the proxy answered 503'); } });
    const refused = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US', city: 'Atlantis' } });
    expect([refused.status, refused.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(refused.body.error).toContain('refused every session for country US, city "Atlantis" at once (it answered 503 to 4 of 4)');
    expect(refused.body.error).toContain('the state or the country');
    // The same refusal for an untargeted create keeps the message it had: nothing names a target there.
    const plain = await call('POST', '/v1/browsers', { proxy: { type: 'managed', country: 'US' } });
    expect([plain.status, plain.body.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(plain.body.error).toContain('no residential exit in US answered within');
  } finally {
    delete exitRaceSeams.race; delete exitRaceSeams.allowed;
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,massive';
    await setConfig(K.ORG_OVERRIDES, before, 'browsers.targeting.int.test');
    await loadConfig();
  }
}, 60_000);
