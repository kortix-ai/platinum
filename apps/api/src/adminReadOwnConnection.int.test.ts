// THE ADMIN PANEL'S CACHED AGGREGATES RUN ON A CONNECTION OF THEIR OWN.
//
// Prod 2026-11-04 22:28-22:44, with the panel open: capacity.json's 24-hour
// creation histogram refreshed every ~2.5 min on a request-pool connection,
// 5-6.5 s each time in IO/AioIoCompletion. postgres.js puts new statements on
// a busy connection once the pool is full, so request statements queued behind
// it until the 5 s hedge, and 51 GET /v1/sandboxes/:id took 5.03-5.2 s.
//
// Here the table an aggregate reads is locked so it cannot finish, and the
// test asks Postgres which client every waiting aggregate came from. The
// panel's live reads (hosts, the warm-pool count) stay on the request pool.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { adminRoute } from './api/admin';
import { _resetAnalyticsCache } from './analyticsCache';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin_read_conn', apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(4); });
afterAll(async () => { await pg?.end(); });

const ADMIN = `platinum-cp-admin-${process.pid}`;

/** Every statement of this process waiting on a lock whose text holds one of `markers`. */
async function waiters(markers: readonly string[]): Promise<Array<{ application_name: string; query: string }>> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const rows = await pg!`SELECT application_name, query FROM pg_stat_activity
                            WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                              AND application_name LIKE ${`%-${process.pid}`}` as any[];
    const hits = rows.filter((r) => markers.some((m) => String(r.query).includes(m)));
    if (hits.length) return hits;
    await Bun.sleep(25);
  }
  return [];
}

// The aggregates each route reads through the analytics cache, by a piece of
// their text (pg_stat_activity keeps only the first 1 KB).
const CASES = [
  // states, rejections and the hourly histogram share the one admin
  // connection: whichever reached it first waits on the lock, the rest queue
  // behind it there. On the request pool all three would wait side by side.
  { route: '/capacity.json', table: 'sandboxes', markers: ['GROUP BY state', "date_trunc('hour', created_at)"] },
  { route: '/top-orgs.json', table: 'sandboxes', markers: ['WITH sandbox_activity AS'] },
  { route: '/capacity-plan.json', table: 'capacity_samples', markers: ['FROM capacity_samples'] },
] as const;

for (const { route, table, markers } of CASES) {
  dbTest(`${route}: its cached aggregate waits on the admin read client, not on a request connection`, async () => {
    _resetAnalyticsCache();
    let res: Promise<unknown> | null = null;
    await pg!.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      res = Promise.resolve(app.request(`/a${route}`)).catch(() => null);
      const hits = await waiters(markers);
      expect(hits.length, `${route}'s aggregate never reached the lock`).toBeGreaterThan(0);
      expect(hits.map((h) => h.application_name)).toEqual(hits.map(() => ADMIN));
    });
    await res;
  }, 30_000);
}
