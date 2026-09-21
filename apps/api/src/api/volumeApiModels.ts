/**
 * Public Volume API representations.
 *
 * Database column names are deliberately not the HTTP contract. Keeping the
 * conversion here prevents a new internal column (especially a backing path)
 * from accidentally becoming a public field and keeps OpenAPI/SDK clients on
 * canonical snake_case.
 */

import { juicefsVolumeLimits } from '../config';
import { juicefsConcurrentRwWritersAdmissible } from '../juicefsAttachmentLimits';

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return null;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * HAS THIS VOLUME'S USAGE EVER BEEN MEASURED?
 *
 * The usage columns are NOT NULL with a default of 0, so a volume that has
 * never been sampled is indistinguishable in the row from one that is empty.
 * The timestamp is the only thing that tells them apart, and each engine
 * stamps its own: a JuiceFS reading lands with `usage_reconciled_at` (the
 * public "last COMPLETED reconciliation" stamp), and every other engine's
 * observable accounting lands with `usage_updated_at`. No stamp means no
 * reading has ever completed.
 */
function volumeUsageMeasured(row: any): boolean {
  return (rowDriver(row) === 'juicefs' ? row.usageReconciledAt : row.usageUpdatedAt) != null;
}

/** 2^30 bytes. `size_gb` has always meant GiB; this is that multiplier. */
export const VOLUME_GIB_BYTES = 1024 ** 3;

/** The three kinds a customer can be shown. */
export type PublicVolumeKind = 'volume' | 'local-legacy' | 'shared-object-legacy';

/** Storage engine, resolved the way every reader here resolves it. */
function rowDriver(row: any): string {
  return row.driver ?? (row.type === 'shared' ? 'object_fuse' : 'local');
}

/**
 * ONE customer-facing kind.
 *
 * `volume` is the product. It is what every row written since the unification
 * carries in its own `kind` column, whichever engine is behind it — so a
 * tenant learns one noun, not three, and never an engine name.
 *
 * The two legacy values exist because two older shapes behave differently in
 * ways a UI must be able to show: a legacy local row pins its sandbox to one
 * machine, and a legacy object-backed row is not a POSIX filesystem. They are
 * derived from the driver ONLY for rows whose `kind` is null, which is exactly
 * the set written before the column existed. A JuiceFS row without a kind is
 * not legacy — that engine arrived after the product was unified — so it reads
 * as the plain product rather than being badged for a history it never had.
 */
export function publicVolumeKind(row: any): PublicVolumeKind {
  if (row.kind === 'volume' || row.kind === 'local-legacy' || row.kind === 'shared-object-legacy') {
    return row.kind;
  }
  const driver = rowDriver(row);
  if (driver === 'object_fuse') return 'shared-object-legacy';
  if (driver === 'juicefs') return 'volume';
  return 'local-legacy';
}

/**
 * Whether this volume constrains WHERE its sandbox can run, and why.
 *
 * A host-local volume is a sparse file on one machine's disk. A sandbox that
 * mounts it therefore has to be scheduled on that machine, and a customer who
 * does not know that reads the resulting placement failure as a capacity
 * problem. The reason is a stable CODE, never prose: the dashboard owns the
 * words a user reads, and a sentence shipped from here could not be translated
 * or reworded without a control-plane deploy.
 *
 * `single_host_backed` is the only reason today. It names a property of the
 * storage — its bytes live on one machine — rather than the engine that
 * provides it, so it stays true if the engine behind it is ever replaced.
 */
export function publicVolumePlacement(row: any): { pinned: boolean; reason?: string } {
  return rowDriver(row) === 'local'
    ? { pinned: true, reason: 'single_host_backed' }
    : { pinned: false };
}

export function publicVolume(row: any) {
  const driver = rowDriver(row);
  const sizeGib = numberOrZero(row.sizeGb);
  // "Never measured" is reported as null, never as 0. A 0 here is a number a
  // customer can build on -- "my volume is empty", "0% of my quota" -- and it
  // was being published for volumes holding gigabytes, for as long as nothing
  // had sampled them. null cannot be mistaken for a reading.
  const measured = volumeUsageMeasured(row);
  const measuredNumber = (value: unknown) => (measured ? numberOrZero(value) : null);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    // Legacy rows keep a null database driver; expose their established
    // semantics without silently treating either product as JuiceFS.
    driver,
    // ADDITIVE, every one of them. `type`, `driver` and `size_gb` keep their
    // exact meaning and are never removed: an existing client reading them
    // sees no change at all.
    kind: publicVolumeKind(row),
    placement: publicVolumePlacement(row),
    // The same number as `size_gb`, with its unit in the name, plus the byte
    // count so no client performs the 2^30 multiplication itself and gets
    // 10^9 by accident.
    capacity: { gib: sizeGib, bytes: sizeGib * VOLUME_GIB_BYTES },
    // Frozen wire name. It has always carried GiB (2^30 bytes), never decimal
    // gigabytes; `capacity` above says so out loud.
    size_gb: row.sizeGb,
    // What a mounted volume actually guarantees, for EVERY engine.
    consistency: volumeAttachmentConsistency(driver, row.orgId ?? null),
    // Where an acknowledged write has actually landed, and what is NOT true
    // of it. Published on every volume because silence here was being read as
    // "it is replicated somewhere", which is the most expensive thing a
    // customer can wrongly believe about storage. `replicated: 'unavailable'`
    // is a state, not a zero and not an omission.
    durability: volumeDurability(row),
    state: row.state,
    host_id: row.hostId ?? null,
    mount_path: row.mountPath ?? null,
    attachment_count: numberOrZero(row.activeAttachmentCount ?? row.attachmentCount),
    attachments: Array.isArray(row.attachments)
      ? row.attachments.map((attachment: any) => publicVolumeAttachment(attachment, row.orgId ?? null))
      : [],
    usage_bytes: measuredNumber(row.usageBytes),
    inode_quota: row.inodeQuota == null ? null : numberOrZero(row.inodeQuota),
    usage_inodes: measuredNumber(row.usageInodes),
    // Drift is the correction the last reading applied to the published
    // number. With no reading there is no correction, so it is unknown too.
    usage_drift_bytes: measuredNumber(row.usageDriftBytes),
    usage_drift_inodes: measuredNumber(row.usageDriftInodes),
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
 * What a caller may actually rely on from a MOUNTED volume — for every engine.
 *
 * Emitted for all drivers, because the question "can two of my sandboxes write
 * the same file" has a real answer on each of them and silence was being read
 * as "yes". Each answer below is a measured property, not a design intention;
 * where a guarantee is absent it is absent SILENTLY (the write returns success
 * and no counter moves), which is precisely why it has to be published.
 *
 * `advisory_locks` is false on both shared paths and for the same reason on
 * each: `flock`/`fcntl` are correct on the HOST mount, and the virtio-fs
 * re-export into a guest never negotiates the FUSE lock operations, so the
 * locks are dropped on the way in. There is no daemon flag that turns this on.
 * The consequence matters more than the mechanism: the ordinary workaround for
 * a missing atomic append — take a lock first — is not available from inside a
 * sandbox either.
 *
 * `shared_mmap` is false on both shared paths. `mmap(MAP_SHARED)` returns
 * ENODEV there, for reading as well as for writing; `MAP_PRIVATE` works. That
 * is deliberate and permanent: the shared virtio-fs daemon runs `cache=never`
 * and is never given `--allow-mmap`, because a mapping over a share is only
 * sound while the filesystem has exclusive access to the directory — the one
 * thing a shared volume never has — and the corruption it would buy is
 * invisible (every write still returns success). A workload that mmaps its
 * data file, which includes most embedded databases, cannot run on a shared
 * volume and needs to be told that before it deploys, not by an ENODEV.
 *
 * `extended_attributes` is false on both shared paths for a plainer reason:
 * the same daemon is started without `--xattr`, so `setxattr`/`getxattr`
 * return ENOTSUP in the guest. Neither object semantics nor the shared export
 * carries them.
 *
 * `local` is NOT overstated. Inside its one guest it is an ordinary ext4
 * filesystem on a virtio-blk disk, so O_APPEND, advisory locks, shared
 * mappings and extended attributes behave exactly as POSIX says — there is no
 * virtio-fs re-export in that path at all. The cross-sandbox question does not
 * arise for it either: the database permits one live read-write attachment, so
 * there is never a second writer to be consistent with. That is reported as
 * `attachment_model: 'single-writer'` rather than as a sharing guarantee it
 * does not offer.
 *
 * `attachment_model` answers ONE question — whether a second live read-write
 * attachment can exist — so it has to be answered with the policy that
 * actually decides it, all of it. On the shared JuiceFS path that policy is
 * per organization and has two parts, an explicit grant and a read-write
 * attachment ceiling, and either one alone holds the volume at one writer. It
 * is resolved here through the very predicate the admission guard composes its
 * refusals from, so the block and the refusal can never disagree.
 */

/**
 * Whether a SECOND live read-write attachment would actually be admitted.
 *
 * The grant is not the whole policy, and reading only the grant was the bug:
 * `juicefsVolumeAllowConcurrentWriters` with `juicefsVolumeMaxRwAttachments`
 * at 1 advertised `multi-writer` to an organization whose second attach is
 * refused by the capacity ceiling. One predicate in
 * `juicefsAttachmentLimits.ts` now answers the question, and
 * `assertJuicefsRwAttachmentCapsAfterOrgLock` composes its refusals from the
 * same pieces, so the block and the 409 cannot drift apart: sharing the
 * accessor rather than restating the rule is the whole point.
 *
 * What is deliberately NOT folded in: a volume's transient state. A checkpoint
 * or an emergency write lock stops every attachment while it runs, so the
 * honest report for those seconds is neither model, and flapping a durable
 * capability field through a checkpoint would make it useless for the decision
 * it exists to inform — whether a workload can be designed around two writers.
 * `write_locked`/`snapshotting` are already published on the volume itself.
 *
 * Without an organization there is no policy to read, and absence is never
 * consent: the honest answer is the deny-by-default one.
 */
function juicefsConcurrentWritersAdmitted(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  return juicefsConcurrentRwWritersAdmissible(juicefsVolumeLimits(orgId));
}

export function volumeAttachmentConsistency(driver: string | null, orgId?: string | null) {
  if (driver === 'juicefs') {
    return {
      model: 'close-to-open',
      // Appending to one file from two sandboxes loses and tears writes: the
      // append offset comes from each client's cached i_size and nothing
      // serialises that — not the JuiceFS client between hosts, and not the
      // guest kernel between two guests on ONE host, because virtio-fs carries
      // an explicit-offset write and never an append.
      atomic_append: false,
      // Correct on the host mount and across hosts; dropped at the virtio-fs
      // re-export, so unavailable from inside a sandbox.
      advisory_locks: false,
      // ENODEV from inside a sandbox, for MAP_SHARED reads as well as writes.
      shared_mmap: false,
      // ENOTSUP: the shared export is started without xattr passthrough.
      extended_attributes: false,
      shared_file_writes: 'unsafe',
      // The default is one writer. A second is admitted only for an
      // organization explicitly granted it AND left room for it by the
      // read-write attachment ceiling, so both decide the value.
      attachment_model: (juicefsConcurrentWritersAdmitted(orgId)
        ? 'multi-writer'
        : 'single-writer') as 'single-writer' | 'multi-writer',
      safe_pattern: 'give each concurrent writer its own file',
    };
  }
  if (driver === 'object_fuse') {
    return {
      // Objects are replaced whole. A reader sees the previous object until a
      // write completes; there is no partial-write visibility and no byte-range
      // update, so "close-to-open" would overstate what a partial write does.
      model: 'whole-object-replace',
      atomic_append: false,
      // Same virtio-fs re-export, same outcome.
      advisory_locks: false,
      // Same shared export, same cache=never and same absent --allow-mmap.
      shared_mmap: false,
      // Same shared export, started without --xattr.
      extended_attributes: false,
      // One live read-write attachment at a time, enforced by the control
      // plane rather than by the storage, so concurrent writers never exist.
      shared_file_writes: 'single-writer',
      attachment_model: 'single-writer' as const,
      safe_pattern: 'write whole files; one read-write attachment at a time',
    };
  }
  // local — and any row whose driver is still null, which is the same product.
  return {
    // An ext4 filesystem on a virtio-blk disk, presented to exactly one guest.
    model: 'posix',
    atomic_append: true,
    advisory_locks: true,
    // A real block device and a real ext4 mount in the guest: nothing is
    // re-exported, so both of these are the kernel's ordinary behaviour.
    shared_mmap: true,
    extended_attributes: true,
    // Not a sharing guarantee: there is only ever one writer, because there is
    // only ever one live attachment.
    shared_file_writes: 'single-writer',
    attachment_model: 'single-writer' as const,
    safe_pattern: 'one sandbox at a time; the volume follows it to its host',
  };
}

export type VolumeDurabilityClass = 'remote-object-store' | 'single-machine-disk';

/**
 * WHERE AN ACKNOWLEDGED WRITE HAS ACTUALLY LANDED.
 *
 * Pure, and deliberately kept beside volumeAttachmentConsistency: the two
 * answer the two questions a customer actually has about storage — what two
 * writers do to each other, and what survives. It reads only `type`/`driver`,
 * so it can be asserted without a database.
 *
 * THE VOCABULARY, used identically everywhere a durability state is reported
 * so one cannot be taken for another:
 *
 *   buffered    bytes written but not yet closed or fsynced. Not observable
 *               from the API — nothing here can see a sandbox's page cache —
 *               and never covered by a barrier.
 *   durable     a closed/fsynced write the storage accepted.
 *   replicated  UNAVAILABLE. One region, one bucket, one copy. Reported as
 *               unavailable rather than as 0 or by omission, because a missing
 *               field reads as "fine" and a 0 reads as a counter.
 */
export function volumeDurability(row: { type?: string | null; driver?: string | null }) {
  const remote = rowDriver(row) !== 'local';
  return {
    class: (remote ? 'remote-object-store' : 'single-machine-disk') as VolumeDurabilityClass,
    // What is true the moment close()/fsync() returns. No write-back tier runs
    // on this deployment, so an acknowledged write is already accepted by the
    // remote store rather than queued on a machine.
    acknowledged_writes: remote ? 'accepted-by-the-remote-object-store' : 'written-to-one-machines-disk',
    replicated: 'unavailable' as const,
    scope: remote ? 'single-region-single-bucket' : 'single-machine',
    buffered_writes: 'not-observable' as const,
    // No barrier, checkpoint or restore point captures every file of a volume
    // at one instant. Saying so here stops a client inferring it.
    atomic_multi_file_snapshot: false as const,
    // A receipt can only attest to a remote store that accepted the bytes.
    barrier_supported: remote,
    verification: (remote ? 'barrier' : 'unavailable') as 'barrier' | 'unavailable',
  };
}

/**
 * `orgId` is not a column on an attachment row. It is passed in because the
 * consistency block below has to answer with the ORGANIZATION's effective
 * concurrent-writer policy, and the caller already holds the parent volume.
 * Omitting it reports the deny-by-default answer rather than guessing.
 */
export function publicVolumeAttachment(row: any, orgId?: string | null) {
  return {
    id: row.id,
    volume_id: row.volumeId,
    sandbox_id: row.sandboxId,
    host_id: row.hostId ?? null,
    mount_path: row.mountPath,
    subpath: row.subpath,
    mode: row.mode,
    driver: row.driver ?? null,
    // Emitted for EVERY driver. A missing field was being read as "this one is
    // safe"; see volumeAttachmentConsistency.
    consistency: volumeAttachmentConsistency(row.driver ?? null, orgId ?? row.orgId ?? null),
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
