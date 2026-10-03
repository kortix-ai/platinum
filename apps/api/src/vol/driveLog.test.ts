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

  test('paths must be relative and clean', () => {
    expect(validLogPath('a/b.txt')).toBe(true);
    for (const p of ['', '/a', 'a/../b', '../a', 'a//b', './a', 'a/', 'a\0b']) expect(validLogPath(p)).toBe(false);
  });
});
