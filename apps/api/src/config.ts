import { juicefsEnvironmentEnabled } from './juicefsEnvironment';
// Runtime config + feature flags, DB-backed so operators can change pricing,
// overcommit thresholds, and flags WITHOUT a code deploy. Design invariants:
//
//   - Fail-safe: accessors NEVER throw and NEVER hit the DB on the hot path.
//     They read an in-memory cache; a missing/invalid/unreachable value falls
//     back to the registry default. So a DB hiccup can't change behavior.
//   - No behavior change at defaults: every default below equals today's
//     hardcoded/env value, so an empty app_config table == current behavior.
//   - No arbitrary keys: only keys in REGISTRY can be read or written, and
//     writes are bounds-checked. A stale/out-of-bounds DB row is ignored
//     (default used) and logged — never applied.
//   - Audited: writes go through the admin API, which records an audit_event.
//
// The cache refreshes every REFRESH_MS and immediately after a write, so a
// change propagates fleet-wide within REFRESH_MS.

import { db } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { isHomeRegion, PT_HOME_REGION } from './cpRegion';
import { appConfig, orgAutoTier } from './db/schema';
import { eq, sql } from 'drizzle-orm';
import { accumulatorsReadiness } from './accumulatorsReadiness';
import { DEFAULT_REGIONS } from './regionsDefault';
import { PT_HOME_REGION as PT_HOME_REGION_FOR_GRANTS } from './cpRegion';
import { DEFAULT_PEER_REPLICA_FANOUT, PEER_REPLICA_FANOUT_HARD_MAX } from './peerReplicaPolicy';
import { closeOpenSegments } from './billingSegmentWriter';
import { capabilityLost } from './capabilityLoss';

type CfgType = 'number' | 'boolean' | 'string' | 'json';
interface CfgDef {
  type: CfgType;
  default: number | boolean | string | object;
  min?: number;
  max?: number;
  category: string;
  description: string;
  /**
   * Per-key SHAPE check, run after the coarse type/bounds test passes. Return an
   * operator-readable error message, or null when the value is acceptable.
   *
   * This exists because `type:'json'` only ever asserted "is a non-null object",
   * which let structurally broken money config through: a credit pack with
   * `bonus_pct:"oops"` charged the card and granted NaN → zero credit (the
   * webhook still 200s, so Stripe never retries and the money is simply gone),
   * and `bonus_pct:1e9` granted $100,000,010 for $10. Enforced on BOTH the write
   * path (setConfig → 400) and the load path (a bad row is ignored + logged, and
   * the code default is used — fail-safe, same as an out-of-bounds number).
   */
  validate?: (v: unknown) => string | null;
}

// ── shape validators ───────────────────────────────────────────────────────
// Pure, exported for tests. Each returns null when the value is fine, else an
// operator-readable reason. They must be TOTAL: any input, including strings,
// null, nested junk and NaN, has to produce a message rather than throw.

const isFinNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const j = (v: unknown) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

/**
 * billing.credit_packs — the array the dashboard renders and the Stripe checkout
 * prices from. Every field is load-bearing on a money path, so all of them are
 * checked: a non-string/empty `id` breaks pack lookup at claim time, a duplicate
 * `id` makes which-pack-you-bought ambiguous, a non-positive/non-finite `usd`
 * mints a bogus Checkout line, and a non-finite or out-of-range `bonus_pct`
 * either grants NOTHING for a real charge (NaN) or grants an absurd fortune.
 */
export function validateCreditPacks(v: unknown): string | null {
  if (!Array.isArray(v)) return `must be an ARRAY of packs [{"id":"starter","usd":10}], got ${j(v)}`;
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const p = v[i] as any;
    const at = `credit_packs[${i}]`;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) return `${at} must be an object, got ${j(p)}`;
    if (typeof p.id !== 'string' || p.id.trim() === '') return `${at}.id must be a non-empty string, got ${j(p.id)}`;
    if (seen.has(p.id)) return `${at}.id ${j(p.id)} is a DUPLICATE — pack ids must be unique (a purchase is claimed by id)`;
    seen.add(p.id);
    if (!isFinNum(p.usd) || p.usd <= 0) return `${at} (${p.id}).usd must be a finite number > 0, got ${j(p.usd)}`;
    if ('bonus_pct' in p && p.bonus_pct !== undefined) {
      if (!isFinNum(p.bonus_pct)) {
        return `${at} (${p.id}).bonus_pct must be a finite NUMBER in [0, 100] (or omit the field), got ${j(p.bonus_pct)}`
          + ' — a non-numeric bonus makes the granted credit NaN, so the customer is charged in full and receives ZERO credit';
      }
      if (p.bonus_pct < 0 || p.bonus_pct > 100) {
        return `${at} (${p.id}).bonus_pct must be within [0, 100], got ${p.bonus_pct}`
          + ' — a negative bonus grants less than was paid, and an oversized one grants a fortune for pocket change';
      }
    }
  }
  return null;
}

/** billing.custom_amount — the "enter any amount" top-up bounds. */
export function validateCustomAmount(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return `must be an object {"enabled":bool,"min_usd":N,"max_usd":M}, got ${j(v)}`;
  }
  const o = v as any;
  if (typeof o.enabled !== 'boolean') return `.enabled must be a boolean, got ${j(o.enabled)}`;
  if (!isFinNum(o.min_usd) || o.min_usd <= 0) return `.min_usd must be a finite number > 0, got ${j(o.min_usd)}`;
  if (!isFinNum(o.max_usd)) return `.max_usd must be a finite number, got ${j(o.max_usd)}`;
  if (o.max_usd < o.min_usd) return `.max_usd (${o.max_usd}) must be >= .min_usd (${o.min_usd})`;
  return null;
}

/** billing.enforce_org_allowlist — org ids only; anything else is a typo. */
export function validateOrgIdList(v: unknown): string | null {
  if (!Array.isArray(v)) return `must be an ARRAY of org ids ["org_..."], got ${j(v)}`;
  for (let i = 0; i < v.length; i++) {
    const s = v[i];
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) {
      return `entry [${i}] must be an org id matching /^[A-Za-z0-9_-]+$/, got ${j(s)}`;
    }
  }
  return null;
}

/** billing.tier_upgrade_mode — exactly "observe" or "enforce" (nothing else). */
export function validateTierMode(v: unknown): string | null {
  if (v !== 'observe' && v !== 'enforce') return `must be exactly "observe" or "enforce", got ${j(v)}`;
  return null;
}

/** billing.tier_eligibility_started_at — "" (no cutoff) or an ISO-8601 timestamp. */
export function validateEligibilityStartedAt(v: unknown): string | null {
  if (typeof v !== 'string') return `must be a string ("" for no cutoff, else an ISO-8601 timestamp), got ${j(v)}`;
  if (v.trim() === '') return null;
  if (!Number.isFinite(Date.parse(v))) return `must be "" or a valid ISO-8601 timestamp, got ${j(v)}`;
  return null;
}

/** billing.tier_ladder — ordered rungs [{tier,rank,requires}]; fail closed on any malformation. */
// Fields that MUST be a non-negative finite number when present. Deliberately
// not an exhaustive schema: see the note on unknown fields below.
const TIER_NUMERIC_FIELDS = new Set([
  'inflight', 'templates', 'sandboxes', 'maxCpu', 'maxRamMb', 'maxDiskGb',
  'maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb',
  'maxRetentionDays', 'auditMaxRows', 'auditMaxAgeDays',
  // Without this, validateTiers/validateOrgOverrides accept a string or a
  // boolean here, and orgTemplateSizeCapMb's Number() coercion turns `true`
  // into a 1 MB cap that rejects every build the org attempts.
  'maxTemplateSizeMb',
  'sharedVolumeMaxCount', 'sharedVolumeMaxSizeGiB', 'sharedVolumeMaxTotalGiB',
  'sharedVolumeMaxSnapshotsPerVolume', 'sharedVolumeMaxMountedPerSandbox',
  'sharedVolumeMaxRwAttachments', 'sharedVolumeCreatePerMinute',
  'sharedVolumeCreatePerHour', 'sharedVolumeSnapshotPerTenMinutes', 'sharedVolumeSnapshotPerDay',
  // JuiceFS is independently admitted. A zero in every one of these fields is
  // deliberately DISABLED, never "unlimited"; the feature requires explicit deployment configuration
  // until its host fleet and filesystem bootstrap are proven compatible.
  'juicefsVolumeMaxCount', 'juicefsVolumeMaxSizeGiB', 'juicefsVolumeMaxTotalGiB',
  'juicefsVolumeMaxInodes', 'juicefsVolumeDefaultInodes', 'juicefsVolumeMaxSnapshotsPerVolume',
  'juicefsSnapshotMaxTotalGiB', 'juicefsSnapshotMaxTotalInodes', 'juicefsSnapshotRetentionDays',
  'juicefsVolumeMaxMountedPerSandbox', 'juicefsVolumeMaxRwAttachments',
  'juicefsVolumeCreatePerMinute', 'juicefsVolumeCreatePerHour',
  'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
  // Canonical Git repositories live under the hidden JuiceFS system namespace,
  // outside a volume's directory quota. These explicit limits are therefore
  // mandatory hard-admission inputs; zero means Git workspace creation is off.
  'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB',
  'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes',
  'localVolumeMaxCount', 'localVolumeMaxSizeGiB', 'localVolumeMaxTotalGiB',
  'localVolumeMaxSnapshotsPerVolume', 'localVolumeMaxMountedPerSandbox',
  'localVolumeCreatePerMinute', 'localVolumeCreatePerHour',
  'localVolumeSnapshotPerTenMinutes', 'localVolumeSnapshotPerDay',
  // Engine-independent customer-facing capacity policy. Both carry GiB (2^30
  // bytes), which is what the `Gib` suffix means everywhere in this file.
  'volumeCapacityMaxGib', 'volumeCapacityDefaultGib',
]);

// Per-org feature gates that live in the SAME map and are booleans, not caps:
// appsEnabled() reads `apps !== false` and volumesEnabled() reads
// `volumes !== false` (config.ts, and the flags.apps_enabled /
// flags.volumes_enabled descriptions). A validator that only understood numbers
// would reject the documented dark-launch value {"apps": false}.
const TIER_BOOL_OR_NUMERIC_FIELDS = new Set(['apps', 'volumes']);

/** The limits a `volumes` object may carry, in an org override or a tier
 *  bundle (volumesEntitlement.ts). `volumes` also still accepts the boolean
 *  gate every older reader understands. */
export const VOLUMES_ENTITLEMENT_KEYS = [
  'max_count', 'max_size_gib', 'default_size_gib', 'max_total_gib', 'max_inodes',
  'max_snapshots_per_volume', 'max_mounts_per_sandbox', 'max_writers', 'create_per_hour', 'snapshot_per_day',
] as const;
const TIER_BOOLEAN_FIELDS = new Set([
  'sharedVolumes', 'localVolumes', 'sharedVolumeAllowRwMount', 'localVolumeAllowCreate',
  // juicefsVolumes is the per-org grant juicefsVolumesEnabled() reads, and it
  // is mandatory — the feature is off for every organization without it. It
  // was the one product grant that was neither validated as a boolean nor
  // writable through the scoped patch API.
  // juicefsVolumeAllowConcurrentWriters is NOT juicefsVolumeAllowRwMount. The
  // first admits a SECOND simultaneous writer to one volume, which the storage
  // stack cannot make safe (no atomic O_APPEND across clients, no advisory
  // locks inside a guest). It is a separate, explicit grant so nobody turns it
  // on by raising a capacity number.
  'juicefsVolumes', 'juicefsVolumeAllowRwMount', 'juicefsVolumeAllowConcurrentWriters',
]);

// Fields which the Admin UI may patch on one organization.  This is deliberately
// an allow-list for *writes*, while validateOrgOverrides remains forward
// compatible for values already stored by a newer control plane.  A scoped
// patch never deletes or overwrites an unknown field.
export const ORG_OVERRIDE_PATCH_FIELDS = new Set([
  'tier',
  // A region is granted per org (orgGrantedRegions). Without this the grant can
  // only be written by replacing limits.org_overrides whole — a read-modify-write
  // across every org's settings — so the capability existed and was unusable.
  'regions',
  'apps', 'volumes', 'sharedVolumes', 'localVolumes',
  'inflight', 'templates', 'sandboxes', 'maxCpu', 'maxRamMb', 'maxDiskGb',
  'maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb', 'maxRetentionDays',
  'auditMaxRows', 'auditMaxAgeDays', 'maxTemplateSizeMb',
  'sharedVolumeMaxCount', 'sharedVolumeMaxSizeGiB', 'sharedVolumeMaxTotalGiB',
  'sharedVolumeMaxSnapshotsPerVolume', 'sharedVolumeMaxMountedPerSandbox',
  'sharedVolumeMaxRwAttachments', 'sharedVolumeAllowRwMount',
  'sharedVolumeCreatePerMinute', 'sharedVolumeCreatePerHour',
  'sharedVolumeSnapshotPerTenMinutes', 'sharedVolumeSnapshotPerDay',
  'localVolumeMaxCount', 'localVolumeMaxSizeGiB', 'localVolumeMaxTotalGiB',
  'localVolumeMaxSnapshotsPerVolume', 'localVolumeMaxMountedPerSandbox',
  'localVolumeAllowCreate', 'localVolumeCreatePerMinute',
  'localVolumeCreatePerHour', 'localVolumeSnapshotPerTenMinutes',
  'localVolumeSnapshotPerDay',
  // Engine-independent capacity policy. A per-org entry may RAISE or LOWER the
  // effective maximum; the global key is only the default.
  'volumeCapacityMaxGib', 'volumeCapacityDefaultGib',
  // JuiceFS. Every field below was missing, so this endpoint answered
  // `field "juicefsVolumeMaxRwAttachments" is not patchable` for all of them
  // while the whole-map PUT is 409-refused by design — leaving direct SQL as
  // the only way to move a JuiceFS limit on one organization. The values are
  // validated exactly as the rest of the map is: TIER_NUMERIC_FIELDS bounds
  // the numbers, TIER_BOOLEAN_FIELDS the two grants, and the bundle rules
  // below check them against each other before anything is written.
  'juicefsVolumes',
  'juicefsVolumeMaxCount', 'juicefsVolumeMaxSizeGiB', 'juicefsVolumeMaxTotalGiB',
  'juicefsVolumeMaxInodes', 'juicefsVolumeDefaultInodes', 'juicefsVolumeMaxSnapshotsPerVolume',
  'juicefsSnapshotMaxTotalGiB', 'juicefsSnapshotMaxTotalInodes', 'juicefsSnapshotRetentionDays',
  'juicefsVolumeMaxMountedPerSandbox', 'juicefsVolumeMaxRwAttachments',
  'juicefsVolumeAllowRwMount', 'juicefsVolumeAllowConcurrentWriters',
  'juicefsVolumeCreatePerMinute', 'juicefsVolumeCreatePerHour',
  'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
  'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB',
  'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes',
]);

/**
 * Why unknown fields are ACCEPTED here.
 *
 * configValidationError is not only the write gate — loadConfig runs it on every
 * refresh and, when it fails, drops THE WHOLE KEY and falls back to the code
 * default. So an over-strict validator does not reject one bad entry, it
 * silently reverts every org's overrides (or every tier) platform-wide, on a
 * console.warn. That is a far worse outcome than the typo it would have caught,
 * and this list falling behind the code is not hypothetical: `apps`, `volumes`
 * and `sandboxes` are all live fields that an "exhaustive" list missed.
 *
 * So: validate the VALUE of fields we know, and the overall shape. Do not
 * pretend to own the field set.
 */
/**
 * Outer bound on what Admin configuration may express for Local Volumes.
 *
 * A tier default can be lowered freely; nothing may raise a cap past these.
 * They exist because the Admin panel is a live write path into scheduling
 * authority over physical host disks: a fat-fingered 100000 in a tier bundle
 * must be refused at the config gate, not discovered when a host fills.
 */
export const LOCAL_VOLUME_HARD_CEILINGS = {
  localVolumeMaxCount: 100,
  localVolumeMaxTotalGiB: 1_024,
  localVolumeMaxSizeGiB: 500,
  localVolumeMaxSnapshotsPerVolume: 20,
  localVolumeMaxMountedPerSandbox: 16,
  localVolumeCreatePerMinute: 10,
  localVolumeCreatePerHour: 100,
  localVolumeSnapshotPerTenMinutes: 10,
  localVolumeSnapshotPerDay: 100,
} as const;

/**
 * Outer bound on the customer-facing capacity policy, in GiB (2^30 bytes).
 *
 * 8192 is not a round number picked for looks: it is exactly what the public
 * `size_gb` request schema accepts (`z.number().int().min(1).max(8192)`), so a
 * configured maximum above it would be a limit no request could ever reach —
 * an admin control that silently does nothing. Keeping the two equal means the
 * Admin panel can never express a capacity the API would reject anyway.
 */
export const VOLUME_CAPACITY_HARD_CEILINGS = {
  volumeCapacityMaxGib: 8_192,
  volumeCapacityDefaultGib: 8_192,
} as const;

/** A pre-filled default larger than the maximum is a form that cannot submit. */
function volumeCapacityBundleError(at: string, bundle: Record<string, unknown>): string | null {
  const maximum = bundle.volumeCapacityMaxGib;
  const preset = bundle.volumeCapacityDefaultGib;
  if (typeof maximum === 'number' && typeof preset === 'number' && preset > maximum) {
    return `${at}.volumeCapacityDefaultGib cannot exceed volumeCapacityMaxGib`;
  }
  // Same rule for the inode pre-fill: a create form offering more inodes than
  // admission will accept is a form whose default value the next call refuses.
  const inodeMaximum = bundle.juicefsVolumeMaxInodes;
  const inodePreset = bundle.juicefsVolumeDefaultInodes;
  if (typeof inodeMaximum === 'number' && typeof inodePreset === 'number' && inodePreset > inodeMaximum) {
    return `${at}.juicefsVolumeDefaultInodes cannot exceed juicefsVolumeMaxInodes`;
  }
  return null;
}

function localVolumeBundleError(at: string, bundle: Record<string, unknown>): string | null {
  const num = (f: string) => (typeof bundle[f] === 'number' ? bundle[f] as number : undefined);
  const perVolume = num('localVolumeMaxSizeGiB');
  const total = num('localVolumeMaxTotalGiB');
  if (perVolume !== undefined && total !== undefined && perVolume > total) {
    return `${at}.localVolumeMaxSizeGiB cannot exceed localVolumeMaxTotalGiB`;
  }
  const perMinute = num('localVolumeCreatePerMinute');
  const perHour = num('localVolumeCreatePerHour');
  if (perMinute !== undefined && perHour !== undefined && perMinute > perHour) {
    return `${at}.localVolumeCreatePerMinute cannot exceed localVolumeCreatePerHour`;
  }
  const snapTen = num('localVolumeSnapshotPerTenMinutes');
  const snapDay = num('localVolumeSnapshotPerDay');
  if (snapTen !== undefined && snapDay !== undefined && snapTen > snapDay) {
    return `${at}.localVolumeSnapshotPerTenMinutes cannot exceed localVolumeSnapshotPerDay`;
  }
  return null;
}

function checkLimitField(at: string, field: string, raw: unknown): string | null {
  if (TIER_BOOLEAN_FIELDS.has(field)) {
    if (typeof raw === 'boolean') return null;
    return `${at}.${field} must be a boolean, got ${j(raw)}`;
  }
  if (TIER_BOOL_OR_NUMERIC_FIELDS.has(field)) {
    if (typeof raw === 'boolean') return null;
    if (field === 'volumes' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!(VOLUMES_ENTITLEMENT_KEYS as readonly string[]).includes(key)) return `${at}.volumes.${key} is not a known volume limit`;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return `${at}.volumes.${key} must be a non-negative safe integer, got ${j(value)}`;
      }
      return null;
    }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return null;
    return `${at}.${field} must be a boolean or a non-negative finite number, got ${j(raw)}`;
  }
  if (TIER_NUMERIC_FIELDS.has(field)) {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
      return `${at}.${field} must be a non-negative safe integer, got ${j(raw)}`;
    }
    const maximums: Record<string, number> = {
      // Local Volumes are sparse files on ONE host's data disk. Unlike a
      // Shared Volume (whose bytes live in an object store that no single
      // sandbox host has to survive), an over-generous Local cap is a direct
      // route to filling a box and taking every sandbox on it down with it.
      // These ceilings are the outer bound Admin configuration may express;
      // per-tier defaults sit far below them.
      localVolumeMaxCount: LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxCount,
      localVolumeMaxSizeGiB: LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxSizeGiB,
      localVolumeMaxTotalGiB: LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxTotalGiB,
      localVolumeMaxSnapshotsPerVolume: LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxSnapshotsPerVolume,
      localVolumeMaxMountedPerSandbox: LOCAL_VOLUME_HARD_CEILINGS.localVolumeMaxMountedPerSandbox,
      localVolumeCreatePerMinute: LOCAL_VOLUME_HARD_CEILINGS.localVolumeCreatePerMinute,
      localVolumeCreatePerHour: LOCAL_VOLUME_HARD_CEILINGS.localVolumeCreatePerHour,
      localVolumeSnapshotPerTenMinutes: LOCAL_VOLUME_HARD_CEILINGS.localVolumeSnapshotPerTenMinutes,
      localVolumeSnapshotPerDay: LOCAL_VOLUME_HARD_CEILINGS.localVolumeSnapshotPerDay,
      sharedVolumeMaxCount: 1_000,
      sharedVolumeMaxSizeGiB: 8_192,
      sharedVolumeMaxTotalGiB: 65_536,
      sharedVolumeMaxSnapshotsPerVolume: 100,
      sharedVolumeMaxMountedPerSandbox: 32,
      sharedVolumeMaxRwAttachments: 1,
      sharedVolumeCreatePerMinute: 1_000,
      sharedVolumeCreatePerHour: 10_000,
      sharedVolumeSnapshotPerTenMinutes: 1_000,
      sharedVolumeSnapshotPerDay: 10_000,
      juicefsVolumeMaxCount: 1_000,
      juicefsVolumeMaxSizeGiB: 8_192,
      juicefsVolumeMaxTotalGiB: 65_536,
      juicefsVolumeMaxInodes: 100_000_000,
      juicefsVolumeDefaultInodes: 100_000_000,
      juicefsVolumeMaxSnapshotsPerVolume: 100,
      juicefsSnapshotMaxTotalGiB: 65_536,
      juicefsSnapshotMaxTotalInodes: 100_000_000,
      juicefsSnapshotRetentionDays: 30,
      juicefsVolumeMaxMountedPerSandbox: 32,
      juicefsVolumeMaxRwAttachments: 32,
      juicefsVolumeCreatePerMinute: 1_000,
      juicefsVolumeCreatePerHour: 10_000,
      juicefsVolumeSnapshotPerTenMinutes: 1_000,
      juicefsVolumeSnapshotPerDay: 10_000,
      juicefsGitProjectMaxCount: 1_000,
      juicefsGitProjectMaxSizeGiB: 8_192,
      juicefsGitProjectMaxTotalGiB: 65_536,
      juicefsGitProjectMaxInodes: 100_000_000,
      // Same outer bound as the `size_gb` wire field accepts. A per-org
      // override may raise the effective maximum above the global default,
      // but never past what the request schema can carry.
      volumeCapacityMaxGib: VOLUME_CAPACITY_HARD_CEILINGS.volumeCapacityMaxGib,
      volumeCapacityDefaultGib: VOLUME_CAPACITY_HARD_CEILINGS.volumeCapacityDefaultGib,
    };
    if (maximums[field] !== undefined && raw > maximums[field]!) {
      return `${at}.${field} exceeds the hard safety maximum ${maximums[field]}`;
    }
  }
  return null;
}

function sharedVolumeBundleError(at: string, bundle: Record<string, unknown>): string | null {
  const perVolume = bundle.sharedVolumeMaxSizeGiB;
  const total = bundle.sharedVolumeMaxTotalGiB;
  if (typeof perVolume === 'number' && typeof total === 'number' && perVolume > total) {
    return `${at}.sharedVolumeMaxSizeGiB cannot exceed sharedVolumeMaxTotalGiB`;
  }
  const mounted = bundle.sharedVolumeMaxMountedPerSandbox;
  const rw = bundle.sharedVolumeMaxRwAttachments;
  if (typeof mounted === 'number' && typeof rw === 'number' && rw > mounted) {
    return `${at}.sharedVolumeMaxRwAttachments cannot exceed sharedVolumeMaxMountedPerSandbox`;
  }
  const perMinute = bundle.sharedVolumeCreatePerMinute;
  const perHour = bundle.sharedVolumeCreatePerHour;
  if (typeof perMinute === 'number' && typeof perHour === 'number' && perMinute > perHour) {
    return `${at}.sharedVolumeCreatePerMinute cannot exceed sharedVolumeCreatePerHour`;
  }
  return null;
}

function juicefsVolumeBundleError(at: string, bundle: Record<string, unknown>): string | null {
  const perVolume = bundle.juicefsVolumeMaxSizeGiB;
  const total = bundle.juicefsVolumeMaxTotalGiB;
  if (typeof perVolume === 'number' && typeof total === 'number' && perVolume > total) {
    return `${at}.juicefsVolumeMaxSizeGiB cannot exceed juicefsVolumeMaxTotalGiB`;
  }
  // juicefsVolumeMaxRwAttachments and juicefsVolumeMaxMountedPerSandbox are
  // NOT comparable, and the rule that compared them capped the headline
  // capability with an unrelated number.
  //
  //   juicefsVolumeMaxRwAttachments   — how many read-write attachments ONE
  //                                     VOLUME may carry at once, across every
  //                                     sandbox and every host
  //                                     (juicefsRwAttachmentCapExceededVolume)
  //   juicefsVolumeMaxMountedPerSandbox — how many volumes ONE SANDBOX may
  //                                     mount at once
  //
  // "many sandboxes writing one volume" is the whole point of a shared
  // filesystem, and refusing rw > mounted meant an organization that mounts one
  // volume per sandbox could never have more than one writer for it. Each field
  // is bounded on its own by the hard safety maximum above; there is no
  // relationship between them to enforce.
  const perMinute = bundle.juicefsVolumeCreatePerMinute;
  const perHour = bundle.juicefsVolumeCreatePerHour;
  if (typeof perMinute === 'number' && typeof perHour === 'number' && perMinute > perHour) {
    return `${at}.juicefsVolumeCreatePerMinute cannot exceed juicefsVolumeCreatePerHour`;
  }
  const snapTen = bundle.juicefsVolumeSnapshotPerTenMinutes;
  const snapDay = bundle.juicefsVolumeSnapshotPerDay;
  if (typeof snapTen === 'number' && typeof snapDay === 'number' && snapTen > snapDay) {
    return `${at}.juicefsVolumeSnapshotPerTenMinutes cannot exceed juicefsVolumeSnapshotPerDay`;
  }
  const snapshotGiB = bundle.juicefsSnapshotMaxTotalGiB;
  if (typeof snapshotGiB === 'number' && snapshotGiB > 65_536) {
    return `${at}.juicefsSnapshotMaxTotalGiB exceeds the Development safety ceiling`;
  }
  const gitProject = bundle.juicefsGitProjectMaxSizeGiB;
  const gitProjectTotal = bundle.juicefsGitProjectMaxTotalGiB;
  if (typeof gitProject === 'number' && typeof gitProjectTotal === 'number' && gitProject > gitProjectTotal) {
    return `${at}.juicefsGitProjectMaxSizeGiB cannot exceed juicefsGitProjectMaxTotalGiB`;
  }
  const retention = bundle.juicefsSnapshotRetentionDays;
  if (typeof retention === 'number' && retention > 30) {
    return `${at}.juicefsSnapshotRetentionDays exceeds the Development safety ceiling`;
  }
  // Concurrent writers are writers. Storing the grant without the RW grant
  // would look applied while admitting nothing, which is the exact failure
  // mode the tier validator exists to prevent.
  if (bundle.juicefsVolumeAllowConcurrentWriters === true && bundle.juicefsVolumeAllowRwMount === false) {
    return `${at}.juicefsVolumeAllowConcurrentWriters requires juicefsVolumeAllowRwMount`;
  }
  return null;
}

/**
 * Per-tier Local Volume policy.
 *
 * Deliberately far more conservative than the Shared Volume table above. A
 * Local Volume is a sparse ext4 file pinned to ONE host's data disk: its
 * declared size is scheduling authority over physical capacity that every
 * other sandbox on that box shares, and a snapshot is a second full-size
 * reservation. Zero always means DISABLED, never unlimited.
 */
export const LOCAL_VOLUME_TIER_DEFAULTS = {
  free: {
    localVolumeMaxCount: 0, localVolumeMaxTotalGiB: 0, localVolumeMaxSizeGiB: 0,
    localVolumeMaxSnapshotsPerVolume: 0, localVolumeMaxMountedPerSandbox: 0,
    localVolumeCreatePerMinute: 0, localVolumeCreatePerHour: 0,
    localVolumeSnapshotPerTenMinutes: 0, localVolumeSnapshotPerDay: 0,
    localVolumeAllowCreate: false,
  },
  t1: {
    localVolumeMaxCount: 1, localVolumeMaxTotalGiB: 5, localVolumeMaxSizeGiB: 5,
    localVolumeMaxSnapshotsPerVolume: 0, localVolumeMaxMountedPerSandbox: 1,
    localVolumeCreatePerMinute: 1, localVolumeCreatePerHour: 3,
    localVolumeSnapshotPerTenMinutes: 0, localVolumeSnapshotPerDay: 0,
    localVolumeAllowCreate: true,
  },
  t2: {
    localVolumeMaxCount: 2, localVolumeMaxTotalGiB: 20, localVolumeMaxSizeGiB: 10,
    localVolumeMaxSnapshotsPerVolume: 1, localVolumeMaxMountedPerSandbox: 2,
    localVolumeCreatePerMinute: 1, localVolumeCreatePerHour: 5,
    localVolumeSnapshotPerTenMinutes: 1, localVolumeSnapshotPerDay: 2,
    localVolumeAllowCreate: true,
  },
  t3: {
    localVolumeMaxCount: 5, localVolumeMaxTotalGiB: 100, localVolumeMaxSizeGiB: 25,
    localVolumeMaxSnapshotsPerVolume: 2, localVolumeMaxMountedPerSandbox: 4,
    localVolumeCreatePerMinute: 1, localVolumeCreatePerHour: 10,
    localVolumeSnapshotPerTenMinutes: 1, localVolumeSnapshotPerDay: 5,
    localVolumeAllowCreate: true,
  },
  t4: {
    localVolumeMaxCount: 10, localVolumeMaxTotalGiB: 250, localVolumeMaxSizeGiB: 50,
    localVolumeMaxSnapshotsPerVolume: 3, localVolumeMaxMountedPerSandbox: 6,
    localVolumeCreatePerMinute: 1, localVolumeCreatePerHour: 10,
    localVolumeSnapshotPerTenMinutes: 1, localVolumeSnapshotPerDay: 5,
    localVolumeAllowCreate: true,
  },
  enterprise: {
    localVolumeMaxCount: 20, localVolumeMaxTotalGiB: 1_000, localVolumeMaxSizeGiB: 100,
    localVolumeMaxSnapshotsPerVolume: 5, localVolumeMaxMountedPerSandbox: 8,
    localVolumeCreatePerMinute: 2, localVolumeCreatePerHour: 20,
    localVolumeSnapshotPerTenMinutes: 2, localVolumeSnapshotPerDay: 10,
    localVolumeAllowCreate: true,
  },
} as const;

export const SHARED_VOLUME_TIER_DEFAULTS = {
  free: {
    sharedVolumeMaxCount: 0, sharedVolumeMaxTotalGiB: 0, sharedVolumeMaxSizeGiB: 0,
    sharedVolumeMaxSnapshotsPerVolume: 0, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 0, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 0, sharedVolumeCreatePerHour: 0, sharedVolumeSnapshotPerTenMinutes: 0, sharedVolumeSnapshotPerDay: 0,
  },
  t1: {
    sharedVolumeMaxCount: 1, sharedVolumeMaxTotalGiB: 5, sharedVolumeMaxSizeGiB: 5,
    sharedVolumeMaxSnapshotsPerVolume: 0, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 0, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 2, sharedVolumeCreatePerHour: 10, sharedVolumeSnapshotPerTenMinutes: 0, sharedVolumeSnapshotPerDay: 0,
  },
  t2: {
    sharedVolumeMaxCount: 3, sharedVolumeMaxTotalGiB: 50, sharedVolumeMaxSizeGiB: 25,
    sharedVolumeMaxSnapshotsPerVolume: 3, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 1, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 2, sharedVolumeCreatePerHour: 10, sharedVolumeSnapshotPerTenMinutes: 1, sharedVolumeSnapshotPerDay: 5,
  },
  t3: {
    sharedVolumeMaxCount: 10, sharedVolumeMaxTotalGiB: 250, sharedVolumeMaxSizeGiB: 100,
    sharedVolumeMaxSnapshotsPerVolume: 3, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 1, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 2, sharedVolumeCreatePerHour: 10, sharedVolumeSnapshotPerTenMinutes: 1, sharedVolumeSnapshotPerDay: 5,
  },
  t4: {
    sharedVolumeMaxCount: 20, sharedVolumeMaxTotalGiB: 1024, sharedVolumeMaxSizeGiB: 250,
    sharedVolumeMaxSnapshotsPerVolume: 3, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 1, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 2, sharedVolumeCreatePerHour: 10, sharedVolumeSnapshotPerTenMinutes: 1, sharedVolumeSnapshotPerDay: 5,
  },
  enterprise: {
    sharedVolumeMaxCount: 50, sharedVolumeMaxTotalGiB: 5120, sharedVolumeMaxSizeGiB: 500,
    sharedVolumeMaxSnapshotsPerVolume: 3, sharedVolumeMaxMountedPerSandbox: 4,
    sharedVolumeMaxRwAttachments: 1, sharedVolumeAllowRwMount: false,
    sharedVolumeCreatePerMinute: 2, sharedVolumeCreatePerHour: 10, sharedVolumeSnapshotPerTenMinutes: 1, sharedVolumeSnapshotPerDay: 5,
  },
} as const;

/**
 * Per-tier JuiceFS policy. Every tier carries a real, working bundle: a fresh
 * organization with no override inherits `juicefsVolumes: true` from its tier
 * (or from `free`, the fallback for an org with no tier at all), so it can
 * create a volume and attach it read-write without an operator granting it.
 * The deployment-wide switches (the JuiceFS environment, flags.volumes_enabled,
 * flags.juicefs_volumes_enabled, flags.juicefs_multi_rw_enabled) still decide
 * whether the product is live at all; this table only decides how much of it
 * each organization gets. Zero still means DISABLED, never unlimited, so an
 * operator can switch one organization off with an explicit override.
 *
 * How the numbers were chosen:
 *   - Count, per-volume size and aggregate size step up with the compute tiers
 *     alongside them (free 10 GiB of sandbox disk ... enterprise uncapped) and
 *     with the Shared Volume table above. Aggregate = count x per-volume size on
 *     the small tiers, so the ceilings never contradict each other; the larger
 *     tiers get an aggregate below that product, since few tenants fill every
 *     slot at maximum size. The engine-independent volumeCapacityMaxGib policy
 *     still bounds what any single create may ask for.
 *   - Inodes: 1M on free is well past a large source tree plus its build output;
 *     paying tiers scale up to the 100M hard ceiling on enterprise. The advisory
 *     pre-fill stays at the global 1M default, which every tier admits.
 *   - Mounted-per-sandbox covers a realistic workspace (code + data + cache
 *     volumes) on free and grows with sandbox size.
 *   - Read-write attachments per volume are above 1 on EVERY tier so that
 *     many-writer workloads become possible the moment concurrent writers are
 *     safe to grant. Until then juicefsEffectiveRwAttachmentCap() holds the
 *     effective cap at one writer whatever this number says.
 *   - Snapshot counts, aggregate snapshot capacity/inodes and retention match
 *     the volume allowance (retention capped at the 30-day safety ceiling).
 *   - Rates are generous enough for scripted setup and low enough that a loop
 *     cannot flood the metadata engine; per-minute <= per-hour and
 *     per-ten-minutes <= per-day on every tier, as the bundle validator requires.
 *   - Git project limits mirror the volume limits at roughly half scale; the
 *     feature itself stays behind flags.juicefs_git_workspaces_enabled.
 */
// juicefsVolumeAllowConcurrentWriters is DELIBERATELY FALSE ON EVERY TIER. Do not flip this without the atomic-replace
// primitive being deployed and published to customers. Two sandboxes writing
// one file on a JuiceFS volume silently lose and tear writes: neither the
// JuiceFS client (cross-host) nor virtio-fs (same-host, guest-to-guest) makes
// O_APPEND atomic, and the guest cannot fall back to flock/fcntl because those
// do not cross the virtio-fs boundary. Measured: two sandboxes appending to one
// file lose 24-38% of appends with every write returning success. Granting this
// fleet-wide would be silent customer data loss. An individual organization may
// still be granted it knowingly through an explicit override. It is spelled out
// on every tier below, rather than inherited, so the refusal is visible where
// the rest of each bundle is read.

export const JUICEFS_VOLUME_TIER_DEFAULTS = {
  free: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 3, juicefsVolumeMaxSizeGiB: 10, juicefsVolumeMaxTotalGiB: 30,
    juicefsVolumeMaxInodes: 1_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 3,
    juicefsSnapshotMaxTotalGiB: 30, juicefsSnapshotMaxTotalInodes: 1_000_000, juicefsSnapshotRetentionDays: 7,
    juicefsVolumeMaxMountedPerSandbox: 4, juicefsVolumeMaxRwAttachments: 2,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 2, juicefsVolumeCreatePerHour: 10,
    juicefsVolumeSnapshotPerTenMinutes: 2, juicefsVolumeSnapshotPerDay: 20,
    juicefsGitProjectMaxCount: 3, juicefsGitProjectMaxSizeGiB: 5,
    juicefsGitProjectMaxTotalGiB: 15, juicefsGitProjectMaxInodes: 500_000,
  },
  t1: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 5, juicefsVolumeMaxSizeGiB: 25, juicefsVolumeMaxTotalGiB: 100,
    juicefsVolumeMaxInodes: 2_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 5,
    juicefsSnapshotMaxTotalGiB: 100, juicefsSnapshotMaxTotalInodes: 2_000_000, juicefsSnapshotRetentionDays: 14,
    juicefsVolumeMaxMountedPerSandbox: 6, juicefsVolumeMaxRwAttachments: 4,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 3, juicefsVolumeCreatePerHour: 30,
    juicefsVolumeSnapshotPerTenMinutes: 3, juicefsVolumeSnapshotPerDay: 50,
    juicefsGitProjectMaxCount: 5, juicefsGitProjectMaxSizeGiB: 10,
    juicefsGitProjectMaxTotalGiB: 50, juicefsGitProjectMaxInodes: 1_000_000,
  },
  t2: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 10, juicefsVolumeMaxSizeGiB: 50, juicefsVolumeMaxTotalGiB: 500,
    juicefsVolumeMaxInodes: 10_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 10,
    juicefsSnapshotMaxTotalGiB: 500, juicefsSnapshotMaxTotalInodes: 10_000_000, juicefsSnapshotRetentionDays: 30,
    juicefsVolumeMaxMountedPerSandbox: 8, juicefsVolumeMaxRwAttachments: 8,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 5, juicefsVolumeCreatePerHour: 60,
    juicefsVolumeSnapshotPerTenMinutes: 5, juicefsVolumeSnapshotPerDay: 100,
    juicefsGitProjectMaxCount: 10, juicefsGitProjectMaxSizeGiB: 25,
    juicefsGitProjectMaxTotalGiB: 200, juicefsGitProjectMaxInodes: 2_000_000,
  },
  t3: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 25, juicefsVolumeMaxSizeGiB: 100, juicefsVolumeMaxTotalGiB: 2_000,
    juicefsVolumeMaxInodes: 25_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 20,
    juicefsSnapshotMaxTotalGiB: 2_000, juicefsSnapshotMaxTotalInodes: 25_000_000, juicefsSnapshotRetentionDays: 30,
    juicefsVolumeMaxMountedPerSandbox: 12, juicefsVolumeMaxRwAttachments: 12,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 10, juicefsVolumeCreatePerHour: 120,
    juicefsVolumeSnapshotPerTenMinutes: 10, juicefsVolumeSnapshotPerDay: 200,
    juicefsGitProjectMaxCount: 25, juicefsGitProjectMaxSizeGiB: 50,
    juicefsGitProjectMaxTotalGiB: 500, juicefsGitProjectMaxInodes: 5_000_000,
  },
  t4: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 50, juicefsVolumeMaxSizeGiB: 250, juicefsVolumeMaxTotalGiB: 8_000,
    juicefsVolumeMaxInodes: 50_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 30,
    juicefsSnapshotMaxTotalGiB: 8_000, juicefsSnapshotMaxTotalInodes: 50_000_000, juicefsSnapshotRetentionDays: 30,
    juicefsVolumeMaxMountedPerSandbox: 16, juicefsVolumeMaxRwAttachments: 16,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 20, juicefsVolumeCreatePerHour: 240,
    juicefsVolumeSnapshotPerTenMinutes: 20, juicefsVolumeSnapshotPerDay: 400,
    juicefsGitProjectMaxCount: 50, juicefsGitProjectMaxSizeGiB: 100,
    juicefsGitProjectMaxTotalGiB: 1_000, juicefsGitProjectMaxInodes: 10_000_000,
  },
  enterprise: {
    juicefsVolumes: true,
    juicefsVolumeMaxCount: 100, juicefsVolumeMaxSizeGiB: 500, juicefsVolumeMaxTotalGiB: 20_000,
    juicefsVolumeMaxInodes: 100_000_000, juicefsVolumeDefaultInodes: 1_000_000,
    juicefsVolumeMaxSnapshotsPerVolume: 50,
    juicefsSnapshotMaxTotalGiB: 20_000, juicefsSnapshotMaxTotalInodes: 100_000_000, juicefsSnapshotRetentionDays: 30,
    juicefsVolumeMaxMountedPerSandbox: 32, juicefsVolumeMaxRwAttachments: 32,
    juicefsVolumeAllowRwMount: true,
    juicefsVolumeAllowConcurrentWriters: false, // unsafe until atomic replace ships; see the note above
    juicefsVolumeCreatePerMinute: 30, juicefsVolumeCreatePerHour: 600,
    juicefsVolumeSnapshotPerTenMinutes: 30, juicefsVolumeSnapshotPerDay: 600,
    juicefsGitProjectMaxCount: 100, juicefsGitProjectMaxSizeGiB: 250,
    juicefsGitProjectMaxTotalGiB: 4_000, juicefsGitProjectMaxInodes: 100_000_000,
  },
} as const;

/**
 * limits.tiers — { "<tierName>": { inflight, maxCpu, ... } }.
 *
 * Unvalidated until now, unlike billing.tier_ladder right below it. The
 * resolvers are defensive (a garbage bundle falls through to the defaults), so
 * a typo did not crash anything — it silently gave the org DIFFERENT quotas
 * than the operator typed, with no feedback at write time. That is the worst
 * kind of config bug: it looks applied.
 */
export function validateTiers(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return `must be an OBJECT of {"<tier>":{...}}, got ${j(v)}`;
  }
  for (const [name, bundle] of Object.entries(v as Record<string, unknown>)) {
    const at = `tiers[${JSON.stringify(name)}]`;
    if (name.trim() === '') return `${at}: tier name must be a non-empty string`;
    if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)) {
      return `${at} must be an object of numeric caps, got ${j(bundle)}`;
    }
    for (const [field, raw] of Object.entries(bundle as Record<string, unknown>)) {
      const bad = checkLimitField(at, field, raw);
      if (bad) return bad;
    }
    const contradictory = sharedVolumeBundleError(at, bundle as Record<string, unknown>)
      ?? juicefsVolumeBundleError(at, bundle as Record<string, unknown>)
      ?? localVolumeBundleError(at, bundle as Record<string, unknown>)
      ?? volumeCapacityBundleError(at, bundle as Record<string, unknown>);
    if (contradictory) return contradictory;
  }
  return null;
}

/**
 * limits.org_overrides — { "<orgId>": { tier?: string, <numeric fields> } }.
 *
 * `tier` must be a STRING. It was previously copied straight into the
 * /v1/auth/orgs/quota response, so writing {"tier":12345} served a raw number
 * where the documented shape is string|null.
 */
export function validateOrgOverrides(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return `must be an OBJECT keyed by org id, got ${j(v)}`;
  }
  for (const [orgId, entry] of Object.entries(v as Record<string, unknown>)) {
    const at = `org_overrides[${JSON.stringify(orgId)}]`;
    if (!/^[A-Za-z0-9_-]+$/.test(orgId)) return `${at}: org id must match [A-Za-z0-9_-]+`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return `${at} must be an object, got ${j(entry)}`;
    }
    for (const [field, raw] of Object.entries(entry as Record<string, unknown>)) {
      if (field === 'tier') {
        // The one field that was actually leaking: a non-string tier was copied
        // straight into GET /v1/auth/orgs/quota, whose shape is string|null.
        if (typeof raw !== 'string' || raw.trim() === '') {
          return `${at}.tier must be a non-empty string naming a tier, got ${j(raw)}`;
        }
        continue;
      }
      const bad = checkLimitField(at, field, raw);
      if (bad) return bad;
    }
    const contradictory = sharedVolumeBundleError(at, entry as Record<string, unknown>)
      ?? juicefsVolumeBundleError(at, entry as Record<string, unknown>)
      ?? localVolumeBundleError(at, entry as Record<string, unknown>)
      ?? volumeCapacityBundleError(at, entry as Record<string, unknown>);
    if (contradictory) return contradictory;
  }
  return null;
}

export function validateTierLadder(v: unknown): string | null {
  if (!Array.isArray(v)) return `must be an ARRAY of rungs [{"tier":"t1","rank":1,"requires":{...}}], got ${j(v)}`;
  const tiers = new Set<string>();
  const ranks = new Set<number>();
  for (let i = 0; i < v.length; i++) {
    const r = v[i] as any;
    const at = `tier_ladder[${i}]`;
    if (r === null || typeof r !== 'object' || Array.isArray(r)) return `${at} must be an object, got ${j(r)}`;
    if (typeof r.tier !== 'string' || r.tier.trim() === '') return `${at}.tier must be a non-empty string, got ${j(r.tier)}`;
    if (tiers.has(r.tier)) return `${at}.tier ${j(r.tier)} is a DUPLICATE — tier names must be unique`;
    tiers.add(r.tier);
    if (!Number.isInteger(r.rank)) return `${at}.rank must be a finite INTEGER, got ${j(r.rank)}`;
    if (ranks.has(r.rank)) return `${at}.rank ${r.rank} is a DUPLICATE — ranks order the ladder and must be unique`;
    ranks.add(r.rank);
    const req = r.requires;
    if (req !== undefined) {
      if (req === null || typeof req !== 'object' || Array.isArray(req)) return `${at}.requires must be an object, got ${j(req)}`;
      if ('emailVerified' in req && typeof req.emailVerified !== 'boolean') return `${at}.requires.emailVerified must be a boolean`;
      if ('savedCard' in req && typeof req.savedCard !== 'boolean') return `${at}.requires.savedCard must be a boolean`;
      if (req.cashPaidCents !== undefined && (!Number.isSafeInteger(req.cashPaidCents) || req.cashPaidCents < 0)) {
        return `${at}.requires.cashPaidCents must be a non-negative safe integer (cents), got ${j(req.cashPaidCents)}`;
      }
      if (req.window !== undefined && req.window !== 'cumulative' && req.window !== 'rolling30d') {
        return `${at}.requires.window must be "cumulative" or "rolling30d", got ${j(req.window)}`;
      }
    }
  }
  return null;
}

/**
 * pricing.*_micros — must be a WHOLE, non-negative µ$ amount.
 *
 * Every emit path reads these as `Math.round(cfgNumber(...))` (billing.ts
 * emitUptimeRow / emitStorageRow / the estimator), so a fractional rate is
 * silently truncated: 0.4 µ$ becomes 0 and that resource then bills FREE for the
 * whole fleet, with nothing in the logs. 0 is deliberately still allowed — "this
 * resource is free" is a legitimate policy — the bug being closed is the silent
 * truncation of a value the operator believed was in effect.
 */
export function validateMicrosPrice(unit: string): (v: unknown) => string | null {
  return (v: unknown): string | null => {
    if (!isFinNum(v)) return `must be a finite number of µ$ ${unit}, got ${j(v)}`;
    if (!Number.isInteger(v)) {
      return `must be a WHOLE number of µ$ ${unit} — got ${v}, which every billing emit path rounds`
        + ` (Math.round) to ${Math.round(v)}${Math.round(v) === 0 ? ', i.e. this resource would bill FREE fleet-wide' : ''}.`
        + ' 1 µ$ = $0.000001; use 0 only if you intend the resource to be free.';
    }
    if (!Number.isSafeInteger(v)) return `must be a safe integer number of µ$ ${unit}, got ${j(v)}`;
    if (v < 0) return `must be >= 0 µ$ ${unit}, got ${v}`;
    return null;
  };
}

// The ONLY settable keys. Defaults MUST equal the current hardcoded/env value.
/**
 * The billing write mode is a closed set, and an unrecognised value must be
 * refused rather than coerced. billingSinks() falls back to 'events' on garbage
 * so a corrupt row can never silently stop metering, but that fallback is a last
 * line of defence — the value should never get into the table in the first place.
 */
// The compact-read boundary is an INSTANT, and an unparseable one would make
// every usage reader either drop the raw side or drop the segment side with no
// error anywhere. Empty means unset, which is the default and the only value a
// fresh deploy has.
function validateCompactReadFrom(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (s === '') return null;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return `must be an ISO-8601 instant or empty, got ${JSON.stringify(v)}`;
  return null;
}

import { resolveMeteringSource, validateMeteringSource, type MeteringSource } from './openmeter/meteringSource';

const BILLING_WRITE_MODES = ['disabled', 'events', 'dual', 'accumulators'] as const;
function validateBillingWriteMode(v: unknown): string | null {
  return (BILLING_WRITE_MODES as readonly string[]).includes(String(v))
    ? null
    : `must be one of ${BILLING_WRITE_MODES.join(' | ')}, got ${JSON.stringify(v)}`;
}

export const REGISTRY: Record<string, CfgDef> = {
  // ── pricing (per-unit, micro-dollars) — read by billing.ts at emit time.
  // Changing these is NOT retroactive: rows already billed keep their price.
  // Defaults set ONE THIRD UNDER the AI-sandbox market reference (Daytona/E2B:
  // $0.0504/vCPU-hr = 14 µ$/s, $0.0162/GiB-hr = 4.5 µ$/s, $0.000108/GiB-hr =
  // 108 µ$/GB-h), rounded to whole µ$ (see the validators below):
  //   cpu 9 µ$/vCPU-s    = $0.0324/vCPU-hr  (−36%)
  //   ram 3 µ$/GiB-s     = $0.0108/GiB-hr   (−33%)
  //   storage 72 µ$/GB-h = $0.0526/GB-month (−33%)
  // The public site (apps/web: economics.tsx, faq.tsx, page.tsx JSON-LD) quotes
  // these same numbers — change both together.
  // NOTE the integer validators: the emit paths round these, so a fractional
  // rate silently bills FREE. min stays 0 (a free resource is a valid policy).
  'pricing.cpu_second_micros':       { type: 'number', default: 9, min: 0, max: 1e7, category: 'pricing', description: 'µ$ per vCPU-second (whole µ$ — emit rounds, so a fraction bills free)', validate: validateMicrosPrice('per vCPU-second') },
  'pricing.ram_gib_second_micros':   { type: 'number', default: 3,  min: 0, max: 1e6, category: 'pricing', description: 'µ$ per GiB-second (whole µ$ — emit rounds, so a fraction bills free)', validate: validateMicrosPrice('per GiB-second') },
  // VOLUME METERING. One rate for every Volume: a tenant picks a name and a
  // capacity, never the engine behind it, so the engine must not reach the
  // invoice. Quantity is PROVISIONED capacity — an idle volume costs what a
  // full one costs — which is why no telemetry can make this bill drift.
  // Both default to 0: turning the flag on meters without charging until an
  // operator sets a price, and enrollment never back-bills.
  'billing.volume_gib_hour_micros':          { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', description: 'µ$ per provisioned Volume GiB-hour, detached volumes included. One rate for every engine and for legacy rows.', validate: validateMicrosPrice('per GiB-hour') },
  'billing.volume_snapshot_gib_hour_micros': { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', description: 'µ$ per stored Volume snapshot GiB-hour. A snapshot reserves no capacity, so this meters the bytes it actually holds.', validate: validateMicrosPrice('per GiB-hour') },
  'pricing.storage_gb_hour_micros':  { type: 'number', default: 72, min: 0, max: 1e7, category: 'pricing', description: 'µ$ per GB-hour (whole µ$ — emit rounds, so a fraction bills free)', validate: validateMicrosPrice('per GiB-hour') },
  // Per REQUEST, not per second — the unit a cell runtime is billed in. A
  // hibernated cell burns no CPU and no RAM, so cpu/ram/storage all meter it at
  // zero while it serves traffic; this is the only unit that charges for what it
  // actually does. Default 0 so enabling the path bills NOTHING until an
  // operator sets a price deliberately: a default that silently started charging
  // every org on deploy is not a default, it is an incident.
  'pricing.requests_micros':         { type: 'number', default: 0,  min: 0, max: 1e6, category: 'pricing', description: 'µ$ per request served by a cell runtime (whole µ$ — emit rounds, so a fraction bills free)', validate: validateMicrosPrice('per request') },
  // ── competitor benchmark + profitability model (admin Finance panel). These do
  // NOT change live billing — they drive the read-only pricing/margin view.
  // Reference rates seeded from a representative market competitor (2026):
  // $0.0504/vCPU-hr=14µ$/s, $0.0162/GiB-hr=4.5µ$/s, $0.000108/GiB-hr=108µ$/GB-h.
  // Modeled Platinum "target" price = competitor reference × factor.
  'pricing.competitor_reference':         { type: 'json',   default: { cpu_second_micros: 14, ram_gib_second_micros: 4.5, storage_gb_hour_micros: 108 }, category: 'pricing', description: 'Competitor reference rates in the same µ$ units — the benchmark the Finance panel prices against. Display/model only, never billed.' },
  'pricing.platinum_target_factor':       { type: 'number', default: 0.67, min: 0, max: 2, category: 'pricing', description: 'Modeled Platinum price as a fraction of the competitor reference (0.67 = a third cheaper). Drives the target column + margin in the Finance panel. Does NOT change live pricing.* rates.' },
  'pricing.infra_cost_per_host_hour_usd': { type: 'number', default: 1.0, min: 0, max: 1000, category: 'pricing', description: 'Fallback infra cost per host-hour (USD) for the profitability P&L when a host has no price_per_hour_cents set. Set real per-host cost via admin host pricing to override.' },
  // ── overcommit — read by scheduler.ts / status.ts. Default honors the
  // legacy PT_HOST_CPU_REFUSE_PCT env so existing deployments are unchanged.
  'overcommit.host_cpu_refuse_pct': { type: 'number', default: parseInt(process.env.PT_HOST_CPU_REFUSE_PCT ?? '85'), min: 1, max: 100, category: 'overcommit', description: 'Refuse new placement on a host whose measured cpu_used_pct exceeds this' },
  // The MEASURED backstop RAM never had. CPU ships as a PAIR — an accounting
  // ceiling (cpu_alloc_ratio) plus a measured refuse (host_cpu_refuse_pct) — and
  // disk does too (disk_allocated_gb plus the 90% fsAvail hard-floor in
  // hostHealthGate). RAM had only the accounting half (ram_alloc_ratio), so past
  // that line nothing watched the real number; that asymmetry is precisely why
  // the ratio could never be safely raised.
  //
  // mem_used_pct is (1 - MemAvailable/MemTotal) × 100. MemAvailable, NOT MemFree,
  // and the margin is not subtle. Measured on prod 2026-08-13 by reading
  // /proc/meminfo on all three hosts (fixtures in the host-agent's
  // memusedpct_test.go are those exact captures):
  //
  //     host    this metric    a MemFree-based one
  //     ams-1        15.9%                  66.1%
  //     ams-2        13.8%                  87.8%
  //     ams-3        10.8%                  48.3%
  //
  // ams-2 is the case that settles it: 300 GiB of its 377 GiB was page cache, so
  // the MemFree form reads 87.8% — 2.2 points from this very threshold — on a
  // host with 325 GiB genuinely available. Ship that number behind a refuse gate
  // and the fleet stops taking work while nearly idle. Counting cache as used is
  // the mistake the retired PER-SANDBOX `mem_used_mb` already made (cgroup
  // memory.current with page cache included, which the note in main.go's
  // cgroupResStatsFor records at 209% of a 2 GiB box under plain `dd`). Same
  // trap, host scale.
  //
  // 90 rather than the CPU gate's 85 because the two pressures differ in kind. A
  // host at 90% CPU is still serving and sheds the load itself as work completes;
  // memory does not self-relieve, so the guard must fire before reclaim turns
  // into swap or the OOM killer (SwapTotal is 0 on all three prod hosts, so
  // there is no soft landing — measured the same day). Pulling it BELOW 90 would
  // strand real capacity instead: MemAvailable already excludes everything
  // reclaimable, so the 10% left at the threshold is 37.7 GiB of genuinely free
  // memory on each 377 GiB host — several more guests' worth. At 10.8-15.9%
  // today this gate is nowhere near firing, which is exactly the point of
  // shipping it BEFORE the ratio moves.
  'overcommit.host_ram_refuse_pct': { type: 'number', default: 90, min: 1, max: 100, category: 'overcommit', description: 'Refuse new placement on a host whose measured mem_used_pct — (1 - MemAvailable/MemTotal) × 100, so reclaimable page cache is NOT counted as used — exceeds this. The measured twin of ram_alloc_ratio, mirroring host_cpu_refuse_pct. 90 not 85 because memory pressure does not self-relieve, but MemAvailable already excludes reclaimable memory so a lower floor would strand capacity. FAILS OPEN: a host that never reports mem_used_pct stays placeable.' },
  // CPU allocation overcommit: a host may allocate cpu_total × this many vCPUs.
  // 1.0 = strict 1:1 (legacy). Sandboxes are mostly idle (waiting on the agent/
  // user), so packing more is safe — the measured-cpu guard above is the
  // real-load backstop that stops placement the moment a host actually runs hot.
  // RAM and disk are never OVER-committed. They are in fact slightly UNDER-
  // committed for NEW placement (ram_alloc_ratio below, DISK_OVERCOMMIT_SAFE_FRAC
  // in scheduler.ts) to leave headroom; existing-host paths (start/resume/resize/
  // clone/fork) keep the strict raw ceiling.
  'overcommit.cpu_alloc_ratio': { type: 'number', default: 1.0, min: 1, max: 16, category: 'overcommit', description: 'CPU allocation overcommit ratio — host allocatable vCPUs = cpu_total × this. 1.0 = strict 1:1. The measured cpu_used_pct guard is the safety backstop.' },
  // RAM allocation RESERVE ratio (the mirror image of cpu_alloc_ratio: that one
  // scales capacity UP, this one scales it DOWN). Hosts advertise raw
  // /proc/meminfo MemTotal (host-agent hostCapacity), which sets aside nothing
  // for the kernel, host-agent, virtiofsd, Cloud Hypervisor RSS or guest page
  // tables, all of which pt-vms.slice charges but ram_allocated_mb never counts.
  // Applied to NEW placement only; do NOT add a second host-side discount, two
  // discounts multiply silently (0.8 × 0.8 = 0.64) with no single place showing
  // the effective number.
  //
  // The max is 1.5, not 1.0: only above 1.0 can this knob express OVERCOMMIT
  // (sell more guest RAM than the host physically has) instead of only a
  // reserve. The fleet's own numbers ask for it — measured 2026-08-13/14 by
  // reading /proc on all three prod hosts, 83 live guests: 238 GiB sold against
  // 1132 GiB physical, of which only 67 GiB of sold RAM is actually RESIDENT.
  //
  // The ceiling comes from residency, and residency has exactly two populations:
  //     cold-booted  76 guests   35,821 MB resident / 215,040 MB declared = 16.7%
  //     RESTORED      7 guests   32,800 MB resident /  32,768 MB declared = 100.1%
  // (A restored CH carries no `--memory size=` on its cmdline — the memory config
  // comes out of the snapshot — which is how the two are told apart on the host.)
  // Restored guests sit at full residency, so the safe ratio is a function of the
  // MIX, and the mix is measured too: 7 days of host-agent journals give 1232
  // create + 107 restore_from_backup (both cold-boot) against 854 start + 48
  // restore_clone (memory restore) = 40.2% of boots come back 100% resident.
  //
  // Non-guest host memory is measured, not assumed: (MemTotal − MemAvailable) −
  // guest RSS = 27.4 / 17.9 / 17.1 GiB on the three hosts, so 7.1% of MemTotal at
  // worst. Projected gate-measured usage is therefore 7.1% + R × residency, and
  // the largest R that keeps the 40%-restore mix (residency 50.0%) under
  // host_ram_refuse_pct (90) is 1.66. 1.5 is that rounded down for margin:
  // 7.1 + 1.5 × 50.0 = 82.1%, still placeable.
  //
  // RAISING THIS IS ONLY DEFENSIBLE BECAUSE host_ram_refuse_pct EXISTS. Until it
  // shipped, RAM was the one resource with an accounting ceiling and nothing
  // watching the real number; past the ratio, no observation existed at all. The
  // two must ship together forever — fenced by a test in hostHealthGate.test.ts
  // that fails if this max exceeds 1.0 while the measured clause is absent.
  //
  // WHAT MAKES 1.5 WRONG: a fleet that shifts past ~55% restored. At 100%
  // restored the safe ratio is 0.83 (below today's 0.8 default by a hair), and
  // past 0.93 an all-restored fleet no longer fits in host RAM at all. Note what
  // does NOT save you there: the measured gate refuses NEW PLACEMENT, while
  // residency rises on /start and /resume — pinned-host paths that bypass it by
  // design. The gate makes the ratio observable; it cannot claw back memory from
  // guests already placed. pt-vms.slice MemoryMax = 90% of MemTotal (measured on
  // both loaded hosts) is the last line: it kills a CH inside the slice rather
  // than letting the global OOM killer take the node, as it did 2026-08-08.
  // Default stays 0.8 — this raises the CEILING, it does not move the fleet.
  // cpu_alloc_ratio's max is 16 for comparison: 10× looser because CPU pressure
  // self-relieves as work completes and memory pressure does not (SwapTotal=0
  // fleet-wide, and shared=on guest RAM is Shmem, which the kernel cannot reclaim).
  'overcommit.ram_alloc_ratio': { type: 'number', default: 0.8, min: 0.5, max: 1.5, category: 'overcommit', description: 'RAM allocation ratio: a host is only offered NEW sandboxes while ram_allocated_mb ≤ ram_total_mb × this. Below 1.0 it RESERVES headroom for the kernel, host-agent, virtiofsd, CH RSS and page tables that pt-vms.slice charges but ram_allocated_mb does not count; above 1.0 it OVERCOMMITS (measured: cold guests are 16.7% resident, restored guests 100.1%, so the safe value is a function of the cold/restore mix). Only safe because host_ram_refuse_pct measures real pressure and refuses placement.' },
  // Full peer stop-snapshot replicas contain materialized rootfs + memory, not
  // only deduplicated chunks. Creation stays disabled by default until these
  // derived files have a lifecycle-safe byte ledger and automatic eviction.
  // S3 remains authoritative. The registry hard-fences this at zero until the
  // missing byte ledger, reservations and automatic reclamation are shipped.
  // The port a storage node's own service listens on, suggested to the
  // installer at enrollment and offered to the admin as the default when they
  // approve a plan. Configurable rather than constant because it is a fleet
  // deployment choice, not a protocol constant.
  //
  // THE FLOOR IS NOT COSMETIC: the agent runs as an unprivileged service
  // account under a unit with an empty CapabilityBoundingSet, so a port below
  // 1024 is not one it binds slowly — it cannot bind it at all, and crashloops
  // after enrollment has already consumed the one-time token.
  //
  // 18048 IS RESERVED and must never be chosen here: it is the vsock-RPC
  // surface (hostHealth.ts / the in-VM agent), firewalled on every compute host
  // to the control plane's own address. A storage node answering on it would
  // collide with a port the fleet's firewall rules already have opinions about.
  'storage.node_listen_port': { type: 'number', default: 18450, min: 1024, max: 65_535, category: 'storage', description: 'Default TCP port a storage node\'s service listens on. Suggested to the installer at enrollment; the approved plan endpoint is what actually binds. Must stay above 1024 (the agent is unprivileged) and must never be 18048 (the vsock-RPC port).' },
  'storage.peer_replica_fanout': { type: 'number', default: DEFAULT_PEER_REPLICA_FANOUT, min: 0, max: PEER_REPLICA_FANOUT_HARD_MAX, category: 'storage', description: 'Future same-region full stop-snapshot fanout. Hard-fenced at 0 until fenced byte reservations and automatic eviction exist.' },
  // Warm-pool spare multiplier. effective target spares = floor(cfg.size × this).
  // 0 = keep NO idle running spares (the snapshot template is still built on every
  // host, so spawns restore-clone on-demand from it in ~0.1-1s — "snapshot AS
  // template"). Default 0 because idle spares run opencode with no valid endpoint,
  // which hot-loops the CPU and saturates hosts; on-demand restore makes spawns
  // start clean (opencode boots with a real endpoint → calm). Raise above
  // 0 only if you want pre-warmed spares back (and have fixed the idle-CPU cost).
  'warmpool.spare_multiplier': { type: 'number', default: 0, min: 0, max: 8, category: 'overcommit', description: 'Warm-pool idle-spare target multiplier. 0 = no running spares (on-demand restore from the snapshot template). >0 = floor(cfg.size × this) pre-warmed spares.' },
  // On-demand restore_clone is FAST (~1.7s) but DISABLED by default: CH v52's
  // virtio-net device intermittently fails to drain the host tap into the guest
  // RX ring after a MEMORY RESTORE — ~35% of inbound proxy connections hang ~6s
  // → the edge 503s → "OpenCode failed to load". Cold-boot VMs never restore and
  // never stall (verified: 12/12 inbound at ~1ms), and cold-boot is only ~3.2s
  // here (rootfs cached). So spawns cold-boot until CH restore is patched, at
  // which point flip this true to get the ~1.7s restore path back.
  'flags.ondemand_restore': { type: 'boolean', default: true, category: 'flags', description: 'Use restore_clone (fast ~5-8s incl clone) instead of cold-boot (~20s). The CH-v52 restored virtio-net RX stall is fixed by prefault=on in restoreClone (eager memory load → no demand-paging contention; verified 6/6 single + 8/8 idle-concurrent clean). CAVEAT: restored VMs stay load-sensitive — under heavy concurrent restores on one host they can still stall; cold-boot is immune. Burst hardening = a per-host concurrent-restore admission cap (cold-boot fallback when loaded), not yet implemented. Set false to force reliable cold-boot everywhere.' },
  // Spawn capture='stateful' templates by CoW-forking their warm snapshot
  // (restore_clone) instead of cold-booting. ON by default since 2026-06-09:
  // validated e2e in prod — warm fork served HTTP in ~2.3s vs 14-18s cold on
  // the same template, and snapshots now auto-build on every ready host via
  // the warm-pool maintain loop. Cold-boot is always the fallback, so a
  // missing/wrong-shape/wrong-host snapshot or attached volumes just give a
  // normal cold-boot. See docs/stateful-templates.md.
  'flags.stateful_templates': { type: 'boolean', default: true, category: 'flags', description: 'Spawn capture=stateful templates via warm-snapshot CoW-fork (restore_clone). ON by default; cold-boot is always the fallback (missing snapshot, shape mismatch, volumes attached).' },
  // ── feature flags. Operator kill-switch: default true == no change.
  'flags.sandbox_creation_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master switch for new customer sandbox creation (POST /v1/sandboxes). Admins exempt. Set false to pause creation fleet-wide during an incident without a deploy.' },
  // EXPERIMENTAL on-demand app deployments (/v1/apps). OFF by default → the whole
  // namespace 404s and no apps code, service, or DB query runs (feature invisible).
  // Per-org dark-launch via limits.org_overrides[orgId].apps. See appsEnabled().
  'flags.apps_enabled': { type: 'boolean', default: false, category: 'flags', description: 'EXPERIMENTAL on-demand app deployments (/v1/apps). OFF = the namespace 404s and no apps code runs. Per-org dark-launch via limits.org_overrides[orgId].apps.' },
  // Promotions / coupon redemption. OFF = the redeem endpoint 404s and no promo
  // code can be entered; admins can still create campaigns so they are ready to
  // launch. Flip on to open public redemption.
  'flags.promotions': { type: 'boolean', default: false, category: 'flags', description: 'Promo-code redemption (/v1/billing/promotions/redeem). OFF = redemption is closed (404) though admins may still create campaigns. A promo grants FIXED prepaid wallet credit, once per org, within the campaign window.' },
  // The `cell` runtime (celld durable objects). OFF by default, and the default
  // is the point: `cell` is status:'available' in the registry and every host
  // with PT_S3_* advertises the `isolate` runner, so without this flag a deploy
  // would make cells creatable the moment anyone built a template named
  // pt-celld — a gate by accident rather than by design.
  //
  // It has never run on a real Platinum host. Turn this on deliberately, per
  // environment, after it has.
  'flags.cell_runtime_enabled': { type: 'boolean', default: false, category: 'flags', description: 'The `cell` runtime (celld durable objects). OFF = creating a sandbox with runtime:cell is refused (501 runtime_not_enabled) even where the registry marks it available and hosts advertise the isolate runner. Turn on per environment only after the runtime has been validated on a real host.' },
  // Persistent volumes (/v1/volumes). OFF by default → the namespace 404s, is
  // ABSENT from the OpenAPI spec + generated SDKs, and the dashboard tab hides.
  // Per-org override via limits.org_overrides[orgId].volumes. See volumesEnabled().
  'flags.bill_volumes': { type: 'boolean', default: false, category: 'flags', description: 'Meter and charge for Volumes and their snapshots. Rates default to 0, so ON alone meters without charging; flags.billing_enforced separately controls whether credits are deducted. Enrollment starts now and never back-bills.' },
  'flags.volumes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Persistent volumes (/v1/volumes). OFF = the namespace 404s, is hidden from the OpenAPI spec/SDK, and the dashboard tab is hidden. Per-org override via limits.org_overrides[orgId].volumes.' },
  // Shared Volumes are deliberately a second, rollout gate beneath the
  // volume master switch. A local volume remains available to every org that
  // has `volumes_enabled`; object-backed multi-attach storage is never exposed
  // merely because the legacy product is on.
  'flags.shared_volumes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Shared Volumes. Requires flags.volumes_enabled and an explicit per-org limits.org_overrides[orgId].sharedVolumes=true grant.' },
  'flags.shared_volume_creation_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master Shared Volume creation switch. Reads and deletes remain available while disabled.' },
  'flags.shared_volume_rw_mounts_enabled': {
    type: 'boolean', default: false, category: 'flags',
    description: 'Global admission switch for the versioned host-local Shared Volume write gateway. OFF by default and still requires exact fresh host capability plus per-org/tier permission.',
  },
  'flags.shared_volume_snapshots_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master Shared Volume snapshot creation switch. Snapshot reads/deletes remain available while disabled.' },
  'flags.shared_volume_emergency_write_lock': { type: 'boolean', default: false, category: 'flags', description: 'Emergency Shared Volume write/snapshot lock. Reads, detach, and deletes remain available.' },
  'limits.shared_volume_reconcile_drift_gib': { type: 'number', default: 1, min: 1, max: 1024, category: 'limits', description: 'Unexplained actual-vs-accounted Shared Volume growth that activates the emergency write lock.' },
  // JuiceFS never inherits the legacy object-FUSE Shared Volume switch. Every
  // subfeature is independently default-off and requires `juicefsVolumes:true`
  // in the organization override, preventing an accidental fleet-wide mount.
  'flags.juicefs_volumes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY JuiceFS Shared Volumes. Requires flags.volumes_enabled plus explicit limits.org_overrides[orgId].juicefsVolumes=true.' },
  'flags.juicefs_multi_rw_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY multi-writer JuiceFS mounts. Requires fresh exact JuiceFS host capability and a positive per-tier RW cap.' },
  'flags.juicefs_snapshots_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY JuiceFS metadata-clone checkpoints. Requires the exact snapshot capability on the selected host.' },
  'flags.juicefs_git_workspaces_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY per-sandbox JuiceFS Git workspaces. Canonical bare repositories and worktrees remain host-only.' },
  'flags.juicefs_billing_evidence_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY observe-mode JuiceFS logical-usage evidence. Writes replay-safe quota/status/clone samples and a non-financial outbox; it never prices, bills, settles credits, or measures cache/object allocation.' },
  // Shadow usage export (OpenMeter). Capture and delivery are separate gates on
  // purpose. Capture OFF means the settlement transaction runs exactly as it
  // does today -- no outbox row, no extra statement, no added failure mode.
  // Delivery OFF means captured rows accumulate and nothing leaves the network;
  // that is the safe way to pause an aggregator without losing usage, bounded
  // by the backlog budget below. Neither gate can price, bill, settle credits,
  // or influence enforcement, and turning either on changes no native total.
  'flags.usage_export_capture_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY observe-mode shadow usage capture. Writes a non-financial outbox row inside native settlement; it never prices, bills, settles credits, or gates enforcement. OFF adds no statement to the settlement transaction. Enabling covers new committed usage only; earlier usage needs an explicit backfill.' },
  'flags.usage_export_delivery_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY shadow usage delivery to the external aggregator. OFF stops all polling and network calls while captured rows are retained, bounded by limits.usage_export_max_backlog. Pausing delivery never changes native billing.' },
  // Reconciliation is the only thing that proves the export works, and it is a
  // separate gate from delivery because it is a READ sweep with its own cost:
  // one windowed native query and one aggregator query per organization and
  // period. Off by default, leader-scheduled, and bounded by the limits below.
  'flags.usage_export_reconcile_enabled': { type: 'boolean', default: false, category: 'flags', description: 'DEVELOPMENT ONLY shadow usage reconciliation sweep. Compares committed native usage against the aggregator for settled periods and reports match/mismatch/gap/pending. Read-only: it never writes usage, prices, credits, or enforcement state.' },
  'flags.juicefs_emergency_write_lock': { type: 'boolean', default: false, category: 'flags', description: 'Emergency JuiceFS write/checkpoint lock. Reads and safe detach remain available.' },
  // Local Volumes get their own gate for the same reason Shared Volumes do:
  // flags.volumes_enabled is an old, broadly-on switch, and Local Volume
  // creation is scheduling authority over a physical host disk. This one is
  // opt-IN per org (limits.org_overrides[orgId].localVolumes=true) rather than
  // opt-out, so turning the master switch on grants nobody anything by itself.
  'flags.local_volumes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Local Volume creation and new attachments. Requires flags.volumes_enabled and an explicit per-org limits.org_overrides[orgId].localVolumes=true grant. OFF still allows list, detach, snapshot read, download and delete so no data is stranded.' },
  'flags.local_volume_creation_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master Local Volume creation/snapshot switch. Reads, detaches and deletes remain available while disabled.' },
  // Master switch for the storage-node fleet. OFF is the shipped default: the
  // subsystem is node identity, enrollment and lifecycle, and the data service
  // that runs on an enrolled node is a separate decision — so until a fleet
  // actually exists, minting an enrollment token and placing anything on a
  // node are both refused. Lifecycle (list, drain, disable, delete) stays
  // available while it is off, so an operator can always wind a fleet DOWN.
  'flags.storage_nodes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Storage-node enrollment and placement. OFF = no new enrollment token can be minted and nothing is placed on a storage node; list, drain, disable and delete remain available so a fleet can always be wound down.' },
  // Storage budget for the shadow outbox. This is a real trade-off, not a
  // formality: the outbox INSERT lives inside the native settlement transaction,
  // so a table that cannot accept a row would fail the billing write with it.
  // At the backlog ceiling capture stops instead, native settlement continues
  // untouched, and the skipped interval is recorded as a coverage gap rather
  // than reported as parity. Shadow metering must never be the reason billing
  // stops.
  'limits.usage_export_max_backlog': { type: 'number', default: 1_000_000, min: 0, max: 100_000_000, category: 'limits', description: 'Undelivered shadow usage rows tolerated before capture sheds. At the ceiling new capture is skipped and recorded as a coverage gap; native settlement is never blocked by shadow metering. 0 disables the ceiling.' },
  'limits.usage_export_batch_size': { type: 'number', default: 100, min: 1, max: 1000, category: 'limits', description: 'Shadow usage rows claimed and delivered per export batch.' },
  // How often each writer process re-reads the backlog. The ceiling is what
  // protects the settlement transaction, so EVERY process that settles samples
  // for itself -- a leader-only sample leaves followers blind to a ceiling that
  // has already been reached. The probe is bounded by the ceiling, so this is
  // the knob that trades ceiling accuracy against that bounded cost.
  'limits.usage_export_backlog_sample_seconds': { type: 'number', default: 30, min: 1, max: 3600, category: 'limits', description: 'Seconds between shadow backlog samples in EVERY control-plane process. The sample is a ceiling-bounded index probe taken off the settlement path; it is never counted inside the settlement transaction.' },
  // Delivery concurrency. Batches are claimed with FOR UPDATE SKIP LOCKED and
  // are therefore disjoint, so parallel batches do not contend; the bound that
  // matters is the aggregator's, which answers with 429 and throttles the whole
  // exporter rather than any one batch.
  'limits.usage_export_concurrency': { type: 'number', default: 1, min: 1, max: 16, category: 'limits', description: 'Shadow usage batches delivered in parallel per drain round. Raising it raises export throughput and the aggregator request rate together; a 429 still throttles the whole exporter.' },
  // Retention. Delivered rows otherwise accumulate for ever, and the backlog
  // probe, the delivery scan and the reconciliation read all pay for them. A
  // pruned row is never simply dropped: its quantity is folded into a durable
  // per-period rollup first, which is what reconciliation reads afterwards.
  // 0 means keep everything, which is the shipped default.
  'limits.usage_export_retention_days': { type: 'number', default: 0, min: 0, max: 3650, category: 'limits', description: 'Days a DELIVERED shadow usage row is kept before being folded into the durable per-period rollup and removed. Pending, delivering and quarantined rows are never pruned, and the effective floor is never below the aggregator deduplication window. 0 keeps every row for ever.' },
  // How a retention run is bounded. None of these widen what is ELIGIBLE --
  // that is limits.usage_export_retention_days and its floors. They decide how
  // fast eligible history is actually removed, which is a separate question and
  // the one that decides whether an append-only table has a ceiling at all.
  //
  // The measured drain rate is ~16,000 rows/s and is flat across batch sizes
  // from 1,000 to 10,000, so a run's throughput comes from its budget and its
  // cadence, not from a bigger statement. Defaults sustain roughly 30x the
  // 260 settlements/s the two-process rig measured.
  'limits.usage_export_retention_batch_rows': { type: 'number', default: 1_000, min: 100, max: 10_000, category: 'limits', description: 'Delivered shadow usage rows folded into the rollup and removed per retention statement. This is a lock-hold bound, not a throughput knob: measured drain rate is flat from 1,000 to 10,000 rows and collapses above it. The pruner lowers it by itself while statements are slow.' },
  'limits.usage_export_retention_run_budget_ms': { type: 'number', default: 5_000, min: 250, max: 60_000, category: 'limits', description: 'Wall-clock a single retention run may spend. A run that reaches it stops with work remaining and is rescheduled at the busy interval instead of the idle one, so a backlog is worked down by running more often rather than by deleting more per statement.' },
  'limits.usage_export_retention_pace_ms': { type: 'number', default: 25, min: 0, max: 1_000, category: 'limits', description: 'Pause between retention statements. The connection is returned to the pool for this pause, which is what stops a long catch-up from holding one slot of PT_DB_POOL_MAX continuously. 0 paces as fast as the database allows.' },
  'limits.usage_export_retention_busy_interval_seconds': { type: 'number', default: 30, min: 1, max: 3600, category: 'limits', description: 'Seconds before the next retention run when the last one stopped on its budget or left history behind the cutoff. The idle interval is one hour and applies only once a run drains.' },
  'limits.usage_export_retention_lag_alert_seconds': { type: 'number', default: 21_600, min: 60, max: 2_592_000, category: 'limits', description: 'How far the oldest unpruned delivered row may fall behind the retention cutoff before retention is reported as not keeping up. Reaching it means the outbox is growing faster than it is pruned.' },
  // Reconciliation sweep bounds. Each is a ceiling on one run, not a target.
  'limits.usage_export_reconcile_interval_minutes': { type: 'number', default: 15, min: 1, max: 1440, category: 'limits', description: 'Minutes between shadow usage reconciliation sweeps on the leader.' },
  'limits.usage_export_reconcile_lookback_hours': { type: 'number', default: 6, min: 1, max: 168, category: 'limits', description: 'How many recent settled UTC hours one reconciliation sweep re-checks. A period is re-checked until it reports match or mismatch, so this is also how long a pending period has to settle before it stops being watched.' },
  'limits.usage_export_reconcile_settlement_delay_minutes': { type: 'number', default: 10, min: 0, max: 1440, category: 'limits', description: 'How far behind the current UTC hour reconciliation starts comparing. Ingest acceptance and query visibility are not the same event; comparing a window that is still filling reports lag as loss.' },
  'limits.usage_export_reconcile_max_orgs': { type: 'number', default: 200, min: 1, max: 5000, category: 'limits', description: 'Organizations compared per period in one reconciliation sweep. A sweep that hits this ceiling reports reduced coverage rather than silently checking a subset.' },
  // JuiceFS metadata backup freshness. The object bucket holds file content
  // addressed only by integer slice id; the metadata engine holds everything
  // that turns those integers back into a filesystem. A metadata backup older
  // than this ceiling means the recovery point has silently slipped, and a
  // filesystem with NO dump at all is object data that is present but not
  // recoverable. Paired with infra/systemd/platinum-juicefs-meta-backup.timer,
  // which runs every 6h: keep this comfortably above the timer interval so one
  // skipped run does not page and two consecutive misses do. 0 reports the
  // newest backup's age without ever calling it stale.
  'limits.juicefs_meta_backup_max_age_hours': { type: 'number', default: 26, min: 0, max: 8_760, category: 'limits', description: 'How old the newest JuiceFS metadata dump may be before the filesystem is reported as having no usable recovery point. The dump is what turns the object bucket back into a filesystem, so past this age the stated RPO is no longer being met. Evaluated against the backup prefix live on every read, never against a recorded verdict. 0 disables the judgement without hiding the age.' },
  'limits.local_volume_host_min_free_gib': { type: 'number', default: 50, min: 0, max: 16_384, category: 'limits', description: 'Absolute free-space floor (GiB) that must remain on a host data disk AFTER a Local Volume reservation. Admission fails closed when host disk telemetry is missing or stale.' },
  'limits.local_volume_host_min_free_pct': { type: 'number', default: 15, min: 0, max: 90, category: 'limits', description: 'Percentage of the host data disk that must remain free AFTER a Local Volume reservation. Applied together with the absolute floor; the stricter of the two wins.' },
  // Storage-node placement floors live below, next to the installer-parity note.
  'limits.storage_node_telemetry_max_age_seconds': { type: 'number', default: 120, min: 5, max: 86_400, category: 'limits', description: 'How old a storage node\'s last heartbeat may be and still support a placement decision. Past it the node is not a candidate at all — usage numbers older than this describe the box as it was, not as it is, and admitting on them is how a node is filled past its floor.' },
  // ── Volume capacity, in GiB, for every storage engine ──────────────────────
  //
  // UNITS. The wire field is `size_gb` and it has always meant GiB (2^30
  // bytes) — JUICEFS_GIB and sharedVolumeQuota.GIB both multiply by 1024^3.
  // The wire name is frozen for compatibility; every NEW field spells the unit
  // it carries, so `*_gib` is 2^30 bytes and `*_bytes` is bytes. There is no
  // decimal gigabyte anywhere in this product.
  //
  // These two are the CUSTOMER-FACING capacity policy, deliberately separate
  // from the per-engine tier caps (localVolumeMaxSizeGiB and friends). Those
  // ration an engine; this one answers "how big may a Volume be", which is the
  // question the dashboard's create form and the SDKs ask. Both gates apply:
  // whichever refuses first refuses.
  'limits.volume_capacity_max_gib': { type: 'number', default: 5, min: 1, max: 8_192, category: 'limits', description: 'Largest capacity (GiB, 2^30 bytes) a Volume may be CREATED at, or grown to by resize, for any storage engine. Lowering it never shrinks or breaks an existing volume: it is enforced only at create and at resize-up, so a larger volume keeps working, stays attachable, and may still be resized DOWN. Per-org raise or lower via limits.org_overrides[org].volumeCapacityMaxGib (or its tier bundle).' },
  'limits.volume_capacity_default_gib': { type: 'number', default: 5, min: 1, max: 8_192, category: 'limits', description: 'Capacity (GiB, 2^30 bytes) a create form should pre-fill when the caller expresses no preference. ADVISORY ONLY: it is never substituted for a size the caller actually sent, and it does NOT change what POST /v1/volumes does when size_gb is omitted — that request-schema default is unchanged. It is clamped to the effective maximum on read, so a form can never open pre-filled with a value the next call would refuse. Per-org via limits.org_overrides[org].volumeCapacityDefaultGib (or its tier bundle).' },
  'limits.volume_inode_default': { type: 'number', default: 1_000_000, min: 1, max: 100_000_000, category: 'limits', description: 'Inode hard quota a Shared Volume create form should pre-fill when the caller expresses no preference. ADVISORY ONLY: inode_quota stays REQUIRED on POST /v1/volumes for a JuiceFS volume and this value is never substituted for one the caller sent. It is clamped on read to the effective per-org maximum (limits.org_overrides[org].juicefsVolumeMaxInodes, or its tier bundle), so a form can never open pre-filled with a quota the next call would refuse with juicefs_volume_max_inodes. Per-org via limits.org_overrides[org].juicefsVolumeDefaultInodes (or its tier bundle).' },
  // A directory-mode storage node is a GUEST on a filesystem the OS owns, so
  // these two are the only thing standing between a cache filling up and a box
  // whose root disk is full. Both apply: the pool is the filesystem's free
  // space minus BOTH, so once the node is full at its approved capacity the
  // filesystem still has (floor + margin) bytes free. The defaults are
  // duplicated as STORAGE_NODE_MIN_FREE_GIB/PCT in
  // infra/scripts/install-storage-node.sh, which is served byte-verbatim and
  // unauthenticated and so cannot read this config;
  // apps/api/src/installStorageNodeSh.guards.test.ts asserts the two copies
  // still agree, so changing one fails the build until the other follows.
  'limits.storage_node_min_free_gib': { type: 'number', default: 64, min: 0, max: 16_384, category: 'limits', description: 'Absolute free-space floor (GiB) held back from a directory-mode storage node, on a filesystem it shares with the OS. Protects the fixed-size needs that do not scale with the disk: the journal, a package upgrade unpacking a kernel, a core dump.' },
  'limits.storage_node_min_free_pct': { type: 'number', default: 10, min: 0, max: 90, category: 'limits', description: 'Percentage of a shared filesystem held back from a directory-mode storage node, on top of the absolute floor. Protects against what the fixed floor cannot see: allocation quality collapses in the last few percent, and on a 4 TB filesystem a fixed 64 GiB is only 1.6% of it.' },
  // Automatic tier upgrades (tierUpgrade.ts). OFF = the evaluator never runs — no
  // org is ever moved up a tier and no milestone credit is granted, and the
  // dashboard shows the current plan without any "unlock next tier" progression.
  // ON = orgs auto-advance free→t1→t2→t3→t4 as they verify email / add a card /
  // pay real cash (see billing.tier_ladder), and email-verify / card-link
  // milestone credits (billing.grant_*_usd) are granted once each. Upgrades-only:
  // the engine never lowers a tier. Internal orgs and orgs on a manual/non-ladder
  // tier (pro/enterprise/explicit numbers) are never touched.
  'flags.tier_auto_upgrade': { type: 'boolean', default: false, category: 'flags', description: 'Automatic tier upgrades + milestone credit grants. OFF = a TRUE KILL SWITCH: the evaluator never runs (no tier changes, no milestone grants, no upgrade CTAs) AND previously-granted auto-tiers are no longer applied — every org reverts to its manual/base limits, so flipping off is a clean rollback. ON = orgs auto-advance free→t1→t2→t3→t4 on email-verify / card-on-file / real cash paid (billing.tier_ladder), reconciling DOWN if a clawback revokes cash (billing.tier_reclaim), and one-time email-verify/card-link credits (billing.grant_*_usd) are granted. Internal + manual-tier (pro/enterprise/explicit) orgs are exempt.' },
  // Vendor-compatibility endpoints — let an unmodified third-party sandbox SDK
  // talk to Platinum by pointing it at us. OFF by default → the compat routes
  // 404 and no compat code runs. Each vendor gates independently. See
  // apps/api/src/compat/*. Requires the per-vendor domain env (e.g. PT_E2B_DOMAIN).
  'flags.compat_e2b_enabled':     { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/e2b plus configured API/envd hosts return 404.' },
  'flags.compat_daytona_enabled': { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/daytona plus root sandbox/toolbox aliases return 404.' },
  // Storage metering. OFF by default: turning it on starts billing every
  // sandbox's disk (disk_gb) per GiB-hour at pricing.storage_gb_hour_micros —
  // for RUNNING sandboxes (on top of cpu+ram) AND STOPPED ones (disk-only, no
  // compute), matching a running+standby storage model. Until it's
  // flipped on, billing is cpu+ram only (the prior behavior), so this ships
  // with zero invoice impact and you enable it deliberately.
  'billing.write_mode': { type: 'string', default: 'events', category: 'billing', validate: validateBillingWriteMode, description: 'Whether usage is metered at all, and where it is recorded. disabled = NO metering: the 60s sampler is not scheduled, no watermark moves, no credit is debited, no spend-limit scan runs, and no row is written. Correct while billing is not live — a per-minute accounting loop for usage nobody is charged for is pure cost. events = the per-minute billing_events rows only. dual = rows AND accumulators, so the two can be reconciled. accumulators = accumulators only; the per-minute rows stop but metering continues. ONE value rather than several booleans on purpose: independently mutable flags can combine into states that advance the watermark past seconds recorded nowhere. Re-enabling records a global resume epoch; each next settlement floors its interval there, so disabled time is never retro-billed.' },
  // THE ONE SWITCH: which system meters and bills.
  //
  // Separate from billing.write_mode, which chooses where NATIVE accounting
  // records what it settled. This chooses WHICH SYSTEM is in charge at all, and
  // today it accepts exactly one answer: the shadow integration is observe-only,
  // so `openmeter` is refused at write time with the reason rather than accepted
  // and then ignored. See openmeter/meteringSource.ts for what has to exist
  // before that changes.
  'billing.metering_source': { type: 'string', default: 'native', category: 'billing', validate: validateMeteringSource, description: 'Which system is authoritative for metering and billing. native = Platinum meters, prices, debits and enforces, and any external export is observe-only. openmeter is refused while the integration cannot be authoritative; the refusal names what is missing.' },
  // Written only by the write-mode transition.  Every watermark writer floors
  // its own anchor at this instant, which lets a resume be atomic without
  // locking the entire fleet of watermark rows in an admin transaction.
  'billing.resume_at': { type: 'string', default: '', category: 'billing', validate: validateEligibilityStartedAt, description: 'Internal metering-resume epoch. Do not edit directly.' },
  'billing.compact_read_from': { type: 'string', default: '', category: 'billing', validate: validateCompactReadFrom, description: 'THE COVERAGE BOUNDARY between the per-minute billing_events rows and the compact usage segments. Empty (the default) = the segments are read by nobody and every usage reader behaves exactly as it did before, which is what makes deploying the compact writer a no-op until an operator deliberately cuts over. Once set to an instant C, raw uptime rows count only where ts < C and segments count only where settled_through >= C, so every settlement is counted exactly once by exactly one side. NOT settable through the ordinary config path: setting it without atomically closing every open segment and bumping open_ver would leave in-flight settlements folding pre-C seconds into a post-C segment, which double-counts. Use the cutover action, which does all three in one transaction.' },
  'flags.bill_storage': { type: 'boolean', default: false, category: 'flags', description: 'Meter sandbox disk (disk_gb) per GiB-hour for running AND stopped sandboxes. OFF = cpu+ram only (legacy). Flip on to charge for persisted disk, standby storage included.' },
  // ── per-org capacity limits (tiers). Defaults equal the legacy env caps, so
  // an empty override map == current behavior. `org_overrides` is the tiers
  // mechanism: a JSON map {"<orgId>":{"inflight":M}} — an org present here gets
  // its own caps; any org absent falls back to the defaults.
  //
  // NOTE: there is NO standalone "max sandboxes" count cap (removed 2026-07-24).
  // The number of sandboxes an org can run is ALREADY bounded by the aggregate
  // resource POOL (limits.org_max_total_*) divided by the per-sandbox MIN floor
  // (limits.min_*) — a separate arbitrary count was redundant and could contradict
  // the pool. orgMaxSandboxes() derives the display value from pool ÷ min.
  'limits.org_max_inflight':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_INFLIGHT ?? '10'),  min: 1, max: 1_000_000, category: 'limits', description: 'Default max in-flight (provisioning/starting) sandboxes per org — a burst/stampede guard on the create pipeline, NOT a resource cap (the pool governs total resources).' },
  'limits.org_max_templates': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TEMPLATES ?? '10'), min: 1, max: 1_000_000, category: 'limits', description: 'Default max base templates per org. Per-org overrides via limits.org_overrides.' },
  // Template RETENTION. 0 = OFF, and OFF is the default on purpose: this sweep
  // deprecates templates a customer built, so turning it on fleet-wide is an
  // operator decision made after a dry run, not a deploy-time surprise. Flip it
  // with PUT /internal/admin/config/limits.template_retention_days (no deploy,
  // live in ~20s) once POST /internal/gc/template-retention?dryRun=1 shows a
  // set you are happy to lose. Recoverable either way: the sweep only ever sets
  // state='deprecated' and frees the name, so the template can be rebuilt under
  // the same name, exactly like DELETE /v1/templates/:id.
  'limits.template_retention_days': { type: 'number', default: parseInt(process.env.PT_TEMPLATE_RETENTION_DAYS ?? '0'), min: 0, max: 3650, category: 'limits', description: 'Days a SUPERSEDED base template (ready, not derived, org-owned, unused, pinned by no live sandbox) is kept before the reconciler deprecates it. 0 = OFF (default) — nothing is ever reaped for age.' },
  // Max BUILT SIZE of one template rootfs, per org. Previously a hardcoded 20480
  // constant in api/templates.ts, which meant an enterprise org building a large
  // image got the same ceiling as a free workspace. Now resolved override > tier >
  // this default, exactly like org_max_templates. Admins stay uncapped (maxSizeMb 0).
  // Raising this raises the ext4 grow-to-fit ceiling of every sandbox built from the
  // template, which is what the scheduler's disk over-provision guard reserves
  // against — so tier increases here directly consume host disk headroom.
  'limits.org_max_template_size_mb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TEMPLATE_SIZE_MB ?? '20480'), min: 256, max: 512_000, category: 'limits', description: 'Default max built template size (MB) per org. Per-tier via limits.tiers[tier].maxTemplateSizeMb, per-org via limits.org_overrides[org].maxTemplateSizeMb. Admins are uncapped.' },
  // Per-SANDBOX SPEC ceilings — the max size ONE sandbox may be, resolved per-org
  // (override > tier > this default), enforced on create + resize (see orgSpecLimits).
  // Default = the FREE tier: an UNASSIGNED org (a new/personal workspace) is capped at
  // free, NOT unlimited. Only an org explicitly on a higher tier/override gets more (up
  // to the absolute create-schema max — sandboxes.ts cpu.max=16 etc. — which Zod enforces
  // as the hard ceiling, so a tier value above it can't take effect).
  'limits.org_max_cpu':     { type: 'number', default: parseInt(process.env.PT_ORG_MAX_CPU ?? '2'),      min: 1,   max: 16,     category: 'limits', description: 'Default (free-tier) max vCPU per SINGLE sandbox for an unassigned org. Per-tier via limits.tiers[tier].maxCpu, per-org via limits.org_overrides[org].maxCpu.' },
  'limits.org_max_ram_mb':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_RAM_MB ?? '2048'), min: 128, max: 32768,  category: 'limits', description: 'Default (free-tier) max RAM (MB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxRamMb.' },
  'limits.org_max_disk_gb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_DISK_GB ?? '10'),  min: 1,   max: 100,    category: 'limits', description: 'Default (free-tier) max disk (GB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxDiskGb.' },
  // How many LIVE organizations one user may own. Counts orgs where the user is
  // `owner` and the org is not tombstoned, so deleting an org frees a slot and a
  // user is never permanently stuck at the ceiling by their own cleanup.
  //
  // This is the ONLY enforcement of that ceiling. Better Auth's organization
  // plugin carries an `organizationLimit: 5` (src/auth/index.ts), but it guards
  // its own POST /api/auth/organization/create, and nothing in this product calls
  // that route — the dashboard posts to POST /v1/auth/orgs. So the plugin's cap
  // guarded a door nobody walks through and org creation was unbounded: one
  // account could loop the endpoint and mint orgs indefinitely, each landing on
  // the default free-tier allowance. Kept at 5 to match the intent already
  // written there; raise per deployment rather than per user.
  'limits.max_orgs_per_user': { type: 'number', default: parseInt(process.env.PT_MAX_ORGS_PER_USER ?? '5'), min: 1, max: 1000, category: 'limits', description: 'Max LIVE organizations a single user may OWN (deleted orgs do not count, so deleting one frees a slot). Enforced on POST /v1/auth/orgs; platform admins are exempt. Orgs a user merely belongs to are never counted.' },
  // Per-ORG AGGREGATE resource pool — the TOTAL vCPU / RAM summed across all of an
  // org's currently-allocated (running/starting/provisioning) sandboxes, the Daytona
  // model. 0 = UNLIMITED (the default, so this is a no-op until a tier/override sets a
  // ceiling). Enforced in the spawn advisory lock + resize + start. Stopped/archived
  // sandboxes free the pool (they free host CPU/RAM), matching per-host cpu_allocated.
  'limits.org_max_total_cpu':     { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_CPU ?? '32'),     min: 0, max: 1_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE vCPU pool: max total vCPU across all RUNNING sandboxes for an unassigned org. 0 = unlimited (enterprise). Per-tier via limits.tiers[tier].maxTotalCpu.' },
  'limits.org_max_total_ram_mb':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_RAM_MB ?? '65536'), min: 0, max: 1_000_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE RAM pool (MB) across all RUNNING sandboxes. 0 = unlimited. Per-tier via limits.tiers[tier].maxTotalRamMb.' },
  'limits.org_max_total_disk_gb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_DISK_GB ?? '320'), min: 0, max: 10_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE disk pool (GB) across all RUNNING sandboxes. 0 = unlimited. Per-tier via limits.tiers[tier].maxTotalDiskGb.' },
  // Per-SANDBOX FLOOR — the SMALLEST a sandbox may be, GLOBAL (a boot-safety floor, not
  // a per-tier policy: too little RAM and the in-VM agent won't boot → a spurious
  // failed-start that looks like a platform bug). Enforced on create + resize for
  // everyone (no admin bypass — a broken box is broken for anyone). Effective floor =
  // max(this, the template's own minimum). Admin-tunable in the config editor.
  'limits.min_cpu':     { type: 'number', default: parseInt(process.env.PT_MIN_CPU ?? '1'),      min: 1,   max: 16,    category: 'limits', description: 'Per-sandbox FLOOR: min vCPU any sandbox may request (create + resize reject below this).' },
  'limits.min_ram_mb':  { type: 'number', default: parseInt(process.env.PT_MIN_RAM_MB ?? '256'), min: 128, max: 32768, category: 'limits', description: 'Per-sandbox FLOOR: min RAM (MB). Below this the in-VM agent may fail to boot.' },
  'limits.min_disk_gb': { type: 'number', default: parseInt(process.env.PT_MIN_DISK_GB ?? '1'),  min: 1,   max: 100,   category: 'limits', description: 'Per-sandbox FLOOR: min disk (GB) any sandbox may request.' },
  // Per-ORG spawn rate bucket, checked alongside the per-IP one (PT_SPAWN_RATE_PER_S).
  // The IP bucket is trivially defeated by rotating source IPs with one valid
  // token; an org identity cannot be rotated. Both are live-reloadable here.
  'limits.spawn_org_rate_per_s': { type: 'number', default: 20, min: 0, max: 1000, category: 'limits', description: 'Per-ORG sandbox-spawn request rate (req/s sustained), across every IP and user in the org. Deliberately looser than the per-IP bucket: it is an anti-flood ceiling, not a fair-share quota. 0 disables the org bucket. Independent of PT_SPAWN_RATE_PER_S (the per-IP bucket). Note: in-memory per CP process, so on a multi-CP or blue-green-overlap deploy the effective rate is N x this value.' },
  'limits.spawn_org_burst':      { type: 'number', default: 100, min: 1, max: 10000, category: 'limits', description: 'Burst size for the per-org spawn bucket. Must comfortably exceed a legitimate fan-out (an org may hold 25-500 sandboxes by tier and creates them in bursts), so only abuse trips it.' },
  // EXPERIMENTAL apps quota (flags.apps_enabled). Default max live apps per org.
  'limits.org_max_apps': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_APPS ?? '5'), min: 0, max: 1_000_000, category: 'limits', description: 'Default max live apps per org (EXPERIMENTAL /v1/apps). Per-org overrides via limits.org_overrides[orgId].apps.' },
  // EXPERIMENTAL apps — GitHub App creds for the zero-friction "connect GitHub"
  // flow (register the App ONCE by hand, paste id/key/secret here or via env).
  // Empty = the App connect flow is disabled; PAT connections still work.
  'github.app_id':          { type: 'string', default: process.env.GITHUB_APP_ID ?? '',          category: 'github', description: 'GitHub App id (or client id) — iss claim for installation-token JWTs.' },
  'github.app_slug':        { type: 'string', default: process.env.GITHUB_APP_SLUG ?? '',        category: 'github', description: 'GitHub App slug → the install URL github.com/apps/<slug>/installations/new.' },
  'github.app_private_key': { type: 'string', default: process.env.GITHUB_APP_PRIVATE_KEY ?? '', category: 'github', description: 'GitHub App private key (PEM). Signs the RS256 JWT that mints installation tokens.' },
  'github.app_client_id':     { type: 'string', default: process.env.GITHUB_APP_CLIENT_ID ?? '',     category: 'github', description: 'GitHub App OAuth client id (verify installer via code→user token).' },
  'github.app_client_secret': { type: 'string', default: process.env.GITHUB_APP_CLIENT_SECRET ?? '', category: 'github', description: 'GitHub App OAuth client secret.' },
  'github.webhook_secret':  { type: 'string', default: process.env.GITHUB_WEBHOOK_SECRET ?? '',   category: 'github', description: 'GitHub App webhook secret — verifies X-Hub-Signature-256 on the shared app webhook.' },
  // Named tiers: a tier bundles {sandboxes,inflight,templates}. An org is put on
  // a tier via limits.org_overrides[orgId].tier; the tier supplies the base caps.
  // Tiers are pure UI/operator convenience — the resolver still reads numbers, so
  // an org can also carry explicit per-field numbers that override its tier.
  // The ladder tiers free < t1 < t2 < t3 < t4 are the rungs the automatic
  // tier-upgrade engine (tierUpgrade.ts, gated by flags.tier_auto_upgrade) climbs
  // on email-verify / card-on-file / real cash paid — see billing.tier_ladder for
  // the qualification rules. Each rung is >= the free floor on every dimension, so
  // an upgrade never reduces an org (upgrades-only). `pro`/`enterprise` are kept
  // for existing manual assignments and are NOT part of the auto-ladder — the
  // engine never touches an org sitting on a non-ladder tier.
  'limits.tiers':             { type: 'json',   default: {
    free: { inflight: 10, templates: 10, maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10, maxTotalCpu: 32, maxTotalRamMb: 65536, maxTotalDiskGb: 320, ...SHARED_VOLUME_TIER_DEFAULTS.free, ...JUICEFS_VOLUME_TIER_DEFAULTS.free },
    t1: { inflight: 15, templates: 20, maxCpu: 4, maxRamMb: 4096, maxDiskGb: 20, maxTotalCpu: 48, maxTotalRamMb: 98304, maxTotalDiskGb: 480, ...SHARED_VOLUME_TIER_DEFAULTS.t1, ...JUICEFS_VOLUME_TIER_DEFAULTS.t1 },
    t2: { inflight: 25, templates: 50, maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000, ...SHARED_VOLUME_TIER_DEFAULTS.t2, ...JUICEFS_VOLUME_TIER_DEFAULTS.t2 },
    t3: { inflight: 40, templates: 200, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 256, maxTotalRamMb: 524288, maxTotalDiskGb: 4000, ...SHARED_VOLUME_TIER_DEFAULTS.t3, ...JUICEFS_VOLUME_TIER_DEFAULTS.t3 },
    t4: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 512, maxTotalRamMb: 1048576, maxTotalDiskGb: 8000, ...SHARED_VOLUME_TIER_DEFAULTS.t4, ...JUICEFS_VOLUME_TIER_DEFAULTS.t4 },
    pro: { inflight: 25, templates: 50, maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000, ...SHARED_VOLUME_TIER_DEFAULTS.t2, ...JUICEFS_VOLUME_TIER_DEFAULTS.t2 },
    enterprise: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0, ...SHARED_VOLUME_TIER_DEFAULTS.enterprise, ...JUICEFS_VOLUME_TIER_DEFAULTS.enterprise },
  }, validate: validateTiers, category: 'limits', description: 'Named resource tiers, including hard Shared Volume count, size, aggregate, snapshot, mount, and rate limits. Zero Shared Volume counts/sizes disable creation; no Shared Volume limit uses zero to mean unlimited.' },
  'limits.org_overrides':     { type: 'json',   default: {},  validate: validateOrgOverrides, category: 'limits', description: 'Per-org limit assignments: {"<orgId>":{"tier":"pro"}} to put an org on a named tier, or explicit {"sandboxes":N,"inflight":M,"templates":T} (explicit numbers override the tier). Absent orgs use the defaults above.' },
  // Retention: how many days a STOPPED sandbox may sit on local host disk
  // before the reconciler auto-archives it (stopped → tar+zstd to S3 → local
  // dir freed → state='archived'; a start re-fetches and resumes it — offload,
  // never delete). This is the DEFAULT/MAX an org's boxes get. An org can LOWER
  // it via limits.org_overrides[orgId].maxRetentionDays (or its tier), but the
  // resolver hard-clamps to RETENTION_CEILING_DAYS (30) — no org can raise it
  // above the platform ceiling. Persistent create defaults auto_archive_days to
  // this; the create handler then min()'s it with the ceiling.
  'limits.max_retention_days': { type: 'number', default: 7, min: 1, max: 30, category: 'limits', description: 'Default days a STOPPED sandbox stays on local disk before auto-archiving to S3 (offload, resumable, never deleted). Per-org lower via limits.org_overrides[orgId].maxRetentionDays or its tier. Hard platform ceiling is 30 days regardless.' },
  // Audit-log retention per org — the reconciler trims each org to its most-recent
  // auditMaxRows AND drops rows older than auditMaxAgeDays (org-scoped rows only;
  // platform-forensics rows with no org_id are exempt and kept indefinitely).
  'limits.audit_max_rows':     { type: 'number', default: 10000, min: 100, max: 10_000_000, category: 'limits', description: 'Max audit-log rows kept per org — the reconciler trims each org to its most-recent N. Per-org override via limits.org_overrides[orgId].auditMaxRows or its tier. Platform-forensics rows (no org_id) are exempt.' },
  'limits.audit_max_age_days': { type: 'number', default: parseInt(process.env.PT_AUDIT_RETENTION_DAYS ?? '90'), min: 1, max: 3650, category: 'limits', description: 'Max age (days) of an org’s audit-log rows before the reconciler purges them. Per-org override via limits.org_overrides[orgId].auditMaxAgeDays or its tier.' },
  // ── prepaid credits / Stripe billing ───────────────────────────────────
  // OFF by default: when on, the 60s usage sampler DEBITS each org's credit
  // balance (billing.ts) AND POST /v1/sandboxes is refused with 402 once an
  // org's balance hits zero. OFF == today's behavior exactly: usage events are
  // still written, but no balance is touched and creation is never gated. Flip
  // on deliberately once orgs have funded balances. Admins are exempt.
  'flags.billing_enforced': { type: 'boolean', default: false, category: 'flags', description: 'Prepaid-credit enforcement. ON = the 60s sampler debits balances, create/start/resume/restore/clone/fork 402 at balance <= 0 (billingGate.ts), and the reconciler stops running sandboxes once a balance has been negative longer than billing.negative_grace_minutes. OFF = metering only (legacy). Admins and internal orgs (bauth_organization.metadata.internal=true) are exempt; billing.enforce_org_allowlist scopes a pilot rollout. Fund trial credits (billing.trial_credit_usd) BEFORE flipping so new signups are not blocked at $0. ROLLBACK NOTE: builds older than the enforcement commit refuse to boot while this flag is true — flip it off before rolling back, or set PT_BILLING_ENFORCEMENT_OVERRIDE=i-know-what-im-doing in the old build\'s env.' },
  // Purchasable credit packs shown in the dashboard. usd is the price charged
  // via Stripe Checkout; the org receives usd × (1 + bonus_pct/100) of credit
  // (bonus_pct is a volume discount, optional). Edited live via the admin config.
  'billing.credit_packs':   { type: 'json',   default: [
    { id: 'starter', usd: 10 },
    { id: 'pro',     usd: 50 },
    { id: 'scale',   usd: 200 },
  ], category: 'billing', description: 'Purchasable credit packs: [{"id":"...","usd":N}]. Credited 1:1. (Optional bonus_pct per pack is supported but off by default — set it only if you want a volume discount.) Validated: unique non-empty id, finite usd > 0, bonus_pct finite in [0,100].', validate: validateCreditPacks },
  // Custom "enter any amount" top-up alongside the fixed packs. enabled=false
  // hides it; min/max bound what a buyer may enter (no bonus on custom amounts).
  'billing.custom_amount':  { type: 'json',   default: { enabled: true, min_usd: 5, max_usd: 1000 },
    category: 'billing', description: 'Custom credit top-up: {"enabled":bool,"min_usd":N,"max_usd":M}. Lets buyers enter any amount in [min,max]; credited 1:1 (no bonus).', validate: validateCustomAmount },
  // One-time signup grant so a fresh org can evaluate before paying. Granted
  // ONLY by the signup personal-org hook (auth/index.ts user.create.after) —
  // deliberately NEVER on POST /v1/auth/orgs, which would let one account farm
  // the grant by looping org creation. Idempotent per org via the ledger's
  // UNIQUE idempotency key. 0 disables the grant.
  // BOUNDED (0..1000): unbounded, a fat-fingered 100000 here grants $100,000 of
  // real credit to EVERY new signup, unreviewed, within one config-refresh (20s).
  'billing.trial_credit_usd': { type: 'number', default: 10, min: 0, max: 1000, category: 'billing', description: 'One-time trial credit (USD) granted to the personal org created at SIGNUP (not to later POST /v1/auth/orgs orgs — that would allow farming trial credits by looping org creation). 0 = no trial. Affects future signups only; idempotent per org.' },
  // ── milestone credit grants + tier-upgrade engine (tierUpgrade.ts) ─────────
  // One-time bonus credit for reaching a milestone (the Daytona-style "free money
  // on the way in"). Bonus → recorded with NULL cash, so it NEVER counts toward
  // the cash-based tier rungs. Granted once per org (idempotency key
  // milestone:<name>:<orgId>) and only while flags.tier_auto_upgrade is on.
  // 0 = that milestone grants nothing. Signup's grant stays on trial_credit_usd.
  'billing.grant_email_verified_usd': { type: 'number', default: 0, min: 0, max: 1000, category: 'billing', description: 'One-time bonus credit (USD) the first time an org owner verifies their email. Bonus (records no cash, so it cannot climb a paid tier). 0 = disabled. Only while flags.tier_auto_upgrade is on.' },
  'billing.grant_card_linked_usd':    { type: 'number', default: 0, min: 0, max: 1000, category: 'billing', description: 'One-time bonus credit (USD) the first time an org saves a payment card. Bonus (records no cash). 0 = disabled. Only while flags.tier_auto_upgrade is on.' },
  // enforce = the evaluator mutates limits.org_overrides. observe = it only logs
  // the decision to billing_tier_grants (a dry-run). Anything != 'observe' is
  // treated as enforce (default-safe).
  'billing.tier_upgrade_mode': { type: 'string', default: 'enforce', category: 'billing', description: 'How auto tier-upgrades apply: "enforce" (default) changes the org\'s limits; "observe" only records the decision to billing_tier_grants without changing limits (dry-run). Ignored while flags.tier_auto_upgrade is off.', validate: validateTierMode },
  // Reconcile-to-qualification vs strict upgrades-only. true (default, SECURE) =
  // an org is always set to the highest rung it CURRENTLY qualifies for, so a
  // refund / chargeback / card-removal that revokes a condition re-qualifies its
  // AUTO tier back down (never below the free floor, never a manual tier). false =
  // literal upgrades-only: a tier, once earned, is never lowered even if the cash
  // that bought it is clawed back — simpler, but a pay-then-refund keeps the tier
  // for free, so only set false if you accept that.
  'billing.tier_reclaim': { type: 'boolean', default: true, category: 'billing', description: 'true (default) = auto tiers reconcile to current qualification (a clawback / removed card can lower an AUTO tier, never below free, never a manual tier). false = upgrades-only (earned tiers never lowered — but pay-then-refund keeps the tier for free). Ignored while flags.tier_auto_upgrade is off.' },
  // Rollout cutoff for PAID qualification. Automatic tiers deliberately do NOT count
  // historical spend: only cash paid at/after this timestamp counts toward the paid
  // rungs (t2+). "" = no cutoff (count all cash — dev/test only). Set it to the
  // rollout instant in prod so existing orgs stay on their current limits until they
  // pay NEW money. Milestone bonuses are likewise only granted on new post-rollout
  // events, never for legacy verified-email / old-card state.
  'billing.tier_eligibility_started_at': { type: 'string', default: '', category: 'billing', description: 'ISO-8601 timestamp: only credit_ledger cash rows created at/after this count toward paid tier qualification (t2+). "" = no cutoff (all cash counts — use only in dev). Set to the rollout instant so historical purchases never auto-promote existing orgs. Ignored while flags.tier_auto_upgrade is off.', validate: validateEligibilityStartedAt },
  // The upgrade ladder. rank orders the rungs (higher = better); tier names a key
  // in limits.tiers. requires: emailVerified (owner), savedCard (card on file),
  // cashPaidCents (net REAL cash in cents), window 'cumulative' (all-time) |
  // 'rolling30d'. An org gets the highest rank whose requires are ALL met.
  'billing.tier_ladder': { type: 'json', default: [
    { tier: 'free', rank: 0, requires: {} },
    { tier: 't1',   rank: 1, requires: { emailVerified: true } },
    { tier: 't2',   rank: 2, requires: { emailVerified: true, savedCard: true, cashPaidCents: 2500,   window: 'cumulative' } },
    { tier: 't3',   rank: 3, requires: { cashPaidCents: 50000,  window: 'cumulative' } },
    { tier: 't4',   rank: 4, requires: { cashPaidCents: 200000, window: 'rolling30d' } },
  ], category: 'billing', description: 'Automatic tier-upgrade ladder: [{tier,rank,requires:{emailVerified?,savedCard?,cashPaidCents?,window?}}]. tier must be a key in limits.tiers (a rung with no bundle is safely skipped). An org receives the highest rank whose requires are all satisfied (net real cash only — promo/bonus never counts). window: cumulative | rolling30d. Ignored while flags.tier_auto_upgrade is off. Validated: unique tiers, unique integer ranks, non-negative cash, valid window.', validate: validateTierLadder },
  // Dashboard warning threshold. The banner is only shown when enforcement is
  // on — with it off a "low credits" warning would threaten consequences that
  // don't exist.
  'billing.low_balance_warn_usd': { type: 'number', default: 5, min: 0, max: 10000, category: 'billing', description: 'Dashboard shows the low-credit warning banner when an org balance falls below this (USD). Only shown while flags.billing_enforced is on. 0 = warn only once the balance is exhausted.' },
  // How long a balance may sit below zero before the reconciler stops the
  // org's running sandboxes (stop, never delete — disk is kept and the boxes
  // restart after a top-up). The grace exists because debits land on a 60s
  // sampling cadence: a box legitimately runs a little past $0.
  // BOUNDED (0..10080 = 7 days): the reaper's grace window. Unbounded, a typo
  // could park it far enough out that no negative org is ever stopped.
  // HOW FAR BEHIND A SANDBOX MAY FALL BEFORE THE EXCESS IS WRITTEN OFF.
  //
  // The sampler bills at most MAX_SAMPLE_SECS (900) per sandbox per cycle, and
  // the watermark now advances only to the instant actually billed, so a backlog
  // DRAINS at roughly 15x wall-clock instead of being forgiven. That is the right
  // default — the alternative destroyed 9.5% of revenue under ordinary peak load
  // — but an unbounded catch-up is its own hazard: a fleet that stopped settling
  // for a month would eventually present one customer with a month of arrears in
  // a single invoice, for usage they were never charged for as it happened.
  //
  // So the catch-up is bounded. Anything older than this is skipped: the
  // watermark jumps over it, the seconds are NOT billed, and every one of them is
  // counted into platinum_billing_forgiven_secs_total and logged with the sandbox
  // id. The loss is explicit and alarmed rather than silent and structural, which
  // is the whole difference from the behaviour this replaces.
  //
  // 24h is deliberately far outside normal operation: at a 15x drain rate a
  // sandbox only reaches it if settlement has been broken for over a day, at
  // which point billing a day-and-a-half lump is a decision somebody should make
  // knowingly. 0 disables the write-off entirely (unbounded catch-up).
  // WHAT AN EXPIRED SPEND-LIMIT VERDICT MEANS. See spendGatePolicy.ts for the
  // full argument; in short, the gate caches a per-org verdict for 10 minutes
  // and then discards it, which means a sweep that stops completing silently
  // stops enforcing every limit it was computing. 'open' is the shipped
  // behaviour and stays the default; 'last_known' keeps serving the last
  // computed verdict instead, so an org already found over its limit is not
  // un-blocked by the evaluator falling behind.
  // HOW LONG ONE SETTLEMENT MAY PIN AN ORG'S WALLET ROW.
  //
  // The sampler debits every org in a batch inside one transaction, so the first
  // org's credit_accounts row is locked until COMMIT: measured 679 ms at 500
  // orgs and 942 ms at 1,000. Live request settlement runs with
  // lock_timeout = '500ms', so past that it dies 55P03 and rolls back, and its
  // backlog lives in process memory. At production's 13.75 ms round trip the
  // crossover is ~18 orgs, because each debit is three statements and each pays
  // the RTT — hence the default of 16.
  //
  // Lower = shorter lock hold, more commits. 0 = one transaction per batch, the
  // behaviour before this knob existed.
  'billing.settle_orgs_per_tx': { type: 'number', default: 16, min: 0, max: 100000, category: 'billing', description: 'Maximum organizations one uptime-settlement transaction may debit, and therefore how long it pins the first one\'s credit_accounts row. Bounds the window in which live request settlement (lock_timeout 500ms) is evicted. 0 = no chunking (one transaction per batch).' },
  // How long a settlement waits for a row lock before giving up on its chunk.
  // Without a bound the sampler blocks indefinitely behind any other writer of
  // the same row while HOLDING everything it has already locked, so one stuck
  // row freezes the batch. 2s is far above the ~20ms a healthy chunk needs and
  // far below the cycle.
  'billing.settle_lock_timeout_ms': { type: 'number', default: 2000, min: 100, max: 30000, category: 'billing', description: 'Milliseconds one uptime-settlement transaction waits for a row lock before deferring that chunk to the next cycle (55P03). Bounds how long a single contended row can freeze the sampler.' },
  'billing.spend_limit_stale_policy': { type: 'string', default: 'open', category: 'billing', description: "What the spend-limit gate answers once a cached verdict is older than 10 minutes: 'open' (discard it, block nobody — the shipped behaviour) or 'last_known' (keep serving the last verdict, so an org already found OVER its limit stays blocked). Never invents a block: an org the evaluator never found over is never blocked under either setting.", validate: (v: unknown) => (v === 'open' || v === 'last_known') ? null : "must be 'open' or 'last_known'" },
  'billing.max_arrears_secs': { type: 'number', default: 86400, min: 0, max: 2592000, category: 'billing', description: 'Seconds of unsettled usage a sandbox may accumulate before the excess is WRITTEN OFF instead of billed. Bounds how large a catch-up invoice can get after a settlement outage. Every forgiven second is counted in platinum_billing_forgiven_secs_total and logged. 0 = never write off (unbounded catch-up).' },
  'billing.negative_grace_minutes': { type: 'number', default: 60, min: 0, max: 10080, category: 'billing', description: 'Minutes an org balance may stay negative before running sandboxes are auto-STOPPED (never deleted) by the reconciler. Applies only while flags.billing_enforced is on.' },
  // Pilot-rollout scope for enforcement. Non-empty = ONLY these org ids are
  // enforced (gated + debited + reaped); everyone else stays metering-only.
  // Empty [] = enforcement applies to all orgs. Lets real-money enforcement
  // roll out org-by-org instead of a cluster-wide flip.
  'billing.enforce_org_allowlist': { type: 'json', default: [], category: 'billing', description: 'Org ids to scope billing enforcement to: ["org_..."]. Empty = all orgs. Ignored while flags.billing_enforced is off.', validate: validateOrgIdList },
  // ── auto top-up (autoTopup.ts) ───────────────────────────────────────────
  // Master kill switch for the off-session recharge sweep. DEFAULT OFF, and that
  // is deliberate: credit_accounts.auto_topup_enabled rows already exist in
  // production from the period when the setting was stored but inert, so flipping
  // this on immediately starts charging cards that those orgs opted into under a
  // UI that never charged them. Announce, then enable.
  'flags.auto_topup': { type: 'boolean', default: false, category: 'flags', description: 'Off-session auto top-up sweep. ON = orgs with auto_topup_enabled, a saved card and a balance below their threshold are charged automatically (top-up-to-target). OFF = settings are stored but never acted on. WARNING: orgs opted in while the feature was inert — announce before enabling.' },
  'billing.auto_topup_min_amount_usd': { type: 'number', default: 5, min: 1, max: 100000, category: 'billing', description: 'Smallest auto top-up amount a customer may configure (USD).' },
  'billing.auto_topup_max_amount_usd': { type: 'number', default: 2000, min: 1, max: 100000, category: 'billing', description: 'Largest auto top-up amount a customer may configure (USD).' },
  // Runaway guards. Even with top-up-to-target semantics and the one-in-flight DB
  // index, a pathological usage spike could legitimately re-trigger repeatedly;
  // these bound the blast radius in money and in attempts per day.
  'billing.auto_topup_daily_cap_usd': { type: 'number', default: 2000, min: 0, max: 1000000, category: 'billing', description: 'Maximum total auto top-up charged to one org in a rolling 24h. 0 = no cap. Charges are CLAMPED to the remaining headroom; auto top-up is suspended only once the headroom cannot fund a minimum top-up. Keep this >= billing.auto_topup_max_amount_usd, or an org configuring the max amount can never top up at all.' },
  'billing.auto_topup_max_attempts_per_day': { type: 'number', default: 6, min: 1, max: 100, category: 'billing', description: 'Maximum auto top-up ATTEMPTS (successful or not) per org in a rolling 24h.' },
  // The customer sets a threshold and a TARGET ("bring my balance to $Y"), not an
  // amount to add. This is the minimum distance between them: too small a gap
  // means the balance re-crosses the threshold almost immediately and the org
  // churns through attempts and card-issuer velocity limits for pennies.
  'billing.auto_topup_min_gap_usd': { type: 'number', default: 10, min: 1, max: 100000, category: 'billing', description: 'Minimum difference between the auto top-up threshold and the target balance (USD). The target must be at least this much higher than the threshold.' },
  'billing.auto_topup_cooldown_minutes': { type: 'number', default: 15, min: 1, max: 1440, category: 'billing', description: 'Minimum minutes between auto top-up attempts for one org, measured from the last attempt regardless of outcome.' },
  // How long an unpaid Checkout quote (billing_orders row) stays claimable before
  // it is marked expired. Stripe sessions themselves expire at 24h; the extra
  // margin covers the async-settlement rails.
  'billing.order_ttl_hours': { type: 'number', default: 72, min: 1, max: 720, category: 'billing', description: 'Hours an unpaid purchase quote stays valid before being marked expired.' },
  // ── invoices (billingInvoices.ts) ────────────────────────────────────────
  // Ask Stripe to issue a real, numbered invoice (PDF + hosted page) for every
  // credit purchase. Purely a document: the grant still comes from the frozen
  // quote in billing_orders, and the invoice.* webhook events never move money.
  // ON by default — a customer who paid is entitled to the paperwork.
  'flags.purchase_invoices': { type: 'boolean', default: true, category: 'flags', description: 'Issue a Stripe invoice (numbered, PDF + hosted page) for each credit purchase. OFF = Checkout collects payment with no invoice document; grants are unaffected either way.' },
  // Charge auto top-ups THROUGH an invoice (create → finalize → pay) instead of a
  // bare off-session PaymentIntent, so an automatic recharge produces the same
  // paperwork a manual purchase does. DEFAULT OFF: this is the live money path,
  // and the invoice route is three Stripe calls where the PaymentIntent route is
  // one. Each attempt records which route charged it (topup_attempts.charge_mode),
  // so flipping this cannot confuse the reaper about an attempt already in flight.
  'flags.topup_invoices': { type: 'boolean', default: false, category: 'flags', description: 'Charge auto top-ups via a Stripe invoice (create → finalize → pay) so each recharge gets a numbered PDF. OFF = the off-session PaymentIntent path. Only affects attempts started after the flip; in-flight attempts settle on the route that created them.' },
  // ── placement / regions ──────────────────────────────────────────────────
  // The public↔datacenter map used both for scheduling and for the region a user
  // picks. Users only ever see/select the PUBLIC region; a host self-reports a raw
  // datacenter (hosts.region) that MUST appear under exactly one region here to be
  // placeable + to render (else its templates/sandboxes would show the raw DC).
  // Edit to add a region or move a datacenter between regions — live, no deploy.
  // Default seeded from code (regionsDefault.ts); blanking to {} falls back to it.
  'placement.regions': { type: 'json', default: DEFAULT_REGIONS, category: 'placement', description: 'Public region → datacenters map: {"<region>":{"label":"...","datacenters":["<dc>",...]}}. Users pick the public region; each host self-reports a raw datacenter that must be listed under exactly one region to be reachable and to display as that region.' },
};

// Key constants so wiring code can't typo a key (a typo would silently read the
// wrong/no key). Use these at call sites, not raw strings.
export const K = {
  CPU_PRICE:        'pricing.cpu_second_micros',
  RAM_PRICE:        'pricing.ram_gib_second_micros',
  STORAGE_PRICE:    'pricing.storage_gb_hour_micros',
  REQUESTS_PRICE:   'pricing.requests_micros',
  COMPETITOR_REF:   'pricing.competitor_reference',
  PLATINUM_FACTOR:  'pricing.platinum_target_factor',
  INFRA_COST_HOST_HR: 'pricing.infra_cost_per_host_hour_usd',
  CPU_REFUSE_PCT:   'overcommit.host_cpu_refuse_pct',
  RAM_REFUSE_PCT:   'overcommit.host_ram_refuse_pct',
  CPU_ALLOC_RATIO:  'overcommit.cpu_alloc_ratio',
  RAM_ALLOC_RATIO:  'overcommit.ram_alloc_ratio',
  PEER_REPLICA_FANOUT: 'storage.peer_replica_fanout',
  WARMPOOL_SPARE_MULT: 'warmpool.spare_multiplier',
  ONDEMAND_RESTORE: 'flags.ondemand_restore',
  STATEFUL_TEMPLATES: 'flags.stateful_templates',
  SANDBOX_CREATE:   'flags.sandbox_creation_enabled',
  GITHUB_APP_ID:          'github.app_id',
  GITHUB_APP_SLUG:        'github.app_slug',
  GITHUB_APP_PRIVATE_KEY: 'github.app_private_key',
  GITHUB_APP_CLIENT_ID:     'github.app_client_id',
  GITHUB_APP_CLIENT_SECRET: 'github.app_client_secret',
  GITHUB_WEBHOOK_SECRET:  'github.webhook_secret',
  APPS_ENABLED:     'flags.apps_enabled',
  CELL_RUNTIME:     'flags.cell_runtime_enabled',
  PROMOTIONS:       'flags.promotions',
  VOLUMES_ENABLED:  'flags.volumes_enabled',
  BILL_VOLUMES:     'flags.bill_volumes',
  VOLUME_PRICE:     'billing.volume_gib_hour_micros',
  VOLUME_SNAPSHOT_PRICE: 'billing.volume_snapshot_gib_hour_micros',
  SHARED_VOLUMES_ENABLED: 'flags.shared_volumes_enabled',
  SHARED_VOLUME_CREATION_ENABLED: 'flags.shared_volume_creation_enabled',
  SHARED_VOLUME_RW_MOUNTS_ENABLED: 'flags.shared_volume_rw_mounts_enabled',
  SHARED_VOLUME_SNAPSHOTS_ENABLED: 'flags.shared_volume_snapshots_enabled',
  SHARED_VOLUME_EMERGENCY_WRITE_LOCK: 'flags.shared_volume_emergency_write_lock',
  SHARED_VOLUME_RECONCILE_DRIFT_GIB: 'limits.shared_volume_reconcile_drift_gib',
  JUICEFS_VOLUMES_ENABLED: 'flags.juicefs_volumes_enabled',
  JUICEFS_MULTI_RW_ENABLED: 'flags.juicefs_multi_rw_enabled',
  JUICEFS_SNAPSHOTS_ENABLED: 'flags.juicefs_snapshots_enabled',
  JUICEFS_GIT_WORKSPACES_ENABLED: 'flags.juicefs_git_workspaces_enabled',
  JUICEFS_BILLING_EVIDENCE_ENABLED: 'flags.juicefs_billing_evidence_enabled',
  JUICEFS_EMERGENCY_WRITE_LOCK: 'flags.juicefs_emergency_write_lock',
  USAGE_EXPORT_CAPTURE_ENABLED:  'flags.usage_export_capture_enabled',
  USAGE_EXPORT_DELIVERY_ENABLED: 'flags.usage_export_delivery_enabled',
  USAGE_EXPORT_MAX_BACKLOG:      'limits.usage_export_max_backlog',
  USAGE_EXPORT_BATCH_SIZE:       'limits.usage_export_batch_size',
  USAGE_EXPORT_RECONCILE_ENABLED: 'flags.usage_export_reconcile_enabled',
  USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS: 'limits.usage_export_backlog_sample_seconds',
  USAGE_EXPORT_CONCURRENCY:      'limits.usage_export_concurrency',
  USAGE_EXPORT_RETENTION_DAYS:   'limits.usage_export_retention_days',
  USAGE_EXPORT_RETENTION_BATCH_ROWS: 'limits.usage_export_retention_batch_rows',
  USAGE_EXPORT_RETENTION_RUN_BUDGET_MS: 'limits.usage_export_retention_run_budget_ms',
  USAGE_EXPORT_RETENTION_PACE_MS: 'limits.usage_export_retention_pace_ms',
  USAGE_EXPORT_RETENTION_BUSY_INTERVAL_SECONDS: 'limits.usage_export_retention_busy_interval_seconds',
  USAGE_EXPORT_RETENTION_LAG_ALERT_SECONDS: 'limits.usage_export_retention_lag_alert_seconds',
  USAGE_EXPORT_RECONCILE_INTERVAL_MINUTES: 'limits.usage_export_reconcile_interval_minutes',
  USAGE_EXPORT_RECONCILE_LOOKBACK_HOURS: 'limits.usage_export_reconcile_lookback_hours',
  USAGE_EXPORT_RECONCILE_SETTLEMENT_DELAY_MINUTES: 'limits.usage_export_reconcile_settlement_delay_minutes',
  USAGE_EXPORT_RECONCILE_MAX_ORGS: 'limits.usage_export_reconcile_max_orgs',
  METERING_SOURCE:               'billing.metering_source',
  LOCAL_VOLUMES_ENABLED: 'flags.local_volumes_enabled',
  LOCAL_VOLUME_CREATION_ENABLED: 'flags.local_volume_creation_enabled',
  JUICEFS_META_BACKUP_MAX_AGE_HOURS: 'limits.juicefs_meta_backup_max_age_hours',
  LOCAL_VOLUME_HOST_MIN_FREE_GIB: 'limits.local_volume_host_min_free_gib',
  LOCAL_VOLUME_HOST_MIN_FREE_PCT: 'limits.local_volume_host_min_free_pct',
  STORAGE_NODES_ENABLED: 'flags.storage_nodes_enabled',
  STORAGE_NODE_LISTEN_PORT: 'storage.node_listen_port',
  STORAGE_NODE_MIN_FREE_GIB: 'limits.storage_node_min_free_gib',
  STORAGE_NODE_MIN_FREE_PCT: 'limits.storage_node_min_free_pct',
  STORAGE_NODE_TELEMETRY_MAX_AGE_SECONDS: 'limits.storage_node_telemetry_max_age_seconds',
  VOLUME_CAPACITY_MAX_GIB:     'limits.volume_capacity_max_gib',
  VOLUME_CAPACITY_DEFAULT_GIB: 'limits.volume_capacity_default_gib',
  VOLUME_INODE_DEFAULT:        'limits.volume_inode_default',
  TIER_AUTO_UPGRADE: 'flags.tier_auto_upgrade',
  COMPAT_E2B_ENABLED:     'flags.compat_e2b_enabled',
  COMPAT_DAYTONA_ENABLED: 'flags.compat_daytona_enabled',
  BILL_STORAGE:     'flags.bill_storage',
  BILLING_WRITE_MODE: 'billing.write_mode',
  BILLING_RESUME_AT: 'billing.resume_at',
  COMPACT_READ_FROM: 'billing.compact_read_from',
  ORG_MAX_INFLIGHT: 'limits.org_max_inflight',
  ORG_MAX_TEMPLATES:'limits.org_max_templates',
  TEMPLATE_RETENTION_DAYS: 'limits.template_retention_days',
  ORG_MAX_TEMPLATE_SIZE_MB: 'limits.org_max_template_size_mb',
  ORG_MAX_CPU:      'limits.org_max_cpu',
  ORG_MAX_RAM_MB:   'limits.org_max_ram_mb',
  ORG_MAX_DISK_GB:  'limits.org_max_disk_gb',
  MAX_ORGS_PER_USER: 'limits.max_orgs_per_user',
  ORG_MAX_TOTAL_CPU:     'limits.org_max_total_cpu',
  ORG_MAX_TOTAL_RAM_MB:  'limits.org_max_total_ram_mb',
  ORG_MAX_TOTAL_DISK_GB: 'limits.org_max_total_disk_gb',
  MIN_CPU:               'limits.min_cpu',
  MIN_RAM_MB:            'limits.min_ram_mb',
  MIN_DISK_GB:           'limits.min_disk_gb',
  ORG_MAX_APPS:     'limits.org_max_apps',
  SPAWN_ORG_RATE_PER_S: 'limits.spawn_org_rate_per_s',
  SPAWN_ORG_BURST:      'limits.spawn_org_burst',
  ORG_OVERRIDES:    'limits.org_overrides',
  TIERS:            'limits.tiers',
  MAX_RETENTION_DAYS: 'limits.max_retention_days',
  AUDIT_MAX_ROWS:     'limits.audit_max_rows',
  AUDIT_MAX_AGE_DAYS: 'limits.audit_max_age_days',
  BILLING_ENFORCED: 'flags.billing_enforced',
  CREDIT_PACKS:     'billing.credit_packs',
  CUSTOM_AMOUNT:    'billing.custom_amount',
  TRIAL_CREDIT_USD: 'billing.trial_credit_usd',
  LOW_BALANCE_WARN_USD: 'billing.low_balance_warn_usd',
  GRANT_EMAIL_VERIFIED_USD: 'billing.grant_email_verified_usd',
  GRANT_CARD_LINKED_USD:    'billing.grant_card_linked_usd',
  TIER_UPGRADE_MODE:        'billing.tier_upgrade_mode',
  TIER_LADDER:              'billing.tier_ladder',
  TIER_RECLAIM:             'billing.tier_reclaim',
  TIER_ELIGIBILITY_STARTED_AT: 'billing.tier_eligibility_started_at',
  MAX_ARREARS_SECS:      'billing.max_arrears_secs',
  SPEND_LIMIT_STALE_POLICY: 'billing.spend_limit_stale_policy',
  SETTLE_ORGS_PER_TX:    'billing.settle_orgs_per_tx',
  SETTLE_LOCK_TIMEOUT_MS: 'billing.settle_lock_timeout_ms',
  NEGATIVE_GRACE_MINUTES: 'billing.negative_grace_minutes',
  ENFORCE_ORG_ALLOWLIST: 'billing.enforce_org_allowlist',
  AUTO_TOPUP:            'flags.auto_topup',
  TOPUP_MIN_USD:         'billing.auto_topup_min_amount_usd',
  TOPUP_MAX_USD:         'billing.auto_topup_max_amount_usd',
  TOPUP_DAILY_CAP_USD:   'billing.auto_topup_daily_cap_usd',
  TOPUP_MAX_ATTEMPTS:    'billing.auto_topup_max_attempts_per_day',
  TOPUP_MIN_GAP_USD:     'billing.auto_topup_min_gap_usd',
  TOPUP_COOLDOWN_MIN:    'billing.auto_topup_cooldown_minutes',
  ORDER_TTL_HOURS:       'billing.order_ttl_hours',
  PURCHASE_INVOICES:     'flags.purchase_invoices',
  TOPUP_INVOICES:        'flags.topup_invoices',
  REGIONS:          'placement.regions',
} as const;

const REFRESH_MS = 20_000;
const cache = new Map<string, number | boolean | string>();
let everLoaded = false;

// The auto-assigned tier per org (org_auto_tier table), mirrored into memory so
// the hot-path resolvers stay synchronous & cache-only like the rest of config.
// Kept SEPARATE from limits.org_overrides so the tier engine's one-row writes and
// the admin's blob edits never collide. Refreshed on the same cadence as config
// (loadConfig) and immediately after an upgrade (refreshAutoTierCache). Empty (and
// resolvers fall back to the manual override / default) if the table is absent
// mid-migration — never throws.
let autoTierCache = new Map<string, { tier: string; rank: number }>();

async function loadAutoTiers(): Promise<void> {
  try {
    const rows = await db.select().from(orgAutoTier);
    const next = new Map<string, { tier: string; rank: number }>();
    for (const r of rows) next.set(r.orgId, { tier: r.tier, rank: Number(r.rank) });
    autoTierCache = next;
  } catch (e: any) {
    // Table missing (pre-migration) or DB blip — keep the last-known map.
    console.warn(`[config] auto-tier load failed (${e?.message ?? e}); keeping last-known`);
  }
}

// Force an immediate auto-tier cache refresh (called right after the engine
// upserts org_auto_tier, so a just-upgraded org sees its new limits at once).
export async function refreshAutoTierCache(): Promise<void> { await loadAutoTiers(); }

// Refresh ONE org's auto-tier cache entry (single-row read), so an upgrade doesn't
// reload the whole fleet's table — avoids O(N^2) reads when many orgs upgrade in a
// burst (e.g. the first sweep after the flag is flipped on). Never throws.
export async function refreshAutoTierOrg(orgId: string): Promise<void> {
  try {
    const rows = await db.select().from(orgAutoTier).where(eq(orgAutoTier.orgId, orgId));
    if (rows.length) autoTierCache.set(orgId, { tier: rows[0].tier, rank: Number(rows[0].rank) });
    else autoTierCache.delete(orgId);
  } catch (e: any) {
    console.warn(`[config] auto-tier org refresh failed org=${orgId}: ${e?.message ?? e}`);
  }
}

/**
 * The single validation choke point. Returns null when the value may be stored,
 * else an operator-readable reason. Coarse type + bounds first, then the key's
 * own shape validator — so a validator can assume it was handed the right
 * primitive kind (an object/array for 'json', a finite number for 'number').
 *
 * A validator that itself throws is reported as invalid rather than propagating:
 * this runs on the config LOAD path too, and loadConfig must never die.
 */
export function configValidationError(def: CfgDef, v: unknown): string | null {
  if (def.type === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v)) return `expected a finite number, got ${j(v)}`;
    if (def.min !== undefined && v < def.min) return `must be >= ${def.min}, got ${v}`;
    if (def.max !== undefined && v > def.max) return `must be <= ${def.max}, got ${v}`;
  } else if (def.type === 'boolean') {
    if (typeof v !== 'boolean') return `expected a boolean, got ${j(v)}`;
  } else if (def.type === 'json') {
    // jsonb object (arrays/objects ok), never a scalar.
    if (v === null || typeof v !== 'object') return `expected a JSON object or array, got ${j(v)}`;
  } else {
    if (typeof v !== 'string') return `expected a string, got ${j(v)}`;
  }
  if (!def.validate) return null;
  try { return def.validate(v); }
  catch (e: any) { return `validator threw: ${e?.message ?? e}`; }
}

function isValid(def: CfgDef, v: unknown): boolean {
  return configValidationError(def, v) === null;
}

// Load all overrides from the DB into the cache. Never throws — on DB error it
// keeps the last-known cache (or, if never loaded, leaves it empty == defaults).
let boundaryWrittenAtMs: number | null = null;

/**
 * Keys whose stored row was refused, and when that was last alerted.
 *
 * Also the memo that clears the throttle: a key that loads cleanly is deleted
 * from here, so when somebody fixes a row and then breaks it again the second
 * break alerts immediately rather than waiting out the interval.
 */
const rejectedKeys = new Map<string, number>();
const REJECTED_ALERT_INTERVAL_MS = 60 * 60_000;

/** For /metrics and tests: config keys currently stored with an invalid value. */
export function rejectedConfigKeys(): string[] {
  return [...rejectedKeys.keys()].sort();
}
export function __resetRejectedConfigForTest(): void { rejectedKeys.clear(); }

/** When `billing.compact_read_from` was last written, or null if it is unset. */
export function boundarySetAtMs(): number | null {
  return String(cfgString(K.COMPACT_READ_FROM) ?? '').trim() === '' ? null : boundaryWrittenAtMs;
}

export async function loadConfig(): Promise<void> {
  try {
    const rows = await db.select().from(appConfig);
    const next = new Map<string, number | boolean | string>();
    for (const r of rows) {
      const def = REGISTRY[r.key];
      if (!def) continue; // unknown/retired key — ignore
      const v = r.value as unknown;
      const why = configValidationError(def, v);
      if (!why) { next.set(r.key, v as any); rejectedKeys.delete(r.key); continue; }
      // ── A REJECTED ROW MUST NOT SILENTLY BECOME THE SHIPPED DEFAULT ───────
      //
      // It did, and the default can be far STRICTER than what the operator had
      // — so the failure mode of asking for more was getting much less, quietly.
      // Measured on a live loader:
      //
      //   limits.spawn_org_rate_per_s raised 200 -> 5000 (ceiling 1000).
      //   Applied: 20. A quarter of what was already in force, 250x less than
      //   was asked for, and the only trace was one console line.
      //
      //   limits.org_overrides with ONE bad field among four orgs.
      //   Applied: {} — every per-org grant in the map gone at once. Three live
      //   grants were replaced by nothing.
      //
      // KEEP THE LAST KNOWN GOOD VALUE instead. A rejected row changes nothing:
      // whatever was in force stays in force, which is the only answer that
      // cannot make things worse than before the write. The code default is
      // still the fallback when this process has never had a good value for the
      // key — there is nothing else to hold — and THAT case is alerted, not
      // logged, because it is the one where behaviour really does change.
      const prev = cache.get(r.key);
      const kept = prev !== undefined ? 'previous' : 'default';
      if (prev !== undefined) next.set(r.key, prev);
      console.warn(
        `[config] REFUSING invalid ${r.key}=${j(v)} (${why}) — keeping ${kept === 'previous'
          ? `the value already in force ${j(prev)}`
          : `the code default ${j(def.default)} (no previously loaded value to keep)`}`,
      );
      // Rate-limited: loadConfig runs on a refresh interval, and a stored row
      // stays invalid until somebody fixes it, so an unthrottled alert here is
      // a permanent storm rather than a signal.
      const lastAt = rejectedKeys.get(r.key) ?? 0;
      if (Date.now() - lastAt >= REJECTED_ALERT_INTERVAL_MS) {
        rejectedKeys.set(r.key, Date.now());
        capabilityLost(
          'cp.config.rejected',
          `the stored value for ${r.key} is INVALID and is not being applied: ${why}. ` +
            `Stored: ${j(v)}. In force instead: ${j(kept === 'previous' ? prev : def.default)}` +
            (kept === 'previous'
              ? ' — the value already loaded, so nothing changed on this process.'
              : ' — the SHIPPED DEFAULT, because this process has no previously loaded value for this key. ' +
                'That default may be far stricter than what was intended: a rate limit raised past its ' +
                'ceiling lands on the default, not on the ceiling, and a per-org grant map with one bad ' +
                'field applies as EMPTY, revoking every grant in it.') +
            ` Fix the row (PUT /v1/admin/config validates before writing, and refuses this value) or ` +
            `remove it to fall back deliberately. A row that was valid when written can become invalid ` +
            `later if a release tightens the key's bounds — check the registry entry for ${r.key}.`,
          { key: r.key, stored: v, inForce: kept === 'previous' ? prev : def.default, kept, reason: why },
        );
      }
    }
    cache.clear();
    for (const [k, v] of next) cache.set(k, v);
    // WHEN the coverage boundary was written, kept alongside the value.
    //
    // The gate that decides whether the per-minute rows may be switched off asks
    // "has this boundary survived a deploy window", and the boundary's own value
    // cannot answer that: a deliberately backdated boundary would satisfy it the
    // moment it was written. app_config already records the write time; this is
    // the only place it is in scope, so it is captured here rather than fetched
    // from a synchronous refusal.
    const bRow = rows.find((r) => r.key === K.COMPACT_READ_FROM);
    boundaryWrittenAtMs = bRow?.updatedAt ? new Date(bRow.updatedAt).getTime() : null;
    everLoaded = true;
  } catch (e: any) {
    console.warn(`[config] load failed (${e?.message ?? e}); using ${everLoaded ? 'last-known cache' : 'code defaults'}`);
  }
  // Auto-tier assignments live in their own table; refresh them on the same beat.
  await loadAutoTiers();
}

export function startConfigRefresh(): void {
  setInterval(() => { void loadConfig(); }, REFRESH_MS).unref();
}

/**
 * Has the configuration ever been read from the database?
 *
 * loadConfig never throws — on a DB error it keeps the last-known cache, or, if
 * it has never succeeded, leaves the cache EMPTY, which reads as the shipped
 * code defaults. For most keys that is the right fallback. For the billing
 * controls it is not:
 *
 *   • billing.write_mode defaults to 'events'. An operator who set 'disabled'
 *     because billing is not live would have the sampler start metering, write
 *     rows and move watermarks for a period they declared unbillable.
 *   • pricing.* default to the shipped rates. An operator's own prices would be
 *     replaced by ours for the whole window — and those rates are FROZEN into
 *     every row and every request receipt written while it lasts, so the damage
 *     outlives the outage.
 *
 * "Never loaded" and "loaded, and the operator set nothing" are different
 * states, and only the second one licenses a default. An empty app_config table
 * is a successful load, so a genuinely fresh install is unaffected.
 */
export function configLoaded(): boolean { return everLoaded; }

/** Test seam: drive the never-loaded state without a database. */
export function __setConfigLoadedForTest(v: boolean): void { everLoaded = v; }

function effective(key: string): number | boolean | string | object {
  const def = REGISTRY[key];
  if (!def) throw new Error(`config: unknown key '${key}' (not in REGISTRY)`); // programmer error; keys are constants
  return cache.has(key) ? (cache.get(key) as any) : def.default;
}

// Hot-path accessors — synchronous, cache-only, never throw on a valid key.
export const cfgNumber = (key: string): number  => Number(effective(key));
export const cfgBool   = (key: string): boolean => Boolean(effective(key));
export const cfgString = (key: string): string  => String(effective(key));
export const cfgJson   = <T = any>(key: string): T => effective(key) as T;

/** Development acceptance evidence remains restricted to the test lane.
 * Product admission uses juicefsEnvironmentEnabled plus its DB-backed gates. */
export function juicefsDevelopmentEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  return env.PT_JUICEFS_ENVIRONMENT === 'development';
}

// Per-org capacity limits. Resolution per field is: an explicit number on the
// org's override entry wins; else the org's named tier (limits.tiers[entry.tier])
// supplies it; else the global default. So {tier:"pro"} adopts the pro caps,
// {tier:"pro",templates:9999} adopts pro but bumps templates, and a bare
// {sandboxes:N,...} (legacy, no tier) keeps working unchanged. Never throws: any
// malformed map/tier yields defaults.
// Hard platform ceiling on auto-archive retention. No org — via override, tier,
// or the config default — can keep a stopped box on local disk longer than this
// before it's offloaded to S3. Hardcoded (not an env knob) on purpose.
export const RETENTION_CEILING_DAYS = 30;

// Explicit numeric limit fields a manual override may carry. Their presence (or a
// `tier`) marks an org as ADMIN-managed, so the auto-tier engine leaves it alone
// and the manual entry wins in the resolvers. Orthogonal booleans (apps/volumes
// dark-launch) are deliberately NOT here — they don't express tier intent.
const MANUAL_NUMERIC_KEYS = ['inflight','templates','maxCpu','maxRamMb','maxDiskGb','maxTotalCpu','maxTotalRamMb','maxTotalDiskGb','maxRetentionDays','auditMaxRows','auditMaxAgeDays',
  'sharedVolumeMaxCount','sharedVolumeMaxSizeGiB','sharedVolumeMaxTotalGiB','sharedVolumeMaxSnapshotsPerVolume',
  'sharedVolumeMaxMountedPerSandbox','sharedVolumeMaxRwAttachments','sharedVolumeCreatePerMinute',
  'sharedVolumeCreatePerHour','sharedVolumeSnapshotPerTenMinutes','sharedVolumeSnapshotPerDay'] as const;

// Does a manual override entry express a TIER or an explicit LIMIT (vs only an
// orthogonal dark-launch flag)? If so the org is admin-managed. Never throws.
export function manualExpressesTier(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.tier != null && entry.tier !== '') return true;
  for (const k of MANUAL_NUMERIC_KEYS) {
    const v = entry[k];
    if (v != null && v !== '' && Number.isFinite(Number(v))) return true;
  }
  // 'apps' as a NUMBER is a quota override (manual); as a boolean it's dark-launch.
  if (typeof entry.apps === 'number' && Number.isFinite(entry.apps)) return true;
  return false;
}

// The effective override entry for an org, MERGING the admin-owned manual override
// (limits.org_overrides) with the engine-owned auto tier (org_auto_tier). Manual
// ALWAYS wins: if it expresses a tier/limit it is returned as-is and the auto tier
// is ignored. Otherwise the auto tier supplies `tier` while any orthogonal manual
// flags are preserved. undefined when neither exists. Never throws.
export function resolveOrgEntry(orgId: string): any {
  let manual: any;
  try { manual = (cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {})?.[orgId]; } catch { manual = undefined; }
  if (manualExpressesTier(manual)) return manual;              // admin-managed: manual wins outright
  // TRUE KILL SWITCH: auto tiers are applied ONLY while the feature is on. Flipping
  // flags.tier_auto_upgrade off reverts every org to its manual/base limits (and
  // closes the "a clawback while off keeps the tier" gap, since nothing applies it).
  if (cfgBool(K.TIER_AUTO_UPGRADE)) {
    const auto = autoTierCache.get(orgId);
    if (auto) return { ...(manual && typeof manual === 'object' ? manual : {}), tier: auto.tier };
  }
  return manual;                                               // orthogonal-only manual, or nothing
}

// Is an org auto-MANAGED by the tier engine? Yes unless a manual override
// expresses a tier/limit. Fail-safe: any error → treat as manual (engine skips).
export function orgIsAutoManaged(orgId: string): boolean {
  try { return !manualExpressesTier((cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {})?.[orgId]); }
  catch { return false; }
}

export function orgLimits(orgId: string): { inflight: number; templates: number; maxRetentionDays: number; auditMaxRows: number; auditMaxAgeDays: number } {
  const clampRet = (n: number) => Math.min(Math.max(1, n), RETENTION_CEILING_DAYS);
  const def = {
    inflight: cfgNumber(K.ORG_MAX_INFLIGHT),
    templates: cfgNumber(K.ORG_MAX_TEMPLATES),
    maxRetentionDays: clampRet(cfgNumber(K.MAX_RETENTION_DAYS)),
    auditMaxRows: cfgNumber(K.AUDIT_MAX_ROWS),
    auditMaxAgeDays: cfgNumber(K.AUDIT_MAX_AGE_DAYS),
  };
  try {
    type OvEntry = { tier?: string; inflight?: number; templates?: number; maxRetentionDays?: number; auditMaxRows?: number; auditMaxAgeDays?: number };
    const o = resolveOrgEntry(orgId) as OvEntry | undefined;
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    const pick = (k: 'inflight' | 'templates' | 'maxRetentionDays' | 'auditMaxRows' | 'auditMaxAgeDays'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
      return def[k];
    };
    // maxRetentionDays is hard-clamped to the ceiling: an org can LOWER it, never
    // raise it above 30 (a bogus 9999 override falls back to the ceiling).
    return {
      inflight: pick('inflight'),
      templates: pick('templates'),
      maxRetentionDays: clampRet(pick('maxRetentionDays')),
      auditMaxRows: pick('auditMaxRows'),
      auditMaxAgeDays: pick('auditMaxAgeDays'),
    };
  } catch { return def; }
}

// DERIVED max sandbox COUNT — there is no standalone count cap (removed 2026-07-24).
// The number of sandboxes an org can run is already bounded by the aggregate resource
// POOL ÷ the per-sandbox MIN floor: with a 1 vCPU / 256 MB / 1 GB minimum and a free
// pool of 32 vCPU / 64 GiB / 320 GB, that's min(32, 256, 320) = 32 smallest sandboxes.
// The BINDING dimension wins. Returns null = UNLIMITED (pool unlimited on every
// dimension, e.g. enterprise) — the box is then bounded only by physical host capacity.
// Display-only: creation is gated by the pool + per-sandbox size, never by this number.
export function orgMaxSandboxes(orgId: string): number | null {
  const pool = orgPoolLimits(orgId);
  const min = sandboxSpecMin();
  const cands: number[] = [];
  if (pool.maxTotalCpu    > 0) cands.push(Math.floor(pool.maxTotalCpu    / Math.max(1, min.cpu)));
  if (pool.maxTotalRamMb  > 0) cands.push(Math.floor(pool.maxTotalRamMb  / Math.max(1, min.ramMb)));
  if (pool.maxTotalDiskGb > 0) cands.push(Math.floor(pool.maxTotalDiskGb / Math.max(1, min.diskGb)));
  if (cands.length === 0) return null;          // pool unlimited on all dimensions
  return Math.max(1, Math.min(...cands));
}

// Per-SANDBOX spec ceilings for an org (max size of ONE sandbox). Same resolution as
// orgLimits(): explicit number on the org override wins, else its named tier, else the
// global default (which equals the create-schema hard max, so unset == no-op). Enforced
// on create + resize (enforceSpecCaps in api/sandboxes.ts). A returned cap ABOVE the
// create-schema max is harmless — Zod rejects the oversized request before this runs, so
// these only ever TIGHTEN. Never throws: a malformed map/tier yields the defaults.
export function orgSpecLimits(orgId: string): { maxCpu: number; maxRamMb: number; maxDiskGb: number } {
  const def = {
    maxCpu:    cfgNumber(K.ORG_MAX_CPU),
    maxRamMb:  cfgNumber(K.ORG_MAX_RAM_MB),
    maxDiskGb: cfgNumber(K.ORG_MAX_DISK_GB),
  };
  try {
    type OvEntry = { tier?: string; maxCpu?: number; maxRamMb?: number; maxDiskGb?: number };
    const o = resolveOrgEntry(orgId) as OvEntry | undefined;
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    const pick = (k: 'maxCpu' | 'maxRamMb' | 'maxDiskGb'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
      return def[k];
    };
    return { maxCpu: pick('maxCpu'), maxRamMb: pick('maxRamMb'), maxDiskGb: pick('maxDiskGb') };
  } catch { return def; }
}

// Max BUILT SIZE (MB) of a single template rootfs for an org. Same resolution as
// orgSpecLimits(): explicit override > named tier > global default. Callers pass 0
// for admins (uncapped) rather than calling this. Never throws — a malformed map or
// tier yields the default, so a bad config can only ever fall back to the old
// hardcoded 20480, never to "unlimited".
export function orgTemplateSizeCapMb(orgId: string): number {
  const def = cfgNumber(K.ORG_MAX_TEMPLATE_SIZE_MB);
  try {
    type OvEntry = { tier?: string; maxTemplateSizeMb?: number };
    const o = resolveOrgEntry(orgId) as OvEntry | undefined;
    if (!o) return def;
    const explicit = Number(o.maxTemplateSizeMb);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const fromTier = Number(o.tier && tiers[o.tier] ? tiers[o.tier].maxTemplateSizeMb : NaN);
    if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
    return def;
  } catch { return def; }
}

// Per-ORG AGGREGATE resource pool (Daytona model): the max TOTAL vCPU / RAM an org may
// have RUNNING at once, summed across all its allocated sandboxes. Same resolution as
// orgLimits/orgSpecLimits (explicit override > tier > default). A returned 0 means
// UNLIMITED (no pool cap) — the default, and what enterprise resolves to, so Kortix is
// never gated. Unlike the spec/count caps a per-field 0 is a MEANINGFUL value here
// (unlimited), so the pick() treats a finite >= 0 override/tier value as authoritative
// (0 = "explicitly unlimited") and only falls through when the field is absent/NaN.
// Never throws: a malformed map/tier yields the defaults.
export function orgPoolLimits(orgId: string): { maxTotalCpu: number; maxTotalRamMb: number; maxTotalDiskGb: number } {
  const def = {
    maxTotalCpu:    cfgNumber(K.ORG_MAX_TOTAL_CPU),
    maxTotalRamMb:  cfgNumber(K.ORG_MAX_TOTAL_RAM_MB),
    maxTotalDiskGb: cfgNumber(K.ORG_MAX_TOTAL_DISK_GB),
  };
  try {
    type OvEntry = { tier?: string; maxTotalCpu?: number; maxTotalRamMb?: number; maxTotalDiskGb?: number };
    const o = resolveOrgEntry(orgId) as OvEntry | undefined;
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    // 0 is a valid value (unlimited), so accept any finite >= 0; absent → fall through.
    const pick = (k: 'maxTotalCpu' | 'maxTotalRamMb' | 'maxTotalDiskGb'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit >= 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier >= 0) return fromTier;
      return def[k];
    };
    return { maxTotalCpu: pick('maxTotalCpu'), maxTotalRamMb: pick('maxTotalRamMb'), maxTotalDiskGb: pick('maxTotalDiskGb') };
  } catch { return def; }
}

// Per-sandbox FLOOR (global, boot-safety) — the smallest cpu/ram/disk a sandbox may be.
// Enforced on create + resize for everyone; the effective floor is max(this, the
// template's own minimum). Live-tunable in the admin config editor (category 'limits').
export function sandboxSpecMin(): { cpu: number; ramMb: number; diskGb: number } {
  return { cpu: cfgNumber(K.MIN_CPU), ramMb: cfgNumber(K.MIN_RAM_MB), diskGb: cfgNumber(K.MIN_DISK_GB) };
}

// EXPERIMENTAL apps gate. Global master off (flags.apps_enabled) → nobody, the
// feature is invisible. Otherwise admins always pass (dogfood, mirrors
// sandbox_creation_enabled); org callers pass unless a per-org override
// explicitly opts them OUT (limits.org_overrides[orgId].apps === false), which
// lets you dark-launch to a subset without a global flip. Never throws.
export function appsEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.APPS_ENABLED)) return false;
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { apps?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.apps !== false;
  } catch { return true; }
}

// Volumes gate — same shape as appsEnabled(). Master flag off → nobody; admin
// bypasses when on; otherwise honour a per-org override (default on for orgs
// once the master flag is enabled).
export function volumesEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.VOLUMES_ENABLED)) return false;
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { volumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.volumes !== false;
  } catch { return true; }
}

/** Shared Volumes gate. Unlike the legacy volume gate this is an
 * explicit opt-in per organization. Admin is deliberately not a bypass: a
 * request-scoped bypass could admit an attachment that the durable background
 * dispatcher is forbidden to replay, stranding it in `pending`. */
export function sharedVolumesEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.SHARED_VOLUMES_ENABLED)) return false;
  void isAdmin;
  return sharedVolumesGranted(orgId);
}

/** Raw organization grant, intentionally separate from global feature flags.
 * Admin must be able to show and revoke a durable grant while the product is
 * globally disabled; combining the two makes "not granted" ambiguous. */
/** The non-home regions this org may see and place into.
 *
 *  A region is OPT-IN PER ORG, like every other dark-launched capability here
 *  (limits.org_overrides[orgId].<feature>). A new region starts with one host
 *  and no second control plane, so "reachable" and "ready for your traffic" are
 *  different questions, and the second one is answered per customer.
 *
 *  Absent or malformed reads as an empty list — no grant — because the failure
 *  a typo should cause is "this org keeps using the region it already had",
 *  never "this org is silently moved to a region nobody has tested for it".
 */
export function grantedRegionsFrom(map: unknown, orgId: string | null | undefined): string[] {
  if (!orgId || !map || typeof map !== 'object') return [];
  const r = (map as any)?.[orgId]?.regions;
  return Array.isArray(r) ? r.filter((x: unknown): x is string => typeof x === 'string' && !!x) : [];
}

export function orgGrantedRegions(orgId: string | null | undefined): string[] {
  try { return grantedRegionsFrom(cfgJson<unknown>(K.ORG_OVERRIDES), orgId); }
  catch { return []; }
}

/** True when this org may use `region`. The home region is always allowed: it is
 *  what every existing caller already uses, and a grant must never be needed to
 *  keep doing what you were doing before the second region existed. */
export function orgMayUseRegion(orgId: string | null | undefined, region: string | null | undefined): boolean {
  if (!region) return true;                       // no region asked for → placement decides
  if (region === PT_HOME_REGION_FOR_GRANTS) return true;
  return orgGrantedRegions(orgId).includes(region);
}

export function sharedVolumesGranted(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { sharedVolumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.sharedVolumes === true;
  } catch { return false; }
}

/** Organizations the background attachment dispatcher may serve. Admin
 * bypasses are request-scoped and intentionally do not apply to autonomous
 * replay: only explicit organization grants are eligible here. */
export function sharedVolumeEnabledOrgIds(): string[] {
  if (!cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.SHARED_VOLUMES_ENABLED)) return [];
  try {
    const map = cfgJson<Record<string, { sharedVolumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return Object.entries(map)
      .filter(([, override]) => override?.sharedVolumes === true)
      .map(([orgId]) => orgId);
  } catch { return []; }
}

/** Deployment-gated JuiceFS grant. Like the existing private-beta shared
 * gate, this is intentionally not admin-bypassed: durable host reconciliation
 * must obey the identical grant that admitted the original request.
 *
 * The per-organization half resolves like every other JuiceFS limit:
 * explicit org override > the org's tier bundle > the `free` bundle. It used to
 * be a strict `org_overrides[orgId].juicefsVolumes === true`, which no tier
 * could satisfy, so a new organization got nothing until an operator wrote an
 * override for it. An explicit `juicefsVolumes: false` still switches one
 * organization off. */
export function juicefsVolumesEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!juicefsEnvironmentEnabled() || !cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.JUICEFS_VOLUMES_ENABLED)) return false;
  void isAdmin;
  return juicefsVolumesGranted(orgId);
}

/** Organizations with an EXPLICIT `juicefsVolumes: true` override. Since the
 * grant can now come from a tier, this is not the set of organizations that
 * can use JuiceFS; use juicefsVolumeGrantsActive() to ask whether any can. */
export function juicefsVolumeEnabledOrgIds(): string[] {
  if (!juicefsEnvironmentEnabled() || !cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.JUICEFS_VOLUMES_ENABLED)) return [];
  try {
    const map = cfgJson<Record<string, { juicefsVolumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return Object.entries(map)
      .filter(([, override]) => override?.juicefsVolumes === true)
      .map(([orgId]) => orgId);
  } catch { return []; }
}

function juicefsTierBundle(entry: Record<string, unknown> & { tier?: string }): { tier: string; base: Record<string, unknown> } {
  const tier = typeof entry.tier === 'string' && entry.tier ? entry.tier : 'free';
  const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
  const base = tiers[tier] && typeof tiers[tier] === 'object' ? tiers[tier]! : {};
  return { tier, base };
}

function resolveJuicefsGrant(entry: Record<string, unknown>, base: Record<string, unknown>): boolean {
  if (typeof entry.juicefsVolumes === 'boolean') return entry.juicefsVolumes;
  if (typeof base.juicefsVolumes === 'boolean') return base.juicefsVolumes;
  return JUICEFS_VOLUME_TIER_DEFAULTS.free.juicefsVolumes;
}

/** Raw organization grant, independent of the deployment-wide switches. */
export function juicefsVolumesGranted(orgId: string): boolean {
  try {
    const entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown> & { tier?: string };
    return resolveJuicefsGrant(entry, juicefsTierBundle(entry).base);
  } catch { return false; }
}

/** May ANY organization use JuiceFS right now? True when the deployment is
 * switched on and either some tier (including the `free` fallback every
 * untiered organization inherits) or some explicit override grants it. Host
 * enrollment keys off this, so it cannot wait for a per-org override that a
 * tier grant makes unnecessary. */
export function juicefsVolumeGrantsActive(): boolean {
  if (!juicefsEnvironmentEnabled() || !cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.JUICEFS_VOLUMES_ENABLED)) return false;
  try {
    const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
    const grants = (bundle: unknown): boolean => resolveJuicefsGrant({},
      bundle && typeof bundle === 'object' ? bundle as Record<string, unknown> : {});
    // An organization with no tier resolves against tiers.free, or nothing.
    return grants(tiers.free) || Object.values(tiers).some(grants) || juicefsVolumeEnabledOrgIds().length > 0;
  } catch { return false; }
}

/** Observe-only logical-storage evidence has its own default-off flag. It is
 * intentionally composed with the exact Development/org feature gate so a
 * copied config row cannot sample a non-granted tenant or another deployment. */
export function juicefsBillingEvidenceEnabled(orgId: string, isAdmin = false): boolean {
  return juicefsVolumesEnabled(orgId, isAdmin) && cfgBool(K.JUICEFS_BILLING_EVIDENCE_ENABLED);
}

export type JuicefsVolumeLimits = {
  tier: string;
  /** The organization grant, resolved override > tier > `free`. The feature
   * is live for the org only when juicefsVolumesEnabled() also passes. */
  juicefsVolumes: boolean;
  juicefsVolumeMaxCount: number;
  juicefsVolumeMaxSizeGiB: number;
  juicefsVolumeMaxTotalGiB: number;
  juicefsVolumeMaxInodes: number;
  /** Advisory inode pre-fill; zero means "none configured". Never enforced. */
  juicefsVolumeDefaultInodes: number;
  juicefsVolumeMaxSnapshotsPerVolume: number;
  juicefsSnapshotMaxTotalGiB: number;
  juicefsSnapshotMaxTotalInodes: number;
  juicefsSnapshotRetentionDays: number;
  juicefsVolumeMaxMountedPerSandbox: number;
  juicefsVolumeMaxRwAttachments: number;
  juicefsVolumeAllowRwMount: boolean;
  juicefsVolumeAllowConcurrentWriters: boolean;
  juicefsVolumeCreatePerMinute: number;
  juicefsVolumeCreatePerHour: number;
  juicefsVolumeSnapshotPerTenMinutes: number;
  juicefsVolumeSnapshotPerDay: number;
  juicefsGitProjectMaxCount: number;
  juicefsGitProjectMaxSizeGiB: number;
  juicefsGitProjectMaxTotalGiB: number;
  juicefsGitProjectMaxInodes: number;
  allowCreate: boolean;
  allowRwMount: boolean;
  /** More than ONE live RW export of the same volume. See the note on
   * juicefsVolumeAllowConcurrentWriters above JUICEFS_VOLUME_TIER_DEFAULTS. */
  allowConcurrentWriters: boolean;
  allowSnapshots: boolean;
  allowGitWorkspaces: boolean;
  emergencyWriteLock: boolean;
};

type JuicefsNumericField = Exclude<keyof typeof JUICEFS_VOLUME_TIER_DEFAULTS.free,
  'juicefsVolumes' | 'juicefsVolumeAllowRwMount' | 'juicefsVolumeAllowConcurrentWriters'>;

/** Explicit override > tier bundle > the `free` bundle. This does not borrow the
 * object-FUSE policy: a nonzero legacy Shared Volume limit does not authorize
 * JuiceFS. Zero is disabled for every capacity/rate operation. */
export function juicefsVolumeLimits(orgId: string): JuicefsVolumeLimits {
  const entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown> & { tier?: string };
  const { tier, base } = juicefsTierBundle(entry);
  const fallback = JUICEFS_VOLUME_TIER_DEFAULTS.free;
  const numeric = (field: JuicefsNumericField): number => {
    const direct = entry[field];
    if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 0) return direct;
    const inherited = base[field];
    if (typeof inherited === 'number' && Number.isSafeInteger(inherited) && inherited >= 0) return inherited;
    return Number(fallback[field]);
  };
  const tierAllowsRw = typeof entry.juicefsVolumeAllowRwMount === 'boolean'
    ? entry.juicefsVolumeAllowRwMount
    : typeof base.juicefsVolumeAllowRwMount === 'boolean'
      ? base.juicefsVolumeAllowRwMount
      : fallback.juicefsVolumeAllowRwMount;
  // Resolved exactly like tierAllowsRw: explicit org override, else the tier
  // bundle, else the `free` bundle, which denies it. Absence is never consent.
  const tierAllowsConcurrentWriters = typeof entry.juicefsVolumeAllowConcurrentWriters === 'boolean'
    ? entry.juicefsVolumeAllowConcurrentWriters
    : typeof base.juicefsVolumeAllowConcurrentWriters === 'boolean'
      ? base.juicefsVolumeAllowConcurrentWriters
      : fallback.juicefsVolumeAllowConcurrentWriters;
  const emergencyWriteLock = cfgBool(K.JUICEFS_EMERGENCY_WRITE_LOCK);
  return {
    tier,
    juicefsVolumes: resolveJuicefsGrant(entry, base),
    juicefsVolumeMaxCount: numeric('juicefsVolumeMaxCount'),
    juicefsVolumeMaxSizeGiB: numeric('juicefsVolumeMaxSizeGiB'),
    juicefsVolumeMaxTotalGiB: numeric('juicefsVolumeMaxTotalGiB'),
    juicefsVolumeMaxInodes: numeric('juicefsVolumeMaxInodes'),
    juicefsVolumeDefaultInodes: numeric('juicefsVolumeDefaultInodes'),
    juicefsVolumeMaxSnapshotsPerVolume: numeric('juicefsVolumeMaxSnapshotsPerVolume'),
    juicefsSnapshotMaxTotalGiB: numeric('juicefsSnapshotMaxTotalGiB'),
    juicefsSnapshotMaxTotalInodes: numeric('juicefsSnapshotMaxTotalInodes'),
    juicefsSnapshotRetentionDays: numeric('juicefsSnapshotRetentionDays'),
    juicefsVolumeMaxMountedPerSandbox: numeric('juicefsVolumeMaxMountedPerSandbox'),
    juicefsVolumeMaxRwAttachments: numeric('juicefsVolumeMaxRwAttachments'),
    juicefsVolumeAllowRwMount: tierAllowsRw,
    juicefsVolumeAllowConcurrentWriters: tierAllowsConcurrentWriters,
    juicefsVolumeCreatePerMinute: numeric('juicefsVolumeCreatePerMinute'),
    juicefsVolumeCreatePerHour: numeric('juicefsVolumeCreatePerHour'),
    juicefsVolumeSnapshotPerTenMinutes: numeric('juicefsVolumeSnapshotPerTenMinutes'),
    juicefsVolumeSnapshotPerDay: numeric('juicefsVolumeSnapshotPerDay'),
    juicefsGitProjectMaxCount: numeric('juicefsGitProjectMaxCount'),
    juicefsGitProjectMaxSizeGiB: numeric('juicefsGitProjectMaxSizeGiB'),
    juicefsGitProjectMaxTotalGiB: numeric('juicefsGitProjectMaxTotalGiB'),
    juicefsGitProjectMaxInodes: numeric('juicefsGitProjectMaxInodes'),
    allowCreate: !emergencyWriteLock,
    allowRwMount: !emergencyWriteLock && cfgBool(K.JUICEFS_MULTI_RW_ENABLED) && tierAllowsRw,
    // A concurrent writer is a strict superset of a writer: it can never be
    // admitted where a single RW mount is not.
    allowConcurrentWriters: !emergencyWriteLock && cfgBool(K.JUICEFS_MULTI_RW_ENABLED)
      && tierAllowsRw && tierAllowsConcurrentWriters,
    allowSnapshots: !emergencyWriteLock && cfgBool(K.JUICEFS_SNAPSHOTS_ENABLED),
    // A hidden canonical bare repository has its own real JuiceFS directory
    // quota.  Missing/zero policy is a denial, never an implicit unlimited
    // repository outside the volume quota boundary.
    allowGitWorkspaces: !emergencyWriteLock && cfgBool(K.JUICEFS_GIT_WORKSPACES_ENABLED)
      && numeric('juicefsGitProjectMaxCount') > 0 && numeric('juicefsGitProjectMaxSizeGiB') > 0
      && numeric('juicefsGitProjectMaxTotalGiB') > 0 && numeric('juicefsGitProjectMaxInodes') > 0,
    emergencyWriteLock,
  };
}

/** Deployment-gated Git workspace gate. It deliberately composes the exact
 * JuiceFS org grant with the independent global flag and tier/emergency policy;
 * an administrator request must not admit a durable workspace that a later
 * reconciler is forbidden to replay. */
export function juicefsGitWorkspacesEnabled(orgId: string, isAdmin: boolean): boolean {
  return juicefsVolumesEnabled(orgId, isAdmin) && juicefsVolumeLimits(orgId).allowGitWorkspaces;
}

export type SharedVolumeLimits = {
  tier: string;
  sharedVolumeMaxCount: number;
  sharedVolumeMaxSizeGiB: number;
  sharedVolumeMaxTotalGiB: number;
  sharedVolumeMaxSnapshotsPerVolume: number;
  sharedVolumeMaxMountedPerSandbox: number;
  sharedVolumeMaxRwAttachments: number;
  sharedVolumeAllowRwMount: boolean;
  sharedVolumeCreatePerMinute: number;
  sharedVolumeCreatePerHour: number;
  sharedVolumeSnapshotPerTenMinutes: number;
  sharedVolumeSnapshotPerDay: number;
  allowCreate: boolean;
  allowRwMount: boolean;
  allowSnapshots: boolean;
  emergencyWriteLock: boolean;
};

/** Single authoritative Shared Volume policy resolver. Resolution is explicit
 * org override > effective tier > free defaults. Unlike legacy resource pools,
 * zero is never unlimited here: zero count/bytes/snapshots disables that write
 * class. Global switches can only tighten the resolved organization policy. */
export function sharedVolumeLimits(orgId: string): SharedVolumeLimits {
  const entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown> & { tier?: string };
  const tier = typeof entry.tier === 'string' && entry.tier ? entry.tier : 'free';
  const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
  const fallback = SHARED_VOLUME_TIER_DEFAULTS[tier as keyof typeof SHARED_VOLUME_TIER_DEFAULTS]
    ?? SHARED_VOLUME_TIER_DEFAULTS.free;
  const base = tiers[tier] && typeof tiers[tier] === 'object' ? tiers[tier] : {};
  const numeric = (field: keyof typeof SHARED_VOLUME_TIER_DEFAULTS.free): number => {
    const direct = entry[field];
    if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 0) return direct;
    const inherited = base[field];
    if (typeof inherited === 'number' && Number.isSafeInteger(inherited) && inherited >= 0) return inherited;
    return Number(fallback[field]);
  };
  const tierAllowsRw = typeof entry.sharedVolumeAllowRwMount === 'boolean'
    ? entry.sharedVolumeAllowRwMount
    : typeof base.sharedVolumeAllowRwMount === 'boolean'
      ? base.sharedVolumeAllowRwMount
      : fallback.sharedVolumeAllowRwMount;
  const emergencyWriteLock = cfgBool(K.SHARED_VOLUME_EMERGENCY_WRITE_LOCK);
  return {
    tier,
    sharedVolumeMaxCount: numeric('sharedVolumeMaxCount'),
    sharedVolumeMaxSizeGiB: numeric('sharedVolumeMaxSizeGiB'),
    sharedVolumeMaxTotalGiB: numeric('sharedVolumeMaxTotalGiB'),
    sharedVolumeMaxSnapshotsPerVolume: numeric('sharedVolumeMaxSnapshotsPerVolume'),
    sharedVolumeMaxMountedPerSandbox: numeric('sharedVolumeMaxMountedPerSandbox'),
    sharedVolumeMaxRwAttachments: numeric('sharedVolumeMaxRwAttachments'),
    sharedVolumeAllowRwMount: tierAllowsRw,
    sharedVolumeCreatePerMinute: numeric('sharedVolumeCreatePerMinute'),
    sharedVolumeCreatePerHour: numeric('sharedVolumeCreatePerHour'),
    sharedVolumeSnapshotPerTenMinutes: numeric('sharedVolumeSnapshotPerTenMinutes'),
    sharedVolumeSnapshotPerDay: numeric('sharedVolumeSnapshotPerDay'),
    allowCreate: cfgBool(K.SHARED_VOLUME_CREATION_ENABLED) && !emergencyWriteLock,
    allowRwMount: cfgBool(K.SHARED_VOLUME_RW_MOUNTS_ENABLED) && tierAllowsRw && !emergencyWriteLock,
    allowSnapshots: cfgBool(K.SHARED_VOLUME_SNAPSHOTS_ENABLED) && !emergencyWriteLock,
    emergencyWriteLock,
  };
}

export type LocalVolumeLimits = {
  tier: string;
  localVolumeMaxCount: number;
  localVolumeMaxSizeGiB: number;
  localVolumeMaxTotalGiB: number;
  localVolumeMaxSnapshotsPerVolume: number;
  localVolumeMaxMountedPerSandbox: number;
  localVolumeCreatePerMinute: number;
  localVolumeCreatePerHour: number;
  localVolumeSnapshotPerTenMinutes: number;
  localVolumeSnapshotPerDay: number;
  localVolumeAllowCreate: boolean;
  /** Tier permission AND the global switch AND the per-org grant. */
  allowCreate: boolean;
  allowSnapshots: boolean;
  /** Host admission floors, resolved here so one call site sees the whole policy. */
  hostMinFreeGiB: number;
  hostMinFreePct: number;
};

/**
 * Local Volumes are a SECOND explicit gate beneath flags.volumes_enabled.
 *
 * Turning the volume master switch on must not silently hand every existing
 * organization the ability to reserve capacity on a physical host. Unlike
 * volumesEnabled() (which is opt-OUT: `volumes !== false`), this is opt-IN.
 *
 * Deliberately NOT admin-bypassed: an operator browsing another org must not
 * be able to provision host storage the org itself was never granted. Reads,
 * detach and delete do not call this — revoking a grant strands no data.
 */
export function localVolumesEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.VOLUMES_ENABLED) || !cfgBool(K.LOCAL_VOLUMES_ENABLED)) return false;
  void isAdmin;
  return localVolumesGranted(orgId);
}

/** Raw Local Volume product grant; see sharedVolumesGranted(). */
export function localVolumesGranted(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { localVolumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.localVolumes === true;
  } catch { return false; }
}

/** Same resolution order as sharedVolumeLimits: explicit override > tier bundle > code default. */
export function localVolumeLimits(orgId: string): LocalVolumeLimits {
  const entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown> & { tier?: string };
  const tier = typeof entry.tier === 'string' && entry.tier ? entry.tier : 'free';
  const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
  // `pro` is an alias of t2 in the shared table; keep the two products aligned
  // so an org does not silently get a different Local posture than Shared.
  const fallbackKey = tier === 'pro' ? 't2' : tier;
  const fallback = LOCAL_VOLUME_TIER_DEFAULTS[fallbackKey as keyof typeof LOCAL_VOLUME_TIER_DEFAULTS]
    ?? LOCAL_VOLUME_TIER_DEFAULTS.free;
  const base = tiers[tier] && typeof tiers[tier] === 'object' ? tiers[tier] : {};
  const numeric = (field: keyof typeof LOCAL_VOLUME_TIER_DEFAULTS.free): number => {
    const direct = entry[field];
    if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 0) return direct;
    const inherited = base[field];
    if (typeof inherited === 'number' && Number.isSafeInteger(inherited) && inherited >= 0) return inherited;
    return Number(fallback[field]);
  };
  // Clamp to the hard ceiling on READ too, not only on write. A tier bundle
  // persisted before a ceiling existed must not keep out-scaling it.
  const capped = (field: keyof typeof LOCAL_VOLUME_HARD_CEILINGS): number =>
    Math.min(numeric(field as keyof typeof LOCAL_VOLUME_TIER_DEFAULTS.free), LOCAL_VOLUME_HARD_CEILINGS[field]);
  const tierAllowsCreate = typeof entry.localVolumeAllowCreate === 'boolean'
    ? entry.localVolumeAllowCreate
    : typeof base.localVolumeAllowCreate === 'boolean'
      ? base.localVolumeAllowCreate
      : fallback.localVolumeAllowCreate;
  const globalCreate = cfgBool(K.LOCAL_VOLUME_CREATION_ENABLED);
  return {
    tier,
    localVolumeMaxCount: capped('localVolumeMaxCount'),
    localVolumeMaxSizeGiB: capped('localVolumeMaxSizeGiB'),
    localVolumeMaxTotalGiB: capped('localVolumeMaxTotalGiB'),
    localVolumeMaxSnapshotsPerVolume: capped('localVolumeMaxSnapshotsPerVolume'),
    localVolumeMaxMountedPerSandbox: capped('localVolumeMaxMountedPerSandbox'),
    localVolumeCreatePerMinute: capped('localVolumeCreatePerMinute'),
    localVolumeCreatePerHour: capped('localVolumeCreatePerHour'),
    localVolumeSnapshotPerTenMinutes: capped('localVolumeSnapshotPerTenMinutes'),
    localVolumeSnapshotPerDay: capped('localVolumeSnapshotPerDay'),
    localVolumeAllowCreate: tierAllowsCreate,
    allowCreate: globalCreate && tierAllowsCreate,
    allowSnapshots: globalCreate && tierAllowsCreate,
    hostMinFreeGiB: cfgNumber(K.LOCAL_VOLUME_HOST_MIN_FREE_GIB),
    hostMinFreePct: cfgNumber(K.LOCAL_VOLUME_HOST_MIN_FREE_PCT),
  };
}


/**
 * THE VOLUME CAPACITY POLICY, resolved once for every caller.
 *
 * UNITS: GiB everywhere, meaning 2^30 bytes. The wire field stays `size_gb`
 * because renaming a published field would break every existing client, but it
 * has always carried GiB (JUICEFS_GIB and sharedVolumeQuota.GIB are both
 * 1024**3). Every field this function returns spells its unit.
 *
 * PRECEDENCE, highest first:
 *   1. an explicit number on the org's limits.org_overrides entry, which may
 *      RAISE the maximum above the global default as well as lower it;
 *   2. the same field on the tier bundle that entry names;
 *   3. the global limits.volume_capacity_max_gib / _default_gib key.
 * Each is clamped to VOLUME_CAPACITY_HARD_CEILINGS, and the pre-fill default is
 * additionally clamped to the resolved maximum so a stale bundle can never hand
 * a create form a value the same policy would then refuse.
 *
 * FAILS CLOSED, in the spirit of localVolumeQuota's stale-telemetry rule: if
 * the configuration cannot be read at all, this returns the registry defaults
 * (the strictest thing we know to be true) rather than an open limit. A
 * capacity gate that answers "unlimited" when it cannot see its policy is not
 * a gate.
 */
export type VolumeCapacityLimits = {
  /** Pre-fill for a create form. Advisory: never substituted for a real size. */
  defaultGib: number;
  /** Largest capacity a create or a resize-UP may ask for. */
  maxGib: number;
  /** Where maxGib came from. Operator-facing; not exposed to tenants. */
  source: 'org_override' | 'tier' | 'global' | 'fallback';
};

export function effectiveVolumeCapacityLimits(orgId: string): VolumeCapacityLimits {
  const ceiling = VOLUME_CAPACITY_HARD_CEILINGS;
  const clamp = (value: number, hard: number) => Math.min(Math.max(1, Math.floor(value)), hard);
  try {
    const globalMax = cfgNumber(K.VOLUME_CAPACITY_MAX_GIB);
    const globalDefault = cfgNumber(K.VOLUME_CAPACITY_DEFAULT_GIB);
    const entry = (resolveOrgEntry(orgId) || {}) as Record<string, unknown> & { tier?: string };
    const tiers = cfgJson<Record<string, Record<string, unknown>>>(K.TIERS) || {};
    const bundle = (entry.tier && tiers[entry.tier] && typeof tiers[entry.tier] === 'object')
      ? tiers[entry.tier] as Record<string, unknown>
      : {};
    const positive = (raw: unknown): number | undefined =>
      (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) ? raw : undefined;

    const overrideMax = positive(entry.volumeCapacityMaxGib);
    const tierMax = positive(bundle.volumeCapacityMaxGib);
    const source: VolumeCapacityLimits['source'] =
      overrideMax !== undefined ? 'org_override' : tierMax !== undefined ? 'tier' : 'global';
    const maxGib = clamp(overrideMax ?? tierMax ?? globalMax, ceiling.volumeCapacityMaxGib);

    const preset = positive(entry.volumeCapacityDefaultGib)
      ?? positive(bundle.volumeCapacityDefaultGib)
      ?? globalDefault;
    // A default above the maximum is a form whose pre-filled value the very
    // next call would refuse, so clamp rather than surface the contradiction.
    const defaultGib = Math.min(clamp(preset, ceiling.volumeCapacityDefaultGib), maxGib);
    return { defaultGib, maxGib, source };
  } catch {
    const fallback = clamp(Number(REGISTRY[K.VOLUME_CAPACITY_MAX_GIB]?.default ?? 5), ceiling.volumeCapacityMaxGib);
    const preset = clamp(Number(REGISTRY[K.VOLUME_CAPACITY_DEFAULT_GIB]?.default ?? 5), ceiling.volumeCapacityDefaultGib);
    return { defaultGib: Math.min(preset, fallback), maxGib: fallback, source: 'fallback' };
  }
}


/**
 * THE VOLUME INODE POLICY, published by the same resolver that enforces it.
 *
 * `inode_quota` is REQUIRED on every JuiceFS volume create, and a request above
 * the per-organization ceiling is refused with 413 `juicefs_volume_max_inodes`.
 * The ceiling was published nowhere, so the only way a caller learned it was by
 * failing a create. This is that number, read from `juicefsVolumeLimits` — the
 * exact value admitJuicefsVolumeCreate compares against — so what GET
 * /v1/volumes/limits publishes cannot drift from what admission enforces.
 *
 * `default` is a pre-fill only. Precedence matches capacity: an explicit
 * org-override number, else its tier bundle, else the global
 * limits.volume_inode_default key; and it is clamped to the resolved maximum so
 * a form can never open on a quota the next call would refuse. Zero is not a
 * small allowance, it is the disabled state the rest of the JuiceFS policy uses:
 * a maximum of zero means this organization may not create at all, and the
 * default follows it to zero rather than offering a value that cannot be used.
 *
 * Nothing here is ever substituted for an inode_quota the caller actually sent,
 * and absence of inode_quota stays a 400 — publishing a default does not make
 * the field optional.
 */
export type VolumeInodeLimits = {
  /** Pre-fill for a create form. Advisory: never substituted for a real quota. */
  default: number;
  /** Largest inode_quota a create may ask for. Enforced at admission. */
  max: number;
};

export function effectiveVolumeInodeLimits(orgId: string): VolumeInodeLimits {
  const limits = juicefsVolumeLimits(orgId);
  const max = limits.juicefsVolumeMaxInodes;
  if (max <= 0) return { default: 0, max: 0 };
  const preset = limits.juicefsVolumeDefaultInodes > 0
    ? limits.juicefsVolumeDefaultInodes
    : cfgNumber(K.VOLUME_INODE_DEFAULT);
  const positive = Number.isSafeInteger(preset) && preset > 0
    ? preset
    : Number(REGISTRY[K.VOLUME_INODE_DEFAULT]?.default ?? 1);
  return { default: Math.min(Math.max(1, Math.floor(positive)), max), max };
}


// Per-org live-app quota. Explicit override number wins, else the tier's, else
// the global default. Same resolution shape as orgLimits(); never throws.
export function orgMaxApps(orgId: string): number {
  const def = cfgNumber(K.ORG_MAX_APPS);
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; apps?: number } | undefined;
    if (!o) return def;
    const explicit = Number(o.apps);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
    const tiers = cfgJson<Record<string, { apps?: number }>>(K.TIERS) || {};
    const fromTier = Number(o.tier && tiers[o.tier] ? tiers[o.tier].apps : NaN);
    if (Number.isFinite(fromTier) && fromTier >= 0) return fromTier;
    return def;
  } catch { return def; }
}

// For the admin GET — every key with its effective value, default, and source.
export function effectiveConfig() {
  return Object.entries(REGISTRY).map(([key, def]) => ({
    key,
    category: def.category,
    type: def.type,
    description: def.description,
    default: def.default,
    value: cache.has(key) ? cache.get(key) : def.default,
    source: cache.has(key) ? 'db' : 'default',
    ...(def.min !== undefined ? { min: def.min } : {}),
    ...(def.max !== undefined ? { max: def.max } : {}),
  }));
}

export type OrgOverridePatch = {
  set?: Record<string, unknown>;
  unset?: string[];
};

/**
 * Atomically edit fields owned by one Admin control in limits.org_overrides.
 *
 * The old dashboard sent the entire stale JSON map back to the generic config
 * endpoint. Two operators editing different organizations could therefore
 * silently erase each other's grants or quotas.  Serialize every mutation on
 * this config key, reread it inside the transaction, and only alter the
 * requested entry fields.  The advisory lock also covers the first write,
 * where there is no app_config row yet for SELECT ... FOR UPDATE to lock.
 */
export async function patchOrgOverride(
  orgId: string,
  patch: OrgOverridePatch,
  updatedBy: string,
): Promise<{ old: Record<string, unknown>; value: Record<string, unknown>; entry: Record<string, unknown> | null }> {
  if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error('invalid organization id');
  const set = patch?.set ?? {};
  const unset = patch?.unset ?? [];
  if (!set || typeof set !== 'object' || Array.isArray(set)) throw new Error('set must be an object');
  if (!Array.isArray(unset) || unset.some((field) => typeof field !== 'string')) throw new Error('unset must be an array of field names');
  const setFields = Object.keys(set);
  const fields = [...setFields, ...unset];
  if (!fields.length) throw new Error('set or unset at least one field');
  if (new Set(fields).size !== fields.length) throw new Error('a field may appear only once');
  // Unknown historical fields must remain writable only by their owning code,
  // but an operator must always be able to remove one. Otherwise the generic
  // whole-map API ban makes stale forward-compatible data impossible to clean
  // up without direct SQL.
  for (const field of setFields) {
    if (!ORG_OVERRIDE_PATCH_FIELDS.has(field)) throw new Error(`field ${JSON.stringify(field)} is not patchable`);
  }
  for (const [field, value] of Object.entries(set)) {
    if (value === undefined) throw new Error(`set.${field} must be JSON-compatible`);
  }

  // app_config is a GLOBAL table. This was the fourth writer of it still on the
  // regional client, and the only one a test caught rather than a reader: from a
  // regional control plane every org-override patch died on "permission denied
  // for table app_config", because the regional copy is REVOKEd (see
  // scripts/regional-grants.ts). dbGlobal IS db in a single-database
  // deployment, so nothing changes there.
  const result = await dbGlobal.transaction(async (tx) => {
    // hashtext is available on every PostgreSQL version Platinum supports.
    // A collision can only serialize two unrelated config writers; it cannot
    // weaken the lock for this key.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${K.ORG_OVERRIDES}))`);
    const rows = await tx.execute(sql`
      SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES} FOR UPDATE
    `) as unknown as Array<{ value: unknown }>;
    const current = rows[0]?.value ?? {};
    const currentError = configValidationError(REGISTRY[K.ORG_OVERRIDES], current);
    if (currentError) throw new Error(`stored ${K.ORG_OVERRIDES} is invalid: ${currentError}`);
    // jsonb is JSON by construction.  Clone so no mutable cached object can
    // leak into the new map while this transaction is in flight.
    const next = structuredClone(current) as Record<string, Record<string, unknown>>;
    const old = { ...(next[orgId] ?? {}) };
    const entry = { ...old, ...set };
    for (const field of unset) delete entry[field];
    if (Object.keys(entry).length) next[orgId] = entry;
    else delete next[orgId];
    const why = configValidationError(REGISTRY[K.ORG_OVERRIDES], next);
    if (why) throw new Error(`invalid ${K.ORG_OVERRIDES}: ${why}`);
    await tx.insert(appConfig).values({ key: K.ORG_OVERRIDES, value: next as any, updatedBy, updatedAt: new Date() })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: next as any, updatedBy, updatedAt: new Date() } });
    return { old, value: next as Record<string, unknown>, entry: Object.keys(entry).length ? entry : null };
  });
  // Do not reload while the transaction is open: another node can only observe
  // committed state, and a failed transaction must leave this process's cache
  // untouched too.
  await loadConfig();
  return result;
}

// Validated write. Throws on unknown key or out-of-bounds value (caller -> 400).
/**
 * RE-ANCHOR ON RE-ENABLE, for EVERY path that can change billing.write_mode.
 *
 * Leaving billing off for a week and switching it back on must not bill that
 * week. A global resume epoch floors each later settlement, so the first cycle
 * bills from that epoch rather than from whenever metering stopped.
 * Without it, MAX_SAMPLE_SECS bounds the damage to 15 minutes per sandbox —
 * bounded, still wrong, and silent.
 *
 * IT IS A FUNCTION BECAUSE THERE ARE TWO WRITERS. This used to be inline in
 * setConfig, so `DELETE /internal/admin/config/billing.write_mode` — which
 * reverts the key to its shipped default of 'events' — resumed metering with
 * every watermark still frozen at the moment metering stopped, reproducing
 * exactly the retro-bill setConfig was written to prevent. The enum removed the
 * two-boolean version of that hole; it did not remove this one, because the
 * default this key reverts TO is a metering mode. A mode transition has one
 * handler now, and both writers go through it.
 *
 * Called in the SAME transaction as the row change.  It records one global
 * resume epoch; settlement writers apply that epoch lazily under their ordinary
 * per-watermark CAS.  Taking every watermark lock here looked atomic, but on a
 * large fleet it held thousands of locks while a single flush waited, exhausted
 * the pool, and stalled unrelated requests.
 */
async function reanchorIfMeteringResumes(
  tx: { execute: (q: any) => Promise<any> },
  key: string,
  oldValue: unknown,
  newValue: unknown,
  updatedBy: string,
): Promise<string | null> {
  if (key !== K.BILLING_WRITE_MODE) return null;
  if (oldValue !== 'disabled' || newValue === 'disabled') return null;
  // `clock_timestamp`, unlike transaction-start `now()`, names the instant the
  // operator's transition actually happens.  It is persisted before the mode
  // row in this same transaction, so observers see both or neither.
  const rows = await tx.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    VALUES (
      ${K.BILLING_RESUME_AT},
      to_jsonb(date_trunc('milliseconds', clock_timestamp())::text),
      ${updatedBy},
      clock_timestamp()
    )
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
    RETURNING value #>> '{}' AS at
  `) as unknown as Array<{ at: string }>;
  return String(rows[0]?.at ?? '');
}

/**
 * The lock every write that can change the readable/unreadable PAIRING takes.
 *
 * `billing.write_mode` and `billing.compact_read_from` are not two settings, they
 * are one state with two halves, and only some of the four combinations record
 * usage anywhere a reader can see it. Each half is written by a different code
 * path — the mode through setConfig/resetConfig, the boundary through the
 * cutover — so without a shared lock the check and the write of one half
 * straddle the other half changing underneath them.
 *
 * hashtext collisions can only serialize two unrelated config writers; they
 * cannot weaken this. Transaction-scoped, so nothing leaks on an error path.
 */
export const BILLING_CONFIG_LOCK = 'billing-config';

/** The boundary as the refusals must judge it: from the row, under the lock. */
export type BoundaryNow = { text: string; setAtMs: number | null;
  /** billing.write_mode as the row holds it, read under the same lock. */
  mode: string;
  /** Latest disabled -> enabled epoch, as an ISO string or empty when absent. */
  resumeAt: string;
};

/**
 * Take the billing-config lock and read the CURRENT boundary under it.
 *
 * THE CACHE CANNOT ANSWER THIS. Every value the refusals below test lives in a
 * map refreshed on a REFRESH_MS timer, so on any process other than the one that
 * wrote it the answer is up to a full refresh interval out of date — and the
 * write being judged is precisely the one that arrives during that window. An
 * operator moving the boundary on node A and backing the mode out to 'events' on
 * node B walks straight through a refusal that exists because the resulting
 * state was measured reporting 49.8% of true month-to-date usage while wallets
 * kept being debited. Reading the row under the lock makes the check and the
 * write one decision.
 */
export async function lockBillingConfig(
  tx: { execute: (q: any) => Promise<any> },
  lockMode: 'exclusive' | 'shared' | 'try-shared' = 'exclusive',
): Promise<BoundaryNow | null> {
  if (lockMode === 'try-shared') {
    const rows = await tx.execute(sql`
      SELECT pg_try_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK})) AS ok
    `) as unknown as Array<{ ok: boolean }>;
    if (!rows[0]?.ok) return null;
  } else await tx.execute(lockMode === 'shared'
    ? sql`SELECT pg_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK}))`
    : sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`);
  // Both reads happen AFTER the lock is held (the awaits above), and they do
  // not depend on each other, so they are issued together: on postgres.js
  // they share one round trip on the transaction's connection. Same rows,
  // same lock, one fewer wait on the critical path of every stop and delete.
  const [rows, mrows] = await Promise.all([
    tx.execute(sql`
      SELECT value #>> '{}' AS txt, updated_at FROM app_config WHERE key = ${K.COMPACT_READ_FROM}
    `) as unknown as Promise<Array<{ txt: string | null; updated_at: unknown }>>,
    tx.execute(sql`
      SELECT key, value #>> '{}' AS txt FROM app_config
       WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})
    `) as unknown as Promise<Array<{ key: string; txt: string | null }>>,
  ]);
  const r = rows[0];
  // `value` is jsonb and the extraction is bare or quoted depending on which
  // driver wrote the row -- drizzle binds the parameter as text, postgres.js
  // JSON-encodes it a second time. Both are "set"; only an absent row is not.
  const raw = String(r?.txt ?? '').trim();
  const text = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
  const at = r?.updated_at ? new Date(r.updated_at as any).getTime() : NaN;
  // The MODE, read under the same lock and from the same row store as the
  // boundary. Both halves of the state have to be judged from the database once
  // the lock is held: a caller that re-reads one and trusts its cache for the
  // other is protected against interleaving and not against ORDERING, which is
  // the case that actually happens.
  const valueFor = (key: string) => String((mrows as any[]).find((x) => x.key === key)?.txt ?? '').trim();
  const mraw = valueFor(K.BILLING_WRITE_MODE);
  const mode = (mraw.length >= 2 && mraw.startsWith('"') && mraw.endsWith('"')
    ? mraw.slice(1, -1).trim() : mraw) || String(REGISTRY[K.BILLING_WRITE_MODE].default);
  const resumeRaw = valueFor(K.BILLING_RESUME_AT);
  const resumeAt = resumeRaw.length >= 2 && resumeRaw.startsWith('"') && resumeRaw.endsWith('"')
    ? resumeRaw.slice(1, -1).trim() : resumeRaw;
  return { text, setAtMs: text === '' || !Number.isFinite(at) ? null : at, mode, resumeAt };
}

/** Both halves of that one state, and therefore both writes that must serialize. */
const BILLING_PAIRED_KEYS = new Set<string>([K.BILLING_WRITE_MODE, K.COMPACT_READ_FROM]);

/**
 * 'accumulators' RECORDS USAGE NOWHERE ANY READER CAN SEE IT.
 *
 * The mode stops the per-minute rows and keeps metering into the accumulators.
 * That half works — the watermark moves, the accrual lands, the wallet is
 * debited. The other half was never built: `billing_usage_segments` has a
 * schema, no writer and no reader, and every reader of metered usage still
 * aggregates `billing_events`. So selecting it turns off, silently and at once:
 *
 *   • GET /v1/billing/usage, the usage series, and per-sandbox usage — a
 *     customer sees $0.00 while their wallet is being debited;
 *   • org spend limits and per-member caps, both of which read those same
 *     aggregates, so NO limit can ever trigger again;
 *   • the admin revenue, usage and P&L panels.
 *
 * Measured on a seeded sandbox: identical metering, 8400 µ$ accrued in both
 * modes, and every reader reporting 0 in this one.
 *
 * 'dual' is the migration path — it writes both representations, which is what
 * makes the eventual cutover provable — and stays available. This refuses to
 * SET the value; it deliberately does not make it invalid, because a validator
 * rejection would make loadConfig ignore an already-stored row and flip a live
 * fleet into 'events' at the next refresh with no re-anchor.
 */
async function refuseUnreadableWriteMode(
  key: string, value: unknown, now: BoundaryNow,
  ex: { execute: (q: any) => Promise<any> },
): Promise<void> {
  if (key !== K.BILLING_WRITE_MODE) return;
  const c = now.text;

  // THE OTHER UNREADABLE COMBINATION, and the easier one to reach by accident.
  //
  // With the boundary set, the readers count raw uptime rows only BELOW it and
  // segments only above it. In 'events' no segment is ever written, so nothing
  // records the usage above the boundary and NOBODY counts it -- including the
  // enforcement reads. Measured: 600 minutes of uptime with the boundary at the
  // 300-minute mark reported 49.8% of the true month-to-date figure, growing
  // without bound the longer it stands, while wallets kept being debited.
  //
  // 'events' is the default value and the obvious way to back out of 'dual',
  // which is exactly why it needs refusing rather than documenting.
  if (value === 'events' && c !== '') {
    throw new Error(
      `billing.write_mode='events' is refused while ${K.COMPACT_READ_FROM} is set: the readers count `
      + 'raw rows only below the boundary and segments only above it, so in this mode the usage above '
      + 'it would be recorded by neither and counted by neither -- including the organization spend '
      + "limits and per-member caps. Stay on 'dual', or clear the boundary first (which is itself "
      + 'refused while the raw rows are off, for the mirror-image reason).',
    );
  }

  if (value !== 'accumulators') return;
  if (c === '') {
    throw new Error(
      "billing.write_mode='accumulators' is refused: nothing reads the accumulators yet. "
      + `${K.COMPACT_READ_FROM} is unset, so every usage reader is still reading the per-minute rows `
      + 'that this mode stops writing. Selecting it would report $0.00 usage to every customer whose '
      + 'wallet is still being debited, and would silently stop every organization spend limit and '
      + "per-member cap, which read the same aggregates. Run the cutover action first, or use 'dual'.",
    );
  }
  // C IS SET, SO THE SEGMENTS ARE READ. What remains is the question the timer
  // used to answer with a clock: IS EVERY PROCESS THAT CAN ADVANCE A WATERMARK
  // ONE THAT WRITES A SEGMENT?
  //
  // The sampler runs under a single fleet-wide leader lease, so the cutover's
  // own staleness check does prove the SAMPLER writes segments. The stop and
  // delete flushes do not -- they run on whichever process served the request. A
  // process still on a pre-segment build would, in 'accumulators', advance a
  // watermark while writing neither a row nor a segment, and those seconds would
  // be charged and recorded nowhere.
  //
  // THERE IS STILL NO FLEET VERSION REGISTRY, and there does not need to be one.
  // The old gate required the boundary to have survived a 24h deploy window, on
  // the reasoning that a survived window makes a stale process unlikely. That
  // proxy was weak in both directions -- a fleet that rolled in nine minutes
  // waited a day for nothing, and a process up for 25 hours satisfied it
  // completely -- and it was not free: the wait is paid in a full day of
  // duplicate writes to the hottest table in the system.
  //
  // It is replaced by conditions that are enforceable rather than probable. See
  // accumulatorsReadiness: the fence is armed (and ENABLE ALWAYS, so a restore
  // cannot silence it), it is PROVED to be firing by an actual refused write on
  // both arms inside this transaction, and compatible writers have positively
  // been seen settling on every arm that has work.
  //
  // WHAT THIS DOES AND DOES NOT CLAIM. It does not claim no stale process
  // exists; nothing can, and the timer never did either. It claims the outcome
  // is removed rather than made unlikely: an unstamped settlement is REFUSED, so
  // there is no watermark movement and no debit, the interval stays owed and the
  // next compatible settlement bills it in full, and an evidence row names the
  // process to drain. That is strictly stronger than a clock for the one case
  // the clock was kept for -- a process that is up, old and idle -- because such
  // a process is invisible to both, and only one of the two is still standing
  // there when it finally wakes up and tries to settle.
  //
  // AND THE ONE PIECE OF DIRECT EVIDENCE THERE IS.
  //
  // Everything above this line is a proxy, because there is no fleet version
  // registry. This is not a proxy: a row in billing_writer_fence_hits is a
  // settlement the DATABASE refused, from a process that advanced a watermark
  // without the segment-writer stamp while the boundary was set. It names the
  // offender's application_name, address and backend pid. If one arrived inside
  // the readiness window, an incompatible control plane is not hypothetical —
  // it is settling right now, and 'accumulators' is precisely the mode in which
  // its intervals stop being recorded anywhere at all.
  //
  // Queried on `ex`, the same transaction that holds the billing-config lock, so
  // the evidence and the write are ONE decision — the same reasoning that put
  // the boundary read under the lock rather than in the cache.
  const [hit] = await ex.execute(sql`
    SELECT count(*)::int AS n, max(refused_at)::text AS newest,
           string_agg(DISTINCT coalesce(application, '?') || ' @ '
             || coalesce(host(client_addr::inet), 'unix-socket'), ', ') AS who
      FROM billing_writer_fence_hits
     WHERE refused_at > now() - ${sql.raw(`interval '${Math.round(WRITER_FENCE_WINDOW_MS / 60000)} minutes'`)}
  `) as any[];
  if (Number(hit?.n ?? 0) > 0) {
    throw new Error(
      "billing.write_mode='accumulators' is refused: the database has fenced "
      + `${hit.n} settlement(s) in the last ${Math.round(WRITER_FENCE_WINDOW_MS / 60_000)} minutes `
      + `(newest ${hit.newest}) from ${hit.who}. Those came from a control plane that advances the `
      + 'watermark without writing a segment, which in this mode would debit the wallet and record the '
      + 'interval neither as a row nor as a segment. This is direct evidence, not the deploy-window proxy: '
      + 'drain or upgrade the process(es) named above, confirm GET /internal/admin/billing/cutover reports '
      + 'no writer_fenced blocker, and retry.',
    );
  }

  // Every check runs on `ex`, the transaction holding the billing-config lock
  // EXCLUSIVELY and performing the write, so there is no check-then-switch
  // window for a settlement to slip through.
  const checks = await accumulatorsReadiness(ex, WRITER_FENCE_WINDOW_MS, c, K.BILL_STORAGE);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    throw new Error(
      "billing.write_mode='accumulators' is refused: "
      + `${failed.length} of ${checks.length} readiness condition(s) are not met.\n`
      + failed.map((c) => `  [${c.code}] ${c.detail}`).join('\n')
      + `\nPassing: ${(checks.filter((c) => c.ok).map((c) => c.code).join(', ') || 'none')}. `
      + "Stay on 'dual' until every condition is met -- in this mode a segment is the only "
      + 'record a metered interval has.',
    );
  }
}

/**
 * How far back a fenced settlement counts as evidence that an incompatible
 * control plane is LIVE.
 *
 * The same 30 minutes as the cutover's fleet-readiness window, and for the same
 * reason: long enough to span a rolling deploy's drain, short enough that a
 * fleet which finished upgrading an hour ago is not held back by history.
 *
 * It lives here rather than beside that window in billingCutover so the config
 * refusal and the cutover blocker can share one number without an import cycle —
 * billingCutover imports this module, never the reverse.
 */
export const WRITER_FENCE_WINDOW_MS = 30 * 60_000;



/**
 * The coverage boundary may not be set by hand.
 *
 * Moving C is not a configuration change, it is a three-part atomic operation:
 * close every open segment, bump every open_ver, then record C. Do only the last
 * and a settlement already in flight — one that read the pre-cutover segments —
 * still wins its claim and folds seconds whose raw rows are BEFORE C into a
 * segment whose settled_through is AFTER it. Both sides then count those
 * seconds, and the customer is billed for them twice in every report.
 *
 * Refused rather than validated away: making the value invalid would let
 * loadConfig ignore an already-stored row and silently revert a cut-over fleet
 * to reading raw rows that are no longer being written.
 */
function refuseFreeformCutover(key: string, updatedBy: string): void {
  if (key === K.BILLING_RESUME_AT) {
    throw new Error(`${K.BILLING_RESUME_AT} is an internal transition epoch and cannot be set directly`);
  }
  if (key !== K.COMPACT_READ_FROM) return;
  if (updatedBy.startsWith(CUTOVER_ACTOR_PREFIX)) return;
  throw new Error(
    `${K.COMPACT_READ_FROM} cannot be set directly: it must be moved by the cutover action, `
    + 'which closes every open segment and bumps every open_ver in the same transaction. '
    + 'Setting it alone lets an in-flight settlement fold pre-boundary seconds into a '
    + 'post-boundary segment, and both representations then count them.',
  );
}

/** Only a caller that identifies itself this way may move the boundary. */
export const CUTOVER_ACTOR_PREFIX = 'cutover:';

export async function setConfig(key: string, value: unknown, updatedBy: string): Promise<{ old: unknown; value: unknown }> {
  const def = REGISTRY[key];
  if (!def) throw new Error(`unknown config key: ${key}`);
  const why = configValidationError(def, value);
  if (why) throw new Error(`invalid value for ${key}: ${why}`);
  refuseFreeformCutover(key, updatedBy);
  refuseCrossRegionPairedEdit(key);
  let old = cache.has(key) ? cache.get(key) : def.default;
  // RE-ANCHOR ON RE-ENABLE. Leaving billing off for a week and switching it back
  // on must not bill that week. A persisted epoch floors each later settlement,
  // so the first cycle starts at enablement rather than whenever metering
  // stopped. Without this, MAX_SAMPLE_SECS bounds the damage
  // to 15 minutes per sandbox — bounded, still wrong, and silent.
  //
  // This makes the DATABASE transition atomic. A sampler with a stale cache
  // observes the DB generation before claiming and skips until it refreshes.
  let reanchored: string | null = null;
  if (BILLING_PAIRED_KEYS.has(key)) {
    // The refusal and the write are ONE decision, under the lock the cutover
    // takes — see lockBillingConfig. Checking against the cache and then writing
    // let a boundary move on another node slip between the two.
    //
    await db.transaction(async (tx) => {
      // A config transition must fail visibly rather than park an admin request
      // behind a long-running settlement.  The lock is constant-time now, but
      // it still conflicts with the shared generation lock held by a writer.
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
      const now = (await lockBillingConfig(tx))!;
      await refuseUnreadableWriteMode(key, value, now, tx);
      if (key === K.BILLING_WRITE_MODE) {
        old = now.mode;
        reanchored = await reanchorIfMeteringResumes(tx, key, now.mode, value, updatedBy);
      }
      await tx.insert(appConfig).values({ key, value: value as any, updatedBy, updatedAt: new Date() })
        .onConflictDoUpdate({ target: appConfig.key, set: { value: value as any, updatedBy, updatedAt: new Date() } });
    });
  } else {
    // app_config is a GLOBAL table: the write goes to the global database, not
    // to this region's read-only replica of it. Writing through `db` worked
    // only in the home region — anywhere else the regional REVOKE (see
    // scripts/regional-grants.ts) turned every config edit into a raw
    // "permission denied for table app_config", so an operator on a regional
    // admin could not change a flag, a limit or the region map at all.
    // `dbGlobal` is `db` in a single-database deployment, so this is a no-op
    // there.
    await dbGlobal.insert(appConfig).values({ key, value: value as any, updatedBy, updatedAt: new Date() })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: value as any, updatedBy, updatedAt: new Date() } });
  }
  if (reanchored != null) console.log(`[billing] re-enabling metering (${old} -> ${value}): ` +
    `recorded lazy resume epoch ${reanchored}; the disabled period is not billed`);
  await loadConfig();
  // loadConfig() reads this region's REPLICA of app_config. The row was just
  // written to the global primary, so on a regional control plane it is one
  // replication lag away — the admin's own next request would answer with the
  // pre-edit value and read as "the write did nothing". The value was already
  // validated above, so seed it: fleet-wide convergence still happens on the
  // normal refresh, but the writing instance is instant, which is what the
  // endpoint has always promised.
  cache.set(key, value as any);
  return { old, value };
}

/**
 * The two billing keys move a boundary that only the home region can move: the
 * transition closes open segments and bumps open_ver in `billing_usage_segments`
 * — a REGIONAL table — inside the same transaction as the config write, under
 * the lock a settlement takes. From another region those two halves would land
 * in two different databases and could not be one decision. Refuse in words
 * instead of failing later on a permission error that names a table.
 */
function refuseCrossRegionPairedEdit(key: string): void {
  if (!BILLING_PAIRED_KEYS.has(key)) return;
  if (!GLOBAL_DB_IS_SEPARATE || isHomeRegion()) return;
  throw new Error(
    `${key} can only be changed from the home region (${PT_HOME_REGION}): the transition closes this `
    + 'region\'s open billing segments in the same transaction as the config write, and a regional '
    + 'control plane cannot hold both. Every other config key is editable from any region.',
  );
}

/**
 * Atomically edit one JSON configuration document.  Admin views for a single
 * product must never read the full tier/organization map in the browser and
 * then replace it: those maps also carry unrelated Local Volume, object-FUSE,
 * billing and future product fields.  The row lock makes two independent
 * product panels serialize their read/merge/write cycles.
 *
 * The merger is deliberately supplied by server code only.  It receives a
 * shallow-cloned JSON value, returns the next value, and the normal registry
 * validator still owns all bounds and shape validation before the row changes.
 */
export async function mergeJsonConfig(
  key: string,
  updatedBy: string,
  merger: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<{ old: Record<string, unknown>; value: Record<string, unknown> }> {
  const def = REGISTRY[key];
  if (!def || def.type !== 'json') throw new Error(`unknown JSON config key: ${key}`);
  let old: Record<string, unknown> = {};
  let value: Record<string, unknown> = {};
  await dbGlobal.transaction(async (tx) => {
    // `FOR UPDATE` cannot lock an absent override row. Serialize by the
    // immutable config key first so two first-tier/org edits merge against the
    // same post-default JSON instead of racing two last-writer-wins upserts.
    // hashtext collisions only serialize unrelated config writes; they cannot
    // lose a field and keep this lock transaction-scoped/no external state.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
    const rows: any = await tx.execute(sql`SELECT value FROM ${appConfig} WHERE key = ${key} FOR UPDATE`);
    const persisted = rows?.[0]?.value;
    const fallback = def.default;
    const source = persisted && typeof persisted === 'object' && !Array.isArray(persisted)
      ? persisted
      : (fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {});
    // JSON configuration must not carry mutable references across a merge.
    old = JSON.parse(JSON.stringify(source));
    value = merger(JSON.parse(JSON.stringify(source)));
    const why = configValidationError(def, value);
    if (why) throw new Error(`invalid value for ${key}: ${why}`);
    await tx.insert(appConfig).values({ key, value: value as any, updatedBy, updatedAt: new Date() })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: value as any, updatedBy, updatedAt: new Date() } });
  });
  await loadConfig();
  cache.set(key, value as any);   // see setConfig: the replica is one lag behind
  return { old, value };
}

// Revert a key to its default (deletes the override row).
//
// A reset is a mode TRANSITION like any other: reverting billing.write_mode
// resumes metering at the shipped default of 'events'. It therefore goes through
// the same handler setConfig does — see reanchorIfMeteringResumes for what a
// resume that skipped it cost.
export async function resetConfig(key: string, _updatedBy: string): Promise<void> {
  const def = REGISTRY[key];
  if (!def) throw new Error(`unknown config key: ${key}`);
  refuseCrossRegionPairedEdit(key);
  // A RESET IS A WRITE. It was not going through either refusal, so
  // `DELETE /internal/admin/config/billing.compact_read_from` -- the ordinary
  // "put billing config back to defaults" gesture -- unset the coverage boundary
  // on a fleet that had already stopped writing raw rows. Every builder then
  // degenerates to the raw side, which is empty from the boundary onward:
  // customers see $0.00, and usagePeriod (the ENFORCEMENT read for org spend
  // limits and per-member caps) returns 0, so no limit ever fires while the
  // sampler keeps debiting wallets.
  //
  // This is the same shape as the incident at reanchorIfMeteringResumes above,
  // which was fixed by having both writers call one function. Repeating the
  // mistake one key over is why the refusals are called from here too.
  refuseFreeformCutover(key, _updatedBy);
  let old = cache.has(key) ? cache.get(key) : def.default;
  let reanchored: string | null = null;
  if (BILLING_PAIRED_KEYS.has(key)) {
    // Same lock, same reason as setConfig: a reset is the likelier half of this
    // race, because the value it lands on ('events') is the one the boundary
    // makes unreadable, and "put the billing config back to defaults" is a
    // gesture nobody thinks of as a cutover.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
      const now = (await lockBillingConfig(tx))!;
      await refuseUnreadableWriteMode(key, def.default, now, tx);
      if (key === K.BILLING_WRITE_MODE) {
        old = now.mode;
        reanchored = await reanchorIfMeteringResumes(tx, key, now.mode, def.default, _updatedBy);
      }
      await tx.delete(appConfig).where(eq(appConfig.key, key));
    });
  } else {
    await dbGlobal.delete(appConfig).where(eq(appConfig.key, key));
  }
  if (reanchored != null) console.log(`[billing] re-enabling metering (${old} -> ${def.default}): ` +
    `recorded lazy resume epoch ${reanchored}; the disabled period is not billed`);
  await loadConfig();
  cache.delete(key);   // the override is gone; the writer must read the default now
}

// ── the billing write mode, as a snapshot ──────────────────────────────────
// Callers MUST resolve this ONCE per settlement and thread it through. Reading
// it twice inside one settlement lets a legal transition be observed as two
// different generations — old accumulator answer, new rows answer — and that
// interval advances the watermark while landing in neither sink.
export type BillingWriteMode = 'disabled' | 'events' | 'dual' | 'accumulators';
export type BillingSinks = {
  /** False in `disabled`: no metering happens at all. Check this FIRST. */
  metering: boolean;
  rows: boolean;
  accumulators: boolean;
  mode: BillingWriteMode;
};

let warnedUnreadableMode = 0;

/** The metering source in effect. See openmeter/meteringSource.ts. */
export function meteringSource(): MeteringSource {
  return resolveMeteringSource(cfgString(K.METERING_SOURCE));
}

export function billingSinks(): BillingSinks {
  const raw = String(cfgString(K.BILLING_WRITE_MODE) ?? 'events');
  // A stored 'accumulators' is honoured rather than coerced — flipping a live
  // fleet's mode at a config refresh would resume row writes with every
  // watermark unmoved. It is not silent, though: see refuseUnreadableWriteMode
  // for what is dark while it is set.
  //
  // ONLY WHILE THE BOUNDARY IS UNSET, and that condition is the whole point of
  // the line. What follows is true of 'accumulators' BEFORE a cutover: nothing
  // reads segments, so the accumulators are written into the dark. After a
  // legitimate cutover it is simply false — the readers count segments above the
  // boundary, which is the state refuseUnreadableWriteMode permits this mode in
  // and nothing else. Unconditional, it fired every five minutes forever on a
  // correctly cut-over fleet, contradicting the refusal that let the mode be
  // selected, and teaching an operator to read a CRITICAL from this subsystem as
  // noise — which is the one thing a money-path alarm must never become.
  const boundarySet = String(cfgString(K.COMPACT_READ_FROM) ?? '').trim() !== '';
  if (raw === 'accumulators' && !boundarySet && Date.now() - warnedUnreadableMode > 300_000) {
    warnedUnreadableMode = Date.now();
    console.error(
      "[billing] CRITICAL: billing.write_mode='accumulators' — usage is metered and wallets are "
      + 'debited, but NOTHING reads it back. Customer usage endpoints, the usage series, per-sandbox '
      + 'usage, organization spend limits, per-member caps and the admin revenue panels all report zero. '
      + "Move to 'dual' (both representations) or 'disabled' (stop metering).",
    );
  }
  const mode: BillingWriteMode =
    raw === 'disabled' || raw === 'dual' || raw === 'accumulators' ? raw : 'events';
  const metering = mode !== 'disabled';
  return {
    mode,
    metering,
    rows: mode === 'events' || mode === 'dual',
    accumulators: mode === 'dual' || mode === 'accumulators',
  };
}
