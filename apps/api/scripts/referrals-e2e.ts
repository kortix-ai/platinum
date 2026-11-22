// The referral program end to end, through a REAL web server and the REAL API code:
//
//   1. visit /?r=CODE on the web origin: the proxy answers 307 and sets pt_ref
//   2. sign up through the web origin (Next rewrites /api/auth/* to this API):
//      attributed, by the cookie or by the `ref` body fallback
//   3. a Stripe purchase through grantFromCheckoutSession: an earning, pending
//   4. referrals.hold_days set to 0: the earning is available
//   5. a PayPal payout request: the team email and the user email are captured
//   6. an admin marks it paid: the earnings are paid
//
// The web origin is a `next dev` of apps/web started with NEXT_PUBLIC_API_ORIGIN
// pointing at API_PORT, so the browser-facing path is the production one:
// proxy.ts, then the rewrite, then better-auth and the /v1 routes. The API is
// composed here the way server.ts mounts it (better-auth, the session
// authenticator, the referral routes, the admin routes, the cash hook), on a
// throwaway database. Emails are captured, never sent.
//
// `--before` runs steps 1 and 2 against a tree WITHOUT the feature (pass that
// tree's apps/api/src as --api-src and point WEB_URL at its web): it counts what
// the same landings and signups produce there.
//
//   cd apps/api
//   DATABASE_URL=postgres://…/platinum_test WEB_URL=http://localhost:3123 API_PORT=18787 \
//     bun scripts/referrals-e2e.ts [--n 6] [--before --api-src <tree>/apps/api/src] [--out result.json]
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { Hono } from 'hono';

const arg = (name: string, dflt?: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const BEFORE = process.argv.includes('--before');
const N = Number(arg('--n', '6'));
const SRC = resolve(arg('--api-src', resolve(import.meta.dir, '..', 'src'))!);
const OUT = arg('--out');
const WEB = (process.env.WEB_URL ?? 'http://localhost:3123').replace(/\/$/, '');
const API_PORT = Number(process.env.API_PORT ?? 18787);
const API = `http://localhost:${API_PORT}`;
const DB = process.env.DATABASE_URL ?? '';

const host = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
const dbName = (() => { try { return new URL(DB).pathname.slice(1); } catch { return ''; } })();
if (!(host === 'localhost' || host === '127.0.0.1' || /(^|[^a-z0-9])test([^a-z0-9]|$)/.test(dbName))) {
  console.error('referrals-e2e: DATABASE_URL must be a throwaway database (a loopback host or a *test* database name)');
  process.exit(2);
}

// A local test process, like `bun test` (bootSecrets.ts: no production ADMIN_TOKEN needed).
process.env.NODE_ENV ??= 'test';
process.env.PT_AUTH_BASE_URL = API;
process.env.PT_PUBLIC_API_URL = API;
process.env.PT_PUBLIC_APP_ORIGIN = WEB;
process.env.PT_AUTH_TRUSTED_ORIGINS = `${WEB},${API}`;
process.env.PT_BAUTH_SECRET ??= 'referrals-e2e-'.padEnd(64, 'x');   // test-only, never a credential
process.env.PT_SIGNUP_MODE = 'open';
process.env.CONTACT_INBOX = 'team@platinum.test';

const pg = postgres(DB, { max: 4 });
const RUN = Date.now().toString(36);
const steps: { step: string; ok: boolean; detail: string }[] = [];
const record = (step: string, ok: boolean, detail: string) => { steps.push({ step, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${step}: ${detail}`); };
const users: string[] = [];
const orgs: string[] = [];
const mails: any[] = [];

const { auth } = await import(`${SRC}/auth/index.ts`);
const { authenticateRequest } = await import(`${SRC}/auth.ts`);
const C = await import(`${SRC}/config.ts`);
await C.loadConfig();
let R: any = null, routes: any = null, admin: any = null;
try {
  R = await import(`${SRC}/referrals.ts`);
  routes = await import(`${SRC}/api/referrals.ts`);
  admin = await import(`${SRC}/api/referralsAdmin.ts`);
} catch (e: any) {
  if (!BEFORE) throw e;
  console.log(`(before) no referral modules in ${SRC}: ${String(e?.message ?? e).split('\n')[0]}`);
}
if (R) {
  const { setAfterCashMoved } = await import(`${SRC}/referralHook.ts`);
  setAfterCashMoved(R.accrueAfterCash);          // what server.ts registers at boot
  R.referralHooks.sendEmail = async (a: any) => { mails.push(a); return { sent: true, status: 200 }; };
}

const app = new Hono<{ Variables: { auth: any } }>();
const authn = async (c: any, next: any) => {
  const a = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
  if (!a) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', a);
  await next();
};
if (routes) app.route('/v1/referrals', routes.referralsPublicRoute);
app.use('/v1/*', authn);
if (routes) app.route('/v1/referrals', routes.referralsRoute);
app.use('/internal/*', authn);
if (admin) app.route('/internal/admin/referral-payouts', admin.referralsAdminRoute);
const server = Bun.serve({ port: API_PORT, fetch: (req) => (new URL(req.url).pathname.startsWith('/api/auth') ? auth.handler(req) : app.fetch(req)) });

// ── a tiny cookie jar per visitor ─────────────────────────────────────────
class Jar {
  m = new Map<string, string>();
  take(r: Response) {
    for (const line of r.headers.getSetCookie()) {
      const [kv, ...attrs] = line.split(';');
      const [k, v] = [kv.slice(0, kv.indexOf('=')).trim(), kv.slice(kv.indexOf('=') + 1).trim()];
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || v === '') this.m.delete(k); else this.m.set(k, v);
    }
  }
  header() { return [...this.m].map(([k, v]) => `${k}=${v}`).join('; '); }
}
async function web(path: string, jar: Jar | null, init: RequestInit = {}) {
  const r = await fetch(`${WEB}${path}`, {
    redirect: 'manual', ...init,
    headers: { origin: WEB, 'content-type': 'application/json', 'user-agent': 'referrals-e2e/1', ...(jar?.header() ? { cookie: jar.header() } : {}), ...(init.headers ?? {}) },
  });
  jar?.take(r);
  return r;
}
const json = async (r: Response) => { try { return await r.json(); } catch { return null; } };
async function settle<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 4000): Promise<T> {
  const until = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < until) { await Bun.sleep(50); v = await read(); }
  return v;
}

async function signUp(email: string, jar: Jar, ref?: string) {
  const r = await web('/api/auth/sign-up/email', jar, {
    method: 'POST', body: JSON.stringify({ email, password: 'correct horse battery staple', name: 'E2E', ...(ref ? { ref } : {}) }),
  });
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  if (u) users.push(u.id);
  const [m] = u ? await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id} AND role = 'owner' LIMIT 1` : [];
  if (m) orgs.push(m.organization_id);
  return { status: r.status, userId: u?.id as string, orgId: m?.organization_id as string };
}

const result: any = { mode: BEFORE ? 'before' : 'after', web: WEB, n: N };
try {
  const up = await fetch(`${WEB}/`, { method: 'HEAD' }).then((r) => r.status).catch(() => 0);
  record('web_up', up > 0 && up < 500, `HEAD ${WEB}/ -> ${up}`);

  // ── the referrer and their code ──
  const refJar = new Jar();
  const referrer = await signUp(`e2e.referrer.${RUN}@example.com`, refJar);
  record('referrer_signup', referrer.status === 200, `sign-up through ${WEB} -> ${referrer.status}`);
  let code: string;
  if (routes) {
    const g = await json(await web('/v1/referrals', refJar));
    code = g?.code;
    record('code_lazily_made', /^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/.test(code ?? ''), `GET /v1/referrals -> code ${code}, links ${JSON.stringify(g?.links)}`);
  } else {
    code = `e2e${RUN}`.slice(0, 12).toLowerCase().replace(/[^a-z0-9]/g, 'x');
    await pg`INSERT INTO referral_codes (user_id, code) VALUES (${referrer.userId}, ${code}) ON CONFLICT DO NOTHING`;
    record('code_lazily_made', false, `no GET /v1/referrals in this tree: wrote ${code} straight to referral_codes so the links are well formed`);
  }

  const short = await web(`/r/${code.toUpperCase()}`, null);
  record('short_link', short.status === 307 && (short.headers.get('location') ?? '').endsWith(`/?r=${code}`), `/r/${code.toUpperCase()} -> ${short.status} ${short.headers.get('location')}`);

  // ── N visitors: land, then sign up ──
  let cookieSet = 0, attributed = 0;
  for (let i = 0; i < N; i++) {
    const viaBody = i >= Math.ceil((N * 2) / 3);   // the last third: cookies blocked, the dashboard sends `ref`
    const jar = new Jar();
    const land = await web(`/pricing?utm_source=e2e&r=${code}`, jar);
    const loc = land.headers.get('location') ?? '';
    const gotCookie = jar.m.get('pt_ref') === code;
    if (gotCookie) cookieSet++;
    const hit = jar.m.get('pt_ref_hit');
    // what the layout's capture script does in a browser (lib/referral.ts REF_CAPTURE_SCRIPT)
    if (hit) { await web('/v1/referrals/hit', null, { method: 'POST', body: JSON.stringify({ code: hit }), credentials: 'omit' }); jar.m.delete('pt_ref_hit'); }
    if (viaBody) jar.m.delete('pt_ref');
    const s = await signUp(`e2e.visitor${i}.${RUN}@example.com`, jar, viaBody ? hit ?? code : undefined);
    const row = await settle(async () => (await pg`SELECT referrer_user_id, source FROM referrals WHERE referred_user_id = ${s.userId ?? ''}`)[0] ?? null, (v) => v !== null, 2500);
    const ok = !!row && row.referrer_user_id === referrer.userId;
    if (ok) attributed++;
    record(`visitor_${i}`, s.status === 200 && ok,
      `landing ${land.status} -> ${loc || '(no redirect)'}, pt_ref ${gotCookie ? 'set' : 'not set'}; sign-up ${s.status} via ${viaBody ? 'body ref' : 'cookie'}; attributed ${ok ? `yes (${row.source})` : 'no'}`);
  }
  result.landing_cookie_set = cookieSet;
  result.attributed = attributed;
  record('attribution', attributed === N, `${attributed} of ${N} signups attributed to the referrer; pt_ref set on ${cookieSet} of ${N} landings`);

  if (!BEFORE && R) {
    const s1 = await json(await web('/v1/referrals', refJar));
    record('screen_counts', s1?.stats?.signups === N && s1?.stats?.landings_30d === N,
      `GET /v1/referrals: signups ${s1?.stats?.signups}, landings_30d ${s1?.stats?.landings_30d}, first referred ${s1?.referred?.[0]?.email}`);

    // ── a Stripe purchase by the first referred account ──
    const { createOrder, attachSession } = await import(`${SRC}/billingOrders.ts`);
    const { grantFromCheckoutSession } = await import(`${SRC}/api/stripeWebhook.ts`);
    const buyer = orgs[1];
    const sessionId = `cs_e2e_${RUN}`;
    const order = await createOrder({ orgId: buyer, packId: 'e2e', quotedChargeCents: 30_000, quotedCreditMicros: 300_000_000 });
    await attachSession(order.id, sessionId);
    await grantFromCheckoutSession({ id: `evt_e2e_${RUN}`, type: 'checkout.session.completed', data: { object: {
      id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 30_000, currency: 'usd', payment_intent: `pi_e2e_${RUN}`,
      metadata: { org_id: buyer, order_id: order.id } } } });
    const e = await settle(async () => (await pg`SELECT state, amount_micros FROM referral_earnings WHERE referred_org_id = ${buyer}`)[0] ?? null, (v) => v !== null);
    record('purchase_earning_pending', e?.state === 'pending' && Number(e?.amount_micros) === 30_000_000, `$300 purchase -> earning ${e?.state} ${Number(e?.amount_micros ?? 0) / 1e6} USD`);

    // ── the hold, overridden ──
    await C.setConfig(C.K.REFERRAL_HOLD_DAYS, 0, 'referrals-e2e');
    try {
      const s2 = await json(await web('/v1/referrals', refJar));
      record('hold_released', s2?.stats?.available_micros === 30_000_000 && s2?.can_request === true, `hold_days=0 -> available ${s2?.stats?.available_micros / 1e6} USD, can_request ${s2?.can_request}`);
    } finally { await C.resetConfig(C.K.REFERRAL_HOLD_DAYS, 'referrals-e2e'); }

    // ── the payout request ──
    const pr = await web('/v1/referrals/payouts', refJar, { method: 'POST', body: JSON.stringify({ method: 'paypal', email: 'paypal.e2e@example.com' }) });
    const pj = await json(pr);
    const mailsOk = await settle(async () => mails.length, (n) => n >= 2);
    const team = mails.find((m) => m.to === 'team@platinum.test');
    const user = mails.find((m) => m.to === `e2e.referrer.${RUN}@example.com`);
    record('payout_requested', pr.status === 201 && pj?.payout?.state === 'requested' && pj?.payout?.amount_micros === 30_000_000,
      `POST /v1/referrals/payouts -> ${pr.status} ${pj?.payout?.state} ${pj?.payout?.amount_micros / 1e6} USD`);
    record('payout_emails', mailsOk >= 2 && !!team && !!user && team.text.includes('paypal.e2e@example.com') && team.text.includes('/_admin#orgs/referral-payouts'),
      `captured ${mailsOk}: team "${team?.subject}", user "${user?.subject}"`);

    // ── the admin marks it paid ──
    const adminJar = new Jar();
    const ad = await signUp(`e2e.admin.${RUN}@example.com`, adminJar);
    await pg`UPDATE bauth_user SET role = 'admin' WHERE id = ${ad.userId}`;
    const list = await json(await web('/internal/admin/referral-payouts?state=requested', adminJar));
    const listed = list?.payouts?.some((p: any) => p.id === pj?.payout?.id);
    const paid = await web(`/internal/admin/referral-payouts/${pj?.payout?.id}/paid`, adminJar, { method: 'POST', body: JSON.stringify({ reference: `PP-E2E-${RUN}` }) });
    const states = (await pg`SELECT state FROM referral_earnings WHERE payout_id = ${pj?.payout?.id ?? ''}`).map((r: any) => r.state);
    const s3 = await json(await web('/v1/referrals', refJar));
    record('admin_paid', listed && paid.status === 200 && states.length > 0 && states.every((s: string) => s === 'paid') && s3?.stats?.paid_micros === 30_000_000,
      `listed ${listed}; POST paid -> ${paid.status}; earnings ${JSON.stringify(states)}; referrer paid ${s3?.stats?.paid_micros / 1e6} USD`);
    const audits = await pg`SELECT action FROM audit_events WHERE resource_id = ${pj?.payout?.id ?? ''} ORDER BY created_at`;
    record('audited', audits.some((a: any) => a.action === 'referral.payout_requested') && audits.some((a: any) => a.action === 'referral.payout_paid'),
      `audit rows: ${audits.map((a: any) => a.action).join(', ')}`);
  }
} catch (e: any) {
  record('crash', false, String(e?.stack ?? e).slice(0, 600));
} finally {
  result.ok = steps.every((s) => s.ok || (BEFORE && s.step !== 'web_up' && s.step !== 'referrer_signup'));
  result.steps = steps;
  console.log(JSON.stringify({ mode: result.mode, attributed: result.attributed, of: N, landing_cookie_set: result.landing_cookie_set, ok: result.ok }));
  if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 2));
  // cleanup: everything this run made
  try {
    if (users.length) {
      await pg`DELETE FROM referral_earnings WHERE referrer_user_id IN ${pg(users)}`;
      await pg`DELETE FROM referral_payouts WHERE user_id IN ${pg(users)}`;
      await pg`DELETE FROM referrals WHERE referrer_user_id IN ${pg(users)} OR referred_user_id IN ${pg(users)}`;
      const codes = (await pg`SELECT code FROM referral_codes WHERE user_id IN ${pg(users)}`).map((r: any) => r.code);
      if (codes.length) await pg`DELETE FROM referral_hits WHERE code IN ${pg(codes)}`;
      await pg`DELETE FROM referral_codes WHERE user_id IN ${pg(users)}`;
    }
    const { flushAudit } = await import(`${SRC}/audit.ts`);
    await flushAudit();
    for (const o of orgs) {
      for (const t of ['audit_events', 'credit_ledger', 'credit_accounts', 'billing_orders']) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
    }
    for (const u of users) {
      await pg`DELETE FROM audit_events WHERE actor_user_id = ${u}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_user WHERE id = ${u}`;
    }
    if (orgs.length) await pg`DELETE FROM bauth_organization WHERE id IN ${pg(orgs)}`;
  } catch (e: any) { console.warn(`cleanup: ${e?.message ?? e}`); }
  server.stop(true);
  await pg.end();
  process.exit(result.ok ? 0 : 1);
}
