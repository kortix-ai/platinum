import { describe, expect, test } from 'bun:test';
import { fulfilled, KeyedBatcher } from './gateBatch';

/** A run whose batches answer only when the test releases them. */
function gated<O>(answer: (key: string, items: number[]) => Array<PromiseSettledResult<O>>) {
  const calls: Array<{ key: string; items: number[]; release: () => void }> = [];
  const run = (key: string, items: number[]) => new Promise<Array<PromiseSettledResult<O>>>((resolve) => {
    calls.push({ key, items, release: () => resolve(answer(key, items)) });
  });
  return { calls, run };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('KeyedBatcher', () => {
  test('a lone item goes out at once, alone', async () => {
    const g = gated((_k, items) => fulfilled(items.map((i) => i * 10)));
    const b = new KeyedBatcher(g.run, 32, 2);
    const p = b.submit('org', 1);
    expect(g.calls.map((c) => c.items)).toEqual([[1]]);
    g.calls[0]!.release();
    expect(await p).toBe(10);
  });

  test('items behind the batches in flight go out together, in order, when one returns', async () => {
    const g = gated((_k, items) => fulfilled(items.map((i) => i * 10)));
    const b = new KeyedBatcher(g.run, 32, 2);
    const ps = Array.from({ length: 7 }, (_, i) => b.submit('org', i));
    // Two in flight (one item each), five queued behind them.
    expect(g.calls.map((c) => c.items)).toEqual([[0], [1]]);
    g.calls[0]!.release();
    await tick();
    expect(g.calls.map((c) => c.items)).toEqual([[0], [1], [2, 3, 4, 5, 6]]);
    g.calls[1]!.release(); g.calls[2]!.release();
    expect(await Promise.all(ps)).toEqual([0, 10, 20, 30, 40, 50, 60]);
    expect(b.counters()).toEqual({ batches: 3, items: 7, largest: 5 });
  });

  test('a batch carries at most max items; the rest wait for the next', async () => {
    const g = gated((_k, items) => fulfilled(items));
    const b = new KeyedBatcher(g.run, 3, 1);
    const ps = Array.from({ length: 8 }, (_, i) => b.submit('org', i));
    for (let n = 0; n < 4; n++) { g.calls[n]!.release(); await tick(); }
    expect(await Promise.all(ps)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(g.calls.map((c) => c.items)).toEqual([[0], [1, 2, 3], [4, 5, 6], [7]]);
  });

  test('keys batch apart: one org never waits behind another', () => {
    const g = gated((_k, items) => fulfilled(items));
    const b = new KeyedBatcher(g.run, 32, 1);
    void b.submit('a', 1); void b.submit('a', 2); void b.submit('b', 3);
    expect(g.calls.map((c) => [c.key, c.items])).toEqual([['a', [1]], ['b', [3]]]);
  });

  test('each item settles with its own result; a run that throws rejects its whole batch and the queue moves on', async () => {
    let fail = true;
    const b = new KeyedBatcher<number, number>(async (_k, items) => {
      if (fail) { fail = false; throw new Error('batch lost'); }
      return items.map((i) => (i === 2 ? { status: 'rejected', reason: new Error('two') } : { status: 'fulfilled', value: i }));
    }, 32, 1);
    const [a, x, y, z] = await Promise.allSettled([b.submit('k', 0), b.submit('k', 1), b.submit('k', 2), b.submit('k', 3)]);
    expect(a.status === 'rejected' && String(a.reason)).toContain('batch lost');
    expect(x).toEqual({ status: 'fulfilled', value: 1 });
    expect(y.status === 'rejected' && String(y.reason)).toContain('two');
    expect(z).toEqual({ status: 'fulfilled', value: 3 });
  });

  test('a run that answers the wrong number of results rejects the batch', async () => {
    const g = gated<number>(() => fulfilled([1]));
    const b = new KeyedBatcher(g.run, 32, 1);
    const all = Promise.allSettled([b.submit('k', 0), b.submit('k', 1), b.submit('k', 2)]);
    g.calls[0]!.release();
    await tick();
    g.calls[1]!.release();
    const [first, x, y] = await all;
    expect(first).toEqual({ status: 'fulfilled', value: 1 });
    for (const r of [x, y]) expect(r.status === 'rejected' && String(r.reason)).toContain('answered 1 results for 2 items');
  });
});
