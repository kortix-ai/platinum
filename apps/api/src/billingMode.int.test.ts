// billing.mode is the one billing switch, and it is only safe because of what it
// writes underneath: the rows SQL triggers and older builds still read, the
// metering transition with its refusals and resume epoch, and the go-live pause
// on auto top-ups that would charge at once. These run against real Postgres.
import { expect, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import {
  K, loadConfig, setConfig, setBillingMode, billingMode, cfgBool, cfgString,
  promoteMeteringIfReady, syncBillingPolicyRows, BILLING_POLICY_VERSION, GO_LIVE_TOPUP_REASON,
} from './config';

const KEYS = [
  K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM,
  K.BILL_STORAGE, K.BILL_VOLUMES, K.ENFORCE_ORG_ALLOWLIST, K.VOLUME_PRICE, K.VOLUME_SNAPSHOT_PRICE,
  K.BILLING_POLICY_VERSION, K.TIER_AUTO_UPGRADE, K.TIER_ELIGIBILITY_STARTED_AT,
];

let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
const orgs: string[] = [];

beforeAll(async () => { if (DB_READY) pg = intPg(); });
beforeEach(async () => {
  if (!pg) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(KEYS)}`;
  await pg`DELETE FROM app_config WHERE key IN ${pg(KEYS)}`;
  await loadConfig();
});
afterEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_writer_fence_hits WHERE sandbox_id LIKE 'bm_%'`;
  await pg`DELETE FROM app_config WHERE key IN ${pg(KEYS)}`;
  for (const r of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at}::timestamptz)`;
  }
  for (const o of orgs.splice(0)) await cleanupOrg(pg, o);
  await loadConfig();
});
afterAll(async () => { if (pg) await pg.end(); });

const row = async (key: string) => (await pg!`SELECT value #>> '{}' AS v, updated_at FROM app_config WHERE key = ${key}`)[0] as any;
const latestEpoch = async () => (await pg!`SELECT settings FROM volume_billing_config_epochs ORDER BY id DESC LIMIT 1`)[0]?.settings as any;

/** An org whose auto top-up is armed with the balance at `balance` and threshold $20. */
async function armedOrg(balanceMicros: number): Promise<string> {
  const org = await makeOrg(pg!); orgs.push(org);
  await makeCreditAccount(pg!, org, balanceMicros);
  await pg!`UPDATE credit_accounts SET auto_topup_enabled = true, auto_topup_payment_method_id = 'pm_bm',
              auto_topup_threshold_micros = 20000000, auto_topup_amount_micros = 20000000 WHERE org_id = ${org}`;
  return org;
}

dbTest('going live projects every row it owns, starts the grace clock and pauses only the instant charges', async () => {
  const charging = await armedOrg(10_000_000);   // $10 under a $20 threshold: would charge on the next sweep
  const funded = await armedOrg(50_000_000);     // above its threshold: left armed
  expect(billingMode()).toBe('shadow');

  const change = await setBillingMode('live', 'billingMode.int');
  expect(change).toMatchObject({ old: 'shadow', value: 'live', topupsSuspended: 1 });
  expect(billingMode()).toBe('live');

  // The rows SQL and older colours read, at the policy values.
  expect((await row(K.BILLING_ENFORCED)).v).toBe('true');
  expect((await row(K.BILL_STORAGE)).v).toBe('true');
  expect((await row(K.BILL_VOLUMES)).v).toBe('true');
  expect((await row(K.VOLUME_PRICE)).v).toBe('82');
  expect((await row(K.VOLUME_SNAPSHOT_PRICE)).v).toBe('55');
  expect(Number((await row(K.BILLING_POLICY_VERSION)).v)).toBe(BILLING_POLICY_VERSION);
  // Volume billing reads the trigger's snapshot, not the cache: it must see enforcement.
  expect(await latestEpoch()).toMatchObject({ 'flags.billing_enforced': true, 'flags.bill_volumes': true });
  // Money switches derived from the mode.
  expect(cfgBool(K.AUTO_TOPUP)).toBe(true);
  expect(cfgBool(K.PROMOTIONS)).toBe(true);

  const [paused] = await pg!`SELECT auto_topup_suspended_reason AS r FROM credit_accounts WHERE org_id = ${charging}`;
  expect(paused.r).toBe(GO_LIVE_TOPUP_REASON);
  const [armed] = await pg!`SELECT auto_topup_suspended_at AS at FROM credit_accounts WHERE org_id = ${funded}`;
  expect(armed.at).toBeNull();

  // Re-asserting live is a no-op: the reaper's grace anchor does not move.
  const anchor = (await row(K.BILLING_ENFORCED)).updated_at;
  expect((await setBillingMode('live', 'billingMode.int')).topupsSuspended).toBe(0);
  expect((await row(K.BILLING_ENFORCED)).updated_at).toEqual(anchor);
});

dbTest('off stops metering and enforcement together; shadow resumes with a resume epoch', async () => {
  await setBillingMode('live', 'billingMode.int');
  await setBillingMode('off', 'billingMode.int');
  expect(billingMode()).toBe('off');
  expect(cfgString(K.BILLING_WRITE_MODE)).toBe('disabled');
  expect(cfgBool(K.BILLING_ENFORCED)).toBe(false);
  expect(cfgBool(K.AUTO_TOPUP)).toBe(false);

  const change = await setBillingMode('shadow', 'billingMode.int');
  expect(change.writeMode).toBe('events');                    // no cutover yet: the raw rows are what is read
  expect(billingMode()).toBe('shadow');
  expect(String((await row(K.BILLING_RESUME_AT))?.v ?? '')).not.toBe('');   // the off period is never billed
});

dbTest('after a cutover, metering resumes readable and is promoted once the gate passes', async () => {
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, ${pg!.json(new Date(Date.now() - 3_600_000).toISOString() as any)}, 'cutover:test', now())`;
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.BILLING_WRITE_MODE}, ${pg!.json('disabled' as any)}, 'test', now())`;
  // A fenced settlement in the window: 'accumulators' must be refused.
  await pg!`INSERT INTO billing_writer_fence_hits
              (sandbox_id, old_billed_through, new_billed_through, db_user, backend_pid, txid, statement_start)
            VALUES ('bm_fenced', now(), now(), current_user, pg_backend_pid(), txid_current(), now())`;
  await loadConfig();

  const change = await setBillingMode('shadow', 'billingMode.int');
  expect(change.writeMode).toBe('dual');                      // never 'events' once segments are read
  expect(await promoteMeteringIfReady()).toBe(false);         // the fence hit still stands

  // Without the hit the outcome depends on the rest of the database (running
  // sandboxes with no recent segment also refuse), so the property is
  // equivalence: the promoter accepts exactly when the manual switch would.
  await pg!`DELETE FROM billing_writer_fence_hits WHERE sandbox_id = 'bm_fenced'`;
  const manual = await setConfig(K.BILLING_WRITE_MODE, 'accumulators', 'billingMode.int').then(() => true, () => false);
  if (manual) await setConfig(K.BILLING_WRITE_MODE, 'dual', 'billingMode.int');
  expect(await promoteMeteringIfReady()).toBe(manual);
  expect(cfgString(K.BILLING_WRITE_MODE)).toBe(manual ? 'accumulators' : 'dual');
});

dbTest('turning auto tiers on stamps the cash cutoff once, and never over a ladder that already ran', async () => {
  await setConfig(K.TIER_AUTO_UPGRADE, true, 'billingMode.int');
  const stamped = (await row(K.TIER_ELIGIBILITY_STARTED_AT)).v;
  expect(Number.isFinite(Date.parse(stamped))).toBe(true);

  await setConfig(K.TIER_AUTO_UPGRADE, false, 'billingMode.int');
  await setConfig(K.TIER_AUTO_UPGRADE, true, 'billingMode.int');
  expect((await row(K.TIER_ELIGIBILITY_STARTED_AT)).v).toBe(stamped);

  // A ladder that already granted tiers under "count all cash" keeps that rule.
  const org = await makeOrg(pg!); orgs.push(org);
  await pg!`INSERT INTO billing_tier_grants (id, org_id, to_tier, rank, mode) VALUES ('btg_bm', ${org}, 't1', 1, 'enforce')`;
  await pg!`DELETE FROM app_config WHERE key = ${K.TIER_ELIGIBILITY_STARTED_AT}`;
  try {
    await setConfig(K.TIER_AUTO_UPGRADE, true, 'billingMode.int');
    expect(await row(K.TIER_ELIGIBILITY_STARTED_AT)).toBeUndefined();
  } finally {
    await pg!`DELETE FROM billing_tier_grants WHERE id = 'btg_bm'`;
  }
});

dbTest('boot sync writes only what differs, and never under a newer policy version', async () => {
  await syncBillingPolicyRows();
  expect((await row(K.VOLUME_PRICE)).v).toBe('82');
  expect(await row(K.ENFORCE_ORG_ALLOWLIST)).toBeUndefined();   // absent already reads as []

  await pg!`UPDATE app_config SET value = ${pg!.json(BILLING_POLICY_VERSION + 1)} WHERE key = ${K.BILLING_POLICY_VERSION}`;
  await pg!`UPDATE app_config SET value = ${pg!.json(1)} WHERE key = ${K.VOLUME_PRICE}`;
  await syncBillingPolicyRows();
  expect((await row(K.VOLUME_PRICE)).v).toBe('1');               // an older build must not put its prices back
});
