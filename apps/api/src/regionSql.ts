// One place for the "limit to the datacenters THIS control plane owns" SQL
// predicate, shared by every region-scoped singleton (reconciler cycle,
// host-reachability probe). Given a host/sandbox region column as a sql
// fragment (sql`h.region` or sql`region`), it returns a WHERE-clause predicate
// restricting to regions.myDatacenters().
//
// Single-region / legacy CP (PT_REGION unset) → myDatacenters()=null →
// sql`true`, so every scoped query is BYTE-IDENTICAL to today — the whole
// region split is a no-op until a second regional CP sets PT_REGION. This just
// centralises the inline filter already proven live in hostHealth.ts so the
// reconciler can't drift from it.
import { sql, type SQL } from 'drizzle-orm';
import { myDatacenters } from './regions';

export function regionScope(col: SQL): SQL {
  const dcs = myDatacenters();
  if (!dcs) return sql`true`;
  return sql`${col} = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])`;
}
