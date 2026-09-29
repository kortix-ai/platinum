import test from 'node:test';
import assert from 'node:assert/strict';
import { groupHostsByDatacenter } from '../app/admin/datacenter-groups.ts';

const host = (id, region, publicRegion, state = 'ready') => ({ id, region, publicRegion, state,
  cpuTotal: 240, cpuAllocated: 100, ramTotalMb: 384000, ramAllocatedMb: 102400 });

test('groups internal datacenters within public regions and keeps the input host utilization order', () => {
  const hosts = [host('us1', 'us-east', 'us-east'), host('eu2', 'nl-ams', 'eu-west'),
    host('eu3', 'fr-par', 'eu-west'), { ...host('eu1', 'nl-ams', 'eu-west'), zone: 'other-zone' }];
  const groups = groupHostsByDatacenter(hosts);
  assert.deepEqual(groups.map(g => g.datacenter), ['fr-par', 'nl-ams', 'us-east']);
  assert.deepEqual(groups[1].hosts.map(h => h.id), ['eu2', 'eu1']);
  assert.equal(groups[1].ramAllocatedMb, 204800);
  assert.equal(groups[1].cpuTotal, 480);
  assert.equal(groups[1].ready, 2);
  assert.deepEqual(hosts.map(h => h.id), ['us1', 'eu2', 'eu3', 'eu1']);
});

test('quarantined and unassigned hosts remain visible, with honest ready counts', () => {
  const groups = groupHostsByDatacenter([host('us1', 'us-east', 'us-east', 'quarantined'), host('legacy', null, null, 'lost')]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find(g => g.datacenter === 'us-east').ready, 0);
  assert.equal(groups.find(g => g.datacenter === 'unassigned').hosts[0].id, 'legacy');
  assert.deepEqual(groupHostsByDatacenter([]), []);
});
