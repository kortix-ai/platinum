// The signup trial is written to the GLOBAL database. credit_ledger is global
// (db/ownership.ts) and every control plane serves /api/auth/*; on us-east the
// regional db's replicated credit_ledger refuses writes, so a signup there got
// its org and never its trial. Here the regional handle refuses the way it does
// on us-east, and the grant must still land, through dbGlobal.
import { test, expect, mock } from 'bun:test';

const globalTx: string[] = [];
// Snapshot the real modules first, so every other export they carry survives.
const realClient = { ...(await import('./db/client')) };
const realGlobal = { ...(await import('./db/global')) };
mock.module('./db/client', () => ({
  ...realClient,
  db: {
    transaction: async () => { throw new Error('permission denied for table credit_ledger'); },
    execute: async () => { throw new Error('permission denied for table credit_ledger'); },
  },
}));
mock.module('./db/global', () => ({
  ...realGlobal,
  dbGlobal: {
    transaction: async (fn: (tx: any) => Promise<any>) => {
      globalTx.push('tx');
      // Enough of a transaction for applyCreditAdjustment: the claim INSERT
      // returns a row (applied), the balance reads/updates succeed.
      return fn({ execute: async () => [{ id: 'led_1', balance_micros: 10_000_000, balance_after_micros: 10_000_000 }] });
    },
  },
}));
// The trial ships at $0 (no free credit); an operator can still turn it on,
// and when they do, the grant must land in the global database.
const realConfig = { ...(await import('./config')) };
mock.module('./config', () => ({
  ...realConfig,
  cfgNumber: (k: string) => (k === 'billing.trial_credit_usd' ? 10 : realConfig.cfgNumber(k)),
}));
const { grantTrialCredits } = await import('./credits');

test('the trial grant goes through dbGlobal, not the regional db', async () => {
  await grantTrialCredits('org_us', 'someone@example.com');
  expect(globalTx).toEqual(['tx']);
});
