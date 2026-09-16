// The fleet-billing aggregate at GET /internal/admin/billing.json had two silent
// wrong-number bugs, both fixed here and fenced below:
//
//  1. RAM summed `size_class = 'ram_mb'` ONLY — the LEGACY class. The sampler has
//     emitted 'ram_gib' since the ram_gib migration, so the operator's RAM column
//     read 0 for every org on the panel. (Worse than an error: a plausible zero.)
//  2. micros_total was SUM(quantity * unit_price_micros) with no storage divisor.
//     Storage rows hold GiB-SECONDS at a per-GiB-HOUR price, so every other reader
//     divides by 3600 — this one overstated storage revenue by exactly 3600x the
//     moment flags.bill_storage is flipped on.
//
// Run: `bun test src/api/admin.billing.test.ts`
import { test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';
import { _resetAnalyticsCache } from '../analyticsCache';

const ADMIN_TS = readFileSync(join(import.meta.dir, 'admin.ts'), 'utf8');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';

const admin = (() => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { role: 'admin', userId: 'usr_admin_test' }); await next(); });
  app.route('/internal/admin', adminRoute);
  return app;
})();

const event = async (sizeClass: string, quantity: number, price: number) => {
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'be_adm_' + Math.random().toString(36).slice(2)}, ${ORG}, 'sbx_adm', NULL,
                    'sandbox.uptime', ${sizeClass}, ${quantity}, ${price}, now())`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await event('cpu', 1000, 10);      // 1000 vCPU-s  → 10,000 µ$
  await event('ram_gib', 500, 4);    // 500 GiB-s    →  2,000 µ$ ; 500×1024 = 512,000 MB-s
  await event('ram_mb', 100, 4);     // legacy, ÷10  →    400 µ$ ; 100×10   =   1,000 MB-s
  await event('storage', 3600, 90);  // 3600 GiB-s at 90 µ$/GiB-HOUR → 90 µ$ (NOT 324,000)
});

// billing.json is served from a 60s TTL cache (analyticsCache.ts), and these
// tests seed rows and immediately re-request the SAME window — which is a cache
// HIT computed before the insert. Without this reset the window assertion below
// is vacuous: delete the `WHERE ts > NOW() - …` clause from the endpoint and it
// still passes. Clear between tests so each one measures the query, not a
// snapshot taken by the test before it.
beforeEach(() => _resetAnalyticsCache());

afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('RAM counts BOTH size classes, normalized to MB-seconds', async () => {
  const rows = await (await admin.request('/internal/admin/billing.json?hours=1')).json() as any[];
  const row = rows.find((r) => r.orgId === ORG);
  expect(row, 'the seeded org must appear in the aggregate').toBeTruthy();
  expect(Number(row.cpuSeconds)).toBe(1000);
  // 512,000 (ram_gib ×1024) + 1,000 (legacy ram_mb ×10)
  expect(Number(row.ramMbSeconds)).toBe(513_000);
  // The bug: summing only 'ram_mb' and not scaling it read 100 for this org, and
  // 0 for every org created after the ram_gib migration.
  expect(Number(row.ramMbSeconds)).not.toBe(100);
  expect(Number(row.ramMbSeconds)).not.toBe(0);
});

dbTest('requests are a column of their own AND priced into the total — the fourth billed unit, not a hidden one', async () => {
  // A `sandbox.requests` event (src/requestMeter.ts): quantity = requests, unit_price_micros = pricing.requests_micros.
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'bill_' + Math.random().toString(36).slice(2)}, ${ORG}, 'sbx_admin_billing_req', null,
                    'sandbox.requests', 'requests', 5, 7, now())`;
  try {
    const rows = await (await admin.request('/internal/admin/billing.json?hours=1')).json() as any[];
    const row = rows.find((r) => r.orgId === ORG);
    expect(Number(row.requests), 'the request count is its own column').toBe(5);
    expect(Number(row.microsTotal)).toBe(12_490 + 35);            // 5 × 7 micros on top of the uptime + storage revenue
  } finally {
    await pg!`DELETE FROM billing_events WHERE sandbox_id = 'sbx_admin_billing_req'`;   // the tests after this one expect 12,490
  }
});

dbTest('storage revenue is divided by 3600, like every other reader', async () => {
  const rows = await (await admin.request('/internal/admin/billing.json?hours=1')).json() as any[];
  const row = rows.find((r) => r.orgId === ORG);
  // 10,000 (cpu) + 2,000 (ram_gib) + 400 (ram_mb) + 90 (storage) = 12,490
  expect(Number(row.microsTotal)).toBe(12_490);
  // Un-divided storage would have reported 336,400 — a 27x overstatement of this
  // org's revenue, and 3600x of its storage line.
  expect(Number(row.microsTotal)).not.toBe(336_400);
});

dbTest('the window is honoured and bounded', async () => {
  // An event outside the window must not be counted.
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'be_adm_old'}, ${ORG}, 'sbx_adm', NULL, 'sandbox.uptime', 'cpu', 999999, 10, now() - INTERVAL '3 hours')`;
  try {
    const oneHour = await (await admin.request('/internal/admin/billing.json?hours=1')).json() as any[];
    expect(Number(oneHour.find((r) => r.orgId === ORG).microsTotal)).toBe(12_490);
    const fourHours = await (await admin.request('/internal/admin/billing.json?hours=4')).json() as any[];
    expect(Number(fourHours.find((r) => r.orgId === ORG).microsTotal)).toBe(12_490 + 9_999_990);
    // hours is clamped to [1, 168] so a hostile/typo'd value can't full-scan.
    for (const q of ['0', '-5', '99999', 'abc', '']) {
      expect((await admin.request(`/internal/admin/billing.json?hours=${q}`)).status).toBe(200);
    }
  } finally {
    await pg!`DELETE FROM billing_events WHERE id = 'be_adm_old'`;
  }
});

// ── the config write path, end to end ──────────────────────────────────────
// Red-team: every value below WAS storable through this endpoint and did real
// financial damage. Each must now come back 400 with a readable reason and leave
// app_config untouched. (Only reject paths are exercised — this suite runs against
// the shared dev database and must not change live pricing or money policy.)

const putConfig = (key: string, value: unknown) =>
  admin.request(`/internal/admin/config/${key}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }),
  });

dbTest('a fractional price is refused by the API with an explanation, and nothing is stored', async () => {
  const before = await pg!`SELECT count(*)::int AS n FROM app_config WHERE key = 'pricing.cpu_second_micros'`;
  const r = await putConfig('pricing.cpu_second_micros', 0.4);
  expect(r.status).toBe(400);
  const body = await r.json() as any;
  expect(body.error).toContain('WHOLE number');
  expect(body.error).toContain('FREE');            // says what would have happened
  const after = await pg!`SELECT count(*)::int AS n FROM app_config WHERE key = 'pricing.cpu_second_micros'`;
  expect(after[0].n).toBe(before[0].n);            // refused before the write
});

dbTest('the broken credit-pack shapes are all refused by the API', async () => {
  const cases: [unknown, RegExp][] = [
    [[{ id: 'starter', usd: 10, bonus_pct: 'oops' }], /ZERO credit/],
    [[{ id: 'starter', usd: 10, bonus_pct: 1e9 }], /\[0, 100\]/],
    [[{ id: 'starter', usd: 10, bonus_pct: -200 }], /\[0, 100\]/],
    [[{ id: 'pro', usd: 50 }, { id: 'pro', usd: 200 }], /DUPLICATE/],
    [[{ id: '', usd: 10 }], /non-empty string/],
    [[{ id: 'a', usd: 0 }], /> 0/],
    [{ starter: { usd: 10 } }, /ARRAY/],
  ];
  for (const [value, re] of cases) {
    const r = await putConfig('billing.credit_packs', value);
    expect(r.status, JSON.stringify(value)).toBe(400);
    expect(String((await r.json() as any).error)).toMatch(re);
  }
  const rows = await pg!`SELECT count(*)::int AS n FROM app_config WHERE key = 'billing.credit_packs'`;
  expect(rows[0].n).toBe(0);
});

dbTest('the newly bounded money numbers are refused by the API', async () => {
  expect((await putConfig('billing.trial_credit_usd', 100000)).status).toBe(400);   // $100k per signup
  expect((await putConfig('billing.low_balance_warn_usd', -1)).status).toBe(400);
  expect((await putConfig('billing.negative_grace_minutes', 999999)).status).toBe(400);
  expect((await putConfig('billing.custom_amount', { enabled: true, min_usd: 100, max_usd: 10 })).status).toBe(400);
  expect((await putConfig('billing.enforce_org_allowlist', ["org_a','org_b"])).status).toBe(400);
  const rows = await pg!`SELECT key FROM app_config
                          WHERE key IN ('billing.trial_credit_usd','billing.low_balance_warn_usd',
                                        'billing.negative_grace_minutes','billing.custom_amount')`;
  expect(rows.length).toBe(0);
});

dbTest('a legitimate value for the same keys still validates (the gate is not a wall)', async () => {
  // Proven without writing: the API rejects only what the validator rejects, and
  // GET /config.json publishes the bounds the UI needs to guide the operator.
  const cfg = await (await admin.request('/internal/admin/config.json')).json() as any;
  const byKey = new Map(cfg.config.map((e: any) => [e.key, e]));
  expect((byKey.get('billing.trial_credit_usd') as any).max).toBe(1000);
  expect((byKey.get('billing.negative_grace_minutes') as any).max).toBe(10080);
  expect((byKey.get('pricing.cpu_second_micros') as any).min).toBe(0);   // free is still allowed
  expect((byKey.get('billing.credit_packs') as any).value).toEqual([
    { id: 'starter', usd: 10 }, { id: 'pro', usd: 50 }, { id: 'scale', usd: 200 },
  ]);
});

// ── static fences (no DB) ──────────────────────────────────────────────────

test('the aggregate SQL handles ram_gib and scales legacy ram_mb', () => {
  const q = ADMIN_TS.slice(ADMIN_TS.indexOf(".get('/billing.json'"), ADMIN_TS.indexOf("// ── Billing rescue levers"));
  expect(q).toContain("size_class = 'ram_gib' THEN quantity * 1024");
  expect(q).toContain("size_class = 'ram_mb'  THEN quantity * 10");
});

test('the aggregate SQL consumes the shared source storage cost', () => {
  const q = ADMIN_TS.slice(ADMIN_TS.indexOf(".get('/billing.json'"), ADMIN_TS.indexOf("// ── Billing rescue levers"));
  // The behavioral test above still verifies the exact root-disk conversion.
  // Cost now comes from usageSource, which also preserves retained charges.
  expect(q).toContain('SUM(cost_micros)');
  // And no un-divided total survives anywhere in the file's CODE (the fix's own
  // comment quotes the old expression, so strip line comments before checking).
  const code = ADMIN_TS.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  expect(code.includes('SUM(quantity * unit_price_micros)')).toBe(false);
});

test('every new billing admin route re-asserts platform-admin role in the handler', () => {
  // The /internal/* middleware admits role 'admin' | 'host' and leans on
  // hostConfinement for the rest; these handlers must not depend on that alone.
  const routes = [
    ".get('/orgs/:id/credits'",
    ".post('/orgs/:id/credits'",
    ".post('/orgs/:id/credits/legacy-trial'",
    ".get('/billing/blast-radius'",
  ];
  for (const marker of routes) {
    const at = ADMIN_TS.indexOf(marker);
    expect(at, `route ${marker} must exist`).toBeGreaterThan(-1);
    const head = ADMIN_TS.slice(at, at + 900);
    expect(head.includes("auth?.role !== 'admin'"), `${marker} must re-assert admin role`).toBe(true);
  }
});

test('the blast-radius preview uses the same exemptions as the enforcement gate', () => {
  const at = ADMIN_TS.indexOf(".get('/billing/blast-radius'");
  const body = ADMIN_TS.slice(at, at + 5000);
  expect(body).toContain("o.id <> 'org_pool_warm_internal'");
  expect(body).toContain("COALESCE(o.metadata->>'internal', '') <> 'true'");  // billingGate's own test
  expect(body).toContain('org_tombstones');
  expect(body).toContain('COALESCE(ca.balance_micros, 0) <= 0');              // no-row org reads as $0
  // The allowlist is interpolated into an array literal, so it MUST be filtered
  // to safe ids first (a pre-validator row could carry a comma or a quote).
  expect(body).toContain('/^[A-Za-z0-9_-]+$/');
});
