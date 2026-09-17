// Should the driver use server-side prepared statements?
//
// `prepare: false` was set for PlanetScale's PSBouncer — a transaction pooler
// cannot reuse a server-side prepared statement across connections — with the
// note "harmless on a direct connection (small per-query parse cost)".
//
// Measured 2026-09-17 on the us-east control plane with 90 ms of injected
// latency on the database port: it is not a parse cost, it is a ROUND TRIP.
// Without a prepared statement postgres.js must Describe every parameterized
// statement before it can Bind the parameters — two network round trips per
// statement, and every statement this codebase issues carries parameters:
//
//     prepare=false   select $1::int              182 ms per statement
//     prepare=true    select $1::int  (warm)        91 ms per statement
//     either          select 1        (no params)   91 ms per statement
//
// At prod's 14 ms to Frankfurt that is 28 ms vs 14 ms on each of the ~25
// sequential statements of a sandbox create. With prepare on, the first
// execution of a statement text on a connection pays the describe once and
// every later execution is a single round trip; drizzle emits stable text, so
// the cache hits.
//
// #615 moved prod to the direct endpoint (:5432); dev and staging are direct
// too. The rule is therefore: on, unless the URL's port is PgBouncer's 6432.
// PT_DB_PREPARE=0 or =1 overrides in either direction — if prod is ever
// pointed back at the pooler, set 0 (the pooler cannot serve prepared
// statements) and expect the round trips back.
export function dbPrepareFor(dbUrl: string, override: string | undefined = process.env.PT_DB_PREPARE): boolean {
  if (override === '0') return false;
  if (override === '1') return true;
  try { return new URL(dbUrl).port !== '6432'; } catch { return true; }
}
