// Every browser started from one saved profile leaves from one residential IP,
// against real rows and the real create: which session id the host's grant
// re-check (residentialGrants) hands out for a sandbox, from the reserved
// metadata the create stored on it.
//
// The browsers service tags its create through the in-process dispatcher
// (compat/core/dispatch.ts internalRequest's `service`) with browser_id and the
// profile's browser_profile_id; both are stripped from a caller's metadata, so a
// caller's POST /v1/sandboxes cannot put a sandbox on a profile's exit.
//
// Run:
//   DATABASE_URL=... bun test src/residentialSession.profile.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { applyCreditAdjustment } from './credits';
import { residentialGrants } from './residentialGrants';
import { residentialSessionId } from './residentialProxy';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';

const env = { u: process.env.IPROYAL_PROXY_USERNAME, p: process.env.IPROYAL_PROXY_PASSWORD };
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const PROFILE = 'bpf_01KZ0000000000000000000PRF';
const BRW = (n: number) => `brw_01KZ00000000000000000000${String(n).padStart(2, '0')}`;

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_resi_profile', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const body = (country: string, metadata?: Record<string, unknown>) => ({
  template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2,
  network: { residential_proxy: { country } },
  ...(metadata ? { metadata } : {}),
});
/** A caller's create, over HTTP. */
const callerCreate = async (country: string, metadata: Record<string, unknown>) => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body(country, metadata)),
  });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  return json.id as string;
};
/** The browsers service's create (browsers/service.ts initialize), tagged on the service channel. */
const serviceCreate = async (country: string, service: { browser_id: string; browser_profile_id?: string }) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', body(country), undefined, service);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};
const sessionOf = async (sandboxId: string) => {
  const grants = await residentialGrants(HOST, [sandboxId]);
  expect(grants.map((g) => g.sandboxId)).toEqual([sandboxId]);
  return /_session-([0-9a-z]{8})_lifetime-7d$/.exec(decodeURIComponent(new URL(grants[0].url).password))?.[1];
};
const metadataOf = async (sandboxId: string) =>
  ((await pg!`SELECT metadata FROM sandboxes WHERE id = ${sandboxId}`)[0]?.metadata ?? {}) as Record<string, unknown>;

beforeAll(async () => {
  if (!DB_READY) return;
  process.env.IPROYAL_PROXY_USERNAME = 'resiuser';
  process.env.IPROYAL_PROXY_PASSWORD = 'resipass';
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  // The proxy is for orgs that have paid real money (residentialGrants.ts residentialProxyPaidFor).
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:resi-profile:${ORG}`, actorType: 'stripe',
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

afterAll(async () => {
  if (env.u === undefined) delete process.env.IPROYAL_PROXY_USERNAME; else process.env.IPROYAL_PROXY_USERNAME = env.u;
  if (env.p === undefined) delete process.env.IPROYAL_PROXY_PASSWORD; else process.env.IPROYAL_PROXY_PASSWORD = env.p;
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('browsers started from one profile get one session; a browser without one and a plain sandbox keep their own', async () => {
  const profiled = residentialSessionId('', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } });
  const first = await serviceCreate('us', { browser_id: BRW(1), browser_profile_id: PROFILE });
  const second = await serviceCreate('us', { browser_id: BRW(2), browser_profile_id: PROFILE });
  expect(await metadataOf(first)).toMatchObject({ browser_id: BRW(1), browser_profile_id: PROFILE });
  expect(await sessionOf(first)).toBe(profiled);
  expect(await sessionOf(second)).toBe(profiled);

  // The same profile in another country is another session, never one moved across countries.
  const elsewhere = await serviceCreate('de', { browser_id: BRW(3), browser_profile_id: PROFILE });
  expect(await sessionOf(elsewhere)).toBe(residentialSessionId('', { country: 'de', profile: { orgId: ORG, profileId: PROFILE } }));
  expect(await sessionOf(elsewhere)).not.toBe(profiled);

  const loose = await serviceCreate('us', { browser_id: BRW(4) });
  expect((await metadataOf(loose)).browser_profile_id).toBeUndefined();
  expect(await sessionOf(loose)).toBe(residentialSessionId(loose, { country: 'us' }));

  const plain = await callerCreate('us', { team: 'growth' });
  expect(await sessionOf(plain)).toBe(residentialSessionId(plain, { country: 'us' }));
  expect(new Set([profiled, await sessionOf(loose), await sessionOf(plain)]).size).toBe(3);
}, 60_000);

dbTest('a caller\'s POST /v1/sandboxes cannot set the profile key, so cannot join a profile\'s exit', async () => {
  const forged = await callerCreate('us', { browser_id: BRW(5), browser_profile_id: PROFILE, team: 'growth' });
  const meta = await metadataOf(forged);
  expect(meta.team).toBe('growth');
  expect(meta.browser_profile_id).toBeUndefined();
  expect(meta.browser_id).toBeUndefined();
  expect(await sessionOf(forged)).toBe(residentialSessionId(forged, { country: 'us' }));
  expect(await sessionOf(forged)).not.toBe(residentialSessionId('', { country: 'us', profile: { orgId: ORG, profileId: PROFILE } }));
}, 60_000);
