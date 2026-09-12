// Every column schema.ts declares must actually exist after the migrations run.
//
// PRODUCTION OUTAGE, 2026-09-03 16:41 -> 18:55 UTC. Every sandbox create
// carrying ?wait_for_state= returned 500:
//
//   POST /v1/sandboxes -> 500 {"error":"column \"expected\" does not exist"}
//
// 182 of 185 creates in one hour across two orgs, with the caller failing over
// to a competitor for two hours. The create handler writes
// sandbox_idempotency_keys.expected, schema.ts declares it — and no migration
// anywhere created it. The column existed in the code's model of the database
// and nowhere in the database.
//
// NOTHING CAUGHT IT, and that is the part worth fixing:
//
//   - the deploy's two migration lanes both applied cleanly, because neither
//     had anything to say about a column nobody wrote a migration for;
//   - db-migrations.yml's `drift` job exists for exactly this ("db:gen must
//     produce nothing"), but `bun run db:gen` ABORTS on a snapshot collision
//     between meta/0045 and meta/0046, and a generator that cannot run cannot
//     report drift;
//   - db-drift.yml compares live-vs-migrations, which is the OTHER direction —
//     it catches a hand-edited database, not a schema.ts column with no
//     migration;
//   - and the unit/integration suites never touched the write, because it only
//     happens on the ?wait_for_state= branch of create.
//
// So the invariant is asserted here, directly and cheaply, against the same
// migrated Postgres every other *.int.test.ts runs on: read the tables and
// columns drizzle's schema declares, read what information_schema actually has,
// and diff. It needs no generator, no snapshots and no shadow database, so it
// keeps working while the drizzle metadata is broken — which is precisely when
// it is needed.
//
// This test FAILS on the tree that shipped the outage.

import { expect } from 'bun:test';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { dbTest, DB_READY, intPg } from '../test/integration';
import * as schema from './schema';

/** Every pgTable drizzle exports, as { table, column } pairs. */
function declaredColumns(): Array<{ table: string; column: string }> {
  const out: Array<{ table: string; column: string }> = [];
  for (const value of Object.values(schema as Record<string, unknown>)) {
    let cfg;
    try {
      // getTableConfig throws for anything that is not a pg table (enums,
      // helpers, relations). Those are skipped, not reported.
      cfg = getTableConfig(value as any);
    } catch {
      continue;
    }
    if (!cfg?.name || !Array.isArray(cfg.columns)) continue;
    for (const col of cfg.columns) out.push({ table: cfg.name, column: col.name });
  }
  return out;
}

dbTest('every column schema.ts declares exists in the migrated database', async () => {
  const pg = intPg(2);
  try {
    const declared = declaredColumns();
    // A silent zero here would make this test a no-op that reads as a pass —
    // the failure mode of every guard nobody asks what it found.
    expect(declared.length).toBeGreaterThan(200);

    const rows = await pg<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name
        FROM information_schema.columns
       WHERE table_schema = 'public'`;
    const actual = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));

    // Tables drizzle knows about but this database does not have at all are a
    // different (and louder) problem than a missing column; report them
    // separately so the message says which of the two happened.
    const tableRows = await pg<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`;
    const actualTables = new Set(tableRows.map((r) => r.table_name));

    const missingTables = [...new Set(declared.map((d) => d.table))]
      .filter((t) => !actualTables.has(t))
      .sort();

    const missingColumns = declared
      .filter((d) => actualTables.has(d.table) && !actual.has(`${d.table}.${d.column}`))
      .map((d) => `${d.table}.${d.column}`)
      .sort();

    expect(missingTables.join(', ') || 'none').toBe('none');
    // The 2026-09-03 outage is exactly one entry in this list:
    //   sandbox_idempotency_keys.expected
    expect(missingColumns.join(', ') || 'none').toBe('none');
  } finally {
    await pg.end();
  }
});

// Deliberately NOT asserted: columns the DATABASE has that schema.ts does not.
// Expand-only migrations mean the database legitimately runs ahead of the code
// during a rollout, and a dropped-from-schema column lingers until a later
// contract migration. That direction is db-drift.yml's job, nightly, against
// the live database — this one is about the direction that 500s a request.
void DB_READY;
