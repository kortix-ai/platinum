// negative_since lifecycle + trial-grant idempotency, against the real DB
// (throwaway org, cascade-cleaned). These are the two credit-engine behaviors
// the enforcement PR adds:
//   - bumpBalance stamps negative_since when the balance crosses below zero,
//     holds it while negative (a further debit must NOT reset the clock — that
//     would let a slow bleed dodge the reaper forever), clears it on recovery.
//   - grantTrialCredits is exactly-once per org via the ledger UNIQUE key.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { addCredits, useCredits, grantTrialCredits, getAccount } from './credits';
import { K, loadConfig, setConfig, resetConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';

const negSince = async (): Promise<Date | null> => {
  const [row] = await pg!`SELECT negative_since FROM credit_accounts WHERE org_id = ${ORG}`;
  return row?.negative_since ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  // The trial ships OFF ($0; users pay, promo codes give credit). This file
  // proves the grant itself, which an operator can switch on.
  await loadConfig();
  await setConfig(K.TRIAL_CREDIT_USD, 10, 'credits.negative.int.test.ts');
  pg = intPg();
  ORG = await makeOrg(pg); // credits.* create the credit_accounts row on first write
});

afterAll(async () => {
  await resetConfig(K.TRIAL_CREDIT_USD, 'credits.negative.int.test.ts').catch(() => {});
  if (!pg) return;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('grant → debit past zero → negative_since stamps; further debit keeps the ORIGINAL stamp', async () => {
  await addCredits({ orgId: ORG, amountMicros: 1_000_000, type: 'grant', description: 'seed', idempotencyKey: `test-seed:${ORG}` });
  expect(await negSince()).toBeNull();                     // positive: no stamp

  await useCredits({ orgId: ORG, amountMicros: 1_500_000, idempotencyKey: `test-use1:${ORG}` });  // → -0.50
  const first = await negSince();
  expect(first).not.toBeNull();                            // crossed below zero: stamped

  await useCredits({ orgId: ORG, amountMicros: 200_000, idempotencyKey: `test-use2:${ORG}` });    // → -0.70, still negative
  const second = await negSince();
  expect(second?.getTime()).toBe(first!.getTime());        // clock NOT reset by further bleed
});

dbTest('top-up back above zero clears negative_since; exact zero also clears', async () => {
  await addCredits({ orgId: ORG, amountMicros: 5_000_000, type: 'purchase', description: 'topup', idempotencyKey: `test-topup:${ORG}` }); // → +4.30
  expect(await negSince()).toBeNull();

  // Drive to exactly 0 — the reaper keys on balance < 0, so 0 must be clean.
  const acct = await getAccount(ORG);
  await useCredits({ orgId: ORG, amountMicros: acct.balanceMicros, idempotencyKey: `test-use3:${ORG}` });
  expect((await getAccount(ORG)).balanceMicros).toBe(0);
  expect(await negSince()).toBeNull();
});

dbTest('trial grant is exactly-once per org (second call is a no-op)', async () => {
  const before = (await getAccount(ORG)).balanceMicros;
  await grantTrialCredits(ORG);
  const afterFirst = (await getAccount(ORG)).balanceMicros;
  expect(afterFirst).toBeGreaterThan(before);              // default $10 landed

  await grantTrialCredits(ORG);                            // replay — must not double
  expect((await getAccount(ORG)).balanceMicros).toBe(afterFirst);

  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger
                          WHERE org_id = ${ORG} AND stripe_event_id = ${'trial:' + ORG}`;
  expect(rows[0].n).toBe(1);
});

dbTest('a disposable mailbox gets no trial; a real one still does', async () => {
  const throwaway = await makeOrg(pg!);
  const real = await makeOrg(pg!);
  try {
    await grantTrialCredits(throwaway, `farm${Date.now()}@mailinator.com`);
    await grantTrialCredits(real, `person${Date.now()}@example.com`);
    const n = async (org: string) => (await pg!`SELECT count(*)::int AS n FROM credit_ledger
                                                WHERE org_id = ${org} AND stripe_event_id = ${'trial:' + org}`)[0].n;
    expect(await n(throwaway)).toBe(0);
    expect(await n(real)).toBe(1);
  } finally {
    await cleanupOrg(pg!, throwaway);
    await cleanupOrg(pg!, real);
  }
});
