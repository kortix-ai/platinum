// The cross-region wake hand-off, in isolation. No database, no network.
//
// The contract inherited from commandWake.ts still holds — a lost nudge costs one
// poll window, never a command — so what these tests pin is the DECISION and the
// COST: nudge exactly the peers that own the host, never ourselves, never twice
// per burst, and never let a failure escape into the enqueue that triggered it.

import { test, expect, describe, mock, beforeEach, afterEach } from 'bun:test';

let hostRows: Record<string, { region: string | null }> = {};
let executeCalls = 0;
let myDcs: string[] | null = ['nl-ams', 'fr-par', 'eu-west'];

mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      executeCalls++;
      // A drizzle sql`` object: the host id is its only bound value, carried as a
      // bare string between two StringChunks.
      const id = (q?.queryChunks ?? []).find((c: any) => typeof c === 'string');
      const row = hostRows[String(id)];
      return row ? [row] : [];
    },
  },
  sql: {},
  url: '',
}));

const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => myDcs,
}));

const { remoteWake, peerOriginForRegion, peerWakeStats, resetPeerWakeForTests } = await import('./peerWake');
const { wakeHost, waitForWork, setRemoteWakeHook, resetWaiters } = await import('./commandWake');

type Sent = { url: string; auth: string | null };
let sent: Sent[] = [];
let respondWith: () => Response | Promise<Response> = () => new Response('{"woken":true}', { status: 200 });
let gate: Promise<void> | null = null;   // when set, every fetch waits on it (to test coalescing)

const realFetch = globalThis.fetch;
beforeEach(() => {
  sent = [];
  executeCalls = 0;
  hostRows = { host_us: { region: 'us-east' }, host_eu: { region: 'nl-ams' }, host_noregion: { region: null } };
  myDcs = ['nl-ams', 'fr-par', 'eu-west'];
  gate = null;
  respondWith = () => new Response('{"woken":true}', { status: 200 });
  process.env.PT_CP_PEER_ORIGINS = 'us-east=https://us-east.example.test';
  process.env.PT_CP_PEER_TOKEN = 'peer-secret';
  delete process.env.PT_REGIONAL_API;
  resetPeerWakeForTests();
  resetWaiters();
  setRemoteWakeHook(null);
  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.authorization ?? null });
    if (gate) await gate;
    return respondWith();
  };
});
afterEach(() => { (globalThis as any).fetch = realFetch; });

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the decision', () => {
  test('a host in another region gets exactly one nudge at its region\'s CP, bearing the peer token', async () => {
    remoteWake('host_us');
    await settle();
    expect(sent).toEqual([{ url: 'https://us-east.example.test/internal/wake/host_us', auth: 'Bearer peer-secret' }]);
    expect(peerWakeStats.sent).toBe(1);
  });

  test('a host in our own region is never nudged — its poll lands here', async () => {
    remoteWake('host_eu');
    await settle();
    expect(sent).toEqual([]);
    expect(peerWakeStats.skipped).toBe(1);
  });

  test('a host with no region, or one we do not know, is treated as ours (fail-open = today\'s behaviour)', async () => {
    remoteWake('host_noregion');
    remoteWake('host_missing');
    await settle();
    expect(sent).toEqual([]);
    expect(peerWakeStats.skipped).toBe(2);
  });

  test('a single-region CP (myDatacenters null) never looks anything up', async () => {
    myDcs = null;
    remoteWake('host_us');
    await settle();
    expect(executeCalls).toBe(0);
    expect(sent).toEqual([]);
  });

  test('a region with no reachable CP is skipped, not nudged at the apex', async () => {
    delete process.env.PT_CP_PEER_ORIGINS;   // fall through to the regional API origin ...
    delete process.env.PT_REGIONAL_API;      // ... which is off, so every region resolves to the apex
    remoteWake('host_us');
    await settle();
    expect(sent).toEqual([]);
    expect(peerWakeStats.skipped).toBe(1);
  });
});

describe('the origin', () => {
  test('PT_CP_PEER_ORIGINS is an explicit map and wins over the regional API origin', () => {
    process.env.PT_CP_PEER_ORIGINS = 'eu-west=https://eu.example.test/, us-east=http://10.0.0.2:3000';
    process.env.PT_REGIONAL_API = '1';
    expect(peerOriginForRegion('us-east')).toBe('http://10.0.0.2:3000');
    expect(peerOriginForRegion('eu-west')).toBe('https://eu.example.test');
    expect(peerOriginForRegion('ap-south')).toBeNull();
  });

  test('without the map, the regional API origin is used only once PT_REGIONAL_API=1', () => {
    delete process.env.PT_CP_PEER_ORIGINS;
    delete process.env.PT_REGIONAL_API;
    expect(peerOriginForRegion('us-east')).toBeNull();
    process.env.PT_REGIONAL_API = '1';
    expect(peerOriginForRegion('us-east')).toBe('https://us-east.api.platinum.dev');
    expect(peerOriginForRegion('not-a-region')).toBeNull();
  });
});

describe('the cost', () => {
  test('a burst of wakes while one nudge is in flight sends exactly one more, not one each', async () => {
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    remoteWake('host_us');
    await settle();                 // first nudge is now parked on the gate
    remoteWake('host_us');
    remoteWake('host_us');
    remoteWake('host_us');
    expect(peerWakeStats.coalesced).toBe(3);
    gate = null;
    open();
    await settle();
    expect(sent.length).toBe(2);
    expect(peerWakeStats.sent).toBe(2);
  });

  test('the host→region answer is cached: a second wake does not touch the database', async () => {
    remoteWake('host_us');
    await settle();
    remoteWake('host_us');
    await settle();
    expect(executeCalls).toBe(1);
    expect(sent.length).toBe(2);
  });

  test('a failed nudge is counted and swallowed — the enqueue that caused it never sees it', async () => {
    respondWith = () => new Response('nope', { status: 502 });
    expect(() => remoteWake('host_us')).not.toThrow();
    await settle();
    expect(peerWakeStats.failed).toBe(1);
    expect(peerWakeStats.sent).toBe(0);
  });

  test('a database error during the lookup is a skipped nudge, not an exception', async () => {
    hostRows = new Proxy({}, { get() { throw new Error('connection reset'); } }) as any;
    expect(() => remoteWake('host_us')).not.toThrow();
    await settle();
    expect(peerWakeStats.failed).toBe(1);
    expect(sent).toEqual([]);
  });
});

describe('wired into the bus', () => {
  test('a host with a local waiter is woken here and the hook is not consulted', async () => {
    const hook = mock((_: string) => {});
    setRemoteWakeHook(hook);
    const p = waitForWork('host_eu', 5_000);
    wakeHost('host_eu');
    expect(await p).toBe(true);
    expect(hook).not.toHaveBeenCalled();
  });

  test('a host with no local waiter reaches the hook, and the hook nudges its region', async () => {
    setRemoteWakeHook(remoteWake);
    wakeHost('host_us');
    await settle();
    expect(sent.map((s) => s.url)).toEqual(['https://us-east.example.test/internal/wake/host_us']);
  });

  test('a hook that throws cannot fail the enqueue', () => {
    setRemoteWakeHook(() => { throw new Error('boom'); });
    expect(() => wakeHost('host_us')).not.toThrow();
  });
});
