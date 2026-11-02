import { fillPlaceholders, is, SQL } from 'drizzle-orm';
import * as orm from 'drizzle-orm';

// drizzle's own row mapper (drizzle-orm/utils.js), exported at runtime but not typed.
const mapResultRow = (orm as any).mapResultRow as (fields: unknown, row: unknown[], joins: unknown) => unknown;

// A drizzle query builder (select, insert, update, delete); `_prepare` is internal to drizzle.
type Builder = PromiseLike<unknown>;

/**
 * Send statements on a transaction's connection in exactly the order given,
 * pipelined: one round trip for all of them.
 *
 * The order comes from the driver's send queue, not from when each promise
 * happens to be started. drizzle runs a query builder when it is first
 * `.then()`ed but `tx.execute(sql)` at once, and each path takes a different
 * number of microtasks to reach postgres.js, so `Promise.all([a, b])` can put
 * b on the wire ahead of a. Here every statement is built first and then
 * handed to postgres.js in one synchronous loop (`Query.execute()`), and the
 * transaction's handler() writes them in that order.
 *
 * Each entry is a drizzle `sql` (answers its rows, as `tx.execute` does) or a
 * query builder (answers what awaiting it would, mapped the same way).
 */
export function inOrder(tx: any, queries: ReadonlyArray<SQL | Builder>): Promise<any>[] {
  const client = tx?.session?.client;
  if (typeof client?.unsafe !== 'function' || !tx.dialect) throw new Error('inOrder needs a drizzle postgres-js transaction');
  const built = queries.map((q) => {
    if (is(q, SQL)) {
      const { sql: text, params } = tx.dialect.sqlToQuery(q);
      return { query: client.unsafe(text, params), map: null };
    }
    const p = (q as any)._prepare();
    const params = fillPlaceholders(p.params, {});
    if (!p.fields && !p.customResultMapper) return { query: client.unsafe(p.queryString, params), map: null };
    return {
      query: client.unsafe(p.queryString, params).values(),
      map: (rows: unknown[][]) => p.customResultMapper
        ? p.customResultMapper(rows)
        : rows.map((row) => mapResultRow(p.fields, row, p.joinsNotNullableMap)),
    };
  });
  return built.map(({ query, map }) => {
    const sent = query.execute();
    return map ? sent.then(map) : sent;
  });
}
