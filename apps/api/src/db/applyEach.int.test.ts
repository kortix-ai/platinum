// The prod eu-west deadlock of 2026-11-21 (deploy-cp 44951566435), on real Postgres: a migration that adds an FK
// to a table (SHARE ROW EXCLUSIVE on it), then one that alters that table (ACCESS EXCLUSIVE), while a live session
// that has read the table goes on to write it. In one transaction (drizzle's migrate()) the second migration must
// upgrade its lock and the cycle is a 40P01; one transaction per migration (applyEach.ts) releases the first lock
// before the second is asked for. Own schema and ledger, dropped after.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { url } from './client';
import { applyEachInItsOwnTransaction, type Migration, type MigrationClient } from './applyEach';

const S = `pt_applyeach_${process.pid}`;
let pg: ReturnType<typeof postgres>;

const FK: Migration = { hash: 'fk', folderMillis: 1, sql: [`ALTER TABLE ${S}.child ADD CONSTRAINT child_pid_fk FOREIGN KEY (pid) REFERENCES ${S}.parent(id)`] };
const ALTER: Migration = { hash: 'alter', folderMillis: 2, sql: [`ALTER TABLE ${S}.parent ADD COLUMN IF NOT EXISTS fs_type text NOT NULL DEFAULT 'block'`] };

async function fresh() {
  await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await pg.unsafe(`CREATE SCHEMA ${S}`);
  await pg.unsafe(`CREATE TABLE ${S}.parent (id int PRIMARY KEY, n int NOT NULL DEFAULT 0)`);
  await pg.unsafe(`CREATE TABLE ${S}.child (id int PRIMARY KEY, pid int)`);
  await pg.unsafe(`INSERT INTO ${S}.parent (id) VALUES (1)`);
}

/** A live session that reads parent, waits until the migrator is waiting for a lock on it, then writes parent. */
async function readThenWriteWhileMigrating(migrate: () => Promise<unknown>) {
  const peer = postgres(url, { max: 1, connection: { application_name: 'applyeach-int-peer' } });
  let read!: () => void;
  const hasRead = new Promise<void>((r) => { read = r; });
  let go!: () => void;
  const mayWrite = new Promise<void>((r) => { go = r; });
  const session = peer.begin(async (tx) => {
    await tx.unsafe(`SELECT n FROM ${S}.parent WHERE id = 1`);
    read();
    await mayWrite;
    await tx.unsafe(`UPDATE ${S}.parent SET n = n + 1 WHERE id = 1`);
  }).then(() => 'committed', (e: any) => `failed ${e?.code}`);
  await hasRead;
  const migration = migrate().then(() => 'applied', (e: any) => `failed ${e?.code ?? e?.cause?.code}`);
  // The migrator now waits for ACCESS EXCLUSIVE on parent behind the session's read.
  for (let i = 0; i < 100; i++) {
    const [{ n }] = await pg.unsafe(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                                      JOIN pg_namespace s ON s.oid = c.relnamespace
                                     WHERE s.nspname = $1 AND c.relname = 'parent' AND NOT l.granted
                                       AND l.mode = 'AccessExclusiveLock'`, [S]);
    if (n > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  go();
  const out = { session: await session, migration: await migration };
  await peer.end();
  return out;
}

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) { await pg.unsafe(`DROP SCHEMA IF EXISTS ${S} CASCADE`); await pg.end(); } });

dbTest('one transaction per migration: the read-then-write session and both migrations all finish', async () => {
  await fresh();
  const out = await readThenWriteWhileMigrating(() => applyEachInItsOwnTransaction(
    pg as unknown as MigrationClient, [FK, ALTER], async (tx) => { await tx.unsafe(`SET LOCAL lock_timeout = '10s'`); },
    { schema: S, table: 'ledger' }));
  expect(out).toEqual({ session: 'committed', migration: 'applied' });
  const ledger = await pg.unsafe(`SELECT hash, created_at::int AS at FROM ${S}.ledger ORDER BY id`);
  expect([...ledger] as any[]).toEqual([{ hash: 'fk', at: 1 }, { hash: 'alter', at: 2 }]);
  const [{ n, fs_type }] = await pg.unsafe(`SELECT n, fs_type FROM ${S}.parent WHERE id = 1`);
  expect([n, fs_type]).toEqual([1, 'block']);
}, 30_000);

dbTest('the same two migrations in ONE transaction deadlock (what drizzle\'s migrate() did on prod eu-west)', async () => {
  await fresh();
  const out = await readThenWriteWhileMigrating(() => pg.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '10s'`);
    for (const stmt of [...FK.sql, ...ALTER.sql]) await tx.unsafe(stmt);
  }));
  // Postgres picks one victim of the cycle; either way a 40P01 ended it.
  expect([out.session, out.migration]).toContain('failed 40P01');
}, 30_000);
