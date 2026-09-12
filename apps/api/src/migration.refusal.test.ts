// A migration that cannot possibly succeed must fail INSTANTLY and say why.
//
// Prod, 2026-08-04: five sandbox.transfer commands failed with
//   "cross-host rsync unavailable on this fleet (ssh 51.158.248.124:
//    exit status 1: pt-host-migrate: rsync only)"
// Each one had already been dispatched to a host, sat on a 10-minute deadline,
// and then paged — for a request the CP had enough information to refuse before
// it started. S3 CAS is the only cross-host transport here; the rsync fallback
// needs host→host ssh, which this fleet does not permit.
//
// The refusal has to distinguish two cases that look identical in a log but have
// opposite operator actions:
//   - the snapshot has not UPLOADED yet (asynchronous; ~34s on prod) → retry
//   - the sandbox never had one (warm-fork / disk-only) → archive it instead

import { test, expect, describe } from 'bun:test';
import { crossHostTransferRefusal, hasCompleteImmutableResumeRefs } from './migration';

const base = { sameBox: false, haveRootfsKey: true, haveMemKey: true, refsFresh: true, sandboxId: 'sbx_test' };
const generation = '1786663000123-0123456789abcdef0123456789abcdef';
const generationPrefix = `snapshots/vms/sbx_test/generations/${generation}`;
const immutableRefs = {
  snapRefsRootfsKey: `${generationPrefix}/rootfs.manifest`, snapRefsRootfsSize: 8 * 1024 ** 3,
  snapRefsMemKey: `${generationPrefix}/memory.manifest`, snapRefsMemSize: 4 * 1024 ** 3,
  snapRefsSidecarKey: `${generationPrefix}/sidecar.tar`, snapRefsSidecarSize: 4096,
  snapRefsBucket: 'platinum-test',
  snapRefsDescriptorKey: `${generationPrefix}/resume-v2.json`,
  snapRefsDescriptorEtag: 'descriptor-etag', snapRefsGeneration: generation,
};

describe('immutable cross-host S3 eligibility', () => {
  test('accepts only a complete bounded generation', () => {
    expect(hasCompleteImmutableResumeRefs(immutableRefs)).toBe(true);
  });

  test.each([
    ['legacy descriptor-less', { snapRefsDescriptorKey: null, snapRefsDescriptorEtag: null, snapRefsGeneration: null }],
    ['missing sidecar', { snapRefsSidecarKey: null }],
    ['missing bucket', { snapRefsBucket: null }],
    ['zero memory size', { snapRefsMemSize: 0 }],
    ['oversized rootfs', { snapRefsRootfsSize: 256 * 1024 ** 3 + 1 }],
    ['wrong generation path', { snapRefsMemKey: 'snapshots/vms/sbx_test/generations/other/memory.manifest' }],
  ])('rejects %s', (_name, mutation) => {
    expect(hasCompleteImmutableResumeRefs({ ...immutableRefs, ...mutation })).toBe(false);
  });
});

describe('allows what can actually work', () => {
  test('a complete, fresh snapshot migrates', () => {
    expect(crossHostTransferRefusal(base)).toBeNull();
  });

  test('a SAME-BOX move needs no snapshot at all', () => {
    // A same-box relocation passes targetHost:'' and never ssh's anywhere, so
    // the transport that is missing cross-host is not involved. Refusing these
    // would break local moves that work fine today.
    expect(crossHostTransferRefusal({
      ...base, sameBox: true, haveRootfsKey: false, haveMemKey: false, refsFresh: false,
    })).toBeNull();
  });
});

describe('refuses what provably cannot', () => {
  test('no rootfs key', () => {
    const r = crossHostTransferRefusal({ ...base, haveRootfsKey: false });
    expect(r).toContain('rootfs_key=MISSING');
    expect(r).toContain('cannot move between hosts');
  });

  test('no memory key', () => {
    expect(crossHostTransferRefusal({ ...base, haveMemKey: false })).toContain('mem_key=MISSING');
  });

  test('a STALE snapshot is refused even though both keys are set', () => {
    // The subtle one. Both keys present, so a naive check passes — but the
    // snapshot predates the last stop, meaning it holds the WRONG bytes.
    // Shipping it would silently resurrect an older version of the user's
    // sandbox on the new host, which is worse than refusing.
    const r = crossHostTransferRefusal({ ...base, refsFresh: false });
    expect(r).toContain('STALE');
  });

  test('names both remedies, because which applies depends on the sandbox', () => {
    const r = crossHostTransferRefusal({ ...base, haveRootfsKey: false, haveMemKey: false })!;
    expect(r).toContain('retry once snap_refs_uploaded_at is set');   // async upload still in flight
    expect(r).toContain('archive it to S3');                          // disk-only VM, never gets one
  });

  test('identifies the sandbox — an operator reading the page needs the id', () => {
    expect(crossHostTransferRefusal({ ...base, sandboxId: 'sbx_01KYDE48', haveMemKey: false }))
      .toContain('sbx_01KYDE48');
  });
});

describe('the exact production cases', () => {
  test('the two immovable kortix sandboxes are refused, not dispatched', () => {
    // sbx_01KYDE48PWGGSCMNZBGYPA5KX8 and sbx_01KZ1BZA3H3A0VXKE5ACT33VVQ: both
    // stopped, both with NULL rootfs and mem keys. Before this guard each
    // migrate attempt burned 10 minutes and paged.
    for (const id of ['sbx_01KYDE48PWGGSCMNZBGYPA5KX8', 'sbx_01KZ1BZA3H3A0VXKE5ACT33VVQ']) {
      const r = crossHostTransferRefusal({ ...base, sandboxId: id, haveRootfsKey: false, haveMemKey: false });
      expect(r).not.toBeNull();
      expect(r).toContain(id);
    }
  });

  test('a sandbox caught mid-upload is refused now and succeeds later', () => {
    // The race my own e2e hit: 'stopped' had landed but the snapshot was still
    // uploading. Refused at t=0…
    expect(crossHostTransferRefusal({ ...base, haveRootfsKey: false, haveMemKey: false })).not.toBeNull();
    // …and allowed ~34s later once the refs appeared, with no code change and
    // no operator action. This is why the guard must not be sticky.
    expect(crossHostTransferRefusal(base)).toBeNull();
  });
});
