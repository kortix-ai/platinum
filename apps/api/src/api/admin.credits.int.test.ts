// Admin credit endpoints, driven as real HTTP against a real database.
//
// These are the rescue levers that did not exist: correcting a balance meant
// hand-writing SQL against credit_ledger AND credit_accounts (two tables that
// must move together, in one transaction, or the balance stops matching its own
// ledger), and there was no way to see who a flags.billing_enforced flip would
// block until after flipping it.
//
// The properties that matter here are money properties: an adjustment is
// idempotent under its key, it is refused without a reason and an actor, it is
// audited, and none of it is reachable without platform-admin role.
//
// Run: `bun test src/api/admin.credits.int.test.ts`
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';
import { applyCreditAdjustment } from '../credits';
import { isHostRouteAllowed } from '../hostConfinement';
import { K, loadConfig, setConfig, resetConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';          // the adjustment target
let ORG_NOACCT = '';    // no credit_accounts row → reads as $0
let ORG_INTERNAL = '';  // metadata.internal='true' → exempt from enforcement
let ORG_TOMB = '';      // soft-deleted tenant
let ORG_FUNDED = '';    // positive balance → never in the blast radius
let ORG_HDR = '';       // isolated target for the Idempotency-Key HEADER tests
let ORG_XKEY_A = '';    // cross-org key-collision pair
let ORG_XKEY_B = '';

// Mount the router behind an injectable auth context, mirroring server.ts (which
// authenticates, then requires role admin|host on /internal/*, then applies
// hostConfinement). Anything reachable here is reachable in production for a
// caller holding that role.
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/internal/admin', adminRoute);
  return app;
};
const ADMIN = { role: 'admin', userId: 'usr_admin_test', apiKeyId: null, orgId: null };
const admin = appAs(ADMIN);

const post = (app: Hono, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
// Same as `post`, plus caller-supplied headers — for exercising the
// Idempotency-Key header path (the body-only `post` above can't reach it).
const postH = (app: Hono, path: string, body: unknown, headers: Record<string, string>) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const jsonOf = async (r: Response) => ({ status: r.status, body: await r.json() as any });

const balanceOf = async (orgId: string): Promise<number | null> => {
  const rows = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`;
  return rows.length ? Number(rows[0].balance_micros) : null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  // The trial ships OFF ($0; users pay, promo codes give credit). This file
  // proves the grant itself, which an operator can switch on.
  await loadConfig();
  await setConfig(K.TRIAL_CREDIT_USD, 10, 'admin.credits.int.test.ts');
  pg = intPg();
  ORG = await makeOrg(pg);
  ORG_NOACCT = await makeOrg(pg);
  ORG_INTERNAL = await makeOrg(pg, { internal: true });
  ORG_TOMB = await makeOrg(pg);
  ORG_FUNDED = await makeOrg(pg);
  ORG_HDR = await makeOrg(pg);
  ORG_XKEY_A = await makeOrg(pg);
  ORG_XKEY_B = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG_FUNDED}, 50000000, now())`;
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG_INTERNAL}, 0, now())`;
  await pg`INSERT INTO org_tombstones (org_id, name, deleted_at) VALUES (${ORG_TOMB}, 'gone', now())`;
});

afterAll(async () => {
  await resetConfig(K.TRIAL_CREDIT_USD, 'admin.credits.int.test.ts').catch(() => {});
  if (!pg) return;
  for (const org of [ORG, ORG_NOACCT, ORG_INTERNAL, ORG_TOMB, ORG_FUNDED, ORG_HDR, ORG_XKEY_A, ORG_XKEY_B]) {
    // audit_events is NO ACTION on org_id and cleanupOrg doesn't cover it.
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

// ── GET /orgs/:id/credits ──────────────────────────────────────────────────

dbTest('GET credits returns balance, grace clock, auto-topup state and ledger', async () => {
  const { status, body } = await jsonOf(await admin.request(`/internal/admin/orgs/${ORG_FUNDED}/credits`));
  expect(status).toBe(200);
  expect(body.org.id).toBe(ORG_FUNDED);
  expect(body.balance_micros).toBe(50_000_000);
  expect(body.balance_usd).toBe(50);
  expect(body.negative_since).toBeNull();
  expect(body.grace_deadline).toBeNull();          // no clock while positive
  expect(body.grace_minutes).toBe(60);             // billing.negative_grace_minutes default
  expect(body.enforcement.flag_on).toBe(false);    // dev default; nothing flipped by this suite
  expect(body.enforcement.live_for_org).toBe(false);
  expect(body.auto_topup.enabled).toBe(false);
  expect(Array.isArray(body.ledger)).toBe(true);
});

dbTest('GET credits reports an internal org as exempt from enforcement', async () => {
  const { body } = await jsonOf(await admin.request(`/internal/admin/orgs/${ORG_INTERNAL}/credits`));
  expect(body.org.internal).toBe(true);
  expect(body.enforcement.live_for_org).toBe(false);
});

dbTest('GET credits 404s an unknown org instead of inventing a $0 account', async () => {
  const { status, body } = await jsonOf(await admin.request('/internal/admin/orgs/org_does_not_exist/credits'));
  expect(status).toBe(404);
  expect(body.error).toContain('not found');
});

dbTest('GET credits surfaces the negative-grace deadline once the clock is running', async () => {
  const since = new Date(Date.now() - 10 * 60_000);
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, negative_since, updated_at)
            VALUES (${ORG_NOACCT}, -1000000, ${since}, now())`;
  try {
    const { body } = await jsonOf(await admin.request(`/internal/admin/orgs/${ORG_NOACCT}/credits`));
    expect(body.balance_usd).toBe(-1);
    expect(body.negative_for_seconds).toBeGreaterThanOrEqual(600);
    expect(new Date(body.grace_deadline).getTime()).toBe(since.getTime() + 60 * 60_000);
  } finally {
    await pg!`DELETE FROM credit_accounts WHERE org_id = ${ORG_NOACCT}`;   // restore "no row"
  }
});

// ── POST /orgs/:id/credits ─────────────────────────────────────────────────

dbTest('a credit applies once and lands in the ledger typed, reasoned and attributed', async () => {
  const { status, body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: 5, reason: 'support make-good for the outage', idempotency_key: 'admin:test-credit-1' }));
  expect(status).toBe(200);
  expect(body.applied).toBe(true);
  expect(body.balance_usd).toBe(5);
  // The stored key is namespaced per org: credit_ledger.idempotency_key is UNIQUE
  // globally, so an unprefixed admin key could pre-burn one this system reserves
  // (e.g. evt:<id>) and silently swallow the matching Stripe grant.
  expect(body.idempotency_key).toBe(`admin:${ORG}:test-credit-1`);
  expect(await balanceOf(ORG)).toBe(5_000_000);

  const [row] = await pg!`SELECT * FROM credit_ledger WHERE idempotency_key = ${'admin:' + ORG + ':test-credit-1'}`;
  expect(row.type).toBe('admin_adjustment');       // NEVER 'usage' — this is not consumption
  expect(Number(row.amount_micros)).toBe(5_000_000);
  expect(Number(row.balance_after_micros)).toBe(5_000_000);
  expect(row.reason).toBe('support make-good for the outage');
  expect(row.actor_id).toBe(ADMIN.userId);
  expect(row.actor_type).toBe('admin');
});

dbTest('REPLAYING the same idempotency key does not move the balance again', async () => {
  const before = await balanceOf(ORG);
  for (let i = 0; i < 3; i++) {
    const { status, body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
      { amount_usd: 5, reason: 'support make-good for the outage', idempotency_key: 'admin:test-credit-1' }));
    expect(status).toBe(200);
    expect(body.applied).toBe(false);              // already applied
    expect(body.message).toContain('already applied');
    expect(body.balance_usd).toBe(5);
  }
  expect(await balanceOf(ORG)).toBe(before);
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE idempotency_key = ${'admin:' + ORG + ':test-credit-1'}`;
  expect(rows[0].n).toBe(1);                       // one ledger row, not four
});

dbTest('a replay with a DIFFERENT amount is still refused (the key owns the money)', async () => {
  const { body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: 9999, reason: 'oops wrong amount', idempotency_key: 'admin:test-credit-1' }));
  expect(body.applied).toBe(false);
  expect(await balanceOf(ORG)).toBe(5_000_000);
});

dbTest('a NEGATIVE amount claws back (this is the whole point of the lever)', async () => {
  const { body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: -2, reason: 'chargeback we absorbed', idempotency_key: 'admin:test-debit-1' }));
  expect(body.applied).toBe(true);
  expect(body.balance_usd).toBe(3);
  expect(await balanceOf(ORG)).toBe(3_000_000);
});

dbTest('a clawback may take the balance NEGATIVE — refusing would drop money owed', async () => {
  const { body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: -10, reason: 'full clawback', idempotency_key: 'admin:test-debit-2' }));
  expect(body.applied).toBe(true);
  expect(body.balance_usd).toBe(-7);
  const [row] = await pg!`SELECT negative_since FROM credit_accounts WHERE org_id = ${ORG}`;
  expect(row.negative_since).not.toBeNull();       // the reaper's grace clock starts
});

dbTest('an admin adjustment with NO idempotency_key at all (no header, no body field) is refused — 400, no ledger row', async () => {
  const before = await balanceOf(ORG);
  const { status, body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: 1, reason: 'must never land without a key' }));
  expect(status).toBe(400);
  expect(String(body.error).toLowerCase()).toContain('idempotency_key');
  expect(await balanceOf(ORG)).toBe(before);        // balance untouched
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger
                          WHERE org_id = ${ORG} AND reason = 'must never land without a key'`;
  expect(rows[0].n).toBe(0);                        // no ledger row for the rejected call
});

dbTest('an Idempotency-Key HEADER works exactly like the body field, and is retry-safe', async () => {
  const key = 'header-credit-1';
  const first = await jsonOf(await postH(admin, `/internal/admin/orgs/${ORG_HDR}/credits`,
    { amount_usd: 4, reason: 'granted via header' }, { 'Idempotency-Key': key }));
  expect(first.status).toBe(200);
  expect(first.body.applied).toBe(true);
  expect(first.body.idempotency_key).toBe(`admin:${ORG_HDR}:${key}`);
  expect(await balanceOf(ORG_HDR)).toBe(4_000_000);

  // Same header, replayed 3×: one write, balance moved once.
  for (let i = 0; i < 3; i++) {
    const again = await jsonOf(await postH(admin, `/internal/admin/orgs/${ORG_HDR}/credits`,
      { amount_usd: 4, reason: 'granted via header' }, { 'Idempotency-Key': key }));
    expect(again.status).toBe(200);
    expect(again.body.applied).toBe(false);
    expect(again.body.message).toContain('already applied');
  }
  expect(await balanceOf(ORG_HDR)).toBe(4_000_000);
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE idempotency_key = ${`admin:${ORG_HDR}:${key}`}`;
  expect(rows[0].n).toBe(1);
});

dbTest('the header wins when a body idempotency_key is ALSO supplied', async () => {
  const { body } = await jsonOf(await postH(admin, `/internal/admin/orgs/${ORG_HDR}/credits`,
    { amount_usd: 1, reason: 'header precedence probe', idempotency_key: 'body-supplied-key' },
    { 'Idempotency-Key': 'header-supplied-key' }));
  expect(body.idempotency_key).toBe(`admin:${ORG_HDR}:header-supplied-key`);
});

dbTest('a hostile Idempotency-Key header is refused just like the body field', async () => {
  const before = await balanceOf(ORG_HDR);
  const { status } = await jsonOf(await postH(admin, `/internal/admin/orgs/${ORG_HDR}/credits`,
    { amount_usd: 1, reason: 'probe' }, { 'Idempotency-Key': "a'; drop table--" }));
  expect(status).toBe(400);
  expect(await balanceOf(ORG_HDR)).toBe(before);
});

dbTest('the same raw idempotency_key in two different orgs does not collide', async () => {
  const key = 'shared-raw-key';
  const a = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG_XKEY_A}/credits`,
    { amount_usd: 2, reason: 'org A grant', idempotency_key: key }));
  const b = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG_XKEY_B}/credits`,
    { amount_usd: 2, reason: 'org B grant', idempotency_key: key }));
  expect(a.body.applied).toBe(true);
  expect(b.body.applied).toBe(true);                // NOT swallowed by the other org's use of the same raw key
  expect(a.body.idempotency_key).toBe(`admin:${ORG_XKEY_A}:${key}`);
  expect(b.body.idempotency_key).toBe(`admin:${ORG_XKEY_B}:${key}`);
  expect(a.body.idempotency_key).not.toBe(b.body.idempotency_key);
  expect(await balanceOf(ORG_XKEY_A)).toBe(2_000_000);
  expect(await balanceOf(ORG_XKEY_B)).toBe(2_000_000);

  const rows = await pg!`SELECT org_id FROM credit_ledger
                          WHERE idempotency_key IN (${a.body.idempotency_key}, ${b.body.idempotency_key})
                          ORDER BY org_id`;
  expect(rows.length).toBe(2);                      // two independent ledger rows, not one
});

dbTest('the adjustment is audited (who, why, how much, and whether it applied)', async () => {
  const rows = await pg!`SELECT * FROM audit_events
                          WHERE org_id = ${ORG} AND action = 'billing.admin_credit_adjustment'
                          ORDER BY created_at`;
  expect(rows.length).toBeGreaterThanOrEqual(2);
  const first = rows[0];
  expect(first.resource_type).toBe('credit_account');
  expect(first.resource_id).toBe(ORG);
  expect(first.metadata.reason).toBe('support make-good for the outage');
  expect(first.metadata.amount_usd).toBe(5);
  expect(first.metadata.applied).toBe(true);
  // A REFUSED replay is audited too — "someone tried this twice" is a fact worth keeping.
  expect(rows.some((r: any) => r.metadata.applied === false)).toBe(true);
});

dbTest('a reason is REQUIRED — an unexplained balance change is unauditable', async () => {
  const before = await balanceOf(ORG);
  for (const body of [{ amount_usd: 5 }, { amount_usd: 5, reason: '' }, { amount_usd: 5, reason: '   ' }]) {
    const { status, body: res } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`, body));
    expect(status).toBe(400);
    expect(String(res.error).toLowerCase()).toMatch(/reason|string/);
  }
  expect(await balanceOf(ORG)).toBe(before);
});

dbTest('the primitive itself throws without a reason or actor (the endpoint is not the only guard)', async () => {
  await expect(applyCreditAdjustment({
    orgId: ORG, amountMicros: 1_000_000, type: 'admin_adjustment',
    idempotencyKey: 'admin:should-never-exist-' + Math.random(),
  })).rejects.toThrow(/requires both reason and actorId/);
  await expect(applyCreditAdjustment({
    orgId: ORG, amountMicros: 1_000_000, type: 'admin_adjustment',
    idempotencyKey: 'admin:should-never-exist-' + Math.random(), reason: 'r',
  })).rejects.toThrow(/requires both reason and actorId/);
});

dbTest('bad amounts are refused: zero, non-numeric, absurd, and sub-µ$', async () => {
  const before = await balanceOf(ORG);
  const cases: [unknown, RegExp][] = [
    [0, /non-zero/],
    ['5', /number|expected/i],
    [1e9, /1,000,000|±/],
    [0.0000001, /rounds to 0/],     // 0.1 µ$ → would be a no-op the caller thought worked
    [NaN, /number|nan|finite/i],
  ];
  for (const [amount_usd, re] of cases) {
    const { status, body } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
      { amount_usd, reason: 'probe', idempotency_key: 'bad-amount-probe' }));
    expect(status, `amount_usd=${String(amount_usd)}`).toBe(400);
    expect(String(body.error)).toMatch(re);
  }
  expect(await balanceOf(ORG)).toBe(before);
});

dbTest('an idempotency key with hostile characters is refused', async () => {
  for (const key of ["a'b", 'a b', 'a;drop', 'a\nb', '']) {
    const { status } = await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits`,
      { amount_usd: 1, reason: 'probe', idempotency_key: key }));
    expect(status, `key=${JSON.stringify(key)}`).toBe(400);
  }
});

dbTest('an unknown org is 404, and no ledger row is created for it', async () => {
  const { status } = await jsonOf(await post(admin, '/internal/admin/orgs/org_nope/credits',
    { amount_usd: 5, reason: 'probe', idempotency_key: 'unknown-org-probe' }));
  expect(status).toBe(404);
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = 'org_nope'`;
  expect(rows[0].n).toBe(0);
});

// ── POST /orgs/:id/credits/legacy-trial ────────────────────────────────────

dbTest('the legacy trial grant applies once and is safe to re-run', async () => {
  const before = (await balanceOf(ORG_FUNDED))!;
  const first = (await jsonOf(await post(admin, `/internal/admin/orgs/${ORG_FUNDED}/credits/legacy-trial`, {}))).body;
  expect(first.applied).toBe(true);
  expect(first.usd).toBe(10);                       // billing.trial_credit_usd default
  expect(first.idempotency_key).toBe(`legacy-trial:${ORG_FUNDED}:v1`);
  expect(await balanceOf(ORG_FUNDED)).toBe(before + 10_000_000);

  // Re-run: no-op, even with a different amount (the key names the CAMPAIGN).
  for (const body of [{}, { usd: 25 }]) {
    const again = (await jsonOf(await post(admin, `/internal/admin/orgs/${ORG_FUNDED}/credits/legacy-trial`, body))).body;
    expect(again.applied).toBe(false);
    expect(again.message).toContain('already received');
  }
  expect(await balanceOf(ORG_FUNDED)).toBe(before + 10_000_000);
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger
                          WHERE org_id = ${ORG_FUNDED} AND idempotency_key = ${'legacy-trial:' + ORG_FUNDED + ':v1'}`;
  expect(rows[0].n).toBe(1);
});

dbTest('the legacy trial grant validates its amount and its org', async () => {
  expect((await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits/legacy-trial`, { usd: 0 }))).status).toBe(400);
  expect((await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits/legacy-trial`, { usd: -5 }))).status).toBe(400);
  expect((await jsonOf(await post(admin, `/internal/admin/orgs/${ORG}/credits/legacy-trial`, { usd: 100000 }))).status).toBe(400);
  expect((await jsonOf(await post(admin, '/internal/admin/orgs/org_nope/credits/legacy-trial', {}))).status).toBe(404);
});

// ── GET /billing/blast-radius ──────────────────────────────────────────────

dbTest('blast radius counts an org with NO credit_accounts row as blocked', async () => {
  const { status, body } = await jsonOf(await admin.request('/internal/admin/billing/blast-radius?limit=1000'));
  expect(status).toBe(200);
  expect(body.enforcement.flag_on).toBe(false);          // this is a PRE-flip preview
  expect(body.enforcement.allowlist_scoped).toBe(false);

  const ids = body.would_block.map((o: any) => o.org_id);
  expect(ids).toContain(ORG_NOACCT);
  const row = body.would_block.find((o: any) => o.org_id === ORG_NOACCT);
  expect(row.no_credit_account).toBe(true);              // the population with no signal at all
  expect(row.balance_usd).toBe(0);
  expect(body.counts.would_block).toBeGreaterThanOrEqual(1);
  expect(body.counts.no_credit_account).toBeGreaterThanOrEqual(1);
});

dbTest('blast radius excludes funded, internal and soft-deleted orgs', async () => {
  const { body } = await jsonOf(await admin.request('/internal/admin/billing/blast-radius?limit=1000'));
  const ids = body.would_block.map((o: any) => o.org_id);
  expect(ids).not.toContain(ORG_FUNDED);      // positive balance
  expect(ids).not.toContain(ORG_INTERNAL);    // metadata.internal='true' — the gate exempts it
  expect(ids).not.toContain(ORG_TOMB);        // tenant is gone
  expect(ids).not.toContain('org_pool_warm_internal');
});

dbTest('an already-negative org is reported with its grace deadline and past_grace flag', async () => {
  const since = new Date(Date.now() - 3 * 60 * 60_000);   // negative for 3h, grace is 60m
  await pg!`UPDATE credit_accounts SET balance_micros = -5000000, negative_since = ${since} WHERE org_id = ${ORG}`;
  const { body } = await jsonOf(await admin.request('/internal/admin/billing/blast-radius?limit=1000'));
  const row = body.already_negative.find((o: any) => o.org_id === ORG);
  expect(row).toBeTruthy();
  expect(row.balance_usd).toBe(-5);
  expect(row.negative_for_seconds).toBeGreaterThanOrEqual(3 * 3600);
  expect(row.past_grace).toBe(true);                     // the reaper would stop its boxes now
  expect(new Date(row.grace_deadline).getTime()).toBe(since.getTime() + 60 * 60_000);
  expect(body.counts.already_negative).toBeGreaterThanOrEqual(1);
  // A negative org is also, necessarily, a blocked org.
  expect(body.would_block.map((o: any) => o.org_id)).toContain(ORG);
});

dbTest('the list is capped while the counts stay over the full population', async () => {
  const { body } = await jsonOf(await admin.request('/internal/admin/billing/blast-radius?limit=1'));
  expect(body.limit).toBe(1);
  expect(body.would_block.length).toBe(1);
  expect(body.would_block_truncated).toBe(true);
  expect(body.counts.would_block).toBeGreaterThan(1);     // count is NOT capped
});

// ── authorization ──────────────────────────────────────────────────────────

const PATHS: [string, string, unknown][] = [
  ['GET', '/internal/admin/orgs/ORG/credits', null],
  ['POST', '/internal/admin/orgs/ORG/credits', { amount_usd: 1, reason: 'probe' }],
  ['POST', '/internal/admin/orgs/ORG/credits/legacy-trial', {}],
  ['GET', '/internal/admin/billing/blast-radius', null],
];

dbTest('none of the credit endpoints are reachable without platform-admin role', async () => {
  // Every non-admin shape that can hold a session/key: org member, org owner (who
  // manages billing for their OWN org but is not a platform operator), and a host
  // machine credential.
  for (const auth of [
    { role: 'user', orgRole: 'member', userId: 'usr_m', orgId: 'org_x' },
    { role: 'user', orgRole: 'owner', userId: 'usr_o', orgId: 'org_x' },
    { role: 'host', hostId: 'host_1' },
    {},
  ]) {
    const app = appAs(auth);
    for (const [method, tpl, body] of PATHS) {
      const path = tpl.replace('ORG', ORG);
      const r = method === 'GET'
        ? await app.request(path)
        : await post(app, path, body);
      expect(r.status, `${method} ${tpl} as ${JSON.stringify(auth)}`).toBe(403);
    }
  }
});

dbTest('a non-admin cannot move money even by replaying a known-good request', async () => {
  const before = await balanceOf(ORG);
  const member = appAs({ role: 'user', orgRole: 'owner', userId: 'usr_o', orgId: ORG });
  const r = await post(member, `/internal/admin/orgs/${ORG}/credits`,
    { amount_usd: 1000, reason: 'support make-good for the outage', idempotency_key: 'admin:test-credit-2' });
  expect(r.status).toBe(403);
  expect(await balanceOf(ORG)).toBe(before);
  const rows = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE idempotency_key = 'admin:test-credit-2'`;
  expect(rows[0].n).toBe(0);
});

// Host credentials never even reach the router in production: hostConfinement is a
// positive allowlist, so a route is closed to hosts the day it merges. Belt and
// braces with the role check above (the audit finding this guards against is a
// gate written to bypass on a FALSY value).
dbTest('hostConfinement refuses every new admin billing path', () => {
  for (const [method, path] of [
    ['GET', `/internal/admin/orgs/${ORG}/credits`],
    ['POST', `/internal/admin/orgs/${ORG}/credits`],
    ['POST', `/internal/admin/orgs/${ORG}/credits/legacy-trial`],
    ['GET', '/internal/admin/billing/blast-radius'],
    ['GET', '/internal/admin/billing.json'],
  ] as [string, string][]) {
    expect(isHostRouteAllowed(method, path), `${method} ${path}`).toBe(false);
  }
  // Sanity: the allowlist still admits what the host-agent actually calls.
  expect(isHostRouteAllowed('POST', '/internal/hosts/host_1/heartbeat')).toBe(true);
});
