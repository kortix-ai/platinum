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
// The stall is made real: before its settlement rows, the transaction pauses
// longer than the cap (the statement after the INSERT is late), so the backend
// sits exactly in the prod state for that long. Without the cap it waits out the
// pause in `idle in transaction`; with it Postgres ends the session, the next
// statement fails, and the retry loop meters again (4 attempts, then given up
// loudly, nothing half written).
//
// Run:
//   DATABASE_URL=... bun test src/api/inference.idleTx.int.test.ts
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { K, setConfig, resetConfig, loadConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

let pauseMs = 0;
let pauses = 0;
const real = await import('../billingSettlementShip');
mock.module('../billingSettlementShip', () => ({
  ...real,
  recordSettlementRows: async (tx: any, rows: any[]) => {
    if (pauseMs) { pauses++; await Bun.sleep(pauseMs); }
    return real.recordSettlementRows(tx, rows);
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
  pauseMs = 0;
  // Never leave a metering transaction open behind the test (it would hold the org's rows).
  await pg`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state LIKE 'idle in transaction%' AND query LIKE 'insert into "billing_events"%'`;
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

async function withCap<T>(ms: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PT_INFERENCE_IDLE_TX_MS;
  process.env.PT_INFERENCE_IDLE_TX_MS = ms;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.PT_INFERENCE_IDLE_TX_MS; else process.env.PT_INFERENCE_IDLE_TX_MS = prev;
  }
}

const line = () => [{ sizeClass: 'input_tokens', quantity: 1000, unitPriceMicros: 300_000 }];

dbTest('a metering transaction idle past its cap after the INSERT is ended by Postgres, retried, and never half written', async () => {
  await withCap('400', async () => {
    pauseMs = 1_500;
    pauses = 0;
    const t0 = Date.now();
    const done = meterLines(ORG, null, 'test-model', line, { test: 'idleTx' });
    while (pauses === 0 && Date.now() - t0 < 10_000) await Bun.sleep(20);
    expect(pauses).toBe(1);
    await Bun.sleep(900);  // past the 400 ms cap, inside the 1,500 ms pause
    // Prod: this backend sat here 10-27 minutes holding its xid.
    expect(await stuckMeteringBackends()).toBe(0);
    await Promise.race([done, Bun.sleep(30_000).then(() => { throw new Error('meterLines never returned'); })]);
    expect(pauses).toBe(4);  // each attempt was ended and retried; the 4th gives up loudly
    expect(await stuckMeteringBackends()).toBe(0);
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${ORG}`;
    expect(n).toBe(0);  // every ended attempt rolled back whole
  });
  pauseMs = 0;
}, 45_000);

dbTest('a metering transaction slower than usual but inside the cap still commits', async () => {
  await withCap('400', async () => {
    pauseMs = 100;
    pauses = 0;
    await meterLines(ORG, null, 'test-model', line, { test: 'idleTx-ok' });
    expect(pauses).toBe(1);
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${ORG} AND event_type = 'inference.tokens'`;
    expect(n).toBe(1);
    expect(await stuckMeteringBackends()).toBe(0);
  });
  pauseMs = 0;
});
