// A browser's sandbox on a static ISP IP, against real rows and the real sandbox create: the
// claim rides the reserved metadata the browsers service sets on the service channel; the
// host's grant (residentialGrants) is the URL of the claimed IP, never a residential session;
// a caller's POST /v1/sandboxes cannot set the key; a released claim is refused; the sandbox's
// proxy bytes are metered as ISP bytes (pricing.isp_gib_micros on top of egress), never as
// residential; and the residential spend ceiling refuses residential grants, not ISP ones.
//
// The provider is a fake: Bright Data's env keys hold dummies and nothing leaves the process.
//
// Run:
//   DATABASE_URL=... bun test src/residentialIsp.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { residentialGrants } from './residentialGrants';
import { claimIspIp, releaseIspClaim } from './ispPool';
import { ingestNetUsage, sampleEgressBilling } from './egressMetering';
import { K, loadConfig, setConfig } from './config';
import { residentialBudget } from './residentialBudget';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';

const ENV = {
  BRIGHTDATA_CUSTOMER_ID: 'hl_fake', BRIGHTDATA_ZONE: 'resi_fake', BRIGHTDATA_ZONE_PASSWORD: 'resi-pass',
  BRIGHTDATA_ISP_ZONE: `isp_e2e_${process.pid}`, BRIGHTDATA_ISP_ZONE_PASSWORD: 'isp-pass', RESIDENTIAL_PROXY_PROVIDERS: 'brightdata',
  // The zone carries this run's environment word (residentialProxy.ts ispZoneEnvProblem).
  BRIGHTDATA_ISP_ZONE_ENV_TAG: 'e2e',
} as const;
const saved: Record<string, string | undefined> = {};
const ZONE = ENV.BRIGHTDATA_ISP_ZONE;
const MIB = 1024 * 1024;
let pg: ReturnType<typeof postgres> | null = null;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.EGRESS_PRICE, K.ISP_GIB_PRICE];
let snapshot: any[] = [];
let ORG = '', HOST = '', TPL = '';
const BRW = (n: number) => `brw_01KZ00000000000000000000${String(n).padStart(2, '0')}`;

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_isp', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const body = (metadata?: Record<string, unknown>) => ({
  template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy: { country: 'pt' } }, ...(metadata ? { metadata } : {}),
});
const serviceCreate = async (service: { browser_id: string; browser_isp_claim?: string }) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', body(), undefined, service);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};
const callerCreate = async (metadata: Record<string, unknown>) => {
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body(metadata)) });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json.id as string;
};
const grantOf = async (sandboxId: string) => (await residentialGrants(HOST, [sandboxId]))[0]?.url ?? null;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of Object.keys(ENV)) saved[k] = process.env[k];
  Object.assign(process.env, ENV);
  pg = intPg();
  // Settlement writes billing events (dual write), at the prices the test asserts.
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, 'residentialIsp.int', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], 'residentialIsp.int');
  await setConfig(K.BILLING_ENFORCED, true, 'residentialIsp.int');
  await setConfig(K.EGRESS_PRICE, 40_000, 'residentialIsp.int');
  await setConfig(K.ISP_GIB_PRICE, 8_600_000, 'residentialIsp.int');
  await loadConfig();
  ORG = await makeOrg(pg, { internal: true });
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  await pg`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${`isp_e2e_${process.pid}`}, 'brightdata', '192.0.2.44', 'pt', ${ZONE})`;
  for (const n of [45, 46]) {
    await pg`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${`isp_e2e_${process.pid}_${n}`}, 'brightdata', ${`192.0.2.${n}`}, 'pt', ${ZONE})`;
  }
});

afterAll(async () => {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!pg) return;
  await pg`DELETE FROM isp_claims WHERE ip_id IN (SELECT id FROM isp_pool_ips WHERE zone = ${ZONE})`;
  await pg`DELETE FROM isp_pool_ips WHERE zone = ${ZONE}`;
  await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandbox_egress_hourly WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('the grant of a browser sandbox with an ISP claim is its IP; a caller cannot set the claim; a released claim is refused', async () => {
  const held = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(1) });
  const isp = await serviceCreate({ browser_id: BRW(1), browser_isp_claim: held.claimId });
  const [{ metadata }] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${isp}`;
  expect(metadata).toMatchObject({ browser_id: BRW(1), browser_isp_claim: held.claimId });
  const url = new URL((await grantOf(isp))!);
  expect(decodeURIComponent(url.username)).toBe(`brd-customer-hl_fake-zone-${ZONE}-ip-192.0.2.44`);
  expect(url.host).toBe('brd.superproxy.io:44445');

  // A caller's create with the same key: stripped, so it is an ordinary residential sandbox.
  const forged = await callerCreate({ browser_id: BRW(2), browser_isp_claim: held.claimId, team: 'growth' });
  const [{ metadata: fm }] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${forged}`;
  expect(fm.browser_isp_claim).toBeUndefined();
  expect(decodeURIComponent(new URL((await grantOf(forged))!).username)).toMatch(/^brd-customer-hl_fake-zone-resi_fake-country-pt-session-glob_[0-9a-f]{16}$/);

  // Released: the browser's grant is refused (its connections fail closed), never a residential exit.
  await releaseIspClaim(held.claimId, 'owner');
  expect(await residentialGrants(HOST, [isp])).toEqual([]);
}, 60_000);

dbTest('an ISP sandbox\'s proxy bytes are ISP bytes, charged at pricing.isp_gib_micros; a residential sandbox\'s carry the residential charge', async () => {
  const held = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(3) });
  const isp = await serviceCreate({ browser_id: BRW(3), browser_isp_claim: held.claimId });
  const resi = await callerCreate({ team: 'growth' });
  // What the host reports: nft egress on its own epoch, the upstream's bytes on the residential one.
  await ingestNetUsage(HOST, [
    { sandboxId: isp, epoch: 'e1', egressBytes: 3 * MIB }, { sandboxId: isp, epoch: 'rp1', egressBytes: 0, residentialBytes: 7 * MIB },
    { sandboxId: resi, epoch: 'e1', egressBytes: 3 * MIB }, { sandboxId: resi, epoch: 'rp1', egressBytes: 0, residentialBytes: 7 * MIB },
  ]);
  const hourly = Object.fromEntries((await pg!`SELECT sandbox_id, SUM(bytes)::bigint AS b, SUM(residential_bytes)::bigint AS r, SUM(isp_bytes)::bigint AS i
                                                FROM sandbox_egress_hourly WHERE sandbox_id IN ${pg!([isp, resi])} GROUP BY 1`)
    .map((h: any) => [h.sandbox_id, [Number(h.b), Number(h.r), Number(h.i)]]));
  expect(hourly).toEqual({ [isp]: [3 * MIB, 0, 7 * MIB], [resi]: [3 * MIB, 7 * MIB, 0] });
  // Settled: the ISP sandbox carries egress and ISP traffic, never the residential meter.
  await sampleEgressBilling();
  const events = Object.fromEntries((await pg!`SELECT event_type, SUM(quantity)::bigint AS q, MAX(unit_price_micros)::bigint AS price
                                                FROM billing_events WHERE sandbox_id = ${isp}
                                                 AND event_type IN ('sandbox.egress', 'sandbox.residential_proxy', 'sandbox.isp_proxy') GROUP BY 1`)
    .map((e: any) => [e.event_type, [Number(e.q), Number(e.price)]]));
  expect(events).toEqual({ 'sandbox.egress': [3 * MIB, 40_000], 'sandbox.isp_proxy': [7 * MIB, 8_600_000] });
  // The cursor still moved: the same counter reported again bills nothing later either.
  const [{ last }] = await pg!`SELECT residential_last_bytes AS last FROM sandbox_egress_cursor WHERE sandbox_id = ${isp} AND epoch = 'rp1'`;
  expect(Number(last)).toBe(7 * MIB);
}, 60_000);

dbTest('the residential spend ceiling refuses residential grants, not a browser\'s ISP IP', async () => {
  const held = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(5) });
  const isp = await serviceCreate({ browser_id: BRW(5), browser_isp_claim: held.claimId });
  const resi = await callerCreate({ team: 'growth' });
  await pg!`INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, bytes, residential_bytes)
            VALUES (${resi}, date_trunc('hour', now()), ${ORG}, 0, ${2_000_000_000})
            ON CONFLICT (sandbox_id, hour) DO UPDATE SET residential_bytes = EXCLUDED.residential_bytes`;
  await setConfig(K.RESIDENTIAL_MONTHLY_CAP_GB, 1, 'residentialIsp.int');
  await loadConfig();
  residentialBudget.reset();
  try {
    const grants = await residentialGrants(HOST, [isp, resi]);
    expect(grants.map((g) => g.sandboxId)).toEqual([isp]);
    // A new ISP browser sandbox is still created (serviceCreate expects 201); a new residential one is refused.
    const next = await claimIspIp({ orgId: ORG, country: 'pt', browserId: BRW(6) });
    await serviceCreate({ browser_id: BRW(6), browser_isp_claim: next.claimId });
    const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body({ team: 'growth' })) });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).code).toBe('residential_proxy_budget_exhausted');
  } finally {
    await pg!`DELETE FROM app_config WHERE key = ${K.RESIDENTIAL_MONTHLY_CAP_GB}`;
    await loadConfig();
    residentialBudget.reset();
  }
}, 60_000);
