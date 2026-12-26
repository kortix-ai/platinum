// Milestone A, durable fsync (docs/internal/shared-volumes.md §4.4): which
// mounts run fsync-class, and what their host is sent. No Postgres:
// loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { fsyncMount, volMountPayload, withReplay } = await import('./mounts');
const { VOL_V_FSYNC } = await import('./meta');
const { loadConfig } = await import('../config');

beforeAll(async () => { cfgRows = []; await loadConfig(); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

const row = (o: Record<string, unknown>) => ({
  id: 'vm_1', orgId: 'org_a', volumeId: 'vol_1', sandboxId: 'sbx_1', generation: 3, mountPath: '/',
  readOnly: false, subPath: '', exclusive: false, ...o,
}) as any;
const ref = { commitId: 'c1', imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1 } as any;

describe('fsync-class mounts', () => {
  test('a root disk and an exclusive mount of an fsync volume flush at peer on a host at VOL_V_FSYNC', () => {
    for (const r of [row({}), row({ mountPath: '/work', exclusive: true })]) {
      for (const mode of ['git', 'drive']) {
        const payload = volMountPayload(r, ref, VOL_V_FSYNC, mode, 2, 'fsync');
        expect(payload.policy.durability).toBe('peer');
        expect(payload.drive).toBeUndefined();
        expect(payload.policy.driveLog).toBeUndefined();
      }
    }
  });

  test('never on an older host, an async volume, a shared, read-only or sub_path mount', () => {
    expect(fsyncMount(row({}), 'git', 'fsync', VOL_V_FSYNC - 1)).toBe(false);
    expect(fsyncMount(row({}), 'git', 'async', VOL_V_FSYNC)).toBe(false);
    expect(fsyncMount(row({}), 'git', undefined, VOL_V_FSYNC)).toBe(false);
    expect(fsyncMount(row({ mountPath: '/home/dev' }), 'git', 'fsync', VOL_V_FSYNC)).toBe(false);
    expect(fsyncMount(row({ readOnly: true }), 'git', 'fsync', VOL_V_FSYNC)).toBe(false);
    expect(fsyncMount(row({ mountPath: '/data', subPath: 'x', exclusive: true }), 'git', 'fsync', VOL_V_FSYNC)).toBe(false);
    expect(volMountPayload(row({}), ref, VOL_V_FSYNC - 1, 'git', 1, 'fsync').policy.durability).toBeUndefined();
  });

  test('a start that re-pointed an fsync mount replays the generation before it, whatever the op', () => {
    for (const r of [row({ state: 'pending', generation: 5 }), row({ state: 'pending', generation: 5, mountPath: '/work', exclusive: true })]) {
      const vm = withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync'), r);
      expect(vm.replay).toEqual({ mountId: 'vm_1', generation: 4, floor: 1 });
    }
  });

  test('no replay for a first generation, a row no start re-pointed, or a mount that is not fsync-class', () => {
    const peer = (o: Record<string, unknown>) => { const r = row(o); return withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync'), r).replay; };
    expect(peer({ state: 'pending', generation: 1 })).toBeUndefined();
    // Same-host reopen of an unflushed generation: that generation, never the one before.
    expect(peer({ state: 'unflushed', generation: 5 })).toBeUndefined();
    expect(peer({ state: 'mounted', generation: 5 })).toBeUndefined();
    const r = row({ state: 'pending', generation: 5 });
    expect(withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'async'), r).replay).toBeUndefined();
    expect(withReplay(volMountPayload(r, ref, VOL_V_FSYNC - 1, 'git', 1, 'fsync'), r).replay).toBeUndefined();
  });

  test("the walk's floor is the last generation that cut a commit, else the first", () => {
    const replay = (gen: number, lastCut?: number | null) => { const r = row({ state: 'pending', generation: gen }); return withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync'), r, lastCut ? { id: 'vc_1', generation: lastCut } : null).replay; };
    // A host loss, then a failed start: generation 7 boots; generation 4 cut the head.
    expect(replay(7, 4)).toEqual({ mountId: 'vm_1', generation: 6, floor: 4, lastCommit: 'vc_1' });
    // It never committed: any generation since the first may hold flushes, however many starts failed since.
    expect(replay(7, null)?.floor).toBe(1);
    expect(replay(100)).toEqual({ mountId: 'vm_1', generation: 99, floor: 1 });
    // Never above the generation before the start.
    expect(replay(7, 9)?.floor).toBe(6);
  });

  test("the replay is strict, except over a user's restore or an unknown head", () => {
    const strict = (head: any) => { const r = row({ state: 'pending', generation: 5 }); return withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync'), r, null, head).replay!.strict; };
    for (const head of [{ kind: 'fast', authorKind: 'sandbox' }, { kind: 'init', authorKind: 'system' }, { kind: 'api', authorKind: 'user' }, { kind: 'restore', authorKind: 'system' }]) {
      expect(strict(head)).toBe(true);
    }
    for (const head of [{ kind: 'restore', authorKind: 'user' }, { kind: 'restore', authorKind: 'api_key' }, null]) {
      expect(strict(head)).toBeUndefined();
    }
  });
});
