// /v1/browsers with proxy {type: "isp"} against real Postgres: the browsers table, the profiles,
// the ISP pool and its claims are real; the sandbox layer is faked at its one entry point
// (internalRequest) and the guest at execInvm, as in browsers.int.test.ts. The provider is a
// fake: Bright Data's env keys hold dummies and no call leaves the process.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const ENV = {
  BRIGHTDATA_CUSTOMER_ID: 'hl_fake', BRIGHTDATA_ZONE: 'resi_fake', BRIGHTDATA_ZONE_PASSWORD: 'resi-pass',
  BRIGHTDATA_ISP_ZONE: `isp_route_${process.pid}`, BRIGHTDATA_ISP_ZONE_PASSWORD: 'isp-pass', RESIDENTIAL_PROXY_PROVIDERS: 'brightdata',
  // The zone carries this run's environment word (residentialProxy.ts ispZoneEnvProblem).
  BRIGHTDATA_ISP_ZONE_ENV_TAG: 'route',
} as const;
const savedEnv: Record<string, string | undefined> = {};
const ZONE = ENV.BRIGHTDATA_ISP_ZONE;

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any; service?: any };
const calls: Call[] = [];
// The faked create's answer: a sandbox, or this refusal before any sandbox exists.
let refuseCreate: { status: number; body: any } | null = null;

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body, service });
    if (method === 'POST' && path === '/') {
      if (refuseCreate) return refuseCreate;
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The exit lookup through the host's upstream answers with the claimed IP (the test sets it).
let exitIp = '198.51.100.1';
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'sh' && cmd[2]?.includes('fwd.js probe')) {
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body: { ip: exitIp, country: 'NZ', timezone: 'Pacific/Auckland' } }) + '\n' };
    }
    // The proxy's other guest steps (wait for the forwarder, restart Chromium) and a restored guest's listen check.
    if (cmd[0] === 'sh' && /pt-browser-launch|chromium\*|\/proc\/net\/tcp/.test(cmd[2] ?? '')) return { ok: true, exit_code: 0, stdout: '' };
    // Everything else is the CDP probe.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async () => {},
  deletePath: async () => ({ ok: true }),
}));

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');

const call = async (orgId: string, method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

let templateId = '';
const orgs: string[] = [];
let ipSeq = 1;
async function seed(country: string, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = ipSeq++;
    const ip = `198.51.100.${k}`;
    await pg`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${`isp_route_${process.pid}_${k}`}, 'brightdata', ${ip}, ${country}, ${ZONE})`;
    out.push(ip);
  }
  return out;
}
/** An org the residential channel lets in: internal orgs pass the payment gate. */
const paidOrg = async () => { const o = await makeOrg(pg, { internal: true }); await makeCreditAccount(pg, o, 100_000_000); orgs.push(o); return o; };
const claimsOf = (orgId: string) => pg`SELECT c.id, c.profile_id, c.browser_id, c.released_at, c.release_reason, p.ip
                                         FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id WHERE c.org_id = ${orgId} ORDER BY c.claimed_at`;
const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/');

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of Object.keys(ENV)) savedEnv[k] = process.env[k];
  Object.assign(process.env, ENV);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.isp.int.test');
  await loadConfig();
});
afterAll(async () => {
  for (const k of Object.keys(ENV)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.isp.int.test');
  await pg`DELETE FROM isp_claims WHERE ip_id IN (SELECT id FROM isp_pool_ips WHERE zone = ${ZONE})`;
  await pg`DELETE FROM isp_pool_ips WHERE zone = ${ZONE}`;
  for (const org of orgs) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('two browsers from one profile leave from one static IP, shown on the browser and the profile', async () => {
  const [ip] = await seed('nz', 3);
  const org = await paidOrg();
  const profile = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'isp-shop' })).body.id;
  exitIp = ip;
  calls.length = 0;
  const a = await call(org, 'POST', '/v1/browsers', { profile_id: profile, proxy: { type: 'isp', country: 'NZ' } });
  const b = await call(org, 'POST', '/v1/browsers', { profile_id: profile, proxy: { type: 'isp', country: 'nz' } });
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body.proxy).toEqual({ type: 'isp', server: null, authenticated: false, exit_ip: ip, country: 'NZ', timezone: 'Pacific/Auckland', locale: 'en-NZ', ip });
  expect(b.body.proxy.ip).toBe(ip);
  // Each sandbox rides the residential channel and names the profile's one claim.
  const [ca, cb] = creates();
  expect(ca.body.network).toEqual({ residential_proxy: { country: 'nz' } });
  expect(ca.service.browser_isp_claim).toMatch(/^ispc_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(cb.service.browser_isp_claim).toBe(ca.service.browser_isp_claim);
  expect(ca.service.browser_profile_id).toBe(profile);
  // GET shows it; so does the profile.
  expect((await call(org, 'GET', `/v1/browsers/${a.body.id}`)).body.proxy).toMatchObject({ type: 'isp', country: 'NZ', ip });
  const p = await call(org, 'GET', `/v1/browsers/profiles/${profile}`);
  expect(p.body.isp).toMatchObject({ ip, country: 'NZ' });
  // Deleting a browser of the profile keeps the profile's IP.
  await call(org, 'DELETE', `/v1/browsers/${a.body.id}`);
  expect((await claimsOf(org)).map((c: any) => [c.profile_id, c.released_at])).toEqual([[profile, null]]);
  // The owner gives it back early: released, then idempotent; another org's id is a 404.
  const other = await paidOrg();
  expect((await call(other, 'DELETE', `/v1/browsers/profiles/${profile}/isp-ip`)).status).toBe(404);
  expect((await call(org, 'DELETE', `/v1/browsers/profiles/${profile}/isp-ip`)).body).toEqual({ profile_id: profile, released: true, ip });
  expect((await call(org, 'DELETE', `/v1/browsers/profiles/${profile}/isp-ip`)).body).toEqual({ profile_id: profile, released: false, ip: null });
  expect((await call(org, 'GET', `/v1/browsers/profiles/${profile}`)).body.isp).toBeNull();
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
}, 30_000);

dbTest('another org never gets an IP a profile holds; an empty pool is a 503 before anything exists', async () => {
  await seed('fi', 2);
  const [a, b, c] = [await paidOrg(), await paidOrg(), await paidOrg()];
  const ids: string[] = [];
  for (const org of [a, b]) {
    const profile = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'p' })).body.id;
    const r = await call(org, 'POST', '/v1/browsers', { profile_id: profile, proxy: { type: 'isp', country: 'fi' } });
    expect(r.status).toBe(201);
    ids.push(r.body.proxy.ip);
  }
  expect(new Set(ids).size).toBe(2);
  calls.length = 0;
  const before = Number((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${c}`)[0].n);
  const r = await call(c, 'POST', '/v1/browsers', { proxy: { type: 'isp', country: 'fi' } });
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('isp_pool_exhausted');
  expect(creates()).toEqual([]);
  expect(Number((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${c}`)[0].n)).toBe(before);
}, 30_000);

dbTest('a browser without a profile holds its IP for its life; deleting it gives the IP back', async () => {
  const [ip] = await seed('ee', 1);
  const org = await paidOrg();
  exitIp = ip;
  const r = await call(org, 'POST', '/v1/browsers', { proxy: { type: 'isp', country: 'ee' } });
  expect(r.status).toBe(201);
  expect(r.body.proxy.ip).toBe(ip);
  expect((await claimsOf(org)).map((c: any) => [c.browser_id, c.released_at])).toEqual([[r.body.id, null]]);
  await call(org, 'DELETE', `/v1/browsers/${r.body.id}`);
  expect((await claimsOf(org)).map((c: any) => c.release_reason)).toEqual(['browser_deleted']);
}, 30_000);

dbTest('deleting a profile gives its IP back', async () => {
  await seed('lv', 1);
  const org = await paidOrg();
  const profile = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'gone' })).body.id;
  const r = await call(org, 'POST', '/v1/browsers', { profile_id: profile, proxy: { type: 'isp', country: 'lv' } });
  expect(r.status).toBe(201);
  expect((await call(org, 'DELETE', `/v1/browsers/profiles/${profile}`)).status).toBe(200);
  expect((await claimsOf(org)).map((c: any) => c.release_reason)).toEqual(['profile_deleted']);
}, 30_000);

dbTest('a create the sandbox layer refuses gives back the IP it took; an unpaid org or a deployment without ISP takes none', async () => {
  await seed('lt', 2);
  const org = await paidOrg();
  const profile = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'refused' })).body.id;
  refuseCreate = { status: 402, body: { error: 'insufficient credits', code: 'insufficient_credits' } };
  try {
    const r1 = await call(org, 'POST', '/v1/browsers', { profile_id: profile, proxy: { type: 'isp', country: 'lt' } });
    const r2 = await call(org, 'POST', '/v1/browsers', { proxy: { type: 'isp', country: 'lt' } });
    expect([r1.status, r1.body.code, r2.status, r2.body.code]).toEqual([402, 'insufficient_credits', 402, 'insufficient_credits']);
  } finally { refuseCreate = null; }
  expect((await claimsOf(org)).map((c: any) => c.release_reason)).toEqual(['create_refused', 'create_refused']);

  const unpaid = await makeOrg(pg); orgs.push(unpaid);
  await makeCreditAccount(pg, unpaid, 100_000_000);
  const r = await call(unpaid, 'POST', '/v1/browsers', { proxy: { type: 'isp', country: 'lt' } });
  expect([r.status, r.body.code]).toEqual([402, 'isp_requires_payment']);
  expect((await claimsOf(unpaid)).length).toBe(0);

  delete process.env.BRIGHTDATA_ISP_ZONE_PASSWORD;
  try {
    const n = await call(org, 'POST', '/v1/browsers', { proxy: { type: 'isp', country: 'lt' } });
    expect([n.status, n.body.code]).toEqual([400, 'isp_unavailable']);
  } finally { process.env.BRIGHTDATA_ISP_ZONE_PASSWORD = ENV.BRIGHTDATA_ISP_ZONE_PASSWORD; }
  // Without a country there is nothing to buy from: a 400 before anything.
  expect((await call(org, 'POST', '/v1/browsers', { proxy: { type: 'isp' } })).status).toBe(400);
}, 30_000);

dbTest('a browser row that fails to insert after its IP was held gives the IP back, with no cooldown', async () => {
  const [ip] = await seed('ee', 1);
  const org = await paidOrg();
  // The browsers INSERT itself fails (a database error after holdIspIp): a trigger of this test only.
  await pg.unsafe(`CREATE OR REPLACE FUNCTION pt_test_refuse_browser_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN RAISE EXCEPTION 'refused by test'; END $$`);
  await pg.unsafe(`CREATE TRIGGER pt_test_refuse_browser_${process.pid} BEFORE INSERT ON browsers FOR EACH ROW
                   WHEN (NEW.name = 'boom-${process.pid}') EXECUTE FUNCTION pt_test_refuse_browser_${process.pid}()`);
  try {
    // The test app has no error handler: the failed create surfaces as a thrown error or a 500.
    const status = await call(org, 'POST', '/v1/browsers', { name: `boom-${process.pid}`, proxy: { type: 'isp', country: 'ee' } })
      .then((r) => r.status, () => 500);
    expect(status).toBe(500);
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS pt_test_refuse_browser_${process.pid} ON browsers`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS pt_test_refuse_browser_${process.pid}()`);
  }
  expect((await claimsOf(org)).map((c: any) => [c.ip, c.release_reason])).toEqual([[ip, 'create_refused']]);
  // Never granted: the pool row is as it was, so another org may take it at once.
  const [row] = await pg`SELECT state, released_at, last_org_id FROM isp_pool_ips WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(row).toEqual({ state: 'available', released_at: null, last_org_id: null });
}, 30_000);
