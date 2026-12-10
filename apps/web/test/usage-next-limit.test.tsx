// Organization → Usage: one row under the pool meters with the NEXT tier's pool,
// what is still missing for it, and one action (app/dashboard/PlanPanel.tsx
// NextLimitRow, mounted by OrganizationTab.tsx). Only the next step: no ladder,
// no tier keys, no higher thresholds, never a made-up number.
// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextLimitRow, loadTierStatus, nextLimit, type TierStatus } from '../app/dashboard/PlanPanel';

const here = import.meta.dirname;

const limits = (cpu: number, ramMb: number, diskGb: number) => ({
  poolCpu: cpu, poolRamMb: ramMb, poolDiskGb: diskGb,
  maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, inflight: 25, templates: 50,
});

// An org on t1 with $10 paid and a verified email: t2 needs $25.
const onT1 = (): TierStatus => ({
  enabled: true,
  managed: true,
  currentTier: 't1',
  limits: limits(10, 10240, 100),
  ladder: [
    { tier: 'free', rank: 0, requires: {}, met: true, current: false, limits: limits(4, 8192, 40) },
    { tier: 't1', rank: 1, requires: { emailVerified: true, cashPaidCents: 500 }, met: true, current: true, limits: limits(10, 10240, 100) },
    { tier: 't2', rank: 2, requires: { emailVerified: true, cashPaidCents: 2500 }, met: false, current: false, limits: limits(64, 131072, 1000) },
    { tier: 't3', rank: 3, requires: { emailVerified: true, cashPaidCents: 10000 }, met: false, current: false, limits: limits(128, 262144, 2000) },
  ],
  next: { tier: 't2', missing: ['Pay $15.00 more'] },
  signals: { emailVerified: true, hasCard: false, cashPaidUsd: 10, cashRolling30dUsd: 10 },
});

test('an org below the next rung sees its pool, the amount still missing, and one Add credits action', () => {
  const html = renderToStaticMarkup(<NextLimitRow status={onT1()} />);
  assert.match(html, /Next limit: 64\u00a0vCPU, 128\u00a0GB\u00a0memory, 1,000\u00a0GB\u00a0storage/);
  // Each item is held together, so a narrow screen wraps only at the commas.
  assert.equal(nextLimit(onT1())?.pool, '64\u00a0vCPU, 128\u00a0GB\u00a0memory, 1,000\u00a0GB\u00a0storage');
  assert.match(html, /Pay \$15\.00 more\./);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, />Add credits</);
  assert.match(html, /data-variant="text"/);   // a quiet link-style action, never a filled button
});

test('only the next step: no tier keys, no higher rung, no current-tier numbers', () => {
  const html = renderToStaticMarkup(<NextLimitRow status={onT1()} />);
  assert.doesNotMatch(html, /\bt[0-9]\b/);
  assert.doesNotMatch(html, /Tier \d/);
  assert.doesNotMatch(html, /128 vCPU|256 GB|\$100/);  // the rung after next
  assert.doesNotMatch(html, /10 vCPU/);                 // today's pool is the meters' job
});

test('the action follows the structured requirement: email only → Verify email, already qualifying → no action', () => {
  const unverified = onT1();
  unverified.signals = { emailVerified: false, hasCard: false, cashPaidUsd: 30, cashRolling30dUsd: 30 };
  unverified.next = { tier: 't2', missing: ['Verify your email'] };
  const a = nextLimit(unverified);
  assert.deepEqual(a?.action, { label: 'Verify email', hash: 'billing' });
  assert.match(renderToStaticMarkup(<NextLimitRow status={unverified} />), /Verify your email\./);

  const qualifies = onT1();
  qualifies.signals = { emailVerified: true, hasCard: false, cashPaidUsd: 25, cashRolling30dUsd: 25 };
  qualifies.next = { tier: 't2', missing: [] };
  const html = renderToStaticMarkup(<NextLimitRow status={qualifies} />);
  assert.equal(nextLimit(qualifies)?.action, null);
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /You qualify\. It applies on the next sync\./);
});

test('renders nothing when there is nothing true to say', () => {
  const cases: Array<[string, TierStatus | null]> = [
    ['still loading or the request failed', null],
    ['automatic upgrades off', { ...onT1(), enabled: false }],
    ['a hand-set plan', { ...onT1(), managed: false }],
    ['the top rung', { ...onT1(), next: null }],
    ['the next rung has no published numbers', { ...onT1(), ladder: onT1().ladder!.map((r) => (r.tier === 't2' ? { ...r, limits: undefined } : r)) }],
    ['no ladder in the response', { ...onT1(), ladder: undefined }],
  ];
  for (const [why, status] of cases) {
    assert.equal(nextLimit(status), null, why);
    assert.equal(renderToStaticMarkup(<NextLimitRow status={status} />), '', why);
  }
});

test('a member never fires GET /v1/billing/tier; an owner or admin fires it once', async () => {
  const calls: string[] = [];
  const api = { get: async (path: string) => { calls.push(path); return onT1(); } };
  assert.equal(await loadTierStatus(api, false), null);
  assert.deepEqual(calls, []);
  const s = await loadTierStatus(api, true);
  assert.equal(s?.next?.tier, 't2');
  assert.deepEqual(calls, ['/v1/billing/tier']);
});

test('the Organization page loads the plan once and shows the row under the pool meters, owners and admins only', () => {
  const src = readFileSync(resolve(here, '../app/dashboard/OrganizationTab.tsx'), 'utf8');
  assert.match(src, /const tier = useTierStatus\(api, canViewPlan, authedAt\)/);
  assert.match(src, /\{canViewPlan && <NextLimitRow status=\{tier\.status\} \/>\}/);
  assert.match(src, /<PlanPanel api=\{api\} canManage=\{canViewPlan\} authedAt=\{authedAt\} tier=\{tier\} \/>/);
  // Inside the Usage group, after Storage and before Sandboxes.
  const usage = src.slice(src.indexOf('<SettingsGroup id="usage"'), src.indexOf('</SettingsGroup>', src.indexOf('<SettingsGroup id="usage"')));
  assert.ok(usage.indexOf('label="Storage"') < usage.indexOf('<NextLimitRow'), 'row sits under the Storage meter');
  assert.ok(usage.indexOf('<NextLimitRow') < usage.indexOf('title="Sandboxes"'), 'row sits above Sandboxes');
});
