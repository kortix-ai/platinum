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
import { NextLimitRow, PlanPanel, loadTierStatus, nextLimit, type TierStatus } from '../app/dashboard/PlanPanel';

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
  const html = renderToStaticMarkup(<NextLimitRow status={onT1()} viewerIsOwner />);
  assert.match(html, /Next limit: 64\u00a0vCPU, 128\u00a0GB\u00a0memory, 1,000\u00a0GB\u00a0storage/);
  // Each item is held together, so a narrow screen wraps only at the commas.
  assert.equal(nextLimit(onT1())?.pool, '64\u00a0vCPU, 128\u00a0GB\u00a0memory, 1,000\u00a0GB\u00a0storage');
  assert.match(html, /Pay \$15\.00 more\./);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, />Add credits</);
  assert.match(html, /data-variant="text"/);   // a quiet link-style action, never a filled button
});

test('only the next step: no tier keys, no higher rung, no current-tier numbers', () => {
  const html = renderToStaticMarkup(<NextLimitRow status={onT1()} viewerIsOwner />);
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
  assert.match(renderToStaticMarkup(<NextLimitRow status={unverified} viewerIsOwner />), /Verify your email\./);

  const qualifies = onT1();
  qualifies.signals = { emailVerified: true, hasCard: false, cashPaidUsd: 25, cashRolling30dUsd: 25 };
  qualifies.next = { tier: 't2', missing: [] };
  const html = renderToStaticMarkup(<NextLimitRow status={qualifies} viewerIsOwner />);
  assert.equal(nextLimit(qualifies)?.action, null);
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /You qualify\. It applies on the next sync\./);
});

// signals.emailVerified is the org OWNER's email, and Billing's verify prompt is the viewer's own. An admin who is not
// the owner cannot act on it, so they get no Verify email action, and the item says who acts on it.
const ownerUnverified = (cashPaidUsd: number, missing: string[]): TierStatus => ({
  ...onT1(),
  signals: { emailVerified: false, hasCard: false, cashPaidUsd, cashRolling30dUsd: cashPaidUsd },
  next: { tier: 't2', missing },
});

test('an admin who is not the owner: no Verify email action, and the email item names the owner', () => {
  const s = ownerUnverified(30, ['Verify your email']);
  const n = nextLimit(s, { viewerIsOwner: false });
  assert.equal(n?.action, null);
  assert.deepEqual(n?.missing, ['The owner needs to verify their email']);
  const html = renderToStaticMarkup(<NextLimitRow status={s} viewerIsOwner={false} />);
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(html, /Verify/);
  assert.match(html, /The owner needs to verify their email\./);
  assert.match(html, /Next limit: 64 vCPU/);   // the row itself still shows
});

test('an admin who is not the owner still gets Add credits when pay is missing; other items are untouched', () => {
  const s = ownerUnverified(10, ['Verify your email', 'Pay $15.00 more']);
  const n = nextLimit(s, { viewerIsOwner: false });
  assert.deepEqual(n?.action, { label: 'Add credits', hash: 'billing' });
  assert.deepEqual(n?.missing, ['The owner needs to verify their email', 'Pay $15.00 more']);
  const html = renderToStaticMarkup(<NextLimitRow status={s} viewerIsOwner={false} />);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, />Add credits</);
  assert.match(html, /The owner needs to verify their email\. Pay \$15\.00 more\./);
  // Only the exact server string is reworded: anything else passes through as the server sent it.
  const other = ownerUnverified(10, ['Verify your email address', 'Pay $15.00 more (last 30 days)']);
  assert.deepEqual(nextLimit(other, { viewerIsOwner: false })?.missing, ['Verify your email address', 'Pay $15.00 more (last 30 days)']);
});

test('for the owner, and for nextLimit() without the option, nothing changes: Verify email and the server wording', () => {
  const s = ownerUnverified(30, ['Verify your email']);
  const byDefault = nextLimit(s);
  assert.deepEqual(byDefault?.action, { label: 'Verify email', hash: 'billing' });
  assert.deepEqual(byDefault?.missing, ['Verify your email']);
  assert.deepEqual(nextLimit(s, {}), byDefault);
  assert.deepEqual(nextLimit(s, { viewerIsOwner: true }), byDefault);
  const html = renderToStaticMarkup(<NextLimitRow status={s} viewerIsOwner />);
  assert.match(html, />Verify email</);
  assert.match(html, /Verify your email\./);
  assert.doesNotMatch(html, /The owner needs to verify/);
});

test('the row requires the owner flag: a caller that leaves it out does not compile', () => {
  // `bun run typecheck` fails if viewerIsOwner ever becomes optional again (the directive would be unused).
  // @ts-expect-error viewerIsOwner is required
  const forgot = <NextLimitRow status={null} />;
  assert.equal(renderToStaticMarkup(forgot), '');
});

// The Plan panel's Tiers group lists the rungs and nothing else: the next step is the Usage row's job, on the same
// page, and no rung asks for a saved card any more.
test('the Tiers group lists the rungs only: no Next row, no status line', () => {
  const api = { get: async () => { throw new Error('the panel was handed its load and must not fetch'); } } as never;
  const render = (status: TierStatus) =>
    renderToStaticMarkup(<PlanPanel api={api} canManage tier={{ status, err: '', retry: () => {} }} />);
  const tiersGroup = (html: string) => {
    const at = html.indexOf('id="sg-tiers"');
    assert.ok(at > 0, 'the Tiers group renders');
    return html.slice(at);
  };

  for (const [why, status] of [
    ['below the next rung', onT1()],
    ['owner unverified', ownerUnverified(10, ['Verify your email', 'Pay $15.00 more'])],
    ['the top rung', { ...onT1(), currentTier: 't3', next: null }],
  ] as Array<[string, TierStatus]>) {
    const tiers = tiersGroup(render(status));
    assert.doesNotMatch(tiers, /Next: |Still needed|Highest tier|highest tier/, why);
    assert.doesNotMatch(tiers, /Email verified|Email not verified|card on file|no card|\$\d+\.\d\d paid/, why);
    assert.doesNotMatch(tiers, /Verify your email|Pay \$15\.00 more|You qualify/, why);
    // Every rung is still listed, in rank order, with what unlocks it, and nothing comes after the last one.
    const rungs = [...tiers.matchAll(/Tier (\d)/g)].map((m) => m[1]);
    assert.deepEqual(rungs, ['0', '1', '2', '3'], why);
    assert.equal((tiers.match(/Unlocks at /g) ?? []).length, 4, why);
    assert.equal((tiers.match(/class="dx-srow"/g) ?? []).length, 4, `${why}: one row per rung, nothing after`);
  }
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
    assert.equal(renderToStaticMarkup(<NextLimitRow status={status} viewerIsOwner />), '', why);
    assert.equal(renderToStaticMarkup(<NextLimitRow status={status} viewerIsOwner={false} />), '', why);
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
  assert.match(src, /\{canViewPlan && <NextLimitRow status=\{tier\.status\} viewerIsOwner=\{isOwner\} \/>\}/);
  // The owner bit is the viewer's org membership role, nothing looser (an admin or a platform admin is not the owner).
  assert.match(src, /const myRole = me\?\.orgRole \?\? activeOrg\?\.role \?\? 'member';/);
  assert.match(src, /const isOwner = myRole === 'owner';/);
  assert.match(src, /<PlanPanel api=\{api\} canManage=\{canViewPlan\} authedAt=\{authedAt\} tier=\{tier\} \/>/);
  // Inside the Usage group, after Storage and before Sandboxes.
  const usage = src.slice(src.indexOf('<SettingsGroup id="usage"'), src.indexOf('</SettingsGroup>', src.indexOf('<SettingsGroup id="usage"')));
  assert.ok(usage.indexOf('label="Storage"') < usage.indexOf('<NextLimitRow'), 'row sits under the Storage meter');
  assert.ok(usage.indexOf('<NextLimitRow') < usage.indexOf('title="Sandboxes"'), 'row sits above Sandboxes');
});
