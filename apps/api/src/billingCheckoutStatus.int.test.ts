// GET /v1/billing/checkout-session/:id AGAINST THE REAL LEDGER.
//
// The ledger read stopped at 7 days, so a purchase older than that read
// 'processing' for good, and each poll of it could file a billing.grant_delayed
// audit row for a grant that was there. Whether a row is found is the SQL's to
// decide, so this runs on Postgres; only the payment provider is a stand-in.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

const DAY = 86_400;
let retrieves = 0;
const real = await import('./stripe');
mock.module('./stripe', () => ({
  ...real,
  getStripe: () => ({ checkout: { sessions: { retrieve: async (id: string) => {
    retrieves++;
    const created = Math.floor(Date.now() / 1000) - 8 * DAY;
    return { id, status: 'complete', payment_status: 'paid', created, metadata: { org_id: org }, payment_intent: { id: 'pi_x', created } };
  } } } }),
}));
const { billingRoute } = await import('./api/billing');

const RUN = `${process.pid}_${Date.now().toString(36)}`;
let pg: ReturnType<typeof postgres>;
let org = '', other = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'owner', userId: 'usr_checkout_status' }); await next(); });
app.route('/', billingRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg, { id: `org_cks_a_${RUN}` });
  other = await makeOrg(pg, { id: `org_cks_b_${RUN}` });
  await makeCreditAccount(pg, org, 0);
  await makeCreditAccount(pg, other, 0);
});
afterAll(async () => {
  if (!DB_READY) return;
  await cleanupOrg(pg, org);
  await cleanupOrg(pg, other);
  await pg.end();
});

async function ledgerRow(orgId: string, session: string, type: string, days: number) {
  await pg`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description, idempotency_key, actor_type, metadata, created_at)
    VALUES (${`cl_${session}_${type}`}, ${orgId}, 25000000, 25000000, ${type}, 'Credit purchase', ${`k_${session}_${type}`}, 'stripe',
            ${pg.json({ checkout_session: session })}, now() - make_interval(days => ${days}))`;
}
const delayed = async (session: string) =>
  (await pg`SELECT 1 FROM audit_events WHERE action = 'billing.grant_delayed' AND resource_id = ${session}`).length;

dbTest('a purchase granted 8 days ago reads granted, asks the provider nothing and files no delay', async () => {
  const id = `cs_test_old${RUN}`;
  await ledgerRow(org, id, 'purchase', 8);
  const r = await app.request(`/checkout-session/${id}`);
  expect(await r.json()).toMatchObject({ state: 'granted', amount_usd: 25 });
  expect([retrieves, await delayed(id)]).toEqual([0, 0]);
});

dbTest('another org\'s grant, or a row that is not a purchase, does not make a session granted', async () => {
  const id = `cs_test_foreign${RUN}`;
  await ledgerRow(other, id, 'purchase', 8);
  await ledgerRow(org, id, 'refund', 8);
  const r = await app.request(`/checkout-session/${id}`);
  expect(await r.json()).toEqual({ state: 'processing' });
  expect(await delayed(id)).toBe(1);   // a paid session with no grant is still reported
});
