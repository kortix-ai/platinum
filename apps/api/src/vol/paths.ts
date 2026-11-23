// Names, ids and paths for Volumes v1. Pure: no DB, no S3, so every validator
// here is testable on its own and shared by the routes and sandbox create.

import { ulid } from 'ulid';

export const VOLUME_ID_RE = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/;
export const COMMIT_ID_RE = /^vc_[0-9A-HJKMNP-TV-Z]{26}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export const newVolumeId = () => `vol_${ulid()}`;
export const newCommitId = () => `vc_${ulid()}`;
export const newMountId = () => `vm_${ulid()}`;
export const newIntentId = () => `vi_${ulid()}`;
export const newMergeJobId = () => `vj_${ulid()}`;
export const tempVolumeName = () => `tmp-${ulid().toLowerCase()}`;

export class VolPathError extends Error {
  constructor(message: string) { super(message); this.name = 'VolPathError'; }
}

export const VOLUME_NAME_RULE = 'volume names are 1-63 letters, numbers, dots, dashes or underscores, starting with a letter or number';

/**
 * Why a user-chosen volume name is refused, in words, or null when it is valid.
 * `vol_` and `tmp-` are reserved for ids and temporary volumes; 'limits' is a
 * route (GET /v1/volumes/limits), so a volume by that name could never be read
 * back by name.
 */
export function volumeNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return VOLUME_NAME_RULE;
  const lower = name.toLowerCase();
  if (lower.startsWith('vol_')) return `name "${name}" is reserved: names starting with vol_ are volume ids`;
  if (lower.startsWith('tmp-')) return `name "${name}" is reserved: names starting with tmp- are reserved for temporary volumes`;
  if (lower === 'limits') return '"limits" is reserved';
  return null;
}

/** A user-chosen volume name (volumeNameProblem says why one is not). */
export function validVolumeName(name: unknown): name is string {
  return volumeNameProblem(name) === null;
}

/**
 * A tag name. Refs resolve as `head` (any case), then a commit id, then a
 * tag, so a tag spelled like either of the first two could never be read
 * back: `head` in any case and the commit-id prefix `vc_` are refused.
 */
export function validTagName(name: unknown): name is string {
  if (typeof name !== 'string' || !TAG_RE.test(name)) return false;
  const lower = name.toLowerCase();
  return lower !== 'head' && !lower.startsWith('vc_');
}

export const TAG_NAME_RULE = 'tag must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$, must not be "head" in any case, and must not start with vc_ (the commit-id prefix)';

const MAX_COMPONENT = 255;
const MAX_PATH = 4096;
const utf8Len = (s: string) => Buffer.byteLength(s, 'utf8');

/**
 * Normalize an absolute POSIX path from a query string or body to the form the
 * index uses: no leading or trailing slash, `""` for the root. Rejects NUL, a
 * component over 255 bytes, a total over 4096, and `..` that would climb above
 * the root. `.` and empty components are dropped.
 */
export function normalizeVolPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') throw new VolPathError('path is required');
  if (raw.includes('\0')) throw new VolPathError('path contains a NUL byte');
  if (!raw.startsWith('/')) throw new VolPathError('path must be absolute');
  if (utf8Len(raw) > MAX_PATH) throw new VolPathError(`path is longer than ${MAX_PATH} bytes`);
  const out: string[] = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!out.length) throw new VolPathError('path escapes the volume root');
      out.pop();
      continue;
    }
    if (utf8Len(part) > MAX_COMPONENT) throw new VolPathError(`path component is longer than ${MAX_COMPONENT} bytes`);
    out.push(part);
  }
  return out.join('/');
}

/**
 * A path the files API was given: as normalizeVolPath, except that a relative
 * path (`stems/x`) names the same place below the volume root as `/stems/x`.
 */
export function normalizeFilesPath(raw: unknown): string {
  return normalizeVolPath(typeof raw === 'string' && raw !== '' && !raw.startsWith('/') ? `/${raw}` : raw);
}

/** The API spelling of an index path: `""` → `/`, `a/b` → `/a/b`. */
export const apiPath = (rel: string) => `/${rel}`;

/**
 * A mount's `subdir`: absent, `""` and `/` all mean the whole volume. Otherwise
 * the normalized relative form, which is what volume_mounts.sub_path stores.
 */
export function normalizeSubdir(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '' || raw === '/') return '';
  return normalizeVolPath(raw);
}

const BLOCKED_GUEST_PREFIXES = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

/**
 * A guest mount path: normalized, absolute, not `/`, and outside the protected
 * system directories. The same rule as the host-agent's validateGuestMountPath,
 * so the CP refuses exactly what the host would.
 */
export function validateGuestMountPath(p: unknown): string {
  if (typeof p !== 'string' || p === '' || !p.startsWith('/') || p === '/' || p.endsWith('/')) {
    throw new VolPathError('mount_path must be a normalized absolute guest path');
  }
  if (p.normalize('NFC') !== p || /[\\%\0\r\n\t ]/.test(p) || /[\u0000-\u001f\u007f]/.test(p)) {
    throw new VolPathError('mount_path contains a character that is not allowed');
  }
  if (utf8Len(p) > 1024) throw new VolPathError('mount_path is too long');
  for (const segment of p.slice(1).split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new VolPathError('mount_path must not contain empty or traversal segments');
    }
  }
  for (const blocked of BLOCKED_GUEST_PREFIXES) {
    if (p === blocked || p.startsWith(`${blocked}/`)) {
      throw new VolPathError(`mount_path targets protected guest directory ${blocked}`);
    }
  }
  return p;
}

/** Equal or nested guest mount paths collide: one would shadow the other. */
export function volumeMountPathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Two volume subtrees (sub_path form: '' for the whole volume, else relative
 * with no leading or trailing slash) overlap when one is the other or lies
 * inside it. A spelling that does not normalize counts as overlapping
 * everything: callers use this to skip work, and must not skip on a guess.
 */
export function subPathsOverlap(a: string, b: string): boolean {
  let x: string, y: string;
  try {
    x = a === '' ? '' : normalizeVolPath(a.startsWith('/') ? a : `/${a}`);
    y = b === '' ? '' : normalizeVolPath(b.startsWith('/') ? b : `/${b}`);
  } catch {
    return true;
  }
  if (x === '' || y === '') return true;
  return volumeMountPathsOverlap(x, y);
}
