// Reading the custom-domain tables for a stranger: a visitor's Host, a name in a
// TLS hello. It runs on the API's own pool, so what it may hold of that is a few
// connections (turnstile.ts, at each caller) for a bounded time (here).
import { sql } from '../db/client';

/** The database itself ends a read after this long, so the connection behind it is free again. */
export const DOMAIN_READ_MS = 2500;

/**
 * In a transaction, for two reasons: that is how a statement gets a deadline of
 * its own (behind a pooler a session has none), and a read outside one is sent a
 * second time, on another connection, when it has not answered in some seconds
 * (db/readOnlyRetry.ts): just what a slow table must not cost here.
 */
export async function readDomains(read: (tx: typeof sql) => unknown): Promise<any[]> {
  const [, rows] = await sql.begin((tx) => [tx.unsafe(`SET LOCAL statement_timeout = ${DOMAIN_READ_MS}`), read(tx as unknown as typeof sql)] as any) as any;
  return rows;
}
