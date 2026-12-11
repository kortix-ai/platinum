// /pricing quotes every meter exactly as docs/billing.md does, and its worked examples are arithmetic on those rates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXAMPLES, METERS, RATE, computeHour, ephemeral, sandboxMonth } from '../app/pricing/rates';

const billing = readFileSync(resolve(import.meta.dirname, '..', '..', '..', 'docs', 'billing.md'), 'utf8');

test('every /pricing meter matches its row in docs/billing.md', () => {
  for (const m of METERS) {
    assert.ok(billing.includes(`| ${m.billing.meter} | ${m.billing.price} |`), `${m.name}: "${m.billing.meter} | ${m.billing.price}" is in docs/billing.md`);
    if (m.price.startsWith('$')) assert.ok(m.billing.price.includes(m.price.split(' ')[0]), `${m.name}: shown price ${m.price} is the docs price`);
  }
});

test('the hourly and monthly rates agree (a month is 730 hours)', () => {
  assert.equal(Number((RATE.diskGbHour * 730).toFixed(4)), RATE.diskGbMonth);
  assert.equal(Number(computeHour(2, 4).toFixed(4)), 0.108, '2 vCPU / 4 GiB is $0.108 an hour');
});

test('the worked examples are computed from the rates', () => {
  const [always, workday, interp, evals] = EXAMPLES.map((e) => e.month);
  assert.equal(always, sandboxMonth(2, 4, 10, 730));
  assert.equal(Number(always.toFixed(2)), 79.37);
  assert.equal(Number(workday.toFixed(2)), 19.53);
  assert.equal(interp, ephemeral(1, 2, 5, 250));
  assert.equal(Number(evals.toFixed(2)), 434.88, '50 × (4 vCPU + 8 GiB + 20 GB) × 40 h');
});

test('the self-hosting arithmetic follows the host defaults in docs/self-hosting/hardware.md', async () => {
  const { SELF_HOST, SELF_HOST_FIT } = await import('../app/pricing/rates');
  const hw = readFileSync(resolve(import.meta.dirname, '..', '..', '..', 'docs', 'self-hosting', 'hardware.md'), 'utf8');
  assert.match(hw, /allocated RAM is under this share \| 0\.8 \|/, 'new sandboxes stop at 80% allocated RAM');
  assert.match(hw, /vCPUs offered for each CPU the host reports \| 5 \|/, 'five vCPUs per CPU');
  assert.match(hw, /SMT off \(`nosmt`\)/, 'the host reports physical cores');
  assert.equal(SELF_HOST.ramAllocShare, 0.8);
  assert.equal(SELF_HOST.vcpuPerCore, 5);
  assert.equal(SELF_HOST_FIT, 51, '256 GB × 0.8 / 4 GiB');
  assert.ok(SELF_HOST_FIT * 2 <= SELF_HOST.cores * SELF_HOST.vcpuPerCore, 'RAM, not CPU, is the limit');
});

test('runner prices are the sandbox rates for each runner size (apps/api/src/runners/labels.ts)', async () => {
  const { RUNNERS } = await import('../app/pricing/rates');
  const labels = readFileSync(resolve(import.meta.dirname, '..', '..', 'api', 'src', 'runners', 'labels.ts'), 'utf8');
  assert.match(labels, /ramMb: vcpu \* 4096/, '4 GiB per vCPU');
  assert.match(labels, /HOSTED_PRICE_PER_MIN: Record<Vcpu, number> = \{ 2: 0\.006, 4: 0\.012, 8: 0\.022, 16: 0\.042, 32: 0\.082 \}/);
  // the API's own per-minute figures (minuteMicros at the default prices), to the cent fraction shown
  assert.deepEqual(RUNNERS.map((r) => r.perMinute.toFixed(5)), ['0.00256', '0.00509', '0.01017', '0.02032', '0.04053']);
});

test('a browser bills as a sandbox of its size, and CAPTCHA solves at the solver list price', async () => {
  const { BROWSER, BROWSER_HOUR, BROWSER_PAUSED_MONTH, CAPTCHA, computeHour, RATE } = await import('../app/pricing/rates');
  assert.deepEqual(BROWSER, { vcpu: 2, ramGib: 2, diskGb: 10 });
  assert.equal(BROWSER_HOUR, computeHour(2, 2) + 10 * RATE.diskGbHour);
  assert.equal(BROWSER_HOUR.toFixed(4), '0.0871');
  assert.equal(BROWSER_PAUSED_MONTH.toFixed(2), '0.53');
  // config pricing.captcha_solve_micros, µ$ per solve.
  const micros = { recaptcha_v2: 800, recaptcha_v2_enterprise: 1000, recaptcha_v3: 1000, recaptcha_v3_enterprise: 3000, turnstile: 1200, cloudflare_challenge: 1200, aws_waf: 2000, geetest: 1200 };
  assert.deepEqual(CAPTCHA.map((c) => Math.round(c.price * 1e6)), Object.values(micros));
});
