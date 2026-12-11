// /subprocessors and the DPA row (lib/legal.ts). The list is a legal statement: the signed DPA's Schedule C register
// (kortix-ai/company sales/legal/platinum-dpa) names the same vendors, and a vendor added here starts processing only
// 30 days later.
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
    if (row.addedOn) assert.match(row.addedOn, /^\d{4}-\d{2}-\d{2}$/, `${row.name}: addedOn`);
  }
  const keys = ALL.map((r) => `${r.name}|${r.purpose}`);
  assert.equal(new Set(keys).size, keys.length, 'no row twice');
  assert.match(SUBPROCESSORS_UPDATED, /^\d{4}-\d{2}-\d{2}$/);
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
