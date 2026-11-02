// enqueueHostCommand({ replayKnown }) replays the egress policy without
// reading the sandbox row back.
//
// The create path inserts the sandbox row, its secret bindings and its mount
// rows in the spawn transaction and holds the host row, so the egress replay's
// row read is one sequential round trip (EU CP -> DB ~14 ms) spent learning what
// the caller already knows, inside the window the status page counts as create
// time. This pins that the hint skips the read, that a caller without it still
// reads, and that the live-secrets refusal still applies from the hint.
import { test, expect, mock } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');

function fakeTx() {
  const executed: string[] = [];
  const inserted: any[] = [];
  const tx: any = {
    execute: async (q: any) => {
      executed.push(String(q?.queryChunks?.[0]?.value?.[0] ?? q));
      return [{ metadata: {}, secretPolicyV: 0, hasLiveSecrets: false, hasVolMounts: false }];
    },
    insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
  };
  return { tx, executed, inserted };
}

const create = (extra: Record<string, unknown> = {}) => ({
  hostId: 'host_a', sandboxId: 'sbx_a', op: 'sandbox.create' as const, visibilityTimeoutS: 180,
  payload: { sandboxId: 'sbx_a', cpu: 1, ramMb: 1024 }, ...extra,
});

test('a create that passes replayKnown never reads the row back', async () => {
  const { tx, executed, inserted } = fakeTx();
  await enqueueHostCommand(create({
    replayKnown: { metadata: { egress: { mode: 'deny', cidrs: [] } }, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3 },
  }) as any, tx);
  expect(executed).toEqual([]);
  expect(inserted.length).toBe(1);
  expect(inserted[0].op).toBe('sandbox.create');
});

test('the stored policy still replays from the hint', async () => {
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(create({
    replayKnown: { metadata: { egress: { mode: 'deny', cidrs: [] } }, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3 },
  }) as any, tx);
  expect((inserted[0].payload as any).egress).toBeDefined();
});

test('without the hint the row is read (the hint is what skips it)', async () => {
  const { tx, executed } = fakeTx();
  await enqueueHostCommand(create() as any, tx);
  expect(executed.length).toBe(1);
});

test('live secrets on a host below the secrets wire version are still refused', async () => {
  const { tx, inserted } = fakeTx();
  await expect(enqueueHostCommand(create({
    replayKnown: { metadata: {}, hasLiveSecrets: true, hasVolMounts: false, secretPolicyV: 0 },
  }) as any, tx)).rejects.toThrow('secret_policy_v');
  expect(inserted).toEqual([]);
});
