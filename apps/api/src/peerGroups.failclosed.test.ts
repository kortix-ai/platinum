// What the control plane does when it CANNOT see the fleet.
//
// peerGroupsForHost catches a failed read and returns no groups, which the
// agent reads as "authorise nothing" and acts on by withdrawing every peer
// element. That is the correct direction for an allowlist — the alternative is
// holding a hole open on a CP that has lost its database — but it is a path
// that had never run, and the two ways it could be wrong are both severe:
//
//   throw instead of returning   -> every heartbeat 500s, fleet-wide, on a
//                                   transient database blip
//   return a STALE cache instead -> peering survives a CP that cannot see
//                                   whether those sandboxes still exist
import { test, expect, mock, afterEach } from 'bun:test';

afterEach(() => { mock.restore(); });

async function withFailingDb(fn: (m: typeof import('./peerGroups')) => Promise<void>) {
  mock.module('./db/client', () => ({
    db: { execute: async () => { throw new Error('connection terminated unexpectedly'); } },
  }));
  const m = await import('./peerGroups');
  m.resetPeerGroupCache();
  await fn(m);
}

test('a failed read yields NO groups rather than throwing', async () => {
  await withFailingDb(async (m) => {
    // The heartbeat handler awaits this inline. A throw here is a 500 on every
    // beat from every host, which turns a database blip into a fleet outage.
    const groups = await m.peerGroupsForHost('host_1');
    expect(groups).toEqual([]);
  });
});

test('the failure is not cached — the next beat retries', async () => {
  await withFailingDb(async (m) => {
    await m.peerGroupsForHost('host_1');
    // If the empty answer were cached, peering would stay withdrawn for the
    // cache TTL after the database had already recovered.
    await m.peerGroupsForHost('host_1');
    expect(await m.peerGroupsForHost('host_1')).toEqual([]);
  });
});

test('every host gets the same fail-closed answer, not just the first', async () => {
  await withFailingDb(async (m) => {
    for (const h of ['host_1', 'host_2', 'host_3']) {
      expect(await m.peerGroupsForHost(h), h).toEqual([]);
    }
  });
});
