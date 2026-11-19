import { describe, expect, test } from 'bun:test';
import { AppendTooLarge, DRIVE_LOG_MAX_PATH_KEYS, appendGeneration, fenceDecision, parseAppend, planAppend, replicaLogApplyPayload, validLogPath, type DriveLogEntryIn, type PathState } from './driveLog';
import { VOL_V_REPLICA_SYNC } from './meta';

const put = (path: string, vid: string, baseVid = ''): DriveLogEntryIn => ({ path, op: 'put', vid, baseVid, size: 1 });

describe('drive log append plan', () => {
  test('a race on one path is contested; a retry reuses its seq; the winner keeps writing', () => {
    const existing = new Map<string, number>();
    const paths = new Map<string, PathState>();
    // A creates the file.
    const a1 = planAppend({ mountId: 'A', commitId: 'c1', entries: [put('f', 'v1')], existing, maxSeq: 0, paths });
    expect(a1.rows.map((r) => [r.seq, r.contested])).toEqual([[1, false]]);
    // B created it too, from a base without it: contested.
    const b1 = planAppend({ mountId: 'B', commitId: 'c2', entries: [put('f', 'v2')], existing, maxSeq: 1, paths });
    expect(b1.rows.map((r) => [r.seq, r.contested])).toEqual([[2, true]]);
    // B retries the same commit: same seq, nothing new decided.
    const b1again = planAppend({ mountId: 'B', commitId: 'c2', entries: [put('f', 'v2')], existing, maxSeq: 2, paths });
    expect(b1again).toEqual({ seqs: [2], rows: [] });
    // A edits on top of its own version: B's contested row does not count.
    const a2 = planAppend({ mountId: 'A', commitId: 'c3', entries: [put('f', 'v3', 'v1')], existing, maxSeq: 2, paths });
    expect(a2.rows.map((r) => [r.seq, r.contested])).toEqual([[3, false]]);
    // B catches up and edits from v3: not contested.
    const b2 = planAppend({ mountId: 'B', commitId: 'c4', entries: [{ path: 'f', op: 'del', vid: '', baseVid: 'v3', size: 0 }], existing, maxSeq: 3, paths });
    expect(b2.rows.map((r) => [r.seq, r.contested])).toEqual([[4, false]]);
    expect(paths.get('f')!.current).toBe('');
  });

  // A move is checked at both of its paths, and every entry at its parent
  // folders: another writer's change at any of them leaves it to the merge.
  test('moves and folder ops race like files do, at every path they touch', () => {
    const mv = (src: string, dst: string, vid: string, srcBaseVid: string, baseVid = ''): DriveLogEntryIn =>
      ({ path: dst, op: 'mv', vid, baseVid, size: 1, srcPath: src, srcBaseVid });
    const mkdir = (path: string, vid: string): DriveLogEntryIn => ({ path, op: 'mkdir', vid, baseVid: '', size: 0 });
    const rmdir = (path: string, baseVid: string): DriveLogEntryIn => ({ path, op: 'rmdir', vid: '', baseVid, size: 0 });
    const run = () => {
      const existing = new Map<string, number>();
      const paths = new Map<string, PathState>();
      let seq = 0;
      let c = 0;
      return {
        paths,
        append(mountId: string, ...entries: DriveLogEntryIn[]) {
          const r = planAppend({ mountId, commitId: `c${++c}`, entries, existing, maxSeq: seq, paths });
          seq = Math.max(seq, ...r.seqs);
          return r.rows.map((x) => x.contested);
        },
      };
    };

    // Rename vs a concurrent edit of its source: whichever lands second is
    // contested.
    let l = run();
    expect(l.append('A', put('a', 'v1'))).toEqual([false]);
    expect(l.append('B', put('a', 'v2', 'v1'))).toEqual([false]); // B edits a
    expect(l.append('A', mv('a', 'b', 'v3', 'v1'))).toEqual([true]); // A moves the old a
    expect(l.paths.get('a')!.current).toBe('v2');
    expect(l.paths.get('b')).toBeUndefined();
    l = run();
    expect(l.append('A', put('a', 'v1'))).toEqual([false]);
    expect(l.append('A', mv('a', 'b', 'v3', 'v1'))).toEqual([false]);
    expect(l.append('B', put('a', 'v2', 'v1'))).toEqual([true]); // B's edit of a moved file

    // Rename onto a path another writer created meanwhile.
    l = run();
    expect(l.append('A', put('a', 'v1'))).toEqual([false]);
    expect(l.append('B', put('b', 'w1'))).toEqual([false]);
    expect(l.append('A', mv('a', 'b', 'v2', 'v1'))).toEqual([true]);
    // ... and onto the version it saw: a replace by move.
    expect(l.append('A', mv('a', 'b', 'v3', 'v1', 'w1'))).toEqual([false]);
    expect([l.paths.get('a')!.current, l.paths.get('b')!.current]).toEqual(['', 'v3']);

    // A chain a -> b -> c by one writer, then another writer's edit on top.
    l = run();
    expect(l.append('A', put('a', 'v1'))).toEqual([false]);
    expect(l.append('A', mv('a', 'b', 'v2', 'v1'))).toEqual([false]);
    expect(l.append('A', mv('b', 'c', 'v3', 'v2'))).toEqual([false]);
    expect(l.append('B', put('c', 'w1', 'v3'))).toEqual([false]);
    expect(l.append('B', put('b', 'w2', 'v2'))).toEqual([true]); // b has moved on
    expect([l.paths.get('a')!.current, l.paths.get('b')!.current, l.paths.get('c')!.current]).toEqual(['', '', 'w1']);

    // rmdir vs a file created inside: the second to land is contested.
    l = run();
    expect(l.append('A', mkdir('d', 'v1'))).toEqual([false]);
    expect(l.append('B', put('d/x', 'w1'))).toEqual([false]);
    expect(l.append('A', rmdir('d', 'v1'))).toEqual([true]);
    expect(l.append('B', put('d/y', 'w2'))).toEqual([false]); // d is still there
    l = run();
    expect(l.append('A', mkdir('d', 'v1'))).toEqual([false]);
    expect(l.append('A', rmdir('d', 'v1'))).toEqual([false]);
    expect(l.append('B', put('d/x', 'w1'))).toEqual([true]); // its folder is gone
    expect(l.append('B', mv('e', 'd/x', 'w2', 'w0'))).toEqual([true]); // nor moved into it
    expect(l.append('B', mkdir('d', 'w3'))).toEqual([false]); // made again from scratch
    expect(l.append('B', put('d/x', 'w4'))).toEqual([false]);
    // A file another writer logged where a folder should be.
    expect(l.append('C', put('f', 'u1'))).toEqual([false]);
    expect(l.append('A', put('f/x', 'v9'))).toEqual([true]);
  });

  test('paths must be relative and clean', () => {
    expect(validLogPath('a/b.txt')).toBe(true);
    for (const p of ['', '/a', 'a/../b', '../a', 'a//b', './a', 'a/', 'a\0b']) expect(validLogPath(p)).toBe(false);
  });

  // A sub_path writer sends paths relative to its subdir; the log keeps them
  // volume-absolute, so the bounds and the conflict check see what is stored.
  describe('a sub_path writer', () => {
    const commit = { commitId: 'vc_1', imageSha: 'i', indexSha: 'x', sizeBytes: 1 };
    const parse = (entries: unknown[], prefix: string) => parseAppend({ commit, entries }, prefix);

    test('its paths, and a move\'s source, go under its subdir', () => {
      const r = parse([
        { path: 'out/a.txt', op: 'put', vid: 'v1', baseVid: '', size: 1 },
        { path: 'b.txt', op: 'mv', vid: 'v2', baseVid: '', size: 1, srcPath: 'out/a.txt', srcBaseVid: 'v1' },
      ], 'children/c1');
      if (typeof r === 'string' || r instanceof AppendTooLarge) throw new Error(String(r));
      expect(r.entries.map((e) => [e.path, e.srcPath])).toEqual([['children/c1/out/a.txt', undefined], ['children/c1/b.txt', 'children/c1/out/a.txt']]);
      // Still checked as sent: an absolute path is the writer's mistake.
      expect(typeof parse([{ path: '/a', op: 'put', vid: 'v', baseVid: '', size: 0 }], 'children/c1')).toBe('string');
    });

    test('a path its subdir takes past a bound is 413, not 400', () => {
      const prefix = 'p'.repeat(200);
      const name = 'n'.repeat(250);
      const long = Array.from({ length: 16 }, () => name).join('/'); // 4015 bytes: fits alone
      expect(typeof parse([{ path: long, op: 'put', vid: 'v', baseVid: '', size: 0 }], '')).toBe('object');
      expect(parse([{ path: long, op: 'put', vid: 'v', baseVid: '', size: 0 }], prefix)).toBeInstanceOf(AppendTooLarge);
      expect(parse([{ path: 'b', op: 'mv', vid: 'v', baseVid: '', size: 0, srcPath: long, srcBaseVid: 'v0' }], prefix)).toBeInstanceOf(AppendTooLarge);
      // The parent-folder budget counts the subdir's folders too.
      const deep = Array.from({ length: 15 }, (_, i) => `d${i}`).join('/');
      const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `${deep}/f${i}`, op: 'put', vid: 'v', baseVid: '', size: 0 }));
      const n = Math.floor(DRIVE_LOG_MAX_PATH_KEYS / 16);
      expect(typeof parse(files(n), '')).toBe('object');
      expect(parse(files(n), 'a/b/c/d')).toBeInstanceOf(AppendTooLarge);
    });

    test('it races a whole-volume writer of the same file', () => {
      const existing = new Map<string, number>();
      const paths = new Map<string, PathState>();
      const sub = parse([{ path: 'f', op: 'put', vid: 'w1', baseVid: 'v0', size: 1 }], 'children/c1');
      if (typeof sub === 'string' || sub instanceof AppendTooLarge) throw new Error(String(sub));
      expect(planAppend({ mountId: 'P', commitId: 'c1', entries: [put('children/c1/f', 'v1', 'v0')], existing, maxSeq: 0, paths }).rows.map((r) => r.contested)).toEqual([false]);
      expect(planAppend({ mountId: 'C', commitId: 'c2', entries: sub.entries, existing, maxSeq: 1, paths }).rows.map((r) => r.contested)).toEqual([true]);
      // From the parent's version, the child's edit continues it.
      const next = parse([{ path: 'f', op: 'put', vid: 'w2', baseVid: 'v1', size: 1 }], 'children/c1');
      if (typeof next === 'string' || next instanceof AppendTooLarge) throw new Error(String(next));
      expect(planAppend({ mountId: 'C', commitId: 'c3', entries: next.entries, existing, maxSeq: 2, paths }).rows.map((r) => r.contested)).toEqual([false]);
      expect(paths.get('children/c1/f')!.current).toBe('w2');
    });
  });
});

describe('drive log append fence (P2)', () => {
  const rep = (generation: number, closed = false) => ({ replica: true, generation, closed });
  const mnt = (generation: number, closed = false) => ({ replica: false, generation, closed });
  test('a replica appends only at its live epoch', () => {
    expect(fenceDecision(rep(3), 3, VOL_V_REPLICA_SYNC)).toBeNull();
    expect(fenceDecision(rep(3), 2, VOL_V_REPLICA_SYNC)).toContain('epoch 2 is not 3');
    expect(fenceDecision(rep(3), 4, VOL_V_REPLICA_SYNC)).toContain('epoch 4 is not 3');
    expect(fenceDecision(rep(3, true), 3, VOL_V_REPLICA_SYNC)).toContain('closed');
    expect(fenceDecision(null, 3, VOL_V_REPLICA_SYNC)).toContain('gone');
  });
  test('a replica host at VOL_V_REPLICA_SYNC must name its epoch; an older one is let through', () => {
    expect(fenceDecision(rep(1), null, VOL_V_REPLICA_SYNC)).toContain('no epoch');
    expect(fenceDecision(rep(1), null, VOL_V_REPLICA_SYNC - 1)).toBeNull();
  });
  test('a mount is fenced only once it moved past the generation the append names', () => {
    expect(fenceDecision(mnt(2), 2, VOL_V_REPLICA_SYNC)).toBeNull();
    expect(fenceDecision(mnt(2), 1, VOL_V_REPLICA_SYNC)).toContain('older than 2');
    expect(fenceDecision(mnt(2), null, VOL_V_REPLICA_SYNC)).toBeNull();
  });
  test('the generation is read from the body, positive integers only', () => {
    expect(appendGeneration({ generation: 4 })).toBe(4);
    for (const g of [0, -1, 1.5, '4', null, undefined]) expect(appendGeneration({ generation: g })).toBeNull();
    expect(appendGeneration(null)).toBeNull();
  });
  test('a replica logapply names its replica, epoch and last applied seq', () => {
    expect(replicaLogApplyPayload({ id: 'vnr_1', epoch: 2, appliedSeq: 40 }, 41)).toEqual({ replicaId: 'vnr_1', mountId: 'vnr_1', epoch: 2, from: 41, cursor: 40 });
    expect(replicaLogApplyPayload({ id: 'vnr_1', epoch: 2, appliedSeq: null }, 41)).toEqual({ replicaId: 'vnr_1', mountId: 'vnr_1', epoch: 2, from: 41 });
  });
});

describe('queueLogApplies', () => {
  test('a host is woken after each of its commands, so one queued after its re-poll is not left for the next long poll', async () => {
    const { queueLogApplies } = await import('./driveLog');
    const events: string[] = [];
    await queueLogApplies([
      { hostId: 'h1', sandboxId: 's1', payload: { mountId: 'm1' } },
      { hostId: 'h1', sandboxId: 's2', payload: { mountId: 'm2' } },
    ], {
      enqueue: async (c) => { if (c.payload.mountId === 'm2') await Bun.sleep(30); events.push(`in ${c.payload.mountId}`); },
      wake: (h) => events.push(`wake ${h}`),
    });
    expect(events).toEqual(['in m1', 'wake h1', 'in m2', 'wake h1']);
  });

  test('at most LOG_APPLY_ENQUEUE_PARALLEL commands are queued at once, and every one is', async () => {
    const { queueLogApplies, LOG_APPLY_ENQUEUE_PARALLEL } = await import('./driveLog');
    let live = 0, peak = 0;
    const done: string[] = [];
    const cmds = Array.from({ length: 20 }, (_, i) => ({ hostId: `h${i % 3}`, sandboxId: null, payload: { mountId: `m${i}` } }));
    await queueLogApplies(cmds, {
      enqueue: async (c) => { live++; peak = Math.max(peak, live); await Bun.sleep(5); live--; done.push(c.payload.mountId as string); },
      wake: () => {},
    });
    expect(peak).toBe(LOG_APPLY_ENQUEUE_PARALLEL);
    expect(done.sort()).toEqual(cmds.map((c) => c.payload.mountId).sort());
  });
});
