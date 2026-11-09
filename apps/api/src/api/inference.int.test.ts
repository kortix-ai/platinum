// Inference tokens are metered in every write mode but 'disabled'. Under
// 'accumulators' the uptime row sink is off, and the proxy used to gate its
// token rows on that sink, so every token was dropped. Driven end to end:
// a fake OpenAI-compatible upstream, the real route, the real usage reader.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { K, setConfig, loadConfig, __setPolicyForTest, __resetPolicyForTest } from '../config';
import { getOrgUsage } from '../billing';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from '../test/factories';
import { inferenceRoute } from './inference';
import { inferenceMetrics } from './adminInference';
import { rebuildInference, HOUR_MS } from '../adminRollups';
import { db } from '../db/client';

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
let snapshot: any[] = [];
let upstream: ReturnType<typeof Bun.serve> | null = null;
let seenStreamOptions: unknown = undefined;
let upstreamHits = 0;
const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: org, userId: null, role: 'member' }); await next(); })
  .route('/v1/inference', inferenceRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config
                       WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_ENFORCED}, ${K.ORG_OVERRIDES})`;
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 1_000_000);
  await setConfig(K.BILLING_ENFORCED, false, 'inference.int');
  // 'accumulators' is refused by setConfig without a cutover; write the row the
  // way a fleet already on that mode has it.
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('accumulators' as any)}, 'inference.int', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  // Named models need the org's explicit inference override.
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.ORG_OVERRIDES}, ${pg.json({ [org]: { inference: true } } as any)}, 'inference.int', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
  __setPolicyForTest(K.INPUT_TOKENS_PRICE, 3);
  __setPolicyForTest(K.OUTPUT_TOKENS_PRICE, 5);
  upstream = Bun.serve({ port: 0, async fetch(req) {
    upstreamHits++;
    const body = await req.json() as any;
    if (!body.stream) return Response.json({ model: 'm', choices: [{ message: { content: 'hi' } }], usage });
    seenStreamOptions = body.stream_options;
    const sse = [
      `data: ${JSON.stringify({ model: 'm', choices: [{ delta: { content: 'hi' } }], usage: null })}\n\n`,
      // the usage-only chunk include_usage adds
      `data: ${JSON.stringify({ model: 'm', choices: [], usage })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  } });
  process.env.PT_INFERENCE_UPSTREAM_URL = `http://127.0.0.1:${upstream.port}`;
  // The same fake stands in for Morph, the first upstream of every named model.
  process.env.PT_INFERENCE_MORPH_URL = `http://127.0.0.1:${upstream.port}`;
  process.env.PT_INFERENCE_MORPH_API_KEY = 'morph-key';
});
afterAll(async () => {
  upstream?.stop(true);
  delete process.env.PT_INFERENCE_UPSTREAM_URL;
  delete process.env.PT_INFERENCE_MORPH_URL;
  delete process.env.PT_INFERENCE_MORPH_API_KEY;
  if (!pg) return;
  __resetPolicyForTest();
  await cleanupOrg(pg, org);
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_ENFORCED}, ${K.ORG_OVERRIDES})`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

const post = (body: unknown) => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function tokens(): Promise<{ in: number; out: number }> {
  // Metering is off the response path; give it a moment to commit.
  for (let i = 0; i < 50; i++) {
    const be = (await getOrgUsage(org, 0)).by_event;
    const r = { in: be['inference.tokens/input_tokens']?.units ?? 0, out: be['inference.tokens/output_tokens']?.units ?? 0 };
    if (r.in) return r;
    await Bun.sleep(50);
  }
  return { in: 0, out: 0 };
}

// Token rows commit before the asynchronous settlement ships. Observe the
// expected tokens first, then join settlement before reading period totals.
async function settlementsShipped(): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    const [{ pending }] = await pg!`SELECT count(*)::int AS pending FROM billing_settlement_outbox
                                    WHERE org_id = ${org} AND kind = 'inference' AND shipped_at IS NULL`;
    if (pending === 0) return true;
    await Bun.sleep(50);
  }
  return false;
}

dbTest('accumulators mode records, reports and accrues tokens; a stream is metered without include_usage', async () => {
  const res = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  expect(res.status).toBe(200);
  expect(await tokens()).toEqual({ in: 11, out: 7 });

  // Streamed, client did not ask for usage: the proxy asks upstream for it,
  // meters it, and hides the usage-only chunk from the client.
  const s = await post({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const text = await s.text();
  expect(seenStreamOptions).toEqual({ include_usage: true });
  expect(text).not.toContain('"choices":[]');
  expect(text).toContain('[DONE]');
  for (let i = 0; i < 50 && (await tokens()).in < 22; i++) await Bun.sleep(50);
  expect(await tokens()).toEqual({ in: 22, out: 14 });

  // Priced: accrued into the period total the spend limits read.
  expect(await settlementsShipped()).toBe(true);
  const [p] = await pg!`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}`;
  expect(Number(p?.accrued_micros)).toBe(2 * (11 * 3 + 7 * 5));
});

// A named model is priced per 1M tokens: rows under the *_mtok classes, read
// back by the usage reader and accrued with the same 1M divisor.
dbTest('a named model meters per-1M-token rows at its own price', async () => {
  const [before] = await pg!`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}`;
  const res = await post({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.model).toBe('deepseek-v4.1-flash');
  // 11 in at $0.30/M + 7 out at $1.20/M.
  expect(body.usage.cost).toBeCloseTo((11 * 0.3 + 7 * 1.2) / 1e6, 12);
  let be: Record<string, { units?: number }> = {};
  for (let i = 0; i < 50 && !be['inference.tokens/input_mtok']; i++) {
    be = (await getOrgUsage(org, 0)).by_event as any;
    if (!be['inference.tokens/input_mtok']) await Bun.sleep(50);
  }
  expect(be['inference.tokens/input_mtok']?.units).toBe(11);
  expect(be['inference.tokens/output_mtok']?.units).toBe(7);
  const rows = await pg!`SELECT size_class, quantity::int AS q, unit_price_micros::int AS p, storage_tier FROM billing_events
    WHERE org_id = ${org} AND size_class LIKE '%_mtok' ORDER BY size_class`;
  expect(rows.map((r: any) => [r.size_class, r.q, r.p, r.storage_tier])).toEqual([
    ['input_mtok', 11, 300_000, 'deepseek-v4.1-flash'],
    ['output_mtok', 7, 1_200_000, 'deepseek-v4.1-flash'],
  ]);
  // round(11 * 300_000 / 1e6) + round(7 * 1_200_000 / 1e6) = 3 + 8 µ$.
  expect(await settlementsShipped()).toBe(true);
  const [after] = await pg!`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}`;
  expect(Number(after?.accrued_micros) - Number(before?.accrued_micros ?? 0)).toBe(11);
});

// The dashboard's per-model usage reads the same rows the meter just wrote.
// Every named-model request leaves one internal record: which upstream served
// it, the attempt trail, latency, tokens, Platinum's charge and the upstream cost.
dbTest('a named-model request is recorded once in inference_requests', async () => {
  const before = Number((await pg!`SELECT count(*)::int AS n FROM inference_requests WHERE org_id = ${org}`)[0].n);
  const res = await post({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] });
  expect(res.status).toBe(200);
  let rows: any[] = [];
  for (let i = 0; i < 50; i++) {
    rows = await pg!`SELECT * FROM inference_requests WHERE org_id = ${org} AND model = 'glm-5.3-flash' ORDER BY ts DESC`;
    if (rows.length) break;
    await Bun.sleep(50);
  }
  expect(Number((await pg!`SELECT count(*)::int AS n FROM inference_requests WHERE org_id = ${org}`)[0].n)).toBe(before + 1);
  const r = rows[0];
  expect(r).toMatchObject({ status: 'served', http_status: 200, upstream: 'morph', attempts: 1, stream: false,
    estimated: false, error_class: null });
  expect([Number(r.input_tokens), Number(r.cached_input_tokens), Number(r.output_tokens)]).toEqual([11, 0, 7]);
  expect(r.trail).toEqual([{ upstream: 'morph', outcome: 'served', ms: expect.any(Number) }]);
  // GLM: Platinum $0.15 / $0.50, Morph cost $0.10 / $0.35 per 1M.
  expect(Number(r.charge_micros)).toBeCloseTo(11 * 0.15 + 7 * 0.5, 9);
  expect(Number(r.upstream_cost_micros)).toBeCloseTo(11 * 0.1 + 7 * 0.35, 9);
  expect(r.total_ms).toBeGreaterThanOrEqual(0);
  expect(r.session_hash).toMatch(/^[0-9a-f]{16}$/);
});

// The /admin inference panel reads the same rows: totals, margin, the share per
// upstream, per-model latency, failover reasons and the series.
dbTest('admin inference metrics aggregate the recorded requests', async () => {
  // A failed chain (every upstream refuses) next to the served requests above.
  await pg!`INSERT INTO inference_requests (id, ts, org_id, model, stream, status, http_status, upstream, attempts, trail, total_ms, error_class)
            VALUES (${'ir_test_failed_' + org}, now(), ${org}, 'glm-5.3-flash', false, 'failed', 429, NULL, 2,
                    ${pg!.json([{ upstream: 'morph', outcome: 'status', status: 429, ms: 5 }, { upstream: 'zen', outcome: 'status', status: 429, ms: 4 }] as any)}, 9, 'rate_limited')`;
  // The panel reads the hourly rollup (adminRollups.ts); the leader rebuilds it
  // every 5 minutes. Rebuild the last day here, as the tick would.
  const now = Date.now();
  // `now + 1000`: ts is stored to the microsecond, Date.now() to the millisecond.
  await rebuildInference(db, Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS, now + 1000);
  const m = await inferenceMetrics(24);
  expect(m.totals.requests).toBeGreaterThanOrEqual(2);
  expect(m.totals.failed).toBeGreaterThanOrEqual(1);
  expect(m.totals.charge_usd).toBeGreaterThan(m.totals.upstream_cost_usd);
  const morph = m.upstreams.find((u: any) => u.upstream === 'morph')!;
  expect(morph.requests).toBeGreaterThanOrEqual(1);
  expect(morph.share).toBeGreaterThan(0);
  expect(m.models.map((x: any) => x.model)).toContain('glm-5.3-flash');
  expect(m.failovers).toContainEqual(expect.objectContaining({ upstream: 'zen', outcome: 'status', status: 429 }));
  expect(m.errors).toContainEqual(expect.objectContaining({ error_class: 'rate_limited', http_status: 429 }));
  expect(m.series.length).toBeGreaterThanOrEqual(24);
  expect(m.series.reduce((n: number, p: any) => n + p.requests, 0)).toBe(m.totals.requests);
  expect(m.orgs.map((o: any) => o.org_id)).toContain(org);
});

dbTest('GET /usage reports per-model tokens, requests and cost', async () => {
  const res = await app.request('/v1/inference/usage?days=7');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.days).toBe(7);
  const ds = body.models.find((m: any) => m.model === 'deepseek-v4.1-flash');
  // One named-model request above: 11 in at $0.30/M, 7 out at $1.20/M.
  expect(ds).toMatchObject({ requests: 1, input_tokens: 11, cached_input_tokens: 0, output_tokens: 7 });
  expect(ds.cost_usd).toBeCloseTo((11 * 0.3 + 7 * 1.2) / 1e6, 9);
  // GPU-box tokens (per-token classes) are reported under their model too.
  expect(body.models.find((m: any) => m.model === 'm')?.input_tokens).toBeGreaterThan(0);
  // Totals and the daily series add up to the per-model rows.
  const sum = (k: string) => body.models.reduce((a: number, m: any) => a + m[k], 0);
  expect(body.bucket).toBe('day');
  expect(body.totals.output_tokens).toBe(sum('output_tokens'));
  expect(body.series.length).toBeGreaterThanOrEqual(7);
  expect(body.series.reduce((a: number, d: any) => a + d.output_tokens, 0)).toBe(sum('output_tokens'));
  // 24 h → hourly buckets.
  const day = await (await app.request('/v1/inference/usage?hours=24')).json() as any;
  expect(day.bucket).toBe('hour');
  expect(day.totals.output_tokens).toBe(body.totals.output_tokens);
});

// Priced tokens and an empty wallet in an enforced org: refused before the
// provider is asked, with the same 402 the sandbox create path returns. It used
// to be served and debited below zero.
dbTest('an enforced org with no credit is refused priced inference before upstream', async () => {
  await setConfig(K.BILLING_ENFORCED, true, 'inference.int');
  try {
    await pg!`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${org}`;
    const hits = upstreamHits;
    const res = await post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(402);
    expect((await res.json() as any).code).toBe('insufficient_credits');
    expect(upstreamHits).toBe(hits);
    await Bun.sleep(100);
    const [r] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
    expect(Number(r.balance_micros)).toBe(0);
  } finally {
    await setConfig(K.BILLING_ENFORCED, false, 'inference.int');
    await pg!`UPDATE credit_accounts SET balance_micros = 1000000 WHERE org_id = ${org}`;
  }
});

// The usage chunk arrived, then upstream reset. The tokens were served and the
// count is known, so they are billed, once.
dbTest('usage seen before an upstream stream error is metered exactly once', async () => {
  const count = async () => Number((await pg!`SELECT count(*)::int AS n FROM billing_events
    WHERE org_id = ${org} AND event_type = 'inference.tokens' AND quantity = 100`)[0].n);
  const before = await count();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ model: 'm', choices: [{ delta: { content: 'x' } }],
      usage: { prompt_tokens: 100, completion_tokens: 100 } }) + '\n\n'));
    setTimeout(() => c.error(new Error('upstream reset after usage')), 20);
  } }), { headers: { 'content-type': 'text/event-stream' } })) as any;
  try {
    const res = await post({ model: 'm', stream: true, stream_options: { include_usage: true } });
    await res.text().catch(() => {});
  } finally { globalThis.fetch = realFetch; }
  for (let i = 0; i < 40 && (await count()) === before; i++) await Bun.sleep(50);
  await Bun.sleep(200);
  expect(await count()).toBe(before + 2);   // one input row, one output row
});
