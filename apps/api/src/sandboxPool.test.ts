// The sandbox warm pool's pure parts (sandboxPool.ts): which creates a pooled sandbox may serve, its bucket's
// key, which buckets an org wants, and the keeper's retire and fill arithmetic.
import { describe, expect, test } from 'bun:test';
import {
  bucketKey, parseBucketKey, poolRefusal, wantedBuckets, retireReason, fillsNeeded, validBucket,
  DEMAND_MS, MAX_BUCKETS, POOL_TTL_MS, type Bucket, type PooledSandbox,
  publishReady, claimSlot, fillDone, __resetSandboxPoolForTests,
} from './sandboxPool';
import { K, __setConfigValueForTest } from './config';

const plain = { idempotencyKey: false, service: false, query: false };
const B: Bucket = { templateId: 'tpl_01M97NVXYMJ9CAHJ6AMCV1F33M', cpu: 8, ramMb: 16384, diskGb: 20, region: 'us-east' };

describe('poolRefusal', () => {
  test('a template or image create with its size, region, name, metadata and timers is plain', () => {
    expect(poolRefusal({}, plain)).toBeNull();
    expect(poolRefusal({ template: 'pt-base' }, plain)).toBeNull();
    expect(poolRefusal({ image: { base_image: 'ubuntu:24.04' }, cpu: 8, ram_mb: 16384, region: 'us-east' }, plain)).toBeNull();
    expect(poolRefusal({ template: 't', name: 'a', metadata: { k: 1 }, auto_stop_minutes: 5, ttl_seconds: 600, wait: true }, plain)).toBeNull();
    // Defaults the SDK may send are plain too.
    expect(poolRefusal({ template: 't', gpus: 0, envVars: {}, env: {}, ssh_keys: [], volume_ids: [], skipWarmPool: false }, plain)).toBeNull();
  });
  test('anything that changes what boots, what reaches the guest or where it runs is not', () => {
    expect(poolRefusal({ envVars: { A: '1' } }, plain)).toBe('envVars');
    expect(poolRefusal({ env: { A: '1' } }, plain)).toBe('env');
    expect(poolRefusal({ secrets: [{ secret: 's' }] }, plain)).toBe('the secrets field');
    expect(poolRefusal({ volumes: { '/data': 'v' } }, plain)).toBe('the volumes field');
    expect(poolRefusal({ volume_ids: ['v'] }, plain)).toBe('volume_ids');
    expect(poolRefusal({ network: { allow_out: [] } }, plain)).toBe('the network field');
    expect(poolRefusal({ expose: [{ port: 80 }] }, plain)).toBe('the expose field');
    expect(poolRefusal({ ssh_keys: ['ssh-ed25519 x'] }, plain)).toBe('ssh_keys');
    expect(poolRefusal({ gpus: 1 }, plain)).toBe('gpus');
    expect(poolRefusal({ pool: 'fast' }, plain)).toBe('the pool field');
    expect(poolRefusal({ parent_id: 'sbx_x' }, plain)).toBe('the parent_id field');
    expect(poolRefusal({ max_cost_usd: 1 }, plain)).toBe('the max_cost_usd field');
    expect(poolRefusal({ image: { base_image: 'x', setup: ['apt-get install y'] } }, plain)).toBe('image.setup');
    expect(poolRefusal({ image: 'ubuntu' }, plain)).toBe('image');
    expect(poolRefusal({ skipWarmPool: true }, plain)).toBe('skipWarmPool');
  });
  test('an Idempotency-Key, a service create or another query parameter is not', () => {
    expect(poolRefusal({}, { ...plain, idempotencyKey: true })).toBe('an Idempotency-Key');
    expect(poolRefusal({}, { ...plain, service: true })).toBe('a service create');
    expect(poolRefusal({}, { ...plain, query: true })).toBe('a query parameter other than the wait');
  });
});

describe('bucket keys', () => {
  test('round trip, with no region as "-"', () => {
    expect(parseBucketKey(bucketKey(B))).toEqual(B);
    const home = { ...B, region: null };
    expect(bucketKey(home)).toBe('sp:tpl_01M97NVXYMJ9CAHJ6AMCV1F33M:8:16384:20:-');
    expect(parseBucketKey(bucketKey(home))).toEqual(home);
  });
  test('anything else is no bucket', () => {
    for (const k of ['', 'sp:', 'sp:tpl_x:1:2', 'sp:tpl_x:1:2:3:US', 'sp:sbx_x:1:2:3:-', `sp:tpl_x:1:2:3:-'; DROP`]) expect(parseBucketKey(k)).toBeNull();
    expect(validBucket({ ...B, cpu: 0 })).toBe(false);
    expect(validBucket({ ...B, region: 'US East' })).toBe(false);
  });
});

describe('wantedBuckets', () => {
  const now = 1_800_000_000_000;
  test("a granted org's latest buckets within DEMAND_MS, at most MAX_BUCKETS", () => {
    const keys = Array.from({ length: MAX_BUCKETS + 2 }, (_, i) => bucketKey({ ...B, cpu: i + 1 }));
    const demand = { org_a: Object.fromEntries(keys.map((k, i) => [k, now - i * 1000])), org_b: { [bucketKey(B)]: now } };
    const w = wantedBuckets(demand, ['org_a'], now);
    expect([...w.keys()]).toEqual(['org_a']); // org_b is not granted
    expect(w.get('org_a')!.map((b) => b.cpu)).toEqual([1, 2, 3, 4]);
  });
  test('a bucket last noted more than DEMAND_MS ago, or not a bucket, is not wanted', () => {
    const demand = { org_a: { [bucketKey(B)]: now - DEMAND_MS - 1, 'sp:junk': now } };
    expect(wantedBuckets(demand, ['org_a'], now).size).toBe(0);
  });
});

describe('keeper arithmetic', () => {
  const now = 1_800_000_000_000;
  const key = bucketKey(B);
  const row = (over: Partial<PooledSandbox> = {}): PooledSandbox => ({ id: 'sbx_1', orgId: 'org_a', key, state: 'running', createdAt: new Date(now - 60_000), ...over });
  const wanted = new Map([['org_a', [B]]]);
  test('retires what its org or bucket no longer wants, what waited POOL_TTL_MS, what failed', () => {
    expect(retireReason(row(), wanted, now)).toBeNull();
    expect(retireReason(row({ orgId: 'org_b' }), wanted, now)).toBe('its org has no pool now');
    expect(retireReason(row({ key: bucketKey({ ...B, cpu: 2 }) }), wanted, now)).toBe('no create wants its bucket now');
    expect(retireReason(row({ createdAt: new Date(now - POOL_TTL_MS - 1) }), wanted, now)).toContain('waited');
    expect(retireReason(row({ state: 'failed-start' }), wanted, now)).toBe('its sandbox is failed-start');
    expect(retireReason(row({ state: 'provisioning', createdAt: new Date(now - 6 * 60_000) }), wanted, now)).toBe('its sandbox is still provisioning');
    expect(retireReason(row({ state: 'provisioning' }), wanted, now)).toBeNull();
  });

  test("retires a pooled sandbox filled under another placement pool than its org's now (orgDefaultPool)", () => {
    const fast = (o: string) => (o === 'org_a' ? 'fast' : null);
    expect(retireReason(row({ pool: 'fast' }), wanted, now, false, fast)).toBeNull();
    expect(retireReason(row({ pool: null }), wanted, now, false, fast)).toBe("its org's placement pool is now fast, not general");
    expect(retireReason(row({ pool: 'fast' }), wanted, now, false, () => null)).toBe("its org's placement pool is now general, not fast");
    expect(retireReason(row({ pool: null }), wanted, now, false, () => null)).toBeNull();
    // A row read without its pool (an older keeper's shape) is not judged on it.
    expect(retireReason(row(), wanted, now, false, fast)).toBeNull();
  });
  test("fills each wanted bucket up to its org's size, counting the ones still coming up", () => {
    expect(fillsNeeded(wanted, [], () => 3)).toEqual([{ orgId: 'org_a', bucket: B, n: 3 }]);
    expect(fillsNeeded(wanted, [row(), row({ id: 'sbx_2', state: 'provisioning' })], () => 3)).toEqual([{ orgId: 'org_a', bucket: B, n: 1 }]);
    expect(fillsNeeded(wanted, [row(), row({ id: 'sbx_2' })], () => 2)).toEqual([]);
  });
});

describe('daily windows', () => {
  const { windowsError, windowStart, windowBuckets, claimMayFind } = require('./sandboxPool') as typeof import('./sandboxPool');
  const T = 'tpl_01M97NVXYMJ9CAHJ6AMCV1F33M';
  test('a window is {utc "HH:MM", minutes 1..180, size 1..128, template}', () => {
    expect(windowsError([{ utc: '08:45', minutes: 45, size: 100, template: T }])).toBeNull();
    expect(windowsError([{ utc: '08:45', minutes: 45, size: 100 }])).toContain('template');
    expect(windowsError({})).toContain('array');
    expect(windowsError([{ utc: '8:45', minutes: 45, size: 1, template: T }])).toContain('utc');
    expect(windowsError([{ utc: '24:00', minutes: 45, size: 1, template: T }])).toContain('utc');
    expect(windowsError([{ utc: '08:45', minutes: 181, size: 1, template: T }])).toContain('minutes');
    expect(windowsError([{ utc: '08:45', minutes: 45, size: 129, template: T }])).toContain('size');
    expect(windowsError([{ utc: '08:45', minutes: 45, size: 1, template: 'pt-base' }])).toContain('template');
    expect(windowsError([{ utc: '08:45', minutes: 45, size: 1, template: T, extra: 1 }])).toContain('unknown');
    expect(windowsError(Array(5).fill({ utc: '08:45', minutes: 1, size: 1, template: T }))).toContain('at most 4');
  });
  test('a window holds from its start for its minutes, past midnight too', () => {
    const at = (iso: string) => Date.parse(iso);
    const w = { utc: '08:45', minutes: 45, size: 100, template: T };
    expect(windowStart(w, at('2026-12-09T08:44:59Z'))).toBeNull();
    expect(windowStart(w, at('2026-12-09T08:45:00Z'))).toBe(at('2026-12-09T08:45:00Z'));
    expect(windowStart(w, at('2026-12-09T09:29:59Z'))).toBe(at('2026-12-09T08:45:00Z'));
    expect(windowStart(w, at('2026-12-09T09:30:00Z'))).toBeNull();
    expect(windowStart(w, at('2026-12-09T09:35:00Z'), 10 * 60_000)).toBe(at('2026-12-09T08:45:00Z'));   // the claim's grace
    const late = { utc: '23:50', minutes: 30, size: 4, template: T };
    expect(windowStart(late, at('2026-12-10T00:10:00Z'))).toBe(at('2026-12-09T23:50:00Z'));
    expect(windowStart(late, at('2026-12-10T00:20:00Z'))).toBeNull();
  });
  test("a window holds only the org's latest bucket of its template, never its other buckets", () => {
    const now = Date.parse('2026-12-09T09:00:00Z');
    const older = { ...B, cpu: 2 }, other = { ...B, templateId: 'tpl_other' };
    const noted = { [bucketKey(B)]: now - 1000, [bucketKey(older)]: now - 86_400_000, [bucketKey(other)]: now };
    const got = windowBuckets(noted, [{ utc: '08:45', minutes: 45, size: 100, template: B.templateId }, { utc: '08:30', minutes: 60, size: 10, template: B.templateId }], now);
    expect([...got.keys()]).toEqual([bucketKey(B)]);
    expect(got.get(bucketKey(B))?.w.size).toBe(100);      // the larger of two on one bucket
    expect(windowBuckets(noted, [{ utc: '10:00', minutes: 30, size: 100, template: B.templateId }], now).size).toBe(0);
    expect(windowBuckets({ [bucketKey(B)]: now - DEMAND_MS - 1 }, [{ utc: '08:45', minutes: 45, size: 100, template: B.templateId }], now).size).toBe(0);
  });
});

// A claim takes the org's admission lock whether or not a sandbox is there (claimPooledSandbox): prod 2026-12-09,
// 100 creates at once against a pool of 4 waited p50 709 ms for that lock. Only as many claims as the keeper last
// found ready go out at once; without a fresh count, every create tries, as before.
describe('claimSlot', () => {
  const org = 'org_claimslot';
  const key = bucketKey(B);
  const pooled = (n: number, over: Partial<{ state: string; key: string; orgId: string }> = {}) =>
    Array.from({ length: n }, () => ({ orgId: org, key, state: 'running', ...over }));

  test('no count yet (a non-leader, or before the first pass): at most the org\'s pool size at once', () => {
    __resetSandboxPoolForTests();
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 3 } });
    try {
      const slots = Array.from({ length: 5 }, () => claimSlot(org, B, 1_000));
      expect(slots.map((s) => s !== null)).toEqual([true, true, true, false, false]);
      slots[0]!.done(false);
      expect(claimSlot(org, B, 1_000)).not.toBeNull();
    } finally { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); }
  });

  test('2 ready: 2 claims at once, the third goes on at once; a claim that took one leaves 1', () => {
    __resetSandboxPoolForTests();
    publishReady(pooled(2), 1_000);
    const a = claimSlot(org, B, 1_100), b = claimSlot(org, B, 1_100), c = claimSlot(org, B, 1_100);
    expect([!!a, !!b, !!c]).toEqual([true, true, false]);
    a!.done(true);           // took one: 1 ready, 1 claim in flight
    expect(claimSlot(org, B, 1_200)).toBeNull();
    b!.done(false);          // found none (another process took it): 1 ready, none in flight
    const d = claimSlot(org, B, 1_300);
    expect(d).not.toBeNull();
    d!.done(true);
    expect(claimSlot(org, B, 1_400)).toBeNull();   // the last one is gone until the next pass
  });

  test('only running sandboxes of the same org and bucket count', () => {
    __resetSandboxPoolForTests();
    publishReady([...pooled(1, { state: 'provisioning' }), ...pooled(1, { state: 'stopped' }), ...pooled(1, { key: 'other' }), ...pooled(1, { orgId: 'org_other' })], 1_000);
    expect(claimSlot(org, B, 1_100)).toBeNull();
  });

  test('a count older than 10 s is no count: the org\'s pool size bounds the claims again', () => {
    __resetSandboxPoolForTests();
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { sandboxWarmPool: 1 } });
    try {
      publishReady([], 1_000);
      expect(claimSlot(org, B, 1_100)).toBeNull();
      expect(claimSlot(org, B, 11_001)).not.toBeNull();
      expect(claimSlot(org, B, 11_001)).toBeNull();
    } finally { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); }
  });

  test('a fill that comes up counts at once, before the next pass', () => {
    __resetSandboxPoolForTests();
    publishReady([], 1_000);
    expect(claimSlot(org, B, 1_100)).toBeNull();
    fillDone(org, B);
    expect(claimSlot(org, B, 1_200)).not.toBeNull();
  });

  test('done() twice counts once', () => {
    __resetSandboxPoolForTests();
    publishReady(pooled(1), 1_000);
    const a = claimSlot(org, B, 1_100)!;
    a.done(false); a.done(false);
    const b = claimSlot(org, B, 1_200);
    expect(b).not.toBeNull();
    expect(claimSlot(org, B, 1_200)).toBeNull();
  });
});
