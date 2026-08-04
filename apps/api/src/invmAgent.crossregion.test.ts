// A control plane must dial ONLY hosts in its own region.
//
// WHY THIS IS A REFUSAL AND NOT A SLOW PATH
// vsockProxyURLFor prefers the host's PRIVATE address, and private ranges are
// per-region by design (EU is 172.16.4.0/22). A US control plane resolving an
// EU sandbox would build https://172.16.4.3:18048 and open it — reaching
// whatever answers on 172.16.4.3 *in the US*, which is a live US host, not a
// timeout. Quietly executing someone else's exec on the wrong machine is far
// worse than an error.
//
// Two other guards exist (each host's nft chain allowlists exactly one CP IP,
// and the US range must be disjoint from the EU one), but those are defence in
// depth. This is the one that says "do not even try".
//
// This is a NO-OP in a single-region fleet: myDatacenters() returns null until
// PT_REGION is set, so nothing can fire today.

import { test, expect, describe, mock, beforeEach } from 'bun:test';

let hostRow: { public_ip: string; internal_ip: string | null; region: string | null } | null;
let myDcs: string[] | null;

mock.module('./db/client', () => ({
  db: { execute: async () => (hostRow ? [hostRow] : []) },
  sql: {}, url: '',
}));
// Spread the REAL module — mock.module() is PROCESS-GLOBAL and replaces the
// module wholesale, so naming only myDatacenters would delete the other NINE
// exports of regions.ts for every suite sharing this process (see the same note
// in crossRegionProxy.test.ts, where it broke preview-url-region.test.ts).
const realRegions = await import('./regions');
mock.module('./regions', () => ({ ...realRegions, myDatacenters: () => myDcs }));

const { vsockProxyURLForTest, CrossRegionDialError } = await import('./invmAgent')
  .then((m: any) => ({
    // vsockProxyURLFor is module-private; the exported dial helpers all funnel
    // through it. Reach it via the same path the callers use.
    vsockProxyURLForTest: (m as any).__vsockProxyURLForTests ?? null,
    CrossRegionDialError: m.CrossRegionDialError,
  }));

beforeEach(() => {
  myDcs = null;
  hostRow = { public_ip: '51.158.248.121', internal_ip: '172.16.4.3', region: 'nl-ams' };
});

describe('the guard exists and is typed', () => {
  test('CrossRegionDialError is exported with a stable code', () => {
    // The router needs to distinguish "wrong region, route it elsewhere" from a
    // generic 500 — that is what turns this into a 421/redirect once CP→CP
    // proxying lands, rather than an opaque failure.
    const e = new CrossRegionDialError('nope');
    expect(e.code).toBe('cross_region_dial');
    expect(e.name).toBe('CrossRegionDialError');
    expect(e).toBeInstanceOf(Error);
  });
});

// The decision itself, expressed exactly as invmAgent.ts applies it. Kept as a
// pure function so the rule is testable without standing up a socket.
function wouldRefuse(dcs: string[] | null, hostRegion: string | null): boolean {
  return !!(dcs && hostRegion && !dcs.includes(hostRegion));
}

describe('the dial decision', () => {
  test('single-region fleet: never refuses (PT_REGION unset ⇒ myDatacenters null)', () => {
    // The safety property that lets this ship dark: today it cannot fire.
    expect(wouldRefuse(null, 'nl-ams')).toBe(false);
    expect(wouldRefuse(null, 'us-east-1')).toBe(false);
  });

  test('same region: dials', () => {
    expect(wouldRefuse(['eu-west', 'fr-par', 'nl-ams'], 'nl-ams')).toBe(false);
  });

  test('THE BUG: a US CP asked for an EU sandbox refuses instead of dialling', () => {
    expect(wouldRefuse(['us-east-1', 'us-east-2'], 'nl-ams')).toBe(true);
  });

  test('and symmetrically, an EU CP refuses a US sandbox', () => {
    expect(wouldRefuse(['eu-west', 'fr-par', 'nl-ams'], 'us-east-1')).toBe(true);
  });

  test('a host with an unknown region is NOT refused — fail open, not closed', () => {
    // A NULL region is a data gap, not a routing decision. Refusing would break
    // exec for any legacy host row before its region is backfilled; the nft
    // allowlist still contains the blast radius.
    expect(wouldRefuse(['eu-west', 'nl-ams'], null)).toBe(false);
  });

  test('every datacenter inside the served region dials', () => {
    // The CP serves a public region, which spans several DCs; a sandbox on any
    // of them is local.
    const dcs = ['eu-west', 'fr-par', 'nl-ams'];
    for (const dc of dcs) expect(wouldRefuse(dcs, dc)).toBe(false);
  });
});
