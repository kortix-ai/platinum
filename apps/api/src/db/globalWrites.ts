// ONE DRIZZLE HANDLE THAT READS HERE AND WRITES GLOBAL TABLES AT HOME.
//
// For code we do not own that takes a single drizzle handle and both reads and
// writes through it: Better Auth's drizzle adapter (auth/index.ts). Our own
// code picks `db` or `dbGlobal` per statement (db/global.ts); a library cannot,
// so it is handed this instead.
//
//   reads (select, query, …)            → `regional`, unchanged. A regional
//                                          control plane keeps answering every
//                                          session read from its own replica,
//                                          including while the home region is
//                                          unreachable (docs/multi-region-db.md).
//   insert / update / delete of a GLOBAL → `global`. The regional copy refuses
//   table (db/ownership.ts)                them: scripts/regional-grants.ts
//                                          revokes INSERT/UPDATE/DELETE there.
//   insert / update / delete of any      → `regional`, unchanged. bauth_jwks and
//   other table                            the OAuth token/consent tables are not
//                                          in GLOBAL_TABLES, so on us-east they
//                                          are local, writable, unreplicated
//                                          tables today (read-only check,
//                                          2026-10-23); moving their writes
//                                          home while their reads stay local
//                                          would make every write invisible to
//                                          the region that made it.
//
// One database (dbGlobal === db, every lane but a regional control plane): the
// handle itself comes back, not a wrapper — byte-identical behaviour.
//
// Statement-level, so it is only correct for a caller whose writes are single
// statements. Better Auth's adapter is exactly that while its `transaction`
// option stays off (the drizzle adapter's default, and auth/index.ts does not
// set it): an adapter transaction would open on the regional handle and carry
// every write inside it there.
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { GLOBAL_TABLES } from './ownership';

const WRITES = new Set<PropertyKey>(['insert', 'update', 'delete']);

/** True for a drizzle table object that db/ownership.ts lists as GLOBAL. */
export function isGlobalTable(table: unknown): boolean {
  return is(table, PgTable) && GLOBAL_TABLES.has(getTableName(table));
}

/** `regional` for reads and regional writes; `global` for writes to global tables. */
export function routeGlobalWrites<D extends object>(regional: D, global: D): D {
  if (regional === global) return regional;
  return new Proxy(regional, {
    get(target, prop, receiver) {
      if (WRITES.has(prop)) {
        return (table: unknown) => {
          const owner = (isGlobalTable(table) ? global : target) as Record<PropertyKey, (t: unknown) => unknown>;
          return owner[prop](table);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
