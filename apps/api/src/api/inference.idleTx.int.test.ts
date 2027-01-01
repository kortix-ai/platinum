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
// The stall is made real: the first attempt's settlement step (the statement
// after the INSERT) never settles, which leaves its backend exactly in the prod
// state. Without the cap it sits there; with it Postgres ends the session after
// the cap, the driver rejects the transaction (CONNECTION_CLOSED), and the
// retry loop meters the request again, once. The stalled attempt never resumes,
// so it can never write on a connection that is someone else's by then.
//
// Run:
//   DATABASE_URL=... bun test src/api/inference.idleTx.int.test.ts
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { K, setConfig, resetConfig, loadConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

let stallNext = 0;  // how many of the next settlement steps never settle
let pauseMs = 0;    // otherwise, a pause before them
let calls = 0;
const real = await import('../billingSettlementShip');
// Taken before mock.module: it rebinds the module's exports in place, so
// `real.recordSettlementRows` would be this mock and call itself.
const realRecord = real.recordSettlementRows;
mock.module('../billingSettlementShip', () => ({
  ...real,
  recordSettlementRows: async (tx: any, rows: any[]) => {
    calls++;
    if (stallNext > 0) { stallNext--; return new Promise<string[]>(() => {}); }
    if (pauseMs) await Bun.sleep(pauseMs);
    return realRecord(tx, rows);
  },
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
  stallNext = 0; pauseMs = 0;
  // Never leave a metering transaction open behind the test (without the cap the
  // stalled one would hold the org's rows and the cleanup below would wait on it).
  await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state LIKE 'idle in transaction%' AND query LIKE 'insert into "billing_events"%'`;
  await resetConfig(K.BILLING_WRITE_MODE, 'inference.idleTx').catch(() => {});
  await loadConfig();
  await pg`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** Metering backends idle in a transaction after their INSERT for longer than `ms`. */
async function idleLongerThan(ms: number): Promise<number> {
  const [r] = await pg!`
    SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE datname = current_database() AND state LIKE 'idle in transaction%'
       AND query LIKE 'insert into "billing_events"%'
       AND now() - state_change > make_interval(secs => ${ms / 1000})`;
  return r.n;
}

async function withCap<T>(ms: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PT_INFERENCE_IDLE_TX_MS;
  process.env.PT_INFERENCE_IDLE_TX_MS = ms;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.PT_INFERENCE_IDLE_TX_MS; else process.env.PT_INFERENCE_IDLE_TX_MS = prev;
  }
}

const line = () => [{ sizeClass: 'input_tokens', quantity: 1000, unitPriceMicros: 300_000 }];
/** billing_events rows of one test's model (meterLines stores the model as storage_tier). */
const rowsFor = async (model: string) => (await pg!`
  SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${ORG} AND storage_tier = ${model}`)[0]!.n as number;

dbTest('a metering transaction stalled after its INSERT is ended by Postgres and metered once by the retry', async () => {
  await withCap('400', async () => {
    stallNext = 1; pauseMs = 0; calls = 0;
    const t0 = Date.now();
    const done = meterLines(ORG, null, 'idle-tx-stall', line, { test: 'idleTx' });
    try {
      while (calls === 0 && Date.now() - t0 < 10_000) await Bun.sleep(20);
      expect(calls).toBeGreaterThanOrEqual(1);
      await Bun.sleep(900);  // the stalled attempt is now 900 ms idle; its cap is 400
      // Prod: this backend sat here 10-27 minutes holding its xid.
      expect(await idleLongerThan(600)).toBe(0);
    } finally {
      await Promise.race([done, Bun.sleep(20_000).then(() => { throw new Error('meterLines never returned'); })]);
    }
    expect(calls).toBe(2);              // the stalled attempt, then one retry
    expect(await rowsFor('idle-tx-stall')).toBe(1);  // metered once: the stalled attempt rolled back whole
    expect(await idleLongerThan(0)).toBe(0);
  });
}, 30_000);

dbTest('a metering transaction slower than usual but inside the cap still commits on its first attempt', async () => {
  await withCap('400', async () => {
    stallNext = 0; pauseMs = 100; calls = 0;
    try {
      await meterLines(ORG, null, 'idle-tx-ok', line, { test: 'idleTx-ok' });
    } finally { pauseMs = 0; }
    expect(calls).toBe(1);
    expect(await rowsFor('idle-tx-ok')).toBe(1);
  });
}, 15_000);
