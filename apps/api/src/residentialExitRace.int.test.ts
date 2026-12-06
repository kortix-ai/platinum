// The exit race against real rows and the real create (browsers/exitRace.ts,
// residentialGrants.ts): the browsers service's create carries the race's deadline on the
// service channel, the host's grant of that sandbox waits for the winner and then carries its
// session for good, a race that outlives its deadline is closed so a late winner can never move
// the sandbox's exit, and a caller's create can set neither key.
//
// Run:
//   DATABASE_URL=... bun test src/residentialExitRace.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeTemplate } from './test/factories';
import { applyCreditAdjustment } from './credits';
import { recordExitRace, residentialGrants } from './residentialGrants';
import { exitRaceSessionKey, residentialSessionId } from './residentialProxy';
import { sandboxesRoute } from './api/sandboxes';
import { internalRequest } from './compat/core/dispatch';

const env = { u: process.env.IPROYAL_PROXY_USERNAME, p: process.env.IPROYAL_PROXY_PASSWORD };
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const BRW = (n: number) => `brw_01KZ00000000000000000000${String(n).padStart(2, '0')}`;

const auth = () => ({ role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_exit_race', userId: null, scopes: null }) as any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const body = (metadata?: Record<string, unknown>) => ({
  template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2,
  network: { residential_proxy: { country: 'us' } },
  ...(metadata ? { metadata } : {}),
});
const serviceCreate = async (service: { browser_id: string; residentialExitRaceUntil?: number }) => {
  const res = await internalRequest<any>(auth(), 'POST', '/', body(), undefined, service);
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
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:exit-race:${ORG}`, actorType: 'stripe',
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

dbTest('a grant asked while the race runs waits for the winner, and every later grant carries it', async () => {
  const until = Date.now() + 3_000;
  const sid = await serviceCreate({ browser_id: BRW(1), residentialExitRaceUntil: until });
  expect((await metadataOf(sid)).residentialExitRaceUntil).toBe(until);
  const won = exitRaceSessionKey(BRW(1), 1);
  const t0 = Date.now();
  const grant = sessionOf(sid);
  await Bun.sleep(300);
  expect(await recordExitRace(sid, { key: won, provider: 'iproyal' })).toBe(true);
  expect(await grant).toBe(won.slice(0, 8));
  expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
  expect(Date.now() - t0).toBeLessThan(2_500);
  expect(await metadataOf(sid)).toMatchObject({ residentialExitKey: won, residentialProvider: 'iproyal', residentialExitRaceUntil: 0 });
  // Recorded once: a second outcome is refused, and the grant does not wait again.
  expect(await recordExitRace(sid, { key: exitRaceSessionKey(BRW(1), 0), provider: 'iproyal' })).toBe(false);
  const t1 = Date.now();
  expect(await sessionOf(sid)).toBe(won.slice(0, 8));
  expect(Date.now() - t1).toBeLessThan(250);
}, 60_000);

dbTest('a race with no winner by its deadline is closed: the sandbox keeps its own session, and a late winner is refused', async () => {
  const sid = await serviceCreate({ browser_id: BRW(2), residentialExitRaceUntil: Date.now() + 400 });
  const t0 = Date.now();
  expect(await sessionOf(sid)).toBe(residentialSessionId(sid, { country: 'us' }));
  expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
  expect(Date.now() - t0).toBeLessThan(2_000);
  expect((await metadataOf(sid)).residentialExitRaceUntil).toBe(0);
  expect(await recordExitRace(sid, { key: exitRaceSessionKey(BRW(2), 1), provider: 'iproyal' })).toBe(false);
  expect((await metadataOf(sid)).residentialExitKey).toBeUndefined();
  expect(await sessionOf(sid)).toBe(residentialSessionId(sid, { country: 'us' }));
}, 60_000);

dbTest('a race that found no exit ends at once: its grant does not wait for the deadline', async () => {
  const sid = await serviceCreate({ browser_id: BRW(3), residentialExitRaceUntil: Date.now() + 3_000 });
  expect(await recordExitRace(sid, null)).toBe(true);
  const t0 = Date.now();
  expect(await sessionOf(sid)).toBe(residentialSessionId(sid, { country: 'us' }));
  expect(Date.now() - t0).toBeLessThan(250);
}, 60_000);

dbTest('a caller\'s create can set neither the session nor a race', async () => {
  const res = await app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body({ team: 'growth', residentialExitKey: 'a'.repeat(16), residentialExitRaceUntil: Date.now() + 3_000 })),
  });
  const json = await res.json() as any;
  expect(res.status, JSON.stringify(json)).toBe(201);
  const meta = await metadataOf(json.id);
  expect(meta.team).toBe('growth');
  expect(meta.residentialExitKey).toBeUndefined();
  expect(meta.residentialExitRaceUntil).toBeUndefined();
  const t0 = Date.now();
  expect(await sessionOf(json.id)).toBe(residentialSessionId(json.id, { country: 'us' }));
  expect(Date.now() - t0).toBeLessThan(250);
  expect(await recordExitRace(json.id, { key: 'a'.repeat(16), provider: 'iproyal' })).toBe(false);
}, 60_000);
