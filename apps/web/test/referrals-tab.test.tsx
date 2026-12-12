// The Referrals page (app/dashboard/ReferralsTab.tsx), rendered in each state it
// can be in: loading, a brand-new user (empty), a referrer with accounts and an
// open payout, under the minimum, a paused program, and a load error. Plus the
// pure decisions it renders from (money formatting, the live "how it works"
// numbers, the payout form's reasons) and how the dashboard reaches it (the
// foot of the rail, not the main nav). node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReferralsTab, fmtUsd, offerLine, payoutFormState, payoutLine, statTiles, type ReferralData } from '../app/dashboard/ReferralsTab';

const here = import.meta.dirname;
const api = { get: async () => ({}), post: async () => ({}) };
const me = { orgId: 'org_a', activeOrgId: 'org_a', orgs: [{ id: 'org_a', name: "Ada's Workspace", personal: true }, { id: 'org_b', name: 'Acme' }] };
const TERMS = { commission_pct: 10, window_months: 12, cap_per_referral_usd: 500, hold_days: 30, min_payout_usd: 25 };
const ZERO = { landings_30d: 0, signups: 0, paying: 0, earned_micros: 0, pending_micros: 0, available_micros: 0, in_payout_micros: 0, paid_micros: 0 };

function fresh(over: Partial<ReferralData> = {}): ReferralData {
  return {
    enabled: true, code: 'abcd2345',
    links: { query: 'https://platinum.dev/?r=abcd2345', short: 'https://platinum.dev/r/abcd2345' },
    terms: TERMS, stats: ZERO, referred: [], payouts: [], open_payout_id: null, can_request: false, ...over,
  };
}

const busy = (): ReferralData => fresh({
  stats: { landings_30d: 41, signups: 3, paying: 2, earned_micros: 62_500_000, pending_micros: 12_500_000, available_micros: 0, in_payout_micros: 30_000_000, paid_micros: 20_000_000 },
  referred: [
    { id: 'ref_1', email: 'a•••@g•••.com', joined_at: '2026-10-01T10:00:00Z', window_ends_at: '2027-10-01T10:00:00Z', status: 'paying', earned_micros: 42_500_000 },
    { id: 'ref_2', email: 'b•••@e•••.io', joined_at: '2026-11-02T10:00:00Z', window_ends_at: '2027-11-02T10:00:00Z', status: 'signed_up', earned_micros: 0 },
    { id: 'ref_3', email: 'c•••@m•••.com', joined_at: '2025-01-02T10:00:00Z', window_ends_at: '2026-01-02T10:00:00Z', status: 'window_ended', earned_micros: 20_000_000 },
  ],
  payouts: [
    { id: 'rp_2', amount_micros: 30_000_000, method: 'paypal', state: 'requested', payout_email: 'ada@example.com', target_org_id: null, reference: null, reject_reason: null, requested_at: '2026-11-15T10:00:00Z', decided_at: null },
    { id: 'rp_1', amount_micros: 20_000_000, method: 'credits', state: 'paid', payout_email: null, target_org_id: 'org_a', reference: null, reject_reason: null, requested_at: '2026-10-15T10:00:00Z', decided_at: '2026-10-15T10:00:00Z' },
  ],
  open_payout_id: 'rp_2',
});

const render = (props: any) => renderToStaticMarkup(<ReferralsTab api={api} me={me} {...props} />);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('money is whole cents from integer micros; negatives read as such', () => {
  assert.equal(fmtUsd(0), '$0.00');
  assert.equal(fmtUsd(1_248_750), '$1.25');
  assert.equal(fmtUsd(12_345_678_900), '$12,345.68');
  assert.equal(fmtUsd(-5_000_000), '−$5.00');
  assert.equal(fmtUsd(undefined), '$0.00');
});

test('the offer and payout lines quote the live terms, so a config change shows without a release', () => {
  assert.equal(offerLine(TERMS, 90), 'Up to $500 per account. Anyone who signs up within 90 days of opening your link counts.');
  assert.equal(payoutLine(fresh()), 'Earnings clear 30 days after each payment. A payout takes your whole available balance, from $25.');
  assert.match(offerLine({ ...TERMS, cap_per_referral_usd: 250.5 }, 1), /Up to \$250\.50 per account\..* within 1 day of/);
  assert.match(payoutLine(fresh({ terms: { ...TERMS, hold_days: 1, min_payout_usd: 10 } })), /clear 1 day after .* from \$10\./);
});

test('stat tiles: four in one row, the secondary numbers as hints under the tile they belong to', () => {
  const tiles = statTiles(busy().stats);
  assert.deepEqual(tiles.map((t) => t.label), ['Signups', 'Paying accounts', 'Earned', 'Available']);
  assert.equal(tiles[0].hint, '41 visits in 30 days');
  assert.equal(tiles[2].hint, '$12.50 on hold');
  assert.equal(tiles[3].hint, '$30.00 requested');
  assert.equal(statTiles({ ...busy().stats, in_payout_micros: 0 })[3].hint, '$20.00 paid out');
});

test('the payout form says why it cannot be sent: open request, nothing, under the minimum, missing email or org', () => {
  const f = { method: 'paypal' as const, email: '', orgId: 'org_a' };
  assert.match(payoutFormState(busy(), f).reason!, /\$30\.00 PayPal request is being processed/);
  assert.match(payoutFormState(fresh(), f).reason!, /Nothing is available yet\. Payouts start at \$25\./);
  const ten = fresh({ stats: { ...ZERO, available_micros: 10_000_000 } });
  assert.match(payoutFormState(ten, f).reason!, /Payouts start at \$25\. You have \$10\.00 available\./);
  const fifty = fresh({ stats: { ...ZERO, available_micros: 50_000_000 }, can_request: true });
  assert.deepEqual(payoutFormState(fifty, f), { canSubmit: false, reason: 'Enter your PayPal email.' });
  assert.deepEqual(payoutFormState(fifty, { ...f, method: 'bank', email: 'nope' }), { canSubmit: false, reason: 'Enter an email we can reach you at.' });
  assert.deepEqual(payoutFormState(fifty, { ...f, email: 'ada@example.com' }), { canSubmit: true, reason: null });
  assert.deepEqual(payoutFormState(fifty, { method: 'credits', email: '', orgId: '' }), { canSubmit: false, reason: 'Choose the organization to credit.' });
  assert.deepEqual(payoutFormState(fifty, { method: 'credits', email: '', orgId: 'org_b' }), { canSubmit: true, reason: null });
});

test('loading: skeletons at every section, marked busy, no numbers invented', () => {
  const html = render({ api: { get: () => new Promise(() => {}), post: api.post } });
  assert.match(html, /aria-busy="true"/);
  assert.ok((html.match(/class="skeleton"/g) ?? []).length >= 7);
  assert.doesNotMatch(text(html), /\$0\.00/);
});

test('a new user: both links with copy buttons, live terms, zero stats, empty states for accounts and payouts', () => {
  const t = text(render({ initialData: fresh() }));
  assert.match(t, /within 90 days of opening your link/);
  assert.match(t, /Earnings clear 30 days after each payment/);
  assert.match(t, /Your referral link/);
  assert.match(t, /https:\/\/platinum\.dev\/r\/abcd2345/);
  assert.match(t, /https:\/\/platinum\.dev\/\?r=abcd2345/);
  assert.equal((render({ initialData: fresh() }).match(/data-copy="https:\/\/platinum\.dev/g) ?? []).length, 2);
  assert.match(t, /10% of what they pay for 12 months/);
  assert.match(t, /No signups yet/);
  assert.match(t, /No payouts yet/);
  assert.match(t, /Nothing is available yet/);
  assert.match(t, /Terms/);
  // the request button is disabled, and the reason is linked to the form
  const html = render({ initialData: fresh() });
  assert.match(html, /<button type="submit" class="btn-primary" disabled="" aria-disabled="true">Request \$0\.00<\/button>/);
  assert.match(html, /aria-describedby="ref-payout-why"/);
});

test('a referrer: masked accounts with status and earnings, payout history, the open request blocks a second one', () => {
  const html = render({ initialData: busy() });
  const t = text(html);
  for (const s of ['a•••@g•••.com', 'b•••@e•••.io', 'c•••@m•••.com', 'paying', 'signed up', 'window ended', '$42.50', '$62.50', '$12.50']) assert.ok(t.includes(s), s);
  assert.match(t, /Payout history/);
  assert.match(t, /requested/);
  assert.match(t, /Platinum credits/);
  assert.match(t, /\$30\.00 PayPal request is being processed/);
  assert.doesNotMatch(html, /@gmail\.com|@example\.io/);
  // tables have captions and column headers for screen readers
  assert.match(html, /<caption class="sr-only">Accounts you referred<\/caption>/);
  assert.match(html, /<th scope="col">Account<\/th>/);
  // radio group with a legend, and the credits target lists the user's orgs only when chosen
  assert.match(html, /<legend[^>]*>Method<\/legend>/);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 3);
});

test('phone width: wide columns fold under the first one instead of scrolling the page', () => {
  const html = render({ initialData: busy() });
  assert.match(html, /<th scope="col" class="hidden sm:table-cell">Joined<\/th>/);
  assert.match(html, /class="sm:hidden text-\[11px\] text-zinc-500">Joined /);
  assert.match(html, /class="frame overflow-x-auto -mx-px" role="region" aria-label="Accounts you referred" tabindex="0"/);
  assert.match(html, /break-all/);   // a long link wraps instead of widening the page
});

test('paused program: no link, says why, payouts of what exists still allowed', () => {
  const t = text(render({ initialData: fresh({ enabled: false, links: null, stats: { ...ZERO, available_micros: 40_000_000 }, can_request: true }) }));
  assert.match(t, /The referral program is paused/);
  assert.match(t, /No link while the program is paused/);
  assert.match(t, /Request \$40\.00/);
});

test('a load error is shown, not an empty page', () => {
  const t = text(render({ initialError: 'Could not load your referrals.' }));
  assert.match(t, /Could not load your referrals\./);
  assert.doesNotMatch(t, /Your referral link/);
});

test('the dashboard reaches it from the foot of the rail, not the main nav, and renders it on #referrals', () => {
  const page = readFileSync(resolve(here, '../app/dashboard/page.tsx'), 'utf8');
  const nav = page.slice(page.indexOf('const groups = ['), page.indexOf('return groups;'));
  assert.doesNotMatch(nav, /referrals/);
  // Its home is the foot of the rail, with the account rows: a tab row, not an organization nav item.
  const footer = page.slice(page.indexOf('const footer = ['), page.indexOf('return h(Rail, {'));
  assert.match(footer, /\{ key: 'referrals', label: 'Referrals', icon: Ico\.gift\?\.\(\), meta: 'Earn' \}/);
  const shell = readFileSync(resolve(here, '../app/dashboard/shell.tsx'), 'utf8');
  assert.match(shell, /aria-current=\{tab === f\.key \? 'page' : undefined\} onClick=\{\(\) => onTab\(f\.key\)\}/);
  assert.match(page, /else if \(tab === 'referrals'\) body = h\(ReferralsTab, /);
  assert.match(page, /referrals: {4}\['Referrals', /);
  const cfg = readFileSync(resolve(here, '../next.config.ts'), 'utf8');
  assert.match(cfg, /source: "\/dashboard\/referrals", destination: "\/dashboard#referrals"/);
});
