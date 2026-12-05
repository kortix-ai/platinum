import { fillPlaceholders, is, SQL } from 'drizzle-orm';
import * as orm from 'drizzle-orm';
import { PostgresJsSession, PostgresJsTransaction } from 'drizzle-orm/postgres-js';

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
function buildQueries(tx: any, queries: ReadonlyArray<SQL | Builder>, client = tx?.session?.client) {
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
  return built;
}

export function inOrder(tx: any, queries: ReadonlyArray<SQL | Builder>): Promise<any>[] {
  return buildQueries(tx, queries).map(({ query, map }) => {
    const sent = query.execute();
    return map ? sent.then(map) : sent;
  });
}

/** A transaction whose last batch carries its COMMIT (pipelinedTransaction). */
export type PipelinedTx = {
  [member: string]: any;
  /**
   * Send statements in order, in one round trip; answers theirs rows, in order.
   * With `commit`, COMMIT goes behind them and the transaction ends with the
   * batch. A statement that fails rejects with its own error, and nothing the
   * batch ran is kept.
   *
   * With `check`, the answers are judged before any failure is: `check` gets
   * the answers of the statements that ran before the first one that failed
   * (all of them when none did), and what it throws is what `send` rejects
   * with. A batch that sends a write behind the reads that decide whether it
   * may run then refuses as those reads would have, one awaited after the
   * other: a statement the refusal would have kept from running cannot
   * replace the refusal with its own error.
   */
  send(queries: ReadonlyArray<SQL | Builder>, opts?: { commit?: boolean; check?: (answers: any[]) => void }): Promise<any[]>;
  /** Guarded autocommit SQL, after the terminal COMMIT on its owned checkout.
   * No transaction work is permitted after registration. The result cannot
   * reject an acknowledged COMMIT; the caller judges/falls back after success. */
  setCommitTail(token: string, queries: ReadonlyArray<SQL | Builder>): Promise<PromiseSettledResult<any>[]>;
};

const COMMIT = orm.sql`COMMIT`;

/**
 * `db.transaction` whose COMMIT goes out with its last batch of statements
 * instead of waiting a round trip of its own. (The BEGIN already goes out with
 * the first statements: the patched postgres.js `begin`, patches/postgres.)
 * Everything else is `db.transaction`'s: the retry on a read-only backend, the
 * connection, the rollback of a body that throws, the COMMIT of one that
 * returns without sending its own.
 *
 * Nothing can be kept that the transaction did not finish:
 *  - a statement that fails aborts the transaction on the server. What
 *    happens to the COMMIT behind it depends on the Sync it travels with. With
 *    prepared statements the first batch shares one Sync with BEGIN, and the
 *    server skips everything up to that Sync, COMMIT included: the transaction
 *    stays open and aborted, and the patched `begin` rolls it back (it must:
 *    only a ReadyForQuery 'I' hands the connection back to the pool). A COMMIT
 *    behind its own Sync runs in the aborted transaction and answers ROLLBACK,
 *    not an error. Either way `send` rejects with the first failure in the
 *    order sent, the statement's own error and not the 25P02 of those behind
 *    it, and refuses a COMMIT that answered anything but COMMIT;
 *  - a connection that drops mid-batch ends its transaction on the server, and
 *    every statement still waiting on it is rejected, never run again on a
 *    connection that has no transaction (the patched `begin`'s onclose).
 * A COMMIT that was sent and not answered (the connection dropped under it) may
 * have landed, as with any transaction: callers are idempotent on their ids.
 *
 * `run` may be run again on a read-only backend (readOnlyRetry.ts): it must be
 * safe to.
 */
export function pipelinedTransaction<T>(db: any, run: (tx: PipelinedTx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: PipelinedTx) => {
    // Once COMMIT has gone out, anything sent on this connection would run
    // outside the transaction (autocommit): refuse it instead.
    let ended = false;
    let tail: { token: string; queries: ReadonlyArray<SQL | Builder>; resolve: (r: PromiseSettledResult<any>[]) => void } | undefined;
    tx.setCommitTail = (token, queries) => {
      if (ended || tail || !token || !queries.length) throw new Error('invalid terminal tail registration');
      return new Promise(resolve => { tail = { token, queries, resolve }; });
    };
    tx.send = async (queries, opts = {}) => {
      if (ended) throw new Error('statement sent after the transaction committed');
      if (opts.commit) ended = true;
      let promises: Promise<any>[];
      if (opts.commit && tail) {
        const client = (tx as any).session.client;
        if (typeof client.commitWithTail !== 'function') throw new Error('postgres commitWithTail patch missing');
        promises = inOrder(tx, [...queries, orm.sql`SELECT set_config('pt.committed_audit', ${tail.token}, false)`]);
        let built: ReturnType<typeof buildQueries>;
        const { commit, done } = client.commitWithTail((client: any) => {
          built = buildQueries(tx, tail!.queries, client);
          return built.map(({ query }) => query);
        });
        // Tail builders need the same drizzle mapping as ordinary inOrder reads.
        // A mapper failure is a tail failure, never a failed acknowledged COMMIT.
        done.then((results: PromiseSettledResult<any>[]) => Promise.allSettled(results.map((r, i) =>
          Promise.resolve().then(() => {
            if (r.status === 'rejected') throw r.reason;
            return built[i]?.map ? built[i]!.map!(r.value) : r.value;
          }),
        ))).then(tail.resolve);
        promises.push(commit);
      } else {
        promises = inOrder(tx, [...queries, ...(opts.commit ? [COMMIT] : [])]);
      }
      const settled = await Promise.allSettled(promises);
      const firstFailed = settled.findIndex((s) => s.status === 'rejected');
      if (opts.check) {
        const ran = (firstFailed < 0 ? settled.slice(0, queries.length) : settled.slice(0, Math.min(firstFailed, queries.length)));
        opts.check(ran.map((s) => (s as PromiseFulfilledResult<any>).value));
      }
      if (firstFailed >= 0) throw (settled[firstFailed] as PromiseRejectedResult).reason;
      const rows = settled.map((s) => (s as PromiseFulfilledResult<any>).value);
      if (opts.commit && rows[rows.length - 1]?.command !== 'COMMIT') throw new Error('the transaction did not commit');
      return opts.commit ? rows.slice(0, tail ? -2 : -1) : rows;
    };
    return run(tx);
  });
}

/** Opt-in savepoint whose first batch rides behind SAVEPOINT on the same
 * checkout. The driver retains the child's error scope and joins admission
 * before success/rollback; never emulate this by manually issuing SAVEPOINT.
 * Callers must join every query they start before their callback settles. */
export function pipelinedSavepoint<T>(tx: any, run: (child: any) => Promise<T>): Promise<T> {
  const parent = tx.session;
  if (typeof parent?.client?.savepointPipelined !== 'function') throw new Error('postgres pipelined savepoint patch missing');
  return parent.client.savepointPipelined((client: any) => {
    const session = new PostgresJsSession(client, tx.dialect, parent.schema, parent.options);
    return run(new PostgresJsTransaction(tx.dialect, session, parent.schema));
  });
}
