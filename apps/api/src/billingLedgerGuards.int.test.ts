// The guard against a REAL PostgreSQL catalogue, and the double-charge it exists
// to stop. Every index state below is produced the way PostgreSQL produces it.
//
// A note on the pg_index UPDATEs: forcing indisready/indisvalid is the only
// deterministic way to reach the state an interrupted CREATE INDEX CONCURRENTLY
// leaves behind — the real path needs a build killed mid-flight. The states are
// genuine and the behaviour asserted (does ON CONFLICT still dedup?) is the
// server's, not ours. It all happens on a throwaway table; credit_ledger is only
// ever read.
import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { probeLedgerGuards, describeBreach } from './billingLedgerGuards';

const pg = intPg(2);
const T = `guard_probe_${process.pid}`;
const IDX = `${T}_idem_uq`;

// A stand-in for credit_ledger's claim: an id primary key plus the idempotency
// key whose uniqueness the targetless ON CONFLICT DO NOTHING relies on.
beforeAll(async () => {
  if (!DB_READY) return;
  await pg.unsafe(`DROP TABLE IF EXISTS ${T}`);
  await pg.unsafe(`CREATE TABLE ${T} (id text PRIMARY KEY, idempotency_key text, amount_micros bigint NOT NULL)`);
});
beforeEach(async () => {
  if (!DB_READY) return;
  await pg.unsafe(`DROP INDEX IF EXISTS ${IDX}`);
  await pg.unsafe(`DELETE FROM ${T}`);
});
afterAll(async () => {
  if (DB_READY) await pg.unsafe(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
  await pg.end();
});

/** Three claims of the SAME business key, exactly as applyCreditAdjustment makes them. */
async function claimThrice(): Promise<{ rows: number; micros: number }> {
  await pg.unsafe(`DELETE FROM ${T}`);
  for (let i = 0; i < 3; i++) {
    await pg.unsafe(
      `INSERT INTO ${T} (id, idempotency_key, amount_micros) VALUES ($1, 'evt:redelivered', -1000)
       ON CONFLICT DO NOTHING`, [`cl_${i}`]);
  }
  const [r] = await pg.unsafe(
    `SELECT count(*)::int AS n, COALESCE(sum(amount_micros),0)::bigint AS m FROM ${T}`) as any[];
  return { rows: Number(r.n), micros: Number(r.m) };
}

const flags = async () => {
  const [r] = await pg.unsafe(
    `SELECT indisunique, indisready, indislive, indisvalid FROM pg_index WHERE indexrelid = '${IDX}'::regclass`) as any[];
  return r;
};
const listedInPgIndexes = async () => {
  const [r] = await pg.unsafe(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = '${IDX}'`) as any[];
  return Number(r.n);
};

dbTest('with no unique key, a redelivered claim applies every time', async () => {
  expect(await claimThrice()).toEqual({ rows: 3, micros: -3000 });
});

dbTest('a healthy unique key collapses a redelivery to one row', async () => {
  await pg.unsafe(`CREATE UNIQUE INDEX ${IDX} ON ${T} (idempotency_key)`);
  expect(await claimThrice()).toEqual({ rows: 1, micros: -1000 });
  expect((await flags()).indisready).toBe(true);
});

// THE SILENT STATE this module exists for. indisready=false is what an
// interrupted CREATE INDEX CONCURRENTLY can leave behind: still listed in
// pg_indexes — which is all the previous probe looked at — enforcing nothing,
// and skipped by CREATE UNIQUE INDEX IF NOT EXISTS, so re-running the hand
// migration does not repair it.
dbTest('a not-ready index enforces nothing, still looks present, and IF NOT EXISTS will not repair it', async () => {
  await pg.unsafe(`CREATE UNIQUE INDEX ${IDX} ON ${T} (idempotency_key)`);
  await pg.unsafe(`UPDATE pg_index SET indisready = false, indisvalid = false WHERE indexrelid = '${IDX}'::regclass`);

  expect(await listedInPgIndexes()).toBe(1);          // the old probe answers "present"
  expect(await claimThrice()).toEqual({ rows: 3, micros: -3000 });   // the money moves three times

  // The documented repair is a no-op against this state.
  await pg.unsafe(`CREATE UNIQUE INDEX IF NOT EXISTS ${IDX} ON ${T} (idempotency_key)`);
  expect(await claimThrice()).toEqual({ rows: 3, micros: -3000 });

  // And the repair is now BLOCKED by the damage: the duplicates this state let
  // through violate the very key being rebuilt, so an operator cannot simply
  // re-run the migration — the duplicate money has to be reconciled first. That
  // is why the guard has to fail closed rather than warn.
  await pg.unsafe(`DROP INDEX ${IDX}`);
  let refused = '';
  try { await pg.unsafe(`CREATE UNIQUE INDEX ${IDX} ON ${T} (idempotency_key)`); }
  catch (e: any) { refused = String(e?.message ?? e); }
  expect(refused).toMatch(/could not create unique index/);

  // Once the duplicates are resolved, the rebuild lands and dedup returns.
  await pg.unsafe(`DELETE FROM ${T} WHERE id <> 'cl_0'`);
  await pg.unsafe(`CREATE UNIQUE INDEX ${IDX} ON ${T} (idempotency_key)`);
  expect(await claimThrice()).toEqual({ rows: 1, micros: -1000 });
});

// The milder state, asserted so the guard is never tempted to refuse over it:
// refusing money for a read-path problem would be a self-inflicted outage.
dbTest('an index left unreadable but still maintained keeps deduping', async () => {
  await pg.unsafe(`CREATE UNIQUE INDEX ${IDX} ON ${T} (idempotency_key)`);
  await pg.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${IDX}'::regclass`);
  const f = await flags();
  expect(f.indisvalid).toBe(false);
  expect(f.indisready).toBe(true);
  expect(await claimThrice()).toEqual({ rows: 1, micros: -1000 });
});

// The REAL credit_ledger, read-only. A failure here means this database was
// provisioned with `bun run db:migrate` alone and the hand-applied lane
// (apps/api/migrations/) was never run — the production hazard itself, not a
// fixture problem.
dbTest('this database enforces every silent-failure key the money path needs', async () => {
  const { db } = await import('./db/client');
  const report = await probeLedgerGuards(db);
  if (!report.ok) console.error(describeBreach(report).join('\n'));
  expect(report.breached.map((g) => `${g.table}.${g.index}`)).toEqual([]);
  expect(report.ok).toBe(true);
});
