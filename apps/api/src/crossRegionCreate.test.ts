// A create names a region this control plane does not serve — directly, or
// through a template that lives there. Before this it got a no-capacity refusal:
// resolveRegionToDatacenters yields that region's datacenters and this region's
// `hosts` table holds none of them. The caller did nothing wrong; the request
// arrived at the wrong control plane.
process.env.PT_REGION = 'eu-west';

import { test, expect, describe, mock, beforeEach } from 'bun:test';

const realConfig = await import('./config');
let regionMap: Record<string, any> = {};
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (k: string) => (k === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(k)),
}));
const { servedHere } = await import('./crossRegionProxy');

beforeEach(() => {
  regionMap = {
    'eu-west': { label: 'EU', datacenters: ['eu-west', 'fr-par', 'nl-ams'] },
    'us-east': { label: 'US', datacenters: ['us-east'] },
  };
});

describe('which control plane owns a create', () => {
  test('its own region is served here', () => {
    expect(servedHere('eu-west')).toBe(true);
  });

  test('a datacenter inside its own region is served here', () => {
    // A grant and a placement are written against the public region; the host
    // rows carry the raw datacenter. Both must resolve to the same answer.
    expect(servedHere('fr-par')).toBe(true);
    expect(servedHere('nl-ams')).toBe(true);
  });

  test('another region is NOT served here — that is the forward', () => {
    expect(servedHere('us-east')).toBe(false);
  });

  test('no region asked for is served here: placement decides locally', () => {
    expect(servedHere(null)).toBe(true);
    expect(servedHere(undefined)).toBe(true);
  });

  test('an unknown region is served here, so the normal 400 explains it', () => {
    // Forwarding an unknown region would send the caller somewhere arbitrary
    // instead of telling them the name is wrong.
    expect(servedHere('atlantis')).toBe(true);
  });
});
