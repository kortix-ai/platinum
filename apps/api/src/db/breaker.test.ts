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

  test('classification', () => {
    expect(isConnectionError({ code: 'CONNECT_TIMEOUT' })).toBe(true);
    expect(isConnectionError({ code: '08006' })).toBe(true);
    expect(isConnectionError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isConnectionError({ code: '23505' })).toBe(false);
    expect(isConnectionError({ code: '42501' })).toBe(false);   // permission denied
  });
});
