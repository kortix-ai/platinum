// Count the statements this process sends to Postgres while a call runs, from
// the driver's own debug hook (postgres.js reads `options.debug` per query) on
// the request pool and the control pool. A test's measure of database round
// trips, reads and writes, that needs nothing from the server.
import { sql, sqlControl } from '../db/client';

const WRITE = /^(insert|update|delete|merge)\b|^with\b[\s\S]*\b(insert|update|delete)\b/i;

export type Counted<T> = { out: T; all: string[]; writes: string[] };

export async function countStatements<T>(fn: () => Promise<T>): Promise<Counted<T>> {
  const pools = [sql, sqlControl].map((s) => (s as unknown as { options: { debug?: unknown } }).options);
  const all: string[] = [];
  const was = pools.map((o) => o.debug);
  for (const o of pools) o.debug = (_conn: number, q: string) => { all.push(q.replace(/\s+/g, ' ').trim()); };
  try {
    const out = await fn();
    return { out, all, writes: all.filter((q) => WRITE.test(q)) };
  } finally {
    pools.forEach((o, i) => { o.debug = was[i]; });
  }
}
