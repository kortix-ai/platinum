// A listing entry passes through what the host's gateway sends for a mount:
// the permission bits, owner and symlink target. Older hosts send none, and
// the entry keeps its base shape.
import { expect, test } from 'bun:test';
import { listEntryOut } from './listEntry';

test('a listing entry carries mode, owner and symlink target when the host sends them', () => {
  expect(listEntryOut({ path: '/bin/run', type: 'file', size: 7, mtime: 5, mode: 0o755, uid: 1000, gid: 1001 }))
    .toEqual({ path: '/bin/run', type: 'file', size: 7, mtime: 5, mode: 0o755, uid: 1000, gid: 1001 });
  expect(listEntryOut({ path: '/cur', type: 'symlink', size: 7, mtime: 5, mode: 0o777, uid: 0, gid: 0, symlinkTarget: 'bin/run' }))
    .toEqual({ path: '/cur', type: 'symlink', size: 7, mtime: 5, mode: 0o777, uid: 0, gid: 0, symlink_target: 'bin/run' });
});

test('an entry from an older host keeps the base shape', () => {
  expect(listEntryOut({ path: '/a', type: 'dir', size: 0, mtime: 1 })).toEqual({ path: '/a', type: 'dir', size: 0, mtime: 1 });
});
