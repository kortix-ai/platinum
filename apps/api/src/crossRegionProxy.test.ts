// A request that lands on the wrong control plane must reach the right one —
// without redirecting, without looping, and without inventing authority.
//
// WHY NOT A REDIRECT (measured, not assumed)
//   - a cross-origin 307/308 STRIPS the Authorization header, and both SDKs
//     follow redirects by default → every SDK and CLI user silently 401s
//   - WebSocket clients refuse redirects entirely (close 1002) → /terminal, the
//     preview tunnel and Tabs break
//
// WHY NO SIGNED ASSERTION
// The original design signed an AuthCtx so the target would not re-authenticate,
// purely to avoid a second auth round trip — 28 ms before the auth cache, ~0.03
// ms after it. So we forward the caller's OWN credential instead. No signing
// key to rotate or leak, and no way for a compromised CP to mint authority it
// was never given; both CPs read the same Postgres and reach the same verdict.
//
// These tests pin the DECISION and the LOOP GUARD, which is where a proxy
// actually hurts you: a wrong decision costs a transatlantic hop, and a missing
// loop guard takes down two control planes instead of one.

import { test, expect, describe, mock, beforeEach } from 'bun:test';

let hostRegion: string | null = 'nl-ams';
let sandboxExists = true;
let myDcs: string[] | null = null;

mock.module('./db/client', () => ({
  db: { execute: async () => (sandboxExists ? [{ host_region: hostRegion }] : []) },
  sql: {}, url: '',
}));
// Spread the REAL module and override only what this suite steers.
//
// mock.module() is PROCESS-GLOBAL and replaces the module wholesale, so a
// partial stub deletes every export it does not list — for every other file in
// the same process. This stub used to name 3 of regions.ts's 10 exports, and the
// next suite to import the real module died with
//   SyntaxError: Export named 'isPublicRegion' not found in module regions.ts
// which surfaced as 4 unrelated failures in preview-url-region.test.ts.
// Capturing the real module first keeps every other export intact.
const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => myDcs,
  publicRegionForDatacenter: (dc: string | null) => {
    if (!dc) return null;
    if (['eu-west', 'fr-par', 'nl-ams'].includes(dc)) return 'eu-west';
    if (['us-east-1', 'us-east'].includes(dc)) return 'us-east';
    return dc;
  },
  apiOriginForRegion: (r: string | null) => (r ? `https://${r}.api.platinum.dev` : 'https://api.platinum.dev'),
}));

const { decideProxy, isProxyableRequest, PROXY_HEADER, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

beforeEach(() => {
  __resetProxyDecisionCacheForTests();   // the decision is remembered per sandbox; each case starts cold
  myDcs = null;
  hostRegion = 'nl-ams';
  sandboxExists = true;
});

describe('single-region fleet: never proxies', () => {
  test('an unset PT_REGION means every request is served locally', async () => {
    // The property that lets this ship dark. myDatacenters() is null until
    // PT_REGION is set, so no request can be forwarded today.
    myDcs = null;
    hostRegion = 'us-east-1';                       // even a foreign region
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');
  });
});

describe('the routing decision', () => {
  beforeEach(() => { myDcs = ['eu-west', 'fr-par', 'nl-ams']; });

  test('a sandbox in MY region is served locally', async () => {
    hostRegion = 'nl-ams';
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');
  });

  test('THE POINT: a sandbox in another region is forwarded to that CP', async () => {
    hostRegion = 'us-east-1';
    const d = await decideProxy('sbx_1', false);
    expect(d.kind).toBe('proxy');
    if (d.kind === 'proxy') {
      expect(d.origin).toBe('https://us-east.api.platinum.dev');
      expect(d.region).toBe('us-east');
    }
  });

  test('every datacenter of my region counts as local', async () => {
    for (const dc of ['eu-west', 'fr-par', 'nl-ams']) {
      hostRegion = dc;
      expect((await decideProxy('sbx_1', false)).kind).toBe('local');
    }
  });

  test('an UNKNOWN sandbox is served locally, not proxied on a guess', async () => {
    // Forwarding a 404 across the Atlantic turns a crisp error into a confusing
    // round trip, and tells an attacker which region a guessed id is not in.
    sandboxExists = false;
    expect((await decideProxy('sbx_nope', false)).kind).toBe('local');
  });

  test('a host with NO region is served locally', async () => {
    // A data gap is not a routing decision. The dial guard downstream is what
    // actually enforces correctness.
    hostRegion = null;
    expect((await decideProxy('sbx_1', false)).kind).toBe('local');
  });
});

describe('the loop guard', () => {
  beforeEach(() => { myDcs = ['eu-west', 'fr-par', 'nl-ams']; });

  test('a request already proxied ONCE is never proxied again', async () => {
    // Without this, two CPs with a disagreeing region map bounce a request back
    // and forth until one of them falls over — an outage caused by the routing
    // layer itself.
    hostRegion = 'us-east-1';
    const d = await decideProxy('sbx_1', true);
    expect(d.kind).toBe('loop');
  });

  test('the loop case reports the region it was told to serve', async () => {
    hostRegion = 'us-east-1';
    const d = await decideProxy('sbx_1', true);
    if (d.kind === 'loop') expect(d.region).toBe('us-east');
  });

  test('an already-proxied request for a LOCAL sandbox is served normally', async () => {
    // Arriving proxied is not itself an error — it is the expected steady state
    // on the receiving side.
    hostRegion = 'nl-ams';
    expect((await decideProxy('sbx_1', true)).kind).toBe('local');
  });

  test('the hop header is a stable, lowercase name', () => {
    // Header names are compared lowercased; a mismatch here would silently
    // disable the loop guard.
    expect(PROXY_HEADER).toBe('x-pt-proxied');
    expect(PROXY_HEADER).toBe(PROXY_HEADER.toLowerCase());
  });
});

describe('what cannot be forwarded as HTTP', () => {
  test('a WebSocket upgrade is NOT proxied', () => {
    // fetch() would return the 101 without the underlying socket, leaving the
    // client attached to us with nothing behind it. Served locally instead,
    // where it fails at the dial guard with a legible cross_region_dial error
    // rather than hanging.
    const ws = new Request('https://api.platinum.dev/v1/sandboxes/sbx_1/terminal', {
      headers: { upgrade: 'websocket' },
    });
    expect(isProxyableRequest(ws)).toBe(false);
  });

  test('case does not matter on the upgrade header', () => {
    const ws = new Request('https://x/y', { headers: { upgrade: 'WebSocket' } });
    expect(isProxyableRequest(ws)).toBe(false);
  });

  test('an ordinary request IS proxyable', () => {
    expect(isProxyableRequest(new Request('https://x/y'))).toBe(true);
  });

  test('a non-websocket upgrade is still proxyable', () => {
    const r = new Request('https://x/y', { headers: { upgrade: 'h2c' } });
    expect(isProxyableRequest(r)).toBe(true);
  });
});
