import { expect, test } from 'bun:test';
import { adminHostPath, regionGrantPatch } from '../app/admin/region-access-client';

test('US grant changes only the regions field and preserves other region grants', () => {
  const grants = ['ap-south'];
  expect(regionGrantPatch(grants, 'us-east', 'eu-west', true)).toEqual({ set: { regions: ['ap-south', 'us-east'] } });
  expect(grants).toEqual(['ap-south']);
  expect(regionGrantPatch(['us-east', 'ap-south'], 'us-east', 'eu-west', false)).toEqual({ set: { regions: ['ap-south'] } });
  expect(regionGrantPatch(['us-east'], 'us-east', 'eu-west', true)).toEqual({ set: { regions: ['us-east'] } });
});

test('EU default cannot be revoked; missing catalogue fails closed', () => {
  expect(() => regionGrantPatch([], 'eu-west', 'eu-west', false)).toThrow('always enabled');
  expect(() => regionGrantPatch([], 'us-east', '', true)).toThrow();
});

test('host actions stay same-origin and identify the regional owner', () => {
  expect(adminHostPath({ id: 'us1', publicRegion: 'us-east' }, '/state')).toBe('/v1/admin/hosts/us1/state?region=us-east');
  expect(adminHostPath({ id: 'eu1', publicRegion: 'eu-west' })).toBe('/v1/admin/hosts/eu1?region=eu-west');
  expect(adminHostPath({ id: 'legacy' }, '/drain')).toBe('/v1/admin/hosts/legacy/drain');
});
