// GET /v1/billing/usage DOES NOT WAIT ON A REQUEST CONNECTION.
//
// Prod 2026-11-06 15:23:46: a usage read was 6.8 s into IO on a request
// connection, a sandbox read queued behind it waited for the 5 s hedge, and
// GET /v1/sandboxes/:id took 5,031 ms (usageReadDb.ts).
//
// billing_events is locked so the read cannot finish, and the test asks Postgres
// which client the waiting statement came from, for all three shapes of the route.
import { expect, afterAll, beforeAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { billingRoute } from './api/billing';

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(4); });
afterAll(async () => { await pg?.end({ timeout: 5 }); });

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_usage_read_client', role: 'owner', userId: 'usr_usage_read_client' });
  await next();
});
app.route('/', billingRoute);

for (const path of ['/usage', '/usage?series=day', '/usage?group=sandbox']) {
  dbTest(`${path} waits on the usage read client, not on a request connection`, async () => {
    let answer: Response | Promise<Response> | null = null;
    await pg!.begin(async (tx) => {
      await tx.unsafe('LOCK TABLE billing_events IN ACCESS EXCLUSIVE MODE');
      answer = app.request(path);
      const until = Date.now() + 10_000;
      let rows: any[] = [];
      while (Date.now() < until) {
        // No text filter: the statement's text is cut off before the table's name. This database only:
        // pg_stat_activity lists every database on the server, and the other integration files run beside
        // this one in their own cloned slots. 2026-11-23 (Dev host roll 45089405590): a "postgres.js"
        // session waiting on a lock in another file's database was counted, and two of these cases failed.
        rows = await pg!`SELECT application_name FROM pg_stat_activity
                          WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                            AND datname = current_database()`;
        if (rows.length) break;
        await Bun.sleep(25);
      }
      expect(rows.length, 'no usage read reached the lock').toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.application_name))).toEqual(new Set([`platinum-cp-usage-${process.pid}`]));
    });
    expect((await answer!).status).toBe(200);
  }, 30_000);
}
