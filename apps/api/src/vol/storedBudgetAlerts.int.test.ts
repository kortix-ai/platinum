import { afterAll, beforeAll, expect, test } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig } from '../config';
import { STORED_READS, nextStoredLevel, runStoredBudgetAlerts, type StoredAlert } from './storedBudgetAlerts';

const pg = intPg(2);
const GIB = 1024 ** 3;
let org = '';
let overrides: Record<string, unknown> = {};

const setUsed = (gib: number) => pg`INSERT INTO volume_org_usage (org_id, unique_bytes) VALUES (${org}, ${gib * GIB})
  ON CONFLICT (org_id) DO UPDATE SET unique_bytes = excluded.unique_bytes`;

/** One pass, as the org under test sees it (the shared test database holds other files' orgs). */
async function pass(sent = true): Promise<StoredAlert[]> {
  const got: StoredAlert[] = [];
  await runStoredBudgetAlerts(async (a) => { if (a.orgId === org) got.push(a); return a.orgId === org ? sent : false; });
  return got;
}

test('a level mails on the way up, once, and comes back only well under the line', () => {
  expect(nextStoredLevel(0, 69)).toEqual({ level: 0, mail: false });
  expect(nextStoredLevel(0, 70)).toEqual({ level: 70, mail: true });
  expect(nextStoredLevel(70, 75)).toEqual({ level: 70, mail: false });
  expect(nextStoredLevel(70, 90)).toEqual({ level: 90, mail: true });
  expect(nextStoredLevel(0, 95)).toEqual({ level: 90, mail: true });
  expect(nextStoredLevel(70, 66)).toEqual({ level: 70, mail: false });
  expect(nextStoredLevel(70, 64)).toEqual({ level: 0, mail: false });
  expect(nextStoredLevel(90, 84)).toEqual({ level: 70, mail: false });
});

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [org]: { volMaxStoredGiB: 100 } }, 'test');
  await loadConfig();
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await setConfig(K.ORG_OVERRIDES, overrides, 'test');
  await pg`DELETE FROM region_state WHERE key = ${`vol.stored_alert.${org}`}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('an org crossing its budget levels is mailed once per level, and again after falling back', async () => {
  await setUsed(60);
  expect(await pass()).toEqual([]);
  await setUsed(71);
  expect(await pass(false)).toHaveLength(1);               // the send failed: nothing recorded
  expect(await pass()).toEqual([{ orgId: org, pct: 71, usedGiB: 71, limitGiB: 100 }]);
  expect(await pass()).toEqual([]);                        // once
  await setUsed(92);
  expect((await pass()).map((a) => a.pct)).toEqual([92]);
  await setUsed(50);
  expect(await pass()).toEqual([]);                        // under the line again, no mail
  await setUsed(75);
  expect((await pass()).map((a) => a.pct)).toEqual([75]);
});

// The org under test gets the given bound and exact numbers (GiB); every other org of the shared test
// database keeps the real reads, so a pass never rewrites another file's recorded level.
function readsFor(bound: number | null, exact: number) {
  const exactCalls: string[] = [];
  const reads = {
    bound: async (o: string) => (o === org ? (bound === null ? null : bound * GIB) : STORED_READS.bound(o)),
    exact: async (o: string) => { if (o !== org) return STORED_READS.exact(o); exactCalls.push(o); return exact * GIB; },
  };
  return { reads, exactCalls };
}

async function passWith(bound: number | null, exact: number) {
  const { reads, exactCalls } = readsFor(bound, exact);
  const got: StoredAlert[] = [];
  await runStoredBudgetAlerts(async (a) => { if (a.orgId === org) got.push(a); return a.orgId === org; }, reads);
  return { got, exactCalls };
}

dbTest('nothing on record: a snapshot bound under the first level settles the org without the exact read', async () => {
  await pg`DELETE FROM region_state WHERE key = ${`vol.stored_alert.${org}`}`;
  await setUsed(60);                                          // watched: 60% of 100 GiB is over WATCH_FROM
  expect(await passWith(69, 60)).toEqual({ got: [], exactCalls: [] });
  // No usable snapshot: the exact read decides, as before.
  expect(await passWith(null, 60)).toEqual({ got: [], exactCalls: [org] });
  // A bound at the line proves nothing (the exact number may be under it): the exact read decides.
  expect(await passWith(75, 64)).toEqual({ got: [], exactCalls: [org] });
  expect(await passWith(75, 72)).toEqual({ got: [{ orgId: org, pct: 72, usedGiB: 72, limitGiB: 100 }], exactCalls: [org] });
  // A level on record: a pass may lower it, which only the exact number shows, so the bound is not asked.
  expect(await passWith(10, 40)).toEqual({ got: [], exactCalls: [org] });
  expect((await pg`SELECT value->>'level' AS level FROM region_state WHERE key = ${`vol.stored_alert.${org}`}`)[0]?.level).toBe('0');
});
