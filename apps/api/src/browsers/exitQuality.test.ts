// The managed exit's quality filter (browsers/exitQuality.ts): which AS numbers are hosting or proxy networks, the
// vendored list's shape, and who has the filter. The exit check, the race and recovery's switches are tested where
// they use it (proxy.test.ts, exitRace.test.ts, blockRecovery.test.ts).
//
// Run: cd apps/api && bun test src/browsers/exitQuality.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, exitHostingFilterEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { HOSTING_ASNS_SOURCE, LISTED_HOSTING_ASNS } from '../data/hostingAsns';
import { hostingAsn, hostingReason, SEED_HOSTING_ASNS } from './exitQuality';

afterEach(() => { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); __setConfigValueForTest(K.BROWSERS_EXIT_HOSTING_FILTER, undefined); });

// Every network the managed US pool handed out on Dev, 2026-12-07 (111 exits looked up through ipinfo.io).
const CONSUMER_SEEN = [7922, 22773, 7018, 6079, 701, 6128, 20001, 21928, 209, 10796, 20115, 11427, 33363, 395748, 22987, 5650, 19331, 11492, 27611,
  22709, 11776, 12271, 11351, 30600, 5089, 3257, 30036];
const HOSTING_SEEN = [62816, 21743, 219329, 20055];

describe('which networks', () => {
  test('the four non-consumer networks seen on Dev are hosting; every consumer network seen there is not', () => {
    for (const a of HOSTING_SEEN) expect(hostingAsn(a)).toBe(true);
    for (const a of CONSUMER_SEEN) expect(hostingAsn(a)).toBe(false);
    expect(hostingReason(62816)).toBe('AS62816 is a hosting or proxy network, not a consumer line');
    expect(hostingReason(7922)).toBeNull();
  });
  test('the vendored list\'s cloud and hosting networks are; an exit whose lookup named no network never is', () => {
    for (const a of [16509, 14061, 15169, 24940]) expect(hostingAsn(a)).toBe(true); // Amazon, DigitalOcean, Google, Hetzner
    expect(hostingAsn(undefined)).toBe(false);
    expect(hostingAsn(null)).toBe(false);
  });
  test('the vendored list is sorted, unique, the count its source names; the seed is apart from it', () => {
    expect(LISTED_HOSTING_ASNS.length).toBe(HOSTING_ASNS_SOURCE.count);
    expect([...LISTED_HOSTING_ASNS].sort((a, b) => a - b)).toEqual([...LISTED_HOSTING_ASNS]);
    expect(new Set(LISTED_HOSTING_ASNS).size).toBe(LISTED_HOSTING_ASNS.length);
    expect(SEED_HOSTING_ASNS.map((s) => s.asn).sort()).toEqual([...HOSTING_SEEN].sort());
  });
});

describe('who has it', () => {
  test('off by default; the flag turns every org on; an org override wins either way; patchable, a boolean', () => {
    expect(exitHostingFilterEnabled('org_a')).toBe(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserExitFilter: true } });
    expect([exitHostingFilterEnabled('org_a'), exitHostingFilterEnabled('org_b')]).toEqual([true, false]);
    __setConfigValueForTest(K.BROWSERS_EXIT_HOSTING_FILTER, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserExitFilter: false } });
    expect([exitHostingFilterEnabled('org_a'), exitHostingFilterEnabled('org_b'), exitHostingFilterEnabled(null)]).toEqual([false, true, true]);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserExitFilter')).toBe(true);
    expect(configValidationError(REGISTRY[K.ORG_OVERRIDES], { org_a: { browserExitFilter: 'yes' } })).toContain('browserExitFilter must be a boolean');
  });
});
