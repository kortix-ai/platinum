// Residential exit targeting against real rows and the real create
// (residentialTargeting.ts): a sandbox created with a state, city, ASN or the
// mobile pool stores it with its policy and reads it back; the host's grant goes
// to a provider that serves it, with the provider's own grammar in the URL; a
// combination no configured provider serves is refused on create and on
// POST /network with 400 residential_targeting_unsupported, before any sandbox
// exists; a running sandbox whose only capable provider is no longer configured
// is refused its grant rather than handed a URL without its filter; a profile's
// browsers keep one session per targeting, and an untargeted profile session
// keeps the key it had before targeting existed.
//
// Run:
//   DATABASE_URL=... bun test src/residentialTargeting.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { applyCreditAdjustment } from './credits';
import { residentialGrants } from './residentialGrants';
import { residentialSessionKey } from './residentialProxy';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';
import { K, loadConfig, setConfig } from './config';
import { readFileSync } from 'node:fs';
import { __setExitLookupForTest } from './residentialExit';

// The control plane's exit lookup through a targeted sandbox's provider URL (residentialExit.ts):
// answered here, never sent. `exitAnswer` is the lookup's body; `exitAsked` the URLs it was asked through.
let exitAnswer: unknown = null;
const exitAsked: string[] = [];
__setExitLookupForTest(async (u) => { exitAsked.push(u); return exitAnswer; });

const ENV = [
  'RESIDENTIAL_PROXY_PROVIDERS', 'RESIDENTIAL_PROXY_PROVIDER', 'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD',
  'BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD', 'MASSIVE_PROXY_USERNAME', 'MASSIVE_API_KEY',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const ALL = 'iproyal,brightdata,massive';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_target', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const post = async (path: string, body: unknown) => {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const createWith = async (residential_proxy: unknown) => {
  let r = await post('/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy } });
  // This file makes more sandboxes than the spawn limiter's burst: wait out its 429 as a client would.
  for (let i = 0; i < 5 && r.status === 429 && r.body?.code === 'rate_limited'; i++) {
    await Bun.sleep(1000 * (r.body.retry_after_seconds ?? 1) + 100);
    r = await post('/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy } });
  }
  if (r.status === 201) await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${r.body.id}`;
  return r;
};
const sandboxCount = async () => Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0]!.n);
const grantOf = async (id: string) => {
  const g = await residentialGrants(HOST, [id], () => true);
  return g.find((x) => x.sandboxId === id)?.url ?? null;
};
/** The credential half the provider reads its options from: IPRoyal's password, the others' username. */
const optionsOf = (url: string) => {
  const u = new URL(url);
  return { host: u.hostname, options: u.hostname === 'geo.iproyal.com' ? decodeURIComponent(u.password) : decodeURIComponent(u.username) };
};
const recorded = async (id: string) =>
  ((await pg!`SELECT metadata->>'residentialProvider' AS p FROM sandboxes WHERE id = ${id}`)[0]?.p ?? null) as string | null;
const browserCreate = async (n: number, profile: string, residential_proxy: unknown) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', {
    template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy },
  }, undefined, { browser_id: `brw_01KZ000000000000000000TG${String(n).padStart(2, '0')}`, browser_profile_id: profile });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${res.body.id}`;
  return res.body.id as string;
};
const sessionRecords = async () =>
  (await pg!`SELECT key, value->>'provider' AS p FROM region_state WHERE key LIKE 'residential.session.%' AND value->>'orgId' = ${ORG} ORDER BY key`) as unknown as Array<{ key: string; p: string }>;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    RESIDENTIAL_PROXY_PROVIDERS: ALL,
    IPROYAL_PROXY_USERNAME: 'resiuser', IPROYAL_PROXY_PASSWORD: 'resipass',
    BRIGHTDATA_CUSTOMER_ID: 'hl_int', BRIGHTDATA_ZONE: 'resi', BRIGHTDATA_ZONE_PASSWORD: 'brd-zone-secret-int',
    MASSIVE_PROXY_USERNAME: 'mass', MASSIVE_API_KEY: 'mk-int',
  });
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:resi-target:${ORG}`, actorType: 'stripe',
  });
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, true, 'residentialTargeting.int');
  await loadConfig();
});

afterAll(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${K.RESIDENTIAL_TARGETING_ENABLED}`.catch(() => {});
  await pg`DELETE FROM region_state WHERE key LIKE 'residential.session.%' AND value->>'orgId' = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('a targeted sandbox stores its targeting, reads it back, and its grant carries it from a provider that serves it', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  // The mobile pool is Massive's alone, though IPRoyal is first in order.
  const mobile = await createWith({ state: 'us-ny', city: 'new york', network: 'mobile' });
  expect(mobile.status, JSON.stringify(mobile.body)).toBe(201);
  const [row] = await pg!`SELECT metadata->'network'->'residential' AS r FROM sandboxes WHERE id = ${mobile.body.id}`;
  expect(row!.r).toMatchObject({ country: 'us', state: 'US-NY', city: 'new york', network: 'mobile' });
  const view = await app.request(`/v1/sandboxes/${mobile.body.id}/network`);
  expect(((await view.json()) as any).residential_proxy).toEqual({ country: 'us', state: 'US-NY', city: 'new york', network: 'mobile', bypass: [] });
  const url = await grantOf(mobile.body.id);
  expect(optionsOf(url!)).toEqual({ host: 'network.joinmassive.com', options: expect.stringMatching(/^mass-country-US-subdivision-NY-city-New%20York-type-mobile-session-[0-9a-f]{16}-/) });
  expect(await recorded(mobile.body.id)).toBe('massive');

  // A city on its own: IPRoyal, first in order, serves it.
  const city = await createWith({ country: 'de', city: 'Frankfurt am Main' });
  expect(city.status).toBe(201);
  expect(optionsOf((await grantOf(city.body.id))!).options).toMatch(/^resipass_country-de_city-frankfurtammain_session-[0-9a-f]{8}_lifetime-7d$/);
  // An ASN: not IPRoyal's; Bright Data is next.
  const asn = await createWith({ country: 'us', asn: 'AS7922' });
  expect(asn.status).toBe(201);
  expect(optionsOf((await grantOf(asn.body.id))!).options).toMatch(/^brd-customer-hl_int-zone-resi-country-us-asn-7922-session-glob_[0-9a-f]{16}$/);
  // A country alone: the URL every sandbox got before targeting existed.
  const plain = await createWith({ country: 'us' });
  expect(optionsOf((await grantOf(plain.body.id))!).options).toMatch(/^resipass_country-us_session-[0-9a-f]{8}_lifetime-7d$/);
});

dbTest('a combination no configured provider serves is a 400 on create and on POST /network, before any sandbox exists', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata';
  const before = await sandboxCount();
  const r = await createWith({ country: 'us', network: 'mobile' });
  expect(r.status).toBe(400);
  expect(r.body).toEqual({
    code: 'residential_targeting_unsupported',
    error: 'residential_proxy: no residential provider on this deployment can target country US, the mobile pool (iproyal: no mobile pool; brightdata: no mobile pool on a residential zone)',
  });
  expect(await sandboxCount()).toBe(before);
  // Malformed is the policy's own 400.
  const bad = await createWith({ country: 'us', state: 'US-ZZ' });
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe('network_policy_invalid');
  expect(bad.body.error).toContain('state US-ZZ is not an ISO 3166-2 subdivision of US');
  expect(await sandboxCount()).toBe(before);

  // POST /network: the same refusal; a combination that is served replaces the policy.
  const sbx = await createWith({ country: 'us' });
  expect(sbx.status).toBe(201);
  const refused = await post(`/v1/sandboxes/${sbx.body.id}/network`, { residential_proxy: { country: 'us', network: 'mobile' } });
  expect(refused.status).toBe(400);
  expect(refused.body.code).toBe('residential_targeting_unsupported');
  const [kept] = await pg!`SELECT metadata->'network'->'residential' AS r FROM sandboxes WHERE id = ${sbx.body.id}`;
  expect(kept!.r.network).toBeUndefined();
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
});

dbTest('a running mobile sandbox whose only capable provider leaves the list is refused its grant, never given a URL without mobile', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  const m = await createWith({ country: 'us', network: 'mobile' });
  expect(m.status).toBe(201);
  expect(optionsOf((await grantOf(m.body.id))!).host).toBe('network.joinmassive.com');
  process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata';
  expect(await residentialGrants(HOST, [m.body.id], () => true)).toEqual([]);
  // Its record stays: no move to a provider that would drop the filter.
  expect(await recorded(m.body.id)).toBe('massive');
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  expect(optionsOf((await grantOf(m.body.id))!).host).toBe('network.joinmassive.com');
});

dbTest('a profile keeps one session per targeting, and its untargeted session the key it had before', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  const PROFILE = 'bpf_01KZ0000000000000000000TG1';
  const plain = await browserCreate(1, PROFILE, { country: 'us' });
  const austinA = await browserCreate(2, PROFILE, { country: 'us', city: 'Austin' });
  const austinB = await browserCreate(3, PROFILE, { country: 'us', city: 'austin' });
  const dallas = await browserCreate(4, PROFILE, { country: 'us', city: 'Dallas' });
  const [up, ua, ub, ud] = [await grantOf(plain), await grantOf(austinA), await grantOf(austinB), await grantOf(dallas)];
  // One city, one session: the profile's two Austin browsers share the exit; Dallas is another.
  expect(ub).toBe(ua);
  expect(new Set([up, ua, ud]).size).toBe(3);
  const keys = (await sessionRecords()).map((r) => r.key);
  expect(keys).toHaveLength(3);
  // The untargeted session is the key it had before targeting existed.
  expect(keys).toContain(`residential.session.${residentialSessionKey('', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } })}`);
  expect(optionsOf(up!).options).toContain(`_session-${residentialSessionKey('', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } }).slice(0, 8)}_`);
});

dbTest('L5: with residential.targeting_enabled off, a targeted create and POST /network are 400 before anything changes; granted ones keep their targeting', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  const kept = await createWith({ country: 'us', network: 'mobile' });
  expect(kept.status).toBe(201);
  await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, false, 'residentialTargeting.int');
  await loadConfig();
  try {
    const before = await sandboxCount();
    const r = await createWith({ country: 'us', city: 'Austin' });
    expect([r.status, r.body.code]).toEqual([400, 'residential_targeting_unsupported']);
    expect(r.body.error).toContain('residential.targeting_enabled');
    expect(await sandboxCount()).toBe(before);
    const plain = await createWith({ country: 'us' });
    expect(plain.status).toBe(201);
    const net = await post(`/v1/sandboxes/${plain.body.id}/network`, { residential_proxy: { country: 'us', asn: 7922 } });
    expect([net.status, net.body.code]).toEqual([400, 'residential_targeting_unsupported']);
    // A sandbox made while it was on keeps its targeting at the grant: off gates new requests only.
    expect(optionsOf((await grantOf(kept.body.id))!).options).toContain('-type-mobile');
  } finally {
    await setConfig(K.RESIDENTIAL_TARGETING_ENABLED, true, 'residentialTargeting.int');
    await loadConfig();
  }
});

dbTest('re-review 2: a targeted sandbox\'s exit is looked up through its own session before anything is made; an ASN or strict miss refuses', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  const before = await sandboxCount();
  // Another AS: 502, nothing made, and what the lookup saw is in the answer.
  exitAsked.length = 0;
  exitAnswer = { ip: '73.1.2.3', country: 'US', city: 'Austin', region: 'Texas', org: 'AS701 Verizon Business' };
  const bad = await createWith({ country: 'us', asn: 7922 });
  expect([bad.status, bad.body.code]).toEqual([502, 'proxy_exit_asn_mismatch']);
  expect(bad.body.residential_exit).toEqual({ ip: '73.1.2.3', country: 'US', city: 'Austin', region: 'Texas', asn: 701, in_target: false });
  expect(exitAsked).toHaveLength(1);
  expect(await sandboxCount()).toBe(before);

  // The AS asked for: made, reported, and the lookup went through the very URL the host's grant gets.
  exitAsked.length = 0;
  exitAnswer = { ip: '73.1.2.4', country: 'US', city: 'Austin', region: 'Texas', org: 'AS7922 Comcast Cable Communications, LLC' };
  const ok = await createWith({ country: 'us', asn: 7922 });
  expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  expect(ok.body.residential_exit).toEqual({ ip: '73.1.2.4', country: 'US', city: 'Austin', region: 'Texas', asn: 7922, in_target: true });
  expect(exitAsked).toEqual([(await grantOf(ok.body.id))!]);

  // strict_target: a city the lookup places elsewhere refuses POST /network, and the policy stays.
  exitAsked.length = 0;
  const strict = await post(`/v1/sandboxes/${ok.body.id}/network`, { residential_proxy: { country: 'us', city: 'Dallas', strict_target: true } });
  expect([strict.status, strict.body.code]).toEqual([502, 'proxy_exit_outside_target']);
  const [kept] = await pg!`SELECT metadata->'network'->'residential' AS r FROM sandboxes WHERE id = ${ok.body.id}`;
  expect([kept!.r.asn, kept!.r.city]).toEqual([7922, undefined]);
  // Without strict_target the same exit is applied and reported (stored for the next boot: no
  // host answers here).
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${ok.body.id}`;
  const loose = await post(`/v1/sandboxes/${ok.body.id}/network`, { residential_proxy: { country: 'us', city: 'Dallas' } });
  expect(loose.status, JSON.stringify(loose.body)).toBe(200);
  expect(loose.body.residential_exit).toMatchObject({ city: 'Austin', in_target: false });
  expect(exitAsked).toHaveLength(2);

  // Untargeted and browser sandboxes are not looked up by the control plane.
  exitAsked.length = 0;
  const plain = await createWith({ country: 'us' });
  expect(plain.status).toBe(201);
  expect(plain.body.residential_exit).toBeUndefined();
  await browserCreate(9, 'bpf_01KZ0000000000000000000TG9', { country: 'us', asn: 7922 });
  expect(exitAsked).toEqual([]);
  exitAnswer = null;
}, 30_000);

dbTest('re-review 1: the OPS.md rollback statement takes auto_resume from every targeted sandbox, stopped ones included', async () => {
  process.env.RESIDENTIAL_PROXY_PROVIDERS = ALL;
  const ops = readFileSync(new URL('../../../OPS.md', import.meta.url), 'utf8');
  const stmt = /^    UPDATE sandboxes SET auto_resume = false\n(?:^     .*\n)+^    RETURNING id, org_id, state;$/m.exec(ops)?.[0];
  expect(stmt, 'the rollback statement is in OPS.md').toBeTruthy();
  // The statement as written, scoped to this test's org so it touches no other row in the database.
  const scoped = stmt!.replace('WHERE deleted_at IS NULL', 'WHERE org_id = $1 AND deleted_at IS NULL');
  expect(scoped).not.toBe(stmt);
  const made = async (res: unknown) => {
    const r = await createWith(res);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const running = await made({ country: 'us', city: 'Austin' });
  const stopped = await made({ country: 'us', network: 'mobile' });
  const plain = await made({ country: 'us' });
  const gone = await made({ country: 'us', asn: 7922 });
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id IN (${stopped}, ${plain})`;
  await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${gone}`;
  const rows = await pg!.unsafe(scoped, [ORG]) as unknown as Array<{ id: string; state: string }>;
  const listed = new Map(rows.map((r) => [r.id, r.state]));
  expect(listed.get(running)).toBe('running');
  expect(listed.get(stopped)).toBe('stopped');
  expect(listed.has(plain)).toBe(false);
  expect(listed.has(gone)).toBe(false);
  const ar = await pg!`SELECT id, auto_resume FROM sandboxes WHERE id IN (${running}, ${stopped}, ${plain})`;
  expect(Object.fromEntries(ar.map((r: any) => [r.id, r.auto_resume]))).toEqual({ [running]: false, [stopped]: false, [plain]: true });
}, 30_000);
