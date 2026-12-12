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
import { pruneResidentialSessions, residentialGrants } from './residentialGrants';
import {
  EXIT_UNVERIFIED_MOVE_AFTER, profileExitSession, profileExitState, profileExitStateKey, PUSH_SHED_TRIES, PUSH_WAIT_MS,
  recordProfileExitSession, recordProfileExitUnverified, rotateResidentialSession,
} from './browsers/exitSession';
import { __resetPolicyGateForTest, withPolicyApplySlot } from './policyApplyGate';
import { residentialSessionId, residentialSessionKey } from './residentialProxy';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';
import { targetOf } from './residentialTargeting';

/** A profile's exit record is per target (browsers/exitSession.ts); these tests ask for a country alone. */
const T = (country: string) => targetOf({ country: country.toLowerCase() });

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
const serviceCreate = async (country: string, service: { browser_id: string; browser_profile_id?: string; residentialSession?: number }) => {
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

// A managed browser whose exit is outside its country moves to its session's next exit
// (browsers/exitSession.ts): the next number on its row, which every grant from then on is keyed
// with, then its policy pushed again so the host drops the grant it holds. The push is the host's
// round trip; here it is a stand-in that records its calls.
dbTest('a sandbox moved to its session\'s next exit is granted that exit, and only the browsers service sets the number', async () => {
  const pushes: string[] = [];
  const push = async (id: string, waitMs: number) => { pushes.push(`${id}:${waitMs}`); return true; };
  const loose = await serviceCreate('us', { browser_id: BRW(6) });
  const first = await sessionOf(loose);
  expect(first).toBe(residentialSessionId(loose, { country: 'us' }));
  expect(await rotateResidentialSession(loose, push as any)).toBe(1);
  expect((await metadataOf(loose)).residentialSession).toBe(1);
  expect(await sessionOf(loose)).toBe(residentialSessionId(loose, { country: 'us', session: 1 }));
  expect(await rotateResidentialSession(loose, push as any)).toBe(2);
  expect(await sessionOf(loose)).toBe(residentialSessionId(loose, { country: 'us', session: 2 }));
  expect(new Set([first, residentialSessionId(loose, { country: 'us', session: 1 }), await sessionOf(loose)]).size).toBe(3);
  // A short wait: the move holds a transaction across it.
  expect(PUSH_WAIT_MS).toBe(3_000);
  expect(pushes).toEqual([`${loose}:3000`, `${loose}:3000`]);
  // The rest of the row is untouched.
  expect(await metadataOf(loose)).toMatchObject({ browser_id: BRW(6) });

  // A host that does not take the push: the move fails, and the create fails closed (proxy.ts managedExit).
  await expect(rotateResidentialSession(loose, (async () => false) as any)).rejects.toThrow('the host did not take the new exit in time');
  // A push the exit-move gate sheds is tried again, a few times, after jittered waits.
  let sheds = 0;
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const shedTwice = async (_id: string, _w: number, out?: { shed: boolean }) => { if (sheds++ < 2) { if (out) out.shed = true; return false; } return true; };
  const before = (await metadataOf(loose)).residentialSession as number;
  expect(await rotateResidentialSession(loose, shedTwice as any, sleep)).toBe(before + 1);
  expect(sheds).toBe(3);
  let tries = 0;
  const realRandom = Math.random;
  try {
    for (const r of [0, 1]) {
      Math.random = () => r;
      waits.length = 0; tries = 0;
      await expect(rotateResidentialSession(loose, (async (_id: string, _w: number, out?: { shed: boolean }) => { tries++; if (out) out.shed = true; return false; }) as any, sleep))
        .rejects.toThrow('could not be pushed (busy)');
      expect(tries).toBe(PUSH_SHED_TRIES);
      // 75-225 ms times the attempt: never the same fixed steps for every shed move.
      expect(waits).toEqual(r === 0 ? [75, 150, 225, 300] : [225, 450, 675, 900]);
    }
  } finally { Math.random = realRandom; }

  // The move never takes a policy-apply slot: with that gate full (two tenants' pushes in flight),
  // it is not shed. This sandbox is not running, so its push answers that the host did not take it.
  const release: Array<() => void> = [];
  const hold = () => new Promise<void>((r) => release.push(r));
  void withPolicyApplySlot('org_tenant_a', hold);
  void withPolicyApplySlot('org_tenant_b', hold);
  try {
    waits.length = 0;
    await expect(rotateResidentialSession(loose, undefined, sleep)).rejects.toThrow('the host did not take the new exit in time');
    expect(waits).toEqual([]);
  } finally {
    for (const r of release) r();
    __resetPolicyGateForTest();
  }
  await expect(rotateResidentialSession('sbx_01KZ000000000000000000GONE', push as any)).rejects.toThrow('the sandbox is gone');

  // A browser from a profile is created on the number its profile kept, through the service channel.
  const kept = await serviceCreate('us', { browser_id: BRW(7), browser_profile_id: PROFILE, residentialSession: 2 });
  expect((await metadataOf(kept)).residentialSession).toBe(2);
  expect(await sessionOf(kept)).toBe(residentialSessionId('', { country: 'us', profile: { orgId: ORG, profileId: PROFILE }, session: 2 }));

  // A caller can neither set the number nor have a copy carry it.
  const forged = await callerCreate('us', { team: 'growth', residentialSession: 5 });
  expect((await metadataOf(forged)).residentialSession).toBeUndefined();
  expect(await sessionOf(forged)).toBe(residentialSessionId(forged, { country: 'us' }));
}, 60_000);

dbTest('a profile\'s exit in a country is recorded only forward, under a key that names neither the profile nor the org', async () => {
  const OTHER = 'bpf_01KZ0000000000000000000PR2';
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(0);
  await recordProfileExitSession(ORG, OTHER, T('US'), 2);
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(2);
  // The country is the profile's own session's, in any case the caller gave it.
  expect(await profileExitSession(ORG, OTHER, T('us'))).toBe(2);
  // Two browsers of one profile that moved on at once agree on the higher number.
  await recordProfileExitSession(ORG, OTHER, T('US'), 1);
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(2);
  await recordProfileExitSession(ORG, OTHER, T('US'), 3);
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(3);
  await recordProfileExitSession(ORG, OTHER, T('US'), 0);
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(3);
  // Another country, profile or org is its own.
  expect(await profileExitSession(ORG, OTHER, T('DE'))).toBe(0);
  expect(await profileExitSession(ORG, PROFILE, T('US'))).toBe(0);
  expect(await profileExitSession('org_someone_else', OTHER, T('US'))).toBe(0);
  const key = profileExitStateKey(ORG, OTHER, T('US'));
  expect(key).toBe(`residential.exit.${residentialSessionKey('', { country: 'us', profile: { orgId: ORG, profileId: OTHER } })}`);
  expect(key).not.toContain(OTHER);
  expect(key).not.toContain(ORG);
  // A value that is not a session number reads as the first exit.
  await pg!`UPDATE region_state SET value = ${pg!.json({ n: 'x' })} WHERE key = ${key}`;
  expect(await profileExitSession(ORG, OTHER, T('US'))).toBe(0);
  // Pruned with the session records once nobody has written it for RECORD_TTL_DAYS.
  await recordProfileExitSession(ORG, OTHER, T('US'), 4);
  await pg!`UPDATE region_state SET updated_at = now() - interval '31 days' WHERE key = ${key}`;
  await pruneResidentialSessions();
  expect((await pg!`SELECT 1 FROM region_state WHERE key = ${key}`).length).toBe(0);
}, 60_000);

// An exit no lookup can place (proxy_exit_unverified) is not given up at once, but one no lookup
// will ever place must not refuse the profile for as long as the provider keeps it.
dbTest('unplaced refusals count against the profile\'s exit, and two in a row move it on; an accepted exit clears them', async () => {
  const P = 'bpf_01KZ0000000000000000000PR3';
  const state = () => profileExitState(ORG, P, T('US'));
  expect(EXIT_UNVERIFIED_MOVE_AFTER).toBe(2);
  expect(await state()).toEqual({ n: 0, unverified: 0 });
  await recordProfileExitUnverified(ORG, P, T('US'), 0);
  expect(await state()).toEqual({ n: 0, unverified: 1 });
  await recordProfileExitUnverified(ORG, P, T('US'), 0);
  expect(await state()).toEqual({ n: 1, unverified: 0 });
  // One behind the record changes nothing.
  await recordProfileExitUnverified(ORG, P, T('US'), 0);
  expect(await state()).toEqual({ n: 1, unverified: 0 });
  // One past the record (a browser that moved first) records the exit it reached, counted once.
  await recordProfileExitUnverified(ORG, P, T('US'), 3);
  expect(await state()).toEqual({ n: 3, unverified: 1 });
  // An accepted exit on that number clears the count; the next unplaced refusal starts again.
  await recordProfileExitSession(ORG, P, T('US'), 3);
  expect(await state()).toEqual({ n: 3, unverified: 0 });
  await recordProfileExitUnverified(ORG, P, T('US'), 3);
  expect(await state()).toEqual({ n: 3, unverified: 1 });
  // A country refusal past it (n + 1) drops the count too.
  await recordProfileExitSession(ORG, P, T('US'), 4);
  expect(await state()).toEqual({ n: 4, unverified: 0 });
  // The first exit of a profile (0) can carry a count, and be cleared by an accepted exit on it.
  const Q = 'bpf_01KZ0000000000000000000PR4';
  await recordProfileExitUnverified(ORG, Q, T('US'), 0);
  await recordProfileExitSession(ORG, Q, T('US'), 0);
  expect(await profileExitState(ORG, Q, T('US'))).toEqual({ n: 0, unverified: 0 });
  // A stored value that is not a number reads as 0 and is moved past, never an error.
  await pg!`UPDATE region_state SET value = ${pg!.json({ n: 'x', u: 'y' })} WHERE key = ${profileExitStateKey(ORG, P, T('US'))}`;
  await recordProfileExitUnverified(ORG, P, T('US'), 0);
  expect(await state()).toEqual({ n: 0, unverified: 1 });
  await pg!`DELETE FROM region_state WHERE key IN (${profileExitStateKey(ORG, P, T('US'))}, ${profileExitStateKey(ORG, Q, T('US'))})`;
}, 60_000);
