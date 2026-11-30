// The residential proxy is for orgs that have PAID, against real rows: which
// ledger rows count as paying, the operator override, the two routes that can
// turn the proxy on, and the host's grant re-check withdrawing a grant once the
// answer changes. Also the prepaid-credit gate on /snapshot and /backup.
//
// Ledger rows are written through applyCreditAdjustment / grantTrialCredits,
// the same primitives the Stripe webhook, auto top-up, promotions and admin
// grants use, so "trial credit does not count" is tested on the rows a real
// signup gets rather than on hand-built ones.
//
// Run:
//   DATABASE_URL=... bun test src/residentialProxy.paid.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, makeHost, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, resetConfig } from './config';
import { applyCreditAdjustment, grantTrialCredits } from './credits';
import { residentialGrants, residentialProxyPaidFor } from './residentialGrants';
import { normalizeNetwork } from './api/network';
import { sandboxesRoute } from './api/sandboxes';

const ACTOR = 'residentialProxy.paid.int';
const CFG_KEYS = [K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.ORG_OVERRIDES];
const HOST = `host_resipaid_${process.pid}`;
const NO_TEMPLATE = `tpl_resipaid_missing_${process.pid}`;
const env = { u: process.env.IPROYAL_PROXY_USERNAME, p: process.env.IPROYAL_PROXY_PASSWORD };
let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
let TPL = '';

// One org per answer. `resi` is each org's running residential sandbox on HOST.
const ORG = {
  trial: '', paid: '', topup: '', refunded: '', internal: '', postpaid: '', granted: '', banned: '',
  broke: '', funded: '',
};
type OrgName = keyof typeof ORG;
const resi = {} as Record<OrgName, string>;
let STOPPED_PAID = '', STOPPED_TRIAL = '', STOPPED_FUNDED = '', STOPPED_BROKE = '';

let seq = 0;
const key = (what: string) => `${what}:resipaid:${process.pid}:${seq++}`;
const CENT = 10_000; // µ$
const purchase = (orgId: string, cents: number) => applyCreditAdjustment({
  orgId, amountMicros: cents * CENT, cashDeltaCents: cents, type: 'purchase', idempotencyKey: key('purchase'), actorType: 'stripe',
});
const refund = (orgId: string, cents: number) => applyCreditAdjustment({
  orgId, amountMicros: -cents * CENT, cashDeltaCents: -cents, type: 'refund', idempotencyKey: key('refund'), actorType: 'stripe',
});

let auth: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const as = (orgId: string, role: 'org' | 'admin' = 'org') => {
  auth = role === 'org'
    ? { role: 'org', orgId, orgRole: 'owner', apiKeyId: 'key_resipaid', userId: null, scopes: null }
    : { role: 'admin', orgId, apiKeyId: 'key_resipaid_admin' };
};
const post = async (path: string, body: unknown = {}) => {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const commands = async (sandboxId: string, op: string) =>
  Number((await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = ${op}`)[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  // The trial ships OFF ($0; users pay, promo codes give credit). This file
  // proves the grant itself, which an operator can switch on.
  await loadConfig();
  await setConfig(K.TRIAL_CREDIT_USD, 10, 'residentialProxy.paid.int.test.ts');
  process.env.IPROYAL_PROXY_USERNAME = 'resiuser';
  process.env.IPROYAL_PROXY_PASSWORD = 'resipass';
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;

  for (const name of Object.keys(ORG) as OrgName[]) {
    ORG[name] = await makeOrg(pg, { internal: name === 'internal', postpaid: name === 'postpaid' });
  }
  // Credit that is not money: the signup trial, a promotion, an admin goodwill
  // grant, and a bonus grant a caller (wrongly) tagged with cash, which
  // applyCreditAdjustment drops. A healthy balance, no payment.
  await grantTrialCredits(ORG.trial);
  await applyCreditAdjustment({ orgId: ORG.trial, amountMicros: 5_000_000, type: 'promotion', idempotencyKey: key('promo'), actorType: 'user' });
  await applyCreditAdjustment({
    orgId: ORG.trial, amountMicros: 5_000_000, type: 'admin_adjustment', idempotencyKey: key('admin'),
    reason: 'support make-good', actorId: 'usr_resipaid_admin', actorType: 'admin',
  });
  await applyCreditAdjustment({ orgId: ORG.trial, amountMicros: 5_000_000, cashDeltaCents: 5000, type: 'grant', idempotencyKey: key('bonus') });

  // The trial grant keeps its balance positive after the refund in the last
  // test, so what withdraws the grant there is the payment rule, not $0.
  await grantTrialCredits(ORG.paid);
  await purchase(ORG.paid, 1000);
  await applyCreditAdjustment({
    orgId: ORG.topup, amountMicros: 20_000_000, cashDeltaCents: 2000, type: 'topup', idempotencyKey: key('topup'), actorType: 'system',
  });
  // Bought, then refunded in full: back to zero real cash, trial balance intact.
  await grantTrialCredits(ORG.refunded);
  await purchase(ORG.refunded, 1000);
  await refund(ORG.refunded, 1000);
  await makeCreditAccount(pg, ORG.postpaid, -5_000_000);    // owes money, never paid
  await grantTrialCredits(ORG.granted);
  await purchase(ORG.banned, 1000);
  await makeCreditAccount(pg, ORG.broke, 0);
  await purchase(ORG.funded, 1000);

  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await setConfig(K.ORG_OVERRIDES, {
    [ORG.granted]: { residentialProxy: true },
    [ORG.banned]: { residentialProxy: false },
  }, ACTOR);
  await loadConfig();

  TPL = await makeTemplate(pg);
  await makeHost(pg, { id: HOST });
  const network = normalizeNetwork({ network: { residential_proxy: true } });
  for (const name of Object.keys(ORG) as OrgName[]) {
    resi[name] = await makeSandbox(pg, { orgId: ORG[name], templateId: TPL, hostId: HOST });
    await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ network } as any)} WHERE id = ${resi[name]}`;
  }
  STOPPED_PAID = await makeSandbox(pg, { orgId: ORG.paid, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  STOPPED_TRIAL = await makeSandbox(pg, { orgId: ORG.trial, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  STOPPED_FUNDED = await makeSandbox(pg, { orgId: ORG.funded, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  STOPPED_BROKE = await makeSandbox(pg, { orgId: ORG.broke, templateId: TPL, hostId: HOST }, { state: 'stopped' });
});

afterAll(async () => {
  await resetConfig(K.TRIAL_CREDIT_USD, 'residentialProxy.paid.int.test.ts').catch(() => {});
  if (env.u === undefined) delete process.env.IPROYAL_PROXY_USERNAME; else process.env.IPROYAL_PROXY_USERNAME = env.u;
  if (env.p === undefined) delete process.env.IPROYAL_PROXY_PASSWORD; else process.env.IPROYAL_PROXY_PASSWORD = env.p;
  if (!pg) return;
  const orgs = Object.values(ORG).filter(Boolean);
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN ${pg(orgs)})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const o of orgs) await cleanupOrg(pg, o);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

// ── the rule ────────────────────────────────────────────────────────────────

dbTest('only real cash counts: trial, promotion, admin and bonus credit do not; a full refund undoes a purchase', async () => {
  const [trial] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${ORG.trial}`;
  expect(Number(trial.balance_micros)).toBeGreaterThan(0);          // it can spend...
  expect(await residentialProxyPaidFor(ORG.trial)).toBe(false);     // ...but has not paid
  expect(await residentialProxyPaidFor(ORG.paid)).toBe(true);
  expect(await residentialProxyPaidFor(ORG.topup)).toBe(true);
  expect(await residentialProxyPaidFor(ORG.refunded)).toBe(false);
});

dbTest('internal and postpaid orgs pass without paying; the override decides both ways', async () => {
  expect(await residentialProxyPaidFor(ORG.internal)).toBe(true);
  expect(await residentialProxyPaidFor(ORG.postpaid)).toBe(true);
  expect(await residentialProxyPaidFor(ORG.granted)).toBe(true);    // trial only, granted by an operator
  expect(await residentialProxyPaidFor(ORG.banned)).toBe(false);    // paid, refused by an operator
});

dbTest('a lookup error throws: never a grant to an org that did not pay, never a revoke from one that did', async () => {
  const broken = { execute: async () => { throw new Error('boom: simulated DB blip'); } };
  await expect(residentialProxyPaidFor(ORG.trial, broken)).rejects.toThrow('boom');
  await expect(residentialProxyPaidFor(ORG.paid, broken)).rejects.toThrow('boom');
});

// ── the host's grant re-check ───────────────────────────────────────────────

dbTest('the host is granted the URL only for orgs that can spend AND have paid', async () => {
  const grants = await residentialGrants(HOST, Object.values(resi));
  const granted = new Set(grants.map((g) => g.sandboxId));
  const expected: OrgName[] = ['paid', 'topup', 'internal', 'postpaid', 'granted', 'funded'];
  for (const name of Object.keys(ORG) as OrgName[]) {
    expect(granted.has(resi[name]), `${name} granted`).toBe(expected.includes(name));
  }
});

// ── the two routes that turn it on ──────────────────────────────────────────

dbTest('create: an org that has not paid gets 402 residential_proxy_requires_payment, before anything else is looked up', async () => {
  as(ORG.trial);
  const r = await post('/v1/sandboxes', { template: NO_TEMPLATE, network: { residential_proxy: true } });
  expect(r.status, JSON.stringify(r.body)).toBe(402);
  expect(r.body.code).toBe('residential_proxy_requires_payment');
  expect(r.body.error).toMatch(/buy credits/i);
  // The same org without the proxy is not refused by this: it reaches the template lookup.
  expect((await post('/v1/sandboxes', { template: NO_TEMPLATE })).status).toBe(404);
});

dbTest('create: a paid org passes the check; an admin creating for an unpaid org does not', async () => {
  as(ORG.paid);
  expect((await post('/v1/sandboxes', { template: NO_TEMPLATE, network: { residential_proxy: { country: 'us' } } })).status).toBe(404);
  as(ORG.trial, 'admin');
  const r = await post('/v1/sandboxes', { template: NO_TEMPLATE, network: { residential_proxy: true } });
  expect(r.status).toBe(402);
  expect(r.body.code).toBe('residential_proxy_requires_payment');
});

dbTest('POST /:id/network: refused for an unpaid org, asked of the sandbox\'s org, not applied', async () => {
  as(ORG.trial);
  const r = await post(`/v1/sandboxes/${resi.trial}/network`, { residential_proxy: true });
  expect(r.status, JSON.stringify(r.body)).toBe(402);
  expect(r.body.code).toBe('residential_proxy_requires_payment');
  expect(await commands(resi.trial, 'sandbox.network')).toBe(0);
  // A policy without the proxy is not this check's business (stopped → stored
  // for the next start, pending).
  const plain = await post(`/v1/sandboxes/${STOPPED_TRIAL}/network`, { deny_out: ['8.8.8.8'] });
  expect(plain.status, JSON.stringify(plain.body)).toBe(200);
  expect(plain.body.pending).toBe(true);
  // A paid org passes it and reaches the apply, which stores it on a stopped sandbox.
  as(ORG.paid);
  const ok = await post(`/v1/sandboxes/${STOPPED_PAID}/network`, { residential_proxy: true });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  expect(ok.body.pending).toBe(true);
});

// ── the prepaid-credit gate on snapshot and backup ──────────────────────────

dbTest('POST /:id/snapshot at $0: 402 insufficient_credits and nothing enqueued; admin exempt; a funded org passes', async () => {
  as(ORG.broke);
  const r = await post(`/v1/sandboxes/${resi.broke}/snapshot`);
  expect(r.status, JSON.stringify(r.body)).toBe(402);
  expect(r.body.code).toBe('insufficient_credits');
  expect(await commands(resi.broke, 'sandbox.snapshot')).toBe(0);
  // Past the gate, a stopped sandbox gets the route's own 409.
  as(ORG.broke, 'admin');
  expect((await post(`/v1/sandboxes/${STOPPED_BROKE}/snapshot`)).status).toBe(409);
  as(ORG.funded);
  expect((await post(`/v1/sandboxes/${STOPPED_FUNDED}/snapshot`)).status).toBe(409);
});

dbTest('POST /:id/backup at $0: 402 insufficient_credits and no backup claimed; a funded org and an admin back up', async () => {
  as(ORG.broke);
  const r = await post(`/v1/sandboxes/${resi.broke}/backup`);
  expect(r.status, JSON.stringify(r.body)).toBe(402);
  expect(r.body.code).toBe('insufficient_credits');
  expect(await commands(resi.broke, 'sandbox.backup')).toBe(0);
  expect((await pg!`SELECT backup_state FROM sandboxes WHERE id = ${resi.broke}`)[0].backup_state).toBe('none');

  as(ORG.funded);
  const ok = await post(`/v1/sandboxes/${resi.funded}/backup`);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  expect(ok.body.backup_state).toBe('pending');
  expect(await commands(resi.funded, 'sandbox.backup')).toBe(1);

  as(ORG.broke, 'admin');
  expect((await post(`/v1/sandboxes/${resi.broke}/backup`)).status).toBe(200);
  expect(await commands(resi.broke, 'sandbox.backup')).toBe(1);
});

// Last: it refunds ORG.paid, which the tests above rely on having paid.
dbTest('a grant already handed out is withdrawn on the next re-check once the payment is refunded', async () => {
  expect((await residentialGrants(HOST, [resi.paid])).map((g) => g.sandboxId)).toEqual([resi.paid]);
  await refund(ORG.paid, 1000);
  const [acct] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${ORG.paid}`;
  expect(Number(acct.balance_micros)).toBeGreaterThan(0);          // not the credit gate: the payment rule
  expect(await residentialGrants(HOST, [resi.paid])).toEqual([]);
});
