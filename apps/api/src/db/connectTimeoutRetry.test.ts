// Pins the CONNECT_TIMEOUT retry in db/readOnlyRetry.ts (prod 2026-10-30).
//
// A connect timeout means the connection never opened and the statement never
// left the client, so it is retried for writes too. A drop AFTER the statement
// was sent is not. The fake mirrors readOnlyRetry.test.ts; the last block runs
// the real postgres.js against a server that accepts TCP and never answers.

import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import postgres from 'postgres';
import { withReadOnlyRetry, CONNECT_ATTEMPTS, connectTimeoutRetryStats } from './readOnlyRetry';
import { isConnectTimeoutError } from '../dbErrors';

/** Exactly what postgres.js raises (src/errors.js connection()). */
const connectTimeout = () =>
  Object.assign(new Error('write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECT_TIMEOUT', errno: 'CONNECT_TIMEOUT' });
const ended = () => Object.assign(new Error('write CONNECTION_ENDED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_ENDED' });

function fakeClient(plan: unknown[]) {
  const calls = { executed: 0, begins: 0, beginOptions: [] as unknown[] };
  const makeQuery = () => {
    const q: any = {
      values() { return q; },
      then(res: any, rej: any) {
        calls.executed++;
        const next = plan.shift();
        return next instanceof Error
          ? Promise.resolve().then(() => { throw next; }).then(res, rej)
          : Promise.resolve({ value: next }).then(res, rej);
      },
    };
    return q;
  };
  const client: any = (strings: any) => (strings && Array.isArray(strings.raw) ? makeQuery() : { fragment: strings });
  client.unsafe = () => makeQuery();
  client.begin = async (...args: any[]) => {
    calls.begins++;
    calls.beginOptions.push(args.length > 1 ? args[0] : undefined);
    const next = plan.shift();
    if (next instanceof Error) throw next;
    return args[args.length - 1]({ tx: true });
  };
  return { sql: withReadOnlyRetry(client) as any, calls };
}

async function rejection(p: PromiseLike<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a rejection, but the query resolved');
}

const quiet = async (f: () => any): Promise<any> => {
  const warn = console.warn; console.warn = () => {};
  try { return await f(); } finally { console.warn = warn; }
};

beforeEach(() => {
  connectTimeoutRetryStats.retries = 0;
  connectTimeoutRetryStats.recovered = 0;
  connectTimeoutRetryStats.exhausted = 0;
});

describe('a statement that never got a connection is re-run', () => {
  test('a read succeeds after one CONNECT_TIMEOUT', async () => {
    const { sql, calls } = fakeClient([connectTimeout(), 'rows']);
    expect((await quiet(() => sql.unsafe('select "id" from "volumes" where "id" = $1', ['vol_1']).values())).value).toBe('rows');
    expect(calls.executed).toBe(2);
    expect(connectTimeoutRetryStats.recovered).toBe(1);
  });

  test('so does a write: it was never sent', async () => {
    for (const run of [
      (sql: any) => sql.unsafe('update "volumes" set "state" = $1 where "id" = $2', ['saving', 'vol_1']),
      (sql: any) => sql`INSERT INTO t VALUES (${1})`,
    ]) {
      const { sql, calls } = fakeClient([connectTimeout(), 'ok']);
      expect((await quiet(() => run(sql))).value).toBe('ok');
      expect(calls.executed).toBe(2);
    }
  });

  test('a transaction whose BEGIN failed to connect is retried', async () => {
    const { sql, calls } = fakeClient([connectTimeout(), undefined]);
    let bodies = 0;
    expect(await quiet(() => sql.begin(async () => { bodies++; return 'committed'; }))).toBe('committed');
    expect(calls.begins).toBe(2);
    expect(bodies).toBe(1);
  });

  test('begin(options, fn) keeps its options across the retry', async () => {
    const { sql, calls } = fakeClient([connectTimeout(), undefined]);
    expect(await quiet(() => sql.begin('isolation level serializable', async () => 'x'))).toBe('x');
    expect(calls.beginOptions).toEqual(['isolation level serializable', 'isolation level serializable']);
  });

  test('retries are bounded: CONNECT_ATTEMPTS, then the original error', async () => {
    const { sql, calls } = fakeClient(Array.from({ length: CONNECT_ATTEMPTS + 2 }, connectTimeout));
    const e = await rejection(sql`UPDATE t SET n = 1`);
    expect(e.code).toBe('CONNECT_TIMEOUT');
    expect(calls.executed).toBe(CONNECT_ATTEMPTS);
    expect(connectTimeoutRetryStats.exhausted).toBe(1);
  });
});

describe('a statement lost before it ran (driver-marked unsent) is re-run', () => {
  const unsent = () => Object.assign(ended(), { code: 'CONNECTION_CLOSED', unsent: true });
  test('a write, and a transaction whose BEGIN never ran', async () => {
    const w = fakeClient([unsent(), 'ok']);
    expect((await quiet(() => w.sql`UPDATE t SET n = n + 1`)).value).toBe('ok');
    expect(w.calls.executed).toBe(2);
    const t = fakeClient([unsent(), undefined]);
    expect(await quiet(() => t.sql.begin(async () => 'committed'))).toBe('committed');
    expect(t.calls.begins).toBe(2);
  });

  test('not a transaction body that already ran', async () => {
    const { sql, calls } = fakeClient([undefined]);
    const e = await rejection(sql.begin(async () => { throw unsent(); }));
    expect(e.unsent).toBe(true);
    expect(calls.begins).toBe(1);
  });
});

describe('nothing that may have run is re-run', () => {
  test('a write that died mid-statement (CONNECTION_ENDED) surfaces at once', async () => {
    const { sql, calls } = fakeClient([ended(), 'ok']);
    expect((await rejection(sql.unsafe('update t set n = n + 1', []))).code).toBe('CONNECTION_ENDED');
    expect(calls.executed).toBe(1);
  });

  test('a transaction body that already ran is not replayed on a CONNECT_TIMEOUT', async () => {
    const { sql, calls } = fakeClient([undefined, undefined]);
    let bodies = 0;
    const e = await rejection(sql.begin(async () => { bodies++; throw connectTimeout(); }));
    expect(e.code).toBe('CONNECT_TIMEOUT');
    expect(calls.begins).toBe(1);
    expect(bodies).toBe(1);
  });

  test('a server error that quotes the word is not a connect timeout', () => {
    const quoted = Object.assign(new Error('invalid input syntax for type uuid: "CONNECT_TIMEOUT"'), { code: '22P02' });
    expect(isConnectTimeoutError(quoted)).toBe(false);
    expect(isConnectTimeoutError(connectTimeout())).toBe(true);
    expect(isConnectTimeoutError(new Error('write CONNECT_TIMEOUT db:5432'))).toBe(true);
    expect(isConnectTimeoutError({ message: 'wrapped', cause: connectTimeout() })).toBe(true);
    expect(isConnectTimeoutError(ended())).toBe(false);
  });
});

describe('the real driver', () => {
  // Accepts TCP, reads whatever arrives, never answers: the shape of a
  // connection that does not finish establishing inside connect_timeout.
  // A connection counts once its first bytes are not HTTP: a PTXP box's port
  // forwarder probes every new localhost listener with HTTP (User-Agent
  // ptxp-link-probe), and counting open() read 4 connections for 3 attempts.
  const received: Buffer[] = [];
  let accepted = 0;
  const server = Bun.listen<{ first: boolean }>({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open(s) { s.data = { first: true }; },
      data(s, d) {
        const b = Buffer.from(d);
        if (s.data.first) {
          s.data.first = false;
          if (/^[A-Z]+ \//.test(b.toString('latin1', 0, 8))) { s.end(); return; }
          accepted++;
        }
        received.push(b);
      },
    },
  });
  afterAll(() => server.stop(true));

  test('raises CONNECT_TIMEOUT without sending the statement, and the retry is bounded', async () => {
    const raw = postgres(`postgres://u:p@127.0.0.1:${server.port}/db`, { max: 1, connect_timeout: 1, ssl: false });
    const sql: any = withReadOnlyRetry(raw);
    const t0 = Date.now();
    const e = await rejection(sql`UPDATE never_sent SET n = 1`);
    const took = Date.now() - t0;
    await raw.end({ timeout: 0 }).catch(() => {});

    expect(e.code).toBe('CONNECT_TIMEOUT');
    expect(isConnectTimeoutError(e)).toBe(true);
    // One fresh connection per attempt, and no more.
    expect(accepted).toBe(CONNECT_ATTEMPTS);
    expect(connectTimeoutRetryStats.retries).toBe(CONNECT_ATTEMPTS - 1);
    // Only startup traffic arrived: the statement never left the client.
    expect(Buffer.concat(received).toString('latin1')).not.toContain('never_sent');
    // Three 1 s timeouts plus at most 2 x 500 ms of backoff.
    expect(took).toBeLessThan(CONNECT_ATTEMPTS * 1000 + 1000 + 1500);
  }, 15_000);
});
