// A delivery's outcome is written only by the attempt that still owns the row.
//
// Every outcome write in webhookEmitter.ts was `UPDATE … WHERE id = $1`. Two
// attempts can be in flight for one row: a first fire slower than the 2-minute
// orphan re-arm (the retry loop then delivers it too), or a retry whose 60 s
// claim lease ran out mid-request (another claimer takes it). Whichever finished
// LAST won, so a late failure could overwrite a success already recorded —
// re-queuing a delivery the receiver had acted on — and `attempt` could go
// backwards. The outcome now moves the row only from the state, attempt and
// lease its own attempt claimed (webhookDeliveryState.ts).
//
// Each test plays the OTHER attempt from inside the receiver, while this
// attempt's request is still open, then has the receiver fail this one.
//
// Run: `bun test src/webhookEmitter.fence.int.test.ts`
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: loopback receiver
process.env.PT_SECRETS_KEY = '7a'.repeat(32);
const emitter = await import('./webhookEmitter');
const { encrypt } = await import('./secrets');

let pg: ReturnType<typeof postgres>;
let org = '';
const hook = `wh_fence_${process.pid}_${Date.now().toString(36)}`;
/** Runs while the request is open, as the other attempt. */
let meanwhile: ((deliveryId: string) => Promise<void>) | null = null;
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const id = req.headers.get('x-pt-delivery-id') ?? '';
    if (meanwhile) await meanwhile(id);
    return new Response('try later', { status: 503 });
  },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg);
  await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
           VALUES (${hook}, ${org}, ${`http://127.0.0.1:${receiver.port}/hook`}, ${pg.json(encrypt('fence-test-secret-0000001'))}, '["*"]'::jsonb)`;
});

afterAll(async () => {
  receiver.stop(true);
  if (!pg) return;
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook}`;
  await pg`DELETE FROM webhooks WHERE id = ${hook}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

const rowOf = async (id: string) =>
  (await pg`SELECT status, attempt, next_retry_at FROM webhook_deliveries WHERE id = ${id}`)[0];

dbTest('a slow FIRST attempt does not overwrite the success its re-armed retry recorded', async () => {
  const [sub] = await pg`SELECT * FROM webhooks WHERE id = ${hook}`;
  meanwhile = async (id) => {
    // The orphan re-arm flipped it to failed, and a retry delivered it.
    await pg`UPDATE webhook_deliveries SET status = 'success', attempt = 1, next_retry_at = NULL, finished_at = now()
              WHERE id = ${id}`;
  };
  const id = await emitter.deliverToHook(sub, org, 'ping', { n: 1 });
  meanwhile = null;
  expect(await rowOf(id!)).toMatchObject({ status: 'success', attempt: 1, next_retry_at: null });
}, 30_000);

dbTest('a retry whose lease was taken over does not overwrite the new owner\'s outcome', async () => {
  const id = `whd_fence_${Date.now().toString(36)}`;
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, attempt, next_retry_at)
           VALUES (${id}, ${hook}, ${org}, 'ping', '{}'::jsonb, 'failed', 2, now())`;
  meanwhile = async (dlv) => {
    if (dlv !== id) return;
    // This attempt's lease ran out; another claimer took the row and succeeded.
    await pg`UPDATE webhook_deliveries SET status = 'success', attempt = 3, next_retry_at = NULL, finished_at = now()
              WHERE id = ${id}`;
  };
  await emitter.__retryDueOnceForTests();
  meanwhile = null;
  expect(await rowOf(id)).toMatchObject({ status: 'success', attempt: 3, next_retry_at: null });
}, 30_000);

dbTest('a retry that still owns its row records its failure (the control)', async () => {
  const id = `whd_fence_ok_${Date.now().toString(36)}`;
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, attempt, next_retry_at)
           VALUES (${id}, ${hook}, ${org}, 'ping', '{}'::jsonb, 'failed', 2, now())`;
  await emitter.__retryDueOnceForTests();
  const r = await rowOf(id);
  expect(r).toMatchObject({ status: 'failed', attempt: 3 });
  expect(new Date(r.next_retry_at).getTime()).toBeGreaterThan(Date.now() + 60_000);   // the real backoff, not the lease
}, 30_000);
