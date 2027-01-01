// A region can name its own API origin.
//
// `<region>.<PT_API_HOST>` is the derived default, but the region map is
// admin-editable live (app_config placement.regions), and a region's hostname
// should be too — a second region may sit behind a hostname that is not a
// subdomain of the apex, or move without a deploy. `api_origin` on the RegionDef
// wins over the derived name; everything else about apiOriginForRegion holds.

import { test, expect, describe, mock, beforeEach, afterEach } from 'bun:test';

let regionMap: Record<string, { label: string; datacenters: string[]; api_origin?: string }> | null = null;

const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
}));
const { apiOriginForRegion } = await import('./regions');

const OWNED = ['PT_REGIONAL_API', 'PT_API_HOST', 'PT_API_SCHEME', 'PT_PUBLIC_API_URL'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of OWNED) saved[k] = process.env[k];
beforeEach(() => { for (const k of OWNED) delete process.env[k]; regionMap = null; });
afterEach(() => { for (const k of OWNED) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('api_origin on the region definition', () => {
  test('wins over the derived hostname once regional API is on', () => {
    process.env.PT_REGIONAL_API = '1';
    regionMap = {
      'eu-west': { label: 'EU West', datacenters: ['eu-west', 'nl-ams'] },
      'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: 'https://us.platinum-api.example/' },
    };
    expect(apiOriginForRegion('us-east')).toBe('https://us.platinum-api.example');   // explicit, trailing slash dropped
    expect(apiOriginForRegion('eu-west')).toBe('https://eu-west.api.platinum.dev');  // derived, as before
  });

  test('is inert while PT_REGIONAL_API is off — the apex is still the only answer', () => {
    regionMap = { 'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: 'https://us.platinum-api.example' } };
    expect(apiOriginForRegion('us-east')).toBe('https://api.platinum.dev');
  });

  test('a blank api_origin falls back to the derived hostname rather than an empty origin', () => {
    process.env.PT_REGIONAL_API = '1';
    regionMap = { 'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: '   ' } };
    expect(apiOriginForRegion('us-east')).toBe('https://us-east.api.platinum.dev');
  });
});
