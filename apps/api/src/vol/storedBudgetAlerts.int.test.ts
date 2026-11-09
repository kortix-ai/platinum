import { afterAll, beforeAll, expect, test } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig } from '../config';
import { nextStoredLevel, runStoredBudgetAlerts, type StoredAlert } from './storedBudgetAlerts';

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
