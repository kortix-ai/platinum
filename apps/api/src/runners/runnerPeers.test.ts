// The runner caps' cross-region count (runnerPeers.ts): which regions are
// asked, what is sent, how answers sum, and that a region that does not
// answer is reported rather than counted as empty.
//
// RUN THIS FILE ON ITS OWN (like regionFanout.test.ts): mock.module('../config')
// is process-wide, and PT_REGION is read at module load.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

process.env.PT_REGION = 'eu-west';

const realConfig = await import('../config');
let regionMap: Record<string, any> = {};
let granted = new Set<string>(['us-east', 'ap-south']);
mock.module('../config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
  orgMayUseRegion: (_orgId: string, region: string) => region === 'eu-west' || granted.has(region),
}));
const { peerRunnerCounts, runnerPeerRegions, RUNNER_LIVE_PATH } = await import('./runnerPeers');
const { PROXY_HEADER } = await import('../crossRegionProxy');

const ctx = (url: string, headers: Record<string, string> = {}) => ({
  req: { url, query: (k: string) => new URL(url).searchParams.get(k), header: (h: string) => headers[h.toLowerCase()] },
  get: () => undefined,
}) as any;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  process.env.PT_REGIONAL_API = '1';
  process.env.PT_API_HOST = 'api.example.dev';
  granted = new Set(['us-east', 'ap-south']);
  regionMap = {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US', datacenters: ['us-east'] },
    'ap-south': { label: 'AP', datacenters: ['ap-south'] },
  };
});

describe('who is asked', () => {
  test('every other region the org may use, and none when regions are not routed', () => {
    expect(runnerPeerRegions('org_x').sort()).toEqual(['ap-south', 'us-east']);
    granted = new Set(['us-east']);
    expect(runnerPeerRegions('org_x')).toEqual(['us-east']);
    granted = new Set();
    expect(runnerPeerRegions('org_x')).toEqual([]);
    granted = new Set(['us-east']);
    process.env.PT_REGIONAL_API = '0';
    expect(runnerPeerRegions('org_x')).toEqual([]);
  });
});

describe('the count', () => {
  test('asks each region\'s live route with the caller\'s credential, marked as a fan-out, and sums the answers', async () => {
    const seen: Array<{ url: string; headers: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      seen.push({ url: String(url), headers: init.headers });
      const us = String(url).includes('us-east');
      return new Response(JSON.stringify({ api_runners: us ? 2 : 1, runners: us ? 5 : 1 }), { status: 200 });
    }) as any;
    // The create's own URL and query are not what the regions are asked.
    const out = await peerRunnerCounts(ctx('https://api.example.dev/v1/sandboxes?wait_for_state=running', { authorization: 'Bearer k' }), 'org_x');
    expect(out).toEqual({ counts: { api: 3, all: 6 }, unavailable: [] });
    expect(seen.map((s) => s.url).sort()).toEqual([
      `https://ap-south.api.example.dev${RUNNER_LIVE_PATH}`, `https://us-east.api.example.dev${RUNNER_LIVE_PATH}`,
    ]);
    for (const s of seen) {
      expect(s.headers.authorization).toBe('Bearer k');
      expect(s.headers[PROXY_HEADER]).toBe('1');
    }
  });

  test('a create forwarded from another region still counts the others', async () => {
    let asked = 0;
    globalThis.fetch = (async () => { asked++; return new Response(JSON.stringify({ api_runners: 1, runners: 1 }), { status: 200 }); }) as any;
    const out = await peerRunnerCounts(ctx('https://api.example.dev/v1/sandboxes', { [PROXY_HEADER]: '1' }), 'org_x');
    expect(asked).toBe(2);
    expect(out.counts).toEqual({ api: 2, all: 2 });
  });

  test('a region that errors, hangs up or answers nonsense is reported, never counted as zero', async () => {
    globalThis.fetch = (async (url: any) => (String(url).includes('us-east')
      ? new Response('nope', { status: 403 })
      : new Response(JSON.stringify({ api_runners: -1, runners: 'x' }), { status: 200 }))) as any;
    const out = await peerRunnerCounts(ctx('https://api.example.dev/v1/sandboxes'), 'org_x');
    expect(out.counts).toEqual({ api: 0, all: 0 });
    expect(out.unavailable.sort()).toEqual(['ap-south', 'us-east']);
  });

  test('an org with no other region never leaves this control plane', async () => {
    granted = new Set();
    globalThis.fetch = (async () => { throw new Error('must not be called'); }) as any;
    expect(await peerRunnerCounts(ctx('https://api.example.dev/v1/sandboxes'), 'org_x')).toEqual({ counts: { api: 0, all: 0 }, unavailable: [] });
  });
});
