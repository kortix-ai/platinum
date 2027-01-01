// Applies each pending migration in its own transaction, in place of drizzle's
// migrate(), which wraps every pending migration in ONE transaction
// (drizzle-orm/pg-core/dialect.cjs, migrate()).
//
// One transaction for the batch holds every lock any migration took until the
// last one commits, and a later migration that needs a stronger lock on the same
// table must upgrade it. Prod eu-west, 2026-11-21 (deploy-cp 44951566435):
// 0196_vol_sources added an FK to volumes (SHARE ROW EXCLUSIVE on volumes), then
// 0198_sharedfs_volumes ran ALTER TABLE volumes ADD COLUMN (ACCESS EXCLUSIVE).
// A live transaction that had read volumes (ACCESS SHARE) and then wanted to
// write it (ROW EXCLUSIVE) waited on our SHARE ROW EXCLUSIVE while our upgrade
// waited on its ACCESS SHARE: 40P01 three times running, and the deploy failed.
// us-east, with little volume traffic, applied the same batch. 2026-10-18 was the
// same shape (0138-0140, volume_drive_log and volume_mounts plus an FK on volumes).
//
// Here each migration commits, and so releases its locks, before the next one
// starts. Which migrations are pending, and the ledger row each one writes, are
// drizzle's own: a migration is pending when the newest ledger row's created_at
// is below its folderMillis, and applying it inserts (hash, folderMillis) into
// drizzle.__drizzle_migrations in the same transaction as its statements. A
// failure rolls back that migration alone; the ones before it in this run stay
// applied and recorded, so a re-run resumes at the one that failed.

export type Migration = { sql: string[]; folderMillis: number; hash: string };
export type MigrationTx = { unsafe: (query: string, params?: any[]) => PromiseLike<any> };
export type MigrationClient = MigrationTx & { begin: <T>(fn: (tx: MigrationTx) => Promise<T>) => Promise<T> };

const IDENT = /^[a-z_][a-z0-9_]*$/;
/** drizzle's ledger by default; a test passes its own schema so the real ledger is never touched. */
export type Ledger = { schema: string; table: string };
const DRIZZLE_LEDGER: Ledger = { schema: 'drizzle', table: '__drizzle_migrations' };

/** The migrations still to apply: those newer than the newest ledger row (drizzle's rule). */
export function pendingMigrations(migrations: Migration[], lastCreatedAt: number | undefined): Migration[] {
  return migrations.filter((m) => lastCreatedAt === undefined || lastCreatedAt < m.folderMillis);
}

/** Applies each pending migration in its own transaction; `setup` runs first inside each one (its SET LOCALs).
 *  Returns the hashes it applied, in order. Throws the first failure, after the migrations before it committed. */
export async function applyEachInItsOwnTransaction(
  client: MigrationClient,
  migrations: Migration[],
  setup: (tx: MigrationTx) => Promise<void>,
  ledger: Ledger = DRIZZLE_LEDGER,
): Promise<string[]> {
  if (!IDENT.test(ledger.schema) || !IDENT.test(ledger.table)) throw new Error(`bad ledger name ${ledger.schema}.${ledger.table}`);
  const LEDGER = `"${ledger.schema}"."${ledger.table}"`;
  await client.unsafe(`create schema if not exists "${ledger.schema}"`);
  await client.unsafe(`create table if not exists ${LEDGER} (id serial primary key, hash text not null, created_at bigint)`);
  const rows = await client.unsafe(`select created_at from ${LEDGER} order by created_at desc limit 1`);
  const last = rows?.[0]?.created_at;
  const applied: string[] = [];
  for (const m of pendingMigrations(migrations, last === undefined || last === null ? undefined : Number(last))) {
    await client.begin(async (tx) => {
      await setup(tx);
      for (const stmt of m.sql) {
        if (stmt.trim()) await tx.unsafe(stmt);
      }
      await tx.unsafe(`insert into ${LEDGER} ("hash", "created_at") values ($1, $2)`, [m.hash, m.folderMillis]);
    });
    applied.push(m.hash);
  }
  return applied;
}
