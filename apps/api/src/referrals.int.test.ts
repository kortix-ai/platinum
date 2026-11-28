// The referral program end to end against a REAL Postgres and the REAL routers:
// better-auth's handler for sign-up (so the user.create hook is the production
// one), the real session authenticator for /v1 and /internal, the real referral
// routes, and the real Stripe purchase grant (grantFromCheckoutSession) and
// refund clawback (handleRefund) for the money. The only stub is the Stripe SDK,
// which a test cannot reach.
//
//   signup     cookie attribution, the body fallback, cookie-first, self-referral
//              by mailbox, an existing user signing in is never attached, a bad or
//              unknown code is ignored, and a broken referrals table cannot fail a
//              signup
//   accrual    purchase (the webhook path), auto top-up, refund and chargeback
//              reversal in proportion, trial / grant / promo ignored, the window,
//              the cap (and a refund freeing headroom), replay-safe, same card and
//              same customer rejected for review, the reconcile sweep
//   hold       pending until hold_days, then available
//   payouts    minimum, one open request, a concurrent double request, credits
//              instant and idempotent, the team and user emails
//   admin      paid / rejected / decided once, platform admin only, audited
//   authz      a user reads only their own; an API key cannot read or pay out
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/referrals.int.test.ts
import { afterAll, beforeAll, describe, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg } from './test/factories';

// ── Stripe stub (the only mock) ───────────────────────────────────────────
const stripeState: { charge: (id: string) => any; sessionsFor: (pi: string) => any[] } = {
  charge: (id) => ({ id, payment_intent: null, customer: null, metadata: {} }),
  sessionsFor: () => [],
};
mock.module('./stripe', () => ({
  getStripe: () => ({
    refunds: { retrieve: async (id: string) => ({ id }) },
    charges: { retrieve: async (id: string) => stripeState.charge(id) },
    paymentIntents: { retrieve: async (id: string) => ({ id, customer: null, metadata: {} }) },
    checkout: { sessions: {
      list: async (a: any) => ({ data: stripeState.sessionsFor(a?.payment_intent) }),
      retrieve: async (id: string) => ({ id, payment_intent: null }),
    } },
  }),
  stripeWebhookSecret: () => 'whsec_test',
  billingConfigured: () => true,
}));

const pg = intPg(4);
const RUN = `${process.pid}${Date.now().toString(36)}`;
let seq = 0;
const uid = (p: string) => `${p}_${RUN}_${seq++}`;
const PASSWORD = 'correct horse battery staple';
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
const USERS: string[] = [];
const ORGS: string[] = [];
const mails: any[] = [];

let R: typeof import('./referrals');
let C: typeof import('./config');
let credits: typeof import('./credits');
let webhook: typeof import('./api/stripeWebhook');
let orders: typeof import('./billingOrders');
let refunds: typeof import('./refunds');

type Session = { userId: string; orgId: string; email: string; cookie: string };

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  base = `http://127.0.0.1:${late.port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_PUBLIC_APP_ORIGIN = 'https://platinum.test';
  process.env.PT_BAUTH_SECRET = 'referrals-int-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.CONTACT_INBOX = 'team@platinum.test';
  C = await import('./config');
  await C.loadConfig();
  R = await import('./referrals');
  credits = await import('./credits');
  webhook = await import('./api/stripeWebhook');
  orders = await import('./billingOrders');
  refunds = await import('./refunds');
  const { setAfterCashMoved } = await import('./referralHook');
  setAfterCashMoved(R.accrueAfterCash);          // what server.ts registers at boot
  R.referralHooks.sendEmail = async (a) => { mails.push(a); return { sent: true, status: 200 }; };
  R.referralHooks.paymentCard = async () => null;

  const { auth } = await import('./auth/index');
  const { authenticateRequest } = await import('./auth');
  const { referralsRoute, referralsPublicRoute } = await import('./api/referrals');
  const { referralsAdminRoute } = await import('./api/referralsAdmin');
  const app = new Hono<{ Variables: { auth: any } }>();
  const authn = async (c: any, next: any) => {
    const a = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
    if (!a) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', a);
    await next();
  };
  app.route('/v1/referrals', referralsPublicRoute);   // before the auth middleware, as in server.ts
  app.use('/v1/*', authn);
  app.route('/v1/referrals', referralsRoute);
  app.use('/internal/*', authn);
  app.route('/internal/admin/referral-payouts', referralsAdminRoute);
  app.onError((e, c) => c.json({ error: String(e?.message ?? e) }, 500));
  server = late.serve((req) => (new URL(req.url).pathname.startsWith('/api/auth') ? auth.handler(req) : app.fetch(req)));
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const k of [C.K.REFERRAL_CAP_USD, C.K.REFERRAL_HOLD_DAYS, C.K.REFERRAL_WINDOW_MONTHS, C.K.TRIAL_CREDIT_USD]) {
      await C.resetConfig(k, 'referrals.int.test.ts').catch(() => {});
    }
    if (USERS.length) {
      const codes = (await pg`SELECT code FROM referral_codes WHERE user_id IN ${pg(USERS)}`).map((r: any) => r.code);
      await pg`DELETE FROM referral_earnings WHERE referrer_user_id IN ${pg(USERS)}`;
      await pg`DELETE FROM referrals WHERE referrer_user_id IN ${pg(USERS)} OR referred_user_id IN ${pg(USERS)}`;
      await pg`DELETE FROM referral_payouts WHERE user_id IN ${pg(USERS)}`;
      if (codes.length) await pg`DELETE FROM referral_hits WHERE code IN ${pg(codes)}`;
      await pg`DELETE FROM referral_codes WHERE user_id IN ${pg(USERS)}`;
    }
    for (const org of ORGS) await cleanupOrg(pg, org).catch((e) => console.warn(`cleanup ${org}: ${e?.message}`));
    for (const id of USERS) {
      await pg`DELETE FROM audit_events WHERE actor_user_id = ${id}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_user WHERE id = ${id}`;
    }
  }
  await pg.end();
});

// ── helpers ───────────────────────────────────────────────────────────────

const cookieOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

async function signUp(email: string, opts: { cookie?: string; ref?: string } = {}): Promise<Session & { status: number }> {
  const r = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST', redirect: 'manual',
    headers: {
      origin: base, 'content-type': 'application/json', 'user-agent': 'referrals-int/1', 'x-forwarded-for': '203.0.113.9',
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    body: JSON.stringify({ email, password: PASSWORD, name: 'Ref Test', ...(opts.ref !== undefined ? { ref: opts.ref } : {}) }),
  });
  const status = r.status;
  if (status !== 200) return { status, userId: '', orgId: '', email, cookie: '' };
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email.toLowerCase()}`;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id} AND role = 'owner' LIMIT 1`;
  USERS.push(u.id);
  if (m) ORGS.push(m.organization_id);
  return { status, userId: u.id, orgId: m?.organization_id ?? '', email, cookie: cookieOf(r) };
}

async function signIn(email: string, cookie = ''): Promise<string> {
  const r = await fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(r.status).toBe(200);
  return cookieOf(r);
}

const mail = (tag: string) => `ref.${tag}.${RUN}.${seq++}@example.com`;

async function api(method: string, path: string, s: { cookie?: string; bearer?: string } | null, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(s?.cookie ? { cookie: s.cookie } : {}),
      ...(s?.bearer ? { authorization: `Bearer ${s.bearer}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let j: any = null;
  try { j = await r.json(); } catch { /* empty */ }
  return { status: r.status, j };
}

async function settle<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 4000): Promise<T> {
  const until = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < until) { await Bun.sleep(40); v = await read(); }
  return v;
}

const referralOf = (userId: string) => settle(
  async () => (await pg`SELECT * FROM referrals WHERE referred_user_id = ${userId}`)[0] ?? null,
  (v) => v !== null, 1500);

const earnings = (orgId: string) => pg`
  SELECT e.*, l.type AS ledger_type FROM referral_earnings e JOIN credit_ledger l ON l.id = e.source_ledger_id
   WHERE e.referred_org_id = ${orgId} ORDER BY e.source_at, e.id` as Promise<any[]>;

/** A referrer with a code, and a referred user who signed up through it. */
async function pair(tag: string): Promise<{ a: Session; code: string; b: Session }> {
  const a = await signUp(mail(`${tag}-referrer`));
  const { j } = await api('GET', '/v1/referrals', a);
  const b = await signUp(mail(`${tag}-referred`), { cookie: `pt_ref=${j.code}` });
  expect(await referralOf(b.userId)).not.toBeNull();
  return { a, code: j.code, b };
}

/** A card purchase through the ACTUAL Stripe grant path. */
async function purchase(org: string, cents: number) {
  const sessionId = uid('cs');
  const piId = uid('pi');
  const order = await orders.createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: cents, quotedCreditMicros: cents * 10_000 });
  await orders.attachSession(order.id, sessionId);
  const event = {
    id: uid('evt'), type: 'checkout.session.completed',
    data: { object: { id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: cents, currency: 'usd', payment_intent: piId, metadata: { org_id: org, order_id: order.id } } },
  };
  await webhook.grantFromCheckoutSession(event);
  const [row] = await pg`SELECT id FROM credit_ledger WHERE idempotency_key = ${`purchase:checkout:${sessionId}`}`;
  return { sessionId, piId, ledgerId: row.id as string, event };
}

async function refund(piId: string, sessionId: string, cents: number) {
  stripeState.charge = (id: string) => ({ id, payment_intent: piId, customer: null, metadata: {}, amount: cents, currency: 'usd' });
  stripeState.sessionsFor = (pi: string) => (pi === piId ? [{ id: sessionId }] : []);
  const refundId = uid('re');
  await refunds.handleRefund({
    id: uid('evt'), type: 'refund.created',
    data: { object: { id: refundId, status: 'succeeded', amount: cents, currency: 'usd', charge: uid('ch'), payment_intent: piId, reason: 'requested_by_customer' } },
  });
  const [row] = await pg`SELECT id FROM credit_ledger WHERE idempotency_key = ${`refund:${refundId}`}`;
  return row?.id as string | undefined;
}

const earningFor = (ledgerId: string) => settle(
  async () => (await pg`SELECT * FROM referral_earnings WHERE source_ledger_id = ${ledgerId}`)[0] ?? null,
  (v) => v !== null);

const setCfg = (k: string, v: unknown) => C.setConfig(k, v, 'referrals.int.test.ts');
const resetCfg = (k: string) => C.resetConfig(k, 'referrals.int.test.ts');

// ── signup attribution ────────────────────────────────────────────────────

describe('attribution at signup', () => {
  dbTest('the pt_ref cookie attributes a new user to the referrer, with the personal org and hashes only', async () => {
    const a = await signUp(mail('cookie-referrer'));
    const g = await api('GET', '/v1/referrals', a);
    expect(g.status).toBe(200);
    expect(g.j.code).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/);
    expect(g.j.links).toEqual({ query: `https://platinum.test/?r=${g.j.code}`, short: `https://platinum.test/r/${g.j.code}` });
    expect((await api('GET', '/v1/referrals', a)).j.code).toBe(g.j.code);   // one code per user

    const b = await signUp(mail('cookie-referred'), { cookie: `theme=dark; pt_ref=${g.j.code.toUpperCase()}` });
    expect(b.status).toBe(200);
    const ref = await referralOf(b.userId);
    expect(ref).toMatchObject({ referrer_user_id: a.userId, referred_user_id: b.userId, referred_org_id: b.orgId, code: g.j.code, source: 'cookie' });
    expect(ref.signup_ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(ref.user_agent_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(ref)).not.toContain('203.0.113.9');
    expect(JSON.stringify(ref)).not.toContain('referrals-int/1');
    // the org is the new user's personal workspace
    const [o] = await pg`SELECT metadata FROM bauth_organization WHERE id = ${b.orgId}`;
    expect(o.metadata.personal).toBe(true);
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats.signups).toBe(1);
    expect(s.j.referred[0]).toMatchObject({ status: 'signed_up', earned_micros: 0 });
    expect(s.j.referred[0].email).toMatch(/^r•••@e•••\.com$/);
  });

  dbTest('without the cookie, the `ref` body field attributes (source body); with both, the cookie wins', async () => {
    const a1 = await signUp(mail('body-referrer'));
    const a2 = await signUp(mail('body-referrer2'));
    const c1 = (await api('GET', '/v1/referrals', a1)).j.code;
    const c2 = (await api('GET', '/v1/referrals', a2)).j.code;
    const b = await signUp(mail('body-referred'), { ref: c1 });
    expect(await referralOf(b.userId)).toMatchObject({ referrer_user_id: a1.userId, source: 'body' });
    const both = await signUp(mail('both-referred'), { cookie: `pt_ref=${c2}`, ref: c1 });
    expect(await referralOf(both.userId)).toMatchObject({ referrer_user_id: a2.userId, source: 'cookie' });
    // an unknown cookie code falls back to a good body code
    const fb = await signUp(mail('fallback-referred'), { cookie: 'pt_ref=zzzzzzzz', ref: c1 });
    expect(await referralOf(fb.userId)).toMatchObject({ referrer_user_id: a1.userId, source: 'body' });
  });

  dbTest('a second pt_ref tossed in by a preview (narrower Path, sent first) does not take the referral; the body decides', async () => {
    const real = await signUp(mail('toss-real'));
    const tosser = await signUp(mail('toss-tenant'));
    const cReal = (await api('GET', '/v1/referrals', real)).j.code;
    const cToss = (await api('GET', '/v1/referrals', tosser)).j.code;
    const b = await signUp(mail('toss-referred'), { cookie: `pt_ref=${cToss}; pt_ref=${cReal}`, ref: cReal });
    expect(await referralOf(b.userId)).toMatchObject({ referrer_user_id: real.userId, source: 'body' });
    // No body: two disagreeing cookies attribute nobody.
    const n = await signUp(mail('toss-nobody'), { cookie: `pt_ref=${cToss}; pt_ref=${cReal}` });
    expect(await referralOf(n.userId)).toBeNull();
  });

  dbTest('self-referral by mailbox stays unattributed (Gmail dots and +tags)', async () => {
    const tag = RUN.replace(/[^a-z0-9]/g, '');
    const a = await signUp(`pt.self.${tag}@gmail.com`);
    const code = (await api('GET', '/v1/referrals', a)).j.code;
    const b = await signUp(`ptself${tag}+second@googlemail.com`, { cookie: `pt_ref=${code}` });
    expect(b.status).toBe(200);
    await Bun.sleep(300);
    expect((await pg`SELECT 1 FROM referrals WHERE referred_user_id = ${b.userId}`).length).toBe(0);
    expect(await R.attributeSignup({ user: { id: b.userId, email: b.email }, orgId: b.orgId, cookie: `pt_ref=${code}` }))
      .toEqual({ attributed: false, reason: 'self_email' });
    expect(await R.attributeSignup({ user: { id: a.userId, email: a.email }, orgId: a.orgId, cookie: `pt_ref=${code}` }))
      .toEqual({ attributed: false, reason: 'self' });
  });

  dbTest('an existing user signing in with a referral cookie is never attached; attribution is immutable', async () => {
    const a = await signUp(mail('existing-referrer'));
    const code = (await api('GET', '/v1/referrals', a)).j.code;
    const old = await signUp(mail('existing-user'));
    await signIn(old.email, `pt_ref=${code}`);
    await Bun.sleep(300);
    expect((await pg`SELECT 1 FROM referrals WHERE referred_user_id = ${old.userId}`).length).toBe(0);
    // and a referred user's attribution cannot be moved by a second call
    const b = await signUp(mail('immutable-referred'), { cookie: `pt_ref=${code}` });
    const first = await referralOf(b.userId);
    const other = await signUp(mail('immutable-other'));
    const otherCode = (await api('GET', '/v1/referrals', other)).j.code;
    expect(await R.attributeSignup({ user: { id: b.userId, email: b.email }, orgId: b.orgId, cookie: `pt_ref=${otherCode}` }))
      .toEqual({ attributed: false, reason: 'already' });
    expect((await pg`SELECT referrer_user_id FROM referrals WHERE referred_user_id = ${b.userId}`)[0].referrer_user_id).toBe(first.referrer_user_id);
  });

  dbTest('a malformed or unknown code is ignored and the signup succeeds', async () => {
    for (const cookie of ['pt_ref=<script>', 'pt_ref=zzzz9999zzzz', 'pt_ref=']) {
      const b = await signUp(mail('badcode'), { cookie, ref: '../../etc' });
      expect(b.status).toBe(200);
      expect(b.orgId).not.toBe('');
      await Bun.sleep(150);
      expect((await pg`SELECT 1 FROM referrals WHERE referred_user_id = ${b.userId}`).length).toBe(0);
    }
  });

  dbTest('a signup never fails because of a referral: with the referrals table gone, it still answers 200 with its org', async () => {
    const a = await signUp(mail('broken-referrer'));
    const code = (await api('GET', '/v1/referrals', a)).j.code;
    await pg`ALTER TABLE referrals RENAME TO referrals_gone_for_test`;
    let b: Awaited<ReturnType<typeof signUp>>;
    try {
      b = await signUp(mail('broken-referred'), { cookie: `pt_ref=${code}` });
      await Bun.sleep(300);
    } finally {
      await pg`ALTER TABLE referrals_gone_for_test RENAME TO referrals`;
    }
    expect(b!.status).toBe(200);
    expect(b!.orgId).toMatch(/^org_/);
    expect((await pg`SELECT 1 FROM referrals WHERE referred_user_id = ${b!.userId}`).length).toBe(0);
  });
});

// ── accrual ───────────────────────────────────────────────────────────────

describe('earnings from real payments', () => {
  dbTest('a card purchase (the webhook path) earns 10% of the cash, pending; a refund reverses it in proportion', async () => {
    const { a, b } = await pair('purchase');
    const p = await purchase(b.orgId, 10_000);                       // $100
    const e = await earningFor(p.ledgerId);
    expect(e).toMatchObject({ kind: 'commission', state: 'pending', referrer_user_id: a.userId, cash_cents: 10_000, rate_bp: 1000 });
    expect(Number(e.amount_micros)).toBe(10_000_000);                // $10
    const half = await refund(p.piId, p.sessionId, 5_000);           // $50 back
    expect(half).toBeDefined();
    const r1 = await earningFor(half!);
    expect(r1).toMatchObject({ kind: 'reversal', payment_ledger_id: p.ledgerId, state: 'pending', note: 'refund' });
    expect(Number(r1.amount_micros)).toBe(-5_000_000);
    const rest = await refund(p.piId, p.sessionId, 5_000);
    expect(Number((await earningFor(rest!)).amount_micros)).toBe(-5_000_000);
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ earned_micros: 0, pending_micros: 0, paying: 1 });
  });

  dbTest('an automatic top-up earns too; a chargeback reverses it and a won dispute puts it back', async () => {
    const { b } = await pair('topup');
    const pi = uid('pi');
    const t = await credits.applyCreditAdjustment({
      orgId: b.orgId, amountMicros: 50_000_000, cashDeltaCents: 5_000, type: 'topup', idempotencyKey: `topup:${uid('ta')}`,
      externalRef: pi, description: 'Auto top-up', actorType: 'system', metadata: { topup_attempt_id: uid('ta'), payment_intent: pi },
    });
    await R.accrueReferralEarnings(b.orgId);
    expect(Number((await earningFor(t.ledgerId!)).amount_micros)).toBe(5_000_000);
    const dp = uid('dp');
    const w = await credits.applyCreditAdjustment({
      orgId: b.orgId, amountMicros: -50_000_000, cashDeltaCents: -5_000, type: 'dispute', idempotencyKey: `dispute:${dp}:withdrawn`,
      externalRef: dp, description: 'Chargeback', actorType: 'stripe', metadata: { dispute: dp, kind: 'withdrawn', payment_intent: pi },
    });
    await R.accrueReferralEarnings(b.orgId);
    expect(await earningFor(w.ledgerId!)).toMatchObject({ kind: 'reversal', note: 'chargeback' });
    expect(Number((await earningFor(w.ledgerId!)).amount_micros)).toBe(-5_000_000);
    const back = await credits.applyCreditAdjustment({
      orgId: b.orgId, amountMicros: 50_000_000, cashDeltaCents: 5_000, type: 'dispute', idempotencyKey: `dispute:${dp}:reinstated`,
      externalRef: dp, description: 'Chargeback reversed', actorType: 'stripe', metadata: { dispute: dp, kind: 'reinstated', payment_intent: pi },
    });
    await R.accrueReferralEarnings(b.orgId);
    expect(Number((await earningFor(back.ledgerId!)).amount_micros)).toBe(5_000_000);
  });

  dbTest('trial, grant and promotion credit earn nothing, even with a cash figure passed', async () => {
    await setCfg(C.K.TRIAL_CREDIT_USD, 10);
    try {
      const { b } = await pair('trial');
      await credits.grantTrialCredits(b.orgId);
      await credits.applyCreditAdjustment({ orgId: b.orgId, amountMicros: 20_000_000, cashDeltaCents: 2_000, type: 'promotion', idempotencyKey: uid('promo') });
      await credits.applyCreditAdjustment({ orgId: b.orgId, amountMicros: 5_000_000, type: 'grant', idempotencyKey: uid('grant') });
      await R.accrueReferralEarnings(b.orgId);
      expect((await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${b.orgId}`)[0].n).toBe(3);
      expect(await earnings(b.orgId)).toEqual([]);
      expect(await R.orgsNeedingAccrual(10_000)).not.toContain(b.orgId);
    } finally { await resetCfg(C.K.TRIAL_CREDIT_USD); }
  });

  dbTest('a payment after the window earns nothing (void, window_ended) and the account shows window ended', async () => {
    const { a, b } = await pair('window');
    await pg`UPDATE referrals SET created_at = now() - interval '13 months' WHERE referred_org_id = ${b.orgId}`;
    const p = await purchase(b.orgId, 10_000);
    expect(await earningFor(p.ledgerId)).toMatchObject({ state: 'void', note: 'window_ended' });
    expect(Number((await earningFor(p.ledgerId)).amount_micros)).toBe(0);
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.referred[0].status).toBe('window_ended');
    expect(s.j.stats.earned_micros).toBe(0);
  });

  dbTest('the cap holds per referred account, and a refund frees headroom again', async () => {
    await setCfg(C.K.REFERRAL_CAP_USD, 15);
    try {
      const { a, b } = await pair('cap');
      const p1 = await purchase(b.orgId, 10_000);
      expect(Number((await earningFor(p1.ledgerId)).amount_micros)).toBe(10_000_000);
      const p2 = await purchase(b.orgId, 10_000);
      expect(await earningFor(p2.ledgerId)).toMatchObject({ state: 'pending', note: 'capped' });
      expect(Number((await earningFor(p2.ledgerId)).amount_micros)).toBe(5_000_000);
      const p3 = await purchase(b.orgId, 10_000);
      expect(await earningFor(p3.ledgerId)).toMatchObject({ state: 'void', note: 'capped' });
      expect((await api('GET', '/v1/referrals', a)).j.referred[0].status).toBe('capped');
      const r = await refund(p1.piId, p1.sessionId, 10_000);
      expect(Number((await earningFor(r!)).amount_micros)).toBe(-10_000_000);
      const p4 = await purchase(b.orgId, 10_000);
      expect(Number((await earningFor(p4.ledgerId)).amount_micros)).toBe(10_000_000);
      expect((await api('GET', '/v1/referrals', a)).j.stats.earned_micros).toBe(15_000_000);
    } finally { await resetCfg(C.K.REFERRAL_CAP_USD); }
  });

  dbTest('replay-safe: a redelivered webhook and five concurrent accruals write one earning per ledger row', async () => {
    const { a, b } = await pair('replay');
    const p = await purchase(b.orgId, 2_500);
    await webhook.grantFromCheckoutSession(p.event);
    await Promise.all(Array.from({ length: 5 }, () => R.accrueReferralEarnings(b.orgId)));
    await R.reconcileReferrals();
    const rows = await earnings(b.orgId);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].amount_micros)).toBe(2_500_000);
    expect((await api('GET', '/v1/referrals', a)).j.stats.earned_micros).toBe(2_500_000);
  });

  dbTest('the same card, or the same Stripe customer, as the referrer is rejected for review and never counted', async () => {
    const { a, b } = await pair('samecard');
    const fp = uid('fp');
    await pg`INSERT INTO billing_payment_methods (id, org_id, stripe_payment_method_id, stripe_customer_id, fingerprint, brand, last4)
             VALUES (${uid('bpm')}, ${a.orgId}, ${uid('pm')}, ${uid('cus')}, ${fp}, 'visa', '4242'),
                    (${uid('bpm')}, ${b.orgId}, ${uid('pm')}, ${uid('cus')}, ${fp}, 'visa', '4242')`;
    const p = await purchase(b.orgId, 10_000);
    expect(await earningFor(p.ledgerId)).toMatchObject({ state: 'rejected_self', note: 'same_card' });
    expect((await api('GET', '/v1/referrals', a)).j.stats.earned_micros).toBe(0);

    const two = await pair('samecus');
    const cus = uid('cus');
    await pg`INSERT INTO billing_customers (org_id, stripe_customer_id) VALUES (${two.a.orgId}, ${cus})`;
    R.referralHooks.paymentCard = async () => ({ fingerprint: null, customer: cus });
    try {
      const q = await purchase(two.b.orgId, 10_000);
      expect(await earningFor(q.ledgerId)).toMatchObject({ state: 'rejected_self', note: 'same_customer' });
      // a refund of a rejected payment reverses nothing
      const r = await refund(q.piId, q.sessionId, 10_000);
      expect(await earningFor(r!)).toMatchObject({ state: 'void', note: 'no_commission' });
    } finally { R.referralHooks.paymentCard = async () => null; }
  });

  dbTest('the reconcile sweep accrues a cash row the write path missed', async () => {
    const { b } = await pair('sweep');
    // written straight to the ledger: no hook ran
    const t = await credits.applyCreditAdjustment({
      orgId: b.orgId, amountMicros: 30_000_000, cashDeltaCents: 3_000, type: 'topup', idempotencyKey: `topup:${uid('ta')}`,
      externalRef: uid('pi'), actorType: 'system', metadata: {},
    });
    expect(await R.orgsNeedingAccrual(10_000)).toContain(b.orgId);
    const r = await R.reconcileReferrals();
    expect(r.written).toBeGreaterThanOrEqual(1);
    expect(Number((await earningFor(t.ledgerId!)).amount_micros)).toBe(3_000_000);
    expect(await R.orgsNeedingAccrual(10_000)).not.toContain(b.orgId);
  });
});

// ── hold ──────────────────────────────────────────────────────────────────

describe('the hold', () => {
  dbTest('an earning stays on hold for hold_days, then becomes available on the next read', async () => {
    const { a, b } = await pair('hold');
    const p = await purchase(b.orgId, 10_000);
    await earningFor(p.ledgerId);
    let s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ pending_micros: 10_000_000, available_micros: 0 });
    expect(s.j.terms.hold_days).toBe(30);
    await pg`UPDATE referral_earnings SET hold_from = now() - interval '29 days' WHERE source_ledger_id = ${p.ledgerId}`;
    expect((await api('GET', '/v1/referrals', a)).j.stats.available_micros).toBe(0);
    await pg`UPDATE referral_earnings SET hold_from = now() - interval '31 days' WHERE source_ledger_id = ${p.ledgerId}`;
    s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ pending_micros: 0, available_micros: 10_000_000 });
    expect((await earningFor(p.ledgerId)).available_at).not.toBeNull();
  });
});

// ── payouts ───────────────────────────────────────────────────────────────

/** A referrer whose `cents` of referred purchases are already available. */
async function funded(tag: string, cents: number) {
  const x = await pair(tag);
  await purchase(x.b.orgId, cents);
  await settle(() => earnings(x.b.orgId), (r) => r.length > 0);
  await pg`UPDATE referral_earnings SET hold_from = now() - interval '40 days' WHERE referred_org_id = ${x.b.orgId}`;
  return x;
}

describe('payouts', () => {
  dbTest('under the minimum is refused with the amounts; the screen says it cannot request', async () => {
    const { a } = await funded('min', 10_000);   // $10 available, minimum $25
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats.available_micros).toBe(10_000_000);
    expect(s.j.can_request).toBe(false);
    const r = await api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'pay@example.com' });
    expect(r.status).toBe(400);
    expect(r.j).toMatchObject({ code: 'below_minimum', available_micros: 10_000_000, min_micros: 25_000_000 });
  });

  dbTest('PayPal: one open request; the team and the user are emailed with the breakdown and the admin link', async () => {
    const { a } = await funded('paypal', 30_000);   // $300 paid: $30 available
    mails.length = 0;
    const r = await api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'pay@example.com', amount_micros: 999_000_000 });
    expect(r.status).toBe(201);
    expect(r.j.payout).toMatchObject({ method: 'paypal', state: 'requested', amount_micros: 30_000_000, payout_email: 'pay@example.com' });
    const again = await api('POST', '/v1/referrals/payouts', a, { method: 'bank', email: 'pay@example.com' });
    expect(again.status).toBe(409);
    expect(again.j.code).toBe('payout_open');
    await settle(async () => mails.length, (n) => n >= 2);
    const team = mails.find((m) => m.to === 'team@platinum.test');
    expect(team.subject).toContain('$30.00');
    expect(team.text).toContain('pay@example.com');
    expect(team.text).toContain('PayPal');
    expect(team.text).toContain('commission');
    expect(team.text).toContain('/_admin#orgs/referral-payouts');
    expect(mails.find((m) => m.to === a.email).subject).toContain('$30.00');
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ available_micros: 0, in_payout_micros: 30_000_000 });
    expect(s.j.open_payout_id).toBe(r.j.payout.id);
    const [aud] = await pg`SELECT status, metadata FROM audit_events WHERE action = 'referral.payout_requested' AND resource_id = ${r.j.payout.id}`;
    expect(aud).toMatchObject({ status: 'ok' });
  });

  dbTest('the notify address follows referrals.payout_notify_email when set', async () => {
    await setCfg(C.K.REFERRAL_PAYOUT_NOTIFY_EMAIL, 'payouts@platinum.test');
    try {
      expect(R.payoutNotifyEmail()).toBe('payouts@platinum.test');
    } finally { await resetCfg(C.K.REFERRAL_PAYOUT_NOTIFY_EMAIL); }
    expect(R.payoutNotifyEmail()).toBe('team@platinum.test');
  });

  dbTest('two concurrent requests spend the balance once', async () => {
    const { a } = await funded('race', 40_000);   // $400 paid: $40 available
    const rs = await Promise.all([
      api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'pay@example.com' }),
      api('POST', '/v1/referrals/payouts', a, { method: 'bank', email: 'pay@example.com' }),
      api('POST', '/v1/referrals/payouts', a, { method: 'credits', org_id: a.orgId }),
    ]);
    expect(rs.filter((r) => r.status === 201).length).toBe(1);
    expect(rs.filter((r) => r.status === 409 || r.status === 400).length).toBe(2);
    const ps = await pg`SELECT amount_micros FROM referral_payouts WHERE user_id = ${a.userId}`;
    expect(ps.length).toBe(1);
    expect(Number(ps[0].amount_micros)).toBe(40_000_000);
    const [sum] = await pg`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS s FROM referral_earnings WHERE referrer_user_id = ${a.userId} AND state IN ('in_payout', 'paid')`;
    expect(Number(sum.s)).toBe(40_000_000);
  });

  dbTest('credits: instant, a "Referral credit" grant to the chosen org, idempotent on its key, never twice', async () => {
    const { a } = await funded('credits', 30_000);
    const key = uid('idem').replace(/[^A-Za-z0-9_-]/g, '');
    const r = await api('POST', '/v1/referrals/payouts', a, { method: 'credits', org_id: a.orgId, idempotency_key: key });
    expect(r.status).toBe(201);
    expect(r.j.payout).toMatchObject({ method: 'credits', state: 'paid', amount_micros: 30_000_000, target_org_id: a.orgId });
    const led = await pg`SELECT type, description, amount_micros, cash_delta_cents, idempotency_key FROM credit_ledger
                          WHERE org_id = ${a.orgId} AND description = 'Referral credit'`;
    expect(led.length).toBe(1);
    expect(led[0]).toMatchObject({ type: 'grant', cash_delta_cents: null, idempotency_key: `referral-payout:${r.j.payout.id}` });
    expect(Number(led[0].amount_micros)).toBe(30_000_000);
    const replay = await api('POST', '/v1/referrals/payouts', a, { method: 'credits', org_id: a.orgId, idempotency_key: key });
    expect(replay.status).toBe(200);
    expect(replay.j).toMatchObject({ replay: true, payout: { id: r.j.payout.id } });
    const second = await api('POST', '/v1/referrals/payouts', a, { method: 'credits', org_id: a.orgId });
    expect(second.status).toBe(400);
    expect(second.j.code).toBe('nothing_available');
    expect((await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${a.orgId} AND description = 'Referral credit'`)[0].n).toBe(1);
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ available_micros: 0, paid_micros: 30_000_000 });
    // a referral credit is not cash: it earns no one a commission
    await R.accrueReferralEarnings(a.orgId);
    expect((await pg`SELECT count(*)::int AS n FROM referral_earnings WHERE referred_org_id = ${a.orgId}`)[0].n).toBe(0);
  });

  dbTest('credits go only to an org the user belongs to; a body amount is ignored', async () => {
    const { a } = await funded('credorg', 30_000);
    const other = await signUp(mail('credorg-other'));
    const r = await api('POST', '/v1/referrals/payouts', a, { method: 'credits', org_id: other.orgId });
    expect(r.status).toBe(400);
    expect(r.j.code).toBe('invalid_org');
    const bad = await api('POST', '/v1/referrals/payouts', a, { method: 'paypal' });
    expect(bad.status).toBe(400);
  });
});

// ── admin ─────────────────────────────────────────────────────────────────

describe('admin', () => {
  let admin: Session;
  const adminSession = async () => {
    if (admin) return admin;
    const s = await signUp(mail('admin'));
    await pg`UPDATE bauth_user SET role = 'admin' WHERE id = ${s.userId}`;
    admin = s;
    return s;
  };

  dbTest('paid: earnings move to paid, the reference is kept, audited; a second decision is refused', async () => {
    const { a } = await funded('adminpaid', 30_000);
    const req = await api('POST', '/v1/referrals/payouts', a, { method: 'bank', email: 'bank@example.com' });
    const id = req.j.payout.id;
    const ad = await adminSession();
    const list = await api('GET', '/internal/admin/referral-payouts?state=requested', ad);
    expect(list.status).toBe(200);
    expect(list.j.payouts.find((p: any) => p.id === id)).toMatchObject({ user_email: a.email, method: 'bank', earnings: 1 });
    expect(list.j.totals.length).toBeGreaterThan(0);
    const one = await api('GET', `/internal/admin/referral-payouts/${id}`, ad);
    expect(one.j.earnings[0]).toMatchObject({ kind: 'commission', state: 'in_payout', amount_micros: 30_000_000 });
    const paid = await api('POST', `/internal/admin/referral-payouts/${id}/paid`, ad, { reference: 'wire 2026-11-17 #42' });
    expect(paid.status).toBe(200);
    expect(paid.j.payout).toMatchObject({ state: 'paid', reference: 'wire 2026-11-17 #42' });
    expect((await pg`SELECT state FROM referral_earnings WHERE payout_id = ${id}`).map((r: any) => r.state)).toEqual(['paid']);
    const [aud] = await pg`SELECT actor_user_id, metadata FROM audit_events WHERE action = 'referral.payout_paid' AND resource_id = ${id}`;
    expect(aud.actor_user_id).toBe(ad.userId);
    expect(aud.metadata.reference).toBe('wire 2026-11-17 #42');
    const twice = await api('POST', `/internal/admin/referral-payouts/${id}/reject`, ad, { reason: 'late' });
    expect(twice.status).toBe(409);
    expect((await api('GET', '/v1/referrals', a)).j.stats.paid_micros).toBe(30_000_000);
  });

  dbTest('rejected: earnings return to available with the reason, and can be requested again', async () => {
    const { a } = await funded('adminrej', 30_000);
    const req = await api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'p@example.com' });
    const ad = await adminSession();
    const rej = await api('POST', `/internal/admin/referral-payouts/${req.j.payout.id}/reject`, ad, { reason: 'PayPal account not found' });
    expect(rej.status).toBe(200);
    expect(rej.j.payout).toMatchObject({ state: 'rejected', reject_reason: 'PayPal account not found' });
    const s = await api('GET', '/v1/referrals', a);
    expect(s.j.stats).toMatchObject({ available_micros: 30_000_000, in_payout_micros: 0 });
    expect(s.j.payouts[0]).toMatchObject({ state: 'rejected', reject_reason: 'PayPal account not found' });
    expect((await pg`SELECT 1 FROM audit_events WHERE action = 'referral.payout_rejected' AND resource_id = ${req.j.payout.id}`).length).toBe(1);
    const again = await api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'right@example.com' });
    expect(again.status).toBe(201);
  });

  dbTest('a non-admin session is refused every admin route', async () => {
    const u = await signUp(mail('notadmin'));
    expect((await api('GET', '/internal/admin/referral-payouts', u)).status).toBe(403);
    expect((await api('POST', '/internal/admin/referral-payouts/rp_01ARZ3NDEKTSV4RRFFQ69G5FAV/paid', u, { reference: 'x' })).status).toBe(403);
    expect((await api('POST', '/internal/admin/referral-payouts/reconcile', u)).status).toBe(403);
  });
});

// ── authorization ─────────────────────────────────────────────────────────

describe('authorization', () => {
  dbTest('a user sees only their own referrals, earnings and payouts', async () => {
    const { a, b } = await funded('authz', 30_000);
    await api('POST', '/v1/referrals/payouts', a, { method: 'paypal', email: 'mine@example.com' });
    const theirs = await api('GET', '/v1/referrals', b);
    expect(theirs.status).toBe(200);
    expect(theirs.j.code).not.toBe((await api('GET', '/v1/referrals', a)).j.code);
    expect(theirs.j.stats).toMatchObject({ signups: 0, earned_micros: 0, available_micros: 0 });
    expect(theirs.j.referred).toEqual([]);
    expect(theirs.j.payouts).toEqual([]);
    expect(JSON.stringify(theirs.j)).not.toContain('mine@example.com');
    // the referred user cannot spend the referrer's balance
    const steal = await api('POST', '/v1/referrals/payouts', b, { method: 'credits', org_id: b.orgId });
    expect(steal.j.code).toBe('nothing_available');
    // the referrer never sees the referred user's address in clear
    expect(JSON.stringify((await api('GET', '/v1/referrals', a)).j)).not.toContain(b.email);
  });

  dbTest('signed out is 401; an API key or impersonated session cannot read or pay out', async () => {
    expect((await api('GET', '/v1/referrals', null)).status).toBe(401);
    const { referralsRoute } = await import('./api/referrals');
    const keyed = new Hono<{ Variables: { auth: any } }>();
    keyed.use('*', async (c, next) => { c.set('auth', { orgId: 'org_x', apiKeyId: 'key_x', userId: 'usr_x', role: 'org', scopes: ['*'] }); await next(); });
    keyed.route('/', referralsRoute);
    expect((await keyed.request('/')).status).toBe(403);
    const pay = await keyed.request('/payouts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'credits', org_id: 'org_x' }) });
    expect(pay.status).toBe(403);
    expect(((await pay.json()) as any).code).toBe('session_required');
    const imp = new Hono<{ Variables: { auth: any } }>();
    imp.use('*', async (c, next) => { c.set('auth', { orgId: 'org_x', apiKeyId: null, sessionId: 's', userId: 'usr_x', role: 'org', impersonatedBy: 'usr_admin' }); await next(); });
    imp.route('/', referralsRoute);
    const ip = await imp.request('/payouts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'credits', org_id: 'org_x' }) });
    expect(ip.status).toBe(403);
  });

  dbTest('a landing is counted per code per day for a real code, and the answer never says whether a code exists', async () => {
    const a = await signUp(mail('hits'));
    const code = (await api('GET', '/v1/referrals', a)).j.code;
    const real = await api('POST', '/v1/referrals/hit', null, { code: code.toUpperCase() });
    const fake = await api('POST', '/v1/referrals/hit', null, { code: 'zzzz2222' });
    expect(real).toEqual({ status: 202, j: { ok: true } });
    expect(fake).toEqual({ status: 202, j: { ok: true } });
    expect((await pg`SELECT count(*)::int AS n FROM referral_hits WHERE code = 'zzzz2222'`)[0].n).toBe(0);
    expect((await api('GET', '/v1/referrals', a)).j.stats.landings_30d).toBe(1);
  });
});
