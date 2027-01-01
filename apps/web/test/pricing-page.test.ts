// /pricing lists every Platinum price from lib/pricing.ts. Each one must say what the source it copies says:
// docs/billing.md (meters, credit packs, tiers), docs/browsers-captcha.md, docs/runners.md and the public models in
// apps/api/src/inferenceModels.ts. A price changes there first, then here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BUILDS, CAPTCHA, COMPUTE, MODELS, NETWORK, RUNNERS, STORAGE, TIERS, runnerMinuteUsd, usd } from '../lib/pricing';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
const billing = read('docs/billing.md');

const meterRow = (name: string) => billing.split('\n').find((l) => l.startsWith(`| ${name} | `)) ?? '';

test('every meter on /pricing has the price docs/billing.md gives it', () => {
  const pairs: [string, string][] = [
    ['vCPU', 'vCPU'], ['RAM', 'RAM'], ['Sandbox disk', 'Disk'], ['Archived disk', 'Archived disk'],
    ['Snapshots', 'Snapshots'], ['Volumes', 'Volumes'], ['Egress', 'Egress'], ['Residential proxy', 'Residential proxy'],
    ['Template builds', 'Template builds'],
  ];
  const all = [...COMPUTE, ...STORAGE, ...NETWORK, ...BUILDS];
  for (const [ours, theirs] of pairs) {
    const r = all.find((x) => x.name === ours);
    assert.ok(r, `${ours} is on /pricing`);
    const row = meterRow(theirs);
    assert.ok(row, `docs/billing.md has a ${theirs} row`);
    const price = r.usd >= 1 ? `$${r.usd}` : usd(r.usd);
    assert.ok(row.includes(`${price} per`), `${ours}: ${price} ${r.unit} is in "${row.slice(0, 90)}"`);
  }
});

test('CAPTCHA, runner, model and tier tables copy their sources', () => {
  const captcha = read('docs/browsers-captcha.md');
  for (const c of CAPTCHA) assert.ok(captcha.includes(`| ${c.name} | $${c.usd.toFixed(4)} |`), c.name);
  const runners = read('docs/runners.md');
  for (const r of RUNNERS) assert.ok(runners.includes(`| \`${r.label}\` | ${r.vcpu} | ${r.memGb} GB |`), r.label);
  assert.equal(usd(runnerMinuteUsd(2, 8)), '$0.00252');
  const models = read('apps/api/src/inferenceModels.ts');
  for (const m of MODELS) {
    const at = models.indexOf(`id: '${m.id}'`);
    assert.ok(at > 0, `${m.id} is a model`);
    const block = models.slice(at, models.indexOf('\n  },', at));
    assert.ok(block.includes(`price: price(${m.input}, ${m.cachedInput}, ${m.output})`), `${m.id} price`);
    assert.ok(!block.includes('private: true'), `${m.id} is public`);
  }
  for (const t of TIERS) assert.ok(billing.includes(`| ${t.tier} | `) && billing.includes(t.pool) && billing.includes(t.perSandbox), t.tier);
});
