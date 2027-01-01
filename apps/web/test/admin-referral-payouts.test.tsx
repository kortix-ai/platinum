// /admin → orgs → referral payouts (app/admin/admin-referral-payouts.tsx): the
// totals it shows per state, its filters, and where the admin panel mounts it.
// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import ReferralPayoutsView, { FILTERS, summarize, usd } from '../app/admin/admin-referral-payouts';

const here = import.meta.dirname;

test('totals add every method per state; unknown states are ignored', () => {
  const s = summarize([
    { state: 'requested', method: 'paypal', count: 2, amount_micros: 55_000_000 },
    { state: 'requested', method: 'bank', count: 1, amount_micros: 25_000_000 },
    { state: 'paid', method: 'credits', count: 4, amount_micros: 120_000_000 },
    { state: 'paid', method: 'paypal', count: 1, amount_micros: 30_000_000 },
    { state: 'bogus' as any, method: 'x', count: 9, amount_micros: 9 },
  ]);
  assert.deepEqual(s.requested, { count: 3, amount_micros: 80_000_000 });
  assert.deepEqual(s.paid, { count: 5, amount_micros: 150_000_000 });
  assert.deepEqual(s.rejected, { count: 0, amount_micros: 0 });
  assert.equal(usd(80_000_000), '$80.00');
});

test('filters: open (requested) first, then paid, rejected, all; loading says so before the first answer', () => {
  assert.deepEqual(FILTERS.map((f) => f.id), ['requested', 'paid', 'rejected', 'all']);
  const html = renderToStaticMarkup(<ReferralPayoutsView token="" apiFetch={() => new Promise(() => {})} uiConfirm={async () => false} />);
  assert.match(html, /role="group" aria-label="filter by state"/);
  assert.match(html, /aria-pressed="true"[^>]*>open/);
  assert.match(html, /loading referral payouts/);
});

test('mounted under orgs → referral payouts, behind the admin panel like card links', () => {
  const app = readFileSync(resolve(here, '../app/admin/admin-app.tsx'), 'utf8');
  assert.match(app, /\{ id: 'referral-payouts', label: 'referral payouts' \}/);
  assert.match(app, /activeSub === 'referral-payouts'\) return html`<\$\{Card\} title="referral payouts/);
});

test('a reversal reads as a negative amount, sign before the dollar', () => {
  assert.equal(usd(-5_000_000), '−$5.00');
  assert.equal(usd(0), '$0.00');
});
