// Inference is a default product: every org may call the named models with no
// opt-in, and named-model usage is charged to credits for every non-internal
// org even while billing.enforced is off (prod runs billing.mode=shadow for
// sandboxes). Driven end to end: the real route, a fake upstream, the real
// ledger, with global enforcement OFF.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { K, setConfig, resetConfig, loadConfig } from '../config';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from '../test/factories';
import { inferenceRoute } from './inference';

let pg: ReturnType<typeof postgres> | null = null;
let upstream: ReturnType<typeof Bun.serve> | null = null;
let hits = 0;
let snapshot: any[] = [];
const orgs: Record<'paid' | 'broke' | 'internal' | 'off' | 'free', string> = { paid: '', broke: '', internal: '', off: '', free: '' };
// deepseek-v4.1-flash: round(600×0.3) + round(400×0.006) + round(200×1.2) µ$.
const MICROS = 422;
const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } };

const appFor = (orgId: string) => new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId, userId: null, role: 'org' }); await next(); })
  .route('/v1/inference', inferenceRoute);
const chat = (orgId: string) => appFor(orgId).request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
});
const balance = async (orgId: string) =>
  Number((await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`)[0]?.balance_micros ?? 0);
const debits = async (orgId: string) => (await pg!`SELECT amount_micros::bigint AS a FROM credit_ledger
  WHERE org_id = ${orgId} AND type = 'usage' AND idempotency_key LIKE 'inference:%'`).map((r: any) => Number(r.a));
const until = async (cond: () => Promise<boolean>) => { for (let i = 0; i < 80 && !(await cond()); i++) await Bun.sleep(50); };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  orgs.paid = await makeOrg(pg); await makeCreditAccount(pg, orgs.paid, 1_000_000);
  orgs.broke = await makeOrg(pg); await makeCreditAccount(pg, orgs.broke, 0);
  // Inference is for orgs that have paid real money (inferencePaid.ts). paid and
  // broke both did once ($5 by card; the balance above is what is left); free
  // holds only promotion credit, which buys compute and never tokens.
  for (const o of [orgs.paid, orgs.broke]) {
    await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, idempotency_key, cash_delta_cents, created_at)
             VALUES (${'cl_test_cash_' + o}, ${o}, 5000000, 0, 'purchase', ${'test-cash:' + o}, 500, now() - interval '1 day')`;
  }
  orgs.free = await makeOrg(pg); await makeCreditAccount(pg, orgs.free, 100_000_000);
  orgs.internal = await makeOrg(pg); await makeCreditAccount(pg, orgs.internal, 0);
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ internal: 'true' } as any)} WHERE id = ${orgs.internal}`;
  orgs.off = await makeOrg(pg); await makeCreditAccount(pg, orgs.off, 1_000_000);
  // No opt-in anywhere: only the abuse switch for one org.
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.ORG_OVERRIDES}, ${pg.json({ [orgs.off]: { inference: false } } as any)}, 'inference.ga', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  // Global enforcement OFF, as on prod.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'inference.ga');
  await setConfig(K.BILLING_ENFORCED, false, 'inference.ga');
  await loadConfig();
  upstream = Bun.serve({ port: 0, async fetch(req) {
    hits++;
    const body = await req.json() as any;
    return Response.json({ id: 'x', model: body.model, choices: [{ message: { content: 'hello' } }], usage });
  } });
  process.env.PT_INFERENCE_MORPH_URL = `http://127.0.0.1:${upstream.port}`;
  process.env.PT_INFERENCE_MORPH_API_KEY = 'morph-key';
});

afterAll(async () => {
  upstream?.stop(true);
  delete process.env.PT_INFERENCE_MORPH_URL;
  delete process.env.PT_INFERENCE_MORPH_API_KEY;
  if (!pg) return;
  await resetConfig(K.BILLING_ENFORCED, 'inference.ga').catch(() => {});
  await resetConfig(K.BILLING_WRITE_MODE, 'inference.ga').catch(() => {});
  await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  for (const o of Object.values(orgs)) await cleanupOrg(pg, o);
  await pg.end();
});

// One billing system (owner, 2026-10-22): inference is debited and gated
// exactly when billing enforcement covers the org, like every other meter.
dbTest('enforcement off: a default org (no opt-in) is served even at zero balance and not debited', async () => {
  const res = await chat(orgs.broke);
  expect(res.status).toBe(200);
  await Bun.sleep(500);
  expect(await debits(orgs.broke)).toEqual([]);
});

dbTest('enforcement on: debited the exact µ$ once; zero balance gets 402 before any upstream call', async () => {
  await setConfig(K.BILLING_ENFORCED, true, 'inference.ga');
  try {
    const before = await balance(orgs.paid);
    const res = await chat(orgs.paid);
    expect(res.status).toBe(200);
    await until(async () => (await balance(orgs.paid)) !== before);
    expect(before - (await balance(orgs.paid))).toBe(MICROS);
    expect(await debits(orgs.paid)).toEqual([-MICROS]);
    const hitsBefore = hits;
    const broke = await chat(orgs.broke);
    expect(broke.status).toBe(402);
    expect(((await broke.json()) as any).code).toBe('insufficient_credits');
    expect(hits).toBe(hitsBefore);
  } finally {
    await setConfig(K.BILLING_ENFORCED, false, 'inference.ga');
  }
});

dbTest('enforcement on: a free org with $100 of promotion credit is refused 402 payment_required before any upstream call', async () => {
  await setConfig(K.BILLING_ENFORCED, true, 'inference.ga');
  try {
    const hitsBefore = hits;
    const res = await chat(orgs.free);
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).code).toBe('payment_required');
    expect(hits).toBe(hitsBefore);
    expect(await balance(orgs.free)).toBe(100_000_000);
  } finally {
    await setConfig(K.BILLING_ENFORCED, false, 'inference.ga');
  }
});

dbTest('enforcement on: an internal org is served at zero balance and never debited', async () => {
  await setConfig(K.BILLING_ENFORCED, true, 'inference.ga');
  try {
    const res = await chat(orgs.internal);
    expect(res.status).toBe(200);
    await Bun.sleep(500);
    expect(await debits(orgs.internal)).toEqual([]);
    expect(await balance(orgs.internal)).toBe(0);
  } finally {
    await setConfig(K.BILLING_ENFORCED, false, 'inference.ga');
  }
});

dbTest('an org switched off (override inference: false) is refused', async () => {
  const before = hits;
  const res = await chat(orgs.off);
  expect(res.status).toBe(403);
  expect(((await res.json()) as any).error.code).toBe('inference_not_enabled');
  expect(hits).toBe(before);
});
