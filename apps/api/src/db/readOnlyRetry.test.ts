// Pins the driver-level read-only retry (incident 2026-08-11).
//
// These tests inject a fake postgres.js client, so they need no database. The
// fake reproduces the two properties of the real driver that make this hard:
// a query is LAZY (nothing runs until it is awaited) and SINGLE-SHOT (a Query
// cannot be re-executed), which is why the retry must rebuild per attempt.

import { test, expect, describe, beforeEach } from 'bun:test';
import { withReadOnlyRetry, readOnlyRetryStats , ATTEMPTS, DROP_ATTEMPTS, droppedReadRetryStats, isPureRead, hedgeStats, _setHedgeForTests, recycleSilent, silentStats, watchTransaction } from './readOnlyRetry';

/** A plan entry that answers `value` after `ms` (Infinity: never — a query on a silent connection). */
class Later { constructor(public ms: number, public value: unknown) {} }

/** SQLSTATE 25006 exactly as postgres.js surfaces it — verified against a real
 *  PostgreSQL 16: PostgresError, code is the STRING '25006', message from
 *  PreventCommandIfReadOnly. */
const roErr = (verb = 'UPDATE') =>
  Object.assign(new Error(`cannot execute ${verb} in a read-only transaction`), {
    code: '25006', severity: 'ERROR', routine: 'PreventCommandIfReadOnly',
  });

/**
 * Minimal stand-in for postgres.js. `plan` is consumed one entry per ATTEMPT:
 * an Error is thrown, anything else resolves. Records how many attempts ran.
 */
function fakeClient(plan: unknown[]) {
  const calls = { built: 0, executed: 0, begins: 0 };
  const makeQuery = () => {
    calls.built++;
    let mode: string[] = [];
    const q: any = {
      values() { mode.push('values'); return q; },
      raw() { mode.push('raw'); return q; },
      simple() { mode.push('simple'); return q; },
      describe() { mode.push('describe'); return q; },
      then(res: any, rej: any) {
        // LAZY: work happens here, not at construction.
        calls.executed++;
        const next = plan.shift();
        if (next instanceof Later) {
          return new Promise((r, j) => {
            if (Number.isFinite(next.ms)) setTimeout(() => (next.value instanceof Error ? j(next.value) : r({ value: next.value, mode })), next.ms);
          }).then(res, rej);
        }
        return next instanceof Error
          ? Promise.resolve().then(() => { throw next; }).then(res, rej)
          : Promise.resolve({ value: next, mode }).then(res, rej);
      },
    };
    return q;
  };
  const client: any = (strings: any, ..._a: any[]) =>
    strings && Array.isArray(strings.raw) ? makeQuery() : { fragment: strings };
  client.unsafe = () => makeQuery();
  // begin(fn) / begin(options, fn). An Error plan entry is BEGIN failing, before
  // the body; afterBody(err) is the session dying once the body has run, which
  // is where a real drop inside the body or inside COMMIT surfaces. The body
  // gets a callable client whose statements resolve and are recorded.
  const statements: string[] = [];
  const tx: any = (strings: any) => (statements.push(strings.raw.join('?')), Promise.resolve([]));
  tx.unsafe = (text: string) => (statements.push(text), Promise.resolve([]));
  client.begin = async (...a: any[]) => {
    calls.begins++;
    const next = plan.shift();
    if (next instanceof Error) throw next;
    const out = await a[a.length - 1](tx);
    if (next && (next as any).afterBody) throw (next as any).afterBody;
    return out;
  };
  (calls as any).statements = statements;
  client.options = { parsers: {}, serializers: {} };
  client.end = () => Promise.resolve();
  return { client, calls };
}

const wrap = (plan: unknown[]) => {
  const { client, calls } = fakeClient(plan);
  return { sql: withReadOnlyRetry(client) as any, calls };
};

/**
 * Await something that must reject, and hand back the error.
 *
 * NOT expect().rejects, which HANGS FOREVER here. bun 1.3.9's rejects matcher
 * cannot consume a lazy Promise subclass — one whose then() triggers the work.
 * That is exactly what postgres.js's own Query is, and it hangs identically on a
 * real `sql\`SELEC bad\`` with no wrapper involved, so this is a pre-existing
 * runner limitation rather than anything readOnlyRetry introduced. The explicit
 * "did not throw" arm keeps this as strong as the matcher it replaces: a passing
 * call fails the test rather than slipping through.
 */
async function rejection(p: PromiseLike<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a rejection, but the query resolved');
}

beforeEach(() => {
  readOnlyRetryStats.retries = 0;
  readOnlyRetryStats.recovered = 0;
  readOnlyRetryStats.exhausted = 0;
});

describe('retries a read-only backend', () => {
  test('a tagged-template write that fails once returns the value on retry', async () => {
    const { sql, calls } = wrap([roErr(), 'ok']);
    expect((await sql`UPDATE t SET n = 1`).value).toBe('ok');
    expect(calls.executed).toBe(2);
    // Rebuilt, not re-awaited: a postgres.js Query is single-shot.
    expect(calls.built).toBe(2);
  });

  test('drizzle path: unsafe() failing 3x still succeeds on the 4th', async () => {
    const { sql, calls } = wrap([roErr('INSERT'), roErr('INSERT'), roErr('INSERT'), 'ok']);
    expect((await sql.unsafe('INSERT INTO t VALUES (1)', [])).value).toBe('ok');
    expect(calls.executed).toBe(4); // fails 3x, succeeds on the 4th — independent of ATTEMPTS
  });

  test('the .values() chain drizzle uses is replayed onto each fresh attempt', async () => {
    // Regression guard: drizzle calls client.unsafe(q, p).values() for every
    // mapped select. If the retry rebuilt the query without replaying .values(),
    // rows would silently come back as objects instead of arrays.
    const { sql } = wrap([roErr(), 'ok']);
    expect((await sql.unsafe('UPDATE t SET n=1 RETURNING n', []).values()).mode).toEqual(['values']);
  });

  test('a transaction is retried as a whole', async () => {
    const { sql, calls } = wrap([roErr(), undefined]);
    let bodies = 0;
    const out = await sql.begin(async () => { bodies++; return 'committed'; });
    expect(out).toBe('committed');
    expect(calls.begins).toBe(2);
    expect(bodies).toBe(1); // first begin threw before the body ran
  });
});

describe('does NOT retry anything else', () => {
  test('a constraint violation surfaces immediately', async () => {
    const dup = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    const { sql, calls } = wrap([dup, 'ok']);
    expect((await rejection(sql`INSERT INTO t VALUES (1)`)).message).toContain('duplicate key');
    expect(calls.executed).toBe(1);
    expect(readOnlyRetryStats.retries).toBe(0);
  });

  test('a dropped connection surfaces immediately', async () => {
    const conn = Object.assign(new Error('CONNECTION_ENDED'), { code: 'CONNECTION_ENDED' });
    const { sql, calls } = wrap([conn, 'ok']);
    expect((await rejection(sql`UPDATE t SET n = 1`)).code).toBe('CONNECTION_ENDED');
    expect(calls.executed).toBe(1);
  });

  test('a bug that merely QUOTES the read-only phrase is not retried', async () => {
    // The anchor in dbErrors.isReadOnlyDbError exists for exactly this.
    const bug = Object.assign(
      new Error('invalid input syntax for type json: "cannot execute INSERT in a read-only transaction"'),
      { code: '22P02' },
    );
    const { sql, calls } = wrap([bug, 'ok']);
    expect((await rejection(sql`INSERT INTO t VALUES (1)`)).code).toBe('22P02');
    expect(calls.executed).toBe(1);
  });
});

describe('exhaustion fails loudly and differently', () => {
  test('after ATTEMPTS attempts it throws a message that redirects the operator', async () => {
    // Every attempt refused, sized to ATTEMPTS so raising the depth can never
    // silently turn this into a success case (it did, at 4 -> 8).
    const { sql, calls } = wrap([...Array(ATTEMPTS).fill(null).map(() => roErr()), 'ok']);
    const caught = await rejection(sql`UPDATE t SET n = 1`);
    expect(calls.executed).toBe(ATTEMPTS);

    // It must NOT read like the ordinary error — that wording sent us to
    // pg_stat_activity for 15 minutes while the pool was healthy.
    expect(caught.message).not.toBe('cannot execute UPDATE in a read-only transaction');
    expect(caught.message).toContain('EXHAUSTED after ' + ATTEMPTS + ' attempts');
    expect(caught.message).toContain('NOT CONNECTION SATURATION');
    expect(caught.message).toContain('pg_is_in_recovery');
    expect(caught.poolerReadOnlyExhausted).toBe(true);
    // Still classified as infrastructure so alert grouping is unchanged.
    expect(caught.code).toBe('25006');
    expect(caught.cause?.message).toBe('cannot execute UPDATE in a read-only transaction');
    expect(readOnlyRetryStats.exhausted).toBe(1);
  });

  test('it terminates — a whole-cluster failover cannot loop forever', async () => {
    const { sql, calls } = wrap(Array.from({ length: 50 }, () => roErr()));
    expect((await rejection(sql`UPDATE t SET n = 1`)).message).toContain('EXHAUSTED');
    expect(calls.executed).toBe(ATTEMPTS);
  });
});

describe('reads are not penalised', () => {
  test('a successful SELECT runs exactly once with no backoff', async () => {
    const { sql, calls } = wrap(['rows']);
    const t0 = performance.now();
    expect((await sql`SELECT 1`).value).toBe('rows');
    expect(calls.executed).toBe(1);
    expect(performance.now() - t0).toBeLessThan(20); // no sleep on the happy path
    expect(readOnlyRetryStats.retries).toBe(0);
  });

  test('a failing read is not retried, because reads never draw 25006', async () => {
    // Verified against a real PostgreSQL 16: with
    // default_transaction_read_only=on, SELECT still returns rows. So the retry
    // is scoped to writes BY THE ERROR, with no need to parse SQL for a verb.
    const boom = Object.assign(new Error('syntax error at or near "SELEC"'), { code: '42601' });
    const { sql, calls } = wrap([boom]);
    expect((await rejection(sql`SELEC 1`)).code).toBe('42601');
    expect(calls.executed).toBe(1);
  });
});

describe('the wrapper stays transparent', () => {
  test('sql() fragments (identifier/builder) are passed through, not wrapped', async () => {
    // sql('col') and sql({...}) are interpolated into a parent query and never
    // executed. Wrapping them would break every dynamic column list.
    const { sql } = wrap([]);
    expect(sql('some_column')).toEqual({ fragment: 'some_column' });
  });

  test('client properties still reach the real client', () => {
    // drizzle mutates client.options.parsers/serializers at construction; if the
    // proxy shadowed `options`, custom type handling would silently break.
    const { client } = fakeClient([]);
    const sql = withReadOnlyRetry(client as any) as any;
    sql.options.parsers['114'] = 'x';
    expect(client.options.parsers['114']).toBe('x');
    expect(typeof sql.end).toBe('function');
  });

  test('a property that is not part of the query surface does not execute anything', async () => {
    // Guard against an accidental console.log/inspection running a query.
    const { sql, calls } = wrap(['rows']);
    const q = sql`SELECT 1`;
    expect(q.somethingRandom).toBeUndefined();
    expect(calls.built).toBe(0);
    expect(calls.executed).toBe(0);
  });

  test('a wrapped query is a real Promise, like postgres.js Query itself', async () => {
    // Not cosmetic. Callers and libraries treat a query AS a promise; a bare
    // thenable survives `await` and then fails instanceof and Promise.all,
    // which would only show up somewhere nobody tested.
    const { sql } = wrap(['a', 'b']);
    const q = sql`SELECT 1`;
    expect(q instanceof Promise).toBe(true);
    const both = await Promise.all([q, sql`SELECT 2`]);
    expect(both.map((r: any) => r.value)).toEqual(['a', 'b']);
  });

  test('an un-awaited query executes nothing (no eager work, no stray rejection)', async () => {
    const { sql, calls } = wrap([roErr()]);
    sql`UPDATE t SET n = 1`; // deliberately not awaited
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.executed).toBe(0);
  });

  test('the statement label is rendered only when a message needs it', async () => {
    // The label (a whitespace-collapsed copy of the SQL) used to be built for
    // every statement before it ran: 2-4% of the control plane's JavaScript time
    // on the read path for text read only on a retry. String(args[0]) is the
    // render, so a text that counts its own toString() calls shows when it runs.
    let renders = 0;
    const text = { toString: () => { renders++; return 'SELECT   "id"\n  FROM "sandboxes"   WHERE "id" = $1'; } };

    const ok = wrap(['rows']);
    expect((await ok.sql.unsafe(text, ['sbx_1'])).value).toBe('rows');
    expect(renders, 'the happy path must not render the label').toBe(0);

    // A recovery still names the statement, collapsed to one line.
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => { warned.push(String(m)); };
    try {
      const once = wrap([roErr('SELECT'), 'rows']);
      expect((await once.sql.unsafe(text, ['sbx_1'])).value).toBe('rows');
    } finally { console.warn = warn; }
    expect(renders).toBeGreaterThan(0);
    expect(warned.join('\n')).toContain('SELECT "id" FROM "sandboxes" WHERE "id" = $1');

    // So does an exhaustion, in the error it throws.
    const error = console.error;
    console.error = () => {};
    try {
      const dead = wrap(Array.from({ length: ATTEMPTS }, () => roErr()));
      const caught = await rejection(dead.sql.unsafe(text, ['sbx_1']));
      expect(caught.message).toContain('Statement: SELECT "id" FROM "sandboxes" WHERE "id" = $1.');
    } finally { console.error = error; }
  });

  test('counters make the true misrouting rate visible', async () => {
    const a = wrap([roErr(), 'ok']);
    await a.sql`UPDATE t SET n = 1`;
    const b = wrap([roErr(), roErr(), 'ok']);
    await b.sql`UPDATE t SET n = 2`;
    expect(readOnlyRetryStats.retries).toBe(3);
    expect(readOnlyRetryStats.recovered).toBe(2);
    expect(readOnlyRetryStats.exhausted).toBe(0);
  });
});

// Prod 2026-10-18: PlanetScale closes or terminates sessions 10-20 times an hour
// on a healthy database, and every one under a read became a customer 503.
describe('a dropped connection under a pure read', () => {
  const closed = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_CLOSED' });
  const terminated = () => Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
  const quiet = async (f: () => any): Promise<any> => {
    const warn = console.warn; console.warn = () => {};
    try { return await f(); } finally { console.warn = warn; }
  };

  test('a drizzle select is answered by the next connection', async () => {
    const { sql, calls } = wrap([closed(), 'rows']);
    expect((await quiet(() => sql.unsafe('select "id" from "sandboxes" where "id" = $1', ['sbx_1']).values())).value).toBe('rows');
    expect(calls.executed).toBe(2);
    expect(droppedReadRetryStats.recovered).toBeGreaterThan(0);
  });

  test('a pure read on a socket reset by the peer (read ECONNRESET) is answered by the next connection', async () => {
    const reset = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -104, syscall: 'read' });
    const { sql, calls } = wrap([reset(), 'rows']);
    expect((await quiet(() => sql`SELECT * FROM volumes WHERE id = ${'kd-1'}`)).value).toBe('rows');
    expect(calls.executed).toBe(2);
    // A write is never re-run: the reset may have come after it committed.
    const w = wrap([reset(), 'ok']);
    expect((await rejection(w.sql`UPDATE volumes SET name = ${'x'} WHERE id = ${'kd-1'}`)).code).toBe('ECONNRESET');
    expect(w.calls.executed).toBe(1);
  });

  test('so is a tagged-template SELECT after an admin termination', async () => {
    const { sql, calls } = wrap([terminated(), 'rows']);
    expect((await quiet(() => sql`SELECT count(*) FROM sandboxes WHERE org_id = ${'org_1'}`)).value).toBe('rows');
    expect(calls.executed).toBe(2);
  });

  test('it gives up after DROP_ATTEMPTS and surfaces the original error (still a 503)', async () => {
    const { sql, calls } = wrap(Array.from({ length: DROP_ATTEMPTS + 1 }, () => closed()));
    expect((await rejection(sql.unsafe('select 1', []))).code).toBe('CONNECTION_CLOSED');
    expect(calls.executed).toBe(DROP_ATTEMPTS);
  });

  test('a write is never re-run — it may have committed', async () => {
    for (const text of ['update "sandboxes" set "state" = $1', 'insert into t values (1)', 'delete from t', 'with x as (update t set n = 1 returning n) select * from x']) {
      const { sql, calls } = wrap([closed(), 'ok']);
      expect((await rejection(sql.unsafe(text, []))).code).toBe('CONNECTION_CLOSED');
      expect(calls.executed).toBe(1);
    }
  });

  test('neither is a transaction that ran its body, which can die inside COMMIT', async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    let bodies = 0;
    const run = sql.begin(async (tx: any) => { bodies++; await tx.unsafe('update t set n = 1', []); return 'x'; });
    expect((await rejection(run)).code).toBe('CONNECTION_CLOSED');
    expect(calls.begins).toBe(1);
    expect(bodies).toBe(1);
  });

  test('reads with side effects are not pure', () => {
    expect(isPureRead('select "id" from "sandboxes" where "org_id" = $1')).toBe(true);
    expect(isPureRead('  SELECT 1')).toBe(true);
    for (const t of ['select * from t for update', 'select * from t for no key update skip locked', 'select * from t for share',
      "select nextval('s')", 'select pg_advisory_lock(1)', 'select pg_try_advisory_xact_lock(1)', "select pg_notify('c', 'x')",
      'select * into t2 from t', 'with x as (delete from t returning *) select * from x', 'update t set n = 1']) {
      expect(isPureRead(t)).toBe(false);
    }
  });

  test('a transaction whose BEGIN died never ran its body, so it is re-run', async () => {
    const { sql, calls } = wrap([closed(), undefined]);
    let bodies = 0;
    expect(await quiet(() => sql.begin(async () => { bodies++; return 'x'; }))).toBe('x');
    expect(calls.begins).toBe(2);
    expect(bodies).toBe(1);
  });
});

// Prod 2026-10-31: GET /v1/sandboxes?paginated=true reads its page and count in
// one drizzle read-only transaction, and every drop there was a customer 503.
describe('a dropped connection under a READ ONLY transaction', () => {
  const closed = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_CLOSED' });
  const quiet = async (f: () => any): Promise<any> => {
    const warn = console.warn; console.warn = () => {};
    try { return await f(); } finally { console.warn = warn; }
  };
  // Exactly what drizzle's setTransaction sends for { isolationLevel, accessMode }.
  const SET_RO = 'set transaction isolation level repeatable read read only';

  test("drizzle's read-only transaction is re-run as a whole", async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    let bodies = 0;
    const out = await quiet(() => sql.begin(async (tx: any) => {
      bodies++;
      await tx.unsafe(SET_RO, []);
      await tx.unsafe('select "id" from "sandboxes" where "org_id" = $1', ['org_1']);
      return 'page';
    }));
    expect(out).toBe('page');
    expect(calls.begins).toBe(2);
    expect(bodies).toBe(2);
    expect(droppedReadRetryStats.recovered).toBeGreaterThan(0);
  });

  test("so is one declared in begin()'s options", async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    expect(await quiet(() => sql.begin('isolation level repeatable read read only', async () => 'page'))).toBe('page');
    expect(calls.begins).toBe(2);
  });

  test('a read-only SET that is not the first statement does not count', async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    const run = sql.begin(async (tx: any) => {
      await tx.unsafe('update t set n = 1', []);
      await tx.unsafe('set transaction read only', []);
      return 'x';
    });
    expect((await rejection(run)).code).toBe('CONNECTION_CLOSED');
    expect(calls.begins).toBe(1);
  });

  test('a first statement that merely quotes "read only" does not count', async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    const run = sql.begin(async (tx: any) => { await tx.unsafe("insert into notes values ('read only')", []); return 'x'; });
    expect((await rejection(run)).code).toBe('CONNECTION_CLOSED');
    expect(calls.begins).toBe(1);
  });

  test('a read-write SET first does not count either', async () => {
    const { sql, calls } = wrap([{ afterBody: closed() }, undefined]);
    const run = sql.begin(async (tx: any) => { await tx.unsafe('set transaction isolation level serializable', []); return 'x'; });
    expect((await rejection(run)).code).toBe('CONNECTION_CLOSED');
    expect(calls.begins).toBe(1);
  });

  test('it gives up after DROP_ATTEMPTS', async () => {
    const { sql, calls } = wrap(Array.from({ length: DROP_ATTEMPTS + 1 }, () => ({ afterBody: closed() })));
    const run = sql.begin('read only', async () => 'x');
    expect((await rejection(run)).code).toBe('CONNECTION_CLOSED');
    expect(calls.begins).toBe(DROP_ATTEMPTS);
  });

  test('the watch passes statements through untouched', async () => {
    const { sql, calls } = wrap([undefined]);
    await sql.begin(async (tx: any) => { await tx.unsafe(SET_RO, []); await tx`select ${1}`; });
    expect((calls as any).statements).toEqual([SET_RO, 'select ?']);
  });

});

describe('a pure read stuck on a silent connection is re-sent once', () => {
  const quiet = async (f: () => any): Promise<any> => {
    const warn = console.warn; console.warn = () => {};
    try { return await f(); } finally { console.warn = warn; }
  };
  const settle = (p: Promise<any>, ms: number) => Promise.race([p.then((v) => ({ v }), (e) => ({ e })), Bun.sleep(ms).then(() => 'pending' as const)]);
  beforeEach(() => _setHedgeForTests({ ms: 30, maxInFlight: 4, perMinute: 30 }));

  test('the first send never answers: the re-sent read answers after the hedge delay', async () => {
    const { sql, calls } = wrap([new Later(Infinity, 'never'), 'rows']);
    const t0 = Date.now();
    const out = await quiet(() => sql`SELECT * FROM sandboxes WHERE id = ${'sbx_1'}`);
    expect(out.value).toBe('rows');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(calls.executed).toBe(2);
    expect([hedgeStats.fired, hedgeStats.won]).toEqual([1, 1]);
  });

  test('a read that answers in time is sent once', async () => {
    const { sql, calls } = wrap([new Later(5, 'fast')]);
    expect((await sql`SELECT 1`).value).toBe('fast');
    await Bun.sleep(60);
    expect(calls.executed).toBe(1);
    expect(hedgeStats.fired).toBe(0);
  });

  test('a write is never re-sent, however long it waits', async () => {
    const { sql, calls } = wrap([new Later(Infinity, 'never'), 'ok']);
    expect(await settle(sql`UPDATE sandboxes SET name = ${'x'} WHERE id = ${'sbx_1'}`, 150)).toBe('pending');
    expect(calls.executed).toBe(1);
    expect(hedgeStats.fired).toBe(0);
  });

  test('a locking read is not a pure read and is never re-sent', async () => {
    const { sql, calls } = wrap([new Later(Infinity, 'never'), 'ok']);
    expect(await settle(sql`SELECT * FROM sandboxes WHERE id = ${'sbx_1'} FOR UPDATE`, 150)).toBe('pending');
    expect(calls.executed).toBe(1);
  });

  test('the cap: past maxInFlight a stuck read waits as before', async () => {
    _setHedgeForTests({ ms: 30, maxInFlight: 1, perMinute: 30 });
    const a = wrap([new Later(Infinity, 'never'), new Later(Infinity, 'never too')]);
    const b = wrap([new Later(Infinity, 'never'), 'rows']);
    const pa = a.sql`SELECT 1`;
    const pb = b.sql`SELECT 2`;
    expect(await settle(pa, 80)).toBe('pending');      // a's hedge is the one in flight, and hangs too
    expect(await settle(pb, 80)).toBe('pending');      // b was not allowed one
    expect([hedgeStats.fired, hedgeStats.skipped]).toEqual([1, 1]);
    expect(b.calls.executed).toBe(1);
  });

  test('the first send fails after the hedge started: the re-sent read still answers', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    // attempt 1: fails at 60 ms (DROP retry would re-run it too), the hedge (attempt 2) answers at 40 ms.
    const { sql } = wrap([new Later(60, reset), new Later(10, 'rows'), 'later']);
    expect((await quiet(() => sql`SELECT 3`)).value).toBe('rows');
  });

  test('both sends fail: the caller sees the error, nothing hangs', async () => {
    const dup = Object.assign(new Error('relation "nope" does not exist'), { code: '42P01' });
    const { sql } = wrap([new Later(50, dup), new Later(10, dup)]);
    const r = await settle(sql`SELECT * FROM nope`, 500);
    expect(r).not.toBe('pending');
    expect((r as any).e.code).toBe('42P01');
  });
});

describe('a hedge that wins ends the first send\'s connection when the server says it is not working', () => {
  const quiet = async (f: () => any): Promise<any> => {
    const warn = console.warn; console.warn = () => {};
    try { return await f(); } finally { console.warn = warn; }
  };
  beforeEach(() => _setHedgeForTests({ ms: 30, maxInFlight: 4, perMinute: 30, checkMs: 60 }));

  /** A postgres.js connection as the patch exposes it: lastData and destroySilent(). */
  const conn = (lastData = 0) => ({ lastData, destroyed: 0, destroySilent() { this.destroyed++; return true; } });
  /** The raw client the check runs on: answers pg_stat_activity with `rows` after `ms` (Infinity: never). */
  const checker = (rows: unknown, ms = 1) => {
    const asked: unknown[][] = [];
    return {
      asked,
      unsafe: (_text: string, params: unknown[]) => {
        asked.push(params);
        return new Promise((r) => { if (Number.isFinite(ms)) setTimeout(() => r(rows), ms); });
      },
    };
  };
  const stuck = (c: any, pid = 4242) => ({ ptConnection: c, state: { pid } });

  test('idle on the server, nothing received since the send: the socket is ended', async () => {
    const c = conn(0); const db = checker([{ state: 'idle' }]);
    await quiet(() => recycleSilent(db, stuck(c), performance.now()));
    expect(db.asked).toEqual([[4242]]);
    expect(c.destroyed).toBe(1);
    expect(silentStats.recycled).toBe(1);
  });

  test('gone from the server: ended', async () => {
    const c = conn(0);
    await quiet(() => recycleSilent(checker([]), stuck(c), performance.now()));
    expect(c.destroyed).toBe(1);
  });

  test('active on the server: the left-alone line names what it waits on and runs', async () => {
    const c = conn(0);
    const lines: string[] = [];
    const warn = console.warn; console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      await recycleSilent(checker([{ state: 'active', wait_event_type: 'Lock', wait_event: 'transactionid', ms: 7210, q: 'UPDATE sandboxes SET state = $1 WHERE id = $2' }]), stuck(c), performance.now());
    } finally { console.warn = warn; }
    expect(c.destroyed).toBe(0);
    expect(lines.join('\n')).toContain('the server reports it active, waiting on Lock/transactionid, 7210ms into: UPDATE sandboxes SET state = $1 WHERE id = $2');
  });

  test('active on the server but waiting on Client/ClientRead: our statement never arrived whole, the socket is ended', async () => {
    // Prod 2026-11-11 17:52:44: backend 1924472 `active` / ClientRead on an UPDATE volume_commits, its socket quiet
    // for 117 s, was left alone, and 87 GETs queued behind it answered after 40-227 s.
    const c = conn(0);
    const lines: string[] = [];
    const warn = console.warn; console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      await recycleSilent(checker([{ state: 'active', wait_event_type: 'Client', wait_event: 'ClientRead', ms: 1437,
        q: 'update "volume_commits" set "meta_flushed" = $1 where "volume_commits"."id" = $2' }]), stuck(c), performance.now());
    } finally { console.warn = warn; }
    expect(c.destroyed).toBe(1);
    expect(silentStats.recycled).toBe(1);
    expect(silentStats.busy).toBe(0);
    expect(lines.join('\n')).toContain('active on the server waiting for the rest of its statement (Client/ClientRead, 1437ms into: update "volume_commits"');
  });

  test('idle in transaction while a statement of it waits here: the statement or its reply was lost, the socket is ended', async () => {
    // Prod 2026-11-11 18:49-18:51: backend 1935292 idle in transaction for 265 s, holding a write, blocking a request.
    for (const state of ['idle in transaction', 'idle in transaction (aborted)']) {
      const c = conn(0);
      await quiet(() => recycleSilent(checker([{ state }]), stuck(c), performance.now()));
      expect(c.destroyed).toBe(1);
    }
    expect(silentStats.recycled).toBe(2);
  });

  test('active and waiting on anything else (a lock, ClientWrite): still a statement at work, left alone', async () => {
    for (const [type, ev] of [['Lock', 'transactionid'], ['Client', 'ClientWrite'], ['IO', 'DataFileRead']]) {
      const c = conn(0);
      await quiet(() => recycleSilent(checker([{ state: 'active', wait_event_type: type, wait_event: ev }]), stuck(c), performance.now()));
      expect(c.destroyed).toBe(0);
    }
    expect(silentStats.busy).toBe(3);
  });

  test('active on the server (a slow statement ahead): left alone', async () => {
    const c = conn(0);
    await recycleSilent(checker([{ state: 'active' }]), stuck(c), performance.now());
    expect(c.destroyed).toBe(0);
    expect(silentStats.busy).toBe(1);
  });

  test('a socket still receiving: not silent, the server is not even asked', async () => {
    const c = conn(performance.now()); const db = checker([{ state: 'idle' }]);
    const ticking = setInterval(() => { c.lastData = performance.now(); }, 5);
    await quiet(() => recycleSilent(db, stuck(c), performance.now()));
    clearInterval(ticking);
    expect(db.asked).toEqual([]);
    expect(c.destroyed).toBe(0);
    expect(silentStats.answered).toBe(1);
  });

  test('a byte just after the send, then silence: the prod case, the socket is ended', async () => {
    const since = performance.now() - 40;
    const c = conn(performance.now());   // a reply of what was pipelined ahead arrived after the send
    const db = checker([{ state: 'idle' }]);
    await quiet(() => recycleSilent(db, stuck(c), since));
    expect(db.asked).toEqual([[4242]]);
    expect(c.destroyed).toBe(1);
  });

  test('the first send answers while the socket is watched: left alone', async () => {
    const c = conn(0); const db = checker([{ state: 'idle' }]);
    await quiet(() => recycleSilent(db, stuck(c), performance.now(), () => false));
    expect(db.asked).toEqual([]);
    expect(c.destroyed).toBe(0);
  });

  test('a byte arrives while the server is asked: left alone', async () => {
    const since = performance.now();
    const c = conn(0);
    // The byte lands inside the check, just before the server answers. A separate 10 ms timer against a 30 ms
    // answer left 20 ms of quiet against the 30 ms window, and a CI runner 10 ms late read it as silent
    // (main a0d347a89, run 42657288305: destroyed 1).
    const db = { asked: [] as unknown[][], unsafe: (_text: string, params: unknown[]) => {
      db.asked.push(params);
      return new Promise((r) => setTimeout(() => { c.lastData = performance.now(); r([{ state: 'idle' }]); }, 10));
    } };
    await recycleSilent(db, stuck(c), since);
    expect(c.destroyed).toBe(0);
    expect(silentStats.answered).toBe(1);
  });

  test('the server does not answer the check in time: inconclusive, left alone', async () => {
    const c = conn(0);
    await recycleSilent(checker([{ state: 'idle' }], Infinity), stuck(c), performance.now());
    expect(c.destroyed).toBe(0);
    expect(silentStats.inconclusive).toBe(1);
  });

  test('a statement that never reached a connection, or an unpatched driver: nothing to do', async () => {
    const db = checker([{ state: 'idle' }]);
    await recycleSilent(db, {}, performance.now());
    await recycleSilent(db, { ptConnection: {}, state: { pid: 1 } }, performance.now());
    expect(db.asked).toEqual([]);
  });

  test('two stuck statements on one connection: one check, one end', async () => {
    const c = conn(0); const db = checker([{ state: 'idle' }], 20);
    await quiet(() => Promise.all([recycleSilent(db, stuck(c), performance.now()), recycleSilent(db, stuck(c), performance.now())]));
    expect(db.asked.length).toBe(1);
    expect(c.destroyed).toBe(1);
  });

  test('through the wrapper: the hedge answers, then the first send\'s connection is checked and ended', async () => {
    const c = conn(0);
    let n = 0;
    const asked: unknown[][] = [];
    const query = (answer: () => Promise<unknown>, extra: object = {}) => {
      const q: any = { ...extra, values: () => q, then: (res: any, rej: any) => answer().then(res, rej) };
      return q;
    };
    const client: any = () => { throw new Error('tagged templates are not used here'); };
    client.unsafe = (text: string, params: unknown[]) => {
      if (/pg_stat_activity/.test(text)) { asked.push(params); return query(() => Promise.resolve([{ state: 'idle' }])); }
      return ++n === 1
        ? query(() => new Promise(() => {}), { ptConnection: c, state: { pid: 77 } })   // on the silent connection
        : query(() => Promise.resolve('rows'));
    };
    const sql: any = withReadOnlyRetry(client);
    expect(await quiet(() => sql.unsafe('SELECT * FROM sandboxes WHERE id = $1', ['sbx_1']))).toBe('rows');
    await quiet(() => Bun.sleep(20));
    expect(asked).toEqual([[77]]);
    expect(c.destroyed).toBe(1);
    expect([hedgeStats.won, silentStats.recycled]).toEqual([1, 1]);
  });
});

describe('a transaction statement with no answer gets the silent check; one that answers does not', () => {
  beforeEach(() => _setHedgeForTests({ ms: 30, maxInFlight: 4, perMinute: 30, checkMs: 60 }));

  /** A postgres.js Query stand-in: settles when told, .values() returns itself. */
  const query = () => {
    let ok!: (v: any) => void; let err!: (e: any) => void;
    const settled = new Promise((a, b) => { ok = a; err = b; });
    const q: any = {
      ptConnection: { lastData: 0 }, state: { pid: 4242 },
      then: (a: any, b: any) => settled.then(a, b),
      values() { return q; },
    };
    return { q, ok, err };
  };
  /** A transaction client: tagged template and unsafe() both hand out `next()`. */
  const txOf = (next: () => any) => {
    const tx: any = (strings: TemplateStringsArray, ..._v: unknown[]) => next();
    tx.unsafe = (_text: string, _p?: unknown[]) => next();
    return tx;
  };

  test('unanswered past HEDGE_MS: recycle is asked about that very statement, and told it is still unanswered', async () => {
    const { q } = query();
    const asked: Array<{ q: any; unanswered: boolean }> = [];
    const tx = watchTransaction(txOf(() => q), (sq, _since, unanswered) => asked.push({ q: sq, unanswered: unanswered() }));
    void tx.unsafe('update volume_commits set meta_flushed = $1 where id = $2', [true, 'vc_1']).values().then(() => {});
    await Bun.sleep(80);
    expect(asked).toEqual([{ q, unanswered: true }]);
  });

  test('answered in time: no check', async () => {
    const { q, ok } = query();
    let asked = 0;
    const tx = watchTransaction(txOf(() => q), () => { asked++; });
    const r = tx`select 1`.then((v: any) => v);
    ok([{ n: 1 }]);
    expect(await r).toEqual([{ n: 1 }]);
    await Bun.sleep(80);
    expect(asked).toBe(0);
  });

  test('a failed statement settles it too, and the error reaches the caller unchanged', async () => {
    const { q, err } = query();
    let asked = 0;
    const tx = watchTransaction(txOf(() => q), () => { asked++; });
    const boom = Object.assign(new Error('duplicate key'), { code: '23505' });
    const r = tx.unsafe('insert into t values ($1)', [1]).then(() => 'no', (e: any) => e);
    err(boom);
    expect(await r).toBe(boom);
    await Bun.sleep(80);
    expect(asked).toBe(0);
  });

  test('never awaited: never armed', async () => {
    const { q } = query();
    let asked = 0;
    const tx = watchTransaction(txOf(() => q), () => { asked++; });
    tx.unsafe('select 1');
    await Bun.sleep(80);
    expect(asked).toBe(0);
  });

  test('end to end with recycleSilent: idle in transaction on the server -> the socket is ended', async () => {
    const { q } = query();
    let destroyed = 0;
    q.ptConnection = { lastData: 0, destroySilent() { destroyed++; return true; } };
    const db = { unsafe: () => Promise.resolve([{ state: 'idle in transaction' }]) };
    const warn = console.warn; console.warn = () => {};
    try {
      const tx = watchTransaction(txOf(() => q), (sq, since, unanswered) => { void recycleSilent(db, sq, since, unanswered); });
      void tx.unsafe('select 1').then(() => {});
      await Bun.sleep(150);
    } finally { console.warn = warn; }
    expect(destroyed).toBe(1);
  });
});
