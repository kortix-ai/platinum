// planTree: what a pass does to the shared side, from the two listings alone.
import { describe, expect, test } from 'bun:test';
import { deviceless, driveBlocker, planTree, pool, type TreeEntry } from './driveToShared';

const f = (path: string, size = 1, mtime = 1000, mode = 0o100644): TreeEntry => ({ path, type: 'file', size, mtime, mode });
const d = (path: string, mtime = 1000, mode = 0o40755): TreeEntry => ({ path, type: 'dir', size: 0, mtime, mode });
const l = (path: string, target: string): TreeEntry => ({ path, type: 'symlink', size: target.length, mtime: 1000, target });
const paths = (es: Array<TreeEntry | string>) => es.map((e) => (typeof e === 'string' ? e : e.path));

describe('planTree', () => {
  test('an empty target gets everything, parents first, folder attrs deepest first', () => {
    const p = planTree([d('a'), d('a/b'), f('a/b/x'), l('a/y', 'b/x'), f('top')], []);
    expect(paths(p.dirs)).toEqual(['a', 'a/b']);
    expect(paths(p.files).sort()).toEqual(['a/b/x', 'top']);
    expect(paths(p.links)).toEqual(['a/y']);
    expect(paths(p.dirAttrs)).toEqual(['a/b', 'a']);
    expect(p.removes).toEqual([]);
  });

  test('a matching target is left alone; the second pass of an idle drive does nothing', () => {
    const tree = [d('a'), f('a/x', 5, 2000), l('a/l', 'x')];
    const shared = [{ ...tree[0]!, mode: 0o755 }, { ...tree[1]!, mode: 0o644, mtime: 2000.4 }, tree[2]!];
    const p = planTree(tree, shared);
    expect([p.dirs, p.files, p.links, p.dirAttrs, p.removes].map((x) => x.length)).toEqual([0, 0, 0, 0, 0]);
  });

  test('size, mtime, mode, target and a forced path each make a copy', () => {
    const src = [f('s', 2), f('m', 1, 2000), f('p', 1, 1000, 0o100600), l('t', 'new'), f('same')];
    const dst = [f('s', 1), f('m'), f('p'), l('t', 'old'), f('same')];
    expect(paths(planTree(src, dst).files).sort()).toEqual(['m', 'p', 's']);
    expect(paths(planTree(src, dst).links)).toEqual(['t']);
    expect(paths(planTree(src, dst, new Set(['same'])).files).sort()).toEqual(['m', 'p', 's', 'same']);
  });

  test('what the drive lost is removed, top-most only, and a changed type is replaced', () => {
    const p = planTree([d('keep'), d('x')], [d('keep'), d('gone'), f('gone/a'), d('gone/b'), f('x')]);
    expect(p.removes).toEqual(['gone', 'x']);
    expect(paths(p.dirs)).toEqual(['x']);
    expect(paths(p.dirAttrs)).toEqual(['x']);
  });

  test('a folder that gains a child gets its mtime set again', () => {
    const p = planTree([d('a', 5000), f('a/new')], [d('a', 5000)]);
    expect(paths(p.files)).toEqual(['a/new']);
    expect(paths(p.dirAttrs)).toEqual(['a']);
  });

  test('devices, fifos and reserved names are skipped; lost+found is neither copied nor removed', () => {
    const src: TreeEntry[] = [d('lost+found'), { path: 'q', type: 'fifo', size: 0, mtime: 0 }, f('.pt-put-x'), f('d/.sfs-trash-1'), f('ok')];
    const p = planTree(src, [d('lost+found')]);
    expect(paths(p.files)).toEqual(['ok']);
    expect(paths(p.skipped).sort()).toEqual(['.pt-put-x', 'd/.sfs-trash-1', 'q']);
    expect(p.removes).toEqual([]);
  });
});

describe('deviceless', () => {
  const row = (state: string, sandbox_state: string | null, retry_at: string | null = null, share_effective: string | null = null) => ({ state, sandbox_state, retry_at, share_effective }) as any;
  test('parked, failed and a held optional row hold no device', () => {
    expect(deviceless(row('parked', 'stopped'))).toBe(true);
    expect(deviceless(row('failed', 'archived'))).toBe(true);
    expect(deviceless(row('pending', 'running', '2026-11-22T00:00:00Z'))).toBe(true);
  });
  test('a row lost under a sandbox that no longer runs holds none', () => {
    for (const s of ['archived', 'stopped', 'deleted', 'failed', null]) expect(deviceless(row('lost', s))).toBe(true);
  });
  test('a row lost under a sandbox that runs may be revived, so it holds the drive', () => {
    for (const s of ['running', 'starting', 'resuming', 'stopping']) expect(deviceless(row('lost', s))).toBe(false);
  });
  test('a mounted row holds its device', () => {
    expect(deviceless(row('mounted', 'running'))).toBe(false);
  });
  test('a sandbox that is coming up may have been given its mount already, but not one that waits', () => {
    for (const s of ['provisioning', 'starting', 'unarchiving', 'restoring', 'resuming']) {
      for (const state of ['parked', 'failed', 'lost']) expect(deviceless(row(state, s))).toBe(false);
      for (const state of ['parked', 'failed', 'pending']) expect(deviceless(row(state, s, '2026-11-22T00:00:00Z'))).toBe(true);
    }
    for (const s of ['stopping', 'stopped', 'migrating', 'archiving', 'archived', 'failed-start', 'deleted', null]) expect(deviceless(row('parked', s))).toBe(true);
  });
  test('parked in a running sandbox: a share its row places on the sandbox\'s host is in the guest, one on no host is not, and a disk never is', () => {
    const at = (host_id: string | null, share: string | null) => ({ ...row('parked', 'running', null, share), host_id, sandbox_host: 'host_a' });
    expect([at('host_a', 'node'), at(null, 'node'), at('host_a', null)].map(deviceless)).toEqual([false, true, true]);
  });
});

describe('pool', () => {
  test('a failure stops the other workers and waits for what they hold', async () => {
    const started: number[] = [];
    let running = 0;
    const err = await pool(Array.from({ length: 100 }, (_, i) => i), 4, async (i) => {
      started.push(i);
      running++;
      await Bun.sleep(i === 1 ? 5 : 20);
      running--;
      if (i === 1) throw new Error('full');
    }).catch((e) => e);
    expect((err as Error).message).toBe('full');
    expect(running).toBe(0); // nothing still writing once pool answered
    expect(started.length).toBeLessThanOrEqual(5); // the 4 first items, at most one more taken before the failure
  });
});

describe('driveBlocker', () => {
  const drive = { syncMode: 'drive', mountPath: null, driver: 'vold', deletedAt: null } as const;
  test('a drive with no retention of its own can move', () => {
    expect(driveBlocker({ ...drive, retention: null })).toBeNull();
  });
  test('a drive with its own retention stays block: a shared volume keeps the default policy', () => {
    expect(driveBlocker({ ...drive, retention: { mode: 'never_expire' } })).toBe('own_retention');
    expect(driveBlocker({ ...drive, retention: { mode: 'window', days: 30, keep_last: 200 } })).toBe('own_retention');
  });
});
