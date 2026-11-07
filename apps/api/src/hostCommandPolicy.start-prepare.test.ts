// Speculative resident preparation must stay read-only even when replay
// discovers a mount attached after the route's placement read.
import { beforeEach, expect, mock, test } from 'bun:test';
let mounted = false, liveSecret = false, policyV = 3, replayFails = false;
let writes = 0, mountBuilds = 0, scratchMoves = 0, replayReads = 0;
mock.module('./db/client', () => ({
  db: {
    execute: async () => {
      replayReads++;
      if (replayFails) throw new Error('replay unavailable');
      return [{ metadata: {}, secretPolicyV: policyV, hasLiveSecrets: liveSecret,
        hasVolMounts: mounted, diskGb: 4, ramMb: 1024, cpu: 2, vsockCid: 7, volRw: mounted }];
    },
    insert: () => ({ values: async () => { writes++; } }),
  }, sql: {}, url: '',
}));
mock.module('./api/network', () => ({ egressPayload: async () => ({}) }));
mock.module('./commandWake', () => ({ wakeHost: () => {} }));
mock.module('./vol/mounts', () => ({ volMountsForCommand: async () => {
  mountBuilds++; return { volMounts: [{ path: '/data' }], hasRw: true };
} }));
mock.module('./scratchDisk', () => ({ scratchForCommand: async () => {
  scratchMoves++; return { sizeGb: 5 };
} }));
const { prepareHostCommand } = await import('./hostCommandPolicy');
const prepare = () => prepareHostCommand({ hostId: 'h', sandboxId: 's', op: 'sandbox.start',
  payload: { sandboxId: 's' } }, { readOnlyStart: true });
beforeEach(() => {
  mounted = false; liveSecret = false; policyV = 3; replayFails = false;
  writes = 0; mountBuilds = 0; scratchMoves = 0; replayReads = 0;
});
test('discovered mounts defer ALL volume and scratch mutation until insertion', async () => {
  mounted = true;
  const prepared = prepare(); await Bun.sleep(10);
  expect(replayReads).toBe(2);
  expect([writes, mountBuilds, scratchMoves]).toEqual([0, 0, 0]);
  await prepared.insert();
  expect([writes, mountBuilds, scratchMoves]).toEqual([1, 1, 0]); // start is not a scratch-boot op
  expect(replayReads).toBe(4); // a fresh late build, not a stale early payload
});
test('discarding preparation after a new mount leaves no mutation behind', async () => {
  mounted = true; prepare(); await Bun.sleep(10);
  expect([writes, mountBuilds, scratchMoves]).toEqual([0, 0, 0]);
});
test('speculation retains fail-closed live-secret host policy', async () => {
  liveSecret = true; policyV = 0;
  const prepared = prepare(); await Bun.sleep(10);
  await expect(prepared.insert()).rejects.toThrow('live org-secret bindings require');
  expect([writes, mountBuilds, scratchMoves]).toEqual([0, 0, 0]);
});
test('discarded failed replay has no unhandled rejection or side effects', async () => {
  replayFails = true;
  let unhandled = 0; const on = () => { unhandled++; };
  process.on('unhandledRejection', on);
  try { prepare(); await Bun.sleep(20); } finally { process.off('unhandledRejection', on); }
  expect(unhandled).toBe(0);
  expect([writes, mountBuilds, scratchMoves]).toEqual([0, 0, 0]);
});
