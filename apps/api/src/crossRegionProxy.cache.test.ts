// The routing decision remembers where a sandbox lives.
//
// decideProxy() runs in FRONT of every /v1/sandboxes/:id/* request on a
// multi-region control plane. From the US control plane its query is a ~90 ms
// transatlantic round trip, paid before auth and before the handler, on every
// call. A sandbox never changes region, and a wrong "local" answer is a legible
// cross_region_dial error rather than a hole, so a short memory is safe. These
// tests pin what is remembered, for how long, and that an unplaced sandbox is
// re-asked almost immediately.

import { test, expect, describe, mock, beforeEach } from 'bun:test';

let hostRegion: string | null = 'us-east';
let sandboxExists = true;
let executeCalls = 0;
let myDcs: string[] | null = ['nl-ams', 'fr-par', 'eu-west'];

mock.module('./db/client', () => ({
  db: { execute: async () => { executeCalls++; return sandboxExists ? [{ host_region: hostRegion }] : []; } },
  sql: {}, url: '',
}));
const realRegions = await import('./regions');
mock.module('./regions', () => ({ ...realRegions, myDatacenters: () => myDcs }));

const { decideProxy, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

beforeEach(() => {
  executeCalls = 0;
  hostRegion = 'us-east';
  sandboxExists = true;
  myDcs = ['nl-ams', 'fr-par', 'eu-west'];
  delete process.env.PT_REGIONAL_API;
  __resetProxyDecisionCacheForTests();
});

describe('a placed sandbox', () => {
  test('is asked once, then answered from memory', async () => {
    const a = await decideProxy('sbx_1', false);
    const b = await decideProxy('sbx_1', false);
    const c = await decideProxy('sbx_1', false);
    expect(executeCalls).toBe(1);
    for (const d of [a, b, c]) expect(d.kind).toBe('proxy');
  });

  test('each sandbox has its own entry', async () => {
    await decideProxy('sbx_1', false);
    await decideProxy('sbx_2', false);
    await decideProxy('sbx_1', false);
    expect(executeCalls).toBe(2);
  });

  test('the loop guard still fires on a remembered foreign region', async () => {
    await decideProxy('sbx_1', false);
    const d = await decideProxy('sbx_1', true);
    expect(d.kind).toBe('loop');
    expect(executeCalls).toBe(1);
  });

  test('a local sandbox is remembered as local', async () => {
    hostRegion = 'nl-ams';
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');
    hostRegion = 'us-east';                      // the DB would now say otherwise…
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');   // …but within the TTL memory wins
    expect(executeCalls).toBe(1);
  });
});

describe('an unplaced sandbox', () => {
  test('is re-asked after a second, because placement is imminent', async () => {
    hostRegion = null;
    expect((await decideProxy('sbx_p', false)).kind).toBe('local');
    expect((await decideProxy('sbx_p', false)).kind).toBe('local');
    expect(executeCalls).toBe(1);                // within the 1 s hold
    await Bun.sleep(1_050);
    hostRegion = 'us-east';
    expect((await decideProxy('sbx_p', false)).kind).toBe('proxy');
    expect(executeCalls).toBe(2);
  });

  test('an unknown sandbox is treated the same way', async () => {
    sandboxExists = false;
    expect((await decideProxy('sbx_ghost', false)).kind).toBe('local');
    expect((await decideProxy('sbx_ghost', false)).kind).toBe('local');
    expect(executeCalls).toBe(1);
  });
});

describe('a single-region control plane', () => {
  test('never asks at all', async () => {
    myDcs = null;
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');
    expect(executeCalls).toBe(0);
  });
});
