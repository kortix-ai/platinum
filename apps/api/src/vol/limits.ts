// Volume limits: the one place that says what a volume, a folder, a file, an
// upload and a transfer may be, and the one shape every refusal of them takes.
//
// Every limit has one source:
//   - tier/org limits (count, size, stored bytes, mounts, commit rate, folder
//     cap): config.ts volLimits(orgId), from limits.org_overrides, then the
//     tier bundle, then VOL_TIER_DEFAULTS;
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
import { volLimits, volumeStoredBudgetGrant } from '../config';
import { neverExpireStoredCeiling } from './retention';

const GIB = 1024 ** 3;

/** One PUT /files/content body, at most. Larger files use the upload protocol. */
export const SINGLE_PUT_MAX_BYTES = 64 * 1024 * 1024;
/** One upload block, raw or encoded. */
export const BLOCK_MAX_BYTES = 1024 * 1024;

/** Names of the limits a refusal can carry in `limit`. Stable: clients match on them. */
type LimitName =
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

/**
 * A volume's stored-bytes budget (service.ts assertStoredBudget), history and
 * pending uploads included:
 *   - no retention, or a window: its size cap x vol.stored_bytes_factor;
 *   - never_expire: the larger of limits.vol_never_expire_stored_bytes and
 *     size cap x factor, so keeping every commit never lowers a large
 *     volume's budget;
 *   - never_expire with retention.max_stored_bytes: the smaller of that value
 *     and the budget without it. A client's value only lowers its own
 *     volume's budget, never raises it past the platform's.
 *   - an exact block-volume grant in limits.org_overrides[org].volStoredBudget
 *     raises only its platform allowance; a client's max_stored_bytes still restricts it.
 * So an operator who lowers limits.vol_never_expire_stored_bytes lowers at
 * once every never_expire volume whose budget comes from it, never below size
 * cap x factor. The org's budget applies on top of each.
 */
export function volumeStoredBudget(v: Pick<VolumeRecord, 'maxBytes' | 'sizeGb' | 'retention'> & Partial<Pick<VolumeRecord, 'id' | 'orgId' | 'fsType' | 'mountPath' | 'deletedAt'>>, storedFactor: number): number {
  const sized = volumeSizeCap(v) * storedFactor;
  const r = v.retention;
  const normal = r?.mode === 'never_expire' ? Math.max(neverExpireStoredCeiling(), sized) : sized;
  // An operator grant only raises this exact block volume's platform allowance.
  // It never changes the filesystem, retention or org budget, nor lifts a client's own max.
  const grant = v.id && v.orgId && v.fsType === 'block' && v.mountPath !== '/' && !v.deletedAt
    ? volumeStoredBudgetGrant(v.orgId, v.id) : null;
  const without = Math.max(normal, grant ?? 0);
  return r?.mode === 'never_expire' && r.max_stored_bytes != null ? Math.min(Number(r.max_stored_bytes), without) : without;
}

/** The per-volume limits a client needs before it writes (GET /v1/volumes/:v `limits`). */
export function volumeLimitsOf(v: Pick<VolumeRecord, 'orgId' | 'maxBytes' | 'sizeGb' | 'retention'> & Partial<Pick<VolumeRecord, 'id' | 'fsType' | 'mountPath' | 'deletedAt'>>, storedFactor: number) {
  const size = volumeSizeCap(v);
  return {
    size_bytes: size,
    stored_bytes: volumeStoredBudget(v, storedFactor),
    sub_path_max_bytes: subPathMaxBytes(v),
    max_file_bytes: size,
    single_put_max_bytes: SINGLE_PUT_MAX_BYTES,
  };
}
