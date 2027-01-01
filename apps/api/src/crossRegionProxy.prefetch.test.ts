// The write gate starts sandboxRegionRouter's host-region read as soon as a
// request is authenticated (prefetchSandboxRegion), so the read overlaps the org
// gates instead of queueing behind them — one sequential database round trip
// fewer per /v1/sandboxes/:id/* request on a multi-region control plane
// (scripts/cp-roundtrips.sh: start 10 -> 9). These tests pin that the prefetch
// and the router share ONE query, and that the prefetch never reads for a
// request the router would not decide.

import { test, expect, describe, mock, beforeEach } from 'bun:test';

let executeCalls = 0;
let release: (() => void) | null = null;
let failNext = false;
let myDcs: string[] | null = ['nl-ams', 'fr-par', 'eu-west'];

mock.module('./db/client', () => ({
  db: {
    execute: async () => {
      executeCalls++;
      await new Promise<void>((r) => { release = r; });
      if (failNext) { failNext = false; throw new Error('db down'); }
      return [{ host_region: 'us-east' }];
    },
  },
  sql: {}, url: '',
}));
const realRegions = await import('./regions');
mock.module('./regions', () => ({ ...realRegions, myDatacenters: () => myDcs }));

const { decideProxy, prefetchSandboxRegion, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

const req = (path: string, headers: Record<string, string> = {}) => new Request(`https://api.test${path}`, { headers });
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  executeCalls = 0;
  release = null;
  failNext = false;
  myDcs = ['nl-ams', 'fr-par', 'eu-west'];
  delete process.env.PT_REGIONAL_API;
  __resetProxyDecisionCacheForTests();
});

describe('a prefetch and the router', () => {
  test('share one query while it is in flight', async () => {
    prefetchSandboxRegion(req('/v1/sandboxes/sbx_1/start'));
    await settle();
    expect(executeCalls).toBe(1);
    const d = decideProxy('sbx_1', false);     // the router arrives before the read returns
    await settle();
    expect(executeCalls).toBe(1);
    release!();
    expect((await d).kind).toBe('proxy');
    expect(executeCalls).toBe(1);
  });

  test('a sandbox itself, no sub-path: the router decides it too, so the read starts early', async () => {
    prefetchSandboxRegion(req('/v1/sandboxes/sbx_1'));
    await settle();
    expect(executeCalls).toBe(1);
    release?.();
    await settle();
  });

  test('two concurrent router calls share one query too', async () => {
    const a = decideProxy('sbx_1', false);
    const b = decideProxy('sbx_1', false);
    await settle();
    expect(executeCalls).toBe(1);
    release!();
    expect((await a).kind).toBe('proxy');
    expect((await b).kind).toBe('proxy');
  });

  test('a failed prefetch is the router\'s error, and the next request asks again', async () => {
    failNext = true;
    prefetchSandboxRegion(req('/v1/sandboxes/sbx_1/exec'));   // never throws, never rejects unhandled
    const d = decideProxy('sbx_1', false);
    await settle();
    release!();
    await expect(d).rejects.toThrow('db down');
    const again = decideProxy('sbx_1', false);
    await settle();
    expect(executeCalls).toBe(2);
    release!();
    expect((await again).kind).toBe('proxy');
  });
});

describe('the prefetch never reads for a request the router does not decide', () => {
  for (const [what, r] of [
    ['the sandbox list', req('/v1/sandboxes')],
    ['a create', req('/v1/sandboxes/')],
    ['a non-sandbox id', req('/v1/sandboxes/tpl_1/start')],
    ['another resource', req('/v1/volumes/sbx_1/files')],
    ['a WebSocket upgrade', req('/v1/sandboxes/sbx_1/terminal', { upgrade: 'websocket' })],
  ] as const) {
    test(what, async () => {
      prefetchSandboxRegion(r);
      await settle();
      expect(executeCalls).toBe(0);
    });
  }

  test('a single-region control plane', async () => {
    myDcs = null;
    prefetchSandboxRegion(req('/v1/sandboxes/sbx_1/start'));
    await settle();
    expect(executeCalls).toBe(0);
  });
});
