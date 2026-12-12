// A retry cycle claims at most 5 due deliveries per org, against real Postgres.
//
// The claim ranks each org's due rows in a subquery and locks on the level
// around it (Postgres refuses FOR UPDATE beside a window function). This runs
// that statement: an org with 8 due rows gets its 5 oldest delivered and the
// other 3 left due and unleased for the next cycle, another org's one row is
// delivered in the same cycle, and two cycles racing never deliver a row twice.
//
// Run: `bun test src/webhookEmitter.fairclaim.int.test.ts`
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: loopback receiver
process.env.PT_SECRETS_KEY = '7a'.repeat(32);
const emitter = await import('./webhookEmitter');
const { encrypt } = await import('./secrets');

let pg: ReturnType<typeof postgres>;
let busy = '';
let quiet = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const busyHook = `wh_fair_busy_${tag}`;
const quietHook = `wh_fair_quiet_${tag}`;
const siblingHook = `wh_fair_sibling_${tag}`;
const delivered = new Map<string, number>();
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const id = req.headers.get('x-pt-delivery-id') ?? '';
    delivered.set(id, (delivered.get(id) ?? 0) + 1);
    await Bun.sleep(50);
    return new Response('ok');
  },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  busy = await makeOrg(pg);
  quiet = await makeOrg(pg);
  for (const [id, org] of [[busyHook, busy], [quietHook, quiet], [siblingHook, busy]] as const) {
    await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
             VALUES (${id}, ${org}, ${`http://127.0.0.1:${receiver.port}/hook`}, ${pg.json(encrypt('fair-claim-test-secret-01'))}, '["*"]'::jsonb)`;
  }
});

afterAll(async () => {
  receiver.stop(true);
  if (!pg) return;
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id IN (${busyHook}, ${quietHook}, ${siblingHook})`;
  await pg`DELETE FROM webhooks WHERE id IN (${busyHook}, ${quietHook}, ${siblingHook})`;
  await cleanupOrg(pg, busy);
  await cleanupOrg(pg, quiet);
  await pg.end();
});

/** A failed delivery due `agoS` seconds ago. */
async function due(id: string, hook: string, org: string, agoS: number) {
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload, status, attempt, next_retry_at)
           VALUES (${id}, ${hook}, ${org}, 'ping', '{}'::jsonb, 'failed', 1, now() - make_interval(secs => ${agoS}))`;
}

dbTest('one cycle: an org gets its 5 oldest due rows, another org its row, the rest wait unleased', async () => {
  delivered.clear();
  // The busy org's rows are all older than the quiet org's one.
  const busyIds = Array.from({ length: 8 }, (_, i) => `whd_fair_b${i}_${tag}`);
  for (const [i, id] of busyIds.entries()) await due(id, busyHook, busy, 600 - i);
  const quietId = `whd_fair_q_${tag}`;
  await due(quietId, quietHook, quiet, 1);

  await emitter.__retryDueOnceForTests();

  const rows = await pg`SELECT id, status, attempt, next_retry_at <= now() AS due_now
                          FROM webhook_deliveries WHERE webhook_id IN (${busyHook}, ${quietHook}) ORDER BY id`;
  const by = new Map(rows.map((r) => [r.id as string, r]));
  expect(by.get(quietId)).toMatchObject({ status: 'success', attempt: 2 });
  // Oldest five of the busy org: delivered once each.
  for (const id of busyIds.slice(0, 5)) {
    expect(by.get(id)).toMatchObject({ status: 'success', attempt: 2 });
    expect(delivered.get(id)).toBe(1);
  }
  // The other three: untouched, still due, no lease written.
  for (const id of busyIds.slice(5)) {
    expect(by.get(id)).toMatchObject({ status: 'failed', attempt: 1, due_now: true });
    expect(delivered.has(id)).toBe(false);
  }

  // The next cycle takes them.
  await emitter.__retryDueOnceForTests();
  const after = await pg`SELECT status FROM webhook_deliveries WHERE id IN ${pg(busyIds.slice(5))}`;
  expect(after.map((r) => r.status)).toEqual(['success', 'success', 'success']);
}, 30_000);

dbTest('two cycles racing claim disjoint rows: none is delivered twice', async () => {
  delivered.clear();
  const ids = Array.from({ length: 4 }, (_, i) => `whd_fair_r${i}_${tag}`);
  for (const [i, id] of ids.entries()) await due(id, quietHook, quiet, 300 - i);
  await Promise.all([emitter.__retryDueOnceForTests(), emitter.__retryDueOnceForTests()]);
  // Whatever one cycle claimed the other skipped or found leased.
  for (const id of ids) expect(delivered.get(id) ?? 0).toBeLessThanOrEqual(1);
  // Anything the race left due is taken by the next cycle, still exactly once.
  await emitter.__retryDueOnceForTests();
  for (const id of ids) expect(delivered.get(id)).toBe(1);
  const rows = await pg`SELECT status FROM webhook_deliveries WHERE id IN ${pg(ids)}`;
  expect(rows.map((r) => r.status)).toEqual(['success', 'success', 'success', 'success']);
}, 30_000);

dbTest("a hook's backlog does not hold a sibling hook's retry in the same org", async () => {
  delivered.clear();
  // The busy hook has more due rows than the org's share, all older than the
  // sibling's one row: a manual retry sets next_retry_at = now(), so it is the
  // newest due row of the org. Oldest first across the org would hand all 5
  // slots to the busy hook every cycle until its backlog drained.
  const backlog = Array.from({ length: 12 }, (_, i) => `whd_fair_bl${i}_${tag}`);
  for (const [i, id] of backlog.entries()) await due(id, busyHook, busy, 900 - i);
  const retried = `whd_fair_sib_${tag}`;
  await due(retried, siblingHook, busy, 0);

  await emitter.__retryDueOnceForTests();

  expect(delivered.get(retried)).toBe(1);
  const [row] = await pg`SELECT status FROM webhook_deliveries WHERE id = ${retried}`;
  expect(row?.status).toBe('success');
  // The org's share is unchanged: 5 this cycle, the busy hook's oldest 4 among them.
  const took = backlog.filter((id) => delivered.has(id));
  expect(took).toEqual(backlog.slice(0, emitter.RETRY_PER_ORG_PER_CYCLE - 1));
  await pg`UPDATE webhook_deliveries SET status = 'success', next_retry_at = NULL WHERE id IN ${pg(backlog)}`;
}, 30_000);
