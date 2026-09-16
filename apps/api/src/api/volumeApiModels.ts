/**
 * Public Volume API representations.
 *
 * Database column names are deliberately not the HTTP contract. Keeping the
 * conversion here prevents a new internal column (especially a backing path)
 * from accidentally becoming a public field and keeps OpenAPI/SDK clients on
 * canonical snake_case.
 */

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return null;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function publicVolume(row: any) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    // Legacy rows keep a null database driver; expose their established
    // semantics without silently treating either product as JuiceFS.
    driver: row.driver ?? (row.type === 'shared' ? 'object_fuse' : 'local'),
    size_gb: row.sizeGb,
    state: row.state,
    host_id: row.hostId ?? null,
    mount_path: row.mountPath ?? null,
    attachment_count: numberOrZero(row.activeAttachmentCount ?? row.attachmentCount),
    attachments: Array.isArray(row.attachments) ? row.attachments.map(publicVolumeAttachment) : [],
    usage_bytes: numberOrZero(row.usageBytes),
    inode_quota: row.inodeQuota == null ? null : numberOrZero(row.inodeQuota),
    usage_inodes: numberOrZero(row.usageInodes),
    usage_drift_bytes: numberOrZero(row.usageDriftBytes),
    usage_drift_inodes: numberOrZero(row.usageDriftInodes),
    usage_reconciled_at: iso(row.usageReconciledAt),
    generation: numberOrZero(row.generation) || 1,
    write_locked: row.writeLocked === true,
    object_count: numberOrZero(row.objectCount),
    usage_updated_at: iso(row.usageUpdatedAt),
    created_at: iso(row.createdAt),
    deleted_at: iso(row.deletedAt),
    deletion_started_at: iso(row.deletionStartedAt),
    deletion_completed_at: iso(row.deletionCompletedAt),
    deletion_error: row.deletionError ?? null,
  };
}

/**
 * What a caller may actually rely on from a mounted volume.
 *
 * A JuiceFS attachment looks like a POSIX filesystem to the guest and is not
 * one in two specific, measured ways, both of which fail silently — the write
 * returns success and no error counter moves:
 *
 *  - `atomic_append`: appending to one file from two sandboxes loses and tears
 *    writes. The append offset comes from each client's cached `i_size`, and
 *    nothing serialises that: not the JuiceFS client between hosts, and not the
 *    guest kernel between two guests on ONE host over virtio-fs (virtio-fs
 *    carries an explicit-offset write, never an append).
 *  - `advisory_locks`: `flock`/`fcntl` ARE correct on the host JuiceFS mount and
 *    across hosts, and are dropped at the virtio-fs re-export into the guest.
 *    So the workaround for the first item is unavailable from inside a sandbox.
 *
 * Emitted only for `juicefs`: the local and object-FUSE drivers hold one live
 * RW attachment per volume by database constraint, so the question does not
 * arise for them and inventing an answer here would be a claim, not a fact.
 */
export function volumeAttachmentConsistency(driver: string | null) {
  if (driver !== 'juicefs') return undefined;
  return {
    model: 'close-to-open',
    atomic_append: false,
    advisory_locks: false,
    shared_file_writes: 'unsafe',
    safe_pattern: 'give each concurrent writer its own file',
  };
}

export function publicVolumeAttachment(row: any) {
  return {
    id: row.id,
    volume_id: row.volumeId,
    sandbox_id: row.sandboxId,
    host_id: row.hostId ?? null,
    mount_path: row.mountPath,
    subpath: row.subpath,
    mode: row.mode,
    driver: row.driver ?? null,
    // Absent for drivers whose single-writer fence makes the question moot.
    consistency: volumeAttachmentConsistency(row.driver ?? null),
    // A checkpoint recovery must preserve this durable session fence. It is an
    // opaque integer, never a host path or capability, and lets callers prove
    // an automatic reattach did not silently mint a replacement attachment.
    attach_epoch: row.attachEpoch ?? 0,
    state: row.state,
    error: row.error ?? null,
    attached_at: iso(row.attachedAt),
    detached_at: iso(row.detachedAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function publicVolumeSnapshot(row: any) {
  return {
    id: row.id,
    volume_id: row.volumeId,
    type: row.type,
    driver: row.driver ?? (row.type === 'shared' ? 'object_fuse' : row.type),
    state: row.state,
    manifest_key: row.manifestKey ?? null,
    object_count: numberOrZero(row.objectCount),
    size_bytes: numberOrZero(row.sizeBytes),
    logical_bytes: numberOrZero(row.logicalBytes),
    inode_count: numberOrZero(row.inodeCount),
    error: row.error ?? null,
    source_generation: row.sourceGeneration ?? null,
    restore_volume_id: row.restoreVolumeId ?? null,
    retention_until: iso(row.retentionUntil),
    created_at: iso(row.createdAt),
    completed_at: iso(row.completedAt),
  };
}

export function publicSharedVolumeFileEntry(entry: {
  path: string;
  type: 'file' | 'directory';
  size: number;
  etag?: string;
  lastModified?: string;
}) {
  const segments = entry.path.split('/');
  return {
    path: entry.path,
    name: segments[segments.length - 1] ?? entry.path,
    type: entry.type,
    size_bytes: entry.size,
    etag: entry.etag ?? null,
    last_modified: iso(entry.lastModified),
  };
}

export function publicSharedVolumeFileStat(path: string, stat: {
  size: number;
  etag?: string;
  type?: string;
  lastModified: Date;
}) {
  const directory = stat.type === 'directory';
  return {
    path,
    type: directory ? 'directory' : 'file',
    size_bytes: stat.size,
    etag: stat.etag ?? null,
    content_type: directory ? null : stat.type ?? null,
    last_modified: stat.lastModified.toISOString(),
  };
}

/** Tenant-controlled files are downloads, never trusted web documents. */
export function sharedVolumeDownloadHeaders(path: string, stat: { size: number; type?: string }): Headers {
  const name = path.split('/').pop() || 'download';
  return new Headers({
    'content-type': stat.type || 'application/octet-stream',
    'content-length': String(stat.size),
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'content-security-policy': "sandbox; default-src 'none'",
    'x-content-type-options': 'nosniff',
  });
}
