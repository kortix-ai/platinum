import { afterAll, beforeAll, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { db, url } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { _resetAnalyticsCache } from '../analyticsCache';
import { readGrowth, type GrowthReport } from '../adminGrowth';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { adminGrowthRoute } from './adminGrowth';

// Owned fixtures only: every assertion reads rows this file made (ids carry `tag`).
// The report also lists other suites' users; nothing here depends on them.
const tag = randomUUID().slice(0, 8);
const H = 3600_000;
const now = Date.now();
const at = (hoursAgo: number) => new Date(now - hoursAgo * H);
const disposable = isDisposableTestDatabaseUrl(url) && !GLOBAL_DB_IS_SEPARATE;
const pg = intPg(2);

const id = (p: string) => `${p}_growth_${tag}`;
const U = {
  admin: id('u_admin'), alias: id('u_alias'), back: id('u_back'), gone: id('u_gone'), fresh: id('u_fresh'), joiner: id('u_join'),
};
const O = { back: id('o_back'), gone: id('o_gone'), fresh: id('o_fresh'), old: id('o_old') };
const promoId = id('promo');
const cardId = `g${tag.replace(/[^a-km-np-z2-9]/g, 'a').slice(0, 5)}`.padEnd(6, 'a');
let templateId = '';
const sandboxIds: string[] = [];

async function user(uid: string, email: string, hoursAgo: number, opts: { role?: string; verified?: boolean } = {}) {
  await pg`INSERT INTO bauth_user (id, email, email_verified, role, created_at, updated_at)
           VALUES (${uid}, ${email}, ${opts.verified ?? true}, ${opts.role ?? null}, ${at(hoursAgo)}, ${at(hoursAgo)})`;
}
async function homeOrg(uid: string, oid: string, hoursAgo: number) {
  await makeOrg(pg, { id: oid });
  await pg`UPDATE bauth_organization SET created_at = ${at(hoursAgo)} WHERE id = ${oid}`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${id('m_' + uid)}, ${oid}, ${uid}, 'owner', ${at(hoursAgo)})`;
}
async function ledger(oid: string, type: string, micros: number, hoursAgo: number, extra: { stripe?: string; cash?: number } = {}) {
  await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description, stripe_event_id, cash_delta_cents, created_at)
           VALUES (${randomUUID()}, ${oid}, ${micros}, 0, ${type}, 'growth test', ${extra.stripe ?? null}, ${extra.cash ?? null}, ${at(hoursAgo)})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  expect(disposable).toBe(true);
  templateId = await makeTemplate(pg);
  // An admin, and a +alias of the admin's mailbox: both internal.
  await user(U.admin, `ops-${tag}@growthtest.io`, 400, { role: 'admin' });
  await user(U.alias, `ops-${tag}+trial@growthtest.io`, 30);
  // Signed up 72 h ago, active again 20 h ago through a session, paid $10, has the $5 sign-up credit,
  // claimed the promo, made two sandboxes, billed $2.50.
  await user(U.back, `back-${tag}@acme-growth.io`, 72);
  await homeOrg(U.back, O.back, 72);
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, created_at, updated_at)
           VALUES (${id('s1')}, ${U.back}, ${id('tok1')}, ${at(-24)}, ${at(72)}, ${at(72)}),
                  (${id('s2')}, ${U.back}, ${id('tok2')}, ${at(-24)}, ${at(21)}, ${at(20)})`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name, last_used_at)
           VALUES (${id('k1')}, ${O.back}, ${U.back}, ${id('pfx')}, ${id('hash')}, '["*"]'::jsonb, 'growth', ${at(30)})`;
  sandboxIds.push(await makeSandbox(pg, { orgId: O.back, templateId }, { createdBy: U.back }));
  sandboxIds.push(await makeSandbox(pg, { orgId: O.back, templateId }, { createdBy: U.back, state: 'stopped' }));
  await pg`UPDATE sandboxes SET created_at = ${at(70)} WHERE id = ANY(${sandboxIds})`;
  await ledger(O.back, 'grant', 5_000_000, 71, { stripe: `trial:${O.back}` });
  await ledger(O.back, 'purchase', 10_000_000, 40, { cash: 1000 });
  await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count, updated_at)
           VALUES (${O.back}, date_trunc('month', now()), 2500000, 2500000, 3, ${at(25)})`;
  await pg`INSERT INTO billing_promotions (id, name, code_normalized, credit_micros, starts_at, ends_at, max_redemptions, redemption_count, is_public, claim_group)
           VALUES (${promoId}, ${'growth test ' + tag}, ${'GROWTH' + tag.toUpperCase()}, 100000000, ${at(500)}, ${at(-500)}, 100, 1, true, ${'growth-' + tag})`;
  await pg`INSERT INTO billing_promotion_redemptions (id, promotion_id, org_id, actor_user_id, amount_micros, redeemed_at, claim_group, expired_micros)
           VALUES (${id('r1')}, ${promoId}, ${O.back}, ${U.back}, 100000000, ${at(71)}, ${'growth-' + tag}, 60000000)`;
  await ledger(O.back, 'promotion', 100_000_000, 71);
  await ledger(O.back, 'usage', -2_500_000, 30);   // compute after the claim
  // Signed up 48 h ago, never verified, never seen again.
  await user(U.gone, `gone-${tag}@acme-growth.io`, 48, { verified: false });
  await homeOrg(U.gone, O.gone, 48);
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, created_at, updated_at)
           VALUES (${id('s3')}, ${U.gone}, ${id('tok3')}, ${at(-24)}, ${at(48)}, ${at(48)})`;
  // Signed up 2 h ago: too new to judge.
  await user(U.fresh, `fresh-${tag}@acme-growth.io`, 2);
  await homeOrg(U.fresh, O.fresh, 2);
  // Joined an older org that is busy: its sandboxes are not this user's usage.
  await makeOrg(pg, { id: O.old });
  await pg`UPDATE bauth_organization SET created_at = ${at(2000)} WHERE id = ${O.old}`;
  sandboxIds.push(await makeSandbox(pg, { orgId: O.old, templateId }));
  await user(U.joiner, `join-${tag}@acme-growth.io`, 10);
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${id('m_join')}, ${O.old}, ${U.joiner}, 'member', ${at(10)})`;
  // A mailed card: two opens (one 40 days ago, outside the window), one "book" click.
  await pg`INSERT INTO card_links (id, label, offer, subject, body, scan_count, last_scan_at)
           VALUES (${cardId}, ${'growth card ' + tag}, 'offer', 'subject', '', 2, ${at(5)})`;
  await pg`INSERT INTO card_link_scans (id, link_id, scanned_at, action, device, city, country)
           VALUES (${id('c1')}, ${cardId}, ${at(5)}, 'open', 'iPhone', 'Berlin', 'DE'),
                  (${id('c2')}, ${cardId}, ${at(960)}, 'open', 'Mac', null, null),
                  (${id('c3')}, ${cardId}, ${at(4)}, 'book', 'iPhone', null, null)`;
});

afterAll(async () => {
  if (DB_READY && disposable) {
    await pg`DELETE FROM card_link_scans WHERE link_id = ${cardId}`;
    await pg`DELETE FROM card_links WHERE id = ${cardId}`;
    await pg`DELETE FROM billing_promotion_redemptions WHERE promotion_id = ${promoId}`;
    await pg`DELETE FROM billing_promotions WHERE id = ${promoId}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ANY(${Object.values(O)})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${sandboxIds})`;
    await pg`DELETE FROM sandboxes WHERE id = ANY(${sandboxIds})`;
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
    await pg`DELETE FROM api_keys WHERE user_id = ANY(${Object.values(U)})`;
    await pg`DELETE FROM bauth_member WHERE user_id = ANY(${Object.values(U)})`;
    for (const oid of Object.values(O)) await cleanupOrg(pg, oid);
    await pg`DELETE FROM bauth_user WHERE id = ANY(${Object.values(U)})`;
  }
  await pg.end();
});

const byId = (r: GrowthReport, uid: string) => r.signups.find((s) => s.user_id === uid);

dbTest('signups: came back, money by source, home workspace only, internal flagged', async () => {
  const r = await readGrowth(db, 7);
  expect(r.days).toBe(7);
  expect(byId(r, U.admin)).toBeUndefined();   // signed up 400 h ago: outside 7 days

  const back = byId(r, U.back)!;
  expect(back).toMatchObject({
    email: `back-${tag}@acme-growth.io`, verified: true, internal: null, came_back: true, api_keys: 1, sandboxes: 2,
    grant_usd: 5, promo_usd: 100, paid_usd: 10, spent_usd: 2.5, source: 'paid', promotions: [`growth test ${tag}`],
  });
  expect(back.last_login_at).toBe(at(20).toISOString());
  expect(back.last_key_use_at).toBe(at(30).toISOString());
  expect(back.last_usage_at).toBe(at(25).toISOString());
  expect(back.last_seen_at).toBe(at(20).toISOString());

  expect(byId(r, U.gone)).toMatchObject({ verified: false, came_back: false, sandboxes: 0, source: 'none', spent_usd: 0 });
  expect(byId(r, U.fresh)).toMatchObject({ came_back: null, source: 'none' });
  // A member of an older, busy org: none of that org's sandboxes are counted as theirs.
  expect(byId(r, U.joiner)).toMatchObject({ sandboxes: 0, last_sandbox_at: null });
  expect(byId(r, U.alias)!.internal).toBe('admin alias');
});

dbTest('campaigns: a promo row counts claims, compute and cash after the claim; a card row its opens and clicks', async () => {
  const r = await readGrowth(db, 7);
  const promo = r.campaigns.find((c) => c.kind === 'promo' && c.id === promoId)!;
  expect(promo).toMatchObject({
    uses: 1, uses_in_window: 1, used_compute: 1, paid: 1, paid_usd: 10, granted_usd: 100, expired_unused_usd: 60,
    cap: 100, credit_usd: 100, group: `growth-${tag}`, public: true,
  });
  const card = r.campaigns.find((c) => c.kind === 'card' && c.id === cardId)!;
  expect(card).toMatchObject({ uses: 2, uses_in_window: 1, book: 1, email: 0, self: 0, code: `/cm/${cardId}`, used_compute: null });
  const opens = r.recent_opens.filter((o) => o.card_id === cardId);
  expect(opens.map((o) => [o.action, o.device, o.city])).toEqual([['book', 'iPhone', null], ['open', 'iPhone', 'Berlin'], ['open', 'Mac', null]]);
});

dbTest('a 90-day window reaches the admin; the route answers admins only', async () => {
  const wide = await readGrowth(db, 90);
  expect(byId(wide, U.admin)!.internal).toBe('admin');
  expect(wide.summary.internal).toBeGreaterThanOrEqual(2);

  _resetAnalyticsCache();
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'admin', userId: U.admin, orgId: O.back, apiKeyId: null } as AuthCtx); await next(); });
  app.route('/internal/admin', adminGrowthRoute);
  const res = await app.request('/internal/admin/growth.json?days=999');
  expect(res.status).toBe(200);
  const body = await res.json() as GrowthReport;
  expect(body.days).toBe(90);
  expect(body.signups.some((s) => s.user_id === U.back)).toBe(true);
});
