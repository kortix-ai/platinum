// What a piece of code sent to the database, for tests that pin a read's shape.
//
// postgres.js (patched, db/warmOnOpen.ts) remembers every prepared statement
// with parameters the main pool builds, with the time it last ran. That is the
// statement text as it went to the server, whatever built it (drizzle, a
// prepared drizzle query, a raw tagged template), so a test can assert what a
// route read without stubbing the client. Statements without parameters are
// not remembered, nor are those of a pool built without warm-on-open.
import { sql as pool } from '../db/client';

type Seen = { string: string; at: number };

function registry(): Map<string, Seen> {
  const seen = (pool as any)?.options?.warm?.seen as Map<string, Seen> | undefined;
  if (!seen) throw new Error('statementLog: the main pool keeps no statement registry (warm-on-open off?)');
  return seen;
}

/** The statement texts the main pool ran while `fn` ran. */
export async function statementsRunBy(fn: () => Promise<unknown>): Promise<string[]> {
  registry();
  const t0 = performance.now();
  await fn();
  return [...registry().values()].filter((e) => e.at >= t0).map((e) => e.string);
}
