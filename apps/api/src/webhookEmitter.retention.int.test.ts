// Finished webhook deliveries are deleted after DELIVERY_RETENTION_DAYS; one
// that still has an attempt coming never is, however old.
//
// Run: `bun test src/webhookEmitter.retention.int.test.ts`
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { encodeTime, ulid } from 'ulid';
import type { AuthCtx } from './auth';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { DELIVERY_PRUNE_BATCH, DELIVERY_RETENTION_DAYS, pruneWebhookDeliveries } from './webhookEmitter';
import { webhooksRoute } from './api/webhooks';

let pg: ReturnType<typeof postgres>;
let org = '';
const hook = `wh_ret_${process.pid}_${Date.now().toString(36)}`;
const OLD = DELIVERY_RETENTION_DAYS + 1;

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: org, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/webhooks', webhooksRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg);
  await pg`INSERT INTO webhooks (id, org_id, url, events) VALUES (${hook}, ${org}, 'https://example.com/hook', '["*"]'::jsonb)`;
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook}`;
  await pg`DELETE FROM webhooks WHERE id = ${hook}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

/** A delivery made `days` ago, its id minted then as deliverToHook mints it. */
async function row(days: number, status: string, o: { idDays?: number; nextRetryAt?: Date } = {}): Promise<string> {
  const id = `whd_${ulid(Date.now() - (o.idDays ?? days) * 86_400_000)}`;
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, next_retry_at, created_at)
           VALUES (${id}, ${hook}, ${org}, 'ping', '{}'::jsonb, ${status}, ${o.nextRetryAt ?? null}, now() - make_interval(days => ${days}))`;
  return id;
}

/** `n` old finished deliveries, ids in time order. */
async function backlog(n: number): Promise<void> {
  const prefix = `whd_${encodeTime(Date.now() - OLD * 86_400_000, 10)}`;
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, created_at)
           SELECT ${prefix} || lpad(g::text, 16, '0'), ${hook}, ${org}, 'ping', '{}'::jsonb, 'success', now() - make_interval(days => ${OLD})
             FROM generate_series(1, ${n}::int) g`;
}

const left = async () => (await pg`SELECT id FROM webhook_deliveries WHERE webhook_id = ${hook}`).map((r) => r.id as string).sort();

dbTest('old finished deliveries go; recent ones stay, also under an id that sorts early', async () => {
  await row(OLD, 'success');
  await row(OLD, 'dead_letter');
  const kept = [
    await row(DELIVERY_RETENTION_DAYS - 1, 'success'),
    await row(DELIVERY_RETENTION_DAYS - 1, 'dead_letter'),
    await row(0, 'success'),
    await row(0, 'success', { idDays: 400 }),
  ];
  await pruneWebhookDeliveries();
  expect(await left()).toEqual(kept.sort());
});

dbTest('an old delivery with an attempt still coming stays, one a user retried by hand too', async () => {
  const byHand = await row(OLD, 'dead_letter');
  const res = await app.request(`/v1/webhooks/${hook}/deliveries/${byHand}/retry`, { method: 'POST' });
  expect(res.status).toBe(200);
  const kept = [
    byHand,
    await row(OLD, 'pending'),
    await row(OLD, 'failed', { nextRetryAt: new Date(Date.now() + 3_600_000) }),
    await row(OLD, 'failed', { nextRetryAt: new Date(Date.now() - 3_600_000) }),
  ];
  await pruneWebhookDeliveries();
  expect(await left()).toEqual(kept.sort());
});

dbTest('a run takes batch after batch, and stops after one when its budget is spent', async () => {
  const n = DELIVERY_PRUNE_BATCH * 2 + 234;
  await backlog(n);
  await pruneWebhookDeliveries(0);
  expect((await left()).length).toBe(n - DELIVERY_PRUNE_BATCH);
  await pruneWebhookDeliveries();
  expect(await left()).toEqual([]);
}, 30_000);

dbTest('a manual retry in flight is neither waited for nor deleted', async () => {
  const id = await row(OLD, 'dead_letter');
  const other = await row(OLD, 'success');
  await pg.begin(async (tx) => {
    await tx`UPDATE webhook_deliveries SET status = 'failed', next_retry_at = now() WHERE id = ${id}`;
    await pruneWebhookDeliveries();   // returns while the row is locked
    expect((await tx`SELECT id FROM webhook_deliveries WHERE id = ${other}`).length).toBe(0);
  });
  await pruneWebhookDeliveries();
  expect(await left()).toEqual([id]);
});

dbTest('two control planes pruning at once delete each row once', async () => {
  const n = DELIVERY_PRUNE_BATCH * 4;
  await backlog(n);
  const gone = await Promise.all([pruneWebhookDeliveries(), pruneWebhookDeliveries()]);
  // A run whose batch met the other's locks can stop short; the next one takes the rest.
  const rest = await pruneWebhookDeliveries();
  expect(gone[0] + gone[1] + rest).toBe(n);
  expect(await left()).toEqual([]);
}, 30_000);
