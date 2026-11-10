// A METERING TRANSACTION THAT STALLS AFTER ITS INSERT DOES NOT SIT OPEN FOR MINUTES.
//
// Prod 2026-11-10 (billing.write_mode = accumulators, so inference metering is
// the only writer of billing_events): twice in 45 minutes a request-pool
// backend sat `idle in transaction` for 10-27 minutes with
// `insert into "billing_events" ...` as its last statement, the settlement rows
// and the COMMIT behind it never sent. Its open xid pinned the vacuum horizon:
// after one autovacuum the 7-row hosts table still carried 2,271 dead versions,
// and GET /v1/sandboxes/:id went to a 3-5 s median until it was terminated by
// hand. Nothing on the control plane bounds how long a transaction waits on its
// own connection. meterLines now sets idle_in_transaction_session_timeout in the
// transaction, so Postgres ends a stalled one, the driver rejects it, and the
// existing retry loop meters the request again.
//
// The stall is made real: recordSettlementRows (the statement after the INSERT)
// never settles, which leaves the backend exactly in the prod state.
//
// Run:
//   DATABASE_URL=... bun test src/api/inference.idleTx.int.test.ts
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { K, setConfig, resetConfig, loadConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

let stall = true;
const real = await import('../billingSettlementShip');
mock.module('../billingSettlementShip', () => ({
  ...real,
  recordSettlementRows: (tx: any, rows: any[]) => (stall ? new Promise<string[]>(() => {}) : real.recordSettlementRows(tx, rows)),
}));
const { meterLines } = await import('./inference');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'inference.idleTx');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.BILLING_WRITE_MODE, 'inference.idleTx').catch(() => {});
  await loadConfig();
  await pg`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

async function stuckMeteringBackends(): Promise<number> {
  const [r] = await pg!`
    SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE state LIKE 'idle in transaction%' AND query LIKE 'insert into "billing_events"%'
       AND datname = current_database()`;
  return r.n;
}

dbTest('a metering transaction stalled after its INSERT is ended, and nothing is left open or written', async () => {
  const prev = process.env.PT_INFERENCE_IDLE_TX_MS;
  process.env.PT_INFERENCE_IDLE_TX_MS = '400';
  const restore = () => { if (prev === undefined) delete process.env.PT_INFERENCE_IDLE_TX_MS; else process.env.PT_INFERENCE_IDLE_TX_MS = prev; };
  try {
    stall = true;
    const t0 = Date.now();
    const done = meterLines(ORG, null, 'test-model',
      () => [{ sizeClass: 'input_tokens', quantity: 1000, unitPriceMicros: 300_000 }], { test: 'idleTx' });
    // Each attempt is ended by Postgres ~400 ms after its INSERT; the retry loop
    // backs off 250 / 1,000 / 4,000 ms between its 4 attempts, then gives up loudly.
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('meterLines never returned: the stalled transaction was left open')), 15_000))]);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(await stuckMeteringBackends()).toBe(0);
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${ORG}`;
    expect(n).toBe(0);  // every stalled attempt rolled back whole
  } finally {
    stall = false;
    restore();
  }
}, 30_000);

dbTest('an unstalled metering transaction still commits under the guard', async () => {
  const prev = process.env.PT_INFERENCE_IDLE_TX_MS;
  process.env.PT_INFERENCE_IDLE_TX_MS = '400';
  const restore = () => { if (prev === undefined) delete process.env.PT_INFERENCE_IDLE_TX_MS; else process.env.PT_INFERENCE_IDLE_TX_MS = prev; };
  try {
    stall = false;
    await meterLines(ORG, null, 'test-model',
      () => [{ sizeClass: 'input_tokens', quantity: 1000, unitPriceMicros: 300_000 }], { test: 'idleTx-ok' });
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${ORG} AND event_type = 'inference.tokens'`;
    expect(n).toBe(1);
    expect(await stuckMeteringBackends()).toBe(0);
  } finally {
    restore();
  }
});
