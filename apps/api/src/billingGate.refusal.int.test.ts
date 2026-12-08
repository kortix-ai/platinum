// The refusals a fast warm-pool claim sends in its own round trip (browsers/warmPool.ts claimPooled `fast`):
// billingGate.ts creditGateRefusal fails exactly when creditGateBlockReason refuses, naming the same reason,
// and residentialGrants.ts residentialPaidRefusal fails exactly when residentialProxyPaidFor answers false,
// over every state each reads (tombstone, live or lapsed suspension, balance or none, internal, postpaid,
// cash paid) and every enforcement setting (on, off, an allowlist with the org or without it).
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { creditGateBlockReason, creditGateRefusal, type GateFlags } from './billingGate';
import { residentialPaidRefusal, residentialProxyPaidFor } from './residentialGrants';
import { refusalDetail } from './db/pipeline';
import { K, __setConfigValueForTest, loadConfig } from './config';

const pg = intPg(2);
type State = { tombstoned: boolean; suspended: 'none' | 'live' | 'lapsed'; balance: 'none' | 0 | 1 | -5; internal: boolean; postpaid: boolean; cash: boolean };
const orgs: Array<{ id: string; s: State }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  for (const tombstoned of [false, true])
    for (const suspended of ['none', 'live', 'lapsed'] as const)
      for (const balance of ['none', 0, 1, -5] as const)
        for (const internal of [false, true])
          for (const postpaid of [false, true])
            for (const cash of [false, true]) {
              const id = await makeOrg(pg, { internal, postpaid });
              if (balance !== 'none') await makeCreditAccount(pg, id, balance);
              if (tombstoned) await pg`INSERT INTO org_tombstones (org_id, reason) VALUES (${id}, 'refusal test')`;
              if (suspended !== 'none') {
                await pg`INSERT INTO org_suspensions (org_id, reason, expires_at)
                         VALUES (${id}, 'refusal test', now() + ${suspended === 'live' ? '1 hour' : '-1 hour'}::interval)`;
              }
              if (cash) {
                await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, idempotency_key, cash_delta_cents, created_at)
                         VALUES (${'cl_refusal_' + id}, ${id}, 1000000, 0, 'purchase', ${'refusal:' + id}, 100, now())`;
              }
              orgs.push({ id, s: { tombstoned, suspended, balance, internal, postpaid, cash } });
            }
});
afterAll(async () => {
  if (!DB_READY) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  for (const { id } of orgs) {
    await pg`DELETE FROM org_tombstones WHERE org_id = ${id}`;
    await pg`DELETE FROM org_suspensions WHERE org_id = ${id}`;
    await pg`DELETE FROM credit_ledger WHERE org_id = ${id}`;
    await cleanupOrg(pg, id);
  }
  await pg.end();
});

/** The statement's verdict: null when it passes, else the reason its failure names. */
async function verdict(stmt: Parameters<typeof db.execute>[0]): Promise<string | null> {
  try { await db.execute(stmt); return null; }
  catch (e) {
    const d = refusalDetail(e);
    if (d === null) throw e;
    return d;
  }
}

dbTest('creditGateRefusal refuses exactly when creditGateBlockReason does, with its reason: 192 org states x 6 settings', async () => {
  let refused = 0, compared = 0;
  for (const { id, s } of orgs) {
    const settings: GateFlags[] = [
      { enforced: false, allowlist: null }, { enforced: true, allowlist: null },
      { enforced: true, allowlist: [id] }, { enforced: true, allowlist: ['org_someone_else'] },
      { enforced: false, allowlist: [id] }, { enforced: true, allowlist: [] },
    ];
    for (const flags of settings) {
      const want = await creditGateBlockReason(id, db, flags);
      const got = await verdict(creditGateRefusal(id, flags));
      expect({ s, flags, got }).toEqual({ s, flags, got: want });
      compared++;
      if (want) refused++;
    }
  }
  // Both sides of the gate were exercised: every reason, and admits.
  expect(compared).toBe(1152);
  expect(refused).toBeGreaterThan(100);
  expect(compared - refused).toBeGreaterThan(50);
}, 120_000);

dbTest('residentialPaidRefusal refuses exactly when residentialProxyPaidFor answers false; an override decides without a statement', async () => {
  let refused = 0;
  for (const { id, s } of orgs) {
    const paid = await residentialProxyPaidFor(id);
    const stmt = residentialPaidRefusal(id)!;
    const got = await verdict(stmt);
    expect({ s, refused: got !== null }).toEqual({ s, refused: !paid });
    if (got !== null) { refused++; expect(got).toBe('residential_unpaid 0'); }
  }
  expect(refused).toBeGreaterThan(10);
  expect(orgs.length - refused).toBeGreaterThan(10);
  // An org's override decides: no statement (the claim reads it from the config, warmPool.ts poolAdmits).
  const one = orgs[0]!.id;
  for (const v of [true, false]) {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [one]: { residentialProxy: v } });
    expect(residentialPaidRefusal(one)).toBeNull();
    expect(await residentialProxyPaidFor(one)).toBe(v);
  }
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
}, 120_000);
