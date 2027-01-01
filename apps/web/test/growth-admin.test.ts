import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ago, cameBackLabel, clicksLine, creditLine, isGrowthReport, pct, usd, usesLabel, visibleCampaigns, visibleSignups,
  type GrowthCampaign, type GrowthSignup,
} from '../lib/growth-admin';

const signup = (o: Partial<GrowthSignup>): GrowthSignup => ({
  user_id: 'u', email: 'a@acme.io', verified: true, signed_up_at: '2026-11-14T00:00:00.000Z', internal: null,
  last_login_at: null, last_key_use_at: null, last_sandbox_at: null, last_usage_at: null, last_seen_at: null,
  came_back: null, api_keys: 0, sandboxes: 0, spent_usd: 0, grant_usd: 0, promo_usd: 0, paid_usd: 0, promotions: [],
  source: 'none', ...o,
});
const campaign = (o: Partial<GrowthCampaign>): GrowthCampaign => ({
  kind: 'promo', id: 'p', name: 'x', code: 'X', group: null, enabled: true, public: true, created_at: null, ends_at: null,
  cap: null, credit_usd: null, uses: 0, uses_in_window: 0, last_use_at: null, used_compute: 0, paid: 0, paid_usd: 0,
  granted_usd: 0, expired_unused_usd: 0, book: null, email: null, self: null, ...o,
});

describe('growth admin helpers', () => {
  test('internal and test accounts hide unless asked for', () => {
    const rows = [signup({ user_id: 'c' }), signup({ user_id: 'i', internal: 'admin' })];
    assert.deepEqual(visibleSignups(rows, false).map((r) => r.user_id), ['c']);
    assert.deepEqual(visibleSignups(rows, true).map((r) => r.user_id), ['c', 'i']);
  });

  test('campaigns: live ones by default; kind filter; show all brings the disabled e2e codes back', () => {
    const rows = [
      campaign({ id: 'field-kit', enabled: true }),
      campaign({ id: 'e2e-old', enabled: false }),
      campaign({ id: 'e2e-now', enabled: false, uses_in_window: 1 }),
      campaign({ id: 'gs9yr6', kind: 'card', book: 0, email: 0, self: 0 }),
    ];
    assert.deepEqual(visibleCampaigns(rows, 'all', false).map((r) => r.id), ['field-kit', 'gs9yr6']);
    assert.deepEqual(visibleCampaigns(rows, 'card', false).map((r) => r.id), ['gs9yr6']);
    assert.deepEqual(visibleCampaigns(rows, 'promo', true).map((r) => r.id), ['field-kit', 'e2e-old', 'e2e-now']);
  });

  test('labels read the way the numbers mean', () => {
    assert.deepEqual([cameBackLabel(true), cameBackLabel(false), cameBackLabel(null)], ['yes', 'no', 'too new']);
    assert.deepEqual([usesLabel(6, 100), usesLabel(4, null)], ['6 / 100', '4']);
    assert.deepEqual([pct(9, 14), pct(0, 0)], ['64%', '—']);
    assert.deepEqual([usd(0), usd(35), usd(0.0068), usd(1234.5), usd(null)], ['$0.00', '$35.00', '$0.0068', '$1,234.50', '—']);
    assert.equal(creditLine({ paid_usd: 10, promo_usd: 100, grant_usd: 5 }), 'paid $10.00 · promo $100.00 · grant $5.00');
    assert.equal(creditLine({ paid_usd: 0, promo_usd: 0, grant_usd: 0 }), '—');
    assert.equal(clicksLine({ book: 1, email: 0, self: 2 }), '1 · 0 · 2');
    assert.equal(clicksLine({ book: null, email: null, self: null }), '—');
    const now = Date.parse('2026-11-15T12:00:00.000Z');
    assert.deepEqual([ago('2026-11-15T11:59:30.000Z', now), ago('2026-11-15T09:00:00.000Z', now), ago('2026-11-13T12:00:00.000Z', now), ago(null, now)], ['30 s ago', '3 h ago', '2 d ago', '—']);
  });

  test('a report has the fields the view reads', () => {
    assert.equal(isGrowthReport({ days: 7, generated_at: 'x', summary: {}, signups: [], campaigns: [], recent_opens: [] }), true);
    assert.equal(isGrowthReport({ days: 7, signups: [] }), false);
    assert.equal(isGrowthReport(null), false);
  });
});

describe('admin panel wiring', () => {
  const src = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
  test('growth is its own section with signups and campaigns, each rendering GrowthView', () => {
    assert.match(src, /\{ id: 'growth',\s+label: 'growth',\s+icon: UserPlus, subs: \[\s+\{ id: 'signups',\s+label: 'signups' \},\s+\{ id: 'campaigns', label: 'campaigns' \},/);
    assert.ok(src.includes('view="campaigns" apiJSON=${apiJSON}'));
    assert.ok(src.includes('view="signups" apiJSON=${apiJSON}'));
  });
});
