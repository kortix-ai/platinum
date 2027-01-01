// The CP's share of a volume diff: the cursor that pins both commits, and the
// mapping of the gateway's camelCase change rows onto the public shape. The
// comparison itself is volgw's (hosts/host-agent/internal/volgw/diff_test.go).
import { describe, expect, test } from 'bun:test';
import { pinDiffCursor, unpinDiffCursor } from './validate';
import { diffChangeOut } from './files';
import { newCommitId } from './paths';

describe('diff cursor', () => {
  const A = newCommitId(), B = newCommitId();
  test('round-trips both commits and the gateway cursor, colons and dots included', () => {
    expect(pinDiffCursor(A, B, null)).toBeNull();
    const cur = pinDiffCursor(A, B, '/a.b/c:d..e')!;
    expect(unpinDiffCursor(cur)).toEqual({ from: A, to: B, cursor: '/a.b/c:d..e' });
  });
  test('no cursor is no pin; anything this API did not return is refused', () => {
    expect(unpinDiffCursor(undefined)).toBeNull();
    expect(unpinDiffCursor('')).toBeNull();
    for (const bad of ['garbage', `${A}:/x`, `${A}..nope:/x`, `${A}..${B}:x`, `${A}..${B}`]) {
      expect(() => unpinDiffCursor(bad)).toThrow('cursor is not one this API returned');
    }
  });
});

describe('diff change mapping', () => {
  test('a rename keeps both paths and both sides', () => {
    expect(diffChangeOut({
      status: 'renamed', path: '/new/a', oldPath: '/old/a', type: 'file',
      before: { type: 'file', size: 3, mode: 420, mtime: 10 }, after: { type: 'file', size: '4', mode: 384, mtime: 11 },
    })).toEqual({
      status: 'renamed', path: '/new/a', old_path: '/old/a', type: 'file',
      before: { type: 'file', size: 3, mode: 420, mtime: 10 }, after: { type: 'file', size: 4, mode: 384, mtime: 11 },
    });
  });
  test('an add has no before and a delete no after; a missing old path is null', () => {
    expect(diffChangeOut({ status: 'added', path: '/x', type: 'dir', before: null, after: { type: 'dir', size: 0, mode: 493, mtime: 1 } }))
      .toEqual({ status: 'added', path: '/x', old_path: null, type: 'dir', before: null, after: { type: 'dir', size: 0, mode: 493, mtime: 1 } });
    expect(diffChangeOut({ status: 'deleted', path: '/y', type: 'symlink', before: { type: 'symlink', size: 5, mode: 511, mtime: 2 } }))
      .toEqual({ status: 'deleted', path: '/y', old_path: null, type: 'symlink', before: { type: 'symlink', size: 5, mode: 511, mtime: 2 }, after: null });
  });
});
