// A burst of refund webhooks must not wedge the connection pool.
//
// Each refund turn holds a pooled connection for its advisory lock and then asks
// the pool for more. Unbounded, a burst as large as the pool (8 by default) took
// every connection for the locks and then waited for one more forever: no refund
// finished, and nothing else on the pool could run either.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/refunds.pool.int.test.ts

import { expect, mock } from 'bun:test';
import { dbTest } from './test/integration';

mock.module('./stripe', () => ({
  getStripe: () => ({
    refunds: {
      // Slow enough that every handler is in flight at once, and 'failed' so the
      // turn goes on to query the pool while still holding its lock connection.
      retrieve: async (id: string) => { await Bun.sleep(100); return { id, status: 'failed' }; },
    },
  }),
}));

const { handleRefund } = await import('./refunds');
const { sql: pg } = await import('./db/client');
const { requestPoolMax } = await import('./db/poolSize');

dbTest('a burst of refunds as large as the pool completes, and the pool stays usable', async () => {
  const n = Math.max(8, requestPoolMax());
  const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let completed = 0;
  const all = Promise.all(Array.from({ length: n }, (_, i) =>
    handleRefund({ id: `evt_pool_${tag}_${i}`, type: 'refund.updated', data: { object: { id: `re_pool_${tag}_${i}` } } })
      .then(() => { completed++; })));
  // An unrelated query issued mid-burst must still be served.
  await Bun.sleep(150);
  const probe = await Promise.race([
    pg`select 1 as ok`.then(() => 'ok'),
    Bun.sleep(5_000).then(() => 'starved'),
  ]);
  const done = await Promise.race([all.then(() => 'done'), Bun.sleep(15_000).then(() => 'wedged')]);
  expect(probe).toBe('ok');
  expect(done).toBe('done');
  expect(completed).toBe(n);
}, 30_000);
