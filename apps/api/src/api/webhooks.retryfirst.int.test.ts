// A manual delivery retry is served by the next retry cycle, not behind its
// org's backlog of automatic retries.
//
// POST /v1/webhooks/:id/deliveries/:did/retry only re-arms the row (status
// failed, attempt 0, next_retry_at now()); the retry loop delivers it. The loop
// takes at most 5 due rows per org per 30 s cycle, oldest next_retry_at first,
// and at most 100 in all, again oldest first. A re-armed row is the NEWEST due
// row of its org, so it waited behind every older one: on the release lane
// (2026-12-07) one org had 951 failed deliveries to a dead endpoint, and the
// giga check's manual retry was not delivered within 90 s for 6 hours. A
// customer who fixes their endpoint and presses retry waited the same way.
//
// `attempt = 0` does not mark a manual retry: a first failure and an orphan
// re-arm are attempt 0 too. The route's ' [manual retry]' error_message tag
// does: only the route writes it, and every outcome of the claimed attempt
// rewrites error_message. Everything here goes through the real route and the
// real claim against Postgres.
//
// Run: `bun test src/api/webhooks.retryfirst.int.test.ts`
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: loopback receiver
process.env.PT_SECRETS_KEY = '6b'.repeat(32);
const emitter = await import('../webhookEmitter');
const { webhooksRoute } = await import('./webhooks');
const { encrypt } = await import('../secrets');

let pg: ReturnType<typeof postgres>;
let busy = '';
let quiet = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const busyHook = `wh_rf_busy_${tag}`;
const quietHook = `wh_rf_quiet_${tag}`;
const hooks = [busyHook, quietHook];
const delivered = new Map<string, number>();
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const id = req.headers.get('x-pt-delivery-id') ?? '';
    delivered.set(id, (delivered.get(id) ?? 0) + 1);
    await Bun.sleep(20);
    return new Response('ok');
  },
});

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: busy, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/webhooks', webhooksRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  busy = await makeOrg(pg);
  quiet = await makeOrg(pg);
  for (const [id, org] of [[busyHook, busy], [quietHook, quiet]] as const) {
    await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
             VALUES (${id}, ${org}, ${`http://127.0.0.1:${receiver.port}/hook`}, ${pg.json(encrypt('retry-first-test-secret-01'))}, '["*"]'::jsonb)`;
  }
});

beforeEach(async () => {
  delivered.clear();
  if (pg) await pg`DELETE FROM webhook_deliveries WHERE webhook_id IN ${pg(hooks)}`;
});

afterAll(async () => {
  receiver.stop(true);
  if (!pg) return;
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id IN ${pg(hooks)}`;
  await pg`DELETE FROM webhooks WHERE id IN ${pg(hooks)}`;
  await cleanupOrg(pg, busy);
  await cleanupOrg(pg, quiet);
  await pg.end();
});

/** An automatic retry, due `agoS` seconds ago. `orgId` may name an org with no other rows. */
async function due(id: string, hook: string, orgId: string, agoS: number, attempt: number) {
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, attempt, error_message, next_retry_at)
           VALUES (${id}, ${hook}, ${orgId}, 'ping', '{}'::jsonb, 'failed', ${attempt}, 'HTTP 503',
                   now() - make_interval(secs => ${agoS}))`;
}

/** A dead letter the customer now retries by hand, through the route. */
async function retryByHand(id: string, orgId: string): Promise<void> {
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, attempt, error_message, created_at, finished_at)
           VALUES (${id}, ${busyHook}, ${orgId}, 'ping', '{}'::jsonb, 'dead_letter', 5, 'HTTP 503',
                   now() - interval '1 day', now() - interval '12 hours')`;
  const res = await app.request(`/v1/webhooks/${busyHook}/deliveries/${id}/retry`, { method: 'POST' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id, status: 'failed' });
}

const rowsOf = async (ids: string[]) => new Map((await pg`
  SELECT id, status, attempt, error_message, next_retry_at <= now() AS due_now
    FROM webhook_deliveries WHERE id IN ${pg(ids)}`).map((r) => [r.id as string, r]));

dbTest('one cycle delivers the manual retry ahead of its org\'s 30 older due rows; the org still gets 5, another org its rows', async () => {
  // The backlog: 30 rows due for 10 to 9.5 minutes. Some are attempt 0 (first
  // failures, never retried yet), so attempt 0 alone would not pick the manual one.
  const backlog = Array.from({ length: 30 }, (_, i) => `whd_rf_b${String(i).padStart(2, '0')}_${tag}`);
  for (const [i, id] of backlog.entries()) await due(id, busyHook, busy, 600 - i, i % 4);
  const quietIds = [`whd_rf_q0_${tag}`, `whd_rf_q1_${tag}`];
  for (const [i, id] of quietIds.entries()) await due(id, quietHook, quiet, 2 - i, 1);
  const manual = `whd_rf_manual_${tag}`;
  await retryByHand(manual, busy);

  await emitter.__retryDueOnceForTests();

  const by = await rowsOf([manual, ...backlog, ...quietIds]);
  // The manual retry: delivered once, success, its tag cleared with the outcome.
  expect(delivered.get(manual)).toBe(1);
  expect(by.get(manual)).toMatchObject({ status: 'success', attempt: 1, error_message: null });
  // Fair share: the org got 5 in this cycle, the manual one plus its 4 oldest.
  const busyServed = [manual, ...backlog].filter((id) => delivered.has(id));
  expect(busyServed.length).toBe(emitter.RETRY_PER_ORG_PER_CYCLE);
  for (const id of backlog.slice(0, 4)) expect(by.get(id)?.status).toBe('success');
  // The other 26 are untouched: still due, unleased, attempt unchanged.
  for (const [i, id] of backlog.entries()) {
    if (i < 4) continue;
    expect(delivered.has(id)).toBe(false);
    expect(by.get(id)).toMatchObject({ status: 'failed', attempt: i % 4, due_now: true });
  }
  // The other org is served in the same cycle.
  for (const id of quietIds) {
    expect(delivered.get(id)).toBe(1);
    expect(by.get(id)?.status).toBe('success');
  }
}, 30_000);

dbTest('when the cycle cap bites, the manual retry is still claimed ahead of other orgs\' older rows', async () => {
  // 24 orgs with 6 due rows each, all older than the manual retry: 120 rows
  // pass the per-org share of 5, the cycle takes 100.
  const fillerOrgs = Array.from({ length: 24 }, (_, o) => `org_rf_f${String(o).padStart(2, '0')}_${tag}`);
  const filler: Array<{ id: string; org: string }> = [];
  for (const [o, org] of fillerOrgs.entries()) {
    for (let i = 0; i < 6; i++) {
      const id = `whd_rf_f${String(o).padStart(2, '0')}_${i}_${tag}`;
      filler.push({ id, org });
      await due(id, quietHook, org, 900 - o * 6 - i, 1);
    }
  }
  const manual = `whd_rf_cap_${tag}`;
  await retryByHand(manual, busy);

  await emitter.__retryDueOnceForTests();

  expect(delivered.get(manual)).toBe(1);
  expect((await rowsOf([manual])).get(manual)).toMatchObject({ status: 'success', attempt: 1 });
  // The cap and the per-org share both hold.
  expect(delivered.size).toBe(emitter.RETRY_CYCLE_MAX);
  for (const org of fillerOrgs) {
    expect(filler.filter((f) => f.org === org && delivered.has(f.id)).length).toBeLessThanOrEqual(emitter.RETRY_PER_ORG_PER_CYCLE);
  }
  // Every filler row the cycle skipped is still due and unleased for the next one.
  const skipped = filler.filter((f) => !delivered.has(f.id)).map((f) => f.id);
  expect(skipped.length).toBe(filler.length - (emitter.RETRY_CYCLE_MAX - 1));
  for (const r of (await rowsOf(skipped)).values()) expect(r).toMatchObject({ status: 'failed', due_now: true });
}, 30_000);
