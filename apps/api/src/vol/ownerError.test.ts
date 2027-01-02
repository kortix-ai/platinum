import { describe, expect, test } from 'bun:test';
import { mountOwnerError, ownerError } from './ownerError';
import { rootDiskWarning } from './rootDisk';

// A failure in a host's own words.
const RAW = 'commit_failed: upload part 3 of 9: hostword: connection refused';
const NO_HOST_WORDS = /hostword|part 3 of 9/;

describe('ownerError', () => {
  test('nothing failed: null', () => {
    for (const none of [null, undefined, '', '  \n']) expect(ownerError(none)).toBeNull();
  });

  test('a failure that is not on the list goes out as a sentence with its code', () => {
    expect(ownerError(RAW)).toBe('commit_failed: the last operation on this mount did not complete on its host');
    expect(ownerError(RAW.slice('commit_failed: '.length))).toBe('the last operation on this mount did not complete on its host');
    expect(ownerError('unavailable: x', 'it failed')).toBe('unavailable: it failed');
    // What looks like a code only by its place is not one.
    expect(ownerError('open: /var/lib/x: no such file')).toBe('the last operation on this mount did not complete on its host');
  });

  test('a coded failure the owner can act on says what to do, without the words around it', () => {
    for (const [raw, says] of [
      [`tree_too_large: degraded: the folder tree is too large to save (delete files to recover): 2100000 entries; ${RAW}`, /^tree_too_large: .*delete files to recover/],
      [`volume_busy: umount /mnt/x: target is busy; ${RAW}`, /^volume_busy: there are open files/],
      [`sync: guest_stat_too_old: ${RAW}`, /^guest_stat_too_old: .*install coreutils/],
      [`host_disk_full: write /srv/x/y.img: ${RAW}`, /^host_disk_full: /],
      [`the guest filesystem could not be frozen: ${RAW}`, /^commit_failed: the guest filesystem could not be frozen/],
      [`generation 4 was fenced; ${RAW}`, /^mount_fenced: /],
    ] as const) {
      const got = ownerError(raw)!;
      expect(got).toMatch(says);
      expect(got).not.toMatch(NO_HOST_WORDS);
    }
  });

  test('the guest names the path it cannot mount at: that goes out, on one line and not long', () => {
    expect(ownerError('mount_path_in_use: /data is not empty')).toBe('mount_path_in_use: /data is not empty');
    expect(ownerError('volume.mount: mount_path_not_directory: /da\u202eta\n\u001b[31mis a file')).toBe('mount_path_not_directory: /da ta [31mis a file');
    expect(ownerError(`mount_path_invalid: ${'x'.repeat(5000)}`)!.length).toBeLessThan(330);
  });

  test("the control plane's own texts stay as they are", () => {
    for (const own of [
      'its host stopped answering while it held this mount', 'volume vol_1 no longer exists', 'final commit failed',
    ]) expect(ownerError(own)).toBe(own);
  });

  test('a message that went through already comes back as it is', () => {
    for (const raw of [
      RAW, 'x', 'tree_too_large: y', 'host_disk_full', 'scratch image over budget: 9 > 8', 'volume_busy: z', 'read_only_mount', 'guest_stat_too_old: z',
      'guest_writing_hard: z', 'could not be frozen', 'guest_busy: z', 'template_lacks_volume_support', 'volume_not_found: z', 'mount_fenced', 'generation_gone',
      'mount_gone', 'the host restarted; uncommitted data is gone', 'io error; uncommitted data is gone', 'final commit failed; retrying: z', 'quota_exceeded: z',
      'volume gateway unreachable: z', 'mount_path_in_use: /data', `deriving the sub_path image failed: ${RAW}`, 'deriving the sub_path image failed: ',
    ]) {
      const once = ownerError(raw)!;
      expect(once).not.toMatch(NO_HOST_WORDS);
      expect(ownerError(once)).toBe(once);
    }
  });
});

describe('mountOwnerError', () => {
  test("a held mount's text goes out where only the control plane gives its code", () => {
    const error = 'data is not a tag or commit of volume work';
    expect(mountOwnerError({ error, errorCode: 'ref_not_found' })).toBe(error);
    expect(mountOwnerError({ error: RAW, errorCode: 'attach_failed' })).toBe('commit_failed: the host could not attach the mount');
    expect(mountOwnerError({ error: `volume gateway unreachable: ${RAW}`, errorCode: 'gateway_unavailable' })).toBe('the storage of the volume did not answer; it is tried again');
    expect(mountOwnerError({ error: `deriving the sub_path image failed: ${RAW}`, errorCode: 'sub_path_derive_failed' })).toBe(
      'deriving the sub_path image failed: commit_failed: the host could not do it');
    expect(mountOwnerError({ error: null, errorCode: 'attach_failed' })).toBeNull();
  });
});

test("a root disk's warning keeps its code and its advice, in our words", () => {
  const disk = { state: 'mounted', lastCommitAt: null, dirtyBytes: 0 };
  const w = rootDiskWarning({ ...disk, error: RAW })!;
  expect(w.code).toBe('commit_failed');
  expect(w.message).toContain('saving retries by itself');
  expect(JSON.stringify(w)).not.toMatch(NO_HOST_WORDS);
  const frozen = rootDiskWarning({ ...disk, error: `an earlier thaw of this volume may still be queued in the guest: ${RAW}` })!;
  expect(frozen.message).toContain('the box is not answering');
  expect(JSON.stringify(frozen)).not.toMatch(NO_HOST_WORDS);
});
