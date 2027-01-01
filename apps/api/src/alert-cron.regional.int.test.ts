import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeTemplate } from './test/factories';
import {
  ALERT_STATE_ADOPTED_KEY, ALERT_STATE_KEYS, adoptLegacyAlertState, bumpFleetStreak,
  loadDeliveryState, markBuildFailuresAnnounced, readConfig, saveDeliveryState,
} from '../scripts/alert-cron';

// ALERT-CRON KEEPS ITS STATE WHERE A REGIONAL CONTROL PLANE CAN WRITE IT.
//
// us-east, 2026-10-02: the first day the US alert-cron read its own database
// (#1395), every run logged "fleet streak state failed: permission denied for
// table app_config". app_config is a GLOBAL table (db/ownership.ts); on a
// regional database it is a read-only replica and scripts/regional-grants.ts
// revokes writes on it from the application role. The fleet streak, the build
// watermark, the disk anchor and the re-notify state are all per-region, so
// they live in region_state.
//
// The regional connection below logs in as a role carrying the real REVOKEs
// from scripts/regional-grants.ts, the same setup requestMeter.regional uses.

let pg: ReturnType<typeof postgres> | null = null;
let regional: ReturnType<typeof postgres> | null = null;
const role = `pt_alert_regional_${process.pid}`;
const password = 'alert-regional-test';
const keys = [...ALERT_STATE_KEYS, ALERT_STATE_ADOPTED_KEY];

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = password;
  return u.toString();
}

async function clearState() {
  await pg!`DELETE FROM region_state WHERE key IN ${pg!(keys)}`;
  await pg!`DELETE FROM app_config WHERE key IN ${pg!([...ALERT_STATE_KEYS])}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // The exact statements production runs on a regional database.
  const grants = Bun.spawnSync([process.execPath, new URL('../scripts/regional-grants.ts', import.meta.url).pathname,
    'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
  regional = postgres(regionalUrl(), { max: 1, connect_timeout: 5 });
  await clearState();
});

afterAll(async () => {
  if (!pg) return;
  await clearState().catch(() => {});
  await regional?.end();
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the fixture is a regional control plane: app_config is read-only, region_state is writable', async () => {
  const [priv] = await regional!`SELECT has_table_privilege(current_user, 'app_config', 'INSERT') AS cfg_ins,
                                        has_table_privilege(current_user, 'app_config', 'SELECT') AS cfg_sel,
                                        has_table_privilege(current_user, 'region_state', 'INSERT') AS rs_ins`;
  expect(priv).toEqual({ cfg_ins: false, cfg_sel: true, rs_ins: true });
});

dbTest('the fleet streak counts on a regional control plane: breached → +1, recovered → 0', async () => {
  await clearState();
  const cfg = { ...readConfig({}), fleetBreachTicks: 7 }; // 7 is the failure fallback; it must never appear
  const seen: number[] = [];
  for (const breached of [true, true, true, false, true]) seen.push(await bumpFleetStreak(regional!, breached, cfg));
  expect(seen).toEqual([1, 2, 3, 0, 1]);
  const [row] = await pg!`SELECT (value->>'streak')::int AS n FROM region_state WHERE key = 'alert.fleet_breach_streak'`;
  expect(row?.n).toBe(1);
  expect((await pg!`SELECT 1 FROM app_config WHERE key = 'alert.fleet_breach_streak'`).length).toBe(0);
});

dbTest('the re-notify state and the build watermark persist on a regional control plane', async () => {
  await clearState();
  const state = { stuck_provisioning: { at: 1790000000000, count: 2 } };
  await saveDeliveryState(regional!, state);
  expect(await loadDeliveryState(regional!)).toEqual(state);

  const tpl = await makeTemplate(pg!, { id: `tpl_regional_wm_${Date.now()}`, state: 'failed' });
  try {
    expect(await markBuildFailuresAnnounced(regional!, readConfig({}).buildWindowMin)).toBe(true);
    const [wm] = await pg!`SELECT value->>'ts' AS ts FROM region_state WHERE key = 'alert.build_failed_watermark'`;
    expect(wm?.ts).toBeTruthy();
  } finally {
    await pg!`DELETE FROM templates WHERE id = ${tpl}`;
  }
});

dbTest('the home region adopts its app_config alert state exactly once', async () => {
  await clearState();
  const anchor = { ts: '2026-10-02T06:00:00.000Z', used: 123456789 };
  await pg!`INSERT INTO app_config (key, value, updated_by) VALUES
    ('alert.fleet_breach_streak', ${pg!.json({ streak: 4 })}, 'test'),
    ('alert.disk_anchor', ${pg!.json(anchor)}, 'test'),
    ('alert.last_delivered', ${pg!.json({ silent_hosts: { at: 1, count: 1 } })}, 'test')`;

  const first = await adoptLegacyAlertState(pg!, true);
  expect(first.sort()).toEqual(['alert.disk_anchor', 'alert.fleet_breach_streak', 'alert.last_delivered']);
  const [a] = await pg!`SELECT value FROM region_state WHERE key = 'alert.disk_anchor'`;
  expect(a?.value).toEqual(anchor); // the 6h disk-trend anchor survives the switch

  // The streak continues from the adopted value, not from zero.
  expect(await bumpFleetStreak(pg!, true, readConfig({}))).toBe(5);

  // Adopted once: removing a row later never re-imports the stale legacy value.
  await pg!`DELETE FROM region_state WHERE key = 'alert.last_delivered'`;
  expect(await adoptLegacyAlertState(pg!, true)).toEqual([]);
  expect((await pg!`SELECT 1 FROM region_state WHERE key = 'alert.last_delivered'`).length).toBe(0);
});

dbTest('a regional control plane never adopts the home region\'s state', async () => {
  await clearState();
  await pg!`INSERT INTO app_config (key, value, updated_by) VALUES ('alert.fleet_breach_streak', ${pg!.json({ streak: 9 })}, 'test')`;
  expect(await adoptLegacyAlertState(regional!, false)).toEqual([]);
  expect((await pg!`SELECT 1 FROM region_state WHERE key IN ${pg!(keys)}`).length).toBe(0);
  // And its own streak starts from its own fleet, not the home region's 9.
  expect(await bumpFleetStreak(regional!, true, readConfig({}))).toBe(1);
});
