import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from './auth';
import {
  CAME_BACK_AFTER_MS, cameBack, growthDays, internalReason, mailboxOf, shapeCard, shapePromotion, shapeSignup,
  signupSource, summarize, type GrowthSignup,
} from './adminGrowth';
import { adminGrowthRoute } from './api/adminGrowth';

const NOW = Date.parse('2026-11-15T12:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString();

describe('who counts as us', () => {
  test('admins, their +aliases, our domains and our test loops are internal; a customer is not', () => {
    expect(internalReason('owner@acme.io', 'admin', false)).toBe('admin');
    expect(internalReason('owner+1@acme.io', null, true)).toBe('admin alias');
    expect(internalReason('dev@Kortix.ai', null, false)).toBe('internal domain');
    expect(internalReason('pentest-s2-x@example.com', null, false)).toBe('internal domain');
    expect(internalReason('pt-e2e-ab12@maxxspace.com', null, false)).toBe('test account');
    expect(internalReason('sec-probe-1@whatever.dev', null, false)).toBe('test account');
    expect(internalReason('mnlee4@gmail.com', 'user', false)).toBeNull();
    expect(internalReason('ana.kortix@gmail.com', null, false)).toBeNull();   // the domain, not a substring
  });
  test('the mailbox drops the +tag and the case, like the SQL', () => {
    expect(mailboxOf(' Owner+test@Acme.IO ')).toBe('owner@acme.io');
    expect(mailboxOf('plain@acme.io')).toBe('plain@acme.io');
  });
});

describe('the window', () => {
  test('days is 1..90, default 7', () => {
    expect(growthDays(undefined)).toBe(7);
    expect(growthDays('')).toBe(7);
    expect(growthDays('30')).toBe(30);
    expect(growthDays('999')).toBe(90);
    expect(growthDays('0')).toBe(1);
    expect(growthDays('-5')).toBe(1);
    expect(growthDays('7.5')).toBe(7);
    expect(growthDays('junk')).toBe(7);
  });
});

describe('came back', () => {
  test('too new to tell, returned, gone, never seen', () => {
    expect(CAME_BACK_AFTER_MS).toBe(12 * 3600_000);
    expect(cameBack(ago(11), ago(0), NOW)).toBeNull();
    expect(cameBack(ago(48), ago(30), NOW)).toBe(true);    // 18 h after sign-up
    expect(cameBack(ago(48), ago(46), NOW)).toBe(false);   // only the first session
    expect(cameBack(ago(48), null, NOW)).toBe(false);
  });
  test('billed compute alone is not a return: a sandbox left running bills with nobody there', () => {
    const idle = shapeSignup({ id: 'u0', email: 'b@acme.io', created_at: ago(72), last_login_at: ago(72), last_usage_at: ago(1) }, NOW);
    expect([idle.came_back, idle.last_seen_at, idle.last_usage_at]).toEqual([false, ago(72), ago(1)]);
  });
  test('the latest of login, key and new sandbox decides', () => {
    const s = shapeSignup({
      id: 'u1', email: 'a@acme.io', email_verified: true, created_at: ago(72), role: null, admin_mailbox: false,
      last_login_at: ago(71), last_key_use_at: ago(20), last_sandbox_at: ago(70), last_usage_at: ago(10),
      api_keys: '1', sandboxes: '3', grant_micros: '5000000', promo_micros: null, paid_cents: '1000',
      spent_micros: '2500001', promotions: ['Field Kit 01 · roll-up QR'],
    }, NOW);
    expect(s.last_seen_at).toBe(ago(20));
    expect(s.came_back).toBe(true);
    expect([s.grant_usd, s.promo_usd, s.paid_usd, s.spent_usd]).toEqual([5, 0, 10, 2.5]);
    expect([s.sandboxes, s.api_keys, s.source]).toEqual([3, 1, 'paid']);
    expect(s.promotions).toEqual(['Field Kit 01 · roll-up QR']);
  });
});

describe('source and summary', () => {
  test('paid beats promo beats grant', () => {
    expect(signupSource({ paid_usd: 5, promo_usd: 100, grant_usd: 5 })).toBe('paid');
    expect(signupSource({ paid_usd: 0, promo_usd: 100, grant_usd: 5 })).toBe('promo');
    expect(signupSource({ paid_usd: 0, promo_usd: 0, grant_usd: 5 })).toBe('grant');
    expect(signupSource({ paid_usd: 0, promo_usd: 0, grant_usd: 0 })).toBe('none');
  });

  const row = (o: Partial<GrowthSignup>): GrowthSignup => ({
    user_id: 'u', email: 'x@acme.io', verified: true, signed_up_at: ago(48), internal: null,
    last_login_at: null, last_key_use_at: null, last_sandbox_at: null, last_usage_at: null, last_seen_at: null,
    came_back: false, api_keys: 0, sandboxes: 0, spent_usd: 0, grant_usd: 0, promo_usd: 0, paid_usd: 0,
    promotions: [], source: 'none', ...o,
  });

  test('internal accounts are listed but never counted; cents add exactly', () => {
    const s = summarize([
      row({ came_back: true, sandboxes: 2, paid_usd: 0.1, spent_usd: 0.2, source: 'paid' }),
      row({ came_back: false, verified: false, paid_usd: 0.2 }),
      row({ came_back: null, promo_usd: 100 }),
      row({ internal: 'admin', came_back: true, sandboxes: 9, paid_usd: 500 }),
    ], [
      { ...shapePromotion({ id: 'p', enabled: true, uses: 3, uses_in_window: 2 }) },
      { ...shapePromotion({ id: 'e2e', enabled: false, uses: 1, uses_in_window: 1 }) },
      { ...shapeCard({ id: 'gs9yr6', scan_count: 7, opens_in_window: 4 }) },
    ], { usd: 35, payments: 2 });
    expect(s).toEqual({
      signups: 3, internal: 1, verified: 2, judged: 2, came_back: 1, ran_sandbox: 1, promo: 1, paid: 2,
      paid_usd: 0.3, spent_usd: 0.2, cash_in_window_usd: 35, cash_payments_in_window: 2,
      promo_claims_in_window: 2, card_opens_in_window: 4,
    });
  });

  test('a card row is its page opens and clicks; a promo row its claims and money', () => {
    const card = shapeCard({ id: 'gs9yr6', label: 'n8n', enabled: true, scan_count: '7', opens_in_window: '4', book: '1', email: '0', self: '2' });
    expect([card.kind, card.code, card.uses, card.uses_in_window, card.book, card.self, card.used_compute]).toEqual(['card', '/cm/gs9yr6', 7, 4, 1, 2, null]);
    const promo = shapePromotion({ id: 'pr', name: 'Field Kit 01 · roll-up QR', code: 'G4J42', claim_group: 'field-kit-01', enabled: true, is_public: true,
      max_redemptions: 100, credit_micros: '100000000', uses: '6', uses_in_window: '0', used_compute: '2', paid: '1', paid_cents: '500',
      granted_micros: '600000000', expired_micros: '493610000' });
    expect([promo.uses, promo.cap, promo.credit_usd, promo.used_compute, promo.paid, promo.paid_usd, promo.granted_usd, promo.expired_unused_usd])
      .toEqual([6, 100, 100, 2, 1, 5, 600, 493.61]);
  });
});

describe('route', () => {
  test('anyone but an admin gets 403 before any read', async () => {
    const app = new Hono<{ Variables: { auth: AuthCtx } }>();
    app.use('*', async (c, next) => { c.set('auth', { role: 'user', userId: 'u', orgId: 'o', apiKeyId: null } as unknown as AuthCtx); await next(); });
    app.route('/internal/admin', adminGrowthRoute);
    const res = await app.request('/internal/admin/growth.json');
    expect(res.status).toBe(403);
  });
});
