// The warm pool's pure parts (browsers/warmPool.ts): which creates a pool may serve, its key, and
// what the keeper retires and fills. The claim itself is warmPool.int.test.ts (a real Postgres).
import { describe, expect, test } from 'bun:test';
import {
  bucketName, bucketOfKey, bucketSize, excessRows, fillLimits, fillsNeeded, parseBuckets, poolBucketOf, poolClass, retireReason, type PooledRow, type PoolBucket,
} from './warmPool';
import { __setConfigValueForTest, browserWarmPoolBucketSize, browserWarmPoolEnabled, browserWarmPoolOrgs, validateOrgOverrides, warmPoolSizesError } from '../config';

const ALL: PoolBucket[] = parseBuckets('headless,headless:US,headful,headful:US');

describe('buckets', () => {
  test('parsed from the config list: kind, optionally a managed country; junk and repeats dropped', () => {
    expect(parseBuckets('headless, headful:DE ,headless,nope,headful:de,headless:USA')).toEqual([
      { kind: 'headless', country: null }, { kind: 'headful', country: 'DE' },
    ]);
    expect(ALL.map(bucketName)).toEqual(['headless', 'headless:US', 'headful', 'headful:US']);
  });
});

describe('which creates a pool serves', () => {
  test('a plain create, and the fields a claim sets, are served', () => {
    expect(poolBucketOf({}, ALL)).toEqual({ kind: 'headless', country: null });
    expect(poolBucketOf({ headful: true, name: 'a', metadata: { k: 'v' }, idle_timeout_minutes: 5, max_duration_minutes: 30, on_expire: 'delete', region: 'eu-west', cdp_access: 'full' }, ALL))
      .toEqual({ kind: 'headful', country: null });
    expect(poolBucketOf({ proxy: { type: 'managed', country: 'US' } }, ALL)).toEqual({ kind: 'headless', country: 'US' });
    // block_ads: the claim writes the hosts file its running Chromium follows (service.ts writeAdHosts).
    expect(poolBucketOf({ block_ads: true, proxy: { type: 'managed', country: 'US' } }, ALL)).toEqual({ kind: 'headless', country: 'US' });
    // What the route passes for an absent field: false, null, undefined or [].
    expect(poolBucketOf({ web_bot_auth: false, persist: false, extensions: undefined, credentialIds: [], captcha: undefined, solve_captchas: false, block_ads: false }, ALL))
      .toEqual({ kind: 'headless', country: null });
  });

  test('anything that changes the browser itself takes the regular path', () => {
    const refused: Record<string, unknown>[] = [
      { profileId: 'bpf_x' }, { fingerprint: false },
      { start_url: 'https://example.com' }, { extensions: [{ id: 'ext' }] }, { credentialIds: ['crd_1'] }, { web_bot_auth: true },
      { solve_captchas: true }, { captcha: { solve: 'auto' }, solve_captchas: true }, { mode: 'auto' }, { record: true }, { cdp_access: 'restricted' },
      { console_events: true }, { persist: true }, { exclusive: true }, { prepare: () => {} }, { loadProfile: () => {} },
      { proxy: { type: 'custom', server: 'http://p:1' } }, { proxy: { type: 'managed' } }, { proxy: { type: 'managed', country: 'US', state: 'CA' } },
      { proxy: { type: 'managed', country: 'US', network: 'mobile' } }, { proxy: { type: 'managed', country: 'DE' } },
      // A field a later change adds is not on the list: regular path.
      { some_new_field: 1 },
    ];
    for (const input of refused) expect([input, poolBucketOf(input, ALL)]).toEqual([input, null]);
  });

  // Dev 2026-12-06: every create with captcha settings or a fingerprint went cold. What a pooled browser
  // already is, or what the claim puts in before the hand-out, is served now.
  test('the built-in CAPTCHA solving (installed at the claim) and a fingerprint the pooled browser already has are served', () => {
    expect(poolBucketOf({ captcha: { solve: 'auto' } }, ALL)).toEqual({ kind: 'headless', country: null });
    expect(poolBucketOf({ captcha: { solve: 'auto', max_solves: 3 }, proxy: { type: 'managed', country: 'US' } }, ALL)).toEqual({ kind: 'headless', country: 'US' });
    // Its platform is the pool's (browsers.default_platform); a country only with that managed proxy's exit.
    expect(poolBucketOf({ fingerprint: { platform: 'linux' } }, ALL, 'linux')).toEqual({ kind: 'headless', country: null });
    expect(poolBucketOf({ fingerprint: { platform: 'windows' } }, ALL, 'windows')).toEqual({ kind: 'headless', country: null });
    expect(poolBucketOf({ fingerprint: { country: 'us', platform: 'linux' }, proxy: { type: 'managed', country: 'US' } }, ALL, 'linux')).toEqual({ kind: 'headless', country: 'US' });
    expect(poolBucketOf({ fingerprint: {} }, ALL)).toEqual({ kind: 'headless', country: null });
  });

  // Kortix's session browsers (us-east, 2026-12-07) name a country with no proxy: the pool is filled for
  // the place its org's creates name (poolPlace.ts), and the place is in the key.
  test('with no managed proxy, a place the fingerprint names is the pool\'s key: served from a pool filled for it', () => {
    expect(poolBucketOf({ fingerprint: { country: 'us' } }, ALL, 'linux')).toEqual({ kind: 'headless', country: null, place: { country: 'US' } });
    expect(poolBucketOf({ fingerprint: { country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE', platform: 'linux' } }, ALL, 'linux'))
      .toEqual({ kind: 'headless', country: null, place: { country: 'DE', locale: 'de-DE', timezone: 'Europe/Berlin' } });
    const restricted = parseBuckets('headless:restricted');
    expect(poolBucketOf({ fingerprint: { country: 'US' }, cdp_access: 'restricted' }, restricted, 'linux')).toEqual({ kind: 'headless', country: null, restricted: true, place: { country: 'US' } });
    const b = { kind: 'headless' as const, country: null };
    const key = (place?: { country?: string; timezone?: string }) => poolClass('org_a', place ? { ...b, place } : b, 'tpl_1', 'us-east');
    expect(key({ country: 'US' })).not.toBe(key());
    expect(key({ country: 'US' })).not.toBe(key({ country: 'DE' }));
    expect(key({ country: 'US' })).not.toBe(key({ country: 'US', timezone: 'America/Chicago' }));
    expect(key({ country: 'US' })).toBe(key({ country: 'US' }));
    // The bucket's name is the same: the place is in the key only.
    expect(key({ country: 'US' }).split('/')[0]).toBe(key().split('/')[0]);
  });

  test('a fingerprint the pooled browser does not have, or CAPTCHA solving it cannot take, is the regular path', () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ fingerprint: { platform: 'mac' } }, 'linux'],
      [{ fingerprint: { country: 'DE' }, proxy: { type: 'managed', country: 'US' } }, 'linux'],
      [{ fingerprint: { locale: 'de-DE' }, proxy: { type: 'managed', country: 'US' } }, 'linux'],
      [{ fingerprint: false }, 'linux'],
      [{ fingerprint: 'linux' }, 'linux'],
      [{ captcha: 'auto' }, 'linux'],
      [{ captcha: { solve: 'auto' }, auto: { mode: 'auto' } }, 'linux'],
    ];
    for (const [input, platform] of refused) expect([input, poolBucketOf(input, ALL, platform)]).toEqual([input, null]);
  });

  // A viewport: the claim sizes the running browser's windows (service.ts claimFromPool, which also keeps
  // only pooled browsers whose screen holds the window). Headless and not restricted only.
  test('a headless viewport is served; a restricted browser\'s, or one that is not an object, is the regular path', () => {
    expect(poolBucketOf({ viewport: { width: 1280, height: 720 } }, ALL)).toEqual({ kind: 'headless', country: null });
    expect(poolBucketOf({ viewport: { width: 1280, height: 720 }, proxy: { type: 'managed', country: 'US' }, captcha: { solve: 'auto' } }, ALL))
      .toEqual({ kind: 'headless', country: 'US' });
    const R = parseBuckets('headless,headless:restricted');
    expect(poolBucketOf({ viewport: { width: 1280, height: 720 }, cdp_access: 'restricted' }, R)).toBeNull();
    expect(poolBucketOf({ viewport: { width: 1280, height: 720 }, headful: true }, ALL)).toBeNull();
    expect(poolBucketOf({ viewport: '1280x720' }, ALL)).toBeNull();
    expect(poolBucketOf({ viewport: null }, ALL)).toEqual({ kind: 'headless', country: null });
  });

  test('only the configured buckets are served', () => {
    expect(poolBucketOf({ headful: true }, parseBuckets('headless'))).toBeNull();
    expect(poolBucketOf({ proxy: { type: 'managed', country: 'us' } }, ALL)).toEqual({ kind: 'headless', country: 'US' });
    expect(poolBucketOf({ proxy: { type: 'managed', country: 'US' } }, parseBuckets('headless,headful:US'))).toBeNull();
  });
});

describe('restricted buckets', () => {
  const R = parseBuckets('headless,headless:US:restricted,headful:restricted');
  test('parsed and named with :restricted after the country', () => {
    expect(R.map(bucketName)).toEqual(['headless', 'headless:US:restricted', 'headful:restricted']);
    expect(parseBuckets('headless:restricted:US')).toEqual([]);
  });
  test('a restricted create is served only by a restricted bucket of its kind and network, a full one never by one', () => {
    expect(poolBucketOf({ cdp_access: 'restricted', proxy: { type: 'managed', country: 'US' } }, R)).toEqual({ kind: 'headless', country: 'US', restricted: true });
    expect(poolBucketOf({ cdp_access: 'restricted', headful: true }, R)).toEqual({ kind: 'headful', country: null, restricted: true });
    expect(poolBucketOf({ cdp_access: 'restricted' }, R)).toBeNull();
    expect(poolBucketOf({ proxy: { type: 'managed', country: 'US' } }, R)).toBeNull();
    expect(poolBucketOf({ headful: true }, R)).toBeNull();
    expect(poolBucketOf({}, R)).toEqual({ kind: 'headless', country: null });
    // Restricted with anything else a pooled browser lacks: the regular path.
    expect(poolBucketOf({ cdp_access: 'restricted', headful: true, credentialIds: ['crd_1'] }, R)).toBeNull();
  });
  test('a restricted bucket has its own key', () => {
    expect(poolClass('org_a', { kind: 'headless', country: 'US', restricted: true }, 'tpl_1', 'eu-west'))
      .not.toBe(poolClass('org_a', { kind: 'headless', country: 'US' }, 'tpl_1', 'eu-west'));
    expect(bucketOfKey(poolClass('org_a', { kind: 'headless', country: 'US', restricted: true }, 'tpl_1', 'eu-west'))).toBe('headless:US:restricted');
  });
});

describe('the key', () => {
  test('the bucket first, then a hash of the template, the region and the org\'s settings', () => {
    const b = { kind: 'headless' as const, country: 'US' };
    const k = poolClass('org_a', b, 'tpl_1', 'eu-west');
    expect(k.startsWith('headless:US/')).toBe(true);
    expect(bucketOfKey(k)).toBe('headless:US');
    expect(poolClass('org_a', b, 'tpl_1', 'eu-west')).toBe(k);
    expect(poolClass('org_a', b, 'tpl_2', 'eu-west')).not.toBe(k);
    expect(poolClass('org_a', b, 'tpl_1', 'us-east')).not.toBe(k);
    expect(poolClass('org_a', { kind: 'headful', country: 'US' }, 'tpl_1', 'eu-west')).not.toBe(k);
  });
});

const row = (o: Partial<PooledRow>): PooledRow => ({
  id: 'brw_1', orgId: 'org_a', key: 'headless/aaaa', readyAt: new Date(1_000_000), answered: true, createdAt: new Date(999_000), sandboxRunning: true, ...o,
});
const current = (m: Record<string, Record<string, string | null>>) =>
  new Map(Object.entries(m).map(([org, keys]) => [org, new Map(Object.entries(keys))]));

describe('the keeper', () => {
  const ttl = 20 * 60_000;
  const now = 1_000_000 + 60_000;
  test('keeps a ready browser whose pool is current', () => {
    expect(retireReason(row({}), current({ org_a: { headless: 'headless/aaaa' } }), now, ttl)).toBeNull();
  });
  test('retires one whose org lost the grant, whose bucket went, or whose key moved (settings or template)', () => {
    expect(retireReason(row({}), current({}), now, ttl)).toBe('the org has no warm pool');
    expect(retireReason(row({}), current({ org_a: { headful: 'headful/bbbb' } }), now, ttl)).toBe('its bucket is no longer pooled');
    expect(retireReason(row({}), current({ org_a: { headless: 'headless/cccc' } }), now, ttl)).toBe('the org\'s settings or the template changed');
    // A bucket whose template is not ready now (null) keeps what it has.
    expect(retireReason(row({}), current({ org_a: { headless: null } }), now, ttl)).toBeNull();
  });
  test('retires a ready one past its TTL or whose sandbox stopped; leaves a fill in flight to its fill', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa' } });
    expect(retireReason(row({}), cur, 1_000_000 + ttl + 1, ttl)).toBe('it waited longer than browsers.warm_pool_ttl_minutes');
    expect(retireReason(row({ sandboxRunning: false }), cur, now, ttl)).toBe('its sandbox is not running');
    expect(retireReason(row({ readyAt: null, sandboxRunning: false }), cur, now + ttl * 5, ttl)).toBeNull();
  });
  test('retires a fill the stale-start sweep failed, and never counts it as filling', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa' } });
    expect(retireReason(row({ failed: true, readyAt: null }), cur, now, ttl)).toBe('its fill failed');
    expect(fillsNeeded(cur, [row({ failed: true, readyAt: null })], 1, new Map())).toEqual([{ orgId: 'org_a', key: 'headless/aaaa', bucket: 'headless', n: 1 }]);
  });
  test('fills each current pool up to its size, counting ready and filling rows and fills in flight', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa', 'headless:US': 'headless:US/dddd', headful: null } });
    const rows = [row({}), row({ id: 'brw_2', readyAt: null })];
    expect(fillsNeeded(cur, rows, 2, new Map())).toEqual([{ orgId: 'org_a', key: 'headless:US/dddd', bucket: 'headless:US', n: 2 }]);
    expect(fillsNeeded(cur, rows, 3, new Map([['org_a headless:US/dddd', 1]]))).toEqual([
      { orgId: 'org_a', key: 'headless/aaaa', bucket: 'headless', n: 1 },
      { orgId: 'org_a', key: 'headless:US/dddd', bucket: 'headless:US', n: 2 },
    ]);
  });
  // limits.org_overrides[org].browserWarmPoolSize: an org that creates in bursts holds more than the
  // platform's size (an org creating 50 at once needs 26 for its median create to be a claim).
  test('each org fills to its own size', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa' }, org_b: { headless: 'headless/bbbb' } });
    const rows = [row({}), row({ id: 'brw_b1', orgId: 'org_b', key: 'headless/bbbb' })];
    const sizes: Record<string, number> = { org_a: 26, org_b: 2 };
    expect(fillsNeeded(cur, rows, (o) => sizes[o], new Map([['org_a headless/aaaa', 5]]))).toEqual([
      { orgId: 'org_a', key: 'headless/aaaa', bucket: 'headless', n: 21 },
      { orgId: 'org_b', key: 'headless/bbbb', bucket: 'headless', n: 1 },
    ]);
  });

  test('a pool above its org\'s size gives back its oldest ready browsers now, not at their TTL', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa' }, org_b: { headless: 'headless/bbbb' } });
    const at = (s: number) => new Date(1_000_000 + s * 1000);
    const rows = [
      row({ id: 'brw_a3', readyAt: at(3) }), row({ id: 'brw_a1', readyAt: at(1) }), row({ id: 'brw_a2', readyAt: at(2) }),
      // A fill in flight and a failed one are neither counted nor given back here.
      row({ id: 'brw_a4', readyAt: null }), row({ id: 'brw_a5', failed: true }),
      row({ id: 'brw_b1', orgId: 'org_b', key: 'headless/bbbb' }),
    ];
    const sizes: Record<string, number> = { org_a: 1, org_b: 4 };
    expect(excessRows(cur, rows, (o) => sizes[o]).map((r) => r.id)).toEqual(['brw_a1', 'brw_a2']);
    sizes.org_a = 3;
    expect(excessRows(cur, rows, (o) => sizes[o])).toEqual([]);
  });

  // An org sizes single buckets (browserWarmPoolSizes): a bucket's size is its own, not its org's.
  test('fills and gives back each bucket to its own size', () => {
    const cur = current({ org_a: { headless: 'headless/aaaa', 'headless:US': 'headless:US/dddd' } });
    const at = (s: number) => new Date(1_000_000 + s * 1000);
    const rows = [
      row({ id: 'brw_h1', readyAt: at(1) }),
      row({ id: 'brw_u1', key: 'headless:US/dddd', readyAt: at(1) }), row({ id: 'brw_u2', key: 'headless:US/dddd', readyAt: at(2) }),
      row({ id: 'brw_u3', key: 'headless:US/dddd', readyAt: at(3) }),
    ];
    const size = (_o: string, b: string) => (b === 'headless' ? 50 : 2);
    expect(fillsNeeded(cur, rows, size, new Map())).toEqual([{ orgId: 'org_a', key: 'headless/aaaa', bucket: 'headless', n: 49 }]);
    expect(excessRows(cur, rows, size).map((r) => r.id)).toEqual(['brw_u1']);
  });

  // browsers.warm_pool_idle_minutes / _idle_floor: a bucket nobody claims from holds the floor, not its size.
  test('a bucket keeps its size while claimed from within the idle time, else the floor; 0 never shrinks', () => {
    const min = 60_000, now = 10_000 * min;
    expect(bucketSize(32, now - 5 * min, now, 30 * min, 1)).toBe(32);
    expect(bucketSize(32, now - 30 * min, now, 30 * min, 1)).toBe(32);
    expect(bucketSize(32, now - 31 * min, now, 30 * min, 1)).toBe(1);
    // Never claimed from (a new grant, a new bucket): the floor until its first claim.
    expect(bucketSize(32, undefined, now, 30 * min, 2)).toBe(2);
    // Never above the bucket's own size.
    expect(bucketSize(1, undefined, now, 30 * min, 2)).toBe(1);
    expect(bucketSize(32, undefined, now, 30 * min, 0)).toBe(0);
    // Idle time 0: off.
    expect(bucketSize(32, undefined, now, 0, 1)).toBe(32);
  });

  test('an idle bucket keeps at least 1: the browser whose claim wakes it', () => {
    expect(() => __setConfigValueForTest('browsers.warm_pool_idle_floor', 0)).toThrow();
    __setConfigValueForTest('browsers.warm_pool_idle_floor', undefined);
  });

  test('fills at once: 2 per org and 6 in all unless browsers.warm_pool_fills says more', () => {
    __setConfigValueForTest('browsers.warm_pool_fills', undefined);
    try {
      expect(fillLimits()).toEqual({ perOrg: 2, all: 6 });
      __setConfigValueForTest('browsers.warm_pool_fills', 4);
      expect(fillLimits()).toEqual({ perOrg: 4, all: 6 });
      // One org's fills never wait on the all-orgs cap below its own.
      __setConfigValueForTest('browsers.warm_pool_fills', 8);
      expect(fillLimits()).toEqual({ perOrg: 8, all: 8 });
      // Up to 16: a 64-browser bucket refills twice as many at once.
      __setConfigValueForTest('browsers.warm_pool_fills', 16);
      expect(fillLimits()).toEqual({ perOrg: 16, all: 16 });
      // The registry refuses what the admin route refuses: 0, fractions, past 16.
      for (const bad of [0, 2.5, 17]) expect(() => __setConfigValueForTest('browsers.warm_pool_fills', bad)).toThrow();
    } finally { __setConfigValueForTest('browsers.warm_pool_fills', undefined); }
  });
});

// limits.org_overrides[org].browserWarmPoolSizes: one org's size of single buckets (config.ts).
describe('an org\'s own bucket sizes', () => {
  const ORG = 'org_bucketsizes';
  const set = (entry: Record<string, unknown> | undefined, size: number | undefined = 2) => {
    __setConfigValueForTest('browsers.warm_pool_size', size);
    __setConfigValueForTest('limits.org_overrides', entry ? { [ORG]: entry } : undefined);
  };
  test('a named bucket takes its own size, held; any other the org\'s size, else the platform\'s', () => {
    try {
      set({ browserWarmPool: true, browserWarmPoolSize: 8, browserWarmPoolSizes: { headless: 50, headful: 0, 'headless:US': 4 } });
      expect(browserWarmPoolBucketSize(ORG, 'headless')).toEqual({ size: 50, own: true });
      expect(browserWarmPoolBucketSize(ORG, 'headful')).toEqual({ size: 0, own: true });
      expect(browserWarmPoolBucketSize(ORG, 'headless:US')).toEqual({ size: 4, own: true });
      expect(browserWarmPoolBucketSize(ORG, 'headful:US')).toEqual({ size: 8, own: false });
      set({ browserWarmPool: true, browserWarmPoolSizes: { headless: 50 } });
      expect(browserWarmPoolBucketSize(ORG, 'headful')).toEqual({ size: 2, own: false });
      // A stored size above the maximum reads as the maximum (the admin PATCH refuses it).
      set({ browserWarmPool: true, browserWarmPoolSizes: { headless: 500 } });
      expect(browserWarmPoolBucketSize(ORG, 'headless').size).toBe(64);
      // browsers.warm_pool_size 0 stays every pool's switch.
      set({ browserWarmPool: true, browserWarmPoolSizes: { headless: 50 } }, 0);
      expect(browserWarmPoolBucketSize(ORG, 'headless').size).toBe(0);
      expect(browserWarmPoolOrgs()).not.toContain(ORG);
    } finally { set(undefined, undefined); }
  });
  test('an org whose only size is one bucket\'s is granted a pool; one with every size 0 is not', () => {
    try {
      set({ browserWarmPool: true, browserWarmPoolSize: 0, browserWarmPoolSizes: { headless: 50 } });
      expect(browserWarmPoolOrgs()).toContain(ORG);
      expect(browserWarmPoolEnabled(ORG)).toBe(true);
      set({ browserWarmPool: true, browserWarmPoolSize: 0, browserWarmPoolSizes: { headless: 0 } });
      expect(browserWarmPoolOrgs()).not.toContain(ORG);
      expect(browserWarmPoolEnabled(ORG)).toBe(false);
      // Sizes without the grant are no pool.
      set({ browserWarmPoolSizes: { headless: 50 } });
      expect(browserWarmPoolEnabled(ORG)).toBe(false);
    } finally { set(undefined, undefined); }
  });
  test('only bucket names to whole sizes are taken', () => {
    expect(warmPoolSizesError({ headless: 50, 'headful:US': 0, 'headless:DE:restricted': 3 }, 64)).toBeNull();
    expect(warmPoolSizesError({ headless: 65 }, 64)).toMatch(/integer from 0 to 64/);
    expect(warmPoolSizesError({ headless: -1 }, 64)).toMatch(/integer from 0 to 64/);
    expect(warmPoolSizesError({ headless: 1.5 }, 64)).toMatch(/integer/);
    expect(warmPoolSizesError({ chrome: 2 }, 64)).toMatch(/not a bucket/);
    expect(warmPoolSizesError([2], 64)).toMatch(/object/);
    expect(warmPoolSizesError(50, 64)).toMatch(/object/);
    // The stored map: a larger size is kept (read as the maximum), and a name this release does not know
    // (a newer one's bucket) never refuses every org's overrides; a size that is no whole number does.
    expect(validateOrgOverrides({ [ORG]: { browserWarmPoolSizes: { headless: 500 } } })).toBeNull();
    expect(validateOrgOverrides({ [ORG]: { browserWarmPoolSizes: { 'headless:XX:newer': 2 } } })).toBeNull();
    expect(validateOrgOverrides({ [ORG]: { browserWarmPoolSizes: { headless: -1 } } })).toMatch(/browserWarmPoolSizes/);
  });
});
