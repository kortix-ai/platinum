// Which residential provider serves a sandbox, against real rows and the real
// create: the grant re-check (residentialGrants) picks the first healthy
// configured provider for a session's first grant, records it per SESSION (a
// profile's in region_state, a sandbox's own on its row), keeps the session
// there across refreshes, moves it only when its provider is down, refuses
// rather than moves when its provider is out of traffic (a capped IPRoyal),
// refuses everything at the deployment's residential spend ceiling, and reads
// the operator's per-org provider for a session's first grant only. A caller's
// metadata cannot pick one.
//
// Run:
//   DATABASE_URL=... bun test src/residentialProvider.int.test.ts
import { afterAll, afterEach, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { applyCreditAdjustment } from './credits';
import { K, loadConfig, setConfig } from './config';
import { residentialGrants } from './residentialGrants';
import { residentialBudget } from './residentialBudget';
import { residentialSessionKey } from './residentialProxy';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';

const ENV = [
  'RESIDENTIAL_PROXY_PROVIDERS', 'RESIDENTIAL_PROXY_PROVIDER', 'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD',
  'BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD',
] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const ZONE_PASSWORD = 'brd-zone-secret-int';
const ACTOR = 'residentialProvider.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
let overridesBefore: any[] = [];

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_provider', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const createRaw = (metadata?: Record<string, unknown>) =>
  app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2,
      network: { residential_proxy: { country: 'us' } },
      ...(metadata ? { metadata } : {}),
    }),
  });
const create = async (metadata?: Record<string, unknown>) => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2,
      network: { residential_proxy: { country: 'us' } },
      ...(metadata ? { metadata } : {}),
    }),
  });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  // Started: out of the org's in-flight create cap (limits.org_max_inflight).
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${json.id}`;
  return json.id as string;
};
const providerOfUrl = (url: string) => ({ 'brd.superproxy.io': 'brightdata', 'geo.iproyal.com': 'iproyal' } as Record<string, string>)[new URL(url).hostname];
type View = Parameters<typeof residentialGrants>[2];
const grant = async (id: string, healthy: View = () => true) => {
  const g = await residentialGrants(HOST, [id], healthy);
  expect(g.map((x) => x.sandboxId)).toEqual([id]);
  return g[0]!.url;
};
/** The browsers service's create of a browser started from `profile` (browsers/service.ts). */
const browserCreate = async (n: number, profile: string) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', {
    template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, network: { residential_proxy: { country: 'us' } },
  }, undefined, { browser_id: `brw_01KZ000000000000000000PV${String(n).padStart(2, '0')}`, browser_profile_id: profile });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${res.body.id}`;
  return res.body.id as string;
};
const sessionRecord = async (profile: string) => {
  const key = `residential.session.${residentialSessionKey('', { country: 'us', profile: { orgId: ORG, profileId: profile } })}`;
  return (await pg!`SELECT value->>'provider' AS p FROM region_state WHERE key = ${key}`).map((r) => r.p) as string[];
};
const setOverrides = async (o: Record<string, unknown> | null) => {
  const base = { ...(overridesBefore[0]?.value ?? {}) };
  if (o) base[ORG] = o; else delete base[ORG];
  await setConfig(K.ORG_OVERRIDES, base, ACTOR);
  await loadConfig();
};
const recorded = async (id: string) =>
  ((await pg!`SELECT metadata->>'residentialProvider' AS p FROM sandboxes WHERE id = ${id}`)[0]?.p ?? null) as string | null;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    RESIDENTIAL_PROXY_PROVIDERS: 'brightdata,iproyal',
    IPROYAL_PROXY_USERNAME: 'resiuser', IPROYAL_PROXY_PASSWORD: 'resipass',
    BRIGHTDATA_CUSTOMER_ID: 'hl_int', BRIGHTDATA_ZONE: 'resi', BRIGHTDATA_ZONE_PASSWORD: ZONE_PASSWORD,
  });
  pg = intPg();
  overridesBefore = await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:resi-provider:${ORG}`, actorType: 'stripe',
  });
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
                            cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
                            proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});

// A test that fails midway must not leave its override, flag or cap to the next one.
afterEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key IN (${K.RESIDENTIAL_MONTHLY_CAP_GB}, ${K.RESIDENTIAL_FAILOVER_PAST_CAP})`;
  if (overridesBefore.length) await setConfig(K.ORG_OVERRIDES, overridesBefore[0].value, ACTOR);
  else await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  await loadConfig();
  residentialBudget.reset();
});

afterAll(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key LIKE 'residential.session.%' AND value->>'orgId' = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandbox_egress_cursor WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_egress_hourly WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM app_config WHERE key IN (${K.RESIDENTIAL_MONTHLY_CAP_GB}, ${K.RESIDENTIAL_FAILOVER_PAST_CAP})`.catch(() => {});
  if (overridesBefore.length) await setConfig(K.ORG_OVERRIDES, overridesBefore[0].value, ACTOR).catch(() => {});
  else await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`.catch(() => {});
  await loadConfig().catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('the first healthy provider serves a sandbox and is recorded; refreshes keep it; a failure moves it once', async () => {
  const id = await create();
  expect(await recorded(id)).toBeNull();

  const first = await grant(id);
  expect(providerOfUrl(first)).toBe('brightdata');
  expect(await recorded(id)).toBe('brightdata');
  // The credential is in the answer, never on the row.
  const [row] = await pg!`SELECT metadata::text AS m FROM sandboxes WHERE id = ${id}`;
  expect(row.m).not.toContain(ZONE_PASSWORD);
  // Grant refreshes while healthy: the same URL, the same session.
  for (let i = 0; i < 3; i++) expect(await grant(id)).toBe(first);

  // Bright Data unhealthy: the next refresh moves the sandbox, and records it.
  const brightdataDown = (n: string) => n !== 'brightdata';
  const moved = await grant(id, brightdataDown);
  expect(providerOfUrl(moved)).toBe('iproyal');
  expect(await recorded(id)).toBe('iproyal');

  // Bright Data back: the sandbox stays where it went; a new one starts on Bright Data.
  for (let i = 0; i < 3; i++) expect(await grant(id)).toBe(moved);
  expect(await recorded(id)).toBe('iproyal');
  const other = await create();
  expect(providerOfUrl(await grant(other))).toBe('brightdata');
});

dbTest('a caller\'s metadata cannot pick the provider', async () => {
  const id = await create({ residentialProvider: 'iproyal', team: 'growth' });
  const [row] = await pg!`SELECT metadata FROM sandboxes WHERE id = ${id}`;
  expect(row.metadata.residentialProvider).toBeUndefined();
  expect(row.metadata.team).toBe('growth');
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
});

dbTest('the operator\'s per-org provider picks a NEW session\'s provider; a session that has one keeps it', async () => {
  const id = await create();
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
  await setOverrides({ residentialProvider: 'iproyal' });
  // The running session does not move: the override is not a reason to change its IP.
  for (let i = 0; i < 3; i++) expect(providerOfUrl(await grant(id))).toBe('brightdata');
  expect(await recorded(id)).toBe('brightdata');
  // A new one starts on the override's provider, and keeps it when that provider recovers from a blip.
  const fresh = await create();
  expect(providerOfUrl(await grant(fresh))).toBe('iproyal');
  expect(providerOfUrl(await grant(fresh, { healthy: (n) => n !== 'iproyal', down: () => false }))).toBe('iproyal');
  // The override's provider unhealthy: a new session takes the order's first healthy one.
  const third = await create();
  expect(providerOfUrl(await grant(third, (n) => n !== 'iproyal'))).toBe('brightdata');
  // A provider this deployment does not configure is ignored.
  await setOverrides({ residentialProvider: 'massive' });
  expect(providerOfUrl(await grant(await create()))).toBe('brightdata');
  await setOverrides(null);
});

dbTest('two browsers of one profile share one provider: the record is the profile\'s session, not the sandbox', async () => {
  const PROFILE = 'bpf_01KZ0000000000000000000PV1';
  const a = await browserCreate(1, PROFILE);
  // Bright Data down when the profile's first browser starts: it lands on IPRoyal.
  const ua = await grant(a, (n) => n !== 'brightdata');
  expect(providerOfUrl(ua)).toBe('iproyal');
  expect(await sessionRecord(PROFILE)).toEqual(['iproyal']);
  // Bright Data back. The profile's second browser goes where the profile is, with the same session URL.
  const b = await browserCreate(2, PROFILE);
  const ub = await grant(b);
  expect(ub).toBe(ua);
  expect(await recorded(b)).toBe('iproyal');
  // A node that sees IPRoyal in a cooldown, but not down, moves neither.
  const blip = { healthy: (n: string) => n !== 'iproyal', down: () => false };
  expect(await grant(a, blip)).toBe(ua);
  expect(await grant(b, blip)).toBe(ua);
  // IPRoyal really down: the session moves once, and both browsers follow it.
  const down = (n: string) => n !== 'iproyal';
  const ma = await grant(a, down);
  expect(providerOfUrl(ma)).toBe('brightdata');
  expect(await grant(b, () => true)).toBe(ma);
  expect(await sessionRecord(PROFILE)).toEqual(['brightdata']);
});

dbTest('a capped IPRoyal does not move sandboxes to another provider: they are refused, unless failover past the cap is on', async () => {
  const id = await create();
  expect(providerOfUrl(await grant(id, (n) => n !== 'brightdata'))).toBe('iproyal');
  const capped = { healthy: () => true, exhausted: (n: string) => n === 'iproyal' };
  // Refused (left out), and still recorded on IPRoyal: no new IP on Bright Data.
  expect(await residentialGrants(HOST, [id], capped)).toEqual([]);
  expect(await recorded(id)).toBe('iproyal');
  // A new session whose turn lands on IPRoyal is refused too; one whose turn does not is served.
  const fresh = await create();
  expect(await residentialGrants(HOST, [fresh], { ...capped, healthy: (n) => n !== 'brightdata' })).toEqual([]);
  expect(providerOfUrl(await grant(fresh, capped))).toBe('brightdata');
  // The operator lets it fail over past the cap: now it moves.
  await setConfig(K.RESIDENTIAL_FAILOVER_PAST_CAP, true, ACTOR);
  await loadConfig();
  expect(providerOfUrl(await grant(id, capped))).toBe('brightdata');
  expect(await recorded(id)).toBe('brightdata');
  await pg!`DELETE FROM app_config WHERE key = ${K.RESIDENTIAL_FAILOVER_PAST_CAP}`;
  await loadConfig();
});

dbTest('a sandbox from before the provider list keeps IPRoyal on its first recorded grant, even with Bright Data first', async () => {
  const old = await create();
  const fresh = await create();
  // `old` already sent residential traffic: it was granted, on IPRoyal, by the code before this change.
  await pg!`INSERT INTO sandbox_egress_cursor (sandbox_id, epoch, host_id, last_bytes, residential_last_bytes)
            VALUES (${old}, 'e1', ${HOST}, 10, 4096)`;
  expect(providerOfUrl(await grant(old))).toBe('iproyal');
  expect(await recorded(old)).toBe('iproyal');
  expect(providerOfUrl(await grant(fresh))).toBe('brightdata');
});

dbTest('at the deployment\'s residential spend ceiling every grant is refused and a new request answers 503', async () => {
  const id = await create();
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
  // 2 GB metered this month, every provider together, against a 1 GB cap.
  await pg!`INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, bytes, residential_bytes)
            VALUES (${id}, date_trunc('hour', now()), ${ORG}, 0, ${2_000_000_000})
            ON CONFLICT (sandbox_id, hour) DO UPDATE SET residential_bytes = EXCLUDED.residential_bytes`;
  await setConfig(K.RESIDENTIAL_MONTHLY_CAP_GB, 1, ACTOR);
  await loadConfig();
  residentialBudget.reset();
  expect(await residentialGrants(HOST, [id], () => true)).toEqual([]);
  const res = await createRaw();
  expect(res.status).toBe(503);
  expect(((await res.json()) as any).code).toBe('residential_proxy_budget_exhausted');
  // Raised: served again on the same provider.
  await setConfig(K.RESIDENTIAL_MONTHLY_CAP_GB, 0, ACTOR);
  await loadConfig();
  expect(providerOfUrl(await grant(id))).toBe('brightdata');
  await pg!`DELETE FROM sandbox_egress_hourly WHERE sandbox_id = ${id}`;
  await pg!`DELETE FROM app_config WHERE key = ${K.RESIDENTIAL_MONTHLY_CAP_GB}`;
  await loadConfig();
  residentialBudget.reset();
});
