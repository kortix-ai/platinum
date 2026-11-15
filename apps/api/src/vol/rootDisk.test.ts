import { describe, expect, test } from 'bun:test';
import { humanBytes, rootDiskView, rootDiskWarning, THAW_NOISE_BYTES, unsavedAgeS, unsavedAgeWarning, unsavedBytes } from './rootDisk';

const TREE = 'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover): 2100000 entries > 2000000';
const base = { id: 'vm_1', volumeId: 'vol_1', state: 'mounted', lastCommitAt: '2026-10-27T00:43:12.000Z', dirtyBytes: 14_600_000_000, error: null as string | null };

describe('rootDiskWarning', () => {
  test('a healthy mounted root disk has no warning', () => {
    expect(rootDiskWarning(base)).toBeNull();
    expect(rootDiskWarning({ ...base, error: '   ' })).toBeNull();
  });

  test('tree_too_large while mounted leads with the consequence and says how to recover', () => {
    const w = rootDiskWarning({ ...base, error: TREE })!;
    expect(w.code).toBe('tree_too_large');
    expect(w.message).toBe(
      "This box's disk is not being saved: the folder tree is too large to save; changes since 2026-10-27 00:43 UTC (14.6 GB) are not saved — delete files (node_modules, caches, docker data) or move them to a scratch path to recover.",
    );
    expect(w.detail).toBe(TREE);
  });

  test('fast_commits_lost names the save that lost the last fsynced changes, not a disk that is not saving', () => {
    const err = 'fast_commits_lost: degraded: commit vc_1 was saved without pausing the guest, and the changes it fsynced in the last seconds before it are missing from it';
    const w = rootDiskWarning({ ...base, error: err })!;
    expect(w.code).toBe('fast_commits_lost');
    expect(w.message).not.toContain('not being saved');
    expect(w.message).toContain('missing the changes fsynced');
    expect(w.detail).toBe(err);
  });

  test('an error without a leading code is commit_failed, with the reason clause from the error', () => {
    const w = rootDiskWarning({ ...base, error: 'S3 PUT failed: 503 slow down; retrying' })!;
    expect(w.code).toBe('commit_failed');
    expect(w.message).toStartWith("This box's disk is not being saved: S3 PUT failed: 503 slow down; changes since");
    // Never "do not stop the box": a stop keeps the unsaved writes (2026-11-04).
    expect(w.message).toContain('stopping or restarting the box is safe');
    expect(w.message).not.toContain('do not stop');
  });

  test('a guest that writes faster than its disk is saved is not called unresponsive (#2615)', () => {
    for (const error of [
      "commit_failed: the guest filesystem could not be frozen: the guest's own sync timed out (it writes faster than its device takes it): deadline",
      "guest_writing_hard: the guest's own sync timed out (it writes faster than its device takes it), so the volume is not frozen for this sync: deadline",
    ]) {
      const w = rootDiskWarning({ ...base, error })!;
      expect(w.message).toContain('saving catches up by itself');
      expect(w.message).not.toContain('not answering');
    }
  });

  test('a guest that cannot be frozen says the box is not answering and names the fix', () => {
    for (const error of ['the guest could not be frozen: vsock i/o timeout', 'an earlier thaw of this volume may still be queued in the guest: timeout']) {
      const w = rootDiskWarning({ ...base, error })!;
      expect(w.code).toBe('commit_failed');
      expect(w.message).toContain('the box is not answering');
      expect(w.message).toContain('ptxp restart');
      expect(w.message).not.toContain('do not stop');
    }
  });

  test('an unknown leading code is kept and its reason taken from the error', () => {
    const w = rootDiskWarning({ ...base, error: 'quota_exceeded: degraded: the volume is full' })!;
    expect(w.code).toBe('quota_exceeded');
    expect(w.message).toStartWith("This box's disk is not being saved: the volume is full; ");
  });

  test('errors count in pending, pulling and unflushed too', () => {
    for (const state of ['pending', 'pulling', 'unflushed']) {
      expect(rootDiskWarning({ ...base, state, error: TREE })?.code).toBe('tree_too_large');
    }
  });

  test('an error on a parked, unmounting or lost row is history, not a warning', () => {
    for (const state of ['parked', 'unmounting', 'lost', 'failed', 'unmounted']) {
      expect(rootDiskWarning({ ...base, state, error: TREE })).toBeNull();
    }
  });

  test('unflushed with no error is its own warning', () => {
    const w = rootDiskWarning({ ...base, state: 'unflushed' })!;
    expect(w.code).toBe('unflushed');
    expect(w.message).toContain('have not reached storage yet');
    expect(w.detail).toBeNull();
  });

  test('never saved and nothing dirty still reads well', () => {
    const w = rootDiskWarning({ ...base, lastCommitAt: null, dirtyBytes: 0, error: TREE })!;
    expect(w.message).toContain('changes since the last save are not saved');
    expect(w.message).not.toContain('(0');
  });
});

describe('rootDiskView', () => {
  test('carries the row as the stable snake_case contract', () => {
    expect(rootDiskView({ ...base, lastCommitAt: new Date('2026-10-27T00:43:12Z'), dirtyBytes: '42000' as any })).toEqual({
      volume_id: 'vol_1', mount_id: 'vm_1', state: 'mounted',
      saved_at: '2026-10-27T00:43:12.000Z', unsaved_bytes: 42000, warning: null,
    });
  });
});

describe('humanBytes', () => {
  test('decimal units', () => {
    expect(humanBytes(0)).toBe('0 B');
    expect(humanBytes(999)).toBe('999 B');
    expect(humanBytes(312_000_000)).toBe('312 MB');
    expect(humanBytes(14_600_000_000)).toBe('14.6 GB');
  });
});

// ptxp-v2 P1, the work RPO (flags.vol_rpo_enabled): the oldest unsaved write's
// age, and a warning past the limit that never hides a save failure.
describe('root_disk RPO half', () => {
  const now = Date.parse('2026-10-27T12:00:00Z');
  const base = { id: 'vm_1', volumeId: 'vol_1', state: 'mounted', lastCommitAt: '2026-10-27T11:59:50Z', dirtyBytes: 4096, error: null };

  test('absent when the RPO is off for the org', () => {
    const v = rootDiskView({ ...base, unsavedSince: '2026-10-27T11:50:00Z' });
    expect('unsaved_age_s' in v).toBe(false);
    expect(v.warning).toBe(null);
  });

  test('0 when every write is saved, the age otherwise', () => {
    expect(rootDiskView({ ...base, unsavedSince: null }, { warnS: 60, now }).unsaved_age_s).toBe(0);
    expect(rootDiskView({ ...base, unsavedSince: '2026-10-27T11:59:15Z' }, { warnS: 60, now }).unsaved_age_s).toBe(45);
    expect(unsavedAgeS({ state: 'parked', unsavedSince: null }, now)).toBe(null);
  });

  test('warns past the limit, says when writes are slowed', () => {
    const v = rootDiskView({ ...base, unsavedSince: '2026-10-27T11:55:00Z', backpressure: true }, { warnS: 60, now });
    expect(v.unsaved_age_s).toBe(300);
    expect(v.backpressure).toBe(true);
    expect(v.warning?.code).toBe('unsaved_age');
    expect(v.warning?.message).toContain('5 min ago');
    expect(v.warning?.message).toContain('slowed');
    expect(unsavedAgeWarning(59, 60, false)).toBe(null);
  });

  test('a save failure keeps its own warning', () => {
    const v = rootDiskView({ ...base, error: 'tree_too_large: degraded: over 1 GiB of paths', unsavedSince: '2026-10-27T11:00:00Z' }, { warnS: 60, now });
    expect(v.warning?.code).toBe('tree_too_large');
    expect(v.unsaved_age_s).toBe(3600);
  });
});

describe('work_disk', () => {
  test('names the work volume in its warnings', () => {
    const v = rootDiskView({ id: 'vm_1', volumeId: 'vol_1', state: 'unflushed', lastCommitAt: null, dirtyBytes: 10, error: null }, null, 'work volume');
    expect(v.warning?.message).toContain("This box's work volume has not finished saving");
    const w = unsavedAgeWarning(120, 60, false, 'work volume');
    expect(w?.message).toContain("This box's work volume has changes from 2 min ago");
  });
});

// Every idle box reported 4096 unsaved bytes (the superblock a thaw rewrites,
// which no commit saves on its own), and the client read it as "saving is
// behind" (Development, 2026-10-28).
describe('unsaved bytes net of the thaw noise', () => {
  test('an idle disk reads 0, a real change reads as is', () => {
    expect(THAW_NOISE_BYTES).toBe(8192);
    for (const n of [0, 4096, 8192]) expect(unsavedBytes({ dirtyBytes: n })).toBe(0);
    expect(unsavedBytes({ dirtyBytes: 8193 })).toBe(8193);
    expect(unsavedBytes({ dirtyBytes: 14_600_000_000 })).toBe(14_600_000_000);
    expect(rootDiskView({ ...base, dirtyBytes: 4096 }).unsaved_bytes).toBe(0);
  });

  test('kept when the host says an unsaved write is waiting', () => {
    expect(unsavedBytes({ dirtyBytes: 4096, unsavedSince: '2026-10-27T11:59:00Z' })).toBe(4096);
  });

  test('a failing save still says how much is at stake', () => {
    const v = rootDiskView({ ...base, dirtyBytes: 4096, error: 'S3 PUT failed: 503' });
    expect(v.unsaved_bytes).toBe(0);
    expect(v.warning?.code).toBe('commit_failed');
  });
});

describe('unsaved age from a host that does not report it', () => {
  const now = Date.parse('2026-10-27T12:00:00Z');
  test('null on a host below vol_v 12, never a reassuring 0', () => {
    expect(unsavedAgeS({ state: 'mounted', unsavedSince: null, hostVolV: 11 }, now)).toBe(null);
    expect(unsavedAgeS({ state: 'mounted', unsavedSince: null, hostVolV: null }, now)).toBe(null);
    expect(unsavedAgeS({ state: 'mounted', unsavedSince: null, hostVolV: 12 }, now)).toBe(0);
    expect(unsavedAgeS({ state: 'mounted', unsavedSince: '2026-10-27T11:59:00Z', hostVolV: 12 }, now)).toBe(60);
    const v = rootDiskView({ ...base, hostVolV: 11, unsavedSince: null }, { warnS: 60, now });
    expect(v.unsaved_age_s).toBe(null);
    expect(v.warning).toBe(null);
  });
});
