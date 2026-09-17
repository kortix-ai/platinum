// GLOBAL TABLES ARE WRITTEN THROUGH dbGlobal — a static check with a shrinking allowlist.
//
// db/ownership.ts says which tables are copies on a regional database. A
// regional control plane that writes one of them through `db` hits a REVOKEd
// grant at runtime (scripts/regional-grants.ts). This test catches it at
// review time instead: every `db.insert|update|delete(<globalTable>)` in a
// non-test source file must be `dbGlobal.…`, except the sites listed below,
// which are the billing settlement paths still being split (they write
// regional and global tables in one transaction and move in their own PR).
// Adding to the allowlist is a design decision; removing from it is progress.
import { test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as schema from './schema';
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { GLOBAL_TABLES } from './ownership';

const ROOT = join(import.meta.dir, '..');
// drizzle identifier → sql table name, for the global ones
const globalIdents = new Set<string>();
for (const [ident, v] of Object.entries(schema)) if (is(v, PgTable) && GLOBAL_TABLES.has(getTableName(v) as string)) globalIdents.add(ident);

const ALLOWLIST = new Set<string>([
  // settlement + money paths: regional and global writes in one transaction today (split in the billing PR)
  'api/hosts.ts:apiKeys', 'api/hosts.ts:auditEvents', 'api/hosts.ts:orgSecrets', 'api/hosts.ts:templates',
  'api/auth.ts:apiKeys',
  'api/templates.ts:templates', 'seedBaker.ts:templates',
  'api/secrets.ts:orgSecrets', 'api/secrets.ts:orgSecretVersions', 'orgSecrets/rewrap.ts:orgSecretVersions',
  'api/apps.ts:apps', 'apps/rollout.ts:apps', 'api/providers.ts:cloudProviders',
  'adminGate.ts:auditEvents', 'config.ts:appConfig',
]);

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (e !== 'test') yield* files(p); continue; }
    if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) yield p;
  }
}

test('every direct db.insert/update/delete on a global table goes through dbGlobal (or is on the allowlist)', () => {
  const re = /\bdb\.(insert|update|delete)\((\w+)\)/g;
  const found = new Set<string>();
  for (const f of files(ROOT)) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(re)) if (globalIdents.has(m[2])) found.add(`${relative(ROOT, f)}:${m[2]}`);
  }
  const violations = [...found].filter((x) => !ALLOWLIST.has(x)).sort();
  expect(violations).toEqual([]);
  const stale = [...ALLOWLIST].filter((x) => !found.has(x)).sort();
  // A site that no longer writes through db has moved — drop it from the list.
  expect(stale).toEqual([]);
});
