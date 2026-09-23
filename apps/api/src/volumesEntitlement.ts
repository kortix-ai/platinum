// What an organization may do with Volumes, in one object.
//
// The volumes API reads every limit from here and nowhere else. Resolution
// is per key, most specific first:
//
//   limits.org_overrides[org].volumes   (an object, or `false` to switch off)
//   limits.tiers[tier].volumes          (an object, or `false`)
//   VOLUME_TIER_DEFAULTS[tier]
//   VOLUME_TIER_DEFAULTS.free
//
// A key absent at one level inherits from the next, so an override that only
// raises `max_count` keeps every other number of its tier. Within one level a
// key missing from `volumes` falls back to that level's older juicefsVolume*
// key (LEGACY_KEYS), so limits an operator already set that way keep holding. Only an explicit
// `volumes: false` disables the product for an organization; a missing entry
// never does, and neither does anything but an explicit `juicefsVolumes:
// false` on the organization. The deployment switch flags.volumes_enabled still decides
// whether the product is live at all, and flags.juicefs_emergency_write_lock
// still stops every write.

import { cfgBool, cfgJson, K, resolveOrgEntry, VOLUMES_ENTITLEMENT_KEYS } from './config';

export type VolumesEntitlementLimits = {
  max_count: number;
  max_size_gib: number;
  default_size_gib: number;
  max_total_gib: number;
  max_inodes: number;
  max_snapshots_per_volume: number;
  max_mounts_per_sandbox: number;
  /** Live read-write writers of one volume: RW mounts plus open upload sessions. */
  max_writers: number;
  create_per_hour: number;
  snapshot_per_day: number;
};

export type VolumesEntitlement = VolumesEntitlementLimits & {
  enabled: boolean;
  tier: string;
  emergency_write_lock: boolean;
};

const base = {
  max_inodes: 1_000_000, max_snapshots_per_volume: 3, max_mounts_per_sandbox: 4, max_writers: 4,
};

/** Every tier carries a complete, working bundle. Zero disables that one limit's operation. */
export const VOLUME_TIER_DEFAULTS: Record<string, VolumesEntitlementLimits> = {
  free: {
    ...base,
    max_count: 3, max_size_gib: 10, default_size_gib: 5, max_total_gib: 30,
    create_per_hour: 10, snapshot_per_day: 20,
  },
  t1: {
    ...base, max_inodes: 2_000_000, max_snapshots_per_volume: 5, max_mounts_per_sandbox: 6, max_writers: 8,
    max_count: 5, max_size_gib: 25, default_size_gib: 10, max_total_gib: 100,
    create_per_hour: 30, snapshot_per_day: 50,
  },
  t2: {
    ...base, max_inodes: 10_000_000, max_snapshots_per_volume: 10, max_mounts_per_sandbox: 8, max_writers: 16,
    max_count: 10, max_size_gib: 50, default_size_gib: 10, max_total_gib: 500,
    create_per_hour: 60, snapshot_per_day: 100,
  },
  t3: {
    ...base, max_inodes: 25_000_000, max_snapshots_per_volume: 20, max_mounts_per_sandbox: 12, max_writers: 32,
    max_count: 25, max_size_gib: 100, default_size_gib: 25, max_total_gib: 2_000,
    create_per_hour: 120, snapshot_per_day: 200,
  },
  t4: {
    ...base, max_inodes: 50_000_000, max_snapshots_per_volume: 30, max_mounts_per_sandbox: 16, max_writers: 32,
    max_count: 50, max_size_gib: 250, default_size_gib: 25, max_total_gib: 8_000,
    create_per_hour: 240, snapshot_per_day: 400,
  },
  enterprise: {
    ...base, max_inodes: 100_000_000, max_snapshots_per_volume: 50, max_mounts_per_sandbox: 32, max_writers: 64,
    max_count: 100, max_size_gib: 500, default_size_gib: 50, max_total_gib: 20_000,
    create_per_hour: 600, snapshot_per_day: 600,
  },
};

type Layer = Record<string, unknown> | false | undefined;

/** The older per-org / per-tier keys each limit was configured by, most
 *  specific first. The engine-independent capacity keys count only when
 *  positive, as they always have (effectiveVolumeCapacityLimits). */
const LEGACY_KEYS: Partial<Record<keyof VolumesEntitlementLimits, string[]>> = {
  max_count: ['juicefsVolumeMaxCount'],
  max_size_gib: ['juicefsVolumeMaxSizeGiB', 'volumeCapacityMaxGib'],
  default_size_gib: ['volumeCapacityDefaultGib'],
  max_total_gib: ['juicefsVolumeMaxTotalGiB'],
  max_inodes: ['juicefsVolumeMaxInodes'],
  max_snapshots_per_volume: ['juicefsVolumeMaxSnapshotsPerVolume'],
  max_mounts_per_sandbox: ['juicefsVolumeMaxMountedPerSandbox'],
  create_per_hour: ['juicefsVolumeCreatePerHour'],
  snapshot_per_day: ['juicefsVolumeSnapshotPerDay'],
};

function legacyValue(entry: Record<string, unknown> | undefined, keys: string[] | undefined): number | undefined {
  if (!entry || !keys) return undefined;
  for (const key of keys) {
    const value = limitValue(entry[key]);
    if (value !== undefined && (value > 0 || !key.startsWith('volumeCapacity'))) return value;
  }
  return undefined;
}

function asEntry(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

function layerOf(raw: unknown): Layer {
  if (raw === false) return false;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return undefined; // true, a number, or absent: no limits at this level
}

function limitValue(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

/**
 * The pure resolution, separated from where the configuration comes from.
 * `override` and `tierVolumes` are the raw `volumes` values of the org entry
 * and of its tier bundle.
 */
export function resolveVolumesEntitlement(input: {
  tier?: string | null;
  override?: unknown;
  tierVolumes?: unknown;
  /** The whole org override / tier bundle, for the older juicefsVolume* keys. */
  overrideEntry?: unknown;
  tierEntry?: unknown;
  globallyEnabled: boolean;
  emergencyWriteLock?: boolean;
}): VolumesEntitlement {
  const tier = input.tier || 'free';
  const override = layerOf(input.override);
  const tierLayer = layerOf(input.tierVolumes);
  const overrideEntry = asEntry(input.overrideEntry);
  const tierEntry = asEntry(input.tierEntry);
  const defaults = VOLUME_TIER_DEFAULTS[tier] ?? VOLUME_TIER_DEFAULTS.free!;
  const out = {} as VolumesEntitlementLimits;
  for (const key of VOLUMES_ENTITLEMENT_KEYS as readonly (keyof VolumesEntitlementLimits)[]) {
    const legacy = LEGACY_KEYS[key];
    out[key] = limitValue(override ? override[key] : undefined)
      ?? (override !== false ? legacyValue(overrideEntry, legacy) : undefined)
      ?? limitValue(tierLayer ? tierLayer[key] : undefined)
      ?? (tierLayer !== false ? legacyValue(tierEntry, legacy) : undefined)
      ?? defaults[key]
      ?? VOLUME_TIER_DEFAULTS.free![key];
  }
  // A default larger than the maximum would be a create that refuses itself.
  out.default_size_gib = Math.min(out.default_size_gib, out.max_size_gib);
  return {
    ...out,
    tier,
    // The older per-org grant: an organization explicitly withheld JuiceFS stays off.
    enabled: input.globallyEnabled && override !== false && tierLayer !== false && overrideEntry?.juicefsVolumes !== false,
    emergency_write_lock: input.emergencyWriteLock === true,
  };
}

/** The live entitlement of one organization. Never throws. */
export function volumesEntitlement(orgId: string): VolumesEntitlement {
  let entry: Record<string, unknown> = {};
  let tierEntry: Record<string, unknown> | undefined;
  try {
    entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown>;
    const tier = typeof entry.tier === 'string' && entry.tier ? entry.tier : 'free';
    const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
    tierEntry = tiers[tier];
  } catch { /* configuration unreadable: tier defaults */ }
  return resolveVolumesEntitlement({
    tier: typeof entry.tier === 'string' ? entry.tier : null,
    override: entry.volumes,
    tierVolumes: tierEntry?.volumes,
    overrideEntry: entry,
    tierEntry,
    globallyEnabled: cfgBool(K.VOLUMES_ENABLED),
    emergencyWriteLock: cfgBool(K.JUICEFS_EMERGENCY_WRITE_LOCK),
  });
}

/** JuiceFS directory inode quota for a volume of `sizeGib`: 200k inodes per
 *  GiB, at least 1M, never above the entitlement's ceiling. */
export function volumeInodeQuota(sizeGib: number, ent: Pick<VolumesEntitlementLimits, 'max_inodes'>): number {
  return Math.max(1, Math.min(ent.max_inodes, Math.max(1_000_000, sizeGib * 200_000)));
}
