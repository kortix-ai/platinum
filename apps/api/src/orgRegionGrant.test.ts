// A region is opt-in per org. The failure this guards is not a crash: it is an
// org quietly gaining — or quietly losing — a region because a map was shaped
// slightly differently than expected.
import { test, expect, describe } from 'bun:test';
import { grantedRegionsFrom } from './config';

describe('per-org region grants', () => {
  const map = {
    org_pilot:  { regions: ['us-east'] },
    org_two:    { regions: ['us-east', 'ap-south'] },
    org_plain:  { tier: 't2' },
    org_broken: { regions: 'us-east' },          // a string, not a list
    org_mixed:  { regions: ['us-east', 42, '', null] },
  };

  test('a granted org gets exactly its list', () => {
    expect(grantedRegionsFrom(map, 'org_pilot')).toEqual(['us-east']);
    expect(grantedRegionsFrom(map, 'org_two')).toEqual(['us-east', 'ap-south']);
  });

  test('an org with no grant gets nothing — not everything', () => {
    expect(grantedRegionsFrom(map, 'org_plain')).toEqual([]);
    expect(grantedRegionsFrom(map, 'org_absent')).toEqual([]);
  });

  test('a malformed grant reads as NO grant, never as a wildcard', () => {
    // The direction of the error matters: a typo must leave an org on the
    // region it already had, never silently move it to an untested one.
    expect(grantedRegionsFrom(map, 'org_broken')).toEqual([]);
  });

  test('non-string entries are dropped rather than trusted', () => {
    expect(grantedRegionsFrom(map, 'org_mixed')).toEqual(['us-east']);
  });

  test('no org, no map, and a junk map are all empty', () => {
    expect(grantedRegionsFrom(map, null)).toEqual([]);
    expect(grantedRegionsFrom(null, 'org_pilot')).toEqual([]);
    expect(grantedRegionsFrom('nonsense', 'org_pilot')).toEqual([]);
  });
});
