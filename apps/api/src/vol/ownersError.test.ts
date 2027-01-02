import { expect, test } from 'bun:test';
import { ownersMergeError, ownersMountError } from './ownersError';

const SHA = '3f'.repeat(32);
const STORE = `chunked blocks: put pack ${SHA}: Put "https://store.example/bucket/volumes/vol_1/packs/${SHA}": dial tcp 192.0.2.7:443: connect: connection refused`;
const TREE = 'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover)';
const DISK_FULL = "host_disk_full: degraded: the host disk can not hold the next epoch's files with its reserve left free; changes since the last commit are not saved until space is freed on the host";
const UNSAVED = "the last save has not reached the volume yet; it is tried again by itself, and the writes are kept on the sandbox's host";
const NOT_DONE = "the last mount, save or pull did not complete on the sandbox's host";

// What a host reports, and what its owner reads; no third entry: the same.
const CASES: Record<string, [state: string, error: string, shown?: string][]> = {
  'a save that failed says so in plain words': [
    ['unflushed', `final commit failed; retrying: commit_failed: ${STORE}`, UNSAVED],
    ['unflushed', 'final commit failed; retrying: Post "http://vold/v1/mounts/vm_1/commit": EOF', UNSAVED],
    ['unflushed', 'status=503 body={"code":"unavailable"}', UNSAVED],
    ['unflushed', 'vold: commit still running after 1m0s', UNSAVED],
    ['mounted', `commit_failed: ${STORE}`, UNSAVED],
  ],
  'a reason the owner can use stays, without what follows it': [
    ['unflushed', `${TREE}: 2100000 entries > 2000000`],
    ['unflushed', `${TREE}: ${STORE}`, `${TREE}: chunked blocks`],
    ['mounted', `${DISK_FULL}: open /var/platinum/data/vol/mounts/vm_1/g1/epoch-3.ovl: no space left on device`, DISK_FULL],
    ['unflushed', 'commit_failed: the guest filesystem could not be frozen: dial unix /var/platinum/data/vms/sbx_1/vsock.sock: connect: connection refused',
      'commit_failed: the guest filesystem could not be frozen'],
    ['unflushed', "guest_writing_hard: the guest's own sync timed out (it writes faster than its device takes it), so the volume is not frozen for this sync: deadline"],
    ['unflushed', "the sandbox's VM has not ended yet; its volumes close once it has"],
    ['failed', 'volume_not_found: volume vol_1 was deleted; 1 queued side commit(s) of mount vm_1 generation 2 are dropped: status=404 body={"code":"volume_not_found"}',
      'volume_not_found: volume vol_1 was deleted; 1 queued side commit(s) of mount vm_1 generation 2 are dropped'],
  ],
  'any other error changes only where it names the internals of the host': [
    ['failed', 'device open failed: get bucket/volumes/vol_1/recipes/7: status 503', NOT_DONE],
    ['failed', 'device open failed: no answer from https://store.example', NOT_DONE],
    ['failed', 'device open failed: dial tcp 192.0.2.7:443: i/o timeout', NOT_DONE],
    ['failed', 'guest mount failed: mount: /home/user/data: not a directory'],
    ['mounted', 'volume_busy: there are open files preventing the operation'],
    ['lost', 'the host was lost; its unsaved writes are gone'],
  ],
};
for (const [what, cases] of Object.entries(CASES)) {
  test(what, () => {
    for (const [state, error, shown] of cases) expect(ownersMountError({ state, error }), `${state}: ${error}`).toBe(shown ?? error);
  });
}

test('no error is no error', () => {
  for (const error of [null, '', '  ']) expect(ownersMountError({ state: 'unflushed', error })).toBeNull();
  expect(ownersMergeError(null)).toBeNull();
});

test('a merge job too', () => {
  expect(ownersMergeError(`merge: get bucket/volumes/vol_1/commits/vc_1/index.bin: status 503`)).toBe('the merge did not complete on its host');
  expect(ownersMergeError('volimg: scratch image over budget')).toBe('volimg: scratch image over budget');
});
