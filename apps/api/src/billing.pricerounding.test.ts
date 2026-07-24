// Regression: a FRACTIONAL live price must not abort the delete-flush insert.
//
// quantity and unit_price_micros are bigint columns. If pricing.cpu_second_micros
// is set to a fractional value (e.g. 4.6667 — a modeled target rate pasted into
// the live price config), an unrounded cpuPrice makes Postgres reject the whole
// two-row batch with `invalid input syntax for type bigint`, silently dropping
// BOTH the cpu and ram delete-flush fragments. emitUptimeRow must round the cpu
// price the same way ramPrice / emitStorageRow / the periodic sampler already do.
//
// The mock insert below is STRICT about the bigint columns (throws on a
// non-integer, exactly like the real column), so this test fails without the
// Math.round() fix and passes with it.

import { test, expect, beforeEach, mock } from 'bun:test';

const state: any = {
  lastTs: null as Date | null,
  boxState: 'running' as string,
  stoppedAt: null as Date | null,
  createdBy: null as string | null,
  insertedRows: [] as any[],
  cpuPrice: 4.6667,   // 14 (competitor ref) × 0.3333 (target factor) = the real value
  ramPrice: 4,
};

// Strict bigint insert: mirrors Postgres rejecting a non-integer for a bigint
// column, so a fractional unit_price_micros / quantity aborts the batch.
mock.module('./db/client', () => {
  const db: any = {
    execute: async (_q: any) => [
      { last_ts: state.lastTs, created_by: state.createdBy, state: state.boxState, stopped_at: state.stoppedAt },
    ],
    insert: (_table: any) => ({
      values: async (rows: any) => {
        const arr = Array.isArray(rows) ? rows : [rows];
        for (const r of arr) {
          for (const col of ['quantity', 'unitPriceMicros'] as const) {
            const v = r[col];
            if (typeof v === 'number' && !Number.isInteger(v)) {
              throw new Error(`invalid input syntax for type bigint: "${v}"`);
            }
          }
        }
        state.insertedRows.push(...arr);
      },
    }),
    transaction: async (_fn: any) => undefined,
  };
  return { db, sql: (strings: any, ...values: any[]) => ({ strings, values }) };
});

mock.module('./config', () => ({
  cfgNumber: (k: string) => (k === 'cpu' ? state.cpuPrice : state.ramPrice),
  cfgBool:   (_k: string) => false,  // BILLING_ENFORCED, BILL_STORAGE off
  cfgJson:   (_k: string) => null,
  K: { CPU_PRICE: 'cpu', RAM_PRICE: 'ram', STORAGE_PRICE: 'stor', BILLING_ENFORCED: 'bill', BILL_STORAGE: 'store', ENFORCE_ORG_ALLOWLIST: 'allow' },
}));

const { emitDelete } = await import('./billing');

beforeEach(() => {
  state.lastTs = new Date(Date.now() - 100_000); // 100s since last sample
  state.boxState = 'running';
  state.stoppedAt = null;
  state.createdBy = null;
  state.insertedRows = [];
  state.cpuPrice = 4.6667;
  state.ramPrice = 4;
});

test('fractional CPU price → both delete-flush rows still written, price rounded to integer', async () => {
  await emitDelete('org_x', 'sbx_x', 2, 1024); // 2 vCPU, 1 GiB

  // Without the fix the batch would have thrown → 0 rows. With rounding, both land.
  expect(state.insertedRows).toHaveLength(2);
  const cpu = state.insertedRows.find((r: any) => r.sizeClass === 'cpu');
  const ram = state.insertedRows.find((r: any) => r.sizeClass === 'ram_gib');
  expect(cpu).toBeDefined();
  expect(ram).toBeDefined();
  // 4.6667 rounds to 5; the value stored is an integer (bigint-safe).
  expect(cpu.unitPriceMicros).toBe(5);
  expect(Number.isInteger(cpu.unitPriceMicros)).toBe(true);
  expect(Number.isInteger(cpu.quantity)).toBe(true);
});

test('integer CPU price is unaffected (10 stays 10)', async () => {
  state.cpuPrice = 10;
  await emitDelete('org_x', 'sbx_x', 1, 512);
  const cpu = state.insertedRows.find((r: any) => r.sizeClass === 'cpu');
  expect(cpu.unitPriceMicros).toBe(10);
});
