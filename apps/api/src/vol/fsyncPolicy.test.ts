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

const mountsMod = await import('./mounts');
const { fsyncMount, volMountPayload, withReplay } = mountsMod;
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
      expect(fsyncMount(r, 'git', 'fsync', VOL_V_FSYNC)).toBe(true);
      expect(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync').policy.durability).toBe('peer');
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

  test("the walk's floor is the generation that cut the head when this mount cut it, else the walk bound", () => {
    const { REPLAY_WALK_MAX } = mountsMod;
    const replay = (gen: number, head: any) => { const r = row({ state: 'pending', generation: gen }); return withReplay(volMountPayload(r, ref, VOL_V_FSYNC, 'git', 1, 'fsync'), r, head).replay; };
    // A host loss, then a failed start: generation 7 boots; generation 4 cut the head.
    expect(replay(7, { mountId: 'vm_1', generation: 4 })).toEqual({ mountId: 'vm_1', generation: 6, floor: 4 });
    // Head cut by another mount, by the control plane (a restore), or unknown: the walk bound.
    expect(replay(7, { mountId: 'vm_other', generation: 4 })?.floor).toBe(1);
    expect(replay(7, { mountId: null, generation: null })?.floor).toBe(1);
    expect(replay(7, null)?.floor).toBe(1);
    expect(replay(100, null)).toEqual({ mountId: 'vm_1', generation: 99, floor: 99 - REPLAY_WALK_MAX + 1 });
  });
});

describe('volumeDurabilityEffective', () => {
  // A stand-in for the database that keeps the projection it was asked for and answers with `rows`.
  const fakeEx = (rows: unknown[]) => {
    const seen: { fields?: Record<string, unknown> } = {};
    const chain: any = { from: () => chain, leftJoin: () => chain, where: () => Promise.resolve(rows) };
    return { seen, ex: { select: (fields: Record<string, unknown>) => { seen.fields = fields; return chain; } } as any };
  };
  const live = (o: Record<string, unknown>) => ({ mountPath: '/', readOnly: false, subPath: '', exclusive: false, shareEffective: null, hostId: 'h1', openedDurability: null, hostVolV: VOL_V_FSYNC, ...o });

  test('reads only the columns mountDurability looks at, never the whole mount row', async () => {
    // GET and PATCH /v1/volumes/{v} call this for every live writable mount; the whole row is 46 columns.
    const { seen, ex } = fakeEx([live({ openedDurability: 'peer' })]);
    // Only the projection matters here: a read that took the whole row would also want a nested row back.
    await mountsMod.volumeDurabilityEffective({ id: 'vol_1', durability: 'fsync', syncMode: 'git' }, ex).catch(() => undefined);
    expect(Object.keys(seen.fields ?? {}).sort()).toEqual(['exclusive', 'hostId', 'hostVolV', 'mountPath', 'openedDurability', 'readOnly', 'shareEffective', 'subPath']);
  });

  test('fsync only when every live writable mount runs peer; otherwise the first reason', async () => {
    const eff = (rows: unknown[], durability = 'fsync') => mountsMod.volumeDurabilityEffective({ id: 'vol_1', durability, syncMode: 'git' }, fakeEx(rows).ex);
    expect(await eff([live({ openedDurability: 'peer' })])).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });
    expect(await eff([live({ openedDurability: 'peer' }), live({})])).toEqual({ durability_effective: 'async', durability_fallback_reason: 'restart_pending' });
    expect(await eff([live({ mountPath: '/home/dev' })])).toEqual({ durability_effective: 'async', durability_fallback_reason: 'shared_mount' });
    expect(await eff([live({ hostVolV: VOL_V_FSYNC - 1 })])).toEqual({ durability_effective: 'async', durability_fallback_reason: 'host_too_old' });
    expect(await eff([])).toEqual({ durability_effective: null, durability_fallback_reason: 'not_mounted' });
    expect(await eff([live({})], 'async')).toEqual({ durability_effective: 'async', durability_fallback_reason: null });
  });
});
