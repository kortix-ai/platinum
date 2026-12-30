// The breaker's contract: connection failures trip it, answers from a healthy
// database do not, an open circuit refuses without touching the client, and one
// trial call decides whether to close it again.
import { test, expect, describe } from 'bun:test';
import { withCircuitBreaker, isConnectionError } from './breaker';

/** A fake postgres.js client: tagged template + unsafe + begin, lazy thenables. */
function fakeClient(plan: Array<'ok' | 'conn' | 'sql'>) {
  let i = 0;
  const calls = { n: 0 };
  const next = () => {
    calls.n++;
    const outcome = plan[Math.min(i++, plan.length - 1)];
    return {
      then(onOk: any, onErr: any) {
        if (outcome === 'ok') return Promise.resolve('row').then(onOk, onErr);
        const e: any = new Error(outcome === 'conn' ? 'write CONNECT_TIMEOUT host:5432' : 'duplicate key');
        e.code = outcome === 'conn' ? 'CONNECT_TIMEOUT' : '23505';
        return Promise.reject(e).then(onOk, onErr);
      },
      values() { return this; },
    };
  };
  const fn: any = (..._a: any[]) => next();
  fn.unsafe = (..._a: any[]) => next();
  fn.begin = (..._a: any[]) => next();
  fn.options = { max: 4 };
  return { fn, calls };
}

describe('global database circuit breaker', () => {
  test('three consecutive connection failures open it; further calls are refused without a client call', async () => {
    const { fn, calls } = fakeClient(['conn']);
    const { client, state } = withCircuitBreaker(fn, 'global database');
    for (let i = 0; i < 3; i++) await (client as any).unsafe('select 1').catch(() => {});
    expect(calls.n).toBe(3);
    expect(state().open).toBe(true);

    const t0 = performance.now();
    const err = await (client as any).unsafe('select 1').catch((e: any) => e);
    expect(performance.now() - t0).toBeLessThan(50);   // no socket, no pool wait
    expect(calls.n).toBe(3);                            // the client was never called
    expect(err.code).toBe('CONNECT_TIMEOUT');           // callers' existing 503/skip paths still fire
    expect(err.ptBreakerOpen).toBe(true);
    expect(state().shortCircuited).toBe(1);
  });

  test('a constraint violation is an answer from a healthy database and never opens it', async () => {
    const { fn } = fakeClient(['sql']);
    const { client, state } = withCircuitBreaker(fn, 'global database');
    for (let i = 0; i < 5; i++) {
      const e = await (client as any).unsafe('insert ...').catch((x: any) => x);
      expect(e.code).toBe('23505');
    }
    expect(state().open).toBe(false);
    expect(state().consecutiveFailures).toBe(0);
  });

  test('after the cooldown one trial call closes it on success', async () => {
    const plan: Array<'ok' | 'conn'> = ['conn', 'conn', 'conn', 'ok'];
    const { fn, calls } = fakeClient(plan);
    const { client, state } = withCircuitBreaker(fn, 'global database');
    for (let i = 0; i < 3; i++) await (client as any).unsafe('select 1').catch(() => {});
    expect(state().open).toBe(true);
    // Fast-forward past the cooldown.
    const realNow = Date.now;
    Date.now = () => realNow() + 6_000;
    try {
      const v = await (client as any).unsafe('select 1');
      expect(v).toBe('row');
    } finally { Date.now = realNow; }
    expect(calls.n).toBe(4);
    expect(state().open).toBe(false);
    expect(state().consecutiveFailures).toBe(0);
  });

  test('tagged-template and begin() go through the same gate', async () => {
    const { fn, calls } = fakeClient(['conn']);
    const { client, state } = withCircuitBreaker(fn, 'global database');
    for (let i = 0; i < 3; i++) await (client as any)`select 1`.catch(() => {});
    expect(state().open).toBe(true);
    const before = calls.n;
    await (client as any).begin(async () => {}).catch(() => {});
    expect(calls.n).toBe(before);                        // refused, client untouched
  });

  test('a call that never answers is bounded by the deadline and counts as a failure', async () => {
    const prev = process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
    process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = '1000';
    // Re-import so the module picks up the shorter deadline.
    const mod = await import(`./breaker?deadline=${Date.now()}`);
    try {
      const hang: any = (..._a: any[]) => ({ then: (_ok: any, _err: any) => new Promise(() => {}) });
      hang.unsafe = hang;
      const { client, state } = mod.withCircuitBreaker(hang, 'global database');
      const t0 = performance.now();
      const e = await (client as any).unsafe('select 1').catch((x: any) => x);
      const took = performance.now() - t0;
      expect(took).toBeGreaterThan(900);
      expect(took).toBeLessThan(3000);
      expect(e.code).toBe('CONNECT_TIMEOUT');
      expect(e.ptCallTimeout).toBe(true);
      expect(state().consecutiveFailures).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
      else process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = prev;
    }
  });

  // Production's shape (db/client.ts makeClient): lazy, and every chainable method returns the query itself.
  function lazyClient() {
    let down = true;
    const calls = { sent: 0 };
    const query = () => {
      const q: any = {
        then(onOk: any, onErr: any) {
          calls.sent++;
          const e: any = new Error('write CONNECT_TIMEOUT host:5432');
          e.code = 'CONNECT_TIMEOUT';
          return (down ? Promise.reject(e) : Promise.resolve([[1]])).then(onOk, onErr);
        },
      };
      for (const m of ['values', 'raw', 'simple', 'execute']) q[m] = () => q;
      return q;
    };
    const fn: any = (first: any) => (Array.isArray(first?.raw) ? query() : { fragment: first });
    fn.unsafe = () => query();
    fn.begin = () => query();
    fn.options = { max: 4, parsers: {}, serializers: {} };
    return { fn, calls, recover: () => { down = false; } };
  }
  async function tripped() {
    const fake = lazyClient();
    const { client, state } = withCircuitBreaker(fake.fn, 'global database');
    for (let i = 0; i < 3; i++) await (client as any)`select 1`.catch(() => {});
    expect(state().open).toBe(true);
    return { ...fake, client: client as any, state };
  }
  /** Run `f` with the clock `ms` ahead. */
  async function later(ms: number, f: () => Promise<void>) {
    const realNow = Date.now;
    Date.now = () => realNow() + ms;
    try { await f(); } finally { Date.now = realNow; }
  }

  for (const [name, trial] of [
    ['unsafe().values(), every drizzle select', (c: any) => c.unsafe('select 1').values()],
    ['unsafe().values().execute(), inOrder', (c: any) => c.unsafe('select 1').values().execute()],
    ['unsafe().raw()', (c: any) => c.unsafe('select 1').raw()],
    ['begin()', (c: any) => c.begin(async () => {})],
  ] as const) {
    test(`the trial reports its outcome through ${name}, and the circuit closes`, async () => {
      const { client, state, recover } = await tripped();
      recover();
      await later(6_000, async () => {
        await trial(client);
        expect(state().open).toBe(false);
        expect(await client`select 1`).toEqual([[1]]);
        expect(state().shortCircuited).toBe(0);
      });
    });
  }

  test('a refused statement keeps the query methods: drizzle gets CONNECT_TIMEOUT, not a TypeError', async () => {
    const { client, calls } = await tripped();
    const sent = calls.sent;
    for (const q of [client.unsafe('select 1').values(), client.unsafe('select 1').values().execute(), client`select 1`.raw()]) {
      const e = await q.then(() => null, (x: any) => x);
      expect(e.code).toBe('CONNECT_TIMEOUT');
      expect(e.ptBreakerOpen).toBe(true);
    }
    expect(calls.sent).toBe(sent);
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const { pgTable, text } = await import('drizzle-orm/pg-core');
    const t = pgTable('t', { id: text('id') });
    const e: any = await drizzle(client).select().from(t).then(() => null, (x: any) => x);
    expect((e.cause ?? e).ptBreakerOpen).toBe(true);
  });

  test('a query that is built and never sent does not take the trial, nor does a fragment', async () => {
    const { client, state, recover } = await tripped();
    recover();
    await later(6_000, async () => {
      client.unsafe('select 1').values();
      expect(client('name')).toEqual({ fragment: 'name' });
      expect(await client`select 1`).toEqual([[1]]);
      expect(state().open).toBe(false);
    });
  });

  test('half-open, one call at a time gets through, and the state still reads open', async () => {
    const { client, state, calls, recover } = await tripped();
    recover();
    const sent = calls.sent;
    await later(6_000, async () => {
      const two = [client.unsafe('select 1').values(), client.unsafe('select 2').values()];
      expect(state().open).toBe(true);
      const [a, b] = await Promise.allSettled(two);
      expect(a!.status).toBe('fulfilled');
      expect((b as PromiseRejectedResult).reason.ptBreakerOpen).toBe(true);
      expect(calls.sent).toBe(sent + 1);
      expect(state().open).toBe(false);
    });
  });

  test('a trial whose outcome nobody reads expires, and the next call decides', async () => {
    const { client, state, recover } = await tripped();
    recover();
    await later(6_000, async () => {
      client.unsafe('select 1').execute();   // sent, never awaited
      const e = await client`select 1`.catch((x: any) => x);
      expect(e.ptBreakerOpen).toBe(true);
    });
    await later(6_000 + 21_000, async () => {
      expect(await client`select 1`).toEqual([[1]]);
      expect(state().open).toBe(false);
    });
  });

  test('the deadline covers a drizzle select too', async () => {
    const prev = process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
    process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = '1000';
    const mod = await import(`./breaker?valuesdeadline=${Date.now()}`);
    try {
      const q: any = { then: () => new Promise(() => {}), values: () => q };
      const hang: any = () => q;
      hang.unsafe = () => q;
      const { client, state } = mod.withCircuitBreaker(hang, 'global database');
      const e = await client.unsafe('select 1').values().then(() => null, (x: any) => x);
      expect(e.ptCallTimeout).toBe(true);
      expect(state().consecutiveFailures).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
      else process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = prev;
    }
  });

  test('a transaction body that hits our own refusal does not reopen the circuit', async () => {
    const { client, fn, state, recover } = await tripped();
    recover();
    fn.begin = (body: any) => body();
    await later(6_000, async () => {
      const e = await client.begin(async () => client`select 1`).catch((x: any) => x);
      expect(e.ptBreakerOpen).toBe(true);
      expect(state().reopenCount).toBe(0);
      expect(await client`select 1`).toEqual([[1]]);
      expect(state().open).toBe(false);
    });
  });

  // #5590 review: the deadline rejected the caller and left the call running, so a write
  // retried after a CONNECT_TIMEOUT inside withReadOnlyRetry ran after its caller had been told
  // to retry. The deadline now stops what was not sent and says what is known about the call.
  test('the deadline stops the call: not sent or a read is CONNECT_TIMEOUT, a sent write or transaction is DB_OUTCOME_UNKNOWN', async () => {
    const prev = process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
    process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = '1000';
    const mod = await import(`./breaker?cancel=${Date.now()}`);
    try {
      const cancels: string[] = [];
      const hanging = (name: string, sent: boolean) => ({
        then: (_ok: any, _err: any) => new Promise(() => {}),
        values() { return this; },
        cancel() { throw new Error('a retrying query is stopped through ptCancelUnsent, never cancel()'); },
        ptCancelUnsent() { cancels.push(name); },
        ptSent: () => sent,
      });
      const fn: any = (strings: any) => hanging(String(strings.raw[0]).trim(), true);
      fn.unsafe = (text: string, _p?: unknown, sent = text.includes('sent')) => hanging(text, sent);
      fn.begin = (_cb: unknown) => Object.assign(new Promise(() => {}), { ptCancelUnsent: () => cancels.push('tx'), ptSent: () => true });
      const { client, state } = mod.withCircuitBreaker(fn, 'global database');
      const fail = (p: PromiseLike<unknown>) => Promise.resolve(p).then(() => null, (e: any) => e);
      const [notSent, sentWrite, sentRead, tagged, tx] = await Promise.all([
        fail((client as any).unsafe('insert into t values (1) returning id').values()),
        fail((client as any).unsafe('insert into t values (2) -- sent returning id').values()),
        fail((client as any).unsafe('select id from t -- sent').values()),
        fail((client as any)`update t set x = 1`),
        fail((client as any).begin(async () => {})),
      ]);
      expect(notSent.code).toBe('CONNECT_TIMEOUT');
      expect(notSent.ptOutcomeUnknown).toBeUndefined();
      expect(sentRead.code).toBe('CONNECT_TIMEOUT');                 // a read: safe to send again
      for (const e of [sentWrite, tagged, tx]) {
        expect(e.code).toBe('DB_OUTCOME_UNKNOWN');
        expect(e.ptOutcomeUnknown).toBe(true);
        expect(e.ptCallTimeout).toBe(true);
        expect(String(e.message)).toContain('may have been applied');
      }
      expect(cancels.sort()).toEqual(['insert into t values (1) returning id', 'insert into t values (2) -- sent returning id',
        'select id from t -- sent', 'tx', 'update t set x = 1'].sort());
      expect(state().consecutiveFailures).toBe(5);                   // every deadline still counts for the breaker
      expect(state().open).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
      else process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = prev;
    }
  });

  test('a bare postgres.js query: the deadline cancels it only when no connection had taken it', async () => {
    const prev = process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
    process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = '1000';
    const mod = await import(`./breaker?bare=${Date.now()}`);
    try {
      const cancelled: string[] = [];
      const bare = (name: string, state: object | null) => ({
        state,
        then: (_ok: any, _err: any) => new Promise(() => {}),
        cancel() { cancelled.push(name); return Promise.resolve(); },
      });
      const fn: any = () => null;
      fn.unsafe = (text: string) => bare(text, text.startsWith('queued') ? null : { pid: 1, secret: 2 });
      const { client } = mod.withCircuitBreaker(fn, 'global database');
      const fail = (p: PromiseLike<unknown>) => Promise.resolve(p).then(() => null, (e: any) => e);
      const [queued, running] = await Promise.all([fail((client as any).unsafe('queued insert')), fail((client as any).unsafe('running insert'))]);
      expect(queued.code).toBe('CONNECT_TIMEOUT');
      expect(running.code).toBe('DB_OUTCOME_UNKNOWN');
      expect(cancelled).toEqual(['queued insert']);   // a sent statement is left to finish
    } finally {
      if (prev === undefined) delete process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS;
      else process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = prev;
    }
  });

  test('classification', () => {
    expect(isConnectionError({ code: 'CONNECT_TIMEOUT' })).toBe(true);
    expect(isConnectionError({ code: '08006' })).toBe(true);
    expect(isConnectionError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isConnectionError({ code: '23505' })).toBe(false);
    expect(isConnectionError({ code: '42501' })).toBe(false);   // permission denied
  });
});
