// /subprocessors and the DPA row (lib/legal.ts). The list is a legal statement: the Platinum DPA's Schedule C register
// (kortix-ai/company sales/legal/platinum-dpa, a draft until its open items close) is built from the same facts, and a
// vendor added here starts processing only 30 days later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DPA_SIGN_URL,
  LEGAL_EMAIL,
  SUBPROCESSORS_CORE,
  SUBPROCESSORS_OPTIONAL,
  SUBPROCESSORS_UPDATED,
  formatLegalDate,
  subprocessorEffectiveDate,
} from '../lib/legal';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const ALL = [...SUBPROCESSORS_CORE, ...SUBPROCESSORS_OPTIONAL];

test('every row names the vendor, its purpose and where it processes, once', () => {
  assert.ok(SUBPROCESSORS_CORE.length >= 5 && SUBPROCESSORS_OPTIONAL.length >= 1);
  for (const row of ALL) {
    for (const field of ['name', 'purpose', 'location'] as const) assert.ok(row[field].trim(), `${row.name}: ${field}`);
  }
  const keys = ALL.map((r) => `${r.name}|${r.purpose}`);
  assert.equal(new Set(keys).size, keys.length, 'no row twice');
  assert.match(SUBPROCESSORS_UPDATED, /^\d{4}-\d{2}-\d{2}$/);
});

// The list as first published (2026-12-11), by name and location. Any other row (a new vendor, or a listed one in a
// new country) is a new subprocessor: it needs the day it goes live, which starts the 30-day notice, and
// SUBPROCESSORS_UPDATED moves with it. A purpose rewording is not a new subprocessor.
const FIRST_LIST = new Set([
  'Scaleway|Netherlands', 'PlanetScale|Germany; United States (a copy of account records, and records of the US region)',
  'Cloudflare|Global edge network', 'Vercel|Global edge network; United States', 'Better Stack|Germany',
  'Resend|United States', 'Mailtrap|United States', 'Stripe|United States; European Union', 'Hivelocity|United States',
  'OVHcloud|United States', 'Wasabi|United States', 'OVHcloud|France', 'Redfox Cloud|Lithuania',
  'Residential proxy provider|United Arab Emirates (company); proxy network worldwide',
  'CAPTCHA-solving provider|Not published by the provider', 'Morph|United States',
  'OpenCode Zen (Anomaly Innovations)|United States', 'Google|United States', 'Inworld|United States',
]);
const realDay = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};

test('a vendor added after the first list carries a real addedOn, and the updated date covers it', () => {
  assert.ok(realDay(SUBPROCESSORS_UPDATED), SUBPROCESSORS_UPDATED);
  for (const row of ALL) {
    if (!FIRST_LIST.has(`${row.name}|${row.location}`)) assert.ok(row.addedOn, `${row.name} (${row.location}) is new: it needs addedOn (the day it goes live)`);
    if (row.addedOn) {
      assert.ok(realDay(row.addedOn), `${row.name}: addedOn ${row.addedOn} is not a real day`);
      assert.ok(row.addedOn <= SUBPROCESSORS_UPDATED, `${row.name}: SUBPROCESSORS_UPDATED is older than its addedOn`);
    }
  }
  assert.ok(!realDay('2026-02-30'));
});

test('page.tsx renders what the giga check web.subprocessors matches', () => {
  // The check's strings live in Python; a rename in page.tsx alone would pass here and fail every PR's lane.
  const check = src('../../verify/giga/checks_web_subprocessors.py');
  const page = src('app/subprocessors/page.tsx');
  const groups = check.match(/^GROUPS = \((.*)\)$/m)?.[1].match(/"([^"]+)"/g)?.map((g) => g.slice(1, -1)) ?? [];
  assert.equal(groups.length, 2, 'GROUPS parsed from the check');
  for (const g of groups) assert.ok(page.includes(`title="${g}"`), `page.tsx renders the group "${g}"`);
  for (const name of ['DPA_EMAIL_SENTENCE', 'DPA_LINK_SENTENCE']) {
    const sentence = check.match(new RegExp(`^${name} = "([^"]+)"$`, 'm'))?.[1];
    assert.ok(sentence && page.includes(sentence), `page.tsx carries ${name}: ${sentence}`);
  }
  assert.ok(page.includes('className="lg-dpa"'));
  assert.match(check, /<th\\b\[\^>\]\*\\bscope="row"/, 'the row regex tolerates attributes before scope');
  assert.ok(page.includes('scope="row"'));
});

test('vendors that get no Production traffic are not listed', () => {
  // OpenRouter and Groq: empty keys in .env.prod. Bedrock: in no model chain.
  const names = ALL.map((r) => r.name.toLowerCase()).join(' ');
  for (const absent of ['openrouter', 'groq', 'bedrock']) assert.ok(!names.includes(absent), absent);
});

test('the proxy and captcha providers are listed without a name', () => {
  const rows = ALL.filter((r) => /residential proxy|captcha/i.test(r.purpose));
  assert.deepEqual(rows.map((r) => r.name).sort(), ['CAPTCHA-solving provider', 'Residential proxy provider']);
});

test('a new row shows its start date until 30 days after it was added', () => {
  const row = { name: 'X', purpose: 'p', location: 'l', addedOn: '2026-12-11' };
  assert.equal(subprocessorEffectiveDate(row, new Date('2026-12-20T00:00:00Z')), '2027-01-10');
  assert.equal(subprocessorEffectiveDate(row, new Date('2027-01-10T00:00:01Z')), null);
  assert.equal(subprocessorEffectiveDate({ name: 'X', purpose: 'p', location: 'l' }), null);
  assert.equal(formatLegalDate('2027-01-10'), 'January 10, 2027');
});

test('the footer and the legal pages link /subprocessors, and the page has its own canonical', () => {
  assert.match(src('lib/site-nav.ts'), /\{ id: 'subprocessors', label: 'Subprocessors', href: '\/subprocessors' \}/);
  assert.match(src('app/_legal/legal-shell.tsx'), /\{ href: '\/subprocessors', label: 'Subprocessors' \}/);
  assert.match(src('app/subprocessors/page.tsx'), /canonical: '\/subprocessors'/);
});

test('owners and admins get the DPA row; it falls back to email until the signing link exists', () => {
  const tab = src('app/dashboard/OrganizationTab.tsx');
  assert.match(tab, /\{activeOrg && isOwnerOrAdmin && \(\s*<SettingsGroup id="compliance" label="Compliance">/);
  assert.match(tab, /DPA_SIGN_URL\s*\n?\s*\? <Button[^]*?Sign the DPA[^]*?: <Button[^]*?mailto:\$\{LEGAL_EMAIL\}[^]*?Email legal/);
  assert.equal(LEGAL_EMAIL, 'legal@kortix.com');
  if (DPA_SIGN_URL) assert.match(DPA_SIGN_URL, /^https:\/\/prod-documenso-[0-9a-f]+\.apps\.kortix\.com\/d\/[\w-]+$/);
});
