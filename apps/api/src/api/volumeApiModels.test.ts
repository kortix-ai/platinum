import { expect, test } from 'bun:test';
import {
  publicSharedVolumeFileEntry,
  publicSharedVolumeFileStat,
  sharedVolumeDownloadHeaders,
  publicVolume,
  publicVolumeAttachment,
  publicVolumeSnapshot,
  volumeDurability,
} from './volumeApiModels';

test('Volume API models use canonical snake_case and never expose backing paths', () => {
  const body = publicVolume({
    id: 'vol_1', name: 'project-data', type: 'shared', sizeGb: 20, state: 'available',
    hostId: null, mountPath: '/mnt/project', activeAttachmentCount: 2,
    backingPath: '/var/platinum/data/volumes/secret.ext4', attachedTo: 'sbx_legacy',
    usageBytes: 42, objectCount: 3, usageUpdatedAt: new Date('2026-08-24T00:00:00Z'),
    createdAt: new Date('2026-08-23T00:00:00Z'), deletedAt: null,
    deletionStartedAt: new Date('2026-08-24T01:00:00Z'), deletionCompletedAt: null,
    deletionError: 'storage temporarily unavailable',
  });
  expect(body).toEqual({
    id: 'vol_1', name: 'project-data', type: 'shared', driver: 'object_fuse', size_gb: 20, state: 'available',
    // A row written before the `kind` column existed is the only kind of row
    // that is badged legacy, and it is derived from the driver, not guessed.
    kind: 'shared-object-legacy',
    placement: { pinned: false },
    // 20 GiB is 20 * 2^30 bytes. Never 20 * 10^9.
    capacity: { gib: 20, bytes: 21474836480 },
    consistency: {
      model: 'whole-object-replace',
      atomic_append: false,
      advisory_locks: false,
      // The shared export refuses a shared mapping and carries no xattrs.
      shared_mmap: false,
      extended_attributes: false,
      shared_file_writes: 'single-writer',
      attachment_model: 'single-writer',
      safe_pattern: 'write whole files; one read-write attachment at a time',
    },
    // Where an acknowledged write has actually landed. `replicated` is the
    // state 'unavailable', deliberately not 0 and deliberately not absent: an
    // omitted field reads as "fine" and a 0 reads as a counter that might move.
    durability: {
      class: 'remote-object-store',
      acknowledged_writes: 'accepted-by-the-remote-object-store',
      replicated: 'unavailable',
      scope: 'single-region-single-bucket',
      buffered_writes: 'not-observable',
      atomic_multi_file_snapshot: false,
      barrier_supported: true,
      verification: 'barrier',
    },
    host_id: null, mount_path: '/mnt/project', attachment_count: 2, attachments: [],
    usage_bytes: 42, inode_quota: null, usage_inodes: 0, usage_drift_bytes: 0, usage_drift_inodes: 0,
    usage_reconciled_at: null, generation: 1, write_locked: false, object_count: 3, usage_updated_at: '2026-08-24T00:00:00.000Z',
    created_at: '2026-08-23T00:00:00.000Z', deleted_at: null,
    deletion_started_at: '2026-08-24T01:00:00.000Z', deletion_completed_at: null,
    deletion_error: 'storage temporarily unavailable',
  });
  expect(body).not.toHaveProperty('backingPath');
  expect(body).not.toHaveProperty('sizeGb');
});

test('Shared Volume downloads cannot execute tenant HTML on the authenticated API origin', () => {
  const headers = sharedVolumeDownloadHeaders('reports/<script>.html', { size: 42, type: 'text/html' });
  expect(headers.get('content-type')).toBe('text/html');
  expect(headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''%3Cscript%3E.html");
  expect(headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
  expect(headers.get('x-content-type-options')).toBe('nosniff');
});

test('Volume snapshot list projection is snake_case and strips tenant internals', () => {
  const body = publicVolumeSnapshot({
    id: 'vsnap_1', volumeId: 'vol_1', orgId: 'org_secret', type: 'shared', state: 'ready',
    manifestKey: 'isolated/snapshots/vsnap_1/manifest.json', objectCount: 2, sizeBytes: 7,
    error: null, createdAt: new Date('2026-08-24T00:00:00Z'), completedAt: new Date('2026-08-24T00:01:00Z'), deletedAt: null,
  });
  expect(body).toEqual({
    id: 'vsnap_1', volume_id: 'vol_1', type: 'shared', driver: 'object_fuse', state: 'ready',
    manifest_key: 'isolated/snapshots/vsnap_1/manifest.json', object_count: 2, size_bytes: 7,
    logical_bytes: 0, inode_count: 0,
    error: null, source_generation: null, restore_volume_id: null, retention_until: null,
    created_at: '2026-08-24T00:00:00.000Z', completed_at: '2026-08-24T00:01:00.000Z',
  });
  expect(body).not.toHaveProperty('orgId');
  expect(body).not.toHaveProperty('deletedAt');
});

test('attachment and direct file models match documented response fields', () => {
  expect(publicVolumeAttachment({
    id: 'att_1', volumeId: 'vol_1', sandboxId: 'sbx_1', hostId: 'host_1',
    mountPath: '/mnt/project', subpath: 'users/alice', mode: 'ro', attachEpoch: 7, state: 'attached',
    error: null, attachedAt: new Date('2026-08-24T00:00:00Z'), detachedAt: null,
    createdAt: new Date('2026-08-23T00:00:00Z'), updatedAt: new Date('2026-08-24T00:00:00Z'),
  })).toMatchObject({ volume_id: 'vol_1', sandbox_id: 'sbx_1', host_id: 'host_1', mount_path: '/mnt/project', attach_epoch: 7, attached_at: '2026-08-24T00:00:00.000Z' });
  expect(publicVolumeAttachment({ id: 'att_legacy', volumeId: 'vol_1', sandboxId: 'sbx_1', mountPath: '/mnt/project', subpath: '', mode: 'rw', state: 'attached' }).attach_epoch).toBe(0);

  expect(publicSharedVolumeFileEntry({ path: 'weights/model.bin', type: 'file', size: 7, etag: 'etag', lastModified: '2026-08-24T00:00:00Z' }))
    .toEqual({ path: 'weights/model.bin', name: 'model.bin', type: 'file', size_bytes: 7, etag: 'etag', last_modified: '2026-08-24T00:00:00Z' });
  expect(publicSharedVolumeFileStat('weights/model.bin', {
    size: 7, etag: 'etag', type: 'application/octet-stream', lastModified: new Date('2026-08-24T00:00:00Z'),
  })).toEqual({ path: 'weights/model.bin', type: 'file', size_bytes: 7, etag: 'etag', content_type: 'application/octet-stream', last_modified: '2026-08-24T00:00:00.000Z' });
});

test('snapshot deletion contract retains the parent volume id', async () => {
  const source = await Bun.file(import.meta.dir + '/volumes.ts').text();
  expect(source).toContain("return c.json({ id: snapshotId, volume_id: v.id, state: 'deleted' })");
});

test('durability is published for every storage implementation, and states what is NOT true', () => {
  const remote = { class: 'remote-object-store', acknowledged_writes: 'accepted-by-the-remote-object-store',
    replicated: 'unavailable', scope: 'single-region-single-bucket', buffered_writes: 'not-observable',
    atomic_multi_file_snapshot: false, barrier_supported: true, verification: 'barrier' } as const;
  expect(volumeDurability({ type: 'shared', driver: 'juicefs' })).toEqual(remote);
  // Both shared implementations put an acknowledged write in the same remote
  // store. The difference between them is a consistency question, answered by
  // volumeAttachmentConsistency, not a durability one.
  expect(volumeDurability({ type: 'shared', driver: 'object_fuse' })).toEqual(remote);

  const onOneMachine = {
    class: 'single-machine-disk', acknowledged_writes: 'written-to-one-machines-disk',
    replicated: 'unavailable', scope: 'single-machine', buffered_writes: 'not-observable',
    atomic_multi_file_snapshot: false,
    // There is no remote store to verify against, so a barrier is refused with
    // a documented code rather than answered with a receipt that attests
    // nothing.
    barrier_supported: false, verification: 'unavailable',
  } as const;
  expect(volumeDurability({ type: 'local', driver: 'local' })).toEqual(onOneMachine);
  // A row written before `driver` was non-null is the same product.
  expect(volumeDurability({ type: 'local', driver: null })).toEqual(onOneMachine);
});

test('replication is reported as a STATE, never as a zero and never by omission', () => {
  for (const driver of ['juicefs', 'object_fuse', 'local', null]) {
    const block = volumeDurability({ type: driver === 'local' || driver === null ? 'local' : 'shared', driver });
    // A missing field reads as "fine"; a 0 reads as a counter that might move.
    // Neither is true: there is one copy, in one place, and that is the answer.
    expect(Object.keys(block)).toContain('replicated');
    expect(block.replicated).toBe('unavailable');
    expect(block.buffered_writes).toBe('not-observable');
  }
});

test('the durability vocabulary never names a storage implementation', () => {
  for (const driver of ['juicefs', 'object_fuse', 'local', null]) {
    const text = JSON.stringify(volumeDurability({ type: 'shared', driver })).toLowerCase();
    // A tenant never chose the implementation and cannot act on its name.
    for (const banned of ['juicefs', 'lix', 'virtiofs', 'object_fuse']) expect(text).not.toContain(banned);
  }
});
