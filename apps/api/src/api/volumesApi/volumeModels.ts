// Public shapes and input validation of the volumes API.
//
// Three resources and nothing else: no driver, type, kind, placement,
// generation, operation id or recovery vocabulary leaves through here.

import type { volumeAttachments, volumeSnapshots, volumes } from '../../db/schema';
import { volErr } from './volumeErrors';

export const VOLUME_ID = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/;
export const VOLUME_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const SNAPSHOT_ID = /^vsnap_[0-9A-HJKMNP-TV-Z]{26}$/;
export const SNAPSHOT_NAME = VOLUME_NAME;
export const MAX_SIZE_GIB = 8192;

type VolumeRow = typeof volumes.$inferSelect;
type AttachmentRow = typeof volumeAttachments.$inferSelect;
type SnapshotRow = typeof volumeSnapshots.$inferSelect;

function iso(d: Date | string | null | undefined): string | null {
  return d ? new Date(d).toISOString() : null;
}

export type VolumeStatus = 'creating' | 'ready' | 'resizing' | 'deleting' | 'failed';

export function volumeStatus(row: Pick<VolumeRow, 'state' | 'deletionStartedAt' | 'juicefsResizeOperationId'>): VolumeStatus {
  if (row.state === 'deleting' || row.state === 'deleted' || row.deletionStartedAt) return 'deleting';
  // size_gib stays the old size until the new one is applied.
  if (row.state === 'available' && row.juicefsResizeOperationId) return 'resizing';
  // `attached` is an older Local volume in use; it is still a finished volume.
  if (row.state === 'available' || row.state === 'attached') return 'ready';
  if (row.state === 'failed') return 'failed';
  return 'creating'; // pending, restoring
}

export function toVolumeJson(row: VolumeRow) {
  return {
    id: row.id,
    name: row.name,
    status: volumeStatus(row),
    size_gib: row.sizeGb,
    // null until the filesystem has been measured, never a made-up 0.
    used_bytes: row.usageReconciledAt ? Number(row.usageBytes) : null,
    created_at: iso(row.createdAt),
    // An older Local or object-storage volume is still listed so it can be
    // read and deleted, but it can no longer be mounted.
    mountable: row.driver === 'juicefs',
  };
}

export function toMountJson(row: AttachmentRow) {
  const status = row.detachedAt
    ? (row.state === 'failed' ? 'failed' : 'detaching')
    : row.state === 'pending' ? 'attaching'
      : row.state === 'attached' ? 'attached'
        : row.state === 'detaching' ? 'detaching' : 'failed';
  return {
    volume_id: row.volumeId,
    sandbox_id: row.sandboxId,
    mount_path: row.mountPath,
    read_only: row.mode === 'ro',
    sub_path: row.subpath ?? '',
    status,
  };
}

export function toSnapshotJson(row: SnapshotRow) {
  const status = row.deletedAt || row.state === 'deleted' ? 'deleting' : row.state;
  return {
    id: row.id,
    name: row.name ?? null,
    volume_id: row.volumeId,
    status,
    created_at: iso(row.createdAt),
  };
}

/** Names that are also fixed /v1/volumes/<segment> routes, so a volume by
 *  that name could never be addressed by it. */
export const RESERVED_VOLUME_NAMES = ['limits', 'availability', 'by-name'] as const;

export function parseVolumeName(raw: unknown): string {
  if (typeof raw !== 'string' || !VOLUME_NAME.test(raw)) throw volErr.invalid('name must be 1-64 characters of A-Z a-z 0-9 . _ -');
  if (/^vol_/i.test(raw)) throw volErr.invalid('name must not start with vol_');
  if (raw === '.' || raw === '..') throw volErr.invalid('name must not be . or ..');
  if ((RESERVED_VOLUME_NAMES as readonly string[]).includes(raw.toLowerCase())) throw volErr.invalid(`name must not be ${RESERVED_VOLUME_NAMES.join(', ')}`);
  return raw;
}

export function parseSizeGib(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_SIZE_GIB) {
    throw volErr.invalid(`size_gib must be an integer from 1 to ${MAX_SIZE_GIB}`);
  }
  return raw;
}

const RESERVED_PREFIXES = ['.pt-upload-', '.pt-mpu-'];

/**
 * A volume-relative path. A leading "/" is accepted and means the volume
 * root, so "/data/x" and "data/x" address the same file; "" and "/" are the
 * root itself where the operation allows it.
 */
export function parseVolumePath(raw: string | undefined | null, allowRoot: boolean, what = 'path'): string {
  const input = (raw ?? '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!input) {
    if (allowRoot) return '';
    throw volErr.invalid(`${what} must name a file or directory, not the volume root`);
  }
  if (new TextEncoder().encode(input).length > 1024) throw volErr.invalid(`${what} exceeds 1024 bytes`);
  if (input.includes('�') || input !== input.normalize('NFC')) throw volErr.invalid(`${what} must be NFC-normalized Unicode`);
  const roundTrip = new TextDecoder('utf-8', { fatal: false }).decode(new TextEncoder().encode(input));
  if (roundTrip !== input) throw volErr.invalid(`${what} contains malformed Unicode`);
  if (/[\u0000-\u001f\u007f\\]/.test(input)) throw volErr.invalid(`${what} contains a control character or a backslash`);
  const parts = input.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw volErr.invalid(`${what} contains an empty, dot, or traversal segment`);
    if (new TextEncoder().encode(part).length > 255) throw volErr.invalid(`${what} has a component longer than 255 bytes`);
    if (RESERVED_PREFIXES.some((prefix) => part.startsWith(prefix))) throw volErr.invalid(`${what} uses a reserved name`);
  }
  return input;
}

const PROTECTED_GUEST_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

/** An absolute, normalized guest mount point outside the system directories. */
export function parseMountPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 255) throw volErr.invalid('mount_path must be an absolute guest path of at most 255 characters');
  const path = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  if (!path.startsWith('/') || path === '/' || /[\\%\s�]/.test(path) || path !== path.normalize('NFC') || /\p{Cc}/u.test(path)) {
    throw volErr.invalid('mount_path must be a normalized absolute guest path');
  }
  if (path.slice(1).split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw volErr.invalid('mount_path contains an empty, dot, or traversal segment');
  }
  for (const dir of PROTECTED_GUEST_DIRS) if (path === dir || path.startsWith(`${dir}/`)) throw volErr.invalid(`mount_path targets protected guest directory ${dir}`);
  return path;
}
