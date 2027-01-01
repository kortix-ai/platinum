import test from 'node:test';
import assert from 'node:assert/strict';
import { adminHostPath, regionGrantPatch } from '../app/admin/region-access-client.ts';

test('US grant changes only the regions field and preserves other region grants', () => {
  const grants = ['ap-south'];
  assert.deepEqual(regionGrantPatch(grants, 'us-east', 'eu-west', true), { set: { regions: ['ap-south', 'us-east'] } });
  assert.deepEqual(grants, ['ap-south']);
  assert.deepEqual(regionGrantPatch(['us-east', 'ap-south'], 'us-east', 'eu-west', false), { set: { regions: ['ap-south'] } });
  assert.deepEqual(regionGrantPatch(['us-east'], 'us-east', 'eu-west', true), { set: { regions: ['us-east'] } });
});

test('EU default cannot be revoked; missing catalogue fails closed', () => {
  assert.throws(() => regionGrantPatch([], 'eu-west', 'eu-west', false), /always enabled/);
  assert.throws(() => regionGrantPatch([], 'us-east', '', true));
});

test('host actions stay same-origin and identify the regional owner', () => {
  assert.equal(adminHostPath({ id: 'us1', publicRegion: 'us-east' }, '/state'), '/v1/admin/hosts/us1/state?region=us-east');
  assert.equal(adminHostPath({ id: 'eu1', publicRegion: 'eu-west' }), '/v1/admin/hosts/eu1?region=eu-west');
  assert.equal(adminHostPath({ id: 'legacy' }, '/drain'), '/v1/admin/hosts/legacy/drain');
});
