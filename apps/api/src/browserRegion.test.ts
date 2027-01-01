// One org's default browser region (config.ts browserRegionFor, api/browsers.ts): limits.org_overrides[org]
// .browserRegion is where its browser creates that name no region land. Unset, malformed, or an unreadable
// config: null, and a create lands where it always has (its template's region).
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, browserRegionFor, validateOrgOverrides } from './config';

afterEach(() => { __setConfigValueForTest('limits.org_overrides', undefined); });

test('the override names it; every other org has none', () => {
  __setConfigValueForTest('limits.org_overrides', { us: { browserRegion: 'us-east' }, eu: { browserRegion: 'eu-west' }, other: { maxCpu: 4 } });
  expect(['us', 'eu', 'other', 'nobody'].map(browserRegionFor)).toEqual(['us-east', 'eu-west', null, null]);
  expect(browserRegionFor(null)).toBeNull();
  expect(browserRegionFor(undefined)).toBeNull();
});

test('the stored map takes a region name and refuses anything else', () => {
  expect(validateOrgOverrides({ o: { browserRegion: 'us-east' } })).toBeNull();
  for (const bad of ['', 'US-EAST', 'us east', 'x', 5, true, ['us-east'], 'a'.repeat(40)]) {
    expect(validateOrgOverrides({ o: { browserRegion: bad } })).toContain('browserRegion');
  }
});
