// ISP mode against real Postgres (ispPool.ts, ispSweep.ts), with a fake provider: Bright Data's
// ISP env keys set to dummies (no call ever leaves the process; the sync gets a fake fetch).
//
//   - every browser from one profile gets the same IP; concurrent ones share it;
//   - an IP one org holds is never handed to another, in a matrix of orgs and claims;
//   - a released IP rests for the cooldown against other orgs, not against its last org;
//   - an empty pool refuses with 503 isp_pool_exhausted;
//   - racing claims are settled by the open-claim unique indexes;
//   - the idle sweep, the orphan sweep, reservations, the provider sync and top-up;
//   - one billing event per claimed hour, exactly once;
//   - the host's grant: the URL of the claimed IP, refused once the claim is released.
//
// Each test seeds its own country and its own TEST-NET-3 addresses, so nothing here can claim
// another test's rows.
//
// Run:
//   DATABASE_URL=... bun test src/ispPool.int.test.ts

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { chargeMicros } from './meterCharge';
import {
  claimIspIp, ispClaimOf, ispGrantUrls, IspRefusal, openIspClaim, profileIspView, releaseIspClaim, releaseProfileIsp,
  ISP_CLAIM_KEY,
} from './ispPool';
import { billIspClaims, releaseDeadBrowserIspClaims, releaseIdleIspClaims, reserveIspIps, syncIspPool } from './ispSweep';

const ACTOR = 'ispPool.int';
const ENV_KEYS = ['BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD', 'BRIGHTDATA_ISP_ZONE',
  'BRIGHTDATA_ISP_ZONE_PASSWORD', 'BRIGHTDATA_API_TOKEN', 'RESIDENTIAL_PROXY_PROVIDERS', 'ISP_AUTO_TOPUP',
  'ISP_POOL_MAX_PER_COUNTRY', 'ISP_TOPUP_BATCH', 'ISP_REUSE_COOLDOWN_DAYS', 'ISP_IDLE_RELEASE_DAYS', 'BRIGHTDATA_ISP_ZONE_ENV_TAG'] as const;
const savedEnv: Record<string, string | undefined> = {};
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.ISP_IP_PRICE, K.ISP_MAX_CLAIMS, K.ISP_MONTHLY_PURCHASE_MAX, K.ORG_OVERRIDES];
// A zone of this run only, so the sync test sees only its own rows.
const ZONE = `isp_int_${process.pid}`;
const SYNC_ZONE = `${ZONE}_sync`;

let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
const orgs: string[] = [];
const profiles: string[] = [];
let ipSeq = 1;

const newOrg = async () => { const o = await makeOrg(pg!); await makeCreditAccount(pg!, o, 100_000_000); orgs.push(o); return o; };
let profileSeq = 0;
const newProfile = async (orgId: string) => {
  // Numbered before the first await, so profiles made at once never share an id.
  const id = `bpf_01KZ${String(profileSeq++).padStart(4, '0')}${process.pid.toString().padStart(8, '0')}AAAAAAAAAA`.slice(0, 30);
  profiles.push(id);
  await pg!`INSERT INTO browser_profiles (id, org_id, name) VALUES (${id}, ${orgId}, ${id})`;
  return id;
};
const brw = (n: number) => `brw_01KZ${String(n).padStart(22, '0')}`;
/** `n` available pool IPs in `country`, each a fresh 203.0.113.x / 198.18.x.y address of this run. */
async function seed(country: string, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = ipSeq++;
    const ip = `198.18.${Math.floor(k / 250)}.${(k % 250) + 1}`;
    const id = `isp_int_${process.pid}_${k}`;
    await pg!`INSERT INTO isp_pool_ips (id, provider, ip, country, zone) VALUES (${id}, 'brightdata', ${ip}, ${country}, ${ZONE})`;
    out.push(ip);
  }
  return out;
}
const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { if (e instanceof IspRefusal) return { status: e.status, code: e.code }; throw e; }
  return null;
};
const openClaimsOn = async (ip: string) =>
  pg!`SELECT c.org_id FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id WHERE p.ip = ${ip} AND p.zone = ${ZONE} AND c.released_at IS NULL`;

beforeAll(async () => {
  if (!DB_READY) return;
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  Object.assign(process.env, {
    BRIGHTDATA_CUSTOMER_ID: 'hl_fake', BRIGHTDATA_ZONE: 'resi_fake', BRIGHTDATA_ZONE_PASSWORD: 'resi-pass',
    BRIGHTDATA_ISP_ZONE: ZONE, BRIGHTDATA_ISP_ZONE_PASSWORD: 'isp-pass', BRIGHTDATA_API_TOKEN: 'tok-fake',
    RESIDENTIAL_PROXY_PROVIDERS: 'brightdata',
    // The zone carries this run's environment word (residentialProxy.ts ispZoneEnvProblem).
    BRIGHTDATA_ISP_ZONE_ENV_TAG: 'int',
  });
  for (const k of ['ISP_AUTO_TOPUP', 'ISP_POOL_MAX_PER_COUNTRY', 'ISP_TOPUP_BATCH', 'ISP_REUSE_COOLDOWN_DAYS', 'ISP_IDLE_RELEASE_DAYS']) delete process.env[k];
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // 730000 µ$ per IP-month = 1000 µ$ per hour, so every amount reads in hours.
  await setConfig(K.ISP_IP_PRICE, 730_000, ACTOR);
  // The purchase budget is one count for the whole database: room for this file's buys, unless a test sets it.
  await setConfig(K.ISP_MONTHLY_PURCHASE_MAX, 1000, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  if (!pg) return;
  await pg`DELETE FROM isp_claims WHERE ip_id IN (SELECT id FROM isp_pool_ips WHERE zone LIKE ${ZONE + '%'})`;
  await pg`DELETE FROM isp_pool_ips WHERE zone LIKE ${ZONE + '%'}`;
  await pg`DELETE FROM isp_purchases WHERE zone LIKE ${ZONE + '%'}`;
  await pg`DELETE FROM browser_profiles WHERE id IN ${pg(profiles.length ? profiles : ['-'])}`;
  for (const o of orgs) {
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('every browser from one profile leaves from the same IP, sequential or at once', async () => {
  const org = await newOrg();
  const profile = await newProfile(org);
  await seed('is', 5);
  const first = await claimIspIp({ orgId: org, country: 'IS', profileId: profile, browserId: brw(1) });
  expect(first.fresh).toBe(true);
  const ips = new Set<string>([first.ip]);
  for (let i = 2; i <= 20; i++) {
    const h = await claimIspIp({ orgId: org, country: 'is', profileId: profile, browserId: brw(i) });
    expect(h.fresh).toBe(false);
    ips.add(h.ip);
  }
  // Ten creates of the same profile at once: still that one IP, still one claim.
  const together = await Promise.all(Array.from({ length: 10 }, (_, i) => claimIspIp({ orgId: org, country: 'is', profileId: profile, browserId: brw(100 + i) })));
  for (const h of together) ips.add(h.ip);
  expect([...ips]).toEqual([first.ip]);
  expect((await pg!`SELECT count(*)::int AS n FROM isp_claims WHERE profile_id = ${profile}`)[0].n).toBe(1);
  // The profile read shows it, upper-case country.
  expect(await profileIspView(org, profile)).toMatchObject({ ip: first.ip, country: 'IS' });
  // Another country on the same profile is refused, not a second IP.
  await seed('mt', 1);
  expect(await refusal(claimIspIp({ orgId: org, country: 'mt', profileId: profile, browserId: brw(30) }))).toEqual({ status: 409, code: 'isp_country_mismatch' });
  console.log(`[metric] ip_stability: 30 claims from one profile (20 sequential, 10 concurrent) -> ${ips.size} distinct IP`);
}, 60_000);

dbTest('an IP one org holds is never handed to another org (matrix)', async () => {
  const pool = await seed('lu', 6);
  const matrix = await Promise.all([1, 2, 3, 4].map(() => newOrg()));
  const held = new Map<string, string>(); // ip -> org
  let refusedFull = 0;
  // Each org: two profiles and one browser without a profile, all at once: 12 asks for 6 IPs.
  const asks = (await Promise.all(matrix.flatMap((org, oi) => [
    newProfile(org).then((p) => ({ org, profileId: p as string | null, browserId: brw(200 + oi * 3) })),
    newProfile(org).then((p) => ({ org, profileId: p as string | null, browserId: brw(201 + oi * 3) })),
    Promise.resolve({ org, profileId: null as string | null, browserId: brw(202 + oi * 3) }),
  ])));
  const results = await Promise.allSettled(asks.map((a) => claimIspIp({ orgId: a.org, country: 'lu', profileId: a.profileId, browserId: a.browserId })));
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const prior = held.get(r.value.ip);
      expect(prior === undefined || prior === r.value.orgId).toBe(true);
      held.set(r.value.ip, r.value.orgId);
    } else {
      expect(r.reason).toBeInstanceOf(IspRefusal);
      expect((r.reason as IspRefusal).code).toBe('isp_pool_exhausted');
      refusedFull++;
    }
  }
  expect(held.size).toBe(6);
  expect(refusedFull).toBe(6);
  // The database agrees: no pool IP of this run has two open claims.
  let crossOrg = 0;
  for (const ip of pool) if ((await openClaimsOn(ip)).length > 1) crossOrg++;
  expect(crossOrg).toBe(0);
  console.log(`[metric] cross_org_reuse: 4 orgs x 3 holders racing for 6 IPs -> ${held.size} held, ${refusedFull} refused 503, ${crossOrg} IPs with two orgs`);
}, 60_000);

dbTest('a released IP rests against other orgs for the cooldown, but its last org may take it back at once', async () => {
  const [ip] = await seed('cy', 1);
  const a = await newOrg(), b = await newOrg();
  const pa = await newProfile(a), pb = await newProfile(b);
  const held = await claimIspIp({ orgId: a, country: 'cy', profileId: pa, browserId: brw(300) });
  expect(held.ip).toBe(ip);
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(301) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  expect(await releaseProfileIsp(a, pa, 'owner')).toEqual({ ip, country: 'cy' });
  // Released, resting: org B is still refused.
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(302) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  // Org A takes the same IP back at once.
  const again = await claimIspIp({ orgId: a, country: 'cy', profileId: pa, browserId: brw(303) });
  expect(again.ip).toBe(ip);
  expect(again.claimId).not.toBe(held.claimId);
  await releaseIspClaim(again.claimId, 'owner');
  // 13 days on, still resting; 14 days on (the default cooldown), org B may claim it.
  await pg!`UPDATE isp_pool_ips SET released_at = now() - interval '13 days' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(await refusal(claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(304) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  await pg!`UPDATE isp_pool_ips SET released_at = now() - interval '14 days 1 minute' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect((await claimIspIp({ orgId: b, country: 'cy', profileId: pb, browserId: brw(305) })).ip).toBe(ip);
}, 60_000);

dbTest('an empty pool, or a country the pool does not have, is a 503 isp_pool_exhausted', async () => {
  const org = await newOrg();
  expect(await refusal(claimIspIp({ orgId: org, country: 'ad', browserId: brw(400) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  expect((await pg!`SELECT count(*)::int AS n FROM isp_claims WHERE org_id = ${org}`)[0].n).toBe(0);
  // A retired IP is not claimable either.
  const [ip] = await seed('ad', 1);
  await pg!`UPDATE isp_pool_ips SET state = 'retired' WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(await refusal(claimIspIp({ orgId: org, country: 'ad', browserId: brw(401) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
}, 60_000);

dbTest('racing claims: the open-claim unique index lets one IP have one claim', async () => {
  const [ip] = await seed('li', 1);
  const racers = await Promise.all(Array.from({ length: 8 }, () => newOrg()));
  const results = await Promise.allSettled(racers.map((org, i) => claimIspIp({ orgId: org, country: 'li', browserId: brw(500 + i) })));
  const won = results.filter((r) => r.status === 'fulfilled');
  expect(won.length).toBe(1);
  expect(results.filter((r) => r.status === 'rejected' && (r.reason as IspRefusal).code === 'isp_pool_exhausted').length).toBe(7);
  expect((await openClaimsOn(ip)).length).toBe(1);
  // The index itself, without the claim's row lock: a second open claim on the IP is refused by Postgres.
  const [{ id: ipId }] = await pg!`SELECT id FROM isp_pool_ips WHERE ip = ${ip} AND zone = ${ZONE}`;
  const err = await pg!`INSERT INTO isp_claims (id, ip_id, org_id, browser_id, billed_through)
                        VALUES (${'ispc_01KZ0000000000000000000RACE'}, ${ipId}, ${racers[1]}, ${brw(599)}, now())`.catch((e) => e);
  expect(err?.code).toBe('23505');
  expect(err?.constraint_name).toBe('isp_claims_open_ip_uniq');
}, 60_000);

dbTest('the idle sweep releases claims unused for ISP_IDLE_RELEASE_DAYS, and claims whose profile is gone', async () => {
  await seed('mc', 3);
  const org = await newOrg();
  const [used, idle, orphan] = [await newProfile(org), await newProfile(org), await newProfile(org)];
  const u = await claimIspIp({ orgId: org, country: 'mc', profileId: used, browserId: brw(600) });
  const i = await claimIspIp({ orgId: org, country: 'mc', profileId: idle, browserId: brw(601) });
  const o = await claimIspIp({ orgId: org, country: 'mc', profileId: orphan, browserId: brw(602) });
  await pg!`UPDATE isp_claims SET last_used_at = now() - interval '29 days' WHERE id = ${u.claimId}`;
  await pg!`UPDATE isp_claims SET last_used_at = now() - interval '31 days' WHERE id = ${i.claimId}`;
  await pg!`DELETE FROM browser_profiles WHERE id = ${orphan}`;
  const swept = await releaseIdleIspClaims();
  expect(swept.idle).toBeGreaterThanOrEqual(1);
  expect(swept.orphaned).toBeGreaterThanOrEqual(1);
  const state = Object.fromEntries((await pg!`SELECT id, release_reason FROM isp_claims WHERE id IN ${pg!([u.claimId, i.claimId, o.claimId])}`)
    .map((r: any) => [r.id, r.release_reason]));
  expect(state).toEqual({ [u.claimId]: null, [i.claimId]: 'idle', [o.claimId]: 'profile_deleted' });
  // Released IPs are available again, resting from now, with this org as their last.
  const [p] = await pg!`SELECT state, last_org_id, released_at IS NOT NULL AS rested FROM isp_pool_ips WHERE ip = ${i.ip} AND zone = ${ZONE}`;
  expect(p).toMatchObject({ state: 'available', last_org_id: org, rested: true });
}, 60_000);

dbTest('one billing event per claimed hour, exactly once, through the release', async () => {
  await seed('sm', 1);
  const org = await newOrg();
  const profile = await newProfile(org);
  const h = await claimIspIp({ orgId: org, country: 'sm', profileId: profile, browserId: brw(700) });
  // The claim is three hours old: hours h-3, h-2, h-1 and the current one are claimed hours.
  await pg!`UPDATE isp_claims SET claimed_at = now() - interval '3 hours', billed_through = date_trunc('hour', now() - interval '3 hours') WHERE id = ${h.claimId}`;
  const one = await billIspClaims();
  expect(one.failed).toBe(0);
  const events = async (): Promise<any[]> => [...await pg!`SELECT event_type, size_class, quantity::int AS q, unit_price_micros::int AS price, sandbox_id
                                   FROM billing_events WHERE org_id = ${org} ORDER BY ts`];
  expect(await events()).toEqual([{ event_type: 'browser.isp_ip', size_class: 'isp_ip_hours', q: 4, price: 730_000, sandbox_id: null }]);
  expect(chargeMicros(4, 730_000, 'isp_ip_hours')).toBe(4000);
  // Again within the hour: nothing more.
  await billIspClaims();
  expect((await events()).length).toBe(1);
  // The debit reached the ledger once, under the settlement key (billing enforced, dual write).
  const debits = await pg!`SELECT amount_micros::bigint AS m, idempotency_key AS k FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`;
  expect(debits.map((d: any) => [Number(d.m), String(d.k).startsWith(`isp_ip:${h.claimId}:`)])).toEqual([[-4000, true]]);
  // Released (idle) two hours into the future of its cursor: the hours up to its last one, once.
  // (An owner's release is charged for the cooldown at least: its own test below.)
  await pg!`UPDATE isp_claims SET billed_through = billed_through - interval '2 hours' WHERE id = ${h.claimId}`;
  await releaseIspClaim(h.claimId, 'idle');
  await billIspClaims();
  await billIspClaims();
  const after = await events();
  expect(after.length).toBe(2);
  expect(after[1]).toMatchObject({ q: 2 });
  const [{ through, released }] = await pg!`SELECT billed_through AS through, date_trunc('hour', released_at) + interval '1 hour' AS released FROM isp_claims WHERE id = ${h.claimId}`;
  expect(new Date(through).getTime()).toBe(new Date(released).getTime());
  console.log(`[metric] billing: 3h-old claim -> 1 event of 4 IP-hours (${chargeMicros(4, 730_000, 'isp_ip_hours')} µ$); replay -> 0 events; release -> 1 event`);
}, 60_000);

dbTest('the grant is the URL of the claimed IP for its own org only, and none once released', async () => {
  const [ip] = await seed('va', 1);
  const org = await newOrg(), other = await newOrg();
  const h = await claimIspIp({ orgId: org, country: 'va', browserId: brw(800) });
  const meta = { browser_id: brw(800), [ISP_CLAIM_KEY]: h.claimId };
  expect(ispClaimOf({ metadata: meta })).toBe(h.claimId);
  // Not on a sandbox that is no browser's, and not in another shape.
  expect(ispClaimOf({ metadata: { [ISP_CLAIM_KEY]: h.claimId } })).toBeNull();
  expect(ispClaimOf({ metadata: { browser_id: brw(800), [ISP_CLAIM_KEY]: 'ispc_x' } })).toBeNull();
  const grants = await ispGrantUrls([{ id: 'sbx_mine', orgId: org, claimId: h.claimId }, { id: 'sbx_theirs', orgId: other, claimId: h.claimId }]);
  expect([...grants.keys()]).toEqual(['sbx_mine']);
  const u = new URL(grants.get('sbx_mine')!);
  expect(`${u.protocol}//${u.host}`).toBe('http://brd.superproxy.io:44445');
  expect(decodeURIComponent(u.username)).toBe(`brd-customer-hl_fake-zone-${ZONE}-ip-${ip}`);
  expect(decodeURIComponent(u.password)).toBe('isp-pass');
  await releaseIspClaim(h.claimId, 'browser_deleted');
  expect((await ispGrantUrls([{ id: 'sbx_mine', orgId: org, claimId: h.claimId }])).size).toBe(0);
}, 60_000);

dbTest('a create refused before its sandbox gives back a claim it made, never one another create is using', async () => {
  await seed('fo', 2);
  const org = await newOrg();
  const profile = await newProfile(org);
  const made = await claimIspIp({ orgId: org, country: 'fo', profileId: profile, browserId: brw(900) });
  expect(made.fresh).toBe(true);
  // A second create of the profile picked it up meanwhile (it marks picked_at): kept.
  const again = await claimIspIp({ orgId: org, country: 'fo', profileId: profile, browserId: brw(901) });
  expect(again.claimId).toBe(made.claimId);
  expect(await releaseIspClaim(made.claimId, 'create_refused', { onlyIfUnused: true })).toBeNull();
  expect((await openIspClaim(org, { profileId: profile }))?.claimId).toBe(made.claimId);
  // Granted to a host: kept too.
  await pg!`UPDATE isp_claims SET picked_at = NULL, granted_at = now() WHERE id = ${made.claimId}`;
  expect(await releaseIspClaim(made.claimId, 'create_refused', { onlyIfUnused: true })).toBeNull();
  // Unused since it was made: given back.
  await pg!`UPDATE isp_claims SET picked_at = NULL, granted_at = NULL WHERE id = ${made.claimId}`;
  expect(await releaseIspClaim(made.claimId, 'create_refused', { onlyIfUnused: true })).toEqual({ ip: made.ip, country: 'fo' });
  expect(await openIspClaim(org, { profileId: profile })).toBeNull();
}, 60_000);

dbTest('a reservation keeps an org\'s IPs from every other org, held or not', async () => {
  const [ip1, ip2] = await seed('gi', 2);
  const r = await newOrg(), x = await newOrg();
  expect(await reserveIspIps([{ orgId: r, country: 'gi', count: 1 }])).toMatchObject({ reserved: 1 });
  const [{ ip: reserved }] = await pg!`SELECT ip FROM isp_pool_ips WHERE zone = ${ZONE} AND country = 'gi' AND reserved_org_id = ${r}`;
  const free = reserved === ip1 ? ip2 : ip1;
  // Org X gets the unreserved one, then nothing.
  expect((await claimIspIp({ orgId: x, country: 'gi', browserId: brw(1000) })).ip).toBe(free);
  expect(await refusal(claimIspIp({ orgId: x, country: 'gi', browserId: brw(1001) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
  // Org R gets its reserved one.
  expect((await claimIspIp({ orgId: r, country: 'gi', browserId: brw(1002) })).ip).toBe(reserved);
  // The operator removes the reservation: given back, and the claim stays.
  expect(await reserveIspIps([])).toMatchObject({ unreserved: 1 });
  expect((await openClaimsOn(reserved)).length).toBe(1);
}, 60_000);

dbTest('the provider sync adds new IPs, retires missing ones (releasing their claims), and tops up only when asked', async () => {
  // A zone of its own: the sync owns every row of its zone, and the other tests' rows are not this zone's.
  process.env.BRIGHTDATA_ISP_ZONE = SYNC_ZONE;
  const org = await newOrg();
  const calls: { method: string; url: string; body?: any }[] = [];
  let listed: Array<{ ip: string; maxmind: string }> = [{ ip: '198.19.0.1', maxmind: 'NO' }, { ip: '198.19.0.2', maxmind: 'no' }, { ip: 'bogus', maxmind: 'no' }];
  const fake = (async (url: string, init: any) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    expect(init.headers.authorization).toBe('Bearer tok-fake');
    if (init.method === 'GET') return new Response(JSON.stringify({ ips: listed }), { status: 200 });
    const { count: n, country } = JSON.parse(init.body);
    const fresh = Array.from({ length: n }, (_, i) => `198.19.1.${i + 1}`);
    // Bought IPs are in the zone's list from now on, as at the provider.
    listed = [...listed, ...fresh.map((ip) => ({ ip, maxmind: country }))];
    return new Response(JSON.stringify({ ips: [], new_ips: fresh }), { status: 200 });
  }) as unknown as typeof fetch;
  const [first] = await syncIspPool(fake);
  expect(first).toMatchObject({ provider: 'brightdata', listed: 2, added: 2, retired: 0, bought: 0 });
  expect(calls[0].url).toBe(`https://api.brightdata.com/zone/ips?zone=${SYNC_ZONE}`);
  // Countries come lower-cased from maxmind; the invalid address was dropped.
  expect((await pg!`SELECT ip, country, state FROM isp_pool_ips WHERE zone = ${SYNC_ZONE} AND country = 'no' ORDER BY ip`).map((r: any) => r.ip)).toEqual(['198.19.0.1', '198.19.0.2']);
  const h = await claimIspIp({ orgId: org, country: 'no', browserId: brw(1100) });
  // The zone drops the held IP. Pooled minutes ago: never retired that young.
  listed = listed.filter((l) => l.ip !== h.ip);
  expect((await syncIspPool(fake))[0].retired).toBe(0);
  expect((await pg!`SELECT state FROM isp_pool_ips WHERE ip = ${h.ip} AND zone = ${SYNC_ZONE}`)[0].state).toBe('claimed');
  // A day and more on: retired, and its claim released.
  await pg!`UPDATE isp_pool_ips SET created_at = now() - interval '25 hours' WHERE zone = ${SYNC_ZONE}`;
  const [second] = await syncIspPool(fake);
  expect(second.retired).toBe(1);
  expect((await pg!`SELECT release_reason FROM isp_claims WHERE id = ${h.claimId}`)[0].release_reason).toBe('retired');
  expect((await pg!`SELECT state FROM isp_pool_ips WHERE ip = ${h.ip} AND zone = ${SYNC_ZONE}`)[0].state).toBe('retired');
  // An empty answer retires nothing.
  const saved = listed; listed = [];
  expect((await syncIspPool(fake))[0].retired).toBe(0);
  listed = saved;
  // Top-up off (the default): the exhausted country buys nothing.
  const other = await newOrg();
  await claimIspIp({ orgId: other, country: 'no', browserId: brw(1101) });
  calls.length = 0;
  expect((await syncIspPool(fake))[0].bought).toBe(0);
  expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  // On, with a cap: one batch of ISP_TOPUP_BATCH, capped by ISP_POOL_MAX_PER_COUNTRY.
  process.env.ISP_AUTO_TOPUP = '1'; process.env.ISP_TOPUP_BATCH = '5'; process.env.ISP_POOL_MAX_PER_COUNTRY = '4';
  try {
    const [topped] = await syncIspPool(fake);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.body)).toEqual([{ customer: 'hl_fake', zone: SYNC_ZONE, count: 3, country: 'no' }]);
    expect(topped.bought).toBe(3);
    // Full at the cap with nothing free: no more buying.
    for (let i = 0; i < 3; i++) await claimIspIp({ orgId: other, country: 'no', profileId: await newProfile(other), browserId: brw(1102 + i) });
    calls.length = 0;
    await syncIspPool(fake);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  } finally {
    delete process.env.ISP_AUTO_TOPUP; delete process.env.ISP_TOPUP_BATCH; delete process.env.ISP_POOL_MAX_PER_COUNTRY;
    process.env.BRIGHTDATA_ISP_ZONE = ZONE;
  }
}, 60_000);

// ── spend safety ────────────────────────────────────────────────────────────

/** A fake Bright Data zone for the top-up tests: GET lists `zone.ips`, GET ?ip_per_country=true counts them
 *  (or answers `zone.counts`), POST buys `count` fresh addresses listed with `zone.listAs` as their maxmind. */
function fakeZone(prefix: string) {
  const zone = {
    ips: [] as Array<{ ip: string; maxmind?: string }>, posts: [] as any[], counts: null as Record<string, number> | null,
    listAs: (country: string) => country as string | undefined, seq: 0, postDelayMs: 0,
  };
  const f = (async (url: string, init: any) => {
    if (init.method === 'GET' && url.includes('ip_per_country=true')) {
      const counts = zone.counts ?? zone.ips.reduce((m, i) => (i.maxmind ? { ...m, [i.maxmind]: (m[i.maxmind] ?? 0) + 1 } : m), {} as Record<string, number>);
      return new Response(JSON.stringify(counts), { status: 200 });
    }
    if (init.method === 'GET') return new Response(JSON.stringify({ ips: zone.ips }), { status: 200 });
    const body = JSON.parse(init.body);
    zone.posts.push(body);
    if (zone.postDelayMs) await new Promise((r) => setTimeout(r, zone.postDelayMs));
    const fresh = Array.from({ length: body.count }, () => `${prefix}.${++zone.seq}`);
    zone.ips.push(...fresh.map((ip) => ({ ip, maxmind: zone.listAs(body.country) })));
    return new Response(JSON.stringify({ ips: [], new_ips: fresh }), { status: 200 });
  }) as unknown as typeof fetch;
  return { zone, f };
}
async function withZone<T>(suffix: string, env: Record<string, string>, fn: (zone: string) => Promise<T>): Promise<T> {
  const zone = `${ZONE}_${suffix}`;
  process.env.BRIGHTDATA_ISP_ZONE = zone;
  Object.assign(process.env, { ISP_AUTO_TOPUP: '1', ISP_TOPUP_BATCH: '2', ISP_POOL_MAX_PER_COUNTRY: '10', ...env });
  try { return await fn(zone); } finally {
    for (const k of ['ISP_AUTO_TOPUP', 'ISP_TOPUP_BATCH', 'ISP_POOL_MAX_PER_COUNTRY']) delete process.env[k];
    process.env.BRIGHTDATA_ISP_ZONE = ZONE;
  }
}
const seedIn = async (zone: string, country: string, ip: string, extra: { releasedDaysAgo?: number; lastOrg?: string; state?: string } = {}) => {
  const id = `isp_int_${process.pid}_${ipSeq++}`;
  await pg!`INSERT INTO isp_pool_ips (id, provider, ip, country, zone, state, released_at, last_org_id, created_at)
            VALUES (${id}, 'brightdata', ${ip}, ${country}, ${zone}, ${extra.state ?? 'available'},
                    ${extra.releasedDaysAgo === undefined ? null : new Date(Date.now() - extra.releasedDaysAgo * 86_400_000)},
                    ${extra.lastOrg ?? null}, now() - interval '3 days')`;
  return id;
};

dbTest('a claim given back before any grant leaves the pool row as it was: no cooldown, no charge', async () => {
  const [ip] = await seed('tv', 1);
  const a = await newOrg(), b = await newOrg(), c = await newOrg();
  // Org B held the IP and released it 20 days ago: rested, free for anyone.
  await pg!`UPDATE isp_pool_ips SET released_at = now() - interval '20 days', last_org_id = ${b} WHERE ip = ${ip} AND zone = ${ZONE}`;
  const made = await claimIspIp({ orgId: a, country: 'tv', browserId: brw(1200) });
  // Org A's create is refused before its sandbox: the give-back.
  expect(await releaseIspClaim(made.claimId, 'create_refused')).toEqual({ ip, country: 'tv' });
  const [row] = await pg!`SELECT last_org_id, released_at < now() - interval '19 days' AS rested FROM isp_pool_ips WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(row).toEqual({ last_org_id: b, rested: true });
  // So org C may claim it at once, and org A's refused create costs nothing.
  const cHeld = await claimIspIp({ orgId: c, country: 'tv', browserId: brw(1201) });
  expect(cHeld.ip).toBe(ip);
  await billIspClaims();
  expect((await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${a}`)[0].n).toBe(0);
  // A claim that carried traffic is different: its give-back rests the IP from now, against org A.
  await ispGrantUrls([{ id: 'sbx_c', orgId: c, claimId: cHeld.claimId }]);
  expect(await releaseIspClaim(cHeld.claimId, 'create_refused')).toEqual({ ip, country: 'tv' });
  const [after] = await pg!`SELECT last_org_id, released_at > now() - interval '1 minute' AS fresh FROM isp_pool_ips WHERE ip = ${ip} AND zone = ${ZONE}`;
  expect(after).toEqual({ last_org_id: c, fresh: true });
  expect(await refusal(claimIspIp({ orgId: a, country: 'tv', browserId: brw(1202) }))).toEqual({ status: 503, code: 'isp_pool_exhausted' });
}, 60_000);

dbTest('one org holds at most isp.max_claims_per_org_country open claims per country, even at once; ispMaxClaims overrides', async () => {
  await seed('to', 12);
  await setConfig(K.ISP_MAX_CLAIMS, 2, ACTOR);
  await loadConfig();
  try {
    const org = await newOrg();
    const [p1, p2, p3] = [await newProfile(org), await newProfile(org), await newProfile(org)];
    await claimIspIp({ orgId: org, country: 'to', profileId: p1, browserId: brw(1300) });
    await claimIspIp({ orgId: org, country: 'to', profileId: p2, browserId: brw(1301) });
    expect(await refusal(claimIspIp({ orgId: org, country: 'to', profileId: p3, browserId: brw(1302) }))).toEqual({ status: 409, code: 'isp_claim_limit' });
    expect(await refusal(claimIspIp({ orgId: org, country: 'to', browserId: brw(1303) }))).toEqual({ status: 409, code: 'isp_claim_limit' });
    // A profile that holds one gets it back at the limit; another country is counted apart.
    expect((await claimIspIp({ orgId: org, country: 'to', profileId: p1, browserId: brw(1304) })).fresh).toBe(false);
    await seed('tk', 1);
    expect((await claimIspIp({ orgId: org, country: 'tk', browserId: brw(1305) })).fresh).toBe(true);
    // The operator raises it for this org.
    await setConfig(K.ORG_OVERRIDES, { ...(snapshot.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { ispMaxClaims: 3 } }, ACTOR);
    await loadConfig();
    expect((await claimIspIp({ orgId: org, country: 'to', profileId: p3, browserId: brw(1306) })).fresh).toBe(true);
    // Six claims of one org at once against a limit of 2: two win.
    const racer = await newOrg();
    const profs = await Promise.all(Array.from({ length: 6 }, () => newProfile(racer)));
    const r = await Promise.allSettled(profs.map((p, i) => claimIspIp({ orgId: racer, country: 'to', profileId: p, browserId: brw(1310 + i) })));
    expect(r.filter((x) => x.status === 'fulfilled').length).toBe(2);
    expect(r.filter((x) => x.status === 'rejected' && (x.reason as IspRefusal).code === 'isp_claim_limit').length).toBe(4);
    console.log(`[metric] claim_cap: 6 concurrent claims of one org at a limit of 2 -> ${r.filter((x) => x.status === 'fulfilled').length} held`);
  } finally {
    await pg!`DELETE FROM app_config WHERE key IN (${K.ISP_MAX_CLAIMS}, ${K.ORG_OVERRIDES})`;
    const o = snapshot.find((x) => x.key === K.ORG_OVERRIDES);
    if (o) await setConfig(K.ORG_OVERRIDES, o.value, ACTOR);
    await loadConfig();
  }
}, 60_000);

/** Each billing event of `org` on ISP IPs: its claim, its hours, and the [from, to) it covered. */
const ispEvents = async (org: string) => (await pg!`
  SELECT split_part(id, ':', 2) AS claim, quantity::int AS q,
         split_part(id, ':', 3) || ':' || split_part(id, ':', 4) || ':' || split_part(id, ':', 5) AS from_iso,
         split_part(id, ':', 6) || ':' || split_part(id, ':', 7) || ':' || split_part(id, ':', 8) AS to_iso
    FROM billing_events WHERE org_id = ${org} AND event_type = 'browser.isp_ip'`).map((r: any) => ({
  claim: String(r.claim), q: Number(r.q), from: Date.parse(r.from_iso), to: Date.parse(r.to_iso),
}));
/** No hour charged twice: the events' ranges, sorted, never overlap. */
const overlaps = (ev: Array<{ from: number; to: number }>) =>
  [...ev].sort((a, b) => a.from - b.from).filter((e, i, a) => i > 0 && e.from < a[i - 1]!.to).length;
const H = 3_600_000;
/** Move every claim of `org`, and the pool rows it touched, `hours` into the past. */
const age = async (org: string, hours: number) => {
  const by = `${hours} hours`;
  await pg!`UPDATE isp_claims SET claimed_at = claimed_at - ${by}::interval, released_at = released_at - ${by}::interval,
                                  billed_through = billed_through - ${by}::interval, last_used_at = last_used_at - ${by}::interval,
                                  prev_released_at = prev_released_at - ${by}::interval
             WHERE org_id = ${org}`;
  await pg!`UPDATE isp_pool_ips SET released_at = released_at - ${by}::interval WHERE last_org_id = ${org}`;
};

dbTest('an owner\'s release charges each hour the IP rests, and stops the hour the same org takes it back: no hour twice', async () => {
  const [ip] = await seed('tl', 1);
  const org = await newOrg();
  const first = await claimIspIp({ orgId: org, country: 'tl', profileId: await newProfile(org), browserId: brw(1400) });
  await releaseIspClaim(first.claimId, 'owner');
  // Six hours on: the hour it was held, and 5 completed hours of rest (the current one is not over).
  await age(org, 6);
  await billIspClaims();
  const resting = await ispEvents(org);
  expect(resting.map((e) => [e.claim, e.q])).toEqual([[first.claimId, 6]]);
  // The org takes the IP back (another of its profiles): the rest stops, the new claim bills from this hour.
  const again = await claimIspIp({ orgId: org, country: 'tl', profileId: await newProfile(org), browserId: brw(1401) });
  expect(again.ip).toBe(ip);
  await billIspClaims();
  await billIspClaims();
  const ev = await ispEvents(org);
  const by = (c: string) => ev.filter((e) => e.claim === c).reduce((a, e) => a + e.q, 0);
  expect([by(first.claimId), by(again.claimId)]).toEqual([6, 1]);
  expect(overlaps(ev)).toBe(0);
  // Released and taken back within the same hour: that hour is not charged again either.
  await releaseIspClaim(again.claimId, 'owner');
  const third = await claimIspIp({ orgId: org, country: 'tl', profileId: await newProfile(org), browserId: brw(1402) });
  await billIspClaims();
  expect(overlaps(await ispEvents(org))).toBe(0);
  expect((await ispEvents(org)).filter((e) => e.claim === third.claimId)).toEqual([]);
  console.log(`[metric] owner_release_rest: 1 held hour + 5 resting -> ${by(first.claimId)} IP-hours; reclaim -> ${by(again.claimId)} more, 0 overlapping`);
}, 60_000);

dbTest('a reclaim that is open but never granted stops the rest too; given back untouched, the rest resumes', async () => {
  const [ip] = await seed('tz', 1);
  const org = await newOrg();
  const first = await claimIspIp({ orgId: org, country: 'tz', profileId: await newProfile(org), browserId: brw(1420) });
  await releaseIspClaim(first.claimId, 'owner');
  // The org takes it back at once (say its browser then failed before any host asked): open, no grant.
  const again = await claimIspIp({ orgId: org, country: 'tz', profileId: await newProfile(org), browserId: brw(1421) });
  expect(again.ip).toBe(ip);
  expect((await pg!`SELECT granted_at, released_at FROM isp_claims WHERE id = ${again.claimId}`)[0]).toEqual({ granted_at: null, released_at: null });
  await age(org, 4);
  await billIspClaims();
  await billIspClaims();
  let ev = await ispEvents(org);
  const by = (c: string) => ev.filter((e) => e.claim === c).reduce((a, e) => a + e.q, 0);
  // The first claim: its held hour, no rest (the IP was held again). The open one: its own hours, from the next hour on.
  expect(overlaps(ev)).toBe(0);
  expect(by(first.claimId)).toBe(1);
  expect(by(again.claimId)).toBe(4);
  // Given back untouched now: the first claim's rest is owed again, from after the hours the open
  // claim was charged (its 4, through the end of this hour). Three hours on, 2 completed hours of
  // rest: 1 + 4 + 2 = 7 charges for the 7 hours since the first claim. (The event ranges are not
  // compared here: `age` moves the claims, not the events already written.)
  await releaseIspClaim(again.claimId, 'create_refused');
  await age(org, 3);
  await billIspClaims();
  ev = await ispEvents(org);
  expect([by(first.claimId), by(again.claimId)]).toEqual([3, 4]);
}, 60_000);

dbTest('a create-use-delete loop on one IP, without a profile, charges each hour once: held hours plus actual rest', async () => {
  const [ip] = await seed('tw', 1);
  const org = await newOrg();
  const claims: string[] = [];
  for (let i = 0; i < 5; i++) {
    const h = await claimIspIp({ orgId: org, country: 'tw', browserId: brw(1450 + i) });
    expect(h.ip).toBe(ip);
    await releaseIspClaim(h.claimId, 'browser_deleted');
    claims.push(h.claimId);
  }
  // All five within one hour, then 3 hours pass: the hour they were held, and 2 completed hours of rest.
  await age(org, 3);
  await billIspClaims();
  await billIspClaims();
  const ev = await ispEvents(org);
  const total = ev.reduce((a, e) => a + e.q, 0);
  expect(overlaps(ev)).toBe(0);
  expect(total).toBe(3);
  console.log(`[metric] create_use_delete_loop: 5 browsers on one IP in one hour, then 3 hours -> ${total} IP-hours charged`);
}, 60_000);

dbTest('the rest ends with the cooldown; an idle release, a retired IP and an IP reserved for the org rest without a charge', async () => {
  await seed('tg', 4);
  const org = await newOrg();
  const hold = async (n: number) => claimIspIp({ orgId: org, country: 'tg', profileId: await newProfile(org), browserId: brw(1500 + n) });
  const [owned, idle, retired, reserved] = [await hold(0), await hold(1), await hold(2), await hold(3)];
  await releaseIspClaim(owned.claimId, 'owner');
  await releaseIspClaim(idle.claimId, 'idle');
  await releaseIspClaim(retired.claimId, 'owner');
  await releaseIspClaim(reserved.claimId, 'owner');
  await pg!`UPDATE isp_pool_ips SET state = 'retired' WHERE ip = ${retired.ip} AND zone = ${ZONE}`;
  await pg!`UPDATE isp_pool_ips SET reserved_org_id = ${org} WHERE ip = ${reserved.ip} AND zone = ${ZONE}`;
  // Released 20 days ago: the 14-day cooldown is over.
  await age(org, 20 * 24);
  await billIspClaims();
  await billIspClaims();
  const ev = await ispEvents(org);
  const by = (c: string) => ev.filter((e) => e.claim === c).reduce((a, e) => a + e.q, 0);
  // Held: the one hour. Rest: through the hour the cooldown ended (14 days after the release, less its partial hour).
  const [{ rest }] = await pg!`SELECT (EXTRACT(EPOCH FROM date_trunc('hour', released_at + interval '14 days')
                                       - (date_trunc('hour', released_at) + interval '1 hour')) / 3600)::int AS rest
                                 FROM isp_claims WHERE id = ${owned.claimId}`;
  expect(by(owned.claimId)).toBe(1 + Number(rest));
  expect([by(idle.claimId), by(retired.claimId), by(reserved.claimId)]).toEqual([1, 1, 1]);
}, 60_000);

dbTest('the dead-browser sweep releases a failed or never-started browser as browser_failed, a deleted one as browser_deleted', async () => {
  await seed('tm', 3);
  const org = await newOrg();
  const ids3 = [brw(1600), brw(1601), brw(1602)];
  const held = await Promise.all(ids3.map((b) => claimIspIp({ orgId: org, country: 'tm', browserId: b })));
  await pg!`UPDATE isp_claims SET claimed_at = now() - interval '20 minutes' WHERE org_id = ${org}`;
  await pg!`INSERT INTO browsers (id, org_id, failed_at, created_at) VALUES (${ids3[0]}, ${org}, now(), now() - interval '20 minutes')`;
  await pg!`INSERT INTO browsers (id, org_id, created_at) VALUES (${ids3[1]}, ${org}, now() - interval '20 minutes')`;
  await pg!`INSERT INTO browsers (id, org_id, ready_at, deleted_at, created_at) VALUES (${ids3[2]}, ${org}, now(), now(), now() - interval '20 minutes')`;
  try {
    expect(await releaseDeadBrowserIspClaims()).toBeGreaterThanOrEqual(3);
    const reason = Object.fromEntries((await pg!`SELECT id, release_reason FROM isp_claims WHERE org_id = ${org}`).map((r: any) => [r.id, r.release_reason]));
    expect(held.map((h) => reason[h.claimId])).toEqual(['browser_failed', 'browser_failed', 'browser_deleted']);
    // A day on: the failed ones are charged their held hour only; the deleted one its rest too.
    await age(org, 24);
    await billIspClaims();
    const ev = await ispEvents(org);
    const by = (c: string) => ev.filter((e) => e.claim === c).reduce((a, e) => a + e.q, 0);
    expect(by(held[0]!.claimId)).toBe(1);
    expect(by(held[1]!.claimId)).toBe(1);
    expect(by(held[2]!.claimId)).toBeGreaterThan(1);
  } finally {
    await pg!`DELETE FROM browsers WHERE org_id = ${org}`;
  }
}, 60_000);

dbTest('a create that is refused does not stamp the claim as used; only a grant does', async () => {
  await seed('tj', 1);
  const org = await newOrg();
  const profile = await newProfile(org);
  const h = await claimIspIp({ orgId: org, country: 'tj', profileId: profile, browserId: brw(1500) });
  await pg!`UPDATE isp_claims SET last_used_at = now() - interval '29 days' WHERE id = ${h.claimId}`;
  // The profile's next create (refused later, say at $0): the claim is picked up, not used.
  await claimIspIp({ orgId: org, country: 'tj', profileId: profile, browserId: brw(1501) });
  const [r1] = await pg!`SELECT last_used_at < now() - interval '28 days' AS old, picked_at IS NOT NULL AS picked, granted_at FROM isp_claims WHERE id = ${h.claimId}`;
  expect(r1).toEqual({ old: true, picked: true, granted_at: null });
  // A grant to a running browser is use.
  await ispGrantUrls([{ id: 'sbx_tj', orgId: org, claimId: h.claimId }]);
  const [r2] = await pg!`SELECT last_used_at > now() - interval '1 minute' AS fresh, granted_at IS NOT NULL AS granted FROM isp_claims WHERE id = ${h.claimId}`;
  expect(r2).toEqual({ fresh: true, granted: true });
}, 60_000);

dbTest('the top-up never buys for a country whose IPs are only resting in their cooldown', async () => {
  await withZone('rest', {}, async (zone) => {
    const other = await newOrg();
    const { zone: z, f } = fakeZone('198.19.10');
    z.ips = [{ ip: '198.19.9.1', maxmind: 'sc' }, { ip: '198.19.9.2', maxmind: 'sc' }];
    await seedIn(zone, 'sc', '198.19.9.1', { releasedDaysAgo: 1, lastOrg: other });
    await seedIn(zone, 'sc', '198.19.9.2', { releasedDaysAgo: 2, lastOrg: other });
    expect((await syncIspPool(f))[0].bought).toBe(0);
    expect(z.posts).toEqual([]);
    // Truly none available (both claimed): it buys.
    await pg!`UPDATE isp_pool_ips SET state = 'claimed' WHERE zone = ${zone}`;
    expect((await syncIspPool(f))[0].bought).toBe(2);
    expect(z.posts.map((p) => p.country)).toEqual(['sc']);
  });
}, 60_000);

dbTest('bought IPs keep the country asked for: a maxmind that disagrees, or none, causes no second purchase and no retirement', async () => {
  await withZone('geo', {}, async (zone) => {
    const { zone: z, f } = fakeZone('198.19.20');
    z.ips = [{ ip: '198.19.19.1', maxmind: 'sb' }];
    await seedIn(zone, 'sb', '198.19.19.1', { state: 'claimed' });
    // The provider lists what it sold under another country, or with none yet.
    let n = 0;
    z.listAs = () => (n++ === 0 ? 'nr' : undefined);
    expect((await syncIspPool(f))[0].bought).toBe(2);
    const rows = async () => (await pg!`SELECT ip, country, state FROM isp_pool_ips WHERE zone = ${zone} ORDER BY ip`).map((r: any) => `${r.ip} ${r.country} ${r.state}`);
    expect(await rows()).toEqual(['198.19.19.1 sb claimed', '198.19.20.1 sb available', '198.19.20.2 sb available']);
    // Ten syncs later, a day on: still two bought, still SB, none retired.
    await pg!`UPDATE isp_pool_ips SET created_at = now() - interval '2 days' WHERE zone = ${zone}`;
    for (let i = 0; i < 10; i++) await syncIspPool(f);
    expect(z.posts.length).toBe(1);
    expect(await rows()).toEqual(['198.19.19.1 sb claimed', '198.19.20.1 sb available', '198.19.20.2 sb available']);
    console.log(`[metric] maxmind_mismatch: 11 syncs with bought IPs listed under another country or none -> ${z.posts.length} purchase`);
  });
}, 60_000);

dbTest('two syncs at once (the leader and an admin) buy once', async () => {
  await withZone('race', {}, async (zone) => {
    const { zone: z, f } = fakeZone('198.19.30');
    z.ips = [{ ip: '198.19.29.1', maxmind: 'ki' }];
    z.postDelayMs = 300;
    await seedIn(zone, 'ki', '198.19.29.1', { state: 'claimed' });
    const both = await Promise.all([syncIspPool(f), syncIspPool(f), syncIspPool(f)]);
    expect(z.posts.length).toBe(1);
    expect(both.map((r) => r[0].bought).sort()).toEqual([0, 0, 2]);
    console.log(`[metric] concurrent_sync: 3 syncs at once for a country with none available -> ${z.posts.length} purchase`);
  });
}, 60_000);

dbTest('isp.monthly_purchase_max_ips stops buying: asked, not answered, is what counts', async () => {
  await withZone('budget', {}, async (zone) => {
    const { zone: z, f } = fakeZone('198.19.40');
    z.ips = [{ ip: '198.19.39.1', maxmind: 'nu' }];
    await seedIn(zone, 'nu', '198.19.39.1', { state: 'claimed' });
    const asked = Number((await pg!`SELECT COALESCE(SUM(requested), 0)::int AS n FROM isp_purchases
                                     WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`)[0].n);
    // Room for exactly one more IP this month: a batch of 2 is cut to 1.
    await setConfig(K.ISP_MONTHLY_PURCHASE_MAX, asked + 1, ACTOR);
    await loadConfig();
    try {
      expect((await syncIspPool(f))[0].bought).toBe(1);
      expect(z.posts.map((p) => p.count)).toEqual([1]);
      // A purchase whose answer never came back still counts.
      await pg!`UPDATE isp_pool_ips SET state = 'claimed' WHERE zone = ${zone}`;
      await setConfig(K.ISP_MONTHLY_PURCHASE_MAX, asked + 3, ACTOR);
      await loadConfig();
      await pg!`INSERT INTO isp_purchases (id, provider, zone, country, requested) VALUES (${`ispbuy_lost_${process.pid}`}, 'brightdata', ${zone}, 'nu', 2)`;
      expect((await syncIspPool(f))[0].bought).toBe(0);
      expect(z.posts.length).toBe(1);
      const ledger = await pg!`SELECT status, requested, bought FROM isp_purchases WHERE zone = ${zone} ORDER BY created_at`;
      expect(ledger.map((r: any) => [r.status, r.requested, r.bought])).toEqual([['bought', 1, 1], ['pending', 2, null]]);
    } finally {
      await setConfig(K.ISP_MONTHLY_PURCHASE_MAX, 1000, ACTOR);
      await loadConfig();
    }
  });
}, 60_000);

dbTest('the per-country cap reads the provider\'s count: rows missing here do not let it buy past ISP_POOL_MAX_PER_COUNTRY', async () => {
  await withZone('count', { ISP_POOL_MAX_PER_COUNTRY: '4' }, async (zone) => {
    const { zone: z, f } = fakeZone('198.19.50');
    z.ips = [{ ip: '198.19.49.1', maxmind: 'pw' }];
    await seedIn(zone, 'pw', '198.19.49.1', { state: 'claimed' });
    // The provider says the zone already has 4 PW IPs (3 of them not pooled here).
    z.counts = { pw: 4 };
    expect((await syncIspPool(f))[0].bought).toBe(0);
    expect(z.posts).toEqual([]);
    z.counts = { pw: 3 };
    expect((await syncIspPool(f))[0].bought).toBe(1);
  });
}, 60_000);
