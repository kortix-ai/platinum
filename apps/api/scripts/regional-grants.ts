#!/usr/bin/env bun
// Print the GRANT/REVOKE statements that make a REGIONAL database's copies of
// the global tables read-only for the application role — so a write that
// reaches a copy by mistake fails loudly instead of forking the data. Run the
// output on each regional database after the logical-replication subscription
// is in place (the subscription applies changes as the table owner, which is
// not the application role, so replication is unaffected).
//
//   bun scripts/regional-grants.ts revoke platinum_admin | psql "$REGIONAL_URL"
//   bun scripts/regional-grants.ts grant  platinum_admin | psql "$REGIONAL_URL"   # undo (a region becoming home)
//
// Single source of truth: src/db/ownership.ts.
import { GLOBAL_TABLES } from '../src/db/ownership';

const [mode, role] = process.argv.slice(2);
if ((mode !== 'revoke' && mode !== 'grant') || !role) {
  console.error('usage: bun scripts/regional-grants.ts <revoke|grant> <app-role>');
  process.exit(2);
}
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
console.log(`-- ${mode === 'revoke' ? 'REGIONAL database: global tables are read-only copies' : 'HOME database: global tables are writable'} — generated from src/db/ownership.ts`);
// Guarded per table: a deployment may not have every table yet (a bauth lane
// not applied, a table added later), and one missing relation must not abort
// the whole file under ON_ERROR_STOP.
for (const t of [...GLOBAL_TABLES].sort()) {
  const stmt = mode === 'revoke'
    ? `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${q(t)} FROM ${q(role)}`
    : `GRANT INSERT, UPDATE, DELETE ON TABLE ${q(t)} TO ${q(role)}`;
  console.log(`DO $$ BEGIN IF to_regclass(${lit('public.' + t)}) IS NOT NULL THEN EXECUTE ${lit(stmt)}; END IF; END $$;`);
}
