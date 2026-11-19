// UNARCHIVE MUST NOT HAND A HOST REFS THE MIGRATE GATE WOULD HAVE REFUSED.
//
// An archive tarball is the ONLY copy of an archived sandbox — prod/archives
// has no lifecycle rule and the bucket was never versioned — so once the
// reaper is enabled, "the agent can rebuild from refs" is the claim that
// decides whether a sandbox survives. snapRefsPayloadFor is where that claim
// is made, and it must make it on BOTH conditions migrate uses:
//
//   complete : every key under ONE generation, descriptor + etag, bounded
//              sizes. An incomplete set lets a host mix rootfs, RAM and
//              sidecar from different pauses — the race the descriptor closes.
//   current  : these refs describe THIS stop. A stale set resumes the previous
//              generation, a silent rollback to before the last stop.
//
// Measured on prod 2026-09-25 across the 34,689 archived sandboxes that still
// hold a tarball: 29,248 pass both, 1,236 are pre-v2, 31 are stale and 4,174
// have no refs at all. Every one of those 5,441 must keep its tarball.
import { test, expect } from 'bun:test';
import {
  hasCompleteImmutableResumeRefs, hasDiskOnlyImmutableResumeRefs, hasRestorableImmutableResumeRefs,
  snapRefsPayloadFor, unarchivePayloadFor, unarchiveSnapRefsPayloadFor,
} from './migration';

// Shaped on a real prod row (sbx_01M0TEB7AD8751QMA3GEKHGMZ2).
const GEN = '1787820241108-fee979a0ec086f28b7567a2f42533f7e';
const base = `prod/vms/sbx_01M0TEB7AD8751QMA3GEKHGMZ2/generations/${GEN}`;
const good = () => ({
  snapRefsRootfsKey: `${base}/rootfs.manifest`, snapRefsRootfsSize: 24 * 1024 ** 3,
  snapRefsMemKey: `${base}/memory.manifest`, snapRefsMemSize: 4 * 1024 ** 3,
  snapRefsSidecarKey: `${base}/sidecar.tar`, snapRefsSidecarSize: 83 * 1024,
  snapRefsBucket: 'platinum-production',
  snapRefsDescriptorKey: `${base}/resume-v2.json`,
  snapRefsDescriptorEtag: '"abc123"', snapRefsGeneration: GEN,
  snapRefsUploadedAt: new Date('2026-09-20T10:00:00Z'),
  stoppedAt: new Date('2026-09-20T09:00:00Z'),
  snapRefsCaptureToken: null, snapCaptureToken: null,
});

test('a complete, current set is handed over — with the keys the agent reads', () => {
  const p = snapRefsPayloadFor(good())!;
  expect(p).not.toBeNull();
  // Field names are the wire contract with SnapRefs in snapshot_s3.go. Renaming
  // one here without renaming it there yields a silently EMPTY ref on the host,
  // which falls back to the tarball today and fails outright once it is reaped.
  expect(Object.keys(p).sort()).toEqual([
    'captureToken', 'descriptorETag', 'descriptorKey', 'generation',
    'memManifestKey', 'memSizeBytes', 'rootfsManifestKey', 'rootfsSizeBytes',
    's3Bucket', 'sidecarS3Key', 'sidecarSizeBytes',
  ]);
  expect(p.rootfsManifestKey).toBe(`${base}/rootfs.manifest`);
  expect(p.generation).toBe(GEN);
  expect(p.sidecarSizeBytes).toBe(83 * 1024);
});

test('STALE refs are refused — resuming them is a rollback to before the last stop', () => {
  // Uploaded BEFORE the stop it claims to describe.
  expect(snapRefsPayloadFor({ ...good(), snapRefsUploadedAt: new Date('2026-09-20T08:00:00Z') })).toBeNull();
});

test('a matching capture token rescues a row the time predicate would void', () => {
  // The reconciler restamps stopped_at when it converges a start that never
  // ran; on time alone that voids a perfectly good snapshot.
  expect(snapRefsPayloadFor({
    ...good(),
    snapRefsUploadedAt: new Date('2026-09-20T08:00:00Z'),
    snapRefsCaptureToken: 'tok-1', snapCaptureToken: 'tok-1',
  })).not.toBeNull();
});

test('INCOMPLETE refs are refused, one missing piece at a time', () => {
  expect(snapRefsPayloadFor({ ...good(), snapRefsGeneration: 'not-a-generation' })).toBeNull();
  expect(snapRefsPayloadFor({ ...good(), snapRefsDescriptorEtag: null })).toBeNull();
  expect(snapRefsPayloadFor({ ...good(), snapRefsBucket: null })).toBeNull();
  expect(snapRefsPayloadFor({ ...good(), snapRefsSidecarSize: 0 })).toBeNull();
  expect(snapRefsPayloadFor({ ...good(), snapRefsMemKey: null })).toBeNull();
});

test('THE MIXING RACE: a key from ANOTHER generation is refused', () => {
  // The exact shape the immutable descriptor exists to prevent — a rootfs from
  // one pause beside RAM from another. Both keys are individually well-formed.
  const other = '1787820241109-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  expect(snapRefsPayloadFor({
    ...good(),
    snapRefsMemKey: `prod/vms/sbx_01M0TEB7AD8751QMA3GEKHGMZ2/generations/${other}/memory.manifest`,
  })).toBeNull();
});

test('a row with no refs at all is refused rather than throwing', () => {
  // 4,174 archived sandboxes on prod look like this. They keep their tarball.
  expect(snapRefsPayloadFor({
    snapRefsRootfsKey: null, snapRefsMemKey: null, snapRefsSidecarKey: null,
    snapRefsBucket: null, snapRefsDescriptorKey: null, snapRefsDescriptorEtag: null,
    snapRefsGeneration: null, snapRefsUploadedAt: null, stoppedAt: null,
  })).toBeNull();
});

// ── DISK-ONLY: an archive whose memory image archiveMemoryDrop.ts dropped ──────
//
// The unarchive of such a row hands the host rootfs-only refs, marked, and the
// host cold-boots the disk (host-agent unarchive_disk_only.go). Only the
// unarchive may: a start, migrate or relocation needs RAM and keeps asking
// snapRefsPayloadFor, which must keep refusing the shape.
const diskOnly = () => ({ ...good(), snapRefsMemKey: null, snapRefsMemSize: null, snapRefsMemDroppedGen: GEN });

test('a disk-only row unarchives with rootfs-only refs, marked, and nothing for RAM', () => {
  const p = unarchiveSnapRefsPayloadFor(diskOnly())!;
  expect(p).not.toBeNull();
  // The wire contract with SnapRefs (snapshot_s3.go): no memory fields at all,
  // and diskOnly, which the host requires before it restores without RAM.
  expect(Object.keys(p).sort()).toEqual([
    'captureToken', 'descriptorETag', 'descriptorKey', 'diskOnly', 'generation',
    'rootfsManifestKey', 'rootfsSizeBytes', 's3Bucket', 'sidecarS3Key', 'sidecarSizeBytes',
  ]);
  expect(p.diskOnly).toBe(true);
  expect(p.rootfsManifestKey).toBe(`${base}/rootfs.manifest`);
  expect(hasDiskOnlyImmutableResumeRefs(diskOnly())).toBe(true);
  expect(hasRestorableImmutableResumeRefs(diskOnly())).toBe(true);
});

test('the disk-only shape is never a memory resume', () => {
  expect(hasCompleteImmutableResumeRefs(diskOnly())).toBe(false);
  expect(snapRefsPayloadFor(diskOnly())).toBeNull();
});

test('a complete row still unarchives as a memory resume, marker or not', () => {
  expect(unarchiveSnapRefsPayloadFor(good())).toEqual(snapRefsPayloadFor(good()));
  expect(unarchiveSnapRefsPayloadFor({ ...good(), snapRefsMemDroppedGen: GEN })).toEqual(snapRefsPayloadFor(good()));
  expect(hasDiskOnlyImmutableResumeRefs({ ...good(), snapRefsMemDroppedGen: GEN })).toBe(false);
});

test('a memory key that is merely MISSING is not disk-only: no refs, the tarball decides', () => {
  expect(unarchiveSnapRefsPayloadFor({ ...good(), snapRefsMemKey: null, snapRefsMemSize: null })).toBeNull();
  // ...nor a marker from another generation (a later stop voided it).
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsMemDroppedGen: '1787820241109-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })).toBeNull();
  // ...nor a memory size left behind.
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsMemSize: 4 * 1024 ** 3 })).toBeNull();
});

test('a disk-only row is held to the same envelope and freshness', () => {
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsUploadedAt: new Date('2026-09-20T08:00:00Z') })).toBeNull();
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsDescriptorEtag: null })).toBeNull();
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsSidecarSize: 0 })).toBeNull();
  expect(unarchiveSnapRefsPayloadFor({ ...diskOnly(), snapRefsBucket: null })).toBeNull();
  expect(unarchiveSnapRefsPayloadFor({
    ...diskOnly(), snapRefsRootfsKey: `prod/vms/sbx_01M0TEB7AD8751QMA3GEKHGMZ2/generations/1787820241109-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/rootfs.manifest`,
  })).toBeNull();
});

test('the unarchive payload carries the shape only for a disk-only restore', () => {
  const row = { ...diskOnly(), archiveS3Key: null, cpu: 2, ramMb: 1024, vsockCid: 4321 };
  const p = unarchivePayloadFor('sbx_x', row);
  expect(p).toMatchObject({ sandboxId: 'sbx_x', cpu: 2, ramMb: 1024, vsockCid: 4321 });
  expect((p.snapRefs as any).diskOnly).toBe(true);
  expect(p.s3Key).toBeUndefined();
  const full = unarchivePayloadFor('sbx_x', { ...good(), archiveS3Key: 'prod/archives/sbx_x.tar.zst', cpu: 2, ramMb: 1024, vsockCid: 4321 });
  expect(full).toEqual({ sandboxId: 'sbx_x', s3Key: 'prod/archives/sbx_x.tar.zst', snapRefs: snapRefsPayloadFor(good()) });
});
