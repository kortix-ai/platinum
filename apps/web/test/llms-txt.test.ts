// /llms.txt's summary is what answer engines quote about Platinum. Its prices must be the ones docs/billing.md
// publishes (and the meter bills), and every migration line it prints must point at a docs page that exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const route = readFileSync(join(WEB, 'app/llms.txt/route.ts'), 'utf8');
const DOCS = resolve(WEB, '..', '..', 'docs');
const billing = readFileSync(join(DOCS, 'billing.md'), 'utf8');

test('the summary quotes the vCPU and RAM rates of docs/billing.md, and their 2 vCPU / 4 GiB sum', () => {
  const vcpu = billing.match(/\| vCPU \| \$([0-9.]+) per vCPU-hour \|/)?.[1];
  const ram = billing.match(/\| RAM \| \$([0-9.]+) per GiB-hour \|/)?.[1];
  assert.ok(vcpu && ram, 'docs/billing.md has vCPU and RAM rows');
  assert.ok(route.includes(`$${vcpu} per vCPU-hour`), `summary has $${vcpu} per vCPU-hour`);
  assert.ok(route.includes(`$${ram} per GiB-hour of RAM`), `summary has $${ram} per GiB-hour of RAM`);
  const hour = (2 * Number(vcpu) + 4 * Number(ram)).toFixed(3);
  assert.ok(route.includes(`2 vCPU / 4 GiB is $${hour} an hour`), `summary has 2 vCPU / 4 GiB at $${hour}`);
});

test('every migration line names a docs page, and is printed only when that page exists', () => {
  const urls = [...route.matchAll(/\['(\/docs\/[^']+)', '> From /g)].map((m) => m[1]);
  assert.ok(urls.length >= 2, 'Daytona and E2B migration lines are declared');
  for (const url of urls) {
    const rel = url.replace(/^\/docs\//, '');
    assert.ok(existsSync(join(DOCS, `${rel}.md`)) || ['migrate-from-e2b', 'migrate-from-modal'].includes(rel), `${url} is a docs page (or a pending migration guide: #3379, #3494)`);
  }
  assert.match(route, /if \(urls\.has\(url\)\) lines\.push/, 'a migration line is gated on its page existing');
});
