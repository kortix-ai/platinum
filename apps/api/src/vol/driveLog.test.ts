import { describe, expect, test } from 'bun:test';
import { planAppend, validLogPath, type DriveLogEntryIn, type PathState } from './driveLog';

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
});
