// Inference is billed like every other meter once an org is enforced: the
// exact µ$ debited once from credits, accrued into the period the org and
// member spend limits read, visible to the admin P&L — and a served response
// that never reported usage (an aborted stream) is still billed, once.
// Driven end to end: the real route, a fake upstream, the real ledger.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { K, setConfig, resetConfig, loadConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from '../test/factories';
import { inferenceRoute } from './inference';
import { adminRoute } from './admin';
import { inferenceMetrics } from './adminInference';
import { _resetAnalyticsCache } from '../analyticsCache';
import { rebuildInference, rebuildUsage, HOUR_MS } from '../adminRollups';
import { db } from '../db/client';

// The P&L and the Inference panel read the hourly rollups (adminRollups.ts), which
// the region leader rebuilds every 5 minutes. Rebuild the current hours as the tick
// would. `+ 1000`: ts has microseconds, Date.now() milliseconds.
async function rollUp() {
  const from = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS, to = Date.now() + 1000;
  await rebuildUsage(db, from, to);
  await rebuildInference(db, from, to);
}
import { monthStartMs, orgPeriodSpendMicros } from '../spendLimits';
import { userPeriodSpendMicros } from '../userSpendLimits';

let pg: ReturnType<typeof postgres> | null = null;
let upstream: ReturnType<typeof Bun.serve> | null = null;
let ORG = '';
let snapshot: any[] = [];
const USER = 'usr_inference_billing';
// Usage the fake upstream reports: 1000 prompt (400 cached) + 200 completion.
const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } };
// deepseek-v4.1-flash at µ$/1M 300_000 / 6_000 / 1_200_000, rounded per row
// (chargeMicros): round(600×0.3) + round(400×0.006) + round(200×1.2) = 180 + 2 + 240.
const MICROS = 422;
let mode: 'ok' | 'no-usage-hang' = 'ok';

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: ORG, userId: USER, role: 'org' }); await next(); })
  .route('/v1/inference', inferenceRoute);
const admin = new Hono()
  .use('*', async (c: any, next: any) => { c.set('auth', { role: 'admin', userId: 'usr_admin_test' }); await next(); })
  .route('/internal/admin', adminRoute);

const chat = (body: Record<string, unknown>, signal?: AbortSignal) => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' }, signal,
  body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'x'.repeat(400) }], ...body }),
});
const balance = async () => Number((await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${ORG}`)[0]?.balance_micros ?? 0);
const until = async (cond: () => Promise<boolean>) => { for (let i = 0; i < 80 && !(await cond()); i++) await Bun.sleep(50); };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 1_000_000);
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.ORG_OVERRIDES}, ${pg.json({ [ORG]: { inference: true } } as any)}, 'inference.billing', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  // Enforced and accruing: debits move credits, accruals feed the spend limits.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'inference.billing');
  await setConfig(K.BILLING_ENFORCED, true, 'inference.billing');
  await loadConfig();
  upstream = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any;
    if (!body.stream) return Response.json({ id: 'x', model: body.model, choices: [{ message: { content: 'hello there' } }], usage });
    if (mode === 'no-usage-hang') {
      // Streams 40 chars of output, then holds the connection: no usage chunk ever.
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'y'.repeat(40) } }] })}\n\n`));
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response([
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'hi' } }] })}\n\n`,
      `data: ${JSON.stringify({ model: body.model, choices: [], usage })}\n\n`, 'data: [DONE]\n\n'].join(''),
    { headers: { 'content-type': 'text/event-stream' } });
  } });
  process.env.PT_INFERENCE_MORPH_URL = `http://127.0.0.1:${upstream.port}`;
  process.env.PT_INFERENCE_MORPH_API_KEY = 'morph-key';
});

afterAll(async () => {
  upstream?.stop(true);
  delete process.env.PT_INFERENCE_MORPH_URL;
  delete process.env.PT_INFERENCE_MORPH_API_KEY;
  if (!pg) return;
  await resetConfig(K.BILLING_ENFORCED, 'inference.billing').catch(() => {});
  await resetConfig(K.BILLING_WRITE_MODE, 'inference.billing').catch(() => {});
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('an enforced org is debited the exact µ$ of a request, once, and the period spend the limits read moves by it', async () => {
  const before = await balance();
  const orgSpendBefore = await orgPeriodSpendMicros(ORG, monthStartMs());
  const userSpendBefore = await userPeriodSpendMicros(ORG, USER, monthStartMs());
  const res = await chat({});
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).usage.cost).toBeCloseTo((600 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1e6, 12);
  await until(async () => (await balance()) !== before);
  expect(before - (await balance())).toBe(MICROS);
  const ledger = await pg!`SELECT amount_micros::bigint AS a, metadata FROM credit_ledger
                            WHERE org_id = ${ORG} AND type = 'usage' AND idempotency_key LIKE 'inference:%'`;
  expect(ledger.map((r: any) => Number(r.a))).toEqual([-MICROS]);
  expect(ledger[0].metadata).toMatchObject({ model: 'deepseek-v4.1-flash', upstream: 'morph', inputTokens: 600, cachedInputTokens: 400, outputTokens: 200 });
  expect((await orgPeriodSpendMicros(ORG, monthStartMs())) - orgSpendBefore).toBe(MICROS);
  expect((await userPeriodSpendMicros(ORG, USER, monthStartMs())) - userSpendBefore).toBe(MICROS);
});

dbTest('a streamed request is debited the same µ$ as a non-streamed one', async () => {
  const before = await balance();
  const res = await chat({ stream: true });
  await res.text();
  await until(async () => (await balance()) !== before);
  expect(before - (await balance())).toBe(MICROS);
});

dbTest('a stream the caller aborts before any usage arrived is still billed once, from an estimate', async () => {
  mode = 'no-usage-hang';
  try {
    const before = await balance();
    const ctl = new AbortController();
    const res = await chat({ stream: true }, ctl.signal);
    const reader = res.body!.getReader();
    await reader.read();               // the 40 chars of output
    await reader.cancel();             // the caller goes away; upstream never sent usage
    ctl.abort();
    await until(async () => (await balance()) !== before);
    const rows = await pg!`SELECT amount_micros::bigint AS a, metadata FROM credit_ledger
                            WHERE org_id = ${ORG} AND type = 'usage' AND idempotency_key LIKE 'inference:%'
                            AND (metadata->>'estimated') = 'true'`;
    expect(rows).toHaveLength(1);
    // Input: the messages JSON (~421 chars) / 4 ≈ 106 tokens; output: 40 chars / 4 = 10 tokens.
    expect(rows[0].metadata).toMatchObject({ estimated: true, outputTokens: 10 });
    expect(Number(rows[0].metadata.inputTokens)).toBeGreaterThan(100);
    expect(before - (await balance())).toBe(-Number(rows[0].a));
    await Bun.sleep(300);
    expect((await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${ORG} AND (metadata->>'estimated') = 'true'`)[0].n).toBe(1);
  } finally { mode = 'ok'; }
});

dbTest('an enforced org with no credit is refused before any upstream call', async () => {
  const saved = await balance();
  await pg!`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${ORG}`;
  try {
    const res = await chat({});
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).code).toBe('insufficient_credits');
  } finally {
    await pg!`UPDATE credit_accounts SET balance_micros = ${saved} WHERE org_id = ${ORG}`;
  }
});

dbTest('the admin P&L counts inference revenue at the price each event froze', async () => {
  _resetAnalyticsCache();
  await rollUp();
  const pnl = await (await admin.request('/internal/admin/profitability.json?hours=1')).json() as any;
  // This org's inference µ$, as metered (two full requests + one estimate).
  const [{ micros }] = await pg!`SELECT SUM(quantity * unit_price_micros / 1000000.0)::float AS micros
                                   FROM billing_events WHERE org_id = ${ORG} AND event_type = 'inference.tokens'`;
  expect(micros).toBeGreaterThan(2 * MICROS);
  // External revenue in the window includes all of it (before: inference was not counted at all).
  expect(pnl.pnl.current.revenue_usd).toBeGreaterThanOrEqual((micros - 1) / 1e6);   // the P&L sums whole µ$
});

// The P&L's cost side carries what the upstreams charged us for inference
// (inference_requests.upstream_cost_micros, same window, external orgs), so
// inference margin is visible next to inference revenue; the /admin Inference
// panel reports the same line.
dbTest('the admin P&L subtracts inference upstream cost; the Inference panel shows the same margin', async () => {
  _resetAnalyticsCache();
  await rollUp();
  const [{ cost }] = await pg!`SELECT COALESCE(SUM(upstream_cost_micros), 0)::float8 AS cost FROM inference_requests WHERE org_id = ${ORG}`;
  expect(cost).toBeGreaterThan(0);
  const body = await (await admin.request('/internal/admin/profitability.json?hours=1')).json() as any;
  const cur = body.pnl.current;
  expect(cur.inference_upstream_cost_usd).toBeGreaterThanOrEqual(cost / 1e6 - 1e-12);
  expect(cur.cost_usd).toBeCloseTo(cur.infra_cost_usd + cur.inference_upstream_cost_usd, 9);
  expect(cur.profit_usd).toBeCloseTo(cur.revenue_usd - cur.cost_usd, 9);
  expect(body.inference.upstream_cost_usd).toBeCloseTo(cur.inference_upstream_cost_usd, 12);
  expect(body.inference.margin_usd).toBeCloseTo(body.inference.revenue_usd - body.inference.upstream_cost_usd, 12);
  const panel = await inferenceMetrics(1);
  expect(panel.pnl.revenue_usd).toBeCloseTo(body.inference.revenue_usd, 12);
  expect(panel.pnl.upstream_cost_usd).toBeCloseTo(body.inference.upstream_cost_usd, 12);
  expect(panel.pnl.margin_pct).toBeCloseTo(body.inference.margin_pct, 9);
});
