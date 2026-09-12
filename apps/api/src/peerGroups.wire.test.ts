// The CROSS-LANGUAGE contract for peer groups.
//
// The control plane writes this JSON into the heartbeat response; the Go
// host-agent parses it into []peerGroupWire and turns it into nft elements. If
// either side renames a field, NOTHING BREAKS LOUDLY — the agent parses an
// object with no matching keys, gets zero groups, and withdraws every peer
// element. Guest-to-guest traffic goes back to being dropped, celld's ensembles
// stop forming, and the only symptom is a durability property quietly ceasing
// to hold.
//
// So the wire shape is a committed fixture that BOTH sides read. This test says
// the CP still produces it; peer_wire_test.go in the host-agent says the agent
// still consumes it. Renaming a field fails one of the two, whichever side
// moved.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPeerGroups } from './peerGroups';

const FIXTURE = join(
  import.meta.dir, '..', '..', '..',
  'hosts', 'host-agent', 'cmd', 'host-agent', 'testdata', 'peergroups.wire.json',
);

// The rows the CP would read for one host, in an order that is NOT the output
// order — so the fixture also pins the sort the agent's change-detection relies
// on. See setPeerGroups/peerGroupsEqual in the agent: an answer that reorders
// is treated as a change, and a change rewrites nft elements.
const ROWS = [
  { id: 'sbx_02Z', orgId: 'org_bbb' },
  { id: 'sbx_01B', orgId: 'org_aaa' },
  { id: 'sbx_02X', orgId: 'org_bbb' },
  { id: 'sbx_01A', orgId: 'org_aaa' },
  { id: 'sbx_02Y', orgId: 'org_bbb' },
  { id: 'sbx_lonely', orgId: 'org_ccc' },   // a group of one authorises nothing
];

test('the committed wire fixture is exactly what the control plane produces', () => {
  const produced = { peerGroups: buildPeerGroups(ROWS) };
  const committed = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  expect(produced).toEqual(committed);
});

test('the fixture uses the field names the host-agent parses', () => {
  // Spelled out rather than inferred from the object, so a rename has to be
  // made here deliberately and cannot ride along with a refactor.
  const committed = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  expect(Object.keys(committed)).toEqual(['peerGroups']);
  for (const g of committed.peerGroups) {
    expect(Object.keys(g).sort()).toEqual(['id', 'sandboxes']);
    expect(typeof g.id).toBe('string');
    expect(Array.isArray(g.sandboxes)).toBe(true);
  }
});

test('the fixture is a REAL case, not a placeholder', () => {
  const { peerGroups } = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  // Two orgs, so the agent's "groups never cross" path is exercised.
  expect(peerGroups.length).toBe(2);
  // One group larger than a pair, so the n^2 expansion is exercised too.
  expect(peerGroups.some((g: any) => g.sandboxes.length > 2)).toBe(true);
  // And the lonely org is absent: a group of one authorises nothing and must
  // not reach the wire at all.
  expect(peerGroups.map((g: any) => g.id)).not.toContain('org_ccc');
});
