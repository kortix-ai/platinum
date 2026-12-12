import { describe, expect, test } from 'bun:test';
import { spawnAdmit, spawnIpKey, shouldAuditThrottle } from './rateLimit';

// spawnAdmit is pure apart from the module-global bucket Map, so every case
// below uses a UNIQUE org id / ip and passes an explicit `now` (never
// Date.now()) so refill is deterministic and cases cannot contaminate each other.

describe('spawnAdmit', () => {
  test('rotating IPs cannot outrun the org bucket (the regression case)', () => {
    const org = 'org-rotate';
    const t = 1_000;
    let allowed = 0;
    let firstDenial: any = null;
    for (let i = 0; i < 150; i++) {
      const r = spawnAdmit(org, `rot-ip-${i}`, 20, 100, 5, 20, t);
      if (r.ok) allowed++;
      else if (!firstDenial) firstDenial = r;
    }
    // Before this fix every one of the 150 would have been allowed: each fresh
    // IP is a never-seen key and a never-seen key is always admitted.
    expect(allowed).toBe(100);
    expect(firstDenial.bucket).toBe('org');
    expect(firstDenial.limitPerS).toBe(20);
    expect(firstDenial.burst).toBe(100);
  });

  test('many orgs through one IP are not cross-throttled by the org bucket', () => {
    const ip = 'shared-ip-manyorgs';
    for (let i = 0; i < 50; i++) {
      // ipRate 0 isolates the org axis: this asserts no cross-org coupling.
      expect(spawnAdmit(`org-many-${i}`, ip, 20, 100, 0, 0, 2_000).ok).toBe(true);
    }
  });

  test('org under limit, IP over: the denial is labelled ip', () => {
    const org = 'org-ipheavy';
    const ip = 'ip-heavy';
    let denial: any = null;
    for (let i = 0; i < 25; i++) {
      const r = spawnAdmit(org, ip, 1000, 10_000, 5, 20, 3_000);
      if (!r.ok && !denial) denial = r;
    }
    expect(denial).not.toBeNull();
    expect(denial.bucket).toBe('ip');
    expect(denial.retryAfterS).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(denial.retryAfterS)).toBe(true);
  });

  test('orgRate=0 disables only the org bucket', () => {
    const org = 'org-zero-orgrate';
    let denial: any = null;
    for (let i = 0; i < 40; i++) {
      const r = spawnAdmit(org, `zero-org-ip`, 0, 1, 5, 20, 4_000);
      if (!r.ok && !denial) denial = r;
    }
    // orgBurst of 1 would have denied immediately if the org bucket ran at all.
    expect(denial.bucket).toBe('ip');
  });

  test('ipRate=0 disables only the IP bucket', () => {
    const org = 'org-zero-iprate';
    let denial: any = null;
    for (let i = 0; i < 40; i++) {
      const r = spawnAdmit(org, `zero-ip-ip-${i}`, 5, 20, 0, 1, 5_000);
      if (!r.ok && !denial) denial = r;
    }
    expect(denial.bucket).toBe('org');
  });

  test('both rates 0 admits everything', () => {
    for (let i = 0; i < 10; i++) {
      expect(spawnAdmit('org-allzero', 'ip-allzero', 0, 1, 0, 1, 6_000).ok).toBe(true);
    }
  });

  test('retryAfterS is >= 1 and finite on every denial', () => {
    const org = 'org-retry';
    let denials = 0;
    for (let i = 0; i < 30; i++) {
      const r = spawnAdmit(org, `retry-ip-${i}`, 0.5, 5, 0, 0, 7_000);
      if (!r.ok) {
        denials++;
        expect(Number.isFinite(r.retryAfterS)).toBe(true);
        expect(r.retryAfterS).toBeGreaterThanOrEqual(1);
      }
    }
    expect(denials).toBeGreaterThan(0);
  });

  test('an org with its own IP bucket neither drains nor resizes the shared one', () => {
    const ip = 'shared-ip-own-bucket';
    // The configured org: its own per-IP bucket, burst 200 (orgSpawnLimits().ipOwnBucket).
    let own = 0;
    for (let i = 0; i < 150; i++) if (spawnAdmit('org-own-ip', `${ip}@org-own-ip`, 1000, 10_000, 50, 200, 9_000).ok) own++;
    expect(own).toBe(150);
    // A neighbour behind the same address still has the full shared burst of 20, at 20.
    let shared = 0;
    let denial: any = null;
    for (let i = 0; i < 25; i++) {
      const r = spawnAdmit('org-neighbour', ip, 1000, 10_000, 5, 20, 9_000);
      if (r.ok) shared++;
      else if (!denial) denial = r;
    }
    expect(shared).toBe(20);
    expect(denial.burst).toBe(20);
  });

  test('a denial names the bucket key that refused it', () => {
    let orgDenial: any = null;
    for (let i = 0; i < 3 && !orgDenial; i++) {
      const r = spawnAdmit('org-keyname', `keyname-ip-${i}`, 1, 2, 0, 0, 10_000);
      if (!r.ok) orgDenial = r;
    }
    expect(orgDenial.key).toBe('spawn-org:org-keyname');
    let ipDenial: any = null;
    for (let i = 0; i < 3 && !ipDenial; i++) {
      const r = spawnAdmit('org-keyname-ip', 'keyname-ip@org-keyname-ip', 0, 1, 1, 2, 10_000);
      if (!r.ok) ipDenial = r;
    }
    expect(ipDenial.key).toBe('spawn:keyname-ip@org-keyname-ip');
  });

  test('a drained org bucket refills over time', () => {
    const org = 'org-refill';
    for (let i = 0; i < 6; i++) spawnAdmit(org, 'refill-ip', 1, 5, 0, 0, 8_000);
    expect(spawnAdmit(org, 'refill-ip', 1, 5, 0, 0, 8_000).ok).toBe(false);
    // 3s later at 1 token/s there is at least one whole token again.
    expect(spawnAdmit(org, 'refill-ip', 1, 5, 0, 0, 11_000).ok).toBe(true);
  });
});

describe('shouldAuditThrottle', () => {
  test('samples to at most one row per key per 10s', () => {
    const k = 'spawn-org:audit-sample';
    expect(shouldAuditThrottle(k, 100_000)).toBe(true);
    expect(shouldAuditThrottle(k, 109_000)).toBe(false);
    expect(shouldAuditThrottle(k, 111_000)).toBe(true);
  });

  test('keys are independent', () => {
    expect(shouldAuditThrottle('spawn-org:indep-a', 200_000)).toBe(true);
    expect(shouldAuditThrottle('spawn:indep-b', 200_000)).toBe(true);
    expect(shouldAuditThrottle('spawn-org:indep-a', 200_500)).toBe(false);
  });
});

describe('spawnIpKey: creates with no client address key their IP bucket on their org', () => {
  test('the key: an address as itself; no address, or an org with its own IP limits, per org', () => {
    expect(spawnIpKey('203.0.113.7', 'org_a', false)).toBe('203.0.113.7');
    expect(spawnIpKey('203.0.113.7', 'org_a', true)).toBe('203.0.113.7@org_a');
    expect(spawnIpKey('unknown', 'org_a', false)).toBe('unknown@org_a');
    expect(spawnIpKey('unknown', 'org_b', false)).toBe('unknown@org_b');
  });
  test("one org's burst of in-process creates no longer refuses another org's", () => {
    const t = 7_000;
    const a = 'org-inproc-a', b = 'org-inproc-b';
    let allowedA = 0;
    for (let i = 0; i < 50; i++) if (spawnAdmit(a, spawnIpKey('unknown', a, false), 20, 100, 5, 20, t).ok) allowedA++;
    // A is held to the IP axis's burst (20) on its own key...
    expect(allowedA).toBe(20);
    // ...and B, in the same instant, still has its whole burst.
    let allowedB = 0;
    for (let i = 0; i < 20; i++) if (spawnAdmit(b, spawnIpKey('unknown', b, false), 20, 100, 5, 20, t).ok) allowedB++;
    expect(allowedB).toBe(20);
  });
  test('two orgs behind one real address still share that address\'s bucket (unchanged)', () => {
    const t = 9_000;
    const ip = '198.51.100.9';
    let allowed = 0;
    for (let i = 0; i < 15; i++) if (spawnAdmit('org-real-a', spawnIpKey(ip, 'org-real-a', false), 20, 100, 5, 20, t).ok) allowed++;
    for (let i = 0; i < 15; i++) if (spawnAdmit('org-real-b', spawnIpKey(ip, 'org-real-b', false), 20, 100, 5, 20, t).ok) allowed++;
    expect(allowed).toBe(20);
  });
});
