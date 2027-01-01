// The site's prices say what docs/billing.md says, and /pricing reaches them. On 2026-11-15 platinum.dev/pricing
// was a 404 (people type it; a reader who scanned a mailed card looks for it), and three pages priced RAM "per GB"
// while the billing docs and the meter (apps/api/src/config.ts: "ram 3 µ$/GiB-s = $0.0108/GiB-hr") use GiB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const billing = readFileSync(resolve(WEB, '..', '..', 'docs', 'billing.md'), 'utf8');

test('/pricing is a page of its own, and the home page keeps its pricing section', () => {
  // The home page is the classic landing again (app/_landing_classic, restored 2026-11-30): its pricing is a <section>.
  const page = src('app/pricing/page.tsx');
  assert.ok(page.includes('export default function PricingPage'), 'app/pricing/page.tsx exists');
  assert.ok(page.includes('<Economics />'), 'it shows the landing\'s calculator');
  assert.doesNotMatch(src('next.config.ts'), /source: "\/pricing"/, 'no redirect shadows the page');
  assert.match(src('app/page.tsx'), /<section\b[^>]*\bid="pricing"/);
});

test('every page that quotes the RAM rate uses the unit docs/billing.md uses', () => {
  const m = billing.match(/\| RAM \| \$([0-9.]+) per (GiB|GB)-hour \|/);
  assert.ok(m, 'docs/billing.md has a RAM row');
  const [, rate, unit] = m;
  const other = unit === 'GiB' ? 'GB' : 'GiB';
  for (const file of ['app/_landing/faq.tsx', 'app/_landing_classic/faq.tsx', 'app/page.tsx', 'app/ptxp/_public/content.ts']) {
    const s = src(file);
    assert.ok(s.includes(`$${rate} per ${unit}`), `${file} prices RAM at $${rate} per ${unit}`);
    assert.ok(!s.includes(`$${rate} per ${other} `), `${file} uses no other unit for the RAM rate`);
  }
});
