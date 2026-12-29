// What counts lack that no row of the usage table tells: what is not stored yet, and what was lost and nobody can say
// whose. Through the real routes and a real store, whose word on how far it is the test writes itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/missing.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { STORE_ORG } from '../../telemetry/selfTest';
import { haveStore } from '../../telemetry/testStore';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60_000, iso = (ms: number) => new Date(ms).toISOString();
/** A box says how far it is; the control plane asks again after 5 s. */
const says = async (until: number, lost = 0) => {
  for (const signal of ['logs', 'requests', 'usage']) await on.store.owner(`INSERT INTO stored_until (org_id, writer, signal, until, lost_at, at) VALUES ('${STORE_ORG}', 'box', '${signal}', fromUnixTimestamp64Milli(${until}), fromUnixTimestamp64Milli(${lost}), now64(3))`);
  await Bun.sleep(5_100);
};
const ask = async (app: string, params: Record<string, string> = {}) => Promise.all((['requests', 'logs/summary'] as const).map(async (path) => {
  const r = await on.get(`${app}/${path}`, path === 'requests' ? {} : params);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { missing: { since: string; until: string }[]; uncertain_before: string | null };
}));

storeTest('the lines of our own health check are missing from no log', async () => {
  const app = await on.app(), row = { org_id: on.orgs[0]!, app_id: app, signal: 'logs' as const, reason: 'health_check', rows: 12, bytes: 900, writer: 'w', flush: 1 };
  await on.store.insert('usage', [5, 4, 3].map((ago, i) => ({ ...row, minute: iso(Math.floor(Date.now() / MIN - ago) * MIN), row: i })));
  for (const r of await ask(app)) expect(r.missing).toEqual([]);
  // The count itself is still told, by its name.
  expect((await on.get(`${app}/telemetry`, {})).body.signals[0]).toMatchObject({ signal: 'logs', left_out: [{ reason: 'health_check', rows: 36 }] });
});

storeTest('what is not stored yet is missing, what was lost makes older counts uncertain, and a store that is up to date has neither', async () => {
  const app = await on.app(), t0 = Date.now();
  // Nobody says how far it is: every count is uncertain, and none is known to lack anything.
  for (const r of await ask(app)) expect([r.missing, new Date(r.uncertain_before!).getTime() >= t0]).toEqual([[], true]);

  await says(Date.now());
  for (const r of await ask(app)) expect([r.missing, r.uncertain_before]).toEqual([[], null]);

  const now = Date.now(), minute = Math.floor((now - 20 * MIN) / MIN) * MIN, behind = minute + 10 * MIN, lost = now - 30 * MIN;
  const left = (signal: 'logs' | 'requests', at: number, row: number) => ({ org_id: on.orgs[0]!, app_id: app, minute: iso(at), signal, reason: 'behind', rows: 3, bytes: 90, writer: 'w', flush: 1, row });
  // One before it is behind, one in the minute it stops in, and one after.
  await on.store.insert('usage', (['logs', 'requests'] as const).flatMap((s, i) => [left(s, minute, 10 * i), left(s, behind - MIN, 10 * i + 1), left(s, behind + 3 * MIN, 10 * i + 2)]));
  await says(behind, lost);
  for (const r of await ask(app)) {
    expect(r.missing.map((m) => m.since)).toEqual([iso(minute), iso(behind - MIN)]);
    expect([r.missing[0]!.until, new Date(r.missing[1]!.until).getTime() >= now, r.uncertain_before]).toEqual([iso(minute + MIN), true, iso(lost)]);
  }
  // A time that is stored, and began after the loss.
  const [, logs] = await ask(app, { since: iso(minute + 2 * MIN), until: iso(behind - 2 * MIN) });
  expect([logs!.missing, logs!.uncertain_before]).toEqual([[], null]);
});

storeTest('a store that is still to be told what was left out of some app is not behind, one that has stopped is', async () => {
  const app = await on.app();
  // A visit in the first second of a minute that is over a limit, and every wait on its way at its longest: 156 s.
  await says(Date.now() - 151_000);
  for (const r of await ask(app)) expect([r.missing, r.uncertain_before]).toEqual([[], null]);
  const stopped = Date.now() - 5 * MIN;
  await says(stopped);
  for (const r of await ask(app)) expect([r.missing.map((m) => m.since), new Date(r.missing[0]!.until).getTime() > stopped + 5 * MIN]).toEqual([[iso(stopped)], true]);
});
