import { expect, test } from 'bun:test';
import { ReportQueue } from './chunkReportQueue';

const refs = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ sha: `${prefix}${i}` }));

test('a queue writes at most `writers` batches at once, turn about between orgs, and holds what it has not written', async () => {
  let running = 0, peak = 0;
  const wrote: Array<[string, number]> = [];
  const q = new ReportQueue<{ sha: string }>({
    max: 1_000, writers: 2, batch: 4, tries: 3, dropped: () => {},
    write: async (org, batch) => {
      peak = Math.max(peak, ++running);
      await Bun.sleep(2);
      running--;
      wrote.push([org, batch.length]);
      return true;
    },
  });
  expect(q.add('a', 'u1', refs('a', 40))).toEqual({ accepted: 40, duplicate: 0, rejected: 0 });
  expect(q.add('b', 'u2', refs('b', 2))).toEqual({ accepted: 2, duplicate: 0, rejected: 0 });
  expect(q.ref('a', 'a0')?.sha).toBe('a0');
  expect(q.add('a', 'u3', refs('a', 1)).duplicate).toBe(1); // the first report of a chunk wins
  expect(await q.drained()).toBe(true);
  expect(q.depth()).toBe(0);
  expect(q.ref('a', 'a0')).toBeUndefined();
  expect(peak).toBeLessThanOrEqual(2);
  expect(wrote.filter(([o]) => o === 'a').reduce((s, [, n]) => s + n, 0)).toBe(40);
  expect(wrote.some(([o]) => o === 'b')).toBe(true);
  // The small org is not left behind the large org's backlog.
  expect(wrote.findIndex(([o]) => o === 'b')).toBeLessThan(5); // two writers: the two batches in flight, and at most one more
});

test('a chunk past the bound is rejected, and one whose write keeps failing is given up on, counted', async () => {
  let dropped = 0;
  let fail = true;
  const q = new ReportQueue<{ sha: string }>({
    max: 3, writers: 1, batch: 2, tries: 2, dropped: (n) => { dropped += n; },
    write: async () => !fail,
  });
  expect(q.add('o', 'u', refs('x', 5))).toEqual({ accepted: 3, duplicate: 0, rejected: 2 });
  expect(await q.drained()).toBe(true);
  expect(dropped).toBe(3); // every chunk failed its two writes
  fail = false;
  expect(q.add('o', 'u', refs('y', 2)).accepted).toBe(2);
  expect(await q.drained()).toBe(true);
  expect(dropped).toBe(3);
});
