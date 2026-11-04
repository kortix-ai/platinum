// Milestone A, durable fsync (docs/internal/shared-volumes.md §4.4): which
// mounts run fsync-class, and what their host is sent. No Postgres:
// loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { fsyncMount, volMountPayload } = await import('./mounts');
const { VOL_V_FSYNC } = await import('./meta');
const { loadConfig, K } = await import('../config');

beforeAll(async () => { cfgRows = [{ key: K.VOLUMES_ENABLED, value: true }, { key: K.VOL_V1_ENABLED, value: true }]; await loadConfig(); });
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
});
