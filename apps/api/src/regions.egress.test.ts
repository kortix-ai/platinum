// The country a region's sandboxes appear to be in with no proxy.
//
// A browser with no proxy that names no place presents this country's languages and timezone
// (browsers/service.ts), so they agree with the address a page sees. It comes from where the
// region's hosts are, by their zone: one public region spans countries by deployment
// (Development's eu-west hosts are Scaleway Paris, fr-par-2; Production's are Scaleway
// Amsterdam, nl-ams-2), so no per-region default could be right for both. The live map's
// egress_country overrides it.

import { test, expect, beforeEach, mock } from 'bun:test';

let regionMap: Record<string, any> | null = null;

const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
}));
const { countryOfDatacenter, egressCountryForRegion } = await import('./regions');
const { DATACENTER_COUNTRIES, DEFAULT_REGIONS } = await import('./regionsDefault');

beforeEach(() => { regionMap = null; });

test('the datacenter map: each Scaleway datacenter and the us-east one, by datacenter or zone', () => {
  expect(DATACENTER_COUNTRIES).toEqual({ 'fr-par': 'FR', 'nl-ams': 'NL', 'pl-waw': 'PL', 'us-east': 'US' });
  for (const [name, cc] of [
    ['fr-par', 'FR'], ['fr-par-1', 'FR'], ['fr-par-2', 'FR'], ['FR-PAR-3', 'FR'],
    ['nl-ams', 'NL'], ['nl-ams-2', 'NL'], ['pl-waw', 'PL'], ['pl-waw-3', 'PL'], ['us-east', 'US'], ['us-east-1', 'US'],
  ]) expect(countryOfDatacenter(name), name).toBe(cc);
  // A preset key names no country: one region spans countries by deployment. A name that only
  // starts like a prefix is not that datacenter.
  for (const name of ['eu-west', 'eu-west-1', 'fr-parx', 'nl-amsterdam', 'tz', '', null, undefined]) {
    expect(countryOfDatacenter(name as any), String(name)).toBeNull();
  }
  // No default region carries a country of its own any more: it comes from its hosts.
  for (const def of Object.values(DEFAULT_REGIONS)) expect(def.egress_country).toBeUndefined();
});

test('Development-like eu-west (its hosts in fr-par) is FR; Production-like (nl-ams-2) is NL', () => {
  // Development registers hosts as fr-par / fr-par-2 (DEPLOY.md); a tag of the preset key alone
  // is placed by its zone.
  expect(egressCountryForRegion('eu-west', [{ region: 'fr-par', zone: 'fr-par-2' }, { region: 'eu-west', zone: 'fr-par-1' }])).toBe('FR');
  // Production's hosts tag the preset and sit in Scaleway Amsterdam.
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'nl-ams-2' }, { region: 'eu-west', zone: 'nl-ams-2' }])).toBe('NL');
  // With no zone, the datacenter tag places the host.
  expect(egressCountryForRegion('eu-west', [{ region: 'nl-ams', zone: '' }])).toBe('NL');
  // Only hosts of the region's datacenters count: a US host does not make eu-west mixed.
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'nl-ams-2' }, { region: 'us-east', zone: 'us-east' }])).toBe('NL');
  expect(egressCountryForRegion('us-east', [{ region: 'us-east', zone: 'us-east' }, { region: 'eu-west', zone: 'nl-ams-2' }])).toBe('US');
});

test('mixed or unknown hosts fall back to no country (the US default)', () => {
  expect(egressCountryForRegion('eu-west', [{ region: 'fr-par', zone: 'fr-par-2' }, { region: 'eu-west', zone: 'nl-ams-2' }])).toBeNull();
  // A host whose zone names no country could take the browser: it is not counted as either.
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'nl-ams-2' }, { region: 'eu-west', zone: 'eu-west-1' }])).toBeNull();
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'eu-west-1' }])).toBeNull();
  // No hosts: the region's datacenters as the map lists them. eu-west lists the preset key and two
  // countries; us-east lists its own datacenter.
  expect(egressCountryForRegion('eu-west', [])).toBeNull();
  expect(egressCountryForRegion('us-east', [])).toBe('US');
  // No region, an unknown one, or a key every object has.
  for (const r of [null, undefined, '', 'nowhere', 'constructor', '__proto__']) expect(egressCountryForRegion(r as any, [{ region: 'fr-par', zone: 'fr-par-2' }])).toBeNull();
});

test('the live map: its own datacenters count, and an explicit egress_country wins', () => {
  regionMap = { lab: { label: 'Lab', datacenters: ['lab', 'pl-waw'] } };
  expect(egressCountryForRegion('lab', [{ region: 'lab', zone: 'pl-waw-2' }])).toBe('PL');
  expect(egressCountryForRegion('eu-west', [{ region: 'fr-par', zone: 'fr-par-2' }])).toBeNull(); // not in this map
  regionMap = {
    'eu-west': { label: 'EU West', datacenters: ['eu-west', 'fr-par', 'nl-ams'], egress_country: 'de' },
    'us-east': { label: 'US East', datacenters: ['us-east'], egress_country: 'USA' },
    other: { label: 'Other', datacenters: ['other'], egress_country: 33 },
  };
  // Over hosts that agree, over hosts that disagree, and with no hosts at all.
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'nl-ams-2' }])).toBe('DE');
  expect(egressCountryForRegion('eu-west', [{ region: 'fr-par', zone: 'fr-par-2' }, { region: 'eu-west', zone: 'nl-ams-2' }])).toBe('DE');
  expect(egressCountryForRegion('eu-west', [])).toBe('DE');
  // A malformed override is no override: the hosts decide.
  expect(egressCountryForRegion('us-east', [{ region: 'us-east', zone: 'us-east' }])).toBe('US');
  expect(egressCountryForRegion('other', [{ region: 'other', zone: 'nl-ams-1' }])).toBe('NL');
});

test('a placement.regions write refuses an egress_country the browser fingerprint does not support', () => {
  const { validatePlacementRegions } = realConfig;
  const map = (egress: unknown) => ({ 'eu-west': { label: 'EU West', datacenters: ['eu-west'], egress_country: egress } });
  // The United Kingdom is GB: UK would have given every browser there the US default, silently.
  expect(validatePlacementRegions(map('UK'))).toMatch(/^eu-west\.egress_country: "UK" is not a country/);
  expect(validatePlacementRegions(map('USA'))).not.toBeNull();
  expect(validatePlacementRegions(map(33))).not.toBeNull();
  expect(validatePlacementRegions(map('nl'))).toBeNull();
  expect(validatePlacementRegions(map('GB'))).toBeNull();
  expect(validatePlacementRegions(map(null))).toBeNull();
  // A region without one, and the code default, are fine.
  expect(validatePlacementRegions({ lab: { label: 'Lab', datacenters: ['lab'] } })).toBeNull();
  expect(validatePlacementRegions(DEFAULT_REGIONS)).toBeNull();
  // On write only: a stored value that stops being supported must not fail the load, which would
  // throw the whole region map back to its default for every placement.
  const { REGISTRY, K, configValidationError } = realConfig;
  expect(configValidationError(REGISTRY[K.REGIONS], map('UK'))).toBeNull();
  regionMap = map('UK');
  expect(egressCountryForRegion('eu-west', [{ region: 'eu-west', zone: 'nl-ams-2' }])).toBe('NL');
});
