// Volume limits: the one place that says what a volume, a folder, a file, an
// upload and a transfer may be, and the one shape every refusal of them takes.
//
// Every limit has one source:
//   - org limits (count, size, stored bytes, mounts, commit rate, folder
//     cap): config.ts volLimits(orgId), from limits.org_overrides, then
//     VOL_DEFAULTS (the same for every org, whatever its tier);
//   - protocol constants (single PUT, block, plan size): here;
//   - live operator levers (file rate, write slots, transfer in flight): the
//     limits.vol_* settings, read live.
//
// Invariants between them, and how each is kept:
//   1. A folder cap never exceeds its volume's size cap (resolveVolLimits and
//      subPathMaxBytes clamp it): a folder cannot hold more than its volume.
//   2. The folder cap limits the file API, never a mount: a write that would
//      take a mounted folder (sub_path) past it is refused with the downstream
//      code, sub_path_too_large (folderUsage.ts), and a folder that is past it
//      anyway (a guest wrote there, or nobody had mounted it yet) still
//      mounts, since a derivation takes what its volume can hold
//      (subPathImageMaxBytes).
//   3. One file never exceeds its volume (upload plans refuse file_too_large).
//   4. Every refusal names the limit and its numbers: {code, limit, max,
//      used, requested}, never a bare message (limitRefusal).
import { VolConflict, type VolumeRecord } from './commits';
import { volLimits } from '../config';

const GIB = 1024 ** 3;

/** One PUT /files/content body, at most. Larger files use the upload protocol. */
export const SINGLE_PUT_MAX_BYTES = 64 * 1024 * 1024;
/** One upload block, raw or encoded. */
export const BLOCK_MAX_BYTES = 1024 * 1024;

/** Names of the limits a refusal can carry in `limit`. Stable: clients match on them. */
export type LimitName =
  | 'volumes' | 'bytes' | 'stored_bytes' | 'mounts' | 'total_mounts' | 'tags'
  | 'sub_path_bytes' | 'file_bytes' | 'transfer_bytes';

/**
 * A refusal of one limit: status + stable code + `limit` + the numbers.
 * `max` is the limit, `used` what is held now, `requested` what this call
 * would add. Unknown numbers are left out, never sent as 0.
 */
export function limitRefusal(status: number, code: string, limit: LimitName, n: { max: number; used?: number; requested?: number }, message: string, extra: Record<string, unknown> = {}): VolConflict {
  const nums: Record<string, number> = { max: n.max };
  if (n.used !== undefined && Number.isFinite(n.used)) nums.used = Math.max(0, Math.floor(n.used));
  if (n.requested !== undefined && Number.isFinite(n.requested)) nums.requested = Math.max(0, Math.floor(n.requested));
  return new VolConflict(status, code, message, { limit, ...nums, ...extra });
}

/** A volume's own size cap: its filesystem size. */
export const volumeSizeCap = (v: Pick<VolumeRecord, 'maxBytes' | 'sizeGb'>): number => Number(v.maxBytes ?? Number(v.sizeGb) * GIB);

/** The folder-mount cap for one volume: the org's, never above the volume's own size. */
export function subPathMaxBytes(v: Pick<VolumeRecord, 'orgId' | 'maxBytes' | 'sizeGb'>): number {
  const cap = volLimits(v.orgId).volSubPathMaxBytes;
  const size = volumeSizeCap(v);
  return size > 0 ? Math.min(cap, size) : cap;
}

/** The most a sub_path derivation takes: whatever its volume can hold. The folder cap is the file API's limit, not a mount's. */
export function subPathImageMaxBytes(v: Pick<VolumeRecord, 'orgId' | 'maxBytes' | 'sizeGb'>): number {
  return Math.max(volumeSizeCap(v), subPathMaxBytes(v));
}

/** The per-volume limits a client needs before it writes (GET /v1/volumes/:v `limits`). */
export function volumeLimitsOf(v: Pick<VolumeRecord, 'orgId' | 'maxBytes' | 'sizeGb'>, storedFactor: number) {
  const size = volumeSizeCap(v);
  return {
    size_bytes: size,
    stored_bytes: size * storedFactor,
    sub_path_max_bytes: subPathMaxBytes(v),
    max_file_bytes: size,
    single_put_max_bytes: SINGLE_PUT_MAX_BYTES,
  };
}
