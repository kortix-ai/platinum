// The CP half of the l2iso peer allowlist (infra/celld/PEERING.md).
//
// Every element the host-agent installs comes from a group computed here, and
// each one lifts the bridge's cross-tenant drop for exactly one ordered pair.
// So these tests are about a security boundary, not a data shape: what must
// never appear on the wire matters more than what must.
import { test, expect } from 'bun:test';
import { buildPeerGroups, peerFleetKey, PEER_GROUP_MAX_MEMBERS, PEER_GROUP_MAX_GROUPS, PEER_GROUP_ELEMENT_BUDGET, peerElemCost } from './peerGroups';

const m = (id: string, orgId: string | null) => ({ id, orgId });

test('an org with two running cells on a host becomes one group', () => {
  const g = buildPeerGroups([m('sbx_A', 'org_1'), m('sbx_B', 'org_1')]);
  expect(g).toEqual([{ id: 'org_1', sandboxes: ['sbx_A', 'sbx_B'] }]);
});

test('GROUPS NEVER MERGE ORGS — the one property that matters', () => {
  const g = buildPeerGroups([
    m('sbx_A', 'org_1'), m('sbx_B', 'org_1'),
    m('sbx_X', 'org_2'), m('sbx_Y', 'org_2'),
  ]);
  expect(g.length).toBe(2);
  for (const grp of g) {
    const orgs = new Set(grp.sandboxes.map(s => (s.startsWith('sbx_A') || s.startsWith('sbx_B') ? 'org_1' : 'org_2')));
    expect(orgs.size, `group ${grp.id} spans orgs`).toBe(1);
  }
  expect(g.find(x => x.id === 'org_1')!.sandboxes).toEqual(['sbx_A', 'sbx_B']);
  expect(g.find(x => x.id === 'org_2')!.sandboxes).toEqual(['sbx_X', 'sbx_Y']);
});

test('cells of one org serving DIFFERENT Workers never share a group', () => {
  // A Worker is a folder, and a celld fleet is a bucket root: the org root, or
  // workers/<name> under it. Cells of two Workers can never form an ensemble,
  // so peering them is traffic with no purpose — and it made each one's stop a
  // 15 s handoff to nobody (cell_stop.go hands off whenever it has a peer).
  const w = (id: string, worker: string | null) => ({ id, orgId: 'org_1', worker });
  const g = buildPeerGroups([
    w('sbx_A', 'shop'), w('sbx_B', 'shop'),
    w('sbx_C', 'blog'),
    w('sbx_D', null), w('sbx_E', null),
  ]);
  expect(g).toEqual([
    { id: 'org_1', sandboxes: ['sbx_D', 'sbx_E'] },
    { id: 'org_1/workers/shop', sandboxes: ['sbx_A', 'sbx_B'] },
  ]);
  // The org root is its own fleet, not a wildcard over the org's Workers.
  expect(buildPeerGroups([w('sbx_A', 'shop'), w('sbx_D', null)])).toEqual([]);
});

test('a worker name cannot forge another org\'s fleet key', () => {
  // Org ids carry no '/', worker names are [a-z0-9-]: the key is unambiguous.
  expect(peerFleetKey('org_1', 'x')).toBe('org_1/workers/x');
  expect(peerFleetKey('org_1', null)).toBe('org_1');
  expect(peerFleetKey('org_1', '')).toBe('org_1');
  const g = buildPeerGroups([
    { id: 'sbx_A', orgId: 'org_1', worker: 'x' },
    { id: 'sbx_B', orgId: 'org_2', worker: 'x' },
  ]);
  expect(g, 'two orgs with the same worker name were grouped').toEqual([]);
});

test('a lone cell authorises nothing and does not reach the wire', () => {
  expect(buildPeerGroups([m('sbx_A', 'org_1')])).toEqual([]);
  // …and it does not consume a group slot next to a real one.
  const g = buildPeerGroups([m('sbx_A', 'org_1'), m('sbx_X', 'org_2'), m('sbx_Y', 'org_2')]);
  expect(g.map(x => x.id)).toEqual(['org_2']);
});

test('a row with no org is dropped rather than grouped under a falsy key', () => {
  // An org-less sandbox grouped under '' would peer with every other org-less
  // sandbox on the host — a cross-tenant hole built out of a missing field.
  expect(buildPeerGroups([m('sbx_A', null), m('sbx_B', null)])).toEqual([]);
  expect(buildPeerGroups([m('sbx_A', ''), m('sbx_B', '')])).toEqual([]);
});

test('output is stable under input order — an unstable group churns nft every beat', () => {
  const rows = [m('sbx_C', 'org_1'), m('sbx_A', 'org_1'), m('sbx_B', 'org_1')];
  const a = buildPeerGroups(rows);
  const b = buildPeerGroups([...rows].reverse());
  expect(a).toEqual(b);
  expect(a[0].sandboxes).toEqual(['sbx_A', 'sbx_B', 'sbx_C']);
});

test('truncation keeps the SAME members every beat, not an arbitrary subset', () => {
  const ids = Array.from({ length: PEER_GROUP_MAX_MEMBERS + 4 }, (_, i) => `sbx_${String(i).padStart(2, '0')}`);
  const a = buildPeerGroups(ids.map(id => m(id, 'org_1')));
  const b = buildPeerGroups([...ids].reverse().map(id => m(id, 'org_1')));
  expect(a[0].sandboxes.length).toBe(PEER_GROUP_MAX_MEMBERS);
  expect(a).toEqual(b);
  expect(a[0].sandboxes).toEqual(ids.slice(0, PEER_GROUP_MAX_MEMBERS));
});

test('duplicate rows cannot inflate a group past its cap', () => {
  const g = buildPeerGroups([m('sbx_A', 'org_1'), m('sbx_A', 'org_1'), m('sbx_B', 'org_1')]);
  expect(g[0].sandboxes).toEqual(['sbx_A', 'sbx_B']);
});

test('group count is capped, deterministically', () => {
  const rows = [];
  for (let i = 0; i < PEER_GROUP_MAX_GROUPS + 5; i++) {
    rows.push(m(`sbx_${i}a`, `org_${String(i).padStart(3, '0')}`));
    rows.push(m(`sbx_${i}b`, `org_${String(i).padStart(3, '0')}`));
  }
  const g = buildPeerGroups(rows);
  expect(g.length).toBe(PEER_GROUP_MAX_GROUPS);
  expect(g[0].id).toBe('org_000');
  expect(buildPeerGroups([...rows].reverse())).toEqual(g);
});

test('an org whose id sorts first cannot crowd another org off the host', () => {
  // 2026-11-15 abuse audit: truncation by id let one org fill the cap with
  // two-cell Workers and drop a later org's fleet onto bucket acks.
  const rows: { id: string; orgId: string; worker: string }[] = [];
  for (let i = 0; i < PEER_GROUP_MAX_GROUPS + 8; i++) {
    const worker = `w${String(i).padStart(3, '0')}`;
    rows.push({ id: `sbx_a${i}x`, orgId: 'org_aaa', worker }, { id: `sbx_a${i}y`, orgId: 'org_aaa', worker });
  }
  rows.push({ id: 'sbx_victim1', orgId: 'org_zzz', worker: 'shop' }, { id: 'sbx_victim2', orgId: 'org_zzz', worker: 'shop' });
  const g = buildPeerGroups(rows);
  expect(g.length).toBe(PEER_GROUP_MAX_GROUPS);
  expect(g.map((x) => x.id)).toContain('org_zzz/workers/shop');
  expect(g.filter((x) => x.id.startsWith('org_aaa/')).length).toBe(PEER_GROUP_MAX_GROUPS - 1);
  // The org's own groups are still the first ones by id, and the answer is the
  // same whatever order the rows come in.
  expect(g[0].id).toBe('org_aaa/workers/w000');
  expect(buildPeerGroups([...rows].reverse())).toEqual(g);
});

// The bound is what groups cost the agent, not a count: a host holds hundreds
// of small Workers' groups, and fewer big ones, never past half the agent's
// own ceiling (8192, l2iso.go).
test('groups are bounded by their element cost, so a host peers hundreds of small Workers', () => {
  const small: { id: string; orgId: string; worker: string }[] = [];
  for (let i = 0; i < 300; i++) {
    const worker = `w${String(i).padStart(3, '0')}`;
    small.push({ id: `sbx_s${i}a`, orgId: `org_${i % 7}`, worker }, { id: `sbx_s${i}b`, orgId: `org_${i % 7}`, worker });
  }
  expect(buildPeerGroups(small).length, '300 two-cell Workers, 1200 elements: all of them').toBe(300);
  const big: { id: string; orgId: string; worker: string }[] = [];
  for (let i = 0; i < 50; i++) {
    for (let m = 0; m < PEER_GROUP_MAX_MEMBERS; m++) big.push({ id: `sbx_b${i}_${m}`, orgId: `org_big${i % 5}`, worker: `w${i}` });
  }
  const g = buildPeerGroups(big);
  const cost = g.reduce((n, x) => n + peerElemCost(x.sandboxes.length), 0);
  expect(g.length, '8-member groups cost 112 each').toBe(Math.floor(PEER_GROUP_ELEMENT_BUDGET / peerElemCost(PEER_GROUP_MAX_MEMBERS)));
  expect(cost).toBeLessThanOrEqual(PEER_GROUP_ELEMENT_BUDGET);
  expect(PEER_GROUP_ELEMENT_BUDGET * 2).toBeLessThanOrEqual(8192);   // half the agent's maxPeerElemsPerHost
  expect(buildPeerGroups([...big].reverse())).toEqual(g);
});

test('no group ever contains a self-pair-able single member', () => {
  // Every group on the wire must be able to produce at least one ordered pair.
  for (const g of buildPeerGroups([m('a', 'o1'), m('b', 'o1'), m('c', 'o2')])) {
    expect(g.sandboxes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(g.sandboxes).size).toBe(g.sandboxes.length);
  }
});
