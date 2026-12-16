// The public status page's API probe measures the REQUEST pool, the pool a user's statement waits for, although it
// runs in the status sampler, a leader loop outside any request. With the default background lane on
// (db.background_pool, Production since 2026-12-09) its SELECT 1 went to the background lane and waited behind
// leader-loop statements: prod 2026-12-10 01:26 and 06:42 and 2026-12-14 11:40 each turned the public day yellow that
// way, while user creates were written and claimed by their hosts in 0.1-0.3 s. Driven against the real clients:
// every background-lane connection is held by a sleeping statement sent from outside any request, as a busy leader
// loop holds them, and the probe must not wait for any of them.
import { afterAll, expect } from 'bun:test';
import { dbTest } from './test/integration';
import { sql, syncBackgroundPool } from './db/client';
import { BACKGROUND_DB_MAX } from './db/poolSize';
import { API_SLOW_MS, computeComponents, type StatusDiag } from './status';

afterAll(() => { syncBackgroundPool(false); });

dbTest('the API probe is answered by the request pool while every background-lane connection is busy', async () => {
  syncBackgroundPool(true);
  // Outside any request, so each goes to the background lane: two per connection, so whichever busy connection a
  // statement is queued behind stays busy for about 3 s.
  const held = Promise.all(Array.from({ length: BACKGROUND_DB_MAX * 2 }, () => sql`SELECT pg_sleep(1.5)`));
  await Bun.sleep(300);
  const diag: StatusDiag = {};
  const components = await computeComponents(diag);
  await held;
  expect(diag.apiMs!).toBeLessThan(API_SLOW_MS);
  expect(diag.apiRecheckMs).toBeUndefined();
  expect(components.find((c) => c.key === 'api')!.status).toBe('operational');
}, 30_000);
