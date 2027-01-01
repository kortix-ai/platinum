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
import { db } from '../db/client';
import { rebuildUsage, HOUR_MS } from '../adminRollups';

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

// billing.json reads the hourly usage rollup (adminRollups.ts), which the region
// leader rebuilds every 5 minutes. A test rebuilds the hours it touched, as the
// tick would, then reads. `+ 1000`: ts has microseconds, Date.now() milliseconds.
const billingJson = async (hours: number): Promise<any[]> => {
  await rebuildUsage(db, Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 6 * HOUR_MS, Date.now() + 1000);
  return (await admin.request(`/internal/admin/billing.json?hours=${hours}`)).json() as Promise<any[]>;
};

afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('RAM counts BOTH size classes, normalized to MB-seconds', async () => {
  const rows = await billingJson(1);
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
    const rows = await billingJson(1);
    const row = rows.find((r) => r.orgId === ORG);
    expect(Number(row.requests), 'the request count is its own column').toBe(5);
    expect(Number(row.microsTotal)).toBe(12_490 + 35);            // 5 × 7 micros on top of the uptime + storage revenue
  } finally {
    await pg!`DELETE FROM billing_events WHERE sandbox_id = 'sbx_admin_billing_req'`;   // the tests after this one expect 12,490
  }
});

dbTest('storage revenue is divided by 3600, like every other reader', async () => {
  const rows = await billingJson(1);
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
    const oneHour = await billingJson(1);
    expect(Number(oneHour.find((r) => r.orgId === ORG).microsTotal)).toBe(12_490);
    const fourHours = await billingJson(4);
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
// Billing has exactly three operator knobs plus the three runtime prices of the
// egress, template build and snapshot meters, and the referral program's knobs (#3555). The other prices, packs and the
// rest of the money policy are code constants, and the rows billing.mode projects are owned
// by code; the API must refuse to store any of them, by name, and keep refusing
// the fat-finger values on the knobs that remain. (Only reject paths are
// exercised — this suite runs against the shared dev database and must not
// change live config.)

const putConfig = (key: string, value: unknown) =>
  admin.request(`/internal/admin/config/${key}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }),
  });

const INTERNAL_KEYS = [
  'billing.write_mode', 'flags.billing_enforced', 'flags.bill_storage', 'flags.bill_volumes',
  'billing.enforce_org_allowlist', 'billing.volume_gib_hour_micros', 'billing.volume_snapshot_gib_hour_micros',
  'billing.resume_at', 'billing.compact_read_from', 'billing.tier_eligibility_started_at', 'billing.policy_version',
];

const rowsFor = async (keys: string[]) =>
  (await pg!`SELECT key, value, updated_at FROM app_config WHERE key = ANY(${keys}) ORDER BY key`)
    .map((r: any) => ({ key: r.key, value: r.value, at: new Date(r.updated_at).getTime() }));

dbTest('the billing category lists exactly the operator knobs and meter prices, and no internal key', async () => {
  const cfg = await (await admin.request('/internal/admin/config.json')).json() as any;
  const billing = cfg.config.filter((e: any) => e.category === 'billing').map((e: any) => e.key).sort();
  expect(billing).toEqual(['billing.browser_recording_charge_enabled', 'billing.mode', 'billing.trial_credit_usd', 'billing.worker_storage_charge_enabled', 'flags.tier_auto_upgrade',
    'pricing.captcha_markup_pct', 'pricing.captcha_solve_micros',
    'pricing.egress_gib_micros', 'pricing.residential_proxy_gib_micros', 'pricing.scratch_gb_hour_micros', 'pricing.snapshot_gib_hour_micros', 'pricing.template_build_minute_micros',
    'pricing.worker_storage_gib_micros', 'promotions.max_claims_per_hour',
    // The referral program's operator knobs (#3555): billing, so the admin panel confirms every change.
    'referrals.cap_per_referral_usd', 'referrals.commission_pct', 'referrals.enabled', 'referrals.hold_days',
    'referrals.min_payout_usd', 'referrals.payout_notify_email', 'referrals.window_months']);
  const byKey = new Map(cfg.config.map((e: any) => [e.key, e]));
  // billing.mode is computed from the rows it projects; it has no row of its own.
  expect((byKey.get('billing.mode') as any).source).toBe('derived');
  expect(['off', 'shadow', 'live']).toContain((byKey.get('billing.mode') as any).value);
  const listed = new Set(cfg.config.map((e: any) => e.key));
  for (const k of INTERNAL_KEYS) expect(listed.has(k), `${k} must not be listed`).toBe(false);
  // Nor the constants: there is nothing to edit.
  for (const k of ['pricing.cpu_second_micros', 'billing.credit_packs', 'billing.custom_amount']) {
    expect(listed.has(k), `${k} must not be listed`).toBe(false);
  }
});

dbTest('a billing constant is refused as set in code, and nothing is stored', async () => {
  const keys = ['pricing.cpu_second_micros', 'billing.credit_packs'];
  const before = await rowsFor(keys);
  const cases: [string, unknown][] = [
    // The values that once did damage, and a perfectly valid one: a constant
    // takes no value at all.
    ['pricing.cpu_second_micros', 0.4],
    ['pricing.cpu_second_micros', 9],
    ['billing.credit_packs', [{ id: 'starter', usd: 10, bonus_pct: 'oops' }]],
    ['billing.credit_packs', [{ id: 'starter', usd: 10 }]],
  ];
  for (const [key, value] of cases) {
    const r = await putConfig(key, value);
    expect(r.status, `${key}=${JSON.stringify(value)}`).toBe(400);
    const error = String((await r.json() as any).error);
    expect(error).toContain(key);
    expect(error).toContain('set in code');
  }
  expect(await rowsFor(keys)).toEqual(before);
});

dbTest('an internal key is refused and stores nothing; billing.mode cannot be reset', async () => {
  const cases: [string, unknown][] = [
    ['flags.billing_enforced', true],
    ['billing.enforce_org_allowlist', ['org_a']],
    ['billing.write_mode', 'disabled'],
  ];
  const keys = [...cases.map(([k]) => k), 'billing.mode'];
  const before = await rowsFor(keys);
  for (const [key, value] of cases) {
    const r = await putConfig(key, value);
    expect(r.status, key).toBe(400);
    const error = String((await r.json() as any).error);
    expect(error).toContain('owned by code');
    expect(error).not.toContain('unknown config key');   // refused by name, not as a typo
  }
  // The two switches billing.mode replaced point the caller at it.
  expect(String((await (await putConfig('flags.billing_enforced', false)).json() as any).error)).toContain('billing.mode');
  const del = await admin.request('/internal/admin/config/billing.mode', { method: 'DELETE' });
  expect(del.status).toBe(400);
  expect(String((await del.json() as any).error)).toContain('derived');
  expect(await rowsFor(keys)).toEqual(before);
});

dbTest('the trial credit stays bounded, and the bound is published', async () => {
  const before = await rowsFor(['billing.trial_credit_usd']);
  const r = await putConfig('billing.trial_credit_usd', 100000);   // $100k per signup
  expect(r.status).toBe(400);
  expect(String((await r.json() as any).error)).toContain('must be <= 1000');
  expect(await rowsFor(['billing.trial_credit_usd'])).toEqual(before);
  const cfg = await (await admin.request('/internal/admin/config.json')).json() as any;
  const trial = cfg.config.find((e: any) => e.key === 'billing.trial_credit_usd');
  expect(trial.min).toBe(0);
  expect(trial.max).toBe(1000);
});

// ── static fences (no DB) ──────────────────────────────────────────────────

test('the aggregate SQL handles ram_gib and scales legacy ram_mb', () => {
  const q = ADMIN_TS.slice(ADMIN_TS.indexOf(".get('/billing.json'"), ADMIN_TS.indexOf("// ── Billing rescue levers"));
  expect(q).toContain("size_class = 'ram_gib' THEN quantity * 1024");
  expect(q).toContain("size_class = 'ram_mb'  THEN quantity * 10");
});

test('the aggregate SQL divides the storage class by 3600', () => {
  const q = ADMIN_TS.slice(ADMIN_TS.indexOf(".get('/billing.json'"), ADMIN_TS.indexOf("// ── Billing rescue levers"));
  // Priced through the shared usageMicros expression, which carries the /3600
  // (billing.storage.test.ts fences the expression itself). Since 2026-11-09 the
  // route sums the hourly rollup's `micros`, which the rollup writes as exactly
  // that expression (adminRollups.ts rebuildUsage).
  expect(q).toContain('SUM(micros)');
  expect(q).toContain('FROM admin_usage_hourly');
  const rollups = readFileSync(join(import.meta.dir, '..', 'adminRollups.ts'), 'utf8');
  expect(rollups).toContain('COALESCE(sum(${usageMicros()}), 0)::float8');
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
