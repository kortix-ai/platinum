// Spawn rate limits per org: limits.org_overrides, then the org's tier, then the
// platform defaults.
//
// Why it exists. The platform buckets are tuned against abuse: 5 creates/s with
// a burst of 20 per source IP, 20/s with a burst of 100 per org. A benchmark that
// creates 100 sandboxes at once from one CI runner got 20 through, then 429s,
// which the SDK retried silently: on Dev a 40-burst logged 22 refusals and its
// creates trickled in over 5.6 s. The fix is per-org numbers, not looser
// platform ones.
//
// Drives the REAL resolver against seeded config. No Postgres.
import { test, expect, mock, beforeAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});
const { orgSpawnLimits, orgIsAutoManaged, validateOrgOverrides, patchOrgOverride, loadConfig } = await import('./config');

const ORG = 'org_spawn_limits_test';
// The platform defaults as spawnThrottled passes them: limits.spawn_org_* and PT_SPAWN_*.
const DEF = [20, 100, 5, 20] as const;
const limits = (org = ORG) => orgSpawnLimits(org, ...DEF);

async function seed(rows: Array<{ key: string; value: unknown }>) {
  cfgRows = rows;
  await loadConfig();
}

beforeAll(async () => { await seed([]); });

test('an org with no entry gets the platform defaults and the shared IP bucket', async () => {
  await seed([]);
  expect(limits()).toEqual({ orgRatePerS: 20, orgBurst: 100, ipRatePerS: 5, ipBurst: 20, ipOwnBucket: false });
});

test('an override sets each field; only per-IP fields give the org its own IP bucket', async () => {
  await seed([{ key: 'limits.org_overrides', value: {
    [ORG]: { spawnRatePerS: 100, spawnBurst: 300, spawnIpRatePerS: 50, spawnIpBurst: 200 },
    orgOnly: { spawnBurst: 300 },
  } }]);
  expect(limits()).toEqual({ orgRatePerS: 100, orgBurst: 300, ipRatePerS: 50, ipBurst: 200, ipOwnBucket: true });
  // Raising only the org bucket leaves the org on the shared per-IP bucket.
  expect(limits('orgOnly')).toEqual({ orgRatePerS: 20, orgBurst: 300, ipRatePerS: 5, ipBurst: 20, ipOwnBucket: false });
});

test('a tier supplies the org-bucket fields; its per-IP fields are ignored (one IP, many cheap orgs)', async () => {
  await seed([
    { key: 'limits.tiers', value: { bench: { spawnBurst: 500, spawnIpBurst: 400, spawnIpRatePerS: 50 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'bench', spawnIpBurst: 150 }, plain: { tier: 'bench' } } },
  ]);
  // A tier's own IP numbers would give every org on it a separate per-IP bucket.
  expect(limits('plain')).toEqual({ orgRatePerS: 20, orgBurst: 500, ipRatePerS: 5, ipBurst: 20, ipOwnBucket: false });
  // The org's own override still applies.
  expect(limits()).toEqual({ orgRatePerS: 20, orgBurst: 500, ipRatePerS: 5, ipBurst: 150, ipOwnBucket: true });
});

test('a platform rate of 0 (the limiter switched off) stays off for an org with its own numbers', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { spawnRatePerS: 100, spawnIpRatePerS: 50, spawnIpBurst: 200 } } }]);
  expect(orgSpawnLimits(ORG, 0, 100, 0, 20)).toEqual({ orgRatePerS: 0, orgBurst: 100, ipRatePerS: 0, ipBurst: 20, ipOwnBucket: false });
});

test('a stored 0 never switches a limiter off: it inherits the tier, then the default', async () => {
  await seed([
    { key: 'limits.tiers', value: { bench: { spawnRatePerS: 40 } } },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'bench', spawnRatePerS: 0, spawnIpRatePerS: 0, spawnIpBurst: 0 } } },
  ]);
  expect(limits()).toEqual({ orgRatePerS: 40, orgBurst: 100, ipRatePerS: 5, ipBurst: 20, ipOwnBucket: false });
});

test('values are clamped to the platform keys\' maximum, so a typo cannot make an org unlimited', async () => {
  await seed([{ key: 'limits.org_overrides', value: {
    [ORG]: { spawnRatePerS: 1_000_000, spawnBurst: 1_000_000, spawnIpRatePerS: 1_000_000, spawnIpBurst: 1_000_000 },
  } }]);
  expect(limits()).toEqual({ orgRatePerS: 1000, orgBurst: 10000, ipRatePerS: 1000, ipBurst: 10000, ipOwnBucket: true });
});

test('a spawn-only override does not take the org off the automatic tier engine', async () => {
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { spawnIpBurst: 200 } } }]);
  // manualExpressesTier would make this org admin-managed and drop its auto tier.
  expect(orgIsAutoManaged(ORG)).toBe(true);
  await seed([{ key: 'limits.org_overrides', value: { [ORG]: { inflight: 120 } } }]);
  expect(orgIsAutoManaged(ORG)).toBe(false);
});

test('the stored-map validator types the new fields: rates may be fractions, bursts are integers', () => {
  expect(validateOrgOverrides({ [ORG]: { spawnBurst: 200, spawnIpRatePerS: 50, spawnRatePerS: 0.5 } })).toBeNull();
  expect(validateOrgOverrides({ [ORG]: { spawnBurst: '200' } })).toContain('spawnBurst');
  expect(validateOrgOverrides({ [ORG]: { spawnIpBurst: -1 } })).toContain('spawnIpBurst');
  expect(validateOrgOverrides({ [ORG]: { spawnIpBurst: 2.5 } })).toContain('spawnIpBurst');
  expect(validateOrgOverrides({ [ORG]: { spawnIpRatePerS: -0.5 } })).toContain('spawnIpRatePerS');
});

test('the admin PATCH refuses a value the resolver would read differently: 0, over the maximum, a fractional burst', async () => {
  for (const set of [{ spawnIpBurst: 0 }, { spawnBurst: 10_001 }, { spawnRatePerS: 1001 }, { spawnIpBurst: 2.5 }, { spawnIpRatePerS: 'x' }]) {
    const field = Object.keys(set)[0];
    await expect(patchOrgOverride(ORG, { set }, 'test')).rejects.toThrow(`set.${field} must be`);
  }
});

test('spawnThrottled admits on the resolved limits and audits the bucket that refused', () => {
  const SRC = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const fn = SRC.slice(SRC.indexOf('async function spawnThrottled('), SRC.indexOf('async function spawnThrottled(') + 3000);
  expect(fn).toContain('const lim = orgSpawnLimits(');
  // The IP bucket's key: the org's own bucket, or one per org for a create with no client address
  // (rateLimit.ts spawnIpKey; rateLimit.spawn.test.ts and sandboxes.spawn-inprocess.int.test.ts).
  expect(fn).toContain('auth.orgId, spawnIpKey(ip, auth.orgId, lim.ipOwnBucket),');
  expect(fn).toContain('lim.orgRatePerS, lim.orgBurst, lim.ipRatePerS, lim.ipBurst,');
  expect(fn).toContain('const auditKey = r.key;');
});
