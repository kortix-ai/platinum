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
import * as dbClientModule from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { isHomeRegion, PT_HOME_REGION } from './cpRegion';
import { appConfig, orgAutoTier } from './db/schema';
import { eq, sql } from 'drizzle-orm';
import { accumulatorsReadiness } from './accumulatorsReadiness';
import { DEFAULT_REGIONS } from './regionsDefault';
import { checkedGpuPrices } from './gpuPriceTable';
import { SUPPORTED_COUNTRIES } from './browsers/fingerprint';
import { PT_HOME_REGION as PT_HOME_REGION_FOR_GRANTS } from './cpRegion';
import { DEFAULT_PEER_REPLICA_FANOUT, PEER_REPLICA_FANOUT_HARD_MAX } from './peerReplicaPolicy';
import { closeOpenSegments } from './billingSegmentWriter';
import { capabilityLost } from './capabilityLoss';
import { s3Cfg } from './s3';
import { privateKeyProblem } from './github/client';
import { EGRESS_BUDGET_MBPS_DEFAULT } from './db/egressMeter';
import { syncReliabilityMetrics } from './reliabilityMetrics';
import { VOLUME_ID_RE } from './vol/paths';
import { waitSamplingExpiryError } from './dbWaitSampling';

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
  /**
   * Holds a credential (private key, client secret, webhook secret). The value
   * and the default are WRITE-ONLY through every operator read path: the admin
   * listing and the write responses/audit rows carry `set: boolean` instead
   * (see redactSecret). Reading the value inside the control plane is unchanged.
   */
  secret?: boolean;
  /**
   * Owned by code, never by an operator. The row exists because SQL (fence and
   * volume-billing triggers) or an older build in a blue-green overlap reads it,
   * so it keeps its key, its validator and its cache entry. It is absent from the
   * admin config listing and the admin API refuses to write it: setBillingMode,
   * the cutover and the tier engine are its only writers.
   */
  internal?: boolean;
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

/** An email address or the empty string (referrals.payout_notify_email: empty = the default recipient). */
export function validateOptionalEmail(v: unknown): string | null {
  if (typeof v !== 'string') return `must be a string, got ${j(v)}`;
  if (v === '') return null;
  if (v.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return `must be an email address or empty, got ${j(v)}`;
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

/** workers.deleted_at — {"<org>/<worker>": <ms since epoch>, ...}, at most WORKER_DELETIONS_MAX entries, WORKER_DELETIONS_PER_ORG_MAX of one org. */
export const WORKER_DELETIONS_MAX = 2000;
export const WORKER_DELETIONS_PER_ORG_MAX = 100;
const WORKER_DELETION_KEY = /^[A-Za-z0-9_-]{1,128}\/[a-z0-9][a-z0-9-]{0,62}$/;
export function validateWorkerDeletions(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT {"<org>/<worker>": <ms>}, got ${j(v)}`;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > WORKER_DELETIONS_MAX) return `holds ${entries.length} entries, at most ${WORKER_DELETIONS_MAX}`;
  for (const [k, ms] of entries) {
    if (!WORKER_DELETION_KEY.test(k)) return `key ${j(k)} must be "<org>/<worker>"`;
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return `${k} must be a positive integer of milliseconds, got ${j(ms)}`;
  }
  return null;
}

/** billing.tier_upgrade_mode — exactly "observe" or "enforce" (nothing else). */
export function validateTierMode(v: unknown): string | null {
  if (v !== 'observe' && v !== 'enforce') return `must be exactly "observe" or "enforce", got ${j(v)}`;
  return null;
}

/** browsers.default_platform: fingerprint.ts's platforms, and "macos" for mac. */
const BROWSER_PLATFORM_VALUES = ['linux', 'windows', 'mac', 'macos'];
function validateBrowserPlatform(v: unknown): string | null {
  if (typeof v !== 'string' || !BROWSER_PLATFORM_VALUES.includes(v)) return `must be one of linux, windows, mac (or macos), got ${j(v)}`;
  return null;
}

/** storage.*_reap — the mode of one storage-leak reaper (storageLeakReap.ts). */
function validateReapMode(v: unknown): string | null {
  if (v !== 'off' && v !== 'dry_run' && v !== 'apply') return `must be exactly "off", "dry_run" or "apply", got ${j(v)}`;
  return null;
}

/** billing.tier_eligibility_started_at — "" (no cutoff) or an ISO-8601 timestamp. */
function validateEligibilityStartedAt(v: unknown): string | null {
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
  'maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb', 'maxTotalGpus',
  'maxRetentionDays', 'auditMaxRows', 'auditMaxAgeDays',
  // Without this, validateTiers/validateOrgOverrides accept a string or a
  // boolean here, and orgTemplateSizeCapMb's Number() coercion turns `true`
  // into a 1 MB cap that rejects every build the org attempts.
  'maxTemplateSizeMb',
  // Live runner VMs at once (orgMaxRunners).
  'maxRunners',
  // Volumes v1 tier bundle (volLimits below).
  'volMaxCount', 'volMaxGiB', 'volCommitsPerMinute', 'volMaxMountsPerSandbox', 'volMaxStoredGiB', 'volSubPathMaxGiB',
  // Shared volumes: the org's write ops per second at each metadata service (sfsOrgWriteOps).
  'sfsWriteOpsPerSec',
  // Runners: the longest one job of the org may run, in minutes (runnerJobLimitMs).
  'runnerMaxJobMinutes',
  // API runner VMs (POST /v1/sandboxes {runner}): live ones at once, vCPUs per VM,
  // free 2-vCPU minutes a month (apiRunnerCaps, apiRunnerFreeMinutes).
  'apiRunnerMax', 'apiRunnerMaxCpu', 'apiRunnerFreeMinutes',
  // Volume caches: the bytes one org's entries may hold together (volumeCacheMaxBytes).
  'cacheMaxGiB',
  // Browsers: the idle timeout a create gets when it names none (browserIdleTimeoutDefault).
  'browserIdleTimeoutMinutes',
  // Spawn bursts for one org or tier (orgSpawnLimits). The two rates are in
  // TIER_RATE_FIELDS: a fraction of a create per second is a real setting.
  'spawnBurst', 'spawnIpBurst',
  // One org's write bucket (orgMutLimits): its burst. The rate is in TIER_RATE_FIELDS.
  // s3MutBurst: the same for its S3 object writes (writeLimit.ts orgS3WriteDecision).
  'mutBurst', 's3MutBurst',
  // Browsers: one org's CAPTCHA solves and their spend per UTC day (browsers/captcha.ts orgCaptchaCaps).
  'captchaMaxSolvesPerDay', 'captchaMaxSpendMicrosPerDay',
  // One org's /exec output cap in MiB (orgExecOutputMaxBytes). Typed here only;
  // the resolver reads the org's own entry, never a tier.
  'execOutputMaxMiB',
]);

// Rates: any non-negative finite number (0.5 creates/s tightens an abusive org).
const TIER_RATE_FIELDS = new Set(['spawnRatePerS', 'spawnIpRatePerS', 'mutRatePerS', 's3MutRatePerS']);

// Per-org feature gates that live in the SAME map and are booleans, not caps:
// appsEnabled() reads `apps` as a grant (true, or a number that is also the
// org's cap). A validator that only understood numbers would reject {"apps": true}.
const TIER_BOOL_OR_NUMERIC_FIELDS = new Set(['apps', 'agents', 'inference', 'volumes', 'volV1', 'rootVolume', 'exclusiveMounts', 'volPrewarm', 'volChunked', 'templatePublishPrewarm', 'volAsyncIndex', 'volRpo', 'scratchDisk', 'ptxp']);

// Per-org decisions that are a boolean and nothing else, and only mean anything
// on one org (never in a tier bundle). residentialProxy grants or refuses the
// residential proxy regardless of payment (residentialGrants.ts); a number there
// would read as absent, so the operator who typed {"residentialProxy": 1} would
// see the org still refused with no feedback.
// cell turns the `cell` runtime on or off for one org (cellRuntimeEnabled).
// browsers switches Platinum Browsers off for one org (browsersEnabled).
// browserLiveImage turns live browser images on or off for one org (browserLiveImageOn).
// browserLiveImageAnyCpu lets one org's live images serve on any CPU (browserLiveImageAnyCpuOn).
// runnerForkPrs lets one org's public repositories run jobs from fork pull
// requests on its runners (runnerForkPrsAllowed); they are refused otherwise.
// captchaExitMove turns the CAPTCHA ladder's automatic exit move on or off for one org
// (captchaExitMoveEnabled), over browsers.captcha_exit_move.
// captchaClick turns the CAPTCHA ladder's click on a Cloudflare challenge page's checkbox on or off
// for one org's new browsers (captchaClickEnabled), over browsers.captcha_click.
// captchaSlide turns the CAPTCHA ladder's slide on DataDome's "slide right" CAPTCHA on or off for one
// org's new browsers (captchaSlideEnabled), over browsers.captcha_slide.
// captchaCarry turns the CAPTCHA agent's carry (a solve whose page went away goes into the same widget on the tab's
// next page of the same host) on or off for one org's new browsers (captchaCarryEnabled), over browsers.captcha_carry.
// captchaHedge turns hedged solves on or off for one org (captchaHedgeTasks, browsers/captcha.ts askSolve), over
// browsers.captcha_hedge: a solve of a type browsers.captcha_hedge_tasks names starts that many solver tasks at once.
// browserPlatformAuto turns the platform rung on or off for one org's new browsers (browserPlatformAutoEnabled,
// browsers/platformAuto.ts), over browsers.platform_auto.
// captchaSolving grants CAPTCHA solving to one org's browsers (captchaSolvingEnabled): off
// for every org that has not been granted it.
// browserAnswerAtRestore answers one org's restored managed-proxy browser creates
// before their exit check, or never does (browserAnswerAtRestoreOn).
// camoWave3 turns camouflage wave 3 on or off for one org's new browsers (browserCamoWave3), and
// camoWave4 wave 4, which includes wave 3 (browserCamoWave).
// browserExitRace turns the exit race of a managed-proxy browser's create on or off for one org (browserExitRaceEnabled, flags.browser_exit_race).
// browserHumanLike turns browsers that read like a person's on or off for one org (browserHumanLikeEnabled).
// residentialTargeting turns residential targeting (a state, city, ASN or the mobile pool) on
// or off for one org, whatever residential.targeting_enabled says (residentialTargetingEnabled).
// browserAuto grants mode "auto" to one org's browsers (browserAutoEnabled): off for every org
// that has not been granted it.
// browserExitFilter turns the managed exit's quality filter on or off for one org (exitHostingFilterEnabled,
// browsers/exitQuality.ts), over browsers.exit_hosting_filter.
// browserBlockRecovery grants first-page block recovery to one org's browsers (blockRecoveryEnabled,
// browsers/blockRecovery.ts): off for every org that has not been granted it. browserBlockDirect lets
// that recovery put a blocked host on the datacenter address (blockRecoveryDirectAllowed): off unless granted.
// browserBlockLadder lets that recovery take up to three checked exits for one site within a time budget, and
// remember per org and host which exits passed and failed (blockRecoveryLadderEnabled): off unless granted.
// browserBlockCloudflare lets that recovery switch the exit of a first page Cloudflare's edge refused outright (a bare
// 403 with no challenge in it, blockRecoveryCloudflareEnabled): off unless granted.
// browserBlockPerimeterX lets that recovery switch the exit once for a first page PerimeterX answered with its
// press-and-hold challenge, without the ladder (blockRecoveryPerimeterXEnabled): off unless granted.
// Per-org booleans; each field's resolver (execWaitComingUpEnabled, templateDensifyEnabled,
// restoreFastNetEnabled, execLongStreamEnabled,
// schedBurstSpreadEnabled, spawnFewerRoundTripsEnabled, ...) says what it turns on.
// durableSnapshots: one org's user snapshots outlive their sandbox (durableSnapshotsEnabled).
// browserWarmPool gives one org's browsers a warm pool (browserWarmPoolEnabled, browsers/warmPool.ts):
// off for every org that has not been granted it, and for every org while browsers.warm_pool_size is 0.
// browserInstantRelease: one org's DELETE /v1/browsers/:id answers before its sandbox goes (browserInstantReleaseEnabled).
// browserFitWindow: a person in control of one org's browser gets its window sized to their view (browserFitWindowEnabled).
// directRouting: one org's previews and browser CDP connections may reach the sandbox's host directly (directRoutingEnabled).
// browserFastClaim: one org's warm-pool claims take fewer database round trips (browserFastClaimEnabled).
// inlineStateful: one org's inline-image templates (POST /v1/sandboxes with `image`) capture a warm memory image (inlineStatefulEnabled).
// completePipelined: a host's running report of one org's create, restore or start commits in one round trip (completePipelinedEnabled).
// deleteSettleAfterAnswer: one org's DELETE /v1/sandboxes/:id answers before its billing settlement finishes (deleteSettleAfterAnswerEnabled).
// completePipelinedClone: the same for one org's clone or create from a snapshot (completePipelinedCloneEnabled).
// sandboxPreferHostsLone: one org's lone creates of any size take its sandboxPreferHosts (sandboxPreferHostsFor, sandboxPreferHosts.ts).
// filesFastPath: one org's /files requests read the sandbox row from the exec cache (filesFastPathEnabled).
// filesPutStreamNew: one org's plain PUT /files of a new file reaches the guest while it uploads (filesPutStreamNewEnabled).
// volSettleUploads: one org's commits stored behind the ack count what they really uploaded (volSettleUploadsEnabled).
const ORG_BOOL_FIELDS = new Set(['inlineStateful', 'residentialProxy', 'cell', 'browsers', 'browserDisplayStream', 'runnerForkPrs', 'browserLiveImage', 'browserLiveImageAnyCpu', 'browserAnswerAtRestore', 'credentials', 'camoWave3', 'camoWave4', 'browserHumanLike', 'browserAccounts', 'browserExitRace', 'proxySaver', 'proxySaverAds', 'captchaSolving', 'captchaExitMove', 'captchaClick', 'captchaSlide', 'captchaCarry', 'captchaHedge', 'browserPlatformAuto', 'residentialTargeting', 'browserActionSpeed', 'browserReducedMotion', 'browserAuto', 'browserBlockRecovery', 'browserBlockDirect', 'browserBlockLadder', 'browserBlockCloudflare', 'browserBlockPerimeterX', 'browserExitFilter', 'execWaitComingUp', 'execRoutePrime', 'templateDensify', 'templateCompact', 'templateZeroHoles', 'restoreFastNet', 'restoreCpuHeadroom', 'restoreExecPriority', 'restoreHolesNative', 'restoreDeferGuestChores', 'restoreOneTrip', 'execLongStream', 'schedBurstSpread', 'spawnFewerRoundTrips', 'apiKeyAuthOneRead', 'durableSnapshots', 'browserWarmPool', 'browserInstantRelease', 'browserFitWindow', 'browserFastClaim', 'directRouting', 'completePipelined', 'deleteSettleAfterAnswer', 'completePipelinedClone', 'sandboxPreferHostsLone', 'usageInvoices', 'createGateBatch', 'createReserveSetwise', 'completeCrossProcess', 'deletePoolShare', 'capacityGivebackSetwise', 'sandboxPoolBatchClaim', 'filesFastPath', 'filesPutStreamNew', 'volSettleUploads']);

// One org's own guest disk limits (orgDiskLimits): whole numbers, the org's
// entry only (a tier never carries them). Stored values above the clamp are
// accepted here and clamped by the resolver; the admin PATCH refuses them.
const ORG_DISK_LIMIT_FIELDS = new Set(['vmDiskMBps', 'vmDiskIOPS']);
// One org's own guest NIC cap (orgNetMbps), Mb/s each way: a whole number, the
// org's entry only, typed like the disk fields; the resolver clamps it into
// ORG_VM_NET_MBPS_MIN..ORG_VM_NET_MBPS_MAX and the admin PATCH refuses outside.
const ORG_NET_LIMIT_FIELDS = new Set(['vmNetMbps']);

// Fields which the Admin UI may patch on one organization.  This is deliberately
// an allow-list for *writes*, while validateOrgOverrides remains forward
// compatible for values already stored by a newer control plane.  A scoped
// patch never deletes or overwrites an unknown field.
export const ORG_OVERRIDE_PATCH_FIELDS = new Set([
  'tier',
  // Templates: one org's inline-image templates capture a warm memory image (inlineStatefulEnabled).
  'inlineStateful',
  // A region is granted per org (orgGrantedRegions). Without this the grant can
  // only be written by replacing limits.org_overrides whole — a read-modify-write
  // across every org's settings — so the capability existed and was unusable.
  'regions',
  // A dedicated host pool is granted per org too (orgMayUsePool), for the same
  // reason: a reserved pool any org can name is not reserved.
  'pools',
  // The granted pool one org's creates go to when they name none (orgDefaultPool); unset = the general fleet.
  'defaultPool',
  'apps',
  // Named-model inference for one org while flags.inference_enabled is off.
  'inference',
  // The private inference models one org may list and call (orgMayUseInferenceModel).
  'inferenceModels',
  // Browser saved logins, off unless granted (credentialsEnabled).
  'credentials',
  'inflight', 'templates', 'sandboxes', 'maxCpu', 'maxRamMb', 'maxDiskGb',
  'maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb', 'maxTotalGpus', 'maxRetentionDays',
  'auditMaxRows', 'auditMaxAgeDays', 'maxTemplateSizeMb',
  // Live runner VMs one org may have at once (orgMaxRunners).
  'maxRunners',
  'volumes', 'volV1', 'rootVolume', 'exclusiveMounts', 'volPrewarm', 'volChunked', 'volMaxCount', 'volMaxGiB', 'volCommitsPerMinute', 'volMaxMountsPerSandbox', 'volMaxStoredGiB', 'volSubPathMaxGiB',
  'volStoredBudget',
  // Volumes: a commit stored behind its ack counts what it uploaded once that is known (volSettleUploadsEnabled).
  'volSettleUploads',
  'sfsWriteOpsPerSec',
  'templatePublishPrewarm',
  // ptxp-v2 P1: the index off the save path, and the enforced work RPO.
  'volAsyncIndex', 'volRpo',
  'scratchDisk',
  // PTXP (the Platinum Experience) for one org: flags.ptxp_enabled, ptxpEnabled().
  'ptxp',
  // The `cell` runtime and Workers for one org: flags.cell_runtime_enabled, cellRuntimeEnabled().
  'cell',
  // The residential proxy for one org before it has paid, or never: residentialProxyPaidFor().
  'residentialProxy',
  // The residential provider one org's new sessions start on while it is healthy: residentialGrantFor().
  'residentialProvider',
  // Residential targeting for one org: residential.targeting_enabled, residentialTargetingEnabled().
  'residentialTargeting',
  // Browser action speed for one org's new browsers: flags.browser_action_speed, browserActionSpeedEnabled().
  'browserActionSpeed',
  // The lean launch for one org's new browsers: flags.browser_lean_launch, browserLeanLaunchEnabled().
  'browserLeanLaunch',
  // Reduced motion for one org's new browsers: flags.browser_reduced_motion, browserReducedMotionEnabled().
  'browserReducedMotion',
  // Fast ready for one org's new browsers: flags.browser_fast_ready, browserFastReadyEnabled().
  'browserFastReady',
  // Instant release for one org's browsers: flags.browser_instant_release, browserInstantReleaseEnabled().
  'browserInstantRelease',
  // A person's window for one org's browsers: flags.browser_fit_window, browserFitWindowEnabled().
  'browserFitWindow',
  // Native local-to-remote text paste in the live browser, off unless this org opts in.
  'browserClipboardPaste',
  // The unlocked browser for one org's new browsers: flags.browser_unlocked, browserUnlockedEnabled() (browsers/unlocked.ts).
  'browserUnlocked',
  // Fewer database round trips on one org's warm-pool claims: flags.browser_fast_claim, browserFastClaimEnabled().
  'browserFastClaim',
  // Direct routing to the sandbox's host for one org: flags.direct_routing, directRoutingEnabled().
  'directRouting',
  // The back/forward cache for one org's new browsers: flags.browser_bfcache, browserBackForwardCacheEnabled() (image.ts BFCACHE_ENV).
  'browserBackForwardCache',
  // Platinum Browsers off for one org: flags.browsers_enabled, browsersEnabled().
  'browsers',
  // /exec waits for a sandbox on its way to running: execWaitComingUpEnabled().
  'execWaitComingUp',
  // A sandbox that comes up primes /exec's per-sandbox reads: execRoutePrimeEnabled().
  'execRoutePrime',
  // The org's stateful-template captures get a dense rootfs on each host: templateDensifyEnabled().
  'templateDensify',
  // The org's stateful-template captures get a compact rootfs, holes kept, on each host: templateCompactEnabled().
  'templateCompact',
  // The org's stateful-template captures get their memory image's all-zero page runs as holes: templateZeroHolesEnabled().
  'templateZeroHoles',
  // The org's restores skip the shell MAC stamp for a native agent: restoreFastNetEnabled().
  'restoreFastNet',
  // The org's restores get CPU headroom until their prefault is done: flags.restore_cpu_headroom, restoreCpuHeadroomFor().
  'restoreCpuHeadroom',
  // The org's restored guests' first seconds of RPCs outrank the host's background work: flags.restore_exec_priority, restoreExecPriorityEnabled().
  'restoreExecPriority',
  // The org's restores have the snapshot's holes served by the kernel, not the fault handler: flags.restore_holes_native, restoreHolesNativeEnabled().
  'restoreHolesNative',
  // The org's restored guests' upkeep (/tmp migration, baseline) starts a second later, past the first command: flags.restore_defer_guest_chores, restoreDeferGuestChoresEnabled().
  'restoreDeferGuestChores',
  // The org's restored guests are reseeded, moved without a link bounce and given their env in one request: flags.restore_one_trip, restoreOneTripEnabled().
  'restoreOneTrip',
  // One org's creates placed by the burst-spread pick: flags.sched_burst_spread, schedBurstSpreadEnabled().
  'schedBurstSpread',
  // The exit race of a managed-proxy browser for one org: flags.browser_exit_race, browserExitRaceEnabled().
  'browserExitRace',
  // A headful browser's display stream for one org: flags.browser_display_stream, browserDisplayStreamEnabled().
  'browserDisplayStream',
  // Camouflage wave 3 for one org's new browsers: browsers.camo_wave3, browserCamoWave3().
  'camoWave3',
  // Browser profile accounts for one org (browsers/profiles.ts external_id): browserAccountsEnabled().
  'browserAccounts',
  // Camouflage wave 4 (and so wave 3) for one org's new browsers: browsers.camo_wave4, browserCamoWave().
  'camoWave4',
  // One org's create/clone/fork skip database round trips: flags.spawn_fewer_round_trips, spawnFewerRoundTripsEnabled().
  'spawnFewerRoundTrips',
  // One org's creates that arrive together admit and reserve in one round trip: flags.create_gate_batch, createGateBatchEnabled().
  'createGateBatch',
  // One host's batch of burst reservations is one statement: flags.create_reserve_setwise, createReserveSetwiseEnabled().
  'createReserveSetwise',
  // A boot reported to another control-plane process completes there in one round trip and wakes this one at that
  // commit: hosts.complete_cross_process, completeCrossProcessEnabled().
  'completeCrossProcess',
  // One org's deletes and their reports hold at most a quarter of a process's request pool each: flags.delete_pool_share, deletePoolShareEnabled().
  'deletePoolShare',
  // One org's delete reports give their host's room back set-wise, per host: hosts.capacity_giveback_setwise, capacityGivebackSetwiseEnabled().
  'capacityGivebackSetwise',
  // One org's pool claims that arrive together take their sandboxes in one transaction: flags.sandbox_pool_batch_claim, sandboxPoolBatchClaimEnabled().
  'sandboxPoolBatchClaim',
  // One org's /files requests skip the per-request sandbox row read: flags.files_fast_path, filesFastPathEnabled().
  'filesFastPath',
  // One org's plain PUT /files of a file that does not exist yet streams into the guest: flags.files_put_stream_new, filesPutStreamNewEnabled().
  'filesPutStreamNew',
  // One org's API keys read in one statement when their cache entry expires: flags.api_key_auth_one_read, apiKeyAuthOneReadEnabled().
  'apiKeyAuthOneRead',
  // A host's running report of one org's create/restore/start commits in one round trip: hosts.complete_pipelined, completePipelinedEnabled().
  'completePipelined',
  // One org's sandbox DELETE answers before its billing settlement finishes: flags.delete_settle_after_answer, deleteSettleAfterAnswerEnabled().
  'deleteSettleAfterAnswer',
  // The same for one org's clone or create from a snapshot: hosts.complete_pipelined_clone, completePipelinedCloneEnabled().
  'completePipelinedClone',
  // One org's warm forks that are not browsers stop with their memory: flags.sandbox_fork_stop_keeps_memory, stopKeepsForkMemoryOrgs().
  'stopKeepsForkMemory',
  // Runners: one org's job time limit, and fork pull requests on its public repositories.
  'runnerMaxJobMinutes', 'runnerForkPrs',
  // API runner VMs: one org's caps and free minutes (apiRunnerCaps, apiRunnerFreeMinutes).
  'apiRunnerMax', 'apiRunnerMaxCpu', 'apiRunnerFreeMinutes',
  // One org's create burst waits for spawn slots with burst room: orgSpawnBurstQueue().
  'spawnBurstQueue',
  // User snapshots that outlive their sandbox, for one org: flags.durable_snapshots, durableSnapshotsEnabled().
  'durableSnapshots',
  // Volume caches (/v1/caches) for one org, and their budget: volumeCacheMaxBytes().
  'cacheMaxGiB',
  // Browsers: one org's default idle timeout, browserIdleTimeoutDefault().
  'browserIdleTimeoutMinutes',
  // Spawn request rate for one org: orgSpawnLimits().
  'spawnRatePerS', 'spawnBurst', 'spawnIpRatePerS', 'spawnIpBurst',
  // One org's write bucket, and its S3 object write bucket: orgMutLimits().
  'mutRatePerS', 'mutBurst', 's3MutRatePerS', 's3MutBurst',
  // Long commands over one /exec for one org: flags.exec_long_stream, execLongStreamEnabled().
  'execLongStream',
  // One org's own guest disk limits in place of each host's: orgDiskLimits().
  'vmDiskMBps', 'vmDiskIOPS',
  // One org's own guest NIC cap in place of each host's PT_VM_NET_MBPS: orgNetMbps().
  'vmNetMbps',
  // One org's creates may place past a host's sellable RAM, up to this factor: orgRamOvercommit().
  'ramOvercommit',
  // Browsers: the residential bytes saver for one org, browserProxySaver(), and its ad and
  // tracker sub-flag, browserProxySaverAds().
  'proxySaver',
  'proxySaverAds',
  // Browsers: CAPTCHA solving for one org (captchaSolvingEnabled) and its daily caps (orgCaptchaCaps).
  'captchaSolving', 'captchaMaxSolvesPerDay', 'captchaMaxSpendMicrosPerDay',
  // Browsers: the CAPTCHA ladder's automatic exit move for one org (captchaExitMoveEnabled).
  'captchaExitMove',
  // Browsers: the CAPTCHA ladder's click on a challenge page's checkbox for one org (captchaClickEnabled).
  'captchaClick',
  // Browsers: the CAPTCHA ladder's slide on DataDome's "slide right" CAPTCHA for one org (captchaSlideEnabled).
  'captchaSlide',
  // Browsers: the CAPTCHA agent's carry of a solve whose page went away, for one org (captchaCarryEnabled).
  'captchaCarry',
  // Browsers: hedged CAPTCHA solves for one org (captchaHedgeTasks).
  'captchaHedge',
  // Browsers: the platform rung for one org (browserPlatformAutoEnabled, browsers/platformAuto.ts).
  'browserPlatformAuto',
  // Browsers: mode "auto" for one org (browserAutoEnabled).
  'browserAuto',
  // Browsers: first-page block recovery for one org (blockRecoveryEnabled), and whether it may put a
  // blocked host on the datacenter address (blockRecoveryDirectAllowed).
  'browserBlockRecovery', 'browserBlockDirect',
  // Browsers: recovery's exit ladder and its per-host exit memory for one org (blockRecoveryLadderEnabled).
  'browserBlockLadder',
  // Browsers: recovery's switch for a first page Cloudflare's edge refused outright, for one org (blockRecoveryCloudflareEnabled).
  'browserBlockCloudflare',
  // Browsers: recovery's one switch for a first page PerimeterX challenged, for one org (blockRecoveryPerimeterXEnabled).
  'browserBlockPerimeterX',
  // Browsers: the managed exit's quality filter for one org (exitHostingFilterEnabled).
  'browserExitFilter',
  // Browsers: a warm pool of ready browsers for one org (browserWarmPoolEnabled, browsers/warmPool.ts),
  // and its own size, in place of browsers.warm_pool_size (browserWarmPoolSizeFor), and its own size of
  // single buckets, in place of either (browserWarmPoolBucketSize).
  'browserWarmPool', 'browserWarmPoolSize', 'browserWarmPoolSizes',
  // Sandboxes: a warm pool of ready sandboxes per bucket for one org's plain creates (sandboxPool.ts), 1..8; unset = off.
  'sandboxWarmPool',
  // Sandboxes: daily windows in which one org's pool holds more for a burst at a fixed time (sandboxPool.ts PoolWindow).
  'sandboxWarmPoolWindows',
  // Browsers: the hosts one org's browser creates and warm-pool fills try first, in place of
  // browsers.prefer_hosts (browserPreferHostsFor, browsers/preferHosts.ts). [] = no preference for it.
  'browserPreferHosts',
  // Browsers: the pooled browsers of each of one org's buckets kept off its preferred hosts, in place of
  // browsers.warm_pool_fallback_floor (browserWarmPoolFallbackFloorFor, browsers/preferHosts.ts).
  'browserWarmPoolFallbackFloor',
  // Sandboxes: the hosts one org's plain creates of sandboxPreferHostsMinCpu vCPUs or more (2 at the least)
  // try first (sandboxPreferHostsFor, sandboxPreferHosts.ts). Unset or [] = no preference. With
  // sandboxPreferHostsLone, a lone create of any size too (no other create of the org in flight here).
  'sandboxPreferHosts', 'sandboxPreferHostsMinCpu', 'sandboxPreferHostsLone',
  // Sandboxes: burst vCPUs for one org (sandboxBurstVcpusFor): a create of fewer vCPUs that restores a
  // stateful capture gets one taken at this many, charged and weighted as its own size. Unset = off.
  'sandboxBurstVcpus',
  // Sandboxes: burst RAM for one org (sandboxBurstRamMbFor): a lone create of less RAM that restores its template's
  // capture taken at it gets a guest of this many MiB, placed and admitted at it (sandboxes.burst_ram_mb), billed at
  // what it asked. A cold boot or a disk copy keeps the RAM it asked for. Unset = off.
  'sandboxBurstRamMb',
  // Sandboxes: that burst RAM for the creates of one org's default template only (sandboxBurstRamDefaultTemplateOnly):
  // true = a create of any other template (its own, its inline image templates) keeps the RAM it asked for, and no
  // capture at the burst RAM is taken of those. Unset = every template the grant covers.
  'sandboxBurstRamDefaultTemplateOnly',
  // Browsers: burst vCPUs for one org's browsers (browserBurstVcpusFor): a browser restored from its platform
  // template's capture gets one taken at this many, charged, placed and weighted as its own size. Unset = off.
  'browserBurstVcpus',
  // Billing: one org's monthly usage statement, on or off whatever flags.usage_invoices says (usageInvoicesEnabled, usageInvoices.ts).
  'usageInvoices',
  // Browsers: the region one org's creates land in when they name none (browserRegionFor, api/browsers.ts).
  'browserRegion',
  // Browsers: one org's browser size, 2 or 4 vCPU (browserVcpuFor, browsers/image.ts browserSpec).
  'browserVcpu',
  // Browsers: live images (a running Chromium in the template) for one org, browserLiveImageOn().
  'browserLiveImage',
  // Browsers: one org's live images on any CPU, its guest reseeding their random state, browserLiveImageAnyCpuOn().
  'browserLiveImageAnyCpu',
  // Browsers: one org's restored managed-proxy creates answered before the exit check, browserAnswerAtRestoreOn().
  'browserAnswerAtRestore',
  // Browsers that read like a person's for one org (start-tab focus, mouse pressure, headful boot):
  // browserHumanLikeEnabled().
  'browserHumanLike',
  // One org's /exec may return more than 16 MiB: orgExecOutputMaxBytes().
  'execOutputMaxMiB',
  // The template a create of one org that names none boots, in place of the
  // environment's default (pt-base): orgDefaultTemplate().
  'defaultTemplate',
]);

/**
 * Why unknown fields are ACCEPTED here.
 *
 * configValidationError is not only the write gate — loadConfig runs it on every
 * refresh and, when it fails, drops THE WHOLE KEY and falls back to the code
 * default. So an over-strict validator does not reject one bad entry, it
 * silently reverts every org's overrides (or every tier) platform-wide, on a
 * console.warn. That is a far worse outcome than the typo it would have caught,
 * and this list falling behind the code is not hypothetical: `apps` and
 * `sandboxes` are both live fields that an "exhaustive" list missed.
 *
 * So: validate the VALUE of fields we know, and the overall shape. Do not
 * pretend to own the field set.
 */
function checkLimitField(at: string, field: string, raw: unknown): string | null {
  if (TIER_RATE_FIELDS.has(field)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return null;
    return `${at}.${field} must be a non-negative finite number, got ${j(raw)}`;
  }
  if (TIER_BOOL_OR_NUMERIC_FIELDS.has(field)) {
    if (typeof raw === 'boolean') return null;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return null;
    return `${at}.${field} must be a boolean or a non-negative finite number, got ${j(raw)}`;
  }
  if (TIER_NUMERIC_FIELDS.has(field)) {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
      return `${at}.${field} must be a non-negative safe integer, got ${j(raw)}`;
    }
  }
  return null;
}

/**
 * limits.tiers — { "<tierName>": { inflight, maxCpu, ... } }.
 *
 * Unvalidated until now, unlike billing.tier_ladder right below it. The
 * resolvers are defensive (a garbage bundle falls through to the defaults), so
 * a typo did not crash anything — it silently gave the org DIFFERENT quotas
 * than the operator typed, with no feedback at write time. That is the worst
 * kind of config bug: it looks applied.
 */
function validateTiers(v: unknown): string | null {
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
function validateVolFileOrgRate(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT keyed by org id or "*", got ${j(v)}`;
  for (const [orgId, rate] of Object.entries(v as Record<string, unknown>)) {
    if (orgId !== '*' && !/^[A-Za-z0-9_-]+$/.test(orgId)) return `vol_file_org_rate[${JSON.stringify(orgId)}]: key must be an org id or "*"`;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 10_000) {
      return `vol_file_org_rate[${JSON.stringify(orgId)}] must be a number of requests per second in [0, 10000], got ${j(rate)}`;
    }
  }
  return null;
}

/** pricing.captcha_solve_micros: {"<type>": whole µ$ per solve, 0..1e9}. */
function validateCaptchaPrices(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT of type → µ$ per solve, got ${j(v)}`;
  for (const [k, price] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) return `captcha_solve_micros: ${JSON.stringify(k)} is not a CAPTCHA type`;
    if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0 || price > 1e9) {
      return `captcha_solve_micros[${JSON.stringify(k)}] must be a whole number of µ$ in [0, 1e9], got ${j(price)}`;
    }
  }
  return null;
}

/** browsers.captcha_wait_ms: {"<type>": ms in [0, 60000]}, the ladder's wait before a solve. */
function validateCaptchaWaits(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT of type → ms, got ${j(v)}`;
  for (const [k, ms] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) return `captcha_wait_ms: ${JSON.stringify(k)} is not a CAPTCHA type`;
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 60_000) return `captcha_wait_ms[${JSON.stringify(k)}] must be whole ms in [0, 60000], got ${j(ms)}`;
  }
  return null;
}

/** The CAPTCHA types a solve asks the solver for (browsers/captchaSolver.ts CAPTCHA_TYPES, written out: config imports no browsers module). */
const HEDGE_TYPES: ReadonlySet<string> = new Set(['recaptcha_v2', 'recaptcha_v3', 'turnstile', 'cloudflare_challenge', 'aws_waf', 'geetest']);
/** browsers.captcha_hedge_tasks: {"<type>": solver tasks per solve, whole in [1, 3]}. */
function validateCaptchaHedgeTasks(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT of type → tasks per solve, got ${j(v)}`;
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (!HEDGE_TYPES.has(k)) return `captcha_hedge_tasks: ${JSON.stringify(k)} is not a CAPTCHA type a solver task is made for (${[...HEDGE_TYPES].join(', ')})`;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 3) return `captcha_hedge_tasks[${JSON.stringify(k)}] must be a whole number of tasks in [1, 3], got ${j(n)}`;
  }
  return null;
}

/** limits.vol_transfer_org_inflight_bytes: {"<orgId>"|"*": bytes in [0, 1 TiB]}. */
function validateVolTransferOrgInflight(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `must be an OBJECT keyed by org id or "*", got ${j(v)}`;
  for (const [orgId, n] of Object.entries(v as Record<string, unknown>)) {
    if (orgId !== '*' && !/^[A-Za-z0-9_-]+$/.test(orgId)) return `vol_transfer_org_inflight_bytes[${JSON.stringify(orgId)}]: key must be an org id or "*"`;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > 1099511627776) {
      return `vol_transfer_org_inflight_bytes[${JSON.stringify(orgId)}] must be an integer number of bytes in [0, 1099511627776], got ${j(n)}`;
    }
  }
  return null;
}

// A residential proxy provider as RESIDENTIAL_PROXY_PROVIDERS names it ("iproyal", "brightdata").
const RESIDENTIAL_PROVIDER_NAME = /^[a-z][a-z0-9]{0,31}$/;

// A model id as /v1/inference names it ("qwen3.8-27b", "whisper-large-v3").
const INFERENCE_MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

// A template name as the template routes take one: the widest of their rules
// (POST /v1/templates/:id/derive, 1-128 of [A-Za-z0-9._-]); the build routes'
// lowercase 64-character rule is a subset. No whitespace, never empty.
export const ORG_DEFAULT_TEMPLATE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/** The most ready browsers one org may be given per bucket (limits.org_overrides[org].browserWarmPoolSize),
 *  above browsers.warm_pool_size's own maximum: an org that creates 50 at once needs 26 or more for its
 *  median create to be a claim. */
export const BROWSER_WARM_POOL_ORG_SIZE_MAX = 64;

/** A browsers.prefer_hosts list (also limits.org_overrides[org].browserPreferHosts): host ids, or
 *  `zone:<zone>` for every host registered in that zone. Null when valid, else why not. */
export const PREFER_HOSTS_MAX = 32;
const PREFER_HOST_ENTRY = /^(?:zone:[a-z0-9][a-z0-9._-]{0,63}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
export function preferHostsError(v: unknown): string | null {
  if (!Array.isArray(v)) return `must be an array of host ids or zone:<zone> entries, got ${j(v)}`;
  if (v.length > PREFER_HOSTS_MAX) return `may list at most ${PREFER_HOSTS_MAX} entries, got ${v.length}`;
  const bad = v.find((e) => typeof e !== 'string' || !PREFER_HOST_ENTRY.test(e));
  return bad === undefined ? null : `entries are host ids or zone:<zone>, got ${j(bad)}`;
}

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
      if (ORG_BOOL_FIELDS.has(field)) {
        if (typeof raw !== 'boolean') return `${at}.${field} must be a boolean, got ${j(raw)}`;
        continue;
      }
      if (field === 'volStoredBudget') {
        const bad = volStoredBudgetError(raw);
        if (bad) return `${at}.volStoredBudget ${bad}`;
        continue;
      }
      if (field === 'spawnBurstQueue') {
        // One org's create burst waits for spawn slots with burst room (orgSpawnBurstQueue).
        if (typeof raw !== 'boolean') return `${at}.spawnBurstQueue must be a boolean, got ${j(raw)}`;
        continue;
      }
      if (ORG_DISK_LIMIT_FIELDS.has(field) || ORG_NET_LIMIT_FIELDS.has(field)) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
          return `${at}.${field} must be a non-negative whole number, got ${j(raw)}`;
        }
        continue;
      }
      if (field === 'browserVcpu') {
        // A whole number; anything but 4 reads as the default 2 (browserVcpuFor). The admin PATCH
        // takes 2 or 4 only.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return `${at}.browserVcpu must be a whole number of vCPUs, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserPreferHosts') {
        const bad = preferHostsError(raw);
        if (bad) return `${at}.browserPreferHosts ${bad}`;
        continue;
      }
      if (field === 'sandboxPreferHosts') {
        const bad = preferHostsError(raw);
        if (bad) return `${at}.sandboxPreferHosts ${bad}`;
        continue;
      }
      if (field === 'sandboxBurstVcpus') {
        // A whole number; one outside [SANDBOX_BURST_VCPUS_MIN, SANDBOX_BURST_VCPUS_MAX] is stored but read
        // as off (sandboxBurstVcpusFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.sandboxBurstVcpus must be a whole number of vCPUs, got ${j(raw)}`;
        continue;
      }
      if (field === 'sandboxBurstRamMb') {
        // A whole number; one outside [SANDBOX_BURST_RAM_MB_MIN, SANDBOX_BURST_RAM_MB_MAX] is stored but read
        // as off (sandboxBurstRamMbFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.sandboxBurstRamMb must be a whole number of MiB, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserBurstVcpus') {
        // A whole number; one outside [BROWSER_BURST_VCPUS_MIN, SANDBOX_BURST_VCPUS_MAX] is stored but read
        // as off (browserBurstVcpusFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.browserBurstVcpus must be a whole number of vCPUs, got ${j(raw)}`;
        continue;
      }
      if (field === 'sandboxPreferHostsMinCpu') {
        // A whole number; one under SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR is stored but read as the floor
        // (sandboxPreferHostsFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.sandboxPreferHostsMinCpu must be a whole number of vCPUs, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserRegion') {
        // A public region's name ("us-east"); whether the org may use it is read at the create
        // (orgMayUseRegion), so a grant taken away later turns the default off instead of failing creates.
        if (typeof raw !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(raw)) return `${at}.browserRegion must be a region name like "us-east", got ${j(raw)}`;
        continue;
      }
      if (field === 'sandboxWarmPoolWindows') {
        // Only its shape here: a window a newer build added a field to must not invalidate the whole map after a
        // rollback. sandboxPool.ts poolWindows drops a window it cannot read; the admin PATCH refuses one.
        if (!Array.isArray(raw)) return `${at}.sandboxWarmPoolWindows must be an array, got ${j(raw)}`;
        continue;
      }
      if (field === 'sandboxWarmPool') {
        // A whole number; one above SANDBOX_POOL_SIZE_MAX is stored but read as that (sandboxPool.ts). The admin PATCH refuses it.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.sandboxWarmPool must be a non-negative whole number, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserWarmPoolSize') {
        // A whole number; one above BROWSER_WARM_POOL_ORG_SIZE_MAX is stored but read as that
        // (browserWarmPoolSizeFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.browserWarmPoolSize must be a non-negative whole number, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserWarmPoolFallbackFloor') {
        // A whole number; one above BROWSER_WARM_POOL_ORG_SIZE_MAX is stored but read as that
        // (browserWarmPoolFallbackFloorFor). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.browserWarmPoolFallbackFloor must be a non-negative whole number, got ${j(raw)}`;
        continue;
      }
      if (field === 'browserWarmPoolSizes') {
        // Bucket name to a whole number; one above BROWSER_WARM_POOL_ORG_SIZE_MAX is stored but read as
        // that. Its names' shape only on the admin PATCH: a bucket a newer control plane knows must not
        // invalidate the whole map here.
        const bad = warmPoolSizesError(raw, Number.MAX_SAFE_INTEGER, false);
        if (bad) return `${at}.browserWarmPoolSizes ${bad}`;
        continue;
      }
      if (field === 'ramOvercommit') {
        // A number; one outside [1, ORG_RAM_OVERCOMMIT_MAX] is stored but read as 1
        // (orgRamOvercommit). The admin PATCH refuses it outright.
        if (typeof raw !== 'number' || !Number.isFinite(raw)) return `${at}.ramOvercommit must be a number, got ${j(raw)}`;
        continue;
      }
      if (field === 'hotPause') {
        // Whole seconds; one above HOT_PAUSE_MAX_S is stored but read as that, 0 as off
        // (hotPauseSecondsFor). The admin PATCH refuses both outright.
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return `${at}.hotPause must be a whole number of seconds, got ${j(raw)}`;
        continue;
      }
      if (field === 'residentialProvider') {
        // A provider name (residentialProxy.ts PROVIDERS). Its shape only: a name
        // a newer control plane knows must not invalidate the whole map here.
        if (typeof raw !== 'string' || !RESIDENTIAL_PROVIDER_NAME.test(raw)) {
          return `${at}.residentialProvider must be a provider name such as "brightdata", got ${j(raw)}`;
        }
        continue;
      }
      if (field === 'defaultTemplate') {
        // A template name (orgDefaultTemplate). Its shape only: whether a
        // template of that name exists is judged at each create, which falls
        // back to the environment's default when none is visible to the org.
        if (typeof raw !== 'string' || !ORG_DEFAULT_TEMPLATE_NAME.test(raw)) {
          return `${at}.defaultTemplate must be a template name (1-128 characters of A-Z a-z 0-9 . _ -, no spaces), got ${j(raw)}`;
        }
        continue;
      }
      if (field === 'inferenceModels') {
        if (!Array.isArray(raw) || !raw.every((m) => typeof m === 'string' && INFERENCE_MODEL_ID.test(m))) {
          return `${at}.inferenceModels must be an array of model ids, got ${j(raw)}`;
        }
        continue;
      }
      const bad = checkLimitField(at, field, raw);
      if (bad) return bad;
    }
  }
  return null;
}

/**
 * overcommit.ram_alloc_ratio_by_pool — a RAM allocation ratio per DEDICATED host
 * pool ({"fast": 2.5}). A pool with an entry has its hosts' allocatable RAM for
 * new placement computed as ram_total_mb × that ratio instead of the global
 * overcommit.ram_alloc_ratio; every pool without one keeps the global.
 *
 * Why the bounds differ from the global key (max 1.5): a dedicated pool runs one
 * known workload. CI runner VMs promise a large guest RAM and touch little of it,
 * so the accounting ceiling is far more pessimistic there than on the shared
 * fleet. The measured refuse (overcommit.host_ram_refuse_pct, applied to every
 * host) is what keeps a higher ratio safe: past it, placement stops whatever the
 * ratio says. 'general' is refused as a key on purpose — the shared fleet has one
 * knob, overcommit.ram_alloc_ratio, and a second one would only drift from it.
 */
export const POOL_RAM_RATIO_MIN = 0.5;
export const POOL_RAM_RATIO_MAX = 4.0;
/**
 * runners.caches: which of the runner image's caches beside actions/cache a
 * runner VM uses (runners/caches.ts cacheSwitches, run-job.sh reads them on
 * stdin). Each has its own `on`, the operator's kill switch; repositories are
 * named by GitHub's repository id, owners by GitHub's account id.
 */
export type RunnerCacheMode = 'safe' | 'local' | 'all';
export type RunnerCaches = {
  /** Git warm cache: listed repositories (or owners), busy ones when autoMinJobs > 0, else (no list, no auto) every repository. */
  git: { on: boolean; repos: number[]; owners: number[]; autoMinJobs: number };
  /** Action archive cache, for every repository. */
  actions: { on: boolean };
  /** Release asset cache (Electron mirrors), and with `redirect` JavaScript actions' release downloads too. */
  releases: { on: boolean; redirect: boolean };
  /** ESLint result cache: only the listed repositories (or owners), each with its mode; an exact repository wins over its owner. */
  eslint: { on: boolean; repos: Record<string, RunnerCacheMode>; owners: Record<string, RunnerCacheMode> };
  /** The Docker Hub mirror runner templates were built with (PT_DOCKER_MIRROR), kept in the VM; empty: taken out. */
  dockerMirror: string;
  /**
   * dockerMirror on every template, not only those built with one: a template without a
   * daemon.json or a BuildKit configuration for buildx's builders gets it written, and a plain
   * http:// mirror is listed as such. Off: the mirror is only kept where the template has the file.
   */
  dockerMirrorAll: boolean;
  /**
   * The host's apt proxy (infra/scripts/install-apt-proxy.sh, http://10.42.0.1:3142): the VM's
   * apt fetches the stock Ubuntu and Debian http:// archives through it while it answers, and
   * directly when it does not; every other source (https://, or another host) goes directly.
   * Empty: off.
   */
  aptProxy: string;
  /**
   * Warm templates (runners/images/warm.ts): per repository id, the image keys it gets a warm
   * template for (its pnpm store and listed Docker images baked in); `branches` builds a
   * repository from that branch instead of its default one; the store plus images may not
   * exceed maxGb (also what its VMs' disk grows by); at most one build per minHours.
   */
  warm: { on: boolean; repos: Record<string, string[]>; branches: Record<string, string>; maxGb: number; minHours: number };
};
export const RUNNER_CACHES_DEFAULT: RunnerCaches = {
  git: { on: false, repos: [], owners: [], autoMinJobs: 0 },
  actions: { on: false },
  releases: { on: false, redirect: false },
  eslint: { on: false, repos: {}, owners: {} },
  dockerMirror: '',
  dockerMirrorAll: false,
  aptProxy: '',
  warm: { on: false, repos: {}, branches: {}, maxGb: 8, minHours: 6 },
};
const RUNNER_CACHE_MODES = new Set(['safe', 'local', 'all']);
const GH_ID = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
export function validateRunnerCaches(v: unknown): string | null {
  const obj = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (!obj(v)) return `must be an OBJECT {git, actions, releases, eslint, dockerMirror, dockerMirrorAll, aptProxy}, got ${j(v)}`;
  const allowed: Record<string, string[]> = { git: ['on', 'repos', 'owners', 'autoMinJobs'], actions: ['on'], releases: ['on', 'redirect'], eslint: ['on', 'repos', 'owners'], warm: ['on', 'repos', 'branches', 'maxGb', 'minHours'] };
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'dockerMirror') {
      // run-job.sh keeps a value of [A-Za-z0-9:/._-]{0,200} only.
      if (typeof val !== 'string' || (val !== '' && !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._/-]*)?$/.test(val)) || val.length > 200) {
        return `dockerMirror must be "" or an http(s) URL of at most 200 characters of [A-Za-z0-9:/._-], got ${j(val)}`;
      }
      continue;
    }
    if (k === 'dockerMirrorAll') {
      if (typeof val !== 'boolean') return `dockerMirrorAll must be a boolean, got ${j(val)}`;
      continue;
    }
    if (k === 'aptProxy') {
      // run-job.sh keeps an http://host:port value of at most 100 characters only (apt proxies are plain http).
      if (typeof val !== 'string' || (val !== '' && !/^http:\/\/[A-Za-z0-9.-]{1,80}:\d{1,5}\/?$/.test(val))) {
        return `aptProxy must be "" or http://<host>:<port>, got ${j(val)}`;
      }
      continue;
    }
    if (!allowed[k]) return `unknown key ${JSON.stringify(k)}: one of git, actions, releases, eslint, warm, dockerMirror, dockerMirrorAll, aptProxy`;
    if (!obj(val)) return `${k} must be an OBJECT, got ${j(val)}`;
    for (const [f, x] of Object.entries(val as Record<string, unknown>)) {
      const at = `${k}.${f}`;
      if (!allowed[k]!.includes(f)) return `unknown key ${at}: ${k} takes ${allowed[k]!.join(', ')}`;
      if ((f === 'on' || f === 'redirect') && typeof x !== 'boolean') return `${at} must be a boolean, got ${j(x)}`;
      if (f === 'autoMinJobs' && !(typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100000)) return `${at} must be an integer 0-100000 (0: off), got ${j(x)}`;
      if (k === 'git' && (f === 'repos' || f === 'owners')) {
        if (!Array.isArray(x) || x.length > 10000 || !x.every(GH_ID)) return `${at} must be an ARRAY of GitHub ids (positive integers), got ${j(x)}`;
      }
      if (k === 'eslint' && (f === 'repos' || f === 'owners')) {
        if (!obj(x)) return `${at} must be an OBJECT {"<GitHub id>": "safe" | "local" | "all"}, got ${j(x)}`;
        for (const [id, mode] of Object.entries(x as Record<string, unknown>)) {
          if (!/^[1-9][0-9]{0,15}$/.test(id)) return `${at}: key ${JSON.stringify(id)} must be a GitHub id`;
          if (typeof mode !== 'string' || !RUNNER_CACHE_MODES.has(mode)) return `${at}[${id}] must be "safe", "local" or "all", got ${j(mode)}`;
        }
      }
      if (k === 'warm' && (f === 'repos' || f === 'branches')) {
        if (!obj(x)) return `${at} must be an OBJECT keyed by GitHub repository id, got ${j(x)}`;
        for (const [id, val2] of Object.entries(x as Record<string, unknown>)) {
          if (!/^[1-9][0-9]{0,15}$/.test(id)) return `${at}: key ${JSON.stringify(id)} must be a GitHub id`;
          if (f === 'repos' && !(Array.isArray(val2) && val2.length <= 4 && val2.every((i) => typeof i === 'string' && /^[0-9]{4}$/.test(i)))) {
            return `${at}[${id}] must be an ARRAY of image keys such as "2404", got ${j(val2)}`;
          }
          if (f === 'branches' && !(typeof val2 === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(val2) && !val2.includes('..') && !val2.endsWith('/') && !val2.endsWith('.lock'))) {
            return `${at}[${id}] must be a branch name, got ${j(val2)}`;
          }
        }
      }
      if (k === 'warm' && f === 'maxGb' && !(typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 64)) return `${at} must be an integer 1-64, got ${j(x)}`;
      if (k === 'warm' && f === 'minHours' && !(typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 168)) return `${at} must be a number of hours 0-168, got ${j(x)}`;
    }
  }
  return null;
}

/**
 * runners.warm_pool: runner VMs started ahead of demand (runners/warmPool.ts).
 * Per org, per label, how many ready runners to keep waiting for a job, in
 * each of the org's pools (runner scope and label) that ran a job of the
 * label in the last `activeMinutes`. A warm VM is an ordinary runner VM,
 * registered and idle: GitHub hands it the next job at once. It is billed to
 * the org like any idle runner VM, so the list is per org. `idleMinutes` is how
 * long one waits before it is replaced; a refill starts only while the pool's
 * hosts keep `reserveSlots` slots of the label's size free beyond it.
 */
export type RunnerWarmPool = { on: boolean; orgs: Record<string, Record<string, number>>; activeMinutes: number; idleMinutes: number; reserveSlots: number };
export const RUNNER_WARM_POOL_DEFAULT: RunnerWarmPool = { on: false, orgs: {}, activeMinutes: 60, idleMinutes: 30, reserveSlots: 1 };
/** The most warm VMs one (org, label) may ask for: the org's runner cap still bounds them all. */
export const RUNNER_WARM_MAX = 20;
export function validateRunnerWarmPool(v: unknown): string | null {
  const obj = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (!obj(v)) return `must be an OBJECT {on, orgs, activeMinutes, idleMinutes, reserveSlots}, got ${j(v)}`;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'on') { if (typeof x !== 'boolean') return `on must be a boolean, got ${j(x)}`; continue; }
    if (k === 'activeMinutes' || k === 'idleMinutes') {
      if (!(typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 1440)) return `${k} must be an integer 1-1440, got ${j(x)}`;
      continue;
    }
    if (k === 'reserveSlots') {
      if (!(typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 1000)) return `reserveSlots must be an integer 0-1000, got ${j(x)}`;
      continue;
    }
    if (k !== 'orgs') return `unknown key ${JSON.stringify(k)}: one of on, orgs, activeMinutes, idleMinutes, reserveSlots`;
    if (!obj(x)) return `orgs must be an OBJECT {"<org id>": {"<label>": count}}, got ${j(x)}`;
    for (const [org, labels] of Object.entries(x as Record<string, unknown>)) {
      if (!/^org_[A-Za-z0-9_-]{1,80}$/.test(org)) return `orgs: key ${JSON.stringify(org)} must be an org id`;
      if (!obj(labels)) return `orgs[${org}] must be an OBJECT {"<label>": count}, got ${j(labels)}`;
      for (const [label, n] of Object.entries(labels as Record<string, unknown>)) {
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(label)) return `orgs[${org}]: key ${JSON.stringify(label)} must be a runner label`;
        if (!(typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= RUNNER_WARM_MAX)) return `orgs[${org}][${label}] must be an integer 0-${RUNNER_WARM_MAX}, got ${j(n)}`;
      }
    }
  }
  return null;
}

/** Max templates in templates.page_cache_warm, and the longest warm command. */
export const PAGE_CACHE_WARM_MAX_TEMPLATES = 32;
export const PAGE_CACHE_WARM_MAX_CMD = 512;

/** templates.page_cache_warm: an object of template id to a non-empty shell command. */
export function validatePageCacheWarm(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return `must be an OBJECT keyed by template name, got ${j(v)}`;
  }
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > PAGE_CACHE_WARM_MAX_TEMPLATES) return `at most ${PAGE_CACHE_WARM_MAX_TEMPLATES} templates, got ${entries.length}`;
  for (const [id, cmd] of entries) {
    const at = `page_cache_warm[${JSON.stringify(id)}]`;
    if (!/^tpl_[A-Za-z0-9_-]{1,64}$/.test(id)) return `${at}: a key is a template id (tpl_…)`;
    if (typeof cmd !== 'string' || !cmd.trim()) return `${at} must be a non-empty shell command, got ${j(cmd)}`;
    if (cmd.length > PAGE_CACHE_WARM_MAX_CMD) return `${at}: at most ${PAGE_CACHE_WARM_MAX_CMD} characters`;
  }
  return null;
}

export function validatePoolRamRatios(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return `must be an OBJECT keyed by pool name, got ${j(v)}`;
  }
  for (const [pool, ratio] of Object.entries(v as Record<string, unknown>)) {
    const at = `ram_alloc_ratio_by_pool[${JSON.stringify(pool)}]`;
    if (pool === 'general') return `${at}: the general fleet uses overcommit.ram_alloc_ratio; it cannot be overridden here`;
    // Same rule as hostPools.ts POOL_NAME_RE (not imported: config.ts sits under
    // everything, and a pool name the scheduler can never match is a typo).
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(pool)) return `${at}: a pool name is 1-32 of [a-z0-9-], starting with a letter or digit`;
    if (!isFinNum(ratio)) return `${at} must be a finite number, got ${j(ratio)}`;
    if (ratio < POOL_RAM_RATIO_MIN || ratio > POOL_RAM_RATIO_MAX) {
      return `${at} must be in [${POOL_RAM_RATIO_MIN}, ${POOL_RAM_RATIO_MAX}], got ${ratio}`;
    }
  }
  return null;
}

// inference.prototype_models: private models served by one of our own GPU boxes, registered live here instead of
// in code (inferenceModels.ts prototypes), so a model can be tried without a deploy. No secret lives in this
// value: every prototype box authenticates with the secret key inference.prototype_key.
const PROTO_FIELDS = new Set(['id', 'name', 'url', 'model', 'capacity', 'contextLength', 'maxOutputTokens', 'price', 'cost', 'fallback', 'vision']);
const PROTO_MAX = 20;
const PROTO_PRICE_MAX = 1000; // USD per 1M tokens: well above any model's list price, so a typo in µ$ is caught
function protoPriceError(at: string, v: unknown, required: boolean): string | null {
  if (v === undefined && !required) return null;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return `${at} must be {"input", "cachedInput", "output"} in USD per 1M tokens, got ${j(v)}`;
  for (const k of Object.keys(v as object)) if (!['input', 'cachedInput', 'output'].includes(k)) return `${at}.${k} is not a price field (input, cachedInput, output)`;
  for (const k of ['input', 'cachedInput', 'output']) {
    const x = (v as Record<string, unknown>)[k];
    if (x === undefined && !required) continue;
    if (!isFinNum(x) || x < 0 || x > PROTO_PRICE_MAX) return `${at}.${k} must be USD per 1M tokens in [0, ${PROTO_PRICE_MAX}], got ${j(x)}`;
  }
  return null;
}
export function validatePrototypeModels(v: unknown): string | null {
  if (!Array.isArray(v)) return `must be an ARRAY of prototype models, got ${j(v)}`;
  if (v.length > PROTO_MAX) return `holds at most ${PROTO_MAX} prototype models, got ${v.length}`;
  const seen = new Set<string>();
  for (const [i, m] of v.entries()) {
    const at = `prototype_models[${i}]`;
    if (m === null || typeof m !== 'object' || Array.isArray(m)) return `${at} must be an object, got ${j(m)}`;
    const o = m as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!PROTO_FIELDS.has(k)) return `${at}.${k} is not a prototype model field (${[...PROTO_FIELDS].join(', ')})`;
    if (typeof o.id !== 'string' || !INFERENCE_MODEL_ID.test(o.id)) return `${at}.id must be a model id (1-64 of [a-z0-9.-], starting with a letter or digit), got ${j(o.id)}`;
    if (seen.has(o.id)) return `${at}.id ${j(o.id)} is listed twice`;
    seen.add(o.id);
    if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 100) return `${at}.name must be a non-empty string of at most 100 characters, got ${j(o.name)}`;
    // https, or plain http to a loopback address only (a box behind a local tunnel): a bearer never crosses a network in clear.
    if (typeof o.url !== 'string' || !/^(https:\/\/[^\s/?#]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)(\/[^\s?#]*)?$/.test(o.url)) {
      return `${at}.url must be the https:// base of the box's OpenAI-compatible API (the part before /chat/completions; http only to 127.0.0.1 or localhost), got ${j(o.url)}`;
    }
    if (typeof o.model !== 'string' || !o.model.trim() || o.model.length > 200) return `${at}.model must be the model id the box serves, got ${j(o.model)}`;
    if (!Number.isInteger(o.capacity) || (o.capacity as number) < 1 || (o.capacity as number) > 1024) return `${at}.capacity must be an integer in [1, 1024] (concurrent requests per control-plane node), got ${j(o.capacity)}`;
    if (!Number.isInteger(o.contextLength) || (o.contextLength as number) < 1024 || (o.contextLength as number) > 2_000_000) return `${at}.contextLength must be an integer in [1024, 2000000], got ${j(o.contextLength)}`;
    if (!Number.isInteger(o.maxOutputTokens) || (o.maxOutputTokens as number) < 1 || (o.maxOutputTokens as number) > (o.contextLength as number)) return `${at}.maxOutputTokens must be an integer in [1, contextLength], got ${j(o.maxOutputTokens)}`;
    const pe = protoPriceError(`${at}.price`, o.price, true) ?? protoPriceError(`${at}.cost`, o.cost, false);
    if (pe) return pe;
    if (o.fallback !== undefined && (typeof o.fallback !== 'string' || !INFERENCE_MODEL_ID.test(o.fallback))) return `${at}.fallback must be the id of a model in code, got ${j(o.fallback)}`;
    if (o.vision !== undefined && typeof o.vision !== 'boolean') return `${at}.vision must be a boolean, got ${j(o.vision)}`;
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

// placement.unreported_guest_kernel. The same shape guestKernel.ts accepts from
// a host (KVER_RE there; not imported, because guestKernel.ts reads this module).
function validateGuestKernelSetting(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (s === '' || /^[0-9]+\.[0-9][0-9A-Za-z._+~-]{0,127}$/.test(s)) return null;
  return `must be empty or a kernel version like 6.8.0-88-generic, got ${JSON.stringify(v)}`;
}

import { resolveMeteringSource, type MeteringSource } from './openmeter/meteringSource';

const BILLING_MODES = ['off', 'shadow', 'live'] as const;
type BillingMode = typeof BILLING_MODES[number];
function validateBillingMode(v: unknown): string | null {
  return (BILLING_MODES as readonly string[]).includes(String(v))
    ? null
    : `must be one of ${BILLING_MODES.join(' | ')}, got ${JSON.stringify(v)}`;
}

/** vol.gc.platform_sweep: what the _platform block sweep (vol/platformSweep.ts) does. */
const PLATFORM_SWEEP_MODES = ['off', 'dry_run', 'on'] as const;
type PlatformSweepMode = typeof PLATFORM_SWEEP_MODES[number];
function validatePlatformSweepMode(v: unknown): string | null {
  return (PLATFORM_SWEEP_MODES as readonly string[]).includes(String(v))
    ? null
    : `must be one of ${PLATFORM_SWEEP_MODES.join(' | ')}, got ${JSON.stringify(v)}`;
}
/** vol.root_seed_policy: when root-volume seeds are built and retired (vol/rootVolume.ts). */
const ROOT_SEED_POLICIES = ['eager', 'lazy'] as const;
type RootSeedPolicy = typeof ROOT_SEED_POLICIES[number];
function validateRootSeedPolicy(v: unknown): string | null {
  return (ROOT_SEED_POLICIES as readonly string[]).includes(String(v))
    ? null
    : `must be one of ${ROOT_SEED_POLICIES.join(' | ')}, got ${JSON.stringify(v)}`;
}

const BILLING_WRITE_MODES = ['disabled', 'events', 'dual', 'accumulators'] as const;
function validateBillingWriteMode(v: unknown): string | null {
  return (BILLING_WRITE_MODES as readonly string[]).includes(String(v))
    ? null
    : `must be one of ${BILLING_WRITE_MODES.join(' | ')}, got ${JSON.stringify(v)}`;
}

// ── BILLING POLICY: values the code owns, not the operator ─────────────────
//
// Billing used to be ~50 runtime keys. Every one of them was a way for prod to
// drift from what the code and the website say: metered prices diverged from
// the published ones, a volume price "reset to default" re-priced volumes at $0,
// and the auto top-up cap fell back to 500 in code against 2000 in the registry.
//
// The operator surface is now three knobs (billing.mode, flags.tier_auto_upgrade,
// billing.trial_credit_usd) plus the egress, template build and snapshot prices
// in REGISTRY, which an operator sets at runtime. Everything below is a constant: it ships with a
// deploy, it is the same on every process, and a stored app_config row for one
// of these keys is ignored (loadConfig skips keys that are not in REGISTRY).
//
// Readers keep calling cfgNumber/cfgBool/cfgJson with the same K.* keys, so no
// money path changed shape — effective() answers from this table instead of the
// cache. A function value is DERIVED from the live mode on every read.
//
// Prices are ONE THIRD UNDER the AI-sandbox market reference ($0.0504/vCPU-hr =
// 14 µ$/s, $0.0162/GiB-hr = 4.5 µ$/s, $0.000108/GiB-hr = 108 µ$/GB-h), rounded to
// whole µ$ because every emit path rounds:
//   cpu 9 µ$/vCPU-s    = $0.0324/vCPU-hr
//   ram 3 µ$/GiB-s     = $0.0108/GiB-hr
//   storage 72 µ$/GB-h = $0.0526/GB-month
// apps/web quotes these same numbers (economics.tsx, faq.tsx, page.tsx JSON-LD,
// layout.tsx, ptxp/_public/content.ts) and docs/billing.md lists every rate,
// REGISTRY's egress/build/snapshot defaults and the projected volume price
// included; config.policy.test.ts fails the build if any of them disagrees with
// the code. A price change is a
// deploy: settlement reads the price at settle time, an open segment closes on a
// price change, and rows already written keep the price stamped on them.
//
// Requests are metered at 0: a cell runtime request is free until priced here.
type PolicyValue = number | boolean | string | object;
const BILLING_POLICY: Record<string, PolicyValue | (() => PolicyValue)> = {
  'pricing.cpu_second_micros': 9,
  'pricing.ram_gib_second_micros': 3,
  'pricing.storage_gb_hour_micros': 72,
  // An ARCHIVED sandbox's disk, per logical GB-hour (disk_gb, not the bytes the
  // archive actually holds). Half the stopped rate ($0.026/GB-month): its rootfs
  // has left host NVMe for object storage, and archiving, which mostly happens
  // on the auto-archive timer, must lower a customer's bill, never raise it.
  'pricing.archived_storage_gb_hour_micros': 36,
  'pricing.requests_micros': 0,
  // GPUs, per GPU-HOUR, on top of the sandbox's vCPU, RAM and disk. By model
  // name (gpuModels.ts), or by PCI id for one board of a name; `default` is for
  // a model not listed and for a host that does not say. 0 = not priced: the
  // GPU-seconds are recorded and cost nothing. All 0 until the rates are set.
  //
  // TO CHANGE A PRICE, append a whole table with a later `from` (UTC); never edit
  // or remove one. Time is charged at the table in force when it was used, so an
  // unsettled interval is split at `from`. Set it after the deploy is live on
  // every control plane: what an older one settled past it keeps the old price.
  //
  // MINIMUM VERSION. Once any price here has been above 0, no control plane may
  // run code older than the one that introduced `from`. Older code reads a GPU
  // row without its hour divisor ($10,800 for $3) and leaves the GPU part out
  // of priced segments. Pricing is rolled back by appending a table of zeros,
  // never by going back past that version (docs/billing-rollout-internal.md).
  'pricing.gpu_hour_micros': checkedGpuPrices([
    { from: '2026-01-01T00:00:00Z', default: 0,
      t4: 0, a10: 0, a40: 0, a100: 0, 'a100-80gb': 0, h100: 0, h200: 0, l4: 0, l40: 0, l40s: 0,
      'rtx-3090': 0, 'rtx-4090': 0, 'rtx-5090': 0, 'rtx-a6000': 0, 'rtx-6000-ada': 0, 'rtx-pro-4500': 0, 'rtx-pro-6000': 0 },
  ]),
  // LLM inference, per token (input and output priced separately, as providers
  // do). 0 = free until priced, exactly like requests. At 0 the billing_events
  // rows the proxy writes are recorded but financially inert; a non-zero price
  // accrues and debits through the settlement outbox (api/inference.ts).
  'pricing.input_tokens_micros': 0,
  'pricing.output_tokens_micros': 0,
  // Finance panel model only; never billed.
  'pricing.competitor_reference': { cpu_second_micros: 14, ram_gib_second_micros: 4.5, storage_gb_hour_micros: 108 },
  'pricing.platinum_target_factor': 0.67,
  'pricing.infra_cost_per_host_hour_usd': 1.0,
  // The only legal value while the external export is observe-only.
  'billing.metering_source': 'native',
  // Settlement mechanics. See billing.ts settlementChunks and billingMeter.ts.
  'billing.settle_orgs_per_tx': 16,
  'billing.settle_lock_timeout_ms': 2000,
  'billing.max_arrears_secs': 86400,
  'billing.spend_limit_stale_policy': 'open',
  // Enforcement. Grace is customer-facing (GET /v1/billing/account).
  'billing.negative_grace_minutes': 60,
  'billing.low_balance_warn_usd': 5,
  // Purchases.
  'billing.credit_packs': [
    { id: 'starter', usd: 10 },
    { id: 'pro',     usd: 50 },
    { id: 'scale',   usd: 200 },
  ],
  'billing.custom_amount': { enabled: true, min_usd: 5, max_usd: 1000 },
  'billing.order_ttl_hours': 72,
  'flags.purchase_invoices': true,
  'flags.topup_invoices': false,
  // Monthly usage statements (usageInvoices.ts): after a month closes, one $0
  // Stripe invoice per org listing what its credit balance was charged for.
  // Off by default; limits.org_overrides[org].usageInvoices turns one org on
  // (or off while this is on).
  'flags.usage_invoices': false,
  // Auto top-up rails. The daily cap stays >= the max amount, or an org that
  // configures the max can never top up at all.
  'billing.auto_topup_min_amount_usd': 5,
  'billing.auto_topup_max_amount_usd': 2000,
  'billing.auto_topup_daily_cap_usd': 2000,
  'billing.auto_topup_max_attempts_per_day': 6,
  'billing.auto_topup_min_gap_usd': 10,
  'billing.auto_topup_cooldown_minutes': 15,
  // Money moves only while billing is live: no card is charged and no promo
  // credit is redeemable for usage nobody is charged for.
  'flags.auto_topup': () => billingMode() === 'live',
  'flags.promotions': () => billingMode() === 'live',
  // Automatic tiers. flags.tier_auto_upgrade is the switch; these are the rules.
  // Reclaim stays on: off is the pay-then-refund-and-keep-the-tier hole.
  'billing.tier_upgrade_mode': 'enforce',
  'billing.tier_reclaim': true,
  'billing.tier_ladder': [
    { tier: 'free', rank: 0, requires: {} },
    // A free org is one that never deposited: a verified email alone is not a
    // tier, or every promo claimer (verified by rule) sits on 10 vCPU instead of
    // 4. $5 is the smallest deposit there is (billing.custom_amount.min_usd).
    // Every paid rung needs a verified email and real cash, nothing else. A saved
    // card was a t2 condition until 2026-12-10 and is gone: billing is prepaid, so
    // a card on file protects nothing (we never charge it off-session except for an
    // auto top-up the customer turned on), and a one-off Checkout purchase does not
    // save the card, so paying customers sat on t1 without knowing why. The paid
    // $25 already proves a working card. From t2 up each rung doubles the pool
    // (limits.tiers).
    { tier: 't1',   rank: 1, requires: { emailVerified: true, cashPaidCents: 500,    window: 'cumulative' } },
    { tier: 't2',   rank: 2, requires: { emailVerified: true, cashPaidCents: 2500,   window: 'cumulative' } },
    { tier: 't3',   rank: 3, requires: { emailVerified: true, cashPaidCents: 10000,  window: 'cumulative' } },
    { tier: 't4',   rank: 4, requires: { emailVerified: true, cashPaidCents: 50000,  window: 'cumulative' } },
    { tier: 't5',   rank: 5, requires: { emailVerified: true, cashPaidCents: 200000, window: 'rolling30d' } },
  ],
  'billing.grant_email_verified_usd': 0,
  'billing.grant_card_linked_usd': 0,
};

/**
 * Rows the billing mode PROJECTS, beyond the two it switches.
 *
 * These stay rows (not BILLING_POLICY constants) because something other than
 * this process's cache reads them: the volume-billing trigger snapshots them
 * into volume_billing_config_epochs (migration 0108), the enrolment SQL reads
 * flags.bill_volumes from that snapshot, and the accumulators readiness gate and
 * alert-cron read flags.bill_storage straight from app_config. Metering on means
 * everything the code can meter is metered: compute, disk (running and stopped),
 * volumes and volume snapshots.
 */
const PROJECTED_POLICY: Record<string, PolicyValue> = {
  'flags.bill_storage': true,
  'flags.bill_volumes': true,
  'billing.enforce_org_allowlist': [],
  'billing.volume_gib_hour_micros': 82,
  'billing.volume_snapshot_gib_hour_micros': 55,
};

/** The value this build projects for a PROJECTED_POLICY key (undefined for any
 *  other key). Read-only; config.policy.test.ts pins published prices to it. */
export function projectedPolicyValue(key: string): PolicyValue | undefined {
  return Object.prototype.hasOwnProperty.call(PROJECTED_POLICY, key) ? PROJECTED_POLICY[key] : undefined;
}

/**
 * Bumped whenever PROJECTED_POLICY changes. A build only re-projects when its
 * version is >= the stored one, so an older colour restarting during a
 * blue-green overlap can never put its stale prices back.
 */
export const BILLING_POLICY_VERSION = 1;

/** A positive integer from the environment, else `d`. An org pool default of 0 would read as no cap. */
function positiveIntEnv(name: string, d: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? n : d;
}

/** The cloud-browser compat flags' default: on for the Dev lane (PT_SENTRY_ENV, which env.sh pins
 *  per profile to dev|staging|production), off for every other lane and for a local run. */
const COMPAT_BROWSERS_DEFAULT = (process.env.PT_SENTRY_ENV ?? '').trim().toLowerCase() === 'dev';

export const REGISTRY: Record<string, CfgDef> = {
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
  // The VM slice's own line, and why the host line above is not enough. pt-vms.slice
  // (infra/systemd/pt-vms.slice) caps the WORKLOAD at MemoryHigh=80% / MemoryMax=90% of
  // the host. Guest RAM is a shared memfd (Shmem): nothing in it is reclaimable, so once
  // the slice's anon+shmem reaches MemoryHigh every tenant on the host stalls in reclaim
  // (giga load.memory_pressure, 2026-10-17: every exec 504/409). host_ram_refuse_pct
  // measures the HOST, which also carries the 8 GiB hugetlb reservation, host services
  // and kernel memory, so on a 386 GB prod host it refuses only at ~327 GB of guest RAM
  // while MemoryHigh bites at 309 GB: the CP kept admitting placements into a host
  // whose tenants were already throttled. This compares the slice with its own limit:
  // vm_slice_mem_pct = (anon + shmem) / memory.high x 100, reported by the host-agent
  // (absent where the slice has no MemoryHigh, and then FAIL-OPEN like mem_used_pct).
  'overcommit.vm_slice_refuse_pct': { type: 'number', default: 95, min: 1, max: 1000, category: 'overcommit', description: 'Refuse new placement on a host whose VM slice (pt-vms.slice) holds this % of its MemoryHigh in non-reclaimable memory (guest Shmem + anon). Past MemoryHigh every tenant on the host stalls in reclaim. Fail-open when the host does not report it.' },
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
  // Per-pool override of the line above, for DEDICATED pools only (see
  // validatePoolRamRatios). {} (the default) = every host uses the global ratio,
  // byte-for-byte today's placement SQL (scheduler.ts ramAllocRatioSql).
  'inference.prototype_models': { type: 'json', default: [], validate: validatePrototypeModels, category: 'inference', description: 'Private inference models served by one of our own GPU boxes, registered live instead of in code (inferenceModels.ts INFERENCE_MODELS), so a model can be tried without a deploy. Each entry: {"id", "name", "url" (https base of the box\'s OpenAI-compatible API), "model" (the id the box serves), "capacity" (concurrent requests per control-plane node), "contextLength", "maxOutputTokens", "price" ({"input","cachedInput","output"} USD per 1M, what the org is billed), optional "cost" (what it costs us), "fallback" (a code model whose vendor chain takes the overflow) and "vision"}. Always private: an org sees or calls one only once granted it (org_overrides inferenceModels). An id that a code model already has is ignored. The box authenticates with inference.prototype_key; no secret belongs in this value.' },
  'inference.prototype_key': { type: 'string', secret: true, default: process.env.PT_INFERENCE_PROTO_KEY ?? '', validate: (v) => (v === '' || (typeof v === 'string' && /^[\x21-\x7e]{32,512}$/.test(v)) ? null : 'must be empty or 32-512 printable characters with no spaces (a bearer token)'), category: 'inference', description: 'The bearer every prototype box (inference.prototype_models) requires, e.g. vLLM --api-key. One value for all prototype boxes; never sent to any other upstream. Empty: prototype requests carry no Authorization header. Defaults to PT_INFERENCE_PROTO_KEY.' },
  'overcommit.ram_alloc_ratio_by_pool': { type: 'json', default: {}, validate: validatePoolRamRatios, category: 'overcommit', description: 'RAM allocation ratio per dedicated host pool, e.g. {"fast": 2.5}: hosts in a listed pool are offered NEW sandboxes while ram_allocated_mb ≤ ram_total_mb × that ratio instead of overcommit.ram_alloc_ratio. Each value 0.5-4.0; "general" is not allowed (it uses overcommit.ram_alloc_ratio). Pools not listed use the global ratio. Meant for pools whose guests promise far more RAM than they touch (CI runners); host_ram_refuse_pct still refuses placement on any host whose MEASURED memory use is high, which is what makes a ratio above 1 safe.' },
  'overcommit.template_hot_hours': { type: 'number', default: 48, min: 1, max: 168, category: 'overcommit', description: 'How many hours a template keeps its CAS chunks pinned on every host after last use or build (also the warmer prefetch window). Lower = less idle-template chunk cache per host. A 72h window pinned multi-TB during the 2026-10-11 libremax ENOSPC (CI floods ~50-90 templates/day). The template rootfs is kept independently by the host, so unpinning chunks earlier only costs a cold-start S3 refetch for a template reused after both its rootfs and chunks are gone (measured: only 5 of 11,680 weekly creates used a template idle over 72h). Read per-call so an operator can retune it live like ram_alloc_ratio.' },
  // Full peer stop-snapshot replicas contain materialized rootfs + memory, not
  // only deduplicated chunks. Creation stays disabled by default until these
  // derived files have a lifecycle-safe byte ledger and automatic eviction.
  // S3 remains authoritative. The registry hard-fences this at zero until the
  // missing byte ledger, reservations and automatic reclamation are shipped.
  'stopsnap.local_ttl_min': { type: 'number', default: 60, min: 5, max: 1440, category: 'storage', description: 'Minutes a stopped sandbox keeps its pushed memory image on its host before the steady-state sweep drops it (POST /internal/hosts/:id/evictable-stop-snaps with steady: true). The host only lets this apply while its data disk is below 75%; above that it falls back to 15 min by itself, and at 85% the pressure path drops anything pushed and older than 5 min. 15 (the old constant) sent ~96% of starts through the S3 fetch; 60 keeps 91% of next-starts local at +195-245 GiB average per host (24 h replay, 2026-10-16). Lower it to shed disk in seconds, no host roll. Read per call.' },
  'storage.cas_sweep_shard_workers': { type: 'number', default: 1, min: 1, max: 32, category: 'storage', description: 'CAS chunk sweep (casGC.ts chunk pass): how many of the 256 two-hex key shards are listed and quarantined at once. Default 1 = the throughput the single sequential pass had; raise it deliberately, one step at a time. One sequential listing quarantined ~35 objects/s on prod 2026-11-05 against ~170/s of new orphans (308 M orphans, ~86 TB, had piled up). Each worker runs its own copy-then-batch-delete quarantine at storage.cas_quarantine_copy_concurrency, so the sweep issues up to workers x concurrency S3 requests at once against the bucket every host also uses: raise it in steps and watch for SlowDown in journalctl -u platinum-cas-gc and host upload latency. Read when the chunk pass starts.' },
  'storage.cas_trash_purge_min_age_days': { type: 'number', default: 7, min: 2, max: 30, category: 'storage', description: 'Days a chunk must sit in chunks-trash/ before the CAS sweep may purge it. The age floor is a margin, not the protection: a chunk any live manifest references is never purged at any age, and a writer never dedups against trash, so this only needs to outlast any upload or restore in flight. It is also what trash costs in steady state, one day of it per day of floor (prod 2026-11-05: ~6 TB of new garbage a day). Also caps the archive memory drop undo: its chunks are only sure to exist within this many days of the drop. Read at the start of each trash purge. Floor 2. IRREVERSIBLE once purged.' },
  'storage.vol_source_concurrency': { type: 'number', default: 4, min: 1, max: 32, category: 'storage', description: 'Connected buckets (vol/source): objects one sync run fetches and writes at once, and folders it looks up at once. Every byte of a run flows through the control plane, so this times RUNS_PER_PROCESS (2) is the transfers one control plane carries for syncs. Read when a run is claimed.' },
  'storage.cas_quarantine_copy_concurrency': { type: 'number', default: 24, min: 1, max: 128, category: 'storage', description: 'CAS chunk sweep: concurrent copy-to-trash + mtime re-check requests per shard worker (was the constant QUARANTINE_COPY_CONCURRENCY = 24). Read before every batch, and the sweep refreshes config, so lowering this slows a running sweep within a config refresh plus one batch. storage.cas_sweep_shard_workers is read once, when the chunk pass starts. With storage.cas_sweep_autothrottle on this is the ceiling, not the width.' },
  'storage.cas_sweep_max_pass_days': { type: 'number', default: 7, min: 1, max: 365, category: 'storage', description: 'CAS chunk sweep: raise capabilityLost cas.gc.behind when no full pass over the 256 shards has completed for this many days. Prod 2026-11-05: a pass took weeks and nothing said so. Read at the end of each run. Raise it while a known backlog drains so the alert keeps meaning something.' },
  'storage.cas_sweep_catchup': { type: 'boolean', default: false, category: 'storage', description: 'CAS chunk sweep: while a pass is incomplete, start the next run at the next hourly tick instead of waiting for 04:00 UTC. Off: exactly one run a day. On: runs follow each other until the pass completes, then the daily cadence resumes; a run that failed backs off 2 h, 4 h, 8 h, 16 h, then a day. A run is capped at 12 h, so one a day sweeps at most half the time while garbage arrives around the clock. Read by every tick (scripts/cas-sweep-tick.ts). Global: it applies to every region.' },
  'storage.cas_sweep_autothrottle': { type: 'boolean', default: false, category: 'storage', description: 'CAS chunk sweep: treat storage.cas_quarantine_copy_concurrency as a ceiling. The width starts at 4, gains 1 per clean batch, and halves on SlowDown, 503, a timeout, or a batch whose median copy is 4x the run\'s best. All shard workers share it. Off: the width is exactly that knob. It can only go below the ceiling, never above it. Read when the chunk pass starts.' },
  'storage.peer_replica_fanout': { type: 'number', default: DEFAULT_PEER_REPLICA_FANOUT, min: 0, max: PEER_REPLICA_FANOUT_HARD_MAX, category: 'storage', description: 'Future same-region full stop-snapshot fanout. Hard-fenced at 0 until fenced byte reservations and automatic eviction exist.' },
  'storage.archive_drop_memory_after_days': { type: 'number', default: 7, min: 1, max: 3650, category: 'storage', description: 'Age at which flags.archive_drop_memory drops an archived sandbox\'s guest-RAM image: days since its archive completed, GREATEST(archived_at, stopped_at) (an archive older than the archived_at column reads as its stop). An unarchive of a younger archive still resumes its RAM. Read per pass.' },
  'storage.archive_drop_memory_per_pass': { type: 'number', default: 50, min: 1, max: 1000, category: 'storage', description: 'Most archived rows one archive memory drop pass (every 10 minutes, region leader) may change or, in dry run, report. Each row costs a descriptor GET and two HEADs in S3 and one conditional UPDATE. 50 drains ~7,200 rows a day. Read per pass.' },
  'storage.archive_drop_memory_dry_run': { type: 'boolean', default: true, category: 'storage', description: 'While true, a flags.archive_drop_memory pass verifies its candidates in S3 and LOGS each row it would change ([archive-mem-drop] DRY-RUN …), writing nothing. Set false only after reading that list. Read per pass.' },
  // The storage-leak reapers (storageLeakReap.ts), run by the hourly
  // storage-reclaim loop on the leader. Each has its own mode so one can be
  // started or stopped without the others: off (the shipped default) = do not
  // even list, dry_run = log exactly what it would delete (counts, bytes,
  // sample keys) and delete nothing, apply = delete, at most
  // storage.leak_reap_max_objects_per_pass objects per reaper per pass.
  // Deletion is IRREVERSIBLE (the prod bucket has no versioning).
  'storage.unrestorable_backup_reap': { type: 'string', default: 'off', validate: validateReapMode, category: 'storage', description: 'off | dry_run | apply (default off). Delete prod/backups/<id>.tar.zst and prod/archives/<id>.tar.zst of a soft-deleted sandbox whose tombstone is NOT recoverable (no error_message on the row or in its deletion ledger, isRecoverableTombstone false), storage.unrestorable_backup_grace_h after the delete, then null its key columns. POST /restore-from-backup refuses such a row, so the objects were unreachable until the 30-day purge. A recoverable (system-destroyed) tombstone keeps its objects for the full purge window. Measured 2026-11-05: 6,727 objects, 12.4 TB.' },
  'storage.unrestorable_backup_grace_h': { type: 'number', default: 24, min: 1, max: 720, category: 'storage', description: 'Hours after deleted_at before storage.unrestorable_backup_reap deletes the backup and archive of an unrecoverable tombstone (and before storage.snapshot_generation_reap deletes its snapshot generations).' },
  'storage.archived_backup_behind_tarball_reap': { type: 'string', default: 'off', validate: validateReapMode, category: 'storage', description: 'off | dry_run | apply (default off). Delete the backup of an ARCHIVED sandbox that also holds an archive tarball, once a HEAD proves the tarball is there, non-empty, matches archive_s3_etag, and was written after the last backup. sandbox.unarchive restores from the refs or the tarball, never the backup, and the tarball is newer and carries RAM. The tarball is never touched. Measured 2026-11-05: 1,224 legacy-ref archived boxes, 2.69 TB of backups.' },
  'storage.snapshot_generation_reap': { type: 'string', default: 'off', validate: validateReapMode, category: 'storage', description: 'off | dry_run | apply (default off). Sweep prod/vms/<sbx>/generations/ once a day and delete (a) a generation OLDER than the row\'s current snap_refs generation, (b) every generation of a soft-deleted, unrecoverable sandbox past storage.unrestorable_backup_grace_h, (c) every generation of a sandbox hard-deleted from this database (proved by its deletion ledger). Never the current generation of a live row, never one named by an unfinished host command, never one younger than storage.snapshot_generation_min_age_h. Anything it cannot parse is kept. Measured 2026-11-05: 1.25 M objects, 0.69 TB.' },
  'storage.snapshot_generation_min_age_h': { type: 'number', default: 48, min: 24, max: 720, category: 'storage', description: 'Hours a snapshot generation (by its own timestamp AND every object\'s LastModified) must be old before storage.snapshot_generation_reap may delete it.' },
  'storage.build_context_reap': { type: 'string', default: 'off', validate: validateReapMode, category: 'storage', description: 'off | dry_run | apply (default off). Delete build-contexts/<ulid>.tar.gz (bucket root, written by POST /v1/templates/from-build/presign) older than storage.build_context_max_age_days that no unfinished host command and no live app or its deployments reference. Nothing else ever deletes them. Measured 2026-11-05: 13,396 objects, 1.0 TB. In a bucket shared by two control planes the age floor is the only protection for the other one\'s references.' },
  'storage.build_context_max_age_days': { type: 'number', default: 14, min: 2, max: 365, category: 'storage', description: 'Days a build context (by its ULID AND its LastModified) is kept before storage.build_context_reap may delete it.' },
  'storage.orphan_template_dir_reap': { type: 'string', default: 'off', validate: validateReapMode, category: 'storage', description: 'off | dry_run | apply (default off). Delete prod/templates/<tpl>/ objects whose template row no longer exists, once every object is older than storage.orphan_template_dir_min_age_days. Home region only (the catalogue is global). Measured 2026-11-05: 8,132 dirs, 7.4 GB.' },
  'storage.leak_reap_max_objects_per_pass': { type: 'number', default: 200, min: 1, max: 100000, category: 'storage', description: 'The most S3 objects ONE storage-leak reaper may delete in one hourly pass when its mode is apply. Small on purpose, so turning a reaper on can never delete in bulk by surprise: read a dry_run plan, apply with this cap, check, then raise it.' },
  'storage.orphan_template_dir_min_age_days': { type: 'number', default: 14, min: 2, max: 365, category: 'storage', description: 'Days every object of a row-less template directory must be old before storage.orphan_template_dir_reap may delete it.' },
  // The DPA's 90-day deletion of an archived org (orgErasure.ts), run by the
  // region leader every 10 minutes. off (the shipped default) reads nothing;
  // dry_run records per org what it would erase (org_erasures.remaining, one
  // log line per org) and deletes nothing; on erases. IRREVERSIBLE: rows and
  // objects are deleted, not soft-deleted. The 30-day return window is a
  // constant in the code, not a knob.
  'storage.org_erasure': { type: 'string', default: 'off', validate: validatePlatformSweepMode, category: 'storage', description: 'off | dry_run | on (default off). Erase the customer data of every org archived (org_tombstones) at least 30 days ago, so that it is gone by day 90 (DPA Section 6): sandboxes and every stored copy (disks, archives, backups, snapshot generations, durable snapshots), volumes and their objects, templates, browsers, profiles and recordings, secrets, webhooks, API keys, apps, runner data, invitations and memberships. Billing records, the audit log and the tombstone are kept. dry_run records what it would erase in org_erasures and the log and deletes nothing. Also, while on, three expiries that apply to every org: the CAS chunks-trash purge (as flags.cas_trash_purge_enabled), the objects of sandboxes hard-deleted at least 30 days ago that nothing reaped (tarball, manifests, every snapshot generation; from the deletion ledger, hourly, at most storage.org_erasure_leak_objects_per_hour objects, and in dry_run a listed plan in region_state org_erasure.leaks), this region\'s copies of templates whose row is gone, and a daily orphan-backup scan and reap (30 days after an orphan is first seen). Read every pass, in every region.' },
  'storage.org_erasure_leak_objects_per_hour': { type: 'number', default: 2000, min: 1, max: 1000000, category: 'storage', description: 'The most objects the org erasure\'s hourly sweep of hard-deleted sandboxes\' leftovers (orgErasure.ts rowlessSandboxSweep: tarball, manifests, snapshot generations, 30 days after the hard delete) may delete in one pass, counting only objects that exist. Its dry_run lists the same objects into a plan in region_state org_erasure.leaks. Start small, read the plan and the log, then raise it.' },
  'storage.org_erasure_orgs_per_pass': { type: 'number', default: 5, min: 1, max: 100, category: 'storage', description: 'The most archived orgs one storage.org_erasure pass (every 10 minutes, per region) works on. Each org takes bounded work per pass (200 sandboxes, 2,000 objects, 5,000 rows per table) and resumes on the next.' },
  // Warm-pool spare multiplier. effective target spares = floor(cfg.size × this).
  // 0 = keep NO idle running spares (the snapshot template is still built on every
  // host, so spawns restore-clone on-demand from it in ~0.1-1s — "snapshot AS
  // template"). Default 0 because idle spares run opencode with no valid endpoint,
  // which hot-loops the CPU and saturates hosts; on-demand restore makes spawns
  // start clean (opencode boots with a real endpoint → calm). Raise above
  // 0 only if you want pre-warmed spares back (and have fixed the idle-CPU cost).
  'warmpool.spare_multiplier': { type: 'number', default: 0, min: 0, max: 8, category: 'overcommit', description: 'Warm-pool idle-spare target multiplier. 0 = no running spares (on-demand restore from the snapshot template). >0 = floor(cfg.size × this) pre-warmed spares.' },
  // Spread the continuous-backup wave so background byte-movers stop pinning a
  // host out of its command long-poll. claimDueBackups() fills every host to
  // BACKUP_INFLIGHT_PER_HOST (archiveGate's capacity) in a SINGLE cycle, and
  // each row it enqueues calls wakeHost(), so a cohort coming due together yanks
  // a host out of its /commands/poll wait several times in one 10s tick — the
  // exact window a committing create misses and then waits a poll fallback.
  // Measured on prod 2026-10-14: the backup cohorts self-synchronise (finish
  // together → free slots together → refill together), producing enqueue bursts
  // up to 19-20 in one cycle and all five hosts >=3 backups in-flight for 70 of
  // 361 minutes.
  //
  // > 0 caps how many NEW backup claims a host takes per reconciler cycle, so a
  // burst drains over several ticks instead of one. It is a TIMING reshaper,
  // never a skip: a due box not claimed this cycle stays due and is claimed next
  // cycle. It cannot reduce backup throughput in steady state — the binding
  // constraint is the host's archiveGate drain rate (~0.8 backups/min/host at
  // the measured 188s mean), and any cap >= 1 permits 6+/min/host of new claims,
  // ~8x that — so a freed slot is always refilled within a cycle or two (bounded
  // lag of seconds against a 60-min interval). It only bites when MANY slots
  // free inside one tick, which is precisely the synchronised burst it exists to
  // break; once broken, slots free singly and the cap never engages.
  //
  // 0 = DISABLED (current behaviour: fill to capacity in one cycle). Fail-safe
  // default so this ships dark and is tuned live on prod (where the wave
  // reproduces) with no redeploy. Max 64 is a guard, not a target.
  'backup.max_new_claims_per_host_per_cycle': { type: 'number', default: 0, min: 0, max: 64, category: 'overcommit', description: 'Spread the continuous-backup wave: cap NEW sandbox.backup claims per host per reconciler cycle so a cohort drains over several ticks instead of waking a host out of its command long-poll all at once. 0 = disabled (fill archiveGate capacity in one cycle, current behaviour). Pure timing reshaper — never skips a due backup, cannot reduce steady-state throughput (claim rate stays far above the host drain rate), lag bounded to a few cycles.' },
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
  'flags.db_wait_sampling_until_ms': { type: 'number', default: 0, min: 0, validate: waitSamplingExpiryError, category: 'flags', description: 'Opt-in region-leader DB wait sampling every 2s until this epoch-ms expiry (0=off, at most 60 min). Existing max-one diagnostics pool; 500ms statement timeout. Fixed aggregate categories only; process-local 1800 sample/4MiB history, wait-only logs at most once per 30s. No new grants, exports or storage.' },
  'flags.deletion_diagnostics': { type: 'boolean', default: false, category: 'flags', description: 'Admin-only bounded aggregate deletion-ledger diagnostics. Returns statement-shape candidates and backup presence, never identifiers or raw queries. Does not change deletion, recovery or alerts.' },
  'flags.memory_clone': { type: 'boolean', default: false, category: 'flags', description: 'POST /v1/sandboxes/:id/fork {memory: true} on a STOPPED sandbox starts new sandboxes from its stop snapshot (host op sandbox.clone with memory: true): processes continue from the stop. OFF by default; same host only.' },
  'flags.inline_guest_contract': { type: 'boolean', default: false, category: 'flags', description: 'Default and inline-image templates (`inline-<spec hash>`, what a create with no template or `pt-base` boots) include GUEST_CONTRACT (apps/api/src/guestContract.ts) in their cache key, so a guest-facing change to template-from-docker.sh (pt-init, env files, sysctl.d, entrypoint) reaches them. Without it they never rebuild: the cache is keyed by the image spec alone (giga eval 2026-10-16: ^C, HOME and snapshot scrub fixes merged and never reached any default template). On a bump the next create is served the previous ready build at once while the new one builds in the background; nobody waits a build. The in-VM agent itself reaches old templates through PT_PLATFORM_AGENT=1 on the host, not through this. Read per-call; OFF keeps the old names byte for byte.' },
  'flags.regional_create_idempotency': { type: 'boolean', default: false, category: 'flags', description: 'Restricted public native create canary: keyed plain non-waiting microVM creates from an explicit ready template use durable org-wide regional fences. Runner, compat, image, mount, profile and credential-bearing creates are refused while enabled. Drain every old receipt writer before enabling; disabling does not release existing reservations. Per-org regionalCreateIdempotency overrides this flag.' },
  'flags.global_create_idempotency': { type: 'boolean', default: false, category: 'flags', description: 'Share the GLOBAL org/Idempotency-Key namespace for POST /v1/secrets and /v1/webhooks, for 24 hours. Does not cover regional sandbox or compatibility creates. Enable only after every serving control plane understands receipt operations; retain that build and old org-secret keyring keys for 24 hours after disabling. Per-org globalCreateIdempotency overrides this flag.' },
  'flags.webhook_create_idempotency': { type: 'boolean', default: false, category: 'flags', description: 'POST /v1/webhooks honors an org-scoped Idempotency-Key for 24 hours, replaying the original response with the secret read from its webhook row. Changed requests return 422; a deleted webhook returns 409. Does not change sandbox or secret creates. Per-org webhookCreateIdempotency overrides this flag.' },
  'flags.webhook_secret_aad': { type: 'boolean', default: false, category: 'flags', description: 'New webhook signing secrets are stored as format v2, whose AES-GCM associated data binds the ciphertext to its webhook id and org, so a database writer cannot copy one webhook\'s secret into another webhook and have it sign for him (security review; webhookSecret.ts). Every build since this flag existed READS both formats; the flag only switches the WRITER. Turn on only when every control plane that reads the global database (all regions) runs such a build and a rollback past it is no longer needed: an older build cannot open v2 and fails those deliveries with "no usable signing secret". After turning it on, run scripts/backfill-webhook-enc.ts on a control plane to re-encrypt existing rows (idempotent). To roll back past this build afterwards: turn it off, then run the backfill with --downgrade. OFF writes the legacy shape byte for byte.' },
  // ── feature flags. Operator kill-switch: default true == no change.
  'flags.sandbox_creation_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master switch for new customer sandbox creation (POST /v1/sandboxes). Admins exempt. Set false to pause creation fleet-wide during an incident without a deploy.' },
  // EXPERIMENTAL on-demand app deployments (/v1/apps). OFF by default → the whole
  // namespace 404s and no apps code, service, or DB query runs (feature invisible).
  // On, only the orgs granted limits.org_overrides[orgId].apps have it. See appsEnabled().
  'flags.vol_git_drain_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Automatically convert detached Git block volumes to Drive. Enable after all control planes enforce the mount and intent fences. Disable before rollback.', internal: true },
  'flags.vol_root_volume_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. Root volumes (create option root_volume). Rollout switch: per-org limits.org_overrides[orgId].rootVolume stays.', internal: true },
  'flags.vol_exclusive_mounts_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. Exclusive mounts (the work volume). Dormant; per-org exclusiveMounts stays.', internal: true },
  'flags.restore_net_fast_verify': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a warm fork\'s network move (restoreClone net=: from its TAP joining the bridge until the sandbox may be reported running) stops waiting on fixed host timers (host-agent restore_net_fast.go). The IP verify asks for the guest\'s new address itself while its dial waits, an ARP request on the clone\'s own TAP every 2-10 ms, instead of waiting for the kernel\'s next request (every 100 ms on the bridge) and, past a 150 ms dial, a 50 ms sleep; and the link settle (a guest exec) starts as soon as reconfigure_net replies and waits in the guest for the move to complete (the new address local, the default route back on eth0), instead of starting after the verify. Dev main 2026-12-17 (node:22 stateful template, 1 vCPU, 24 lone restores): net p50 123 / p90 210 ms, of which the verify 94 / 158 and the settle exec 67 / 116. Most of what remains is the guest\'s own move (its agent applies the address after replying): on Prod us-node1 attach= + net= was 51-93 ms whatever the attach took. Unchanged: the same proof (a dial the guest answered, else a resolved neighbour entry), the same 8 s deadline after which a guest that never took its address fails the restore, and no sandbox reported running before its link has settled: when the early settle did not see the move complete, or reconfigure_net went out more than once (a verify re-send, or a retry of the first send), the settle runs after the verify as before. Reaches hosts within about 25 s (the 20 s config refresh, then the next 5 s heartbeat); an older agent ignores the field; each restore logs a net-fast line (how its verify passed, probes sent, which settle held it). OFF: the verify and the settle as before, from the next restore. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.guest_tmp_no_flush': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a guest\'s /tmp (pt-init\'s ext4 image on a loop device, recreated empty on every boot) no longer flushes the host\'s disk on fsync (host-agent guest_tmp_flush.go). Before, each /tmp fsync went through the loop device to a journal commit on the guest\'s root ext4 and two flushes of its virtio disk, which Cloud Hypervisor turns into fsyncs of the sandbox\'s disk file on the host\'s shared disk: a 4 KiB write + fdatasync on /tmp 3.1 ms on a Prod us-east 1 vCPU guest, 17.5 ms on Dev (2026-12-15). On: the guest baseline remounts that /tmp with nobarrier after every boot, restore and resume, so an fsync there returns once the data is in the loop device: 0.08 ms on the same us-east guest, 0.22 ms on Dev; a SQLite suite on /tmp (synchronous=FULL, no WAL) 1,686 -> 1,194 ms on Dev. What a boot can see does not change: every boot recreates /tmp empty, and a memory snapshot keeps /tmp\'s pages with the guest\'s RAM. Only that mount (ext4 on /dev/loopN backed by /var/lib/pt-tmp.ext4): a tmpfs /tmp or a volume on /tmp is never touched. Reaches hosts within about 25 s (the 20 s config refresh, then the next 5 s heartbeat); a guest takes it at its next boot, restore or resume, and a running one keeps its /tmp until then; an older agent ignores the field. OFF: new guests\' /tmp flushes as before. A guest remounted while it was on keeps nobarrier until its next restore, resume or boot, and a template captured while it was on carries nobarrier in its memory image, so each create from it is remounted back (one remount) until the template is recaptured; on an older agent, or one that has not had its first heartbeat since it started, such creates keep nobarrier. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.guest_kvm': { type: 'boolean', default: false, category: 'flags', description: 'GUEST: /dev/kvm in every guest whose CPU advertises virtualization (host-agent guest_kvm.go). A guest\'s CPU shows svm (AMD hosts) or vmx (Intel hosts) in /proc/cpuinfo, but nothing in a microVM boot loads the kvm module, so there was no /dev/kvm and anything that starts its own VMs (a nested microVM, QEMU with KVM, an Android emulator) failed or fell back to emulation; sandbox preflight scripts warn "no /dev/kvm although cpu has vmx/svm". Any root in a guest could already load it (Prod us-east 2026-12-16: modprobe kvm_amd rc 0 on the EPYC 7452 and Ryzen 9950X3D hosts, nested virtualization enabled), so this adds no attack surface. On: the guest baseline loads kvm_amd (svm) or kvm_intel (vmx) after every cold boot, restore and resume when /dev/kvm is missing, with pt-modprobe when the host\'s module disk is mounted, else the kernel\'s own loader (kernel.modprobe), else modprobe on PATH; /dev/kvm is root only (0600), the kernel\'s default. A CPU without either flag, a guest that has /dev/kvm already, or a load that fails is left as it is, and the baseline never fails on it. The guest kernel (6.8) enables virtualization in a CPU only when a VM is created, so a loaded module changes nothing a snapshot holds beyond its memory (1.9 MB for kvm_intel, kvm and irqbypass on Dev). Cost when on: a load takes 120-185 ms of the guest\'s CPU (1 vCPU Dev guests, n=22, median 126) in the background baseline, beside the create\'s first commands, once per boot, restore or resume of a guest without the module, so every create from a template captured without it pays it; once loaded the step is one test. A guest up for less than 120 s whose module disk is attached but not yet mounted with pt-modprobe linked (a cold boot, where the guest agent sets it up beside its listener) waits for it, at most 1 s; so does a create from a template captured that soon after its boot whose agent never mounts the disk. A nested VM still does not survive a stop and start or a restore (docs/LIMITATIONS.md, Nested virtualization does not survive a restore). Reaches hosts within about 25 s (the 20 s config refresh, then the next 5 s heartbeat); a guest takes it at its next boot, restore or resume; an older agent ignores the field. Proof: the host-agent journal logs <sbx> guest baseline exit=0 out="kvm on: kvm_amd"; giga check guest.kvm. OFF: nothing is loaded and nothing is unloaded: a guest that has the module keeps /dev/kvm until its next cold boot, and a template captured while it was loaded keeps it in its memory image until recaptured. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.snapshot_warm_capture': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a create from a user snapshot (POST /v1/sandboxes/from-snapshot, POST /:id/clone) restores a memory image instead of cold-booting the snapshot\'s disk (host-agent snapshot_warm.go). A user snapshot stays exactly what it was: pause, reflink the rootfs, resume; the user\'s VM is never CH-snapshotted. On: after a user snapshot is done, its host builds the image in the background: a hidden builder VM cold-boots a copy of the snapshot\'s disk (the same startVM path a cold create takes, at the snapshot\'s cpu and at the RAM a create from it boots at, every egress denied: a burst RAM sandbox\'s copies boot at the RAM it asked for, diskCopyRam, which its snapshot command names as copyRamMb, not at the burst RAM its snapshot records), and when its agent first answers its root filesystem is frozen, it is paused, CH-snapshotted into snapshots/<sbx>/<snap>/warm/ with its rootfs, its zero page runs punched to holes, and killed. A create from the snapshot then restores warm/ like a template fork (new IP/MAC/TAP, root fs thawed, CRNG reseeded, new machine-id and host keys) when it is complete and was captured at the cpu, RAM and kernel the cold boot would use; otherwise, or when the restore fails, it cold-boots as before. A create that arrives while the capture is still running waits for it, at most 250 ms, only once its image is written (the capture\'s last ~0.2 s); one that arrives while the builder still boots cold-boots at once, as without the flag. What the sandbox sees is the cold boot\'s: the snapshot\'s disk booted fresh (no process of the source survives), as it stood when its agent first answered. Builders are bounded per host, not reserved by placement: one at a time, guests of at most 4096 MiB, only while MemAvailable covers the RAM plus 2 GiB and the data disk is under 80% used, killed within 120 s; an image goes with its snapshot, and first, oldest first, when the host\'s disk-pressure valve runs (85% used, until under 80%); all on one pool address per host that no sandbox is given while this is on. A fork\'s own snapshot is never captured, and a host with PT_CH_UID_PER_VM captures and restores nothing warm. Prod us-east before: a create from a snapshot took ~525 ms at the client, its guest ready 164-340 ms after the boot started, against ~110-150 ms for a warm restore. Reaches hosts within about 25 s (the 20 s config refresh, then the next 5 s heartbeat); an older agent ignores the field and its snapshots stay disk-only. Each capture logs [perf] snapshot-warm capture, each warm create [perf] <sbx> snapshot-warm restore, each miss its reason. OFF: no capture starts and no create reads warm/ (images already captured stay on disk with their snapshots until deleted). An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change. Per org: limits.org_overrides[org].snapshotWarmCapture (true/false) wins over this (snapshotWarmCaptureEnabled), always by the SNAPSHOT\'s org: its sandbox.snapshot carries warmCapture and every create from it (from-snapshot, clone, fork) carries warmRestore, and an agent that has them follows the command, not this flag; the heartbeat\'s snapshotWarmCaptureAny (this flag, or any org\'s override true) keeps the builder address claimed. An agent that predates those fields follows this flag alone, so with it off an org\'s override does nothing on that host, and with it on an org\'s override false is not honoured there.' },
  'flags.net_locks_create_first': { type: 'boolean', default: false, category: 'flags', description: 'PERF: on every host, a VM start\'s two host-wide network critical sections (the egress meter bind and the anti-spoof bridge staging, ~1 ms each as native netlink) go ahead of queued TAP teardowns (host-agent netlocks_create_first.go). A teardown (a delete, a stop, a failed start) holds the same two locks for its nft processes, ~34 ms and ~31 ms per teardown on prod us-node1\'s ruleset, so when a burst\'s early sandboxes are deleted while later ones start, every start waited for the whole queue: Prod us-east c100 burst 2026-12-14 06:33Z, restoreClone attach= 2-10 ms before the first deletes reached the hosts and 250-1235 ms after (p90 914 ms over 100, restoreClone TOTAL p90 1,519 ms against ~220 ms alone). On: a teardown step lets queued starts take the lock first and stops yielding after 2 s; every critical section and every other holder is unchanged. Reaches hosts on the next heartbeat (5 s); an older agent ignores the field. The restoreClone TOTAL line says which order its attach ran under (netlocks=first|fifo). OFF = the plain lock order, as before.' },
  'flags.restore_attach_fast': { type: 'boolean', default: false, category: 'flags', description: 'PERF: on every host, a restore\'s attach step stops repeating per-VM work in a burst (host-agent restore_attach_fast.go): the runner cache relay\'s firewall check reads the host ruleset once per refresh and evaluates each VM outside its mutex (prod us-east 57 KB ruleset: ~0.97 ms parse per start under one lock, ~0.25 ms evaluate after), and the bridge join is one rtnetlink request instead of an `ip link set master` process (falls back to ip on any error). Prod us-east 2026-12-24 09:02Z burst: attach 3 ms alone, 129 ms p50 / 248 ms p90 over 50 restores on one host. Sent on every heartbeat answer; no host roll to toggle once the agent has it. NOT behind this flag (on with the agent): rcrelay.FirewallAdmits is now Compile + Admits (same verdicts), and every restore logs a [perf] attach-steps line. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.l2_bind_group_commit': { type: 'boolean', default: false, category: 'flags', description: 'PERF: on every host, VM starts that queue on the host-wide anti-spoof lock commit their TAP bindings together (host-agent l2_bind_group.go): the lock holder declares every queued TAP and commits all their tap_ip/tap_mac/tap_ip6 elements in ONE nftables transaction, in the same critical section, then wakes each start; one start alone, and every start of a batch that fails, commits the way it always did (native, nft script, per element). Prod us-east 2026-12-25 09:02Z burst: attach-steps l2= p90 681 ms (max 853) of attach p90 814 ms with 50 restores on one host, one transaction each behind the lock. Sent on every heartbeat answer; no host roll to toggle once the agent has it. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.meter_bind_group_commit': { type: 'boolean', default: false, category: 'flags', description: 'PERF: on every host, VM starts that queue on the egress meter lock create their meter bindings together (host-agent netmeter_group.go): the lock holder prepares each queued start\'s binding as before and creates every counter and m4/m6 element in ONE nftables transaction, publishes each, then wakes each start; one start alone, a TAP name already in the round, and every start of a transaction that fails, bind the way they always did (native, nft script, the steal retry) with the same counter name. A start still returns only once its binding exists, before its TAP joins the bridge. Prod us-east 2026-12-25 09:02Z burst: attach-steps meter= p90 370 ms (max 589) with 50 restores on one host, one transaction each behind the lock. Its own flag, apart from flags.l2_bind_group_commit: it changes how egress metering (billing) is set up, so it is enabled and rolled back on its own. Sent on every heartbeat answer. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.root_disk_direct': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a sandbox\'s root disk (the reflink clone of its template\'s ext4 image, a file on the host\'s XFS data root) is opened by Cloud Hypervisor with direct I/O (direct=on, O_DIRECT) instead of through the host page cache (host-agent root_disk_direct.go). Buffered, everything a guest wrote waited in the host page cache until its next flush, and that flush (an fsync of the file) wrote it all before returning: a 256 MiB write + sync on a Prod us-east guest (Ryzen host, 2x Micron 7450 RAID0) took ~300 ms, ~145 ms of it the host fsync (2026-12-15). Direct, the guest\'s writes reach the device while it is still writing. Durability is unchanged: every guest flush is still an fsync of the file, which forces the XFS log and the device cache as before; writes not yet flushed wait in the device instead of the host page cache (XFS still sends a write smaller than its 4 KiB block to a reflinked file through the page cache). The guest sees the same disk (512-byte sectors): direct I/O is only used where the file\'s O_DIRECT alignment is 512 bytes or less (every Dev and Prod host on 2026-12-15), else the disk stays buffered. Measured on a Dev host with hot-plugged clones and the rootfs bench\'s exact commands (n=4-5 a side): 256 MiB write + sync 232 -> 289 MB/s with the data root\'s XFS over a direct-I/O loop on SATA RAID1, 479 -> 615 on RAM, unchanged (168 -> 166) on Dev\'s own data root (a buffered loop file); 100 x 64 KiB write + sync 49 -> 44 ops/s over SATA, 128 -> 141 on RAM. Not measured on a Prod host, nor on a drive with a volatile write cache (us-node1\'s KC3000). Reaches hosts on the next heartbeat (5 s); a sandbox takes it at its next cold boot, restore (a create from a stateful template, a warm fork) or resume, and a running one keeps its mode; an older agent ignores the field. No snapshot or template stores it: each capture writes its root disk back as buffered, and only the restore decides. OFF: root disks are buffered again from their next boot, restore or resume. An agent keeps the last value it was told when a CP stops sending the field: turn this OFF, and let it reach the hosts, before reverting the change.' },
  'flags.git_clone_failure_reason': { type: 'boolean', default: false, category: 'flags', description: 'KRTX-3840: failed Git template clones add a fixed gitFailureReason tag to the existing host-command alert (ref_missing, repository_missing_or_denied, authentication, dns, connect, tls, disk_full, no_output or unrecognized). No raw output, repo URL, ref or token leaves the host. Does not change paging, build results or retry classification. Each newly enqueued template.build_from_git command, including a retry, takes the current value; older hosts ignore it. Off by default.' },
  'flags.ch_exit_evidence': { type: 'boolean', default: false, category: 'flags', description: 'Carry a hypervisor exit wait status from the host death watcher into the ch_died host event and its grouped error (KRTX-3466). No guest log text is sent. Global: hosts learn it on their next heartbeat; older hosts omit the detail and older control planes ignore it. Clean exit status 0 is always reported as cleanExit and recorded at warn (non-paging) whichever way this flag is set; OFF omits only the wait-status context and completion payload.' },
  'flags.legacy_template_paths': { type: 'boolean', default: false, category: 'flags', description: 'Translate persisted /var/dnah/data/templates/ kernelPath and rootfsPath fields to /var/platinum/data/templates/ when enqueuing host commands (KRTX-6199). Off preserves the original paths. Custom paths and paths with dot or empty components are unchanged; no database rows or existing commands are rewritten.' },
  'flags.template_eviction_serialized': { type: 'boolean', default: false, category: 'flags', description: 'Template cache eviction never unlinks a directory that a CAS materialization is writing (KRTX-4556). On: a template.evict command (DELETE /v1/templates/:id) waits up to 100 s for the writer, then moves the directory to vms-trash, whose worker deletes it; a wait is recorded as a template_evict_deferred host event (info), and a writer still busy after 100 s fails the command as deferred (a warning, no page; one retry). The heartbeat\'s orphan reap skips a busy directory and tries again on a later heartbeat. Off (the default): both unlink at once, as before. Global: template directories on a host are shared by every org. Hosts read it from the next command or heartbeat; older host agents ignore it.' },
  'flags.template_publish_prewarm': { type: 'boolean', default: false, category: 'flags', description: 'Pre-assemble a NEW template on every eligible host when it is published (templatePrewarm.ts prewarmFreshTemplates), so the first create on each host clones a ready rootfs instead of fetching and assembling it. Lane 2026-10-17: the first creates after a new 2 GB template took 10-16 s (4-5x warm) because every host pulled it inside the first wave. Bounded: templates created in the last 2 h whose org spawned from any of its templates in the last 24 h (or global ones), newest first; general-pool, healthy hosts under 75% data disk; one template.materialize in flight per host; at most 6 publish prewarms per host per hour and 8 in flight per region; once per (host, template). The host runs it in its background heavy-op slot, behind any user create. Per-org: limits.org_overrides[orgId].templatePublishPrewarm = true/false.' },
  'flags.vol_async_index_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. A single writer commits without its file index. Dormant; per-org volAsyncIndex stays.', internal: true },
  'flags.vol_rpo_enabled': { type: 'boolean', default: true, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else on. The bounded RPO is on for everyone; per-org volRpo = false stays as the incident switch.', internal: true },
  'flags.residential_proxy_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Residential proxy (network.residential_proxy on create and POST /v1/sandboxes/:id/network, residentialProxy.ts): the sandbox\'s :80/:443 leaves through a residential IP from the configured providers (RESIDENTIAL_PROXY_PROVIDERS, an ordered list such as brightdata,iproyal; RESIDENTIAL_PROXY_PROVIDER is a list of one; default iproyal; each provider credential in its own env keys, OPS.md 6c), UDP except DNS is dropped, and the bytes are billed at pricing.residential_proxy_gib_micros. Off: a new request answers 400 residential_proxy_unavailable and hosts are refused the proxy URL within 5 minutes, so every residential sandbox fails its web connections closed (never falls back to its datacenter address). Has no effect while no provider credential is configured. While on, only an org that has paid real money (purchases and auto top-ups net of refunds; trial, promotion and admin credit do not count), an internal or a postpaid org may use it; any other org gets 402 residential_proxy_requires_payment and its hosts are refused the URL the same way. Per-org: limits.org_overrides[orgId].residentialProxy = true allows one org before it has paid, false refuses one org. Neither overrides this flag being off. limits.org_overrides[orgId].residentialProvider = "brightdata" puts the new residential sessions of one org on that provider while it is configured and healthy; a session keeps its provider afterwards.' },
  'flags.scratch_disk_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Scratch disk (PTXP v2 P1, docs/internal/ptxp-v2.md): a root-volume sandbox may be created with scratch_gb, a never-saved, never-replicated sparse disk on its host at /scratch for caches, package stores, node_modules, build output, Docker and dev databases. Kept on that host 7 days after stop (a start prefers that host), lost on host loss, deleted with the sandbox, billed by allocated bytes (pricing.scratch_gb_hour_micros). Requires root volumes for the org. Per-org: limits.org_overrides[orgId].scratchDisk = true/false.' },
  'flags.exec_route_prime': { type: 'boolean', default: false, category: 'flags', description: 'PERF: when a host reports a sandbox running, the state UPDATE that records it also returns the row (without env_vars) and its host\'s address, in the same statement, and this control plane stores them in the three per-sandbox caches POST /:id/exec reads before it dials the host: the row (1 s), the host address (5 s) and the host region (30 s). Each holds exactly what its own read would have returned at that commit, for the same TTL as that read, and a lifecycle write in between wins (invalidateSbx). A host report that moves the sandbox to any other state drops the row and the address. A warm-pool claim (sandboxPool.ts) primes the same: its statement returns the host address and region, and it reads the row without waiting. The first exec after a create, start, resume or warm-pool claim then waits for no database round trip before its RPC instead of three (region, row, address; 14 ms each on prod, longer when the pool is busy). Per org: limits.org_overrides[org].execRoutePrime (true/false) wins over this. OFF (default) = every one of these reads as before.' },
  'flags.exec_wait_coming_up': { type: 'boolean', default: false, category: 'flags', description: 'POST /:id/exec on a sandbox in provisioning, starting, resuming or restoring waits for it (up to 30 s, inside the request budget) instead of answering 409 sandbox_not_running. Per org: limits.org_overrides[org].execWaitComingUp (true/false) wins over this. OFF = 409 at once, as before.' },
  'flags.reliability_metrics': { type: 'boolean', default: false, category: 'flags', description: 'Fixed-class in-process reliability counts and durations on admin /metrics. No identifiers, SQL, paths, raw errors or customer content. Measurement only; no pool, deadline or routing change. Off stops collection and hides retained samples.' },
  'db.stall_overflow': { type: 'boolean', default: false, category: 'flags', description: 'RELIABILITY: while the request pool is stalled (db/acquireDeadline.ts: a statement waited past the deadline and nothing on the pool answered for it), a NEW request statement or transaction goes to a small pool of fresh connections (db/client.ts stallOverflowClient, at most STALL_OVERFLOW_DB_MAX = 4, closed after 5 s idle) instead of failing with 503. Prod EU 2026-12-25 10:50:03: the request pool answered SELECT 1 in 5,556 ms (re-check 5,008) while the status client answered in 131 ms; 33 request connections were silent at the provider. A statement already sent stays where it is, nothing is sent twice, a transaction stays on one connection, and if the overflow answers nothing either the statement fails 503 exactly as before. Not in the boot budget: the overflow takes a connection only when a reading of the database (status client, at most 10 s old) shows 4 + 10 free connections, else 503 as before (db/stallOverflowRoom.ts). While stalled, the pool (and the overflow) send one SELECT 1 of their own per deadline from outside any request, so a stall whose statements only expire still ends. The status probe stays on the request pool (its timings are the pool\'s); when it is slow, one more SELECT 1 goes the way requests go and decides the public verdict, so a stall users were served through reads operational and is warned in the journal. OFF = today: a request statement during a stall fails 503; no reading, no probe, no client.' },
  'db.background_pool': { type: 'boolean', default: false, category: 'flags', description: 'PERF: statements a timer, sweeper or leader loop sends from outside any request go to a small background pool (db/lane.ts, db/client.ts syncBackgroundPool) instead of the request pool, where they queued users behind them. Off: everything as before. Takes effect within one config refresh.' },
  'flags.restore_fast_net': { type: 'boolean', default: false, category: 'flags', description: 'A restore from a stateful capture skips the in-guest shell MAC stamp when the guest agent is native (its reconfigure_net sets the MAC by netlink). Dev 2026-12-05: reconf= was 110-183 ms of a 241-315 ms restore. Per org: limits.org_overrides[org].restoreFastNet (true/false) wins over this. OFF = the stamp runs, as before.' },
  'flags.restore_cpu_headroom': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a restore from a stateful capture (restore_clone: every browser create, every warm fork) lets the VM\'s cgroup scope use flags.restore_cpu_headroom_cpus more CPUs than its vCPUs until its memory prefault is done (host-agent restore_cpu_headroom.go), then puts the scope\'s own cap back. The scope\'s cap (vCPUs x 100%) covers the whole hypervisor, and an ondemand restore runs its prefault sweep and fault handler in it beside the vCPUs: on Prod us-node1 (EPYC 7452, 2026-12-14) a 2 vCPU browser\'s scope was throttled in 13 of its first 14 CFS periods, the vCPUs ran ~40% of the 1.28 s prefault, and that is the Chromium start a create\'s first CDP connection waits for (first WebSocket open 780-1030 ms, the second 18-20 ms). The guest sees the same vCPUs. Takes effect on hosts whose agent has restore_cpu_headroom.go; an older agent ignores the field. Per org: limits.org_overrides[org].restoreCpuHeadroom (true/false) wins over this. OFF = every scope keeps its cap through the restore, as before.' },
  'flags.restore_exec_priority': { type: 'boolean', default: false, category: 'flags', description: 'PERF: for the first 10 s after a create restored from a stateful capture (restore_clone: a create from a stateful template, every browser create) is done, each RPC the control plane relays to it (exec, stat, write_file: host-agent vsockrpc.go) raises the VM\'s cgroup scope cpu.weight tenfold (100 per vCPU -> 1000) while it runs, and puts it back when it answers (host-agent exec_priority.go). In a burst the host runs out of CPU: on Prod us-east (c100, 2026-12-14 19:04Z) us-node1 and the OVH host were 95-99% busy for 1.2 s, and a sandbox\'s first command took 400-900 ms where it takes ~100 ms on an idle host, its vCPU runnable but waiting behind the other VMs\' restores and memory prefaults (schedstat run-queue wait 247 ms of 515 ms at the mean on us-node1). With this, what a user waits for runs before background work; the work is the same. The guest sees nothing. Takes effect on hosts whose agent has exec_priority.go; an older agent ignores the field. Per org: limits.org_overrides[org].restoreExecPriority (true/false) wins over this. OFF = every scope keeps its weight, as before.' },
  'flags.restore_holes_native': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a restore from a stateful capture (restore_clone: every browser create, every warm fork) has Cloud Hypervisor register only the data of the snapshot\'s memory image with its userfaultfd (CH patch 0013, host-agent holes_native.go), so the kernel serves every hole (a page the guest never touched before the snapshot: zero) as an ordinary shmem fault, a 2 MiB huge page at a time where the host allows them (PT_GUEST_RAM_THP), instead of the fault handler thread copying zeros into it 4 KiB at a time. A restored guest takes its fresh memory from those holes: on Prod us-node1 (EPYC 7452, 2026-12-15, bpftrace) each browser restore took 4.1-4.6k such handler round trips while Chromium started, plus a 4 KiB nested page fault for each of ~20k pages in that region. Takes effect on hosts whose CH carries 0013 and whose agent has holes_native.go; an older agent ignores the field and an older CH ignores the agent\'s marker. Per org: limits.org_overrides[org].restoreHolesNative (true/false) wins over this. OFF = all of guest RAM is registered and every hole goes through the handler, as before.' },
  'flags.template_hot_refine': { type: 'number', default: 0, min: 0, max: 8, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of restores, got ${j(v)}`), category: 'flags', description: 'PERF: how many restores of a stateful capture that already has its wake-up list (host-agent template_hot.go: the pages its first warm restore faulted on, which every later restore has Cloud Hypervisor install ahead of the guest) also record the pages they still fault on, which the host appends to that list (host-agent template_hot_refine.go), per image per host; 0, the default, is off. A browser restore on Prod us-node1 (EPYC 7452, 2026-12-16, bpftrace) replaying its 24,484-page list still faulted on 7.2-8.1k data pages through the fault handler thread while Chromium started, each nested page fault 32-64 us against 2-4 us for an installed page, and those pages were 78-92% the same from one restore to the next: the misses of one restore cover 84% of the next one\'s, of three 96%. The list\'s head, which CH installs before the guest runs, is unchanged; the misses join its tail, which CH installs while the guest starts. A refining restore serves no holes natively (like a recording one). Takes effect on hosts whose CH records (patch 0012) and whose agent has template_hot_refine.go; an older agent ignores the field. A re-bake starts over. OFF (0) = a list is recorded once and never changed, as before.' },
  'flags.restore_one_trip': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a create restored from a stateful capture (restore_clone) asks its guest once instead of five times. The host sends one restore_init on the connection its readiness dial opened (host-agent restore_one_trip.go): the in-VM agent reseeds its CRNG, moves the guest onto its new MAC and address without a link bounce (invm-agent netmove.go: virtio-net takes a new MAC on a running link, so the carrier never drops and the kernel adds no link-local address later; the new MAC\'s EUI-64 link-local address replaces the template\'s at once), sends a gratuitous ARP for the address and answers; then it writes /etc/pt-env and the identity (machine-id, SSH host keys) and answers again on the same connection. The host joins the TAP to the bridge only after the first answer says reseeded, verifies the address by the guest\'s own ARP seen on its TAP (the fast verify\'s dial and probes until then), runs no settle wait and no env exec, and reports running after the second answer. Before it: the CRNG reseed, the identity, reconfigure_net (whose agent sleeps 20 ms and bounces the link), a settle shell (with flags.restore_net_fast_verify) and an env shell, each on its own connection; on a Prod OVH host (2026-12-25, 25 restores of a 1-vCPU clone released together) reseed= was 51 ms at p50, reconf= 8 and net= 134, net= mostly the verify waiting for the guest\'s bounced link. A guest that does not confirm its reseed is refused (the cold-boot fallback), as before. Needs the in-VM agent with restore_init INSIDE THE CAPTURE: a capture made before it answers unknown op, and its restores go the old way (one extra answer on the already open connection, then remembered per capture); re-capture a template on its hosts to take it. Takes effect on hosts whose agent has restore_one_trip.go; an older agent ignores the field. Per org: limits.org_overrides[org].restoreOneTrip (true/false) wins over this. OFF = the guest is asked as before.' },
  'flags.restore_defer_guest_chores': { type: 'boolean', default: false, category: 'flags', description: 'PERF: once a create restored from a stateful capture (restore_clone) is done, the host starts the guest\'s /tmp migration and baseline (host-agent guest_tmp.go, guest_baseline.go: shell scripts of a dozen or more processes) 1 s later instead of at once, past the create\'s first command; a sandbox deleted before then never runs them (host-agent guest_chores.go). The clock sync and the network keepalive still start at once. On Prod us-east (c100 burst, 2026-12-16) the first command started ~63-97 ms after the restore and answered at ~355 ms while the baseline started beside it answered at ~470-490 ms (p95 ~800): both share the VM\'s CPU quota, and the commands whose baseline was done early took a p50 163-182 ms against 393-400 for the others. The upkeep\'s effect (sysctl floors, writeback limits sized to the disk rate, the guard, the /tmp flush setting) is the same, a second later. Takes effect on hosts whose agent has guest_chores.go; an older agent ignores the field. Per org: limits.org_overrides[org].restoreDeferGuestChores (true/false) wins over this. OFF = the upkeep starts beside the first command, as before.' },
  'limits.sandbox_burst_storm_creates': { type: 'number', default: 8, min: 2, max: 1000, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of creates, got ${j(v)}`), category: 'limits', description: 'Burst vCPUs (limits.org_overrides[org].sandboxBurstVcpus, and browserBurstVcpus for its browsers) and burst RAM (sandboxBurstRamMb) are not given to a create that arrives while this many or more creates of its org, itself included, are under way on its control-plane process (a create storm, createStorm.ts: its create requests in flight, or its creates that arrived in the last 2 s, the larger): it restores the plain capture and its cold boot asks for no burst vCPUs, and it is placed, admitted and booted at the RAM it asked for (a burst of 100 creates at 16 GiB each would not place). A loop that creates one sandbox and waits for it before the next is a storm only past this many arrivals in 2 s (creates under 250 ms apart at the default). A burst VM restores more guest vCPUs per create, which costs the storm\'s own time to first exec when 100 arrive at once (Prod bench-lab c100, 2026-12-15: tti score 59.8-72.2 with the burst against 74.7-76.6 without). Single-sandbox workloads create 1 to 5 at a time and keep the burst. Every org without the grant is unaffected.' },
  'flags.restore_cpu_headroom_cpus': { type: 'number', default: 2, min: 1, max: 4, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of CPUs, got ${j(v)}`), category: 'flags', description: 'The CPUs flags.restore_cpu_headroom adds to a restoring VM\'s scope cap until its prefault is done (host-agent caps it at 4). The prefault sweep and the fault handler used ~1.2 CPUs together in a 2 vCPU browser restore on Prod us-node1 (2026-12-14), so 2 leaves the vCPUs their whole share.' },
  'flags.template_densify': { type: 'boolean', default: false, category: 'flags', description: 'After a template capture, the host rewrites its rootfs as a dense file (host-agent densify.go), so a burst of restores reflinks it in ms instead of queueing on the extent map (Dev: slowest clone 1,290 ms to 14 ms, 19 at once). Costs up to the rootfs size in disk per capture. Per org: limits.org_overrides[org].templateDensify (true/false) wins over this for that org\'s templates; platform templates follow this flag. OFF = captures stay sparse, as before.' },
  'flags.template_compact': { type: 'boolean', default: false, category: 'flags', description: 'PERF: after a template capture, the host rewrites its rootfs compact (host-agent densify.go compact-wanted): every hole kept, each data run in one allocation, so a burst of restores reflinks it in ms instead of queueing on the extent map. Loop XFS 2026-12-12: 1,734 extents to 37, one reflink 172 ms to 2.6 ms. Unlike flags.template_densify it never fills the holes: about no disk beyond the data it rewrites. A capture asked to densify (templateDensify) is densified as before. Per org: limits.org_overrides[org].templateCompact (true/false) wins over this for that org\'s templates; platform templates follow this flag. Captures made before it was on stay as they are until their next capture. OFF = no compact-only captures, as before.' },
  'flags.template_zero_holes': { type: 'boolean', default: false, category: 'flags', description: 'PERF: after a template capture, the host punches the memory image\'s all-zero page runs (16 pages or more, or at an edge of a data extent) to holes (host-agent template_zero_holes.go), before the image is visible to any restore. The image reads back byte for byte the same, and every restore\'s prefault (CH patches 0004/0007) skips holes, so it copies only the pages that hold something; a zero page the guest never touches is never allocated on the host. Prod us-node1 2026-12-15: the node22-us image held 110,080 data pages, 51,555 of them zeros (47%), and the prefault was ~44% of a restored VM\'s CPU in a c100 burst (336 of 770 ms per VM). Dev, c50 on a quiet 8-thread host: restoreClone TOTAL p50 549 to 324 ms. Per org: limits.org_overrides[org].templateZeroHoles (true/false) wins over this for that org\'s templates; platform templates follow this flag. Captures made before it was on keep their zeros until their next capture. OFF = images as CH writes them, as before.' },
  'templates.page_cache_warm': { type: 'json', default: {}, validate: validatePageCacheWarm, category: 'flags', description: 'PERF: templates whose capture keeps a warmed guest page cache, as {"<template id>": "<shell command>"}, e.g. {"tpl_01ABC…": "node -v"}. The seed baker runs the command in the builder before the capture and asks the host to keep the page cache (keepPageCache, like the browser templates), so a clone\'s first run of that runtime reads its pages from the shared memory image instead of its own reflinked disk (prod us-east 2026-12-24: a fresh node22-us clone\'s first `node -v` read ~22 MB in 188 major faults, 74-195 ms, the second 5 ms). Listing a template re-bakes its captures one host at a time (pageCacheRebakeStep). Default {} = off. Recommended command: drop and zero first, as the default prep does, then warm, so only the runtime\'s pages are added to the image: "sync; echo 3 > /proc/sys/vm/drop_caches; dd if=/dev/zero of=/dev/shm/.pt-zero bs=1M count=64 2>/dev/null; rm -f /dev/shm/.pt-zero; node -v >/dev/null". Re-bake outside client benchmark windows: the restore wake-up list (template_hot) is recorded again on the new image.' },
  'flags.browser_proxy_prestart': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a platform browser template is captured with its CDP proxy already started and parked (image.ts PROXY_PRESTART, guest/cdp-proxy.cjs): a create restored from it has its proxy listening within milliseconds of the release instead of starting node beside Chromium. us-east 2026-12-11: restore end to proxy listening ~350 ms of a cold create. Takes effect at each browser template capture (seedBaker builder env); captures made with it off keep starting the proxy after the release. Off: as before.' },
  'flags.browser_template_densify': { type: 'boolean', default: false, category: 'flags', description: 'PERF: the platform browser templates (no org, so templateDensify never reached them) get a dense rootfs on each host after their capture (host-agent densify.go, O_DIRECT). Prod 2026-12-11: the headless template rootfs had 2,338 extents, one reflink took 144 ms against 4 ms dense, and a browser burst on one us-east host queued restores to clone= p95 1,727 ms. Costs up to 10 GiB of disk per browser template per host. Captures made before it was on stay sparse until their next capture. Off: browser captures stay sparse as before.' },
  'flags.spawn_fewer_round_trips': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a create, clone or fork takes fewer sequential database round trips (prod: ~20 ms each). (1) The credit gate\'s ADMIT answer is reused per org (creditGateCache.ts), aged from when its query was SENT and never past 2 s of that, end to end (the create\'s p_credit re-check included; the same 2 s a create already reused its own answer for), refreshed in the background once it is 1 s old; a refusal or a failed lookup is never kept. An org that runs out, is suspended (postpaid orgs too) or is deleted is refused within 2 s on every control plane, and at once on the one that wrote the suspension, tombstone or postpaid change. (2) A create\'s template lookup is refreshed in the background once its 5 s cache entry is half way, so steady traffic stops paying the miss; no entry is ever served past 5 s, as before. (3) A create placed by an early reservation takes the host facts (region, snapshot presence, policy versions, pool) from the reservation statement\'s RETURNING instead of re-reading the host in its transaction, draws its vsock cid without a probe (the unique index and the retry arbitrate, as on the plain path) and leaves a name collision to the unique index (409 name_taken, as on the plain path). (4) The create response\'s region comes from the facts the create already holds instead of a read after COMMIT. (5) Clone and fork, once the source is loaded and authorised, send their pre-transaction reads together (each still judged at its place, in the same order; none for a memory fork), and their insert transaction in two flights: the spawn lock with the locked pool count, then the child row, its host command (built without re-reading the row it inserts) and its billing anchor with COMMIT; the first vsock cid without a probe, as in (3). (6) A create with an image reads its inline template (`inline-<hash>`) beside the credit gate instead of after it (the gate still refuses first), and keeps a READY one per org and name for 5 s from when its read was sent (api/templates.ts, THE INLINE LOOKUP CACHE); a kept answer is re-checked by the by-id template lookup the create makes anyway, and one gone, not ready or redirected since is read again, uncached; a delete in the same process drops it at once. OFF (default) = every one of these exactly as before. Per org: limits.org_overrides[org].spawnFewerRoundTrips (true/false) wins over this for that org.' },
  'flags.delete_settle_after_answer': { type: 'boolean', default: false, category: 'flags', description: 'PERF: DELETE /v1/sandboxes/:id answers once its own work is durable, not once the billing settlement behind it has run (api/sandboxes.ts, deleteSettlement.ts). Before it answers, as always: the row is tombstoned (deleted_at set, state stopping or deleted) with its secret bindings revoked and the host\'s sandbox.delete command queued, all in one COMMIT, so the sandbox stops counting against the org\'s pool and quotas and can never run again; and its sandbox.delete audit row is committed. What moves behind the answer is the terminal billing settlement, which already runs on the same connection right after that COMMIT: its interval still ends at deleted_at (fixed by the tombstone, not by when it runs), its fallback finalizer still runs when the one-batch settlement does not apply, and a failure is still left to the reconciler\'s close-out, as it is today; none of it was ever part of the answer (a failed settlement answered 200 too). The audit row goes first in that post-COMMIT batch instead of last, so the answer waits for it and not for the settlement. A shutdown waits for settlements still running (drainDeleteSettlements). Prod 2026-12-11: the settlement was >=100 ms of the EU DELETE (p50 160 ms) and >=48 ms of the us-east one (p50 94 ms). Only the accumulator settlement (billing.write_mode accumulators, the org\'s own caller); any other delete is as before. OFF (default) = every DELETE exactly as before. Per org: limits.org_overrides[org].deleteSettleAfterAnswer (true/false) wins over this for that org.' },
  'hosts.complete_pipelined_snapshot': { type: 'boolean', default: false, category: 'limits', description: 'PERF: the host\'s done report of a user snapshot (POST /v1/sandboxes/:id/snapshot) commits in ONE database round trip instead of four: the command\'s finalize and the snapshot\'s signed row go out with BEGIN and COMMIT in one flight (api/hosts.ts completeSnapshotInOneTrip). The route waiting on it is woken by that commit. Only the completion of a snapshot this control plane enqueued for an org with the setting is tried (snapshotCaptureHint.ts), once; a command row that does not match the route\'s facts, a duplicate or a late report rolls back and takes the ordinary path. OFF (default) = every snapshot completion exactly as before. Per org: limits.org_overrides[org].completePipelinedSnapshot (true/false) wins over this for that org.' },
  'flags.api_key_auth_one_read': { type: 'boolean', default: false, category: 'flags', description: 'PERF: an API key whose cached row has expired (the per-process credential cache, authCache.ts, 30 s) is read with its creator\'s membership and ban state in ONE statement (api_keys LEFT JOIN bauth_member, bauth_user) instead of three in a row (prod: ~14 ms each, on every key once per 30 s per control plane, holding an auth slot and a request-pool connection). The three rows land in the same cache entries the three reads filled, with the same TTLs; one is not stored when any credential eviction ran while the statement was out (authCache.ts note 3a). Revocation, expiry, membership removal and a ban are judged exactly as before, from the same rows. OFF (default) = the three reads, as before. Per org: limits.org_overrides[org].apiKeyAuthOneRead (true/false) wins over this, from the second read of a key in a process (the first read of a key does not know its org yet and follows this flag).' },
  'flags.sched_burst_spread': { type: 'boolean', default: false, category: 'flags', description: 'A burst of creates spreads over the fleet (scheduler.ts reserveSpread): placement reads every candidate host with its ranking keys, then chooses in the control plane, counting in each host\'s in-flight depth the creates this process has placed there whose host commands are not committed yet, and reserves the chosen host with the same gates and atomic capacity re-check. Locality still ranks first and the RAM/CPU lottery still breaks ties. OFF = placement is the one-statement pick as before, which a burst that arrives within one spawn transaction places on the lottery alone (Dev: 19 of 20 creates on one host). Costs one extra read per create while on, and an org that has it skips the collapsed terminal create path. Per org: limits.org_overrides[org].schedBurstSpread (true/false) wins over this for that org\'s creates.' },
  'flags.sched_burst_spread_adaptive': { type: 'boolean', default: false, category: 'flags', description: 'The burst-spread pick (flags.sched_burst_spread) only for creates that arrive in a burst: a create takes it when another create of the same org is in flight in this control-plane process: arrived, and its spawn transaction not yet ended (scheduler.ts noteCreateArrival; one that never ends stops counting after 30 s). A lone create, every create of an org that creates one at a time however fast, and the first create of a burst keep the one-statement pick and the collapsed spawn transaction, so they cost nothing extra; the rest of the burst spreads over the fleet instead of piling on the lottery host. An org\'s explicit schedBurstSpread true/false still wins, and flags.sched_burst_spread on still spreads every create.' },
  'flags.org_ram_overcommit': { type: 'boolean', default: true, category: 'flags', description: 'Kill switch for the per-org RAM overcommit (limits.org_overrides[org].ramOvercommit, a factor 1-2, unset for every org by default). While on, a create of an org with the factor may place on a host while ram_allocated_mb + its ram_mb <= ram_total_mb x the host\'s RAM ratio x the factor; every other org, and every other placement path, keeps factor 1. Only that room check changes: the sandbox is still booked and billed at its full ram_mb, and the measured memory gates (overcommit.host_ram_refuse_pct, overcommit.vm_slice_refuse_pct) still refuse a host for every create. OFF = every org is placed at factor 1, whatever its override says.' },
  'flags.hot_pause': { type: 'boolean', default: false, category: 'flags', description: 'The hot pause (apps/api/src/hotPause.ts), for the orgs granted it: limits.org_overrides[org].hotPause, whole seconds up to 60, unset for every org by default. Both are needed: this flag on, and the org\'s grant. While on, POST /v1/sandboxes/:id/pause of a granted org asks the host to pause the VM\'s vCPUs in place instead of writing a memory image and stopping it: the pause answers `stopped` as before, with memory_saved null (nothing is saved yet), memory_in_place true and hot_pause_until; a resume inside the window runs the same VM again without a restore, and when the window ends (or the host needs the memory, its agent restarts, or any other command for the box arrives) the host runs exactly the stop the pause would have been. The box counts as stopped for billing (compute stops at the pause) and for every client, and keeps its host\'s cpu, RAM and disk booked until the host reports that stop done (at most 20 minutes past the window when no report comes); GET shows the stop\'s memory_saved then. Not for GPUs, volume mounts, cells or a memory "discard" pause. Needs host agents with hot pause (an older one ignores the ask and stops as before). What is kept: before the pause the host syncs the guest\'s disk (a guest that cannot sync in time stops as before); until the window ends the memory is only in the paused VM, so a host crash or that VM\'s hypervisor dying inside the window loses the memory and at most the writes of the milliseconds between that sync and the pause (the disk as of the sync is kept: the next start cold-boots, memory_saved false), where today\'s pause has the memory on disk at once. A host going down cleanly (a reboot, a poweroff) has its hot pauses spilled by the agent before the VM scopes stop, within the agent\'s 45 s drain; an agent restart (a roll) or crash keeps the paused VM (adopted). A command that needs the box stopped while its stop rolls back fails (retried), the memory kept in the paused VM. OFF (default) = every pause stops as before, whatever the org grants say; turned off, hot pauses in force run out on their own (60 s at most). Enable for one org: PUT /internal/admin/config/flags.hot_pause {"value":true}, then PATCH /internal/admin/org-overrides/<org> {"set":{"hotPause":30}}.' },
  'flags.hot_resume_fast': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a client\'s POST /v1/sandboxes/:id/resume (served by /start\'s handler: flags.resume_via_start or the org\'s resumeViaStart) or POST /:id/start of a hot-paused box (hotPause.ts) takes /start\'s fast path instead of going back to /resume\'s own handler: its claim takes the box only while it is still hot-paused, and its command is published in the same flight, behind the claim, without booking the host again (the pause still holds the box\'s room, so nothing is booked twice), and its host\'s running report may commit in one round trip (hosts.complete_pipelined). Local count (scripts/cp-roundtrips.ts, resume_hot): 14 sequential database round trips before the host is asked + 6 in its report, against 2 + 1. Anything else (the window ended before the claim, the host gone or unready, a guest-address conflict, a volume, a secret binding or a scratch disk, the org pool, a memory fork) goes back to /resume\'s own handler, which decides as today. Never for the control plane\'s own in-process starts (no client mark, server.ts clientRequest), a host key or an operator acting across orgs. Per org: limits.org_overrides[org].hotResumeFast (true/false) wins over this. OFF (default) = a hot-paused box resumes through /resume\'s own handler, as before.' },
  'flags.user_denied_evidence': { type: 'boolean', default: false, category: 'flags', description: 'KRTX-5495: attach up to 5 aggregate refusal classes to user_denied alerts from the same SQL snapshot as the count. Fixed category, status, resource class, general/dedicated pool class, fallback and count only; no identities, raw actions, reasons or pool names. Does not change paging or grouping. Read by each regional alert-cron from app_config.' },
  'flags.guest_unreachable_evidence': { type: 'boolean', default: false, category: 'flags', description: 'Attach up to 3 affected sandbox/host IDs, missed probe counts and probe timestamps to guest_unreachable alerts. No guest text, names or metadata blobs. Does not change paging, grouping or recovery. Read by each regional alert-cron from app_config.' },
  'flags.ptxp_enabled': { type: 'boolean', default: false, category: 'flags', description: 'PTXP, the Platinum Experience (the ptxp CLI, `pt box`, /ptxp on the web, docs/internal/ptxp.md). Off: PTXP is invisible — its API surface (POST /v1/sandboxes/:id/layout) answers 404, its web pages, installer and releases answer 404, and the CLIs refuse to start. GET /v1/auth/me features.ptxpEnabled reports it for the caller\'s org. Per-org: limits.org_overrides[orgId].ptxp = true enables one org while this is off, false disables one org while it is on. Generic sandboxes and volumes are never gated by it.' },
  'flags.vol_prewarm_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. Volume prewarm (P4). Dormant; per-org volPrewarm stays.', internal: true },
  'flags.vol_l2_enabled': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. Volume blocks through the regional L2 (policy.l2). Rollout switch (on in production since 2026-11-06): flip the code default, then delete.', internal: true },
  'flags.vol_fast_commit_ack': { type: 'boolean', default: false, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else off. Commit ack once blocks are on L1 + L2 (policy.fastAck). Rollout switch (on in production since 2026-11-06): flip the code default, then delete.', internal: true },
  'flags.archive_skip_tarball_when_refs': { type: 'boolean', default: false, category: 'flags', description: 'Stop WRITING archive/<id>.tar.zst when the sandbox already carries a complete, current stop-snapshot in the CAS. Writes nothing new; deletes nothing that exists — that is flags.archive_tarball_reap_enabled, which is separate on purpose so this half can go on without arming any deletion. Measured 2026-09-25: 8,628 of 10,695 archives in one week (80.7%) already had complete refs, 17.77 TiB of duplicate writes against 21.5 TiB of weekly intake. Still requires every host to advertise unarchiveRefsV; the control plane attaches no refs while any lags, so the tarball is written as before. Each refusal on the host falls back to the tarball too.' },
  'flags.archive_tarball_reap_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Let the archive-tarball reaper DELETE prod/archives/<id>.tar.zst for archived sandboxes that carry complete, current snap_refs. OFF is a hard stop, not a dry run — the reaper returns without listing. Deletion is IRREVERSIBLE: the bucket has no lifecycle rule and versioning was never enabled, so the tarball is the only copy unless the refs restore. Every host must advertise unarchiveRefsV >= the CP constant first; the reaper refuses the whole fleet otherwise. Turn on only after reading a dryRun plan. Coupled to chunks-trash retention — see archiveTarballReap.ts.' },
  'flags.archive_drop_memory': { type: 'boolean', default: false, category: 'flags', description: 'Let the archive memory drop (archiveMemoryDrop.ts) stop referencing the guest-RAM image (memory.manifest) of archived sandboxes older than storage.archive_drop_memory_after_days, so the CAS chunk sweep reclaims it. Such a box then unarchives DISK-ONLY: its rootfs is restored from the CAS and cold-booted, and its processes and in-memory state are gone. Measured 2026-11-05: ~35 TB of the 46 TB live chunk set is RAM of archived boxes; 16 unarchives against 4,913 archives in 7 days. OFF is a hard stop: the pass returns before any query. On, it still writes nothing while storage.archive_drop_memory_dry_run is true (the default) — it only logs which rows it would change. Needs every host at unarchiveRefsV >= 2; at most storage.archive_drop_memory_per_pass rows per 10-minute pass; each row only after its descriptor, rootfs manifest and sidecar answer in S3. The dropped key is kept on the row (snap_refs_mem_dropped_key): POST /internal/admin/archive-memory/restore puts it back while its chunks still exist (turn this flag off first). Tarballs and backups of a disk-only row are kept.' },
  'flags.archived_backup_reap_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Let the storage-reclaim loop DELETE prod/backups/<id>.tar.zst for ARCHIVED sandboxes that carry complete, current snap_refs which resolve in S3. The backup is the third copy of an archived box (tarball and CAS refs are the other two) and no automatic path reads it; only an explicit restore-from-backup would, and that is a cold boot from an older rootfs. Measured 2026-09-29: 52.2 TiB. Deletion is IRREVERSIBLE (no lifecycle, no versioning). Same fleet gate as flags.archive_tarball_reap_enabled. A row without refs keeps its backup.' },
  'flags.cas_trash_purge_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Let the nightly CAS sweep DELETE chunks-trash/ objects that no live manifest references and that have sat in trash at least 7 days, in DeleteObjects batches of 1,000. Trash otherwise only grows: the sweep MOVES orphans there and nothing empties it (18.8 TiB on 2026-09-29). A chunk any live manifest references is never purged, and manifests published during the pass are re-read before every batch. IRREVERSIBLE. Read POST /internal/gc/cas-sweep?dryRun=1 (trashPurgeable) first. Also on while storage.org_erasure is on. PT_CAS_TRASH_PURGE=1/0 overrides both.' },
  'flags.bill_volumes': { type: 'boolean', default: false, category: 'flags', description: 'Meter Volumes (v1: unique stored bytes, as the daily block sweep measured them plus uploads since, refreshed hourly). Projected from billing.mode: always on. Snapshotted into volume_billing_config_epochs.', internal: true },
  'flags.fork_stop_keeps_memory': { type: 'boolean', default: false, category: 'flags', description: 'A browser (its sandbox is a warm fork, restored from the browser template\'s memory image) stops with a memory image like any other sandbox, instead of disk-only, so its resume restores memory (Chromium and its open tabs alive) rather than cold-booting. Browsers only: other warm forks (Kortix pool forks of up to 8 GiB) keep disk-only stops unless their org has stopKeepsForkMemory (flags.sandbox_fork_stop_keeps_memory). The host still falls back to disk-only when it cannot confirm the restore finished loading memory, or the fork carries no restore marker. A stop that asks memory "discard" never keeps it. Needs host agents with keepForkMemory (hosts.metadata.forkKeepMemoryV); older hosts ignore it.' },
  'flags.volumes_follow_placement': { type: 'boolean', default: false, category: 'flags', description: 'Volumes go where the org\'s sandboxes go, for an org whose region-less sandboxes land in a region other than the one serving api.platinum.dev. A POST /v1/volumes (or the create half of PUT /v1/volumes/{v}) that names no region is made in the region of the org\'s default template (limits.org_overrides[org].defaultTemplate, where its region-less sandboxes land) when the org may use that region, forwarded there whole (regionalCreate) with the caller\'s own credential, after the name is checked against this region and the volume directory. Every later /v1/volumes/vol_… call that reaches a control plane which does not hold the volume is forwarded to the region the volume directory names (crossRegionProxy.ts volumeRegionRouter), and so are a PUT open of a name, and a scoped POST /v1/volumes/s3-credentials, for a volume another region holds, instead of 409 volume_in_other_region; a volume:<id> API key passes the scope gate for its own id. Not moved: a temporary volume (made where the call lands, so a sandbox elsewhere still cannot mount it), an in-process call, a bare admin token. Not forwarded: other calls by name (409 volume_in_other_region with the api_url, as before), GET /v1/volumes and /limits (this region\'s volumes only), and the volume S3 API on this host (a bucket in another region is not found here; a scoped credential is minted with its own region\'s endpoint); max_volumes counts each region on its own. Prod 2026-12-13: an org with a us-east default template scored 0 on the volumes bench through api.platinum.dev (its volumes landed in eu-west, its sandboxes in us-east: 404 volume_not_found). Per org: limits.org_overrides[org].volumesFollowPlacement (true/false) wins over this. OFF = a region-less volume is made by the control plane that serves the call and a call about a volume held elsewhere answers 409 volume_in_other_region, as before.' },
  'flags.mcp_hosted_lean_default': { type: 'boolean', default: false, category: 'flags', description: 'The hosted MCP endpoint (POST /mcp, mcpHttp.ts) registers only the sandbox, volumes and runners toolsets for a request that names no ?toolsets=. Browser and secret tools load on request (?toolsets=sandbox,volumes,runners,browser,secrets, or ?toolsets=all). Every tool description and input schema enters the model\'s context on each turn: measured on Dev 2026-12-15, the default grant registered 47 tools, about 40 KB, and the browser area was 45% of it (22 tools) while browsers are off for most orgs; secret tools always answer 403 to an OAuth sign-in. Per org: limits.org_overrides[org].mcpHostedLeanDefault (true/false) wins over this. OFF = a request without ?toolsets= registers every toolset, as before.' },
  'flags.agent_profiles': { type: 'boolean', default: false, category: 'flags', description: 'Agent profiles: named sets of AI keys and settings per coding agent (/v1/secrets/profiles, `profile` on POST /v1/sandboxes, the dashboard Agents page). OFF (default) = the feature is invisible: its routes answer 404 as any unknown path, `profile` on a create is dropped like any unknown field, attaching secrets works as before profiles existed, and the dashboard shows no Agents page (GET /v1/auth/me features.agentProfilesEnabled). Sandboxes already created with a profile keep their keys. Per org: limits.org_overrides[org].agentProfiles (true/false) wins over this; no admin bypass.' },
  'flags.chatgpt_sign_in': { type: 'boolean', default: false, category: 'flags', description: 'Agent profiles may connect a ChatGPT plan for Codex and OpenCode: "Sign in with ChatGPT" (device code; the control plane keeps the refresh token and refreshes centrally) or a pasted ChatGPT access token. The sandbox only ever holds a placeholder, swapped on requests to chatgpt.com. OFF (default) = the providers are not listed, cannot be connected, and a profile that has one creates sandboxes without it; logins already stored keep refreshing. Needs agent profiles on for the org too (flags.agent_profiles). Turn on only once OpenAI or legal has confirmed a hosted platform may offer this. Per org: limits.org_overrides[org].chatgptSignIn (true/false) wins over this.' },
  'flags.image_creates_follow_placement': { type: 'boolean', default: false, category: 'flags', description: 'Sandbox creates from an image go where the org\'s other sandboxes go. A POST /v1/sandboxes with `image` that names no region and no template is made in the region of the org\'s default template (limits.org_overrides[org].defaultTemplate, where its region-less sandboxes land; GET /v1/me create_region names it when the org has one) when the org may use that region, forwarded there whole (regionalCreate) with the caller\'s own credential before any image build; that region builds or reuses its own inline template (inlineTemplateName names one per region). Not moved: a create that names a region or a template, an org with no default template of its own (the environment\'s default is not followed), a default template in this region, a body with any field beyond the neutral ones the TypeScript SDK learns creates for (volumes, root_volume, parent_id, pool, runtime, runner, worker, GPUs, any unknown field), a sandbox:<id> key\'s create (its parent is here), a create with an Idempotency-Key (its record is per region), an in-process create (the compat layers, the browsers service), a request that already hopped, a bare admin token. Prod 2026-12-15: an org with a us-east default template had every image create made in eu-west through api.platinum.dev, so each create and exec from a US client crossed the Atlantic. Per org: limits.org_overrides[org].imageCreatesFollowPlacement (true/false) wins over this. OFF = an image create that names no region is made in the region of the control plane that serves it, as before.' },
  'flags.guest_srso_microcode': { type: 'boolean', default: false, category: 'flags', description: 'Guests: a cold boot or template capture of a plain sandbox boots its guest kernel with spec_rstack_overflow=microcode (hostCommandPolicy.ts withGuestSrso, host-agent guest_srso.go): on SRSO-affected AMD hosts (Zen 3/4) the guest keeps the IBPB-extending microcode and drops Safe RET, which makes every guest syscall about 3x cheaper (a 512 B read+write pair 880 -> 298 ns on an EPYC 8434P). The guest kernel loses its defence against its own unprivileged processes; the host keeps its own SRSO mitigation and KVM its IBPB between VMs, so isolation between tenants and from the host is unchanged. Never for browsers (a browser sandbox, or the capture of a browser template): Chromium runs as an unprivileged guest user in front of root-only secrets. One org: limits.org_overrides[orgId].guestSrsoMicrocode (true or false wins over this), which reaches that org\'s cold boots and the captures of its own templates; a create that restores a platform template (and a seed-baker pool sandbox) gets the mode that template was captured with, which this flag decides. A capture keeps its mode until it is re-captured: turning this off re-captures nothing (hosts[].metadata.snapshotTemplates[].guestSrso names the captures that carry it). A host without the microcode adds nothing. Only cold boots and captures read it: a running or restored guest keeps the kernel it booted with. Default off.' },
  'flags.sandbox_fork_stop_keeps_memory': { type: 'boolean', default: false, category: 'flags', description: 'A warm fork that is not a browser (a sandbox restored from a stateful template\'s memory image) stops with a memory image like any other sandbox, instead of disk-only: its stop answers memory_saved true and its next start resumes its processes (restore "memory") rather than cold-booting the kept disk with every process gone. It costs what any sandbox\'s stop costs: a RAM-size memory image written to the host\'s data disk and uploaded to object storage (a disk-only fork stop writes none), and a stop soon after the restore waits for its background prefault (inside the stop\'s RAM-derived deadline). The host still stops disk-only when it cannot confirm the restore finished loading memory, when the fork carries no restore marker, or on a low data-disk reserve. Browsers keep following flags.fork_stop_keeps_memory. A stop that asks memory "discard", or of a hung guest, never keeps it. Per org: limits.org_overrides[org].stopKeepsForkMemory (true/false) wins over this. Needs host agents with keepForkMemory (hosts.metadata.forkKeepMemoryV); older hosts ignore it. OFF (default) = those stops stay disk-only, as before.' },
  'flags.browser_agent_compat': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: compatibility with agent CDP clients such as agent-browser, for every new browser (browsers/image.ts AGENT_COMPAT_ENV, guest/cdp-proxy.cjs AGENT_COMPAT, browsers/service.ts). Three changes, all measured on Dev 2026-12-05 with agent-browser 0.45.0. (1) Input focus: the guest\'s CDP proxy sends Emulation.setFocusEmulationEnabled on a page\'s session just before the first input, screenshot or screencast a client sends there, so a tab that is not in front draws and takes the click at once (off: 5073 ms per click and 3664 ms per screenshot on a tab behind another, Chromium\'s 5 s fallback). The page reads visible and focused while that client is attached, as a tab a person switched to does. (2) Upload paths: DOM.setFileInputFiles naming a path that is not a readable file on the browser\'s machine is answered with an error that says to write the file there first (off: Chromium sets a 0-byte file under that name and answers success). (3) A browser restored from the template\'s image answers its create once Chromium answers a client\'s upgrade (off: the create answers first and the first upgrade waits 1.6-6.5 s for Chromium, past agent-browser\'s 5 s connect deadline). (1) and (2) are not in browsers created with console_events (their relay is byte for byte); restricted browsers refuse uploads by path anyway. Read at each create; a browser keeps what it got. Per-org: limits.org_overrides[orgId].browserAgentCompat = true enables one org while this is off, false disables one org while it is on.' },
  'flags.apps_enabled': { type: 'boolean', default: false, category: 'flags', description: 'EXPERIMENTAL on-demand app deployments (/v1/apps). OFF = the namespace 404s for everyone. ON = only for the organizations granted it: limits.org_overrides[orgId].apps = true, or a number, which also caps how many apps it may have.' },
  'flags.agents_enabled': { type: 'boolean', default: false, category: 'flags', description: 'EXPERIMENTAL Managed PI (/v1/agents, /v1/sessions): hosted PI agents, one disposable sandbox per session with its messages and files on volumes (agents/, packages/pi-worker, docs/internal/hosted-agents.md). OFF = both namespaces and /agent-worker/v1 404 for every org without a grant. limits.org_overrides[orgId].agents = true turns one org on while this is off; = false turns one org off while this is on. ON = every other org, admins always.' },
  'agents.provisioner': { type: 'string', default: 'platinum', validate: (v) => (v === 'platinum' || v === 'local' ? null : 'must be platinum or local'), category: 'agents', description: 'Where sessions run. platinum (default): a sandbox per session, built from the agent image with the pi-worker added, on a state volume and a workspace volume. local: a worker process on the control plane host with directories as its volumes, for development and tests only; refused when PT_PRODUCTION=1.' },
  'agents.test_model_enabled': { type: 'boolean', default: false, category: 'agents', description: 'Let an agent use the scripted test model (model.provider platinum-test, packages/pi-worker/src/testmodel.ts): deterministic turns with no model account, for the dynamic checks on dev and the load lane. OFF (default): such an agent is refused at create and update.' },
  'agents.worker_api_url': { type: 'string', default: '', category: 'agents', description: 'The control plane URL a session worker calls (/agent-worker/v1). Empty: PT_PUBLIC_API_URL, else https://api.platinum.dev.' },
  'flags.browsers_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Platinum Browsers (/v1/browsers): a headless Chromium per browser, each in its own sandbox, reached over CDP through a private preview URL. OFF = the namespace 404s for everyone and the dashboard hides the tab. ON = every org, admins always; limits.org_overrides[orgId].browsers = false switches one org off. Turning it on also builds the browser template if it is missing (about 1-2 min).' },
  'flags.browser_exit_race': { type: 'boolean', default: false, category: 'flags', description: 'Exit race for managed-proxy browsers (browsers/exitRace.ts), and a bounded exit check. On: a POST /v1/browsers with proxy {type: "managed"} and no profile_id asks the residential provider for fresh sessions from the control plane at the start of the create: two at once, two more after 1.5 s if neither answered. Through each it opens CONNECT + TLS to www.cloudflare.com:443 and GETs /cdn-cgi/trace (the exit\'s IP and country). The first answer from the asked country is the browser\'s exit (one from another country only when none from it answered); the others are closed and never used. Its answer is the exit check: exit_ip is always recorded and no lookup runs in the guest. No exit within 4 s fails the create with 502 proxy_exit_unreachable naming the country and what each try saw. It runs beside the restore; the host\'s first grant waits for the winner at most 4.5 s from the create\'s start. A browser from a saved profile keeps the profile\'s exit: its guest runs the lookup and the check side by side, each within 6 s, instead of one after the other with 15 s each. Measured on Dev 2026-12-05 (managed US, emulated with two browsers per race): keeping the faster of two exits cut the first navigation\'s commit p50 1717 -> 1165 ms headless, p90 9085 -> 2153 ms headful. Off (the default): every create keeps its own session and today\'s check. Per-org: limits.org_overrides[orgId].browserExitRace = true enables one org while this is off, false disables one org while it is on.' },
  'flags.browser_bfcache': { type: 'boolean', default: false, category: 'flags', description: 'The back/forward cache for new browsers (browsers/image.ts BFCACHE_ENV): the create puts PT_BROWSER_BFCACHE=1 in the guest env and the supervisor starts Chromium without --disable-back-forward-cache, as stock Chrome runs, so a back or forward to a page that allows it is restored from memory instead of loaded again. Measured on Dev (2 vCPU, the third-party throughput benchmark\'s 50-action session, 30 pairs): every back a restore, the wait after it 402 -> 218 ms, actions/s 2.931 -> 3.014 (paired 1.025, 95% CI 0.995-1.058), p95 session 21.3 -> 19.4 s, each screenshot 311 -> 344 ms; no action failed. Off (the default): every browser starts Chromium with the switches it had before. A browser keeps what it was created with; a warm pool keeps the org\'s browsers with it apart (warmPool.ts poolClass). Per-org: limits.org_overrides[orgId].browserBackForwardCache = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_proxy_saver': { type: 'boolean', default: false, category: 'flags', description: 'Residential bytes saver for browsers on a managed proxy (browsers/proxy.ts SAVER_SWITCHES): Chromium starts with its own background fetches (the component updater and GCM, its push channel) pointed at a closed port in the guest, so they never cross the residential exit. Pages see the same browser: no Blink setting and no --disable-features (the template\'s own list stays the one Chromium keeps). Read at each create (the switches ride on the create\'s env), so it applies to browsers created after a change. OFF = every org, unless limits.org_overrides[orgId].proxySaver = true; ON = every org, unless that override is false.' },
  'flags.browser_proxy_saver_ads': { type: 'boolean', default: false, category: 'flags', description: 'Sub-flag of the residential bytes saver (flags.browser_proxy_saver): a browser that has the saver also never sends requests to a built-in list of ad, ad-measurement and analytics-beacon hostnames (browsers/adHosts.ts). They resolve to an address inside the guest (its /etc/hosts), so the request fails at once and nothing crosses the residential exit. A page can tell those requests failed, as for any person\'s ad blocker, which is why it is a flag of its own. No effect without the saver. Read at each create. OFF = every org, unless limits.org_overrides[orgId].proxySaverAds = true; ON = every org, unless that override is false.' },
  'browsers.solve_captchas_per_hour': { type: 'number', default: 20, min: 0, max: 10000, category: 'limits', description: 'Browsers: how many browsers with solve_captchas one organization may create in any hour in a region (browsers/service.ts), deleted ones included; browsers live in their region\'s database, so each region counts its own. Past it a create answers 429 solve_captchas_rate_limited with Retry-After. Each such browser clicks at most 10 CAPTCHA checkboxes an hour (guest/captcha-solver.cjs), so this bounds an organization\'s clicks as well. 0 = no solve_captchas creates.' },
  'flags.browser_display_stream': { type: 'boolean', default: false, category: 'flags', description: 'A headful browser\'s display stream (browsers/rfbScope.ts, docs/internal/browser-live-view-display.md): a live link\'s screen_url, the whole window as RFB in a WebSocket for noVNC, which the dashboard and the live page show instead of CDP screencast frames (a key took 31 ms to reach the screen against 110 ms, about 32 frames a second against 13, on Dev). Off: POST /v1/browsers/:id/live-url answers screen_url null, the stream\'s path refuses every live link (verdict live-screen-off), and every view keeps the screencast. Headful browsers draw on the same display either way (Xvnc on a Unix socket in the guest). Per-org: limits.org_overrides[orgId].browserDisplayStream = true enables one org while this is off, false disables one org while it is on.' },
  'flags.browser_fast_cdp_connect': { type: 'boolean', default: false, category: 'flags', description: 'PERF (server.ts preview WebSocket upgrade, browsers/liveRelay.ts earlyCdpReads): a CDP connection to a browser waits for fewer sequential database round trips. When the upgrade carries a preview token this control plane signed for the sandbox its Host names (checked by its HMAC before anything is read), the token\'s revocation read (previewRevocation.ts) starts beside the route read instead of after it, and for the CDP port the read of the handoffs the connection waits for (liveRelay.ts ensureFresh, when the last one is over 1 s old) starts then too, instead of after both. Every verdict is unchanged: the route, the token, its revocation and the handoffs are judged in the same order, from reads made for this request; only when the reads are sent moves. The route cache (1 s) is not touched. A connection after a second with no CDP socket open on the process: 5 round trips before, 3 after; with its route and handoffs fresh, 1 (sandboxProxy.fastCdpConnect.int.test.ts). OFF (default) = as before. Global: the decision is made before the request\'s org is known.' },
  'browsers.default_platform': { type: 'string', default: 'linux', validate: validateBrowserPlatform, category: 'limits', description: 'Browsers: the operating system a new browser\'s fingerprint presents (browsers/fingerprint.ts) when its create names no fingerprint.platform and its profile is pinned to none: linux (the default), windows or mac ("macos" is read as mac). Read at each create, and shown by GET /v1/browsers/limits as default_platform. A saved profile keeps the platform of the first browser saved into it (browser_profiles.fingerprint), so changing this never moves a saved login to another machine; profiles saved before the pin existed are pinned to linux (migration 0228). An explicit fingerprint.platform on a create always wins.' },
  'browsers.camo_wave3': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: camouflage wave 3 for every new browser (browsers/image.ts CAMO_ENV, guest/stealth.cjs ptStealth3). On: Chromium starts without --disable-popup-blocking, --disable-ipc-flooding-protection, --autoplay-policy=no-user-gesture-required, --hide-scrollbars, ThirdPartyStoragePartitioning in --disable-features and WebMCPTesting, so popups and unmuted media need a gesture as in Chrome (Playwright and Puppeteer evaluate with one); the init script keeps native error frames (CreepJS: 204 lies to 0 on Dev), answers the drawn GPU\'s WebGL limits and the drawn machine\'s heap limit, and the fingerprint draws 4 cores (8 on macOS) and GPUs that ship with such a CPU. Off (the default): every browser as before, its switches and init script byte for byte. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].camoWave3 = true turns one org on while this is off, false turns one org off.' },
  'browsers.camo_wave4': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: camouflage wave 4 for every new browser, on top of wave 3 (a browser with it gets everything browsers.camo_wave3 gives, whatever that flag says). On: the CDP proxy takes a client library\'s own names out of what a page can read in a stack (Playwright\'s UtilityScript class, Puppeteer\'s pptr: script URLs: rebrowser\'s sourceUrlLeak and native-tampering checks name the library from them), and a Windows or macOS fingerprint\'s CompressionStream gzip header names that OS (zlib\'s OS byte 10 or 19, not the guest\'s Unix 3: fingerprint-scan.com reads it). Off (the default): every browser as wave 3 or main make it, byte for byte. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].camoWave4 = true turns one org on while this is off, false turns one org off (it then gets wave 3 only if browsers.camo_wave3 or its camoWave3 grant says so).' },
  'flags.browser_human_like': { type: 'boolean', default: false, category: 'flags', description: 'Browsers that read like a person\'s (#4094): a create passes PT_BROWSER_HUMAN=1 and the guest\'s CDP proxy gives the page Chromium starts with the keyboard focus (Page.bringToFront once per Chromium; a page loaded in the start tab read document.hasFocus() false), gives a client\'s Input.dispatchMouseEvent with no force a mouse\'s 0.5 (pointerdown read pressure 0), and a headful Chromium starts with no fork on its display wait. Off: the guest runs as before. Per-org: limits.org_overrides[orgId].browserHumanLike = true enables one org while this is off, false disables one org while it is on. Read at create.' },
  'browsers.default_idle_timeout_minutes': { type: 'number', default: 0, min: 0, max: 43200, category: 'limits', description: 'Browsers: the idle_timeout_minutes a POST /v1/browsers gets when it names none (browsers/limits.ts). 0 (the default) = never paused for idleness, as before. One org (or its tier) gets its own with limits.org_overrides[org].browserIdleTimeoutMinutes or limits.tiers[tier].browserIdleTimeoutMinutes, 0 included. A create that names one always keeps it. Idle means no preview request and no CDP frame in either direction.' },
  'flags.browser_action_speed': { type: 'boolean', default: false, category: 'flags', description: 'Browser action speed for new browsers (browsers/guest/cdp-proxy.cjs part 9, cdp-filter.cjs answerPassesAsIs; the create puts PT_BROWSER_ACTION_SPEED in the guest env). On: a client\'s Page.captureScreenshot that asks for PNG (or names no format) and names no optimizeForSpeed gets optimizeForSpeed, so Chromium encodes it with its fast zlib setting: the same pixels in a larger file, captured in about 40% less time (Dev 2026-12-05, Chromium alone in the guest: a Wikipedia viewport 251 -> 150 ms, a full page 1380 -> 857 ms). A restricted browser\'s filter passes a data-only answer (a screenshot\'s base64) on without parsing it; every other message is read as before. And a new document\'s named worlds (a client\'s utility world, Playwright\'s or Puppeteer\'s) are told to the client (Runtime.executionContextCreated, which the proxy reports itself) as soon as Chromium names them, before the main world, whose three reads wait behind a loading page\'s work: the third-party throughput benchmark\'s own test, its three waits for the heading 1409 -> 1256 ms and actions/s 3.22 -> 3.43 (Dev 2026-12-07, fresh browsers, 39 pairs on the same articles). Nothing a page can see changes. Off (the default): every browser as before. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserActionSpeed = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_lean_launch': { type: 'boolean', default: false, category: 'flags', description: 'The lean launch for new browsers (browsers/image.ts LEAN_ENV, LEAN_DISABLED_FEATURES; the create puts PT_BROWSER_LEAN in the guest env): Chromium starts with the omnibox popups as WebUI pages off (WebUIOmniboxPopup, WebUIOmniboxAimPopup), so no top-chrome WebUI renderer is loaded at each start for an address bar no client of a headless browser types into. Nothing a page can read changes; a person typing in a headful browser\'s address bar gets Chromium\'s native popup. Off (the default): every browser starts Chromium with the switches it had before, byte for byte. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserLeanLaunch = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_fast_ready': { type: 'boolean', default: false, category: 'flags', description: 'Fast ready for new browsers (browsers/guest/cdp-proxy.cjs part 12; the create puts PT_BROWSER_FAST_READY in the guest env). A create answers once the guest\'s CDP proxy listens, while Chromium is still starting, so a client\'s first connection waits in the proxy for Chromium. Two 50 ms polls stood between Chromium answering and that client (the proxy\'s session looking for Chromium, and the held connection looking for the session): about 50 ms on average added to every first connect, on every host. On: the session tries Chromium\'s port with a bare connection every 5 ms and the held connection goes on the moment the session is ready. Chromium, its switches and everything a client or a page sees are unchanged; only when the first client gets in. Off (the default): every browser as before. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserFastReady = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_reduced_motion': { type: 'boolean', default: false, category: 'flags', description: 'Reduced motion for new browsers (browsers/guest/cdp-proxy.cjs part 11; the create puts PT_BROWSER_REDUCED_MOTION in the guest env). On: every page and frame of the browser reads prefers-reduced-motion: reduce (the CDP proxy\'s own session sets it before each first document, and a client\'s own value of that one media feature never reaches Chromium), so a page whose CSS honours it stops its endless animations: Wikipedia\'s pulsating dot kept an idle 2 vCPU browser\'s Chromium at 14.5% of a vCPU, 2.65% with it (Dev 2026-12-10, one article open, no client). Page-visible: matchMedia(\'(prefers-reduced-motion: reduce)\') and the CSS media query are true, as for a person who turned animations off in their system, and a client on flat CDP sessions (Playwright\'s, Puppeteer\'s) cannot set it back. Off (the default): every browser as before. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserReducedMotion = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_instant_release': { type: 'boolean', default: false, category: 'flags', description: 'Instant release (browsers/service.ts deleteBrowser): DELETE /v1/browsers/:id marks the browser deleted and answers 200 {status: "deleting"} at once, and its sandbox is deleted right after, in the background, through DELETE /v1/sandboxes/:id as before (so its billing ends when it did before: the sandbox delete starts at the same point). A read shows "deleting" until the sandbox is gone, then "deleted"; browser.deleted is recorded once it is. A teardown that did not land (the process stopped, the sandbox delete refused) is retried by the region leader\'s 5-minute browser sweep (retryLostReleases). A persist, recorded or failed browser, a repeated DELETE, and the expiry sweep keep the synchronous delete. Off (the default): every DELETE waits for the sandbox delete and answers "deleted", as before. Per-org: limits.org_overrides[orgId].browserInstantRelease = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.direct_routing_certs': { type: 'boolean', default: false, category: 'flags', description: 'Direct routing certificates (apps/api/src/directCert.ts, apps/edge/src/directCert.ts): this control plane answers a host edge\'s POST /internal/hosts/self/direct-cert, a CSR for exactly `*.<host label>.<PT_DIRECT_SUFFIX>` made with a key that never leaves the host, by ordering that wildcard from ACME (PT_ACME_DIRECTORY, default Let\'s Encrypt) with DNS-01 on Cloudflare (PT_CLOUDFLARE_DNS_TOKEN, Zone:DNS:Edit on the direct domain\'s own zone only, CP only), after pointing a DNS-only A record of that name at the host. Every DNS write is fenced to names under PT_DIRECT_SUFFIX, a registrable domain of its own (directSuffix.ts refuses one inside the dashboard\'s, the API\'s or the previews\' domain, and nothing is ordered). The region leader reconciles the zone every 10 min: a record of a host that is gone is deleted, one that points at an old address is moved. At most 3 orders per host a day. Off (the default): every request is refused (direct-certs-off) and nothing is ordered; certificates already issued stay on their hosts until they expire.' },
  'flags.edge_tls': { type: 'string', default: 'off', validate: (v) => (['off', 'prefer', 'require'].includes(v as string) ? null : 'must be off, prefer or require'), category: 'flags', description: 'The control plane\'s leg to each host edge over TLS (apps/api/src/edgeTls.ts, apps/edge/src/cpTls.ts). Every preview request, WebSocket (CDP and live view included) and raw TCP tunnel this CP relays reaches the sandbox\'s host edge across the public internet; on :80 that leg is in clear. A host edge with EDGE_CP_TLS_PORT serves the same handlers over TLS with a key made on the host and publishes its self-signed certificate (POST /internal/hosts/self/edge-tls, the host\'s own key); the CP pins exactly that certificate for that host (the only trust anchor, name cp.edge.pt.invalid). off (the default): every leg in clear, as before. prefer: TLS to every host that published a certificate, never retried in clear when it fails (that request 502s, platinum_edge_tls_failures_total); a host without one stays in clear, counted (platinum_edge_leg_total{scheme="plain",reason="no_certificate"}) and logged. require: a host without a certificate gets no leg (502 edge-tls-unavailable). Roll the hosts, prefer, watch the plaintext count reach 0, then require; off is the rollback.' },
  'flags.direct_routing': { type: 'boolean', default: false, category: 'flags', description: 'Direct routing (apps/edge/src/directRouting.ts, directListener.ts; apps/api/src/directRouting.ts): a preview or a browser\'s CDP connection may go straight to the host that runs the sandbox, on the host edge\'s TLS listener (`<port>-<sandbox>.<host>.<PT_DIRECT_SUFFIX>`, a registrable domain of its own: one inside the dashboard\'s, the API\'s or the previews\' domain is refused, directSuffix.ts), instead of through the region\'s control plane, saving the CP hop on every round trip. The host edge admits only a preview token it can verify, then asks this control plane once per connection (POST /internal/hosts/self/direct-admit: this grant, the sandbox placed on that host, the port\'s exposure and generation, the revocation list, an active handoff, a restricted browser not yet current, a session that ends on idle), meters what it serves and holds every open socket to its grant (POST /internal/hosts/self/direct-sync every 2 s; a socket unconfirmed for 30 s closes); a handoff closes the browser\'s direct sockets before the person\'s input opens. Off (the default): every direct admission is refused (direct-not-granted) and open direct sockets close at the next sync; the control-plane URLs are unchanged either way. Per-org: limits.org_overrides[orgId].directRouting = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_fit_window': { type: 'boolean', default: false, category: 'flags', description: 'A person\'s window (browsers/liveRelay.ts Platinum.fitWindow, guest/cdp-proxy.cjs part 10): while a person holds a handoff (the dashboard\'s Take control, a handoff\'s own live link), the page they see sends the size of its visible area and the browser\'s window is resized to it for real (Browser.setWindowBounds: screen.* never moves), so the page renders 1:1 with no bars; clamped to the fingerprint\'s screen work area and to a viewport of at most 1920x1080, never below an 800x600 window, the area\'s shape kept where it can be. The window\'s own size comes back before the handoff ends (whichever process ends it, before its end lets the agent act), and by the guest itself 2 s before a handoff times out. A view link is refused it, by the relay; so is any link but the handoff\'s own or a drive link naming the active handoff (drive links are minted only with the org\'s own credentials; the dashboard holds one), and a headful browser. Fits of one handoff run one at a time, 400 ms apart at least, each marked on the handoff\'s row first (a fit after its end is refused on any process). The guest keeps the windows it owes in its runtime directory (a proxy started again still owes them) and tries again until they are back; a restore counts only once every window is. Off (the default): Platinum.fitWindow is refused and Platinum.getLiveInfo says fit_window false, and every view keeps scaling the page to fit, as before. A window already fitted is still put back after this goes off. Needs a template built with it (a guest that predates it refuses). Per-org: limits.org_overrides[orgId].browserFitWindow = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_unlocked': { type: 'boolean', default: false, category: 'flags', description: 'The unlocked browser for new browsers (browsers/image.ts UNLOCKED_ENV, UNLOCKED_SWITCHES; browsers/unlocked.ts): Chromium starts with site isolation off (--disable-site-isolation-trials; IsolateOrigins and site-per-process disabled), so the pages of different sites share renderer processes inside the browser\'s own single-tenant VM. Never for a restricted, sealed, credentialed, profiled or CAPTCHA-solving browser, nor a warm pool\'s fill (the guest refuses it for a restricted one too). Nothing a page can read changes. Off (the default): every browser starts Chromium with the switches it had before, byte for byte. A browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserUnlocked = true turns one org on while this is off, false turns one org off while it is on.' },
  'flags.browser_fast_claim': { type: 'boolean', default: false, category: 'flags', description: 'PERF (browsers/warmPool.ts claimPooled, browsers/service.ts claimFromPool): a POST /v1/browsers served from the warm pool waits for fewer sequential database round trips. (1) The browser template read is kept 5 s (ready rows only, refreshed in the background once half that old), as a sandbox create keeps its template; a create with an Idempotency-Key reads it beside its replay read. (2) The claim is one round trip: BEGIN, the org\'s admission lock, the credit gate (billingGate.ts creditGateRefusal, the same verdict as creditGateBlockReason), for a managed-proxy bucket the residential pay check (residentialGrants.ts residentialPaidRefusal), the claim, the room check, the claimed row and its CDP exposure read back, and COMMIT, all sent together; any refusal fails its statement, so the COMMIT rolls back and the create takes the regular path, as before. (3) The answer and its CDP URL are built from that read-back, with no read after COMMIT. (4) A claim that applies a viewport or CAPTCHA solving first hands the browser out in one round trip (its ready mark, billing start and events in one transaction); if that transaction fails, the hand-out runs step by step as before. Plain claim: 4 round trips before, 1 after; viewport claim 8 before, 3 after (warmPool.fastClaim.int.test.ts). OFF (default) = every step exactly as before. Per org: limits.org_overrides[org].browserFastClaim (true/false) wins over this for that org.' },
  'flags.captcha_solving_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Browsers: CAPTCHA solving (browsers/captcha.ts) for the orgs granted it with limits.org_overrides[org].captchaSolving = true; no org has it otherwise. Off: a create that asks for captcha answers 403 captcha_solving_not_enabled, POST /v1/browsers/:id/captcha/solve answers the same, and every agent already running is refused its solves (captcha.failed, solver_unavailable), leaving its pages alone. Needs PT_CAPTCHA_SOLVER_KEY and PT_CAPTCHA_SOLVER_URL.' },
  'flags.browser_auto_mode_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Browsers: mode "auto" (browsers/auto.ts) for the orgs granted it with limits.org_overrides[org].browserAuto = true; no org has it otherwise, and never a browser from a saved profile (400 auto_mode_profile: a profile keeps its egress for life). An auto browser starts on its datacenter address; when a site blocks it (the guest agent\'s verdict from the page\'s status and its bot manager\'s markers) it moves to a residential exit checked from the control plane to answer from its country (the exit race; none: it stays direct), keeps hosts that load directly off the exit, puts a host blocked twice on the exit back direct (capped), goes back direct after clean loads of sites that never needed the exit, solves CAPTCHAs when the org also has captchaSolving, and remembers per host what a move cured (browser_site_routes). At most 6 changes per browser, failed ones included. Off: a create with mode "auto" answers 403 auto_mode_not_enabled, running auto browsers keep the egress they have (their agents are refused further changes), and nothing more is remembered.' },
  'browsers.captcha_max_solves_per_browser': { type: 'number', default: 100, min: 0, max: 100000, category: 'limits', description: 'Browsers: the most CAPTCHA solves (pending and solved) one browser may ask for in its life, unless its create sets a lower captcha.max_solves. Over it: no solve, captcha.limit_reached (scope browser), the page left alone.' },
  'browsers.captcha_max_spend_micros_per_browser': { type: 'number', default: 500000, min: 0, max: 1e10, category: 'limits', description: 'Browsers: the most µ$ of CAPTCHA solves (pending and solved, at the price asked) one browser may run up, unless its create sets a lower captcha.max_spend_usd. 500000 = $0.50.' },
  'browsers.captcha_org_max_solves_per_day': { type: 'number', default: 10000, min: 0, max: 1e7, category: 'limits', description: 'Browsers: the most CAPTCHA solves (pending and solved) one org may ask for per UTC day, across its browsers. limits.org_overrides[org].captchaMaxSolvesPerDay sets one org\'s.' },
  'browsers.captcha_org_max_spend_micros_per_day': { type: 'number', default: 20000000, min: 0, max: 1e12, category: 'limits', description: 'Browsers: the most µ$ of CAPTCHA solves one org may run up per UTC day (20000000 = $20). limits.org_overrides[org].captchaMaxSpendMicrosPerDay sets one org\'s.' },
  'browsers.captcha_wait_ms': { type: 'json', default: { turnstile: 0, turnstile_click: 6000, cloudflare_challenge: 10000, recaptcha_v2: 0, recaptcha_v3: 0, aws_waf: 3000, geetest: 1500 }, validate: validateCaptchaWaits, category: 'limits', description: 'Browsers: how long the guest\'s CAPTCHA agent waits at most, by type, for a widget to pass by itself before it asks for a (billed) solve: the ladder\'s wait rung (docs/browsers-captcha.md). reCAPTCHA v2 never passes by itself (0). Turnstile 0: where it passes by itself it does so 6.5 to 13 s after its sitekey shows (Dev, managed exit), later than a solve answers (~1.5 s); a wait of 6000 brings back the old trade (some free passes, 6 s more for every other widget). turnstile_click: where the click rung is on (captchaClick), a Turnstile widget is waited on at least this long, the window in which its checkbox gets a free click before a solve. A challenge page that shows its checkbox ends its wait at once. Read at each create.' },
  'browsers.captcha_exit_move': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the CAPTCHA ladder\'s automatic exit move (browsers/captcha.ts moveCaptchaExit): a managed browser that a site keeps challenging is moved to another residential exit in the same country and UTC offset. Off (the default): the ladder\'s last rung is advice only (browser.captcha_failed, captcha_repeats: start a new browser on another exit), nothing is pushed or switched. A browser created from a saved profile is never moved, on or off. Per-org: limits.org_overrides[orgId].captchaExitMove = true turns one org on while this is off, false turns one org off. Known gaps to close before turning it on anywhere: the move serves traffic through exits not yet checked for country (E1), does not change the exit of a browser with an exit-race key (E2), and a page can trigger it from iframes (E3).' },
  'browsers.exit_hosting_filter': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the managed exit\'s quality filter (browsers/exitQuality.ts). On: an exit whose AS number (from the lookup every exit check already makes, ipinfo.io\'s org) is a hosting, datacenter or proxy network (the vendored data/hostingAsns.ts list and our own seed) is passed over: the create\'s exit check takes another exit within its own tries and deadline and keeps the last one, logged, once they are spent (a create never fails for it); the create\'s exit race takes such an exit only when nothing else answered; first-page block recovery\'s switches pass it over. No request of its own. Off (the default): every exit as before. Read at each create and switch. Per-org: limits.org_overrides[orgId].browserExitFilter = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_click': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the CAPTCHA ladder\'s click rung (guest/captcha-agent.cjs). A browser with captcha solve "auto" clicks, as a person would and before any (billed) solve, the checkbox of Cloudflare\'s challenge page ("Just a moment...", cf-mitigated: challenge) once it shows it, and of a Turnstile widget when it shows it within its click window (browsers.captcha_wait_ms.turnstile_click, 6 s; a later one goes to the solver at the window\'s end; the field that had the focus gets it back). Headful: the display\'s own pointer (X11 XTest input, as a mouse gives); headless: Chromium input along a human path. A pass by the click is free (browser.captcha_solved, method waited, with clicks). At most 2 clicks per page, 10 an hour per browser and 5 per site; never while a person has the browser (a handoff); never in a browser created with solve_captchas (its own solver clicks). Read at each create: a running browser keeps what it was created with. Per-org: limits.org_overrides[orgId].captchaClick = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_slide': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the CAPTCHA ladder\'s slide rung (guest/captcha-agent.cjs slideRung). A browser with captcha solve "auto" that meets DataDome\'s CAPTCHA of the "slide right" kind (a block page answered 403 with DataDome\'s parameters, its CAPTCHA frame on the host those parameters name, a slider with no picture) drags the slider onto its target itself, as a person drags it (Chromium input along a human path, sent to DataDome\'s own frame), and DataDome loads the page again with its clearance. Free, and nothing leaves the guest: the clearance is bound to the address it is earned from, so it is earned through the browser\'s own exit, which is never handed to anyone. One slide per page, at most 6 an hour per browser and 3 per site; never while a person has the browser (a handoff); a picture puzzle or a banned visitor (t=bv) is left to first-page block recovery. With block recovery on, a DataDome CAPTCHA gets the slide before an exit switch. A pass is a free passed row (type datadome, browser.captcha_solved method waited, rung slide); a slide the site rejects is browser.captcha_failed code slide_rejected. Read at each create: a running browser keeps what it was created with. Per-org: limits.org_overrides[orgId].captchaSlide = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_carry': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the CAPTCHA agent\'s carry (guest/captcha-agent.cjs CARRY_TYPES). A Turnstile or reCAPTCHA v2 token is bound to the widget\'s sitekey and the site\'s host, not to the page. With this on, a solve that answers after its page went away (the site loaded it again, or sent the tab back to the same form) is kept 8 s and goes into the same widget on the tab\'s next page of the exact same host, instead of being dropped (page_navigated) and paid for again there; the same widget is not solved a second time while that solve is in flight, one owner per widget; a reCAPTCHA v2 token waits for the response field its widget draws. A token never goes into another host\'s page: the document and the host are checked again right before it is put in, else it is dropped (page_navigated). Off: the agent drops such a solve, as before. Read at each create: a running browser keeps what it was created with. Per-org: limits.org_overrides[orgId].captchaCarry = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_hedge': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: hedged CAPTCHA solves (browsers/captcha.ts askSolve). A solve of a type that browsers.captcha_hedge_tasks names starts that many tasks with the solver at once for the same CAPTCHA, follows them all, and takes the first answer; the others are left to the solver. The solver\'s time to answer one reCAPTCHA v2 task varies a lot from task to task, so the first of two comes sooner: on Google\'s demo, 30 paired trials from one machine, 2026-12-25, the first of two answered 1.14 s sooner on average (SE 0.44) and the first of three 2.19 s sooner (SE 0.57), the slowest 10% about 1.7 and 2.9 s sooner. The org is billed one solve as ever (pricing.captcha_solve_micros); the solver charges each task it solves, so the provider cost of a hedged solve is up to that many solves (provider_micros records the most). Off: one task per solve, as before. Per-org: limits.org_overrides[orgId].captchaHedge = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_hedge_tasks': { type: 'json', default: { recaptcha_v2: 2 }, validate: validateCaptchaHedgeTasks, category: 'limits', description: 'Browsers: how many solver tasks one hedged solve starts, by CAPTCHA type, 1 to 3 (browsers.captcha_hedge, captchaHedge). A type not named here takes one. Read at each solve.' },
  'browsers.platform_auto': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: the platform rung (browsers/platformAuto.ts, guest/captcha-agent.cjs platformRung). A browser with captcha and a fingerprint switches its platform for a site that refuses the one it presents, once per site, and loads the page again: to Linux after DataDome\'s device check banned a Windows or macOS browser (t=bv after the check), to Windows after a Cloudflare rule refused a Linux desktop\'s user agent ("looks like an automated program", 403). The switch is the identity (user agent and client hints, navigator.platform, WebGL GPU, speech voices) drawn at create from the browser\'s own seed, put on by the CDP proxy without restarting Chromium (a client stays connected); the window, screen and fonts it started with stay. At most 2 switches a browser; none while a person has the browser. The page after a switch is reported, and the org keeps per host the platform that passed for 24 h: its next browsers take it at their first page of that host. Never across orgs; never for a browser from a saved profile or one given saved logins; an explicit platform on a create is switched only because the org has this. Read at each create: a running browser keeps what it was created with. Per-org: limits.org_overrides[orgId].browserPlatformAuto = true turns one org on while this is off, false turns one org off.' },
  'browsers.captcha_max_attempts_per_browser': { type: 'number', default: 200, min: 0, max: 100000, category: 'limits', description: 'Browsers: the most CAPTCHA solves one browser may ASK for in its life, failed ones included (pending, solved and failed). Failed solves are free to the org, so without this a page that keeps showing CAPTCHAs the solver cannot solve could drive the solver without end. Over it: no solve, browser.captcha_limit_reached (limit attempts), the page left alone.' },
  'browsers.captcha_max_exit_moves_per_browser': { type: 'number', default: 3, min: 0, max: 100, category: 'limits', description: 'Browsers: how many times the CAPTCHA ladder may move one managed browser to another exit (browsers/captcha.ts moveCaptchaExit) when a site keeps challenging or rejecting it, a move tried counting whether or not an exit was kept. Each move keeps the country and the timezone\'s offset. Over it: browser.captcha_limit_reached (limit exit_moves) and the browser keeps its exit. 0 = never move.' },
  'browsers.captcha_low_balance_usd': { type: 'number', default: 10, min: 0, max: 1e6, category: 'limits', description: 'Browsers: below this solver balance (USD) the CAPTCHA balance check logs an alert and the metric platinum_captcha_solver_low_balance reads 1. Checked every 10 minutes while solving is configured.' },
  'browsers.recording_retention_days': { type: 'number', default: 7, min: 1, max: 90, category: 'limits', description: 'Browsers: how long a session recording (POST /v1/browsers {record: true}, browsers/recordings.ts) is kept after it ends, in days. The retention sweep then erases its key and deletes its chunks; DELETE /v1/browsers/:id/recordings/:rid does it earlier. A change applies to recordings that end after it.' },
  'browsers.recording_max_fps': { type: 'number', default: 5, min: 1, max: 15, category: 'limits', description: 'Browsers: the most frames per second a session recording takes while its tab changes (guest/recorder.cjs screenshots the tab; a still one is looked at every 2 s and stored once). While the guest\'s CPU is contended it takes one a second. A tab that changes without pause for 3 s is taken at 2 a second. Measured on a 2-vCPU guest at 5: a page animating without pause cost 0.17-0.26 core more, a still page full of text 0.12-0.13; a page animating while recorded drew 54-60 frames a second against 58-60 without. Lower it to trade frames for both. Applies to browsers created after the change.' },
  'browsers.recording_max_minutes': { type: 'number', default: 240, min: 5, max: 1440, category: 'limits', description: 'Browsers: the longest one session recording runs. At it the recording ends (end_reason "limit") and the next one starts at once. Applies to browsers created after the change.' },
  'browsers.recording_max_org_gb': { type: 'number', default: 100, min: 1, max: 100000, category: 'limits', description: 'Browsers: the most session recordings (browsers/recordings.ts) one organization keeps stored, in GiB of sealed bytes. Past it the control plane stops reading recordings out of that org\'s browsers (they wait in the guest, which stops recording once 512 MiB wait) until recordings are deleted or expire.' },
  'browsers.recording_max_mb': { type: 'number', default: 1024, min: 16, max: 8192, category: 'limits', description: 'Browsers: the largest one session recording grows, in MiB. At it the recording ends (end_reason "limit") and the next one starts at once. Applies to browsers created after the change.' },
  'browsers.live_image': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: live images (browsers/liveImage.ts). On: a headless create whose launch identity is a live class\'s (the default fingerprint\'s Linux UA, en-US and en-US,en, the managed proxy\'s two switches or none; no saved profile, restricted CDP, request signing, console events, extensions or custom proxy) starts from a template whose memory image holds a running Chromium and CDP proxy, so the create resumes them instead of starting them (Dev prototype 2026-12-04, managed US, renderers and network service killed at the restore as here: first CDP 2.99 s to 1.51 s, DOMContentLoaded 4.82 s to 3.03 s). Every other create, and every create while it is off, takes the regular template as before. It takes effect only where every ready host is Intel with RDRAND (another CPU is refused unless browsers.live_image_any_cpu grants the org any CPU: BoringSSL mixes no fresh input into the browser process\'s random state there, which a live image hands every clone alike, so under the grant the guest reseeds it first), and only from a live template no older than browsers.live_image_max_age_hours that a ready host has captured. Only the browsers service may create from a live template. Off by default everywhere. Per-org: limits.org_overrides[orgId].browserLiveImage = true turns one org on while this is off, false turns one org off. While on for any org the home region keeps one live template per class (derived from the current headless template, re-baked before it ages out) and retires the old ones.' },
  'browsers.live_image_max_age_hours': { type: 'number', default: 24, min: 1, max: 168, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of hours, got ${j(v)}`), category: 'limits', description: 'Browsers: the oldest a live template may be and still serve creates (browsers.live_image), from its bake: a running Chromium resumed from it sees a wall clock that jumped by this much at most, and the identifiers its profile made at the bake (browsers/liveImage.ts) are shared by its clones for at most this long. The home region bakes the next one an hour before the current one reaches it. A create finding none younger takes the regular template.' },
  'browsers.live_image_any_cpu': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: live images (browsers.live_image) on any CPU, not only where every ready host is Intel with RDRAND. Off, a host of any other CPU (Prod\'s AMD hosts) keeps every create on the regular template, as before. On, every ready host serves, and the create asks its guest to reseed the image\'s random state: each Chromium process the restore keeps has BoringSSL\'s fork-detection flag set to 0, as a fork leaves it, so its next draw reseeds every thread\'s generator from the clone\'s own kernel pool (image.ts LIVE_RESEED, guest/live-profile.cjs reseed). A guest whose browser process had no flag to set, or that could not read or write a kept process\'s mappings, starts a fresh Chromium; the renderers and the network service, killed after the clock wait, are set as far as they can be. Measured (AMD EPYC 8434P, Chromium 159, three CRIU restores of one process image): 17 of 17 browser-process ids alike without it, 0 of 17 with it. Takes effect only where browsers.live_image is on for the org. Off by default everywhere. Per-org: limits.org_overrides[orgId].browserLiveImageAnyCpu = true grants one org while this is off, false refuses one org.' },
  'browsers.warm_pool_size': { type: 'number', default: 0, min: 0, max: 8, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of browsers, got ${j(v)}`), category: 'limits', description: 'Browsers: ready browsers each granted org keeps in its warm pool (browsers/warmPool.ts), per bucket (browsers.warm_pool_buckets) and region. One org gets its own size, up to 64, with limits.org_overrides[orgId].browserWarmPoolSize (an org that creates in bursts), and its own size of single buckets with limits.org_overrides[orgId].browserWarmPoolSizes, e.g. {"headless": 50, "headful": 0}; a bucket it does not name takes its browserWarmPoolSize, else this. A bucket no create claims from shrinks to browsers.warm_pool_idle_floor after browsers.warm_pool_idle_minutes (one the org sized by name after 48 hours). 0 (the default) turns the pool off everywhere, whatever the org grants or sizes say. A pooled browser is an ordinary browser of the org made ahead: restored, its exit acquired and checked, Chromium answering, its fingerprint drawn from its own seed. A POST /v1/browsers of a granted org (limits.org_overrides[orgId].browserWarmPool = true) that asks for nothing a pooled browser lacks takes one and answers at once; any other create, or one finding none ready, takes the regular path. Unclaimed, it is platform inventory (its sandbox carries metadata.pool): never billed to the org, hidden from its reads, lists, counts and events. Billing starts at the claim. Each one is a 2 vCPU / 2 GiB browser sandbox of the org, so it counts against the org\'s resource pool while it waits.' },
  'browsers.warm_pool_buckets': { type: 'string', default: 'headless,headless:US,headful,headful:US', validate: (v) => (typeof v === 'string' && v.length <= 400 && v.split(',').every((b) => /^(headless|headful)(:[A-Z]{2})?(:restricted)?$/.test(b.trim())) ? null : 'must be a comma list of headless or headful, each optionally :CC (a managed-proxy country, two capital letters), then optionally :restricted'), category: 'limits', description: 'Browsers: the buckets of the warm pool (browsers.warm_pool_size). headless or headful, with no proxy; with :CC, on the managed residential proxy in that country; with :restricted, cdp_access "restricted" (the CDP filter written and proven at the fill, as a cold create does). A create is served from a bucket only when it asks for exactly that kind, network and CDP access.' },
  'browsers.warm_pool_max_region_share': { type: 'number', default: 0.25, min: 0, max: 1, category: 'limits', description: 'Browsers: the most of a region\'s allocatable vCPU (its ready general-pool hosts\' cpu_total at overcommit.cpu_alloc_ratio) that warm-pool browsers may hold, all orgs together (browsers/poolCapacity.ts). A pooled browser counts against no org\'s resource pool until its claim, and a one-host region has no fleet-share ceiling, so without this one org\'s pool could take a region\'s whole host. The region leader starts no fill past it, and logs once when fills stop. 0: no fills.' },
  'browsers.warm_pool_min_free_vcpu': { type: 'number', default: 32, min: 0, max: 100000, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of vCPU, got ${j(v)}`), category: 'limits', description: 'Browsers: the free vCPU of a region (its ready general-pool hosts\' allocatable vCPU less what sandboxes hold) that warm-pool fills never take: a fill that would leave less is not started, logged once (browsers/poolCapacity.ts). A create that still finds no host with room retires pooled browsers on one host to make it, then places again (browsers/service.ts evictPooledFor).' },
  'browsers.prefer_hosts': { type: 'json', default: [], validate: preferHostsError, category: 'limits', description: 'Browsers: the hosts a browser create and a warm-pool fill try FIRST (browsers/preferHosts.ts), e.g. ["host_01ABC…"] or ["zone:vin1"] (every host registered in that zone). A preference, never a fence: it only ranks the hosts placement would take anyway (after warm-snapshot and template locality, before queue depth and the free-room lottery), so a preferred host that is full, cordoned, draining, unhealthy, not heard from or past a refuse line is simply not a candidate and the create lands on another host, as it does today. A create that succeeds without it succeeds with it. Other sandboxes ignore it. A warm-pool claim takes a pooled browser on a preferred host first; the pool keeps browsers.warm_pool_fallback_floor (one org\'s own: limits.org_overrides[orgId].browserWarmPoolFallbackFloor) of each bucket on other hosts, so a create that falls back is still served warm. One org gets its own list with limits.org_overrides[orgId].browserPreferHosts ([] = none for that org). [] (the default): no effect.' },
  'browsers.warm_pool_fallback_floor': { type: 'number', default: 1, min: 0, max: BROWSER_WARM_POOL_ORG_SIZE_MAX, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of browsers, got ${j(v)}`), category: 'limits', description: 'Browsers: while an org\'s browsers have preferred hosts (browsers.prefer_hosts), the pooled browsers of each of its warm-pool buckets the keeper keeps on OTHER hosts (browsers/preferHosts.ts): a fill finding fewer there than this prefers the other hosts instead, so the fallback a full or unhealthy preferred host leaves is warm too, and a burst larger than the preferred hosts serve well is split across hosts. Claims take preferred-host browsers first, so these wait until the preferred hosts\' are taken. Up to 64, the largest bucket; at or above a bucket\'s size, its whole pool waits on other hosts. One org gets its own with limits.org_overrides[orgId].browserWarmPoolFallbackFloor (e.g. 25 of a 50-browser bucket). 0: no floor. No effect without preferred hosts.' },
  'browsers.warm_pool_ttl_minutes': { type: 'number', default: 20, min: 2, max: 240, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of minutes, got ${j(v)}`), category: 'limits', description: 'Browsers: the longest a pooled browser waits for a create (browsers/warmPool.ts). Older, it is deleted and replaced, never reused: a managed exit can move while its browser waits, and the fingerprint follows the exit as the check found it at the fill.' },
  'browsers.warm_pool_fills': { type: 'number', default: 2, min: 1, max: 16, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of fills, got ${j(v)}`), category: 'limits', description: 'Browsers: warm-pool fills each granted org may have in flight at once (browsers/warmPool.ts keeper); the keeper never runs more than this or 6, whichever is larger, in all. A fill is a whole browser create (2-3 s), so this sets how fast a pool refills. At 2 (the default), a client that creates and deletes plain browsers back to back, about one every 0.5 s while the pool serves it, empties a bucket faster than it refills and meets a cold create every third time (Dev 2026-12-06, pool size 2: 67 of 100 creates served from the pool, total p50 0.45 s, p95 4.1 s). Each fill is a create under the org\'s own admission and capacity, so raise it with browsers.warm_pool_size for an org whose creates come in runs. Up to 16: at 8, a 64-browser bucket on a 32-core EPYC 7452 host refilled about 1.8 browsers a second while a back-to-back client took about 4 a second (Prod us-east 2026-12-10), so the bucket ran dry after ~35 creates and every ~7th create after that was cold.' },
  'browsers.warm_pool_idle_minutes': { type: 'number', default: 30, min: 0, max: 1440, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of minutes, got ${j(v)}`), category: 'limits', description: 'Browsers: a bucket of an org\'s warm pool (browsers.warm_pool_buckets) that no create has claimed from in this region for this long keeps only browsers.warm_pool_idle_floor ready browsers instead of its size (browsers/warmPool.ts): the region leader retires the rest, oldest first, so a bucket nobody uses does not hold its size in idle browsers. Its next claim brings it back to its size at once (the keeper refills at browsers.warm_pool_fills). A bucket with no claim on record (a new grant, a new bucket) starts at the floor. Claims are counted per region: each region\'s keeper sees its own. A bucket the org sized by name (limits.org_overrides[orgId].browserWarmPoolSizes) keeps its size for 48 hours after its last claim in the region (or after the keeper first saw that size there), so it is ready for a burst hours after the last, and a region the org no longer creates in gives it back. 0: no bucket shrinks.' },
  'browsers.warm_pool_idle_floor': { type: 'number', default: 1, min: 1, max: 8, validate: (v) => (Number.isInteger(v) ? null : `must be a whole number of browsers, got ${j(v)}`), category: 'limits', description: 'Browsers: the ready browsers an idle bucket of an org\'s warm pool keeps (browsers.warm_pool_idle_minutes), at most its size. Its first claim after the idle time is served from these while the keeper refills the bucket to its size. At least 1: that claim is what wakes the bucket.' },
  'browsers.answer_at_restore': { type: 'boolean', default: false, category: 'flags', description: 'Browsers: a POST /v1/browsers with a managed proxy whose browser was restored from the template image answers once its sandbox runs and its CDP proxy listens, as a create with no proxy already does, instead of after the exit check (browsers/service.ts; Dev 2026-12-04: the exit check is 1.2-1.5 s of the create). The CDP proxy holds every client connection until the check has passed (and Chromium answers), at most 30 s, so no client reaches a browser whose exit is unchecked. The answer then reads status "starting" and no exit_ip; GET shows running and the exit once the check is done. A dead or out-of-country exit is no longer the create\'s error: held connections are refused (the edge answers 502), the browser becomes failed with the reason in last_error, and its sandbox is deleted. Off by default. Per-org: limits.org_overrides[orgId].browserAnswerAtRestore = true turns one org on while this is off, false turns one org off.' },
  'flags.inference_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Inference (/v1/inference, OpenAI-compatible). ON by default for every org: a global KILL SWITCH only. OFF = the namespace 404s for every org without an explicit `inference: true` override. One org is switched off with limits.org_overrides[org].inference = false (the abuse switch). Named-model usage is always charged to credits for non-internal orgs, whatever billing.mode says.' },
  'flags.durable_snapshots': { type: 'boolean', default: false, category: 'flags', description: 'User snapshots outlive their sandbox: deleting a sandbox keeps its snapshots (still billed as snapshot storage) until each is deleted, and POST /v1/sandboxes/from-snapshot creates sandboxes from them. Off by default; an org\'s own durableSnapshots wins either way (durableSnapshotsEnabled).' },
  'flags.inference_ergo_fallback': { type: 'boolean', default: false, category: 'flags', description: 'ergo-1.0 gets a second vendor (inferenceModels.ts, KRTX-6358). On: a request Morph fails before answering (unreachable, 401-404, 408, 409, 424, 425, 429, 5xx, a silent stream) is retried once on OpenCode Zen, at the same price to the caller. A request over that vendor\'s token limits is not sent there: it keeps Morph\'s failure, and the error names the limit. OFF (default) = Morph alone. Per org: limits.org_overrides[org].inferenceErgoFallback (true/false) wins over this for that org.' },
  'flags.snapshot_route_fast': { type: 'boolean', default: false, category: 'flags', description: 'PERF: POST /v1/sandboxes/:id/snapshot waits fewer database round trips: its reads before the capture (the sandbox row, the credit gate, the root-volume and exclusive-mount checks) go out together (an org with durable snapshots still reads its host after them), the capture\'s count of held snapshots rides with its row lock, the snapshots row the host\'s completion already committed with the done is not inserted again (snapshotRecorded.ts; a completion handled by another control plane still gets the insert), and the sandbox.snapshot audit row\'s INSERT starts as the answer leaves instead of before it (as /expose writes its row: a crash between the 200 and that INSERT loses the row). Every refusal and answer is as before. OFF (default) = the route exactly as before. Per org: limits.org_overrides[org].snapshotRouteFast (true/false) wins over this for that org.' },
  // Promotions / coupon redemption. OFF = the redeem endpoint 404s and no promo
  // code can be entered; admins can still create campaigns so they are ready to
  // launch. Flip on to open public redemption.
  // The `cell` runtime (celld durable objects). OFF by default, and the default
  // is the point: `cell` is status:'available' in the registry and every host
  // with PT_S3_* advertises the `isolate` runner, so without this flag a deploy
  // would make cells creatable the moment anyone built a template named
  // pt-celld — a gate by accident rather than by design.
  //
  // It has run on dev's hosts since 2026-08-30 (celld 0.6.2 since 2026-10-19,
  // infra/celld/README.md). Turn it on deliberately, per environment.
  'flags.signups_paused': { type: 'boolean', default: false, category: 'flags', description: 'Emergency brake for self-serve signups. ON = every new account is refused (an invited address and PT_ADMIN_EMAILS still get in) and GET /v1/auth/config reports signupsOpen:false, so the dashboard hides Sign up. Existing users sign in as before. Live within the config refresh (~20 s); the env allowlist needs a release to change.' },
  'flags.host_template_presence_column': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a host heartbeat\'s templatePresence (every template directory on the host, ~190 KB on a prod us-east host, nearly all of hosts.metadata) is written to its own column, hosts.template_presence, and removed from metadata, instead of into metadata. Every statement that reads any metadata key (the reservation pick and apply, their host facts, the ranking, the health gates) then stops unpacking it, and a beat stops rewriting it. Readers read the presence from metadata when it is there, else from the column (hostTemplatePresence.ts), so either setting reads correctly. Turn it on only when every control-plane node runs a release with this key (an older one reads presence from metadata only), and off before rolling a node back below it; each host moves on its next presence beat. Read per beat. OFF (default) = current behaviour.' },
  'flags.create_gate_batch': { type: 'boolean', default: false, category: 'flags', description: 'PERF: the pre-transaction gates of creates that arrive together share round trips (gateBatch.ts). A create\'s org admission (spawnInflightGate.ts) and a burst create\'s host reservation (scheduler.ts reserveSpread) fly at most 2 at a time per org (admissions) or per host (reservations); one that arrives while 2 are in flight waits for one to answer and goes out with every one queued meanwhile as ONE transaction: the same statements in order, one BEGIN, one COMMIT, one pooled connection, at most 32 admissions or 16 reservations. A create that arrives while fewer are in flight sends exactly what it sent before. Each statement sees the ones ahead of it in its batch, so the in-flight cap, the org pool and host room are enforced as one at a time. A failed batch runs its gates again one by one only when its rollback is proven; otherwise each answers as a lone gate whose answer was lost. Prod us-east 2026-12-15 06:10Z, 100 creates at once: reserve p50 365 / p95 499 ms, then slot_begin p50 248 ms, with 100 admissions queued on one advisory lock and 100 reservation transactions on 16 connections; locally (scripts/cp-burst.sh, 9.5 ms to the database) the control-plane time to commit p50 282 -> 168 ms. Per org: limits.org_overrides[org].createGateBatch (true/false) wins over this. OFF (default) = one statement and one transaction per create, as before.' },
  'flags.create_reserve_setwise': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a batch of one host\'s burst reservations (flags.create_gate_batch, scheduler.ts reservationBatcher) applies as ONE statement after its one pick (placement.reserve_pick_once) instead of one UPDATE of the host row per reservation: the creates of the batch are judged in order against the host\'s room with the allocations admitted ahead of them, exactly as the per-reservation applies are, and the host row is updated once by their sum, with one host_recent_reservations row each. Only a batch whose every reservation opted in (its org has createGateBatch and this, its org override createReserveSetwise winning over the flag), asks no GPU, and shares one pick and the same host gates; any other batch runs as before. OFF (default) = one apply per reservation.' },
  'flags.create_admit_setwise': { type: 'boolean', default: false, category: 'flags', description: 'PERF: an org\'s batch of queued admissions (flags.create_gate_batch, spawnInflightGate.ts admitBatcher) is ONE autocommit statement, sandbox_spawn_admit_pool_batch (drizzle 0284), instead of a transaction of one sandbox_spawn_admit_pool per create. It takes the org\'s lock once, counts the org once, and answers each create in order what its own statement would have (the in-flight cap, then the cpu, RAM and disk pool, the same refusal), inserting the admitted creates\' admissions in one INSERT. With no BEGIN or COMMIT it needs no pooled connection to itself. Server time for 32 admissions 3.1-3.5 -> 0.6 ms (local PG16); 50 admissions of one org at once, 7 ms from the database (scripts/cp-admit-burst.ts, 6 bursts each): answer p50 29 -> 20 ms, last answer 39 -> 23 ms. Through the whole create route (scripts/cp-burst.sh, 50 creates, 5 bursts each) admit~ and total did not move beyond burst-to-burst noise (pool 16: admit~ p50 47 -> 43, total 104 -> 97; pool 12: 50 -> 55, 102 -> 113): there a create\'s admission waits mostly behind other statements on shared connections. Read per batch; a lone admission is unchanged. OFF (default) = the batch transaction, as before.' },
  'flags.sandbox_events_db_wake': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a committed change of a sandbox or a host command wakes the waits of the OTHER control-plane processes too (dbWake.ts installSandboxEventsDbWake, one NOTIFY per ~2 ms of events). Off, a create, start or stop served by a process other than the one the host reports to (a second CP node, the other blue-green colour) waits to its 500 ms backstop after the sandbox is running: prod us-east 2026-12-22, ~250 ms more per create through the second node. Every process listens either way; this switches the sending, live within the config refresh. Needs the db-wake listener (Postgres or PT_DB_LISTEN_URL, not a transaction pooler).' },
  'flags.snapshot_resolve_followers': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a control-plane process that is not the region leader resolves warm snapshots too (seedBaker.ts startSnapshotResolveFollower): every 5 s it reads the stateful templates, their burst captures and the dynamic families, read-only, into the maps a create restores from. Off, only the leader\'s baker fills them, so every create served by another process (a second CP node, the new colour of a blue-green swap, any process after a failover) finds no config and cold-boots: prod us-east 2026-12-25, 6/6 creates through the standby node cold-booted (301-528 ms) while 6/6 through the leader restored (184-315 ms). Builds, reaps and GC stay with the leader; the loop stops for good once its process takes the lease. Read per tick, live within the config refresh; turned off, a follower drops what it resolved (its creates cold-boot, as before). GET /internal/admin/snapshot-resolve shows what the answering process resolves.' },
  'flags.sandbox_pool_batch_claim': { type: 'boolean', default: false, category: 'flags', description: 'PERF: the sandbox warm pool\'s claims (sandboxPool.ts claimPooledSandbox) that arrive together for one bucket share one transaction. A claim takes the org\'s admission lock for its room check and holds it through its COMMIT, so 100 creates claiming at once ran one after another: prod us-east 2026-12-20, a 100-create burst all served from a 120-sandbox window took pool_claim= p50 707 / p90 895 ms, against ~165 ms alone. Unnamed claims fly at most 2 at a time per org and bucket; one that arrives while 2 are in flight waits and goes out with every claim queued meanwhile (at most 32) as ONE transaction: the oldest ready pooled sandboxes, each given its own create\'s fields, one room check counting them all, one COMMIT. A batch whose room check refuses runs its claims again one by one; a claim that finds no ready sandbox takes the regular path, as before. A named claim (it takes the lock first) never batches. Per org: limits.org_overrides[org].sandboxPoolBatchClaim (true/false) wins over this. OFF (default) = one transaction per claim, as before.' },
  'flags.files_fast_path': { type: 'boolean', default: false, category: 'flags', description: 'PERF: the sandbox files routes (GET/PUT/DELETE /v1/sandboxes/:id/files, /files/atomic, stat, list, find, grep, replace, watch, mkdir) read the sandbox row from the 1 s row cache /exec already uses (loadSbxCached: org-scoped, dropped by every lifecycle write in this process), not from the database on every request; and for a request that needs a read, the row and the host address are read as the request arrives, beside the org suspension and tombstone checks, instead of one after another behind them. Prod us-east 2026-12-15 (9.3 ms to the database): every files request paid one row read, and a write or delete after a few idle seconds paid up to three in a row (suspension, row, host address); a 40 KiB write+read+delete measured 97-117 ms from a sandbox client. Per org: limits.org_overrides[org].filesFastPath (true/false) wins over this. OFF (default) = one row read per files request, as before.' },
  'flags.resume_via_start': { type: 'boolean', default: false, category: 'flags', description: 'PERF: an API key\'s (or a session\'s) POST /v1/sandboxes/:id/resume of a stopped sandbox is served by POST /:id/start\'s handler: its row and credit reads leave with authentication (the start opening), its reads after the claim go out together, the start\'s command is fenced by the claim in one statement, and its host report may commit in one round trip (hosts.complete_pipelined). Prod us-east 2026-12-25, the same box 1 s after a pause: /resume 327-329 ms, /start 181-194 ms (n=3 each); local count (scripts/cp-roundtrips.ts): 14 sequential database round trips before the host is asked + 5 in its report, against 2 + 1. What stays /resume\'s: its answers and errors (409 sandbox_not_paused for a box that is not stopped, paused or archived, including a failed start; the resume wording of the credit and claim refusals; the sandbox.resume audit row); and the cases /start would treat differently go the old way: an archived, GPU or root-volume box, and any box /resume would not start on its host as it is (the async migrate that answers state migrating, or its own refusal). Stricter, as /start is: a memory fork still pinning the stop image answers 409 memory_fork_in_progress, a wedged VMM 503, a held exclusive volume its typed error, and a required sub-path mount gets its boot image first. The host edge\'s auto-resume (a host key), an app\'s wake and an operator acting across orgs never take this path. Per org: limits.org_overrides[org].resumeViaStart (true/false) wins over this. OFF (default) = /resume runs its own handler, as before.' },
  'flags.files_put_stream_new': { type: 'boolean', default: false, category: 'flags', description: 'PERF: a plain PUT /v1/sandboxes/:id/files of a file that does not exist yet, with a declared length of at least PT_FILE_PUT_STREAM_NEW_MIN_BYTES (4 MiB), is written into the guest while the body arrives, as a stream=true part is, instead of after the whole body is spooled: once the body is admitted and its first byte spooled, the guest stats the path, and only ENOENT streams; an existing path, any other stat answer, an undeclared length or the atomic route keep the plain order. What it gives up, as stream=true does: a body that fails after the write started (client gone, receive timeout, short body) leaves the partial file at the path, where a plain PUT leaves nothing (the caller gets the error); a file another writer creates at the path within the stat round trip is truncated by this write; a dangling symlink stats as ENOENT and is followed, as by a plain write. A successful write is byte for byte the plain one. Prod us-east 2026-12-15, 22.4 MB from a client in us-east: plain 436-603 ms to a sandbox on a host 7 ms from the control plane and 283-324 ms on one 0.3 ms away, the same bytes streamed 272-314 and 219-234 ms. Per org: limits.org_overrides[org].filesPutStreamNew (true/false) wins over this. OFF (default) = every plain PUT spools the whole body before the guest sees a byte, as before.' },
  'flags.files_read_gzip': { type: 'boolean', default: false, category: 'flags', description: 'PERF: GET /v1/sandboxes/:id/files (whole file or an offset/limit window) answers with Content-Encoding: gzip when the request\'s Accept-Encoding takes gzip: the host agent sends the payload as one gzip member coded with Huffman only (no LZ matching), and the control plane passes it to the client undecoded. Text crosses the host\'s and the control plane\'s NICs at 0.64-0.76 of its size (base64 0.752, source code 0.64) at 150-300 MB/s a stream on the host; random bytes go as stored blocks (ratio 1.0, ~0.8 GB/s). Prod us-east 2026-12-26: the vsock leg reads 1.7-2.8 GB/s and the control plane relays ~105 MB/s at ~30% of a core, while the hosts\' NICs are 1000 Mb/s, so a 179 MB read (128 MiB of base64) took 1.6-1.9 s on the wire alone. The answer then has no Content-Length (chunked) and carries x-pt-content-length (the decoded length) and Vary: Accept-Encoding; x-total-bytes, x-pt-eof and x-pt-mode are unchanged and the decoded bytes are byte for byte the plain answer\'s. Fetch (Node, Bun, browsers) and the SDKs decode it; a caller that sends Accept-Encoding: gzip and saves the raw body (requests r.raw, httpx iter_raw, curl -H \'Accept-Encoding: gzip\' without --compressed) saves the gzip member, as HTTP says it asked. Behind a proxy that asks the origin for gzip on every request (Cloudflare in front of api.platinum.dev and api-dev; us-east.api is direct), the proxy gets the encoded answer and serves the client by its own rules: a client that did not ask for gzip can then get the plain bytes without Content-Length (x-pt-content-length still states it). A request that reaches the control plane without gzip in Accept-Encoding (curl without --compressed, direct), a host agent that predates the encoding (it answers plain), and every other caller of the read path are answered as before. The control plane checks the member\'s magic, a size bound and its trailer\'s ISIZE against the length the guest stated, and the host aborts a member whose guest sent short, so a cut read errors instead of decoding short. Needs host agents with vsockrpc_gzip.go (a host roll) to change anything. Per org: limits.org_overrides[org].filesReadGzip (true/false) wins over this. OFF (default) = every read is sent plain, as before.' },
  'flags.spawn_burst_queue': { type: 'boolean', default: false, category: 'flags', description: 'A create waiting for a spawn slot (spawnAdmission.ts) gets burst room: 256 waiters and a 2 s grace instead of 64 and 750 ms, so a 100-create burst on one control plane is admitted whole instead of shedding its tail with 503 spawn_busy. Per org: limits.org_overrides[org].spawnBurstQueue (true/false) wins over this. OFF = 64 / 750 ms, as before.' },
  'flags.exec_long_stream': { type: 'boolean', default: false, category: 'flags', description: 'Long commands over one POST /v1/sandboxes/:id/exec. OFF (default) = a timeout_ms over ~85 s is lowered to ~85 s (timeout_ms_clamped), because the edge cuts a request that has sent no bytes at ~90 s. ON = such a call answers 200 at once, sends a space every 15 s while the command runs, then the same JSON body, and the command gets its timeout_ms up to 290 s (x-pt-exec-streamed: 1). Calls at or under ~85 s are unchanged either way. Per-org: limits.org_overrides[orgId].execLongStream = true enables one org while this is off, false disables one org while it is on.' },
  'flags.cell_runtime_enabled': { type: 'boolean', default: false, category: 'flags', description: 'The `cell` runtime (celld durable objects). OFF = creating a sandbox with runtime:cell is refused (501 runtime_not_enabled) even where the registry marks it available and hosts advertise the isolate runner. Turn on per environment only after the runtime has been validated on a real host. One org: limits.org_overrides[org].cell (true or false) wins over this flag.' },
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
  // Storage budget for the shadow outbox. This is a real trade-off, not a
  // formality: the outbox INSERT lives inside the native settlement transaction,
  // so a table that cannot accept a row would fail the billing write with it.
  // At the backlog ceiling capture stops instead, native settlement continues
  // untouched, and the skipped interval is recorded as a coverage gap rather
  // than reported as parity. Shadow metering must never be the reason billing
  // stops.
  'limits.usage_export_max_backlog': { type: 'number', default: 1_000_000, min: 0, max: 100_000_000, category: 'limits', description: 'Undelivered shadow usage rows tolerated before capture sheds. At the ceiling new capture is skipped and recorded as a coverage gap; native settlement is never blocked by shadow metering. 0 disables the ceiling.' },
  'limits.usage_export_batch_size': { type: 'number', default: 100, min: 1, max: 1000, category: 'limits', description: 'Shadow usage rows claimed and delivered per export batch.' },
  'limits.db_warm_on_open': { type: 'number', default: 32, min: 0, max: 512, category: 'limits', description: 'Warm on open (db/warmOnOpen.ts): how many of the request pool\'s prepared statements a NEW database connection prepares before its first query: those used between 1/min and 30/min (busier ones prepare themselves within seconds), statements run inside a transaction first, then the most used, so a create or start does not pay a describe round trip per statement on a fresh connection. Applies to this control plane\'s request pool only; the control and global pools and out-of-process scripts never warm. 0 stops it within one config refresh, no deploy. Capped by PT_DB_WARM_ON_OPEN (default 128; 0 removes it). Each prepared statement holds ~13-66 KB of server memory for the connection\'s life (24 request connections x 32 x ~30 KB ~ 23 MB); raise it from the [db.warm] eligible= counts.' },
  // Database egress budget (db/egressMeter.ts). The prod database bills every
  // byte a query returns ($0.06/GB, Oct 2026: 7.03 TB, $425.64); 2026-11-05 the
  // control plane pulled ~1.3 MB/s and the nightly cas-gc ~1.45 MB/s, after the
  // fixes then in flight well under 1 MB/s. Read at every [db.egress] window
  // close, so a change applies within one window, no deploy.
  'limits.db_egress_budget_mbps': { type: 'number', default: EGRESS_BUDGET_MBPS_DEFAULT, min: 0, max: 1000, category: 'limits', description: 'Database egress budget, in MB/s (1 MB = 1e6 bytes) received from Postgres by ONE process (db/egressMeter.ts counts every statement\'s reply bytes in the driver). When the rolling rate over PT_DB_EGRESS_BUDGET_SPAN_MIN (default 15 min) exceeds it, the process raises capabilityLost db.egress.over_budget (Sentry / Better Stack) with its top statements, again every 6 h while it stays over. The control plane and the nightly cas-gc each hold their own rate to it. 0 turns the alert off; the [db.egress] log lines continue. Default PT_DB_EGRESS_BUDGET_MBPS, else 2 (2026-11-05: control plane ~1.3 MB/s, cas-gc ~1.45 MB/s while it runs). 1 MB/s is ~$5.18/day at $0.06/GB.' },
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
  // Automatic tier upgrades (tierUpgrade.ts). OFF = the evaluator never runs — no
  // org is ever moved up a tier and no milestone credit is granted, and the
  // dashboard shows the current plan without any "unlock next tier" progression.
  // ON = orgs auto-advance free→t1→t2→t3→t4 as they verify email / add a card /
  // pay real cash (see billing.tier_ladder), and email-verify / card-link
  // milestone credits (billing.grant_*_usd) are granted once each. Upgrades-only:
  // the engine never lowers a tier. Internal orgs and orgs on a manual/non-ladder
  // tier (pro/enterprise/explicit numbers) are never touched.
  'flags.tier_auto_upgrade': { type: 'boolean', default: false, category: 'billing', description: 'Automatic tiers. ON = orgs move free→t1→t2→t3→t4 as they verify email, save a card and pay real cash, and move back down if a refund or chargeback revokes the cash. The first switch-on stamps the cash cutoff, so money paid before it never promotes anyone. OFF = a true kill switch: no evaluation, and every auto tier stops applying, so orgs fall back to their manual/base limits. Internal orgs and manually tiered orgs are never touched.' },
  // Vendor-compatibility endpoints — let an unmodified third-party sandbox SDK
  // talk to Platinum by pointing it at us. OFF by default → the compat routes
  // 404 and no compat code runs. Each vendor gates independently. See
  // apps/api/src/compat/*. Requires the per-vendor domain env (e.g. PT_E2B_DOMAIN).
  'flags.compat_e2b_enabled':     { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/e2b plus configured API/envd hosts return 404.' },
  'flags.compat_daytona_enabled': { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/daytona plus root sandbox/toolbox aliases return 404.' },
  // Cloud-browser vendors (compat/browsers): ON by default on the Dev lane only (PT_SENTRY_ENV=dev,
  // pinned per profile by env.sh), OFF elsewhere until switched on. Each also needs Platinum
  // Browsers on for the caller (flags.browsers_enabled), as every native call does.
  'flags.compat_browserbase_enabled': { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Browserbase SDK compatibility: the Browserbase sessions and contexts API under /compat/browserbase/v1/ on Platinum browsers and profiles (an unmodified @browserbasehq/sdk with baseURL https://<api>/compat/browserbase). OFF = /compat/browserbase returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  'flags.compat_steel_enabled':       { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Steel SDK compatibility: the Steel sessions API under /compat/steel/v1/ on Platinum browsers (an unmodified steel-sdk with baseURL https://<api>/compat/steel). OFF = /compat/steel returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  'flags.compat_kernel_enabled':      { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Kernel SDK compatibility: the Kernel browsers and profiles API under /compat/kernel on Platinum browsers and profiles (an unmodified @onkernel/sdk with baseURL https://<api>/compat/kernel). OFF = /compat/kernel returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  'flags.compat_browser_use_enabled': { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Browser Use SDK compatibility: the Browser Use browsers and profiles API (v2, v3, v4) under /compat/browser-use/api on Platinum browsers and profiles (an unmodified browser-use-sdk with baseUrl https://<api>/compat/browser-use/api/v4). OFF = /compat/browser-use returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  'flags.compat_hyperbrowser_enabled': { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Hyperbrowser SDK compatibility: the Hyperbrowser sessions and profiles API under /compat/hyperbrowser/api on Platinum browsers and profiles (an unmodified @hyperbrowser/sdk with baseUrl https://<api>/compat/hyperbrowser). OFF = /compat/hyperbrowser returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  'flags.compat_anchor_enabled':      { type: 'boolean', default: COMPAT_BROWSERS_DEFAULT, category: 'flags', description: 'Anchor Browser SDK compatibility: the Anchor sessions and profiles API under /compat/anchor/v1 on Platinum browsers and profiles (an unmodified anchorbrowser SDK with base URL https://<api>/compat/anchor). OFF = /compat/anchor returns 404. Default: on for the Dev lane (PT_SENTRY_ENV=dev), off elsewhere.' },
  // Storage metering. OFF by default: turning it on starts billing every
  // sandbox's disk (disk_gb) per GiB-hour at pricing.storage_gb_hour_micros —
  // for RUNNING sandboxes (on top of cpu+ram) AND STOPPED ones (disk-only, no
  // compute), matching a running+standby storage model. Until it's
  // flipped on, billing is cpu+ram only (the prior behavior), so this ships
  // with zero invoice impact and you enable it deliberately.
  'billing.write_mode': { type: 'string', default: 'events', category: 'billing', validate: validateBillingWriteMode, description: 'Whether usage is metered at all, and where it is recorded. disabled = NO metering: the 60s sampler is not scheduled, no watermark moves, no credit is debited, no spend-limit scan runs, and no row is written. Correct while billing is not live — a per-minute accounting loop for usage nobody is charged for is pure cost. events = the per-minute billing_events rows only. dual = rows AND accumulators, so the two can be reconciled. accumulators = accumulators only; the per-minute rows stop but metering continues. ONE value rather than several booleans on purpose: independently mutable flags can combine into states that advance the watermark past seconds recorded nowhere. Re-enabling records a global resume epoch; each next settlement floors its interval there, so disabled time is never retro-billed.', internal: true },
  // THE ONE SWITCH: which system meters and bills.
  //
  // Separate from billing.write_mode, which chooses where NATIVE accounting
  // records what it settled. This chooses WHICH SYSTEM is in charge at all, and
  // today it accepts exactly one answer: the shadow integration is observe-only,
  // so `openmeter` is refused at write time with the reason rather than accepted
  // and then ignored. See openmeter/meteringSource.ts for what has to exist
  // before that changes.
  // Written only by the write-mode transition.  Every watermark writer floors
  // its own anchor at this instant, which lets a resume be atomic without
  // locking the entire fleet of watermark rows in an admin transaction.
  'billing.resume_at': { type: 'string', default: '', category: 'billing', validate: validateEligibilityStartedAt, description: 'Internal metering-resume epoch. Do not edit directly.', internal: true },
  'billing.compact_read_from': { type: 'string', default: '', category: 'billing', validate: validateCompactReadFrom, description: 'THE COVERAGE BOUNDARY between the per-minute billing_events rows and the compact usage segments. Empty (the default) = the segments are read by nobody and every usage reader behaves exactly as it did before, which is what makes deploying the compact writer a no-op until an operator deliberately cuts over. Once set to an instant C, raw uptime rows count only where ts < C and segments count only where settled_through >= C, so every settlement is counted exactly once by exactly one side. NOT settable through the ordinary config path: setting it without atomically closing every open segment and bumping open_ver would leave in-flight settlements folding pre-C seconds into a post-C segment, which double-counts. Use the cutover action, which does all three in one transaction.', internal: true },
  'flags.sandbox_schedules': { type: 'boolean', default: false, category: 'flags', description: 'POST /v1/sandboxes/:id/schedules: cron schedules that start a stopped sandbox, run a command as a managed process and stop it again (sandboxSchedules.ts). OFF = the routes answer 403 schedules_not_enabled and the runner claims nothing.' },
  'flags.bill_storage': { type: 'boolean', default: false, category: 'flags', description: 'Meter sandbox disk per GiB-hour, running and stopped. Projected from billing.mode: always on.', internal: true },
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
  // to the absolute create-schema max — sandboxes.ts GPU_CPU_MAX etc.; 16 vCPU and 32 GB without GPUs — which Zod enforces
  // as the hard ceiling, so a tier value above it can't take effect).
  'limits.org_max_cpu':     { type: 'number', default: parseInt(process.env.PT_ORG_MAX_CPU ?? '2'),      min: 1,   max: 64,     category: 'limits', description: 'Default (free-tier) max vCPU per SINGLE sandbox for an unassigned org. Per-tier via limits.tiers[tier].maxCpu, per-org via limits.org_overrides[org].maxCpu.' },
  'limits.org_max_ram_mb':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_RAM_MB ?? '2048'), min: 128, max: 262144,  category: 'limits', description: 'Default (free-tier) max RAM (MB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxRamMb.' },
  'limits.org_max_disk_gb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_DISK_GB ?? '10'),  min: 1,   max: 100,    category: 'limits', description: 'Default (free-tier) max disk (GB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxDiskGb.' },
  'limits.root_disk_max_gb': { type: 'number', default: 500, min: 10, max: 2000, category: 'limits', description: 'Largest disk (GB) a sandbox whose root disk is a volume may have: its plan\'s per-sandbox disk cap x5, never past this. Its disk is billed by the bytes it stores, not by its size, and it boots on a device of this size so it can grow live to it (diskGrow.ts, vold VolMount.deviceBytes).' },
  'limits.root_disk_autogrow': { type: 'boolean', default: true, category: 'limits', description: 'A running sandbox whose root disk is a volume grows its disk live by itself when it passes 90% used, up to its plan\'s root disk cap (limits.root_disk_max_gb). A sandbox can set its own limit or turn it off (/resize disk_autogrow_max_gb).' },
  'limits.disk_autogrow_max_gb': { type: 'number', default: 0, min: 0, max: 100, category: 'limits', description: 'A running sandbox whose own disk passes 90% used grows live (no restart) by half, at least 10 GB, up to this size, never past its plan\'s per-sandbox disk cap, and is billed at the new size (diskGrow.ts). 0 turns it off. A guest that cannot grow its filesystem online is left alone.' },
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
  // Per-ORG AGGREGATE resource pool — the TOTAL vCPU / RAM / disk summed across all
  // of an org's allocated (running/starting/provisioning) sandboxes, the Daytona
  // model. ALWAYS FINITE: there is no unlimited org (orgPoolLimits). These are the
  // last fallback when neither the org nor its tier names a positive value.
  // Enforced at create admission (sandbox_spawn_admit_pool), resize and start.
  // Stopped/archived sandboxes free the pool, matching per-host cpu_allocated.
  //
  // Prod 2026-11-02: three orgs sat on tiers whose pool was 0 = "unlimited". One
  // of them spilled 1.3 TB of CI runners onto the shared fleet and every 12 GB
  // create of another org was refused for four hours.
  'limits.org_max_total_cpu':     { type: 'number', default: positiveIntEnv('PT_ORG_MAX_TOTAL_CPU', 32),        min: 1, max: 1_000_000, category: 'limits', description: 'Default per-org AGGREGATE vCPU pool: max total vCPU across all allocated sandboxes, for an org whose tier names none. Always finite. Per-tier via limits.tiers[tier].maxTotalCpu.' },
  'limits.org_max_total_ram_mb':  { type: 'number', default: positiveIntEnv('PT_ORG_MAX_TOTAL_RAM_MB', 65536),  min: 1, max: 1_000_000_000, category: 'limits', description: 'Default per-org AGGREGATE RAM pool (MB) across all allocated sandboxes, for an org whose tier names none. Always finite. Per-tier via limits.tiers[tier].maxTotalRamMb.' },
  'limits.org_max_total_disk_gb': { type: 'number', default: positiveIntEnv('PT_ORG_MAX_TOTAL_DISK_GB', 320),   min: 1, max: 10_000_000, category: 'limits', description: 'Default per-org AGGREGATE disk pool (GB) across all allocated sandboxes, for an org whose tier names none. Always finite. Per-tier via limits.tiers[tier].maxTotalDiskGb.' },
  // Per-org cap on BACKGROUND heavy ops in flight fleet-wide (archive, backup,
  // unarchive, fetch_snap, migrate, transfer). One org auto-archiving/rebalancing
  // its whole fleet used to enqueue these UNBOUNDED per org — they do not count
  // against org_max_inflight (that guards user-facing spawns), so a single org's
  // churn saturated every host's disk/NIC and stalled co-resident boots. This
  // bounds how many an org may have outstanding before the reconciler DEFERS its
  // next auto-archive to a later tick. It NEVER touches user-facing start/create/
  // resume/restore — those don't go through the reconciler sweep. Read live, like
  // ram_alloc_ratio. Per-org override is a follow-up via the orgPoolLimits shape.
  'limits.org_max_heavy_inflight': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_HEAVY_INFLIGHT ?? '8'), min: 1, max: 10_000, category: 'limits', description: 'Max BACKGROUND heavy ops (archive/backup/unarchive/fetch_snap/migrate/transfer) one org may have in flight fleet-wide before the reconciler defers its next auto-archive. A noisy-neighbour guard on background byte-movers; does NOT cap or delay user-facing start/create/resume/restore. Read live.' },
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
  'limits.vol_write_global_slots': { type: 'number', default: 8, min: 1, max: 64, category: 'limits', description: 'Process-wide cap on volume writers that may hold a database connection at once, counted separately for /v1 file writes and for host commit submits (vol/writeSlots.ts). Each writer queues on its volume row lock, so without a cap enough hot volumes can hold the whole 24-connection pool (prod 2026-10-30). Writers past the cap wait in memory. Read live.' },
  'limits.vol_transfer_volume_inflight_bytes': { type: 'number', default: 268435456, min: 0, max: 1099511627776, category: 'limits', description: 'Request bytes one volume may have in flight on the /v1 file API in this CP process (vol/transfer.ts): file writes (PUT files/content, the declared length or 64 MiB when undeclared) and upload blocks (1 MiB each), counted from the moment a request is admitted until it answers. Past it a request gets 429 transfer_limit_exceeded with Retry-After: 1 and nothing is read. Bounds the bodies one volume holds in CP memory and sends at its gateway at once. 0 = no limit. Read live.' },
  'limits.vol_never_expire_stored_bytes': { type: 'number', default: 429496729600, min: 1073741824, max: 10995116277760, category: 'limits', description: 'The stored-bytes budget of a volume whose retention is never_expire (vol/limits.ts volumeStoredBudget), history and pending uploads included: the larger of this and size x vol.stored_bytes_factor. With a retention.max_stored_bytes, the smaller of that value and this budget: a client value only lowers its own volume. Also the most a retention.max_stored_bytes may name (a larger one is a 400). Lowering it lowers at once every never_expire volume whose budget comes from it, never below size x factor. Default 400 GiB: a new paid-tier volume (100 GiB x factor 4). The organization budget applies on top. Read live.' },
  'limits.vol_transfer_org_inflight_bytes': { type: 'json', default: {}, validate: validateVolTransferOrgInflight, category: 'limits', description: 'The same in-flight byte cap per org, across all its volumes, in this CP process: {"<orgId>": 536870912, "*": 0}. "*" applies to orgs not listed; absent or 0 means no org cap (the default: one org can be a whole platform, Kortix). 429 transfer_limit_exceeded with scope "org". Read live.' },
  'limits.vol_file_org_rate': { type: 'json', default: {}, validate: validateVolFileOrgRate, category: 'limits', description: 'Live throttle on the /v1 volume file API per org, in requests per second: {"<orgId>": 2, "*": 0}. "*" applies to orgs not listed; absent or 0 means no limit. Over the rate a request gets 429 with Retry-After. Burst is 2 s of rate. In-memory per CP process. The lever for one tenant flooding volume files (prod 2026-10-30).' },
  'limits.spawn_org_rate_per_s': { type: 'number', default: 20, min: 0, max: 1000, category: 'limits', description: 'Per-ORG sandbox-spawn request rate (req/s sustained), across every IP and user in the org. Deliberately looser than the per-IP bucket: it is an anti-flood ceiling, not a fair-share quota. 0 disables the org bucket. Independent of PT_SPAWN_RATE_PER_S (the per-IP bucket). Note: in-memory per CP process, so on a multi-CP or blue-green-overlap deploy the effective rate is N x this value.' },
  'limits.spawn_org_burst':      { type: 'number', default: 100, min: 1, max: 10000, category: 'limits', description: 'Burst size for the per-org spawn bucket. Must comfortably exceed a legitimate fan-out (an org may hold 25-500 sandboxes by tier and creates them in bursts), so only abuse trips it.' },
  // NO ORG MAY TAKE THE REGION DOWN, whatever its tier says (prod 2026-11-02:
  // one org's pool, sized in isolation, filled the shared fleet and starved
  // every other org for four hours). An org's EFFECTIVE pool is the smaller of
  // its configured pool and this share of the region's placeable supply (ready
  // hosts x allocation ratios), and never less than one host. Applies to every
  // org, internal ones included, on every path that allocates compute.
  'limits.org_max_fleet_share_pct': { type: 'number', default: 40, min: 1, max: 100, category: 'limits', description: 'Max share (%) of a region\'s placeable CPU, RAM and disk that ONE org may hold allocated, whatever its tier or override says; never less than one host. Every org, internal ones included, on create, start, resume, resize, clone and fork. The org caps out with 429 pool_exceeded instead of starving the region. Read live.' },
  // PERF lever for create pickup. The create tx takes pg_advisory_xact_lock
  // on sbx-spawn:<org>:<region> (api/sandboxes.ts), which SERIALIZES same-org
  // same-region creates — the measured source of create-pickup p90 for one
  // high-volume org. The key keeps its historical name: it once applied only to
  // orgs with an unlimited pool, and there are none now (orgPoolLimits).
  'limits.spawn_skip_lock_unlimited_orgs': { type: 'boolean', default: false, category: 'limits', description: 'PERF: skip the per-org/region sbx-spawn advisory lock on create, for every org. OFF (default) = every non-admin create takes the lock — FAIL-SAFE. With the lock skipped, the two counts it protected are admitted before the create transaction instead, atomically, by one short statement (sandbox_spawn_admit_pool, spawnInflightGate.ts): the in-flight cap and the org\'s aggregate CPU/RAM/disk pool. Name uniqueness is backstopped by sandboxes_org_name_uniq (post-tx 23505 -> 409 name_taken), vsock-cid by sandboxes_host_vsock_cid_uniq + withRetry (post-tx 503), host capacity by schedule() SELECT..FOR UPDATE + atomic UPDATE hosts. After enabling, watch create pickup p90 and the name_taken/vsock 409/503 rates.' },
  'create.env_by_ref_min_bytes': { type: 'number', default: 16384, min: 0, max: 10_000_000, category: 'limits', description: 'PERF: a sandbox.create / restore_clone whose env JSON is at least this many bytes carries a reference instead of the env; the host command poll reads it from the sandbox row the spawn transaction inserted (hostCommandEnv.ts). One tenant\'s creates wrote 117-204 KB of env into the command (writes 168-223 ms p50, prod 2026-11-03). 0 = always copy the env (the old path).' },
  'hosts.poll_claim_deadline_ms': { type: 'number', default: 2000, min: 0, max: 30_000, category: 'limits', description: 'A host\'s command poll answers within this many ms of starting its first claim (hostCommandClaim.ts claimHostCommandsWithin; the host gives an answer 3 s to start): a claim with no answer by then (its database connection gone silent) is answered empty at once, so the host polls again on another connection; what the late claim took is made due again when it lands (releaseLateClaim: still in progress, picked_at moved past the 3 s redelivery line) and the host woken. The next poll of that host claims without a deadline, so a slow database never starves it. Prod 2026-12-09, 100 creates at once: one host\'s claim stalled 3.4 s on a dead connection after its poll had already timed out, and its commands reached it 12.5 s after their creates committed. Normal claims: p50 27 ms, p90 50 ms. 0 = wait for the claim however long it takes (the old path).' },
  'hosts.poll_claim_max': { type: 'number', default: 0, min: 0, max: 64, category: 'limits', description: 'PERF: the most commands one host command poll claims (POST /internal/hosts/:id/commands/poll, hostCommandClaim.ts pollClaimLimit), in place of the host agent\'s own ?max=4; at most 64, the most ids one ack takes. The agent asks for its next batch only once the last is in, so a host took its queue 4 commands per poll round trip: prod us-east 2026-12-15, 100 creates at once on 2 hosts, each host took its ~50 restores in 12-14 polls over ~0.8 s and a create waited p50 204 ms / p90 290 ms from its commit to the poll that handed it out. A larger batch hands a host what is due in one claim. It changes how many round trips a backlog takes, not what a host holds: an agent that got commands polls again at once. Archives and builds keep their own caps inside the claim. No host roll needed: the control plane decides. An integer; 0 (default) = the host\'s ask, as before.', validate: (v) => Number.isInteger(v) ? null : `must be an integer 0-64 (0: the host\'s own ask), got ${JSON.stringify(v)}` },
  'hosts.capacity_giveback_setwise': { type: 'boolean', default: false, category: 'limits', description: 'PERF: a host\'s report of an org\'s delete gives the sandbox\'s room back set-wise per host (scheduler.ts foldCapacityGivebacks): the report\'s transaction writes one row of host_capacity_givebacks (one per command: a report sent twice gives back once) instead of an UPDATE of the host\'s row, and the rows of a host are folded into its *_allocated counters in one statement per host per batch, or by the capacity recomputes, which take the rows they read in the same statement, so the counters always equal what the per-report UPDATEs would have left. Prod us-east 2026-12-28, the board\'s c100 through NYC: 37-43% of NYC\'s busy request connections were delete reports waiting for their host\'s row (pg_stat_activity every 25 ms). Between a report and its fold (milliseconds; after a failed fold, until the next fold of the host or the recompute) the host shows the room still taken. The row holds what the old UPDATE would take off at the report (the sandbox\'s room, or less when the host has less booked once the unfolded rows are counted), so a host whose counter a recompute already lowered ends where it did before. Except when that recompute commits in the few milliseconds between a report\'s read and its commit (the old UPDATE waited for it): then, only on a host the recompute left booked below the room of the reports it caught, the host\'s shared counter ends lower than the old path left it, by at most the room reserved on that host between those reports and their fold and never more than the room of the reports caught (one sandbox\'s cpu, RAM and disk for one report). The next capacity recompute after those reservations run puts it back (the reconciler every 10 s, or at once on a placement refused for room); meanwhile the measured gates (overcommit.host_ram_refuse_pct, overcommit.vm_slice_refuse_pct, overcommit.host_cpu_refuse_pct) still refuse placement on a host whose real memory or CPU is full. Before rolling the code back past this setting, turn it off and wait for host_capacity_givebacks to be empty. Only for orgs that batch their create gates (createGateBatch). OFF (default) = every report gives back with its own UPDATE as before. Per org: limits.org_overrides[org].capacityGivebackSetwise (true/false) wins over this.' },
  'flags.delete_pool_share': { type: 'boolean', default: false, category: 'flags', description: 'PERF: the DELETE /v1/sandboxes/:id transactions of the orgs with the setting may hold at most a quarter of a control-plane process\'s request pool at once, and the hosts\' reports of those deletes another quarter (deletePoolShare.ts); the next of each waits in order in the process, never in the pool\'s own queue ahead of a create\'s report, and fails 503 (53300) after the pool\'s 5 s connect deadline as a stalled pool does (a host retries its report at once, without a slot); a delete sent from outside a request (the TTL sweep) is never held. Prod us-east 2026-12-28, the board\'s c100 through NYC: of NYC\'s busy request connections, the hosts\' delete reports waiting for their host\'s row were 37-43%, the deletes\' own transactions 24-27%, the creates\' reports 0-1% (pg_stat_activity every 25 ms). Nothing is reserved and nothing added: no new connection, no change to any pool\'s size. Only for orgs that batch their create gates (createGateBatch). OFF (default) = every delete and report as before. Per org: limits.org_overrides[org].deletePoolShare (true/false) wins over this.' },
  'hosts.complete_cross_process': { type: 'boolean', default: false, category: 'limits', description: 'PERF: a create, start or clone served by one control-plane process whose host reports to ANOTHER process of the region (a second node, the other blue-green colour) completes there as it would where it was served. (1) The boot hint that lets a report commit in one round trip (hosts.complete_pipelined, bootOrgHint.ts) is handed to the other processes over the region\'s LISTEN/NOTIFY wake (dbWake.ts pt_boot_hint, batched like the sandbox events): the process that hears it completes that command in one round trip instead of five. (2) A one-trip completion of such a boot tells the other processes its sandbox and command events with a NOTIFY inside its own transaction, delivered at its COMMIT, instead of a NOTIFY of its own behind it on the request pool (flags.sandbox_events_db_wake must be on). Prod us-east 2026-12-28, 100 creates at once served by the Ashburn node and reported to NYC: from the start of the report to its event reaching Ashburn p50 74 ms, p95 159 ms, 57-78 ms with no queue. Only for orgs that batch their create gates (createGateBatch) and have hosts.complete_pipelined; a hint is advisory, the completion\'s statement checks the command, the sandbox and the org. OFF (default) = no hint leaves its process, every event is notified after the commit as before. Per org: limits.org_overrides[org].completeCrossProcess (true/false) wins over this.' },
  'hosts.complete_pipelined': { type: 'boolean', default: false, category: 'limits', description: 'PERF: a host\'s completion of a sandbox.create, sandbox.restore_clone or sandbox.start that reports the sandbox running (POST /internal/hosts/:id/commands/complete) commits in ONE database round trip instead of four (five for a start) (api/hosts.ts completeRunningInOneTrip): the command\'s finalize, the sandbox row\'s lock, its running transition (guarded on that finalize having landed, on the host still owning the row, on the row being live and in a state that may become running, and for a start on it being the sandbox\'s newest start) and COMMIT go out as one pipelined batch, with the host.* audit row behind the COMMIT. Anything else, or any guard that does not hold, rolls the batch back and takes the ordinary path unchanged: a duplicate or late completion, a failure, any other op or state, a mounted create, carried mount reports. The drive-sync scan after a running report runs only when the sandbox has live mounts. OFF (default) = every completion exactly as before. Per org: limits.org_overrides[org].completePipelined (true/false) wins over this for that org. Only the completion of the very command a create or start sent by this control plane for an org with the setting tries it, once (bootOrgHint.ts): any other report, a duplicate or a late completion never does, and the statement checks the row\'s org again.' },
  'hosts.complete_pipelined_clone': { type: 'boolean', default: false, category: 'limits', description: 'PERF: hosts.complete_pipelined for a sandbox.clone too: the host\'s running report of a clone or a create from a snapshot (POST /v1/sandboxes/:id/clone, POST /v1/sandboxes/from-snapshot: a cold boot of the snapshot\'s disk, api/sandboxes.ts restoreSnapshotAsNewSandbox) commits in ONE database round trip instead of four, with the same statement, guards and fallback as a create\'s (api/hosts.ts completeRunningInOneTrip). The answer of a waited from-snapshot is woken by that commit, so it comes ~3 round trips sooner (prod: ~14 ms each). Needs hosts.complete_pipelined (or its org override) as well: the statement checks that one on the row. A memory fork\'s clone is never tried. OFF (default) = every clone completion exactly as before. Per org: limits.org_overrides[org].completePipelinedClone (true/false) wins over this for that org.' },
  'hosts.complete_pipelined_stop': { type: 'boolean', default: false, category: 'limits', description: 'PERF: the host\'s report that a POST /v1/sandboxes/:id/stop or /pause stopped its sandbox (sandbox.stop done, state stopped, its own capture token) commits in TWO database round trips instead of ten (api/hosts.ts completeStopInTwoTrips): the command finalize, the sandbox row lock and the billing settlement\'s reads go out together, then the settlement\'s writes, the host capacity given back and the stopped row go out with the COMMIT. The stop\'s waiter (?wait_for_state=stopped) is woken by that COMMIT, ~8 round trips sooner (prod us-east: ~7 ms each). Only the completion of a stop this control plane enqueued for an org with the setting, once; any guard that does not hold (a late or duplicate report, a row that moved on, a billing refusal) rolls back with nothing kept and the ordinary completion runs as before. OFF (default) = every stop completion exactly as before. Per org: limits.org_overrides[org].completePipelinedStop (true/false) wins over this for that org.' },
  'hosts.env_value_hash_min_bytes': { type: 'number', default: 16384, min: 0, max: 10_000_000, category: 'limits', description: 'PERF: the host command poll reads a by-reference env with every string value at or over this many bytes as its sha256, and fills those values from the control plane\'s own cache of values it has read before (hostCommandEnv.ts). One tenant\'s 117-204 KB env took 59-90 ms to come back over new PlanetScale sockets on every start and create (prod 2026-11-08) while its big values repeat. 0 = read the whole env every time (the old path).' },
  'start.env_by_ref_min_bytes': { type: 'number', default: 16384, min: 0, max: 10_000_000, category: 'limits', description: 'PERF: a sandbox.start whose env JSON is at least this many bytes carries a reference instead of the env, and the host command poll reads the env from the sandbox row at delivery (hostCommandEnv.ts). Writing ~166 KB of env into every start command cost 121 ms p50 of the start (prod 2026-11-03); reading it back costs one round trip. 0 = always copy the env into the command (the old path).' },
  'create.collapse_spawn_tx': { type: 'boolean', default: false, category: 'limits', description: 'PERF: collapse the spawn transaction\'s round trips. Reuses the already-read host row for the snapshot-presence check, and on the plain create path (no secret bindings, no mounts, no idempotency key) pipelines the sandbox INSERT, billing watermark and host command on the transaction\'s connection. OFF (default) = the sequential path, current behaviour.' },
  // EXPERIMENTAL apps quota (flags.apps_enabled). Default max live apps per org.
  'limits.org_max_apps': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_APPS ?? '5'), min: 0, max: 1_000_000, category: 'limits', description: 'Default max live apps per org (EXPERIMENTAL /v1/apps). Per-org overrides via limits.org_overrides[orgId].apps.' },
  // EXPERIMENTAL apps — GitHub App creds for the zero-friction "connect GitHub"
  // flow (register the App ONCE by hand, paste id/key/secret here or via env).
  // Empty = the App connect flow is disabled; PAT connections still work.
  'github.app_id':          { type: 'string', default: process.env.GITHUB_APP_ID ?? '',          category: 'github', description: 'GitHub App id (or client id) — iss claim for installation-token JWTs.' },
  'github.app_slug':        { type: 'string', default: process.env.GITHUB_APP_SLUG ?? '',        category: 'github', description: 'GitHub App slug → the install URL github.com/apps/<slug>/installations/new.' },
  'github.app_private_key': { type: 'string', secret: true, default: process.env.GITHUB_APP_PRIVATE_KEY ?? '', category: 'github', description: 'GitHub App private key (PEM). Signs the RS256 JWT that mints installation tokens.' },
  'github.app_client_id':     { type: 'string', default: process.env.GITHUB_APP_CLIENT_ID ?? '',     category: 'github', description: 'GitHub App OAuth client id (verify installer via code→user token).' },
  'github.app_client_secret': { type: 'string', secret: true, default: process.env.GITHUB_APP_CLIENT_SECRET ?? '', category: 'github', description: 'GitHub App OAuth client secret.' },
  'github.webhook_secret':  { type: 'string', secret: true, default: process.env.GITHUB_WEBHOOK_SECRET ?? '',   category: 'github', description: 'GitHub App webhook secret — verifies X-Hub-Signature-256 on the App\'s own webhook, POST /v1/apps/github/webhook. Empty = pushes reach an app only through a webhook added to its repository.' },
  // Runners: a second GitHub App, separate from the apps one above, because it
  // needs Actions read and self-hosted runners read/write on the repositories
  // it runs jobs for. Empty id or private key = /v1/runners answers 503
  // (runners/github.ts runnerAppConfigured). GitHub's setup redirect
  // (installation_id, code, state) is relayed by the signed-in browser to
  // POST /v1/runners/installations/callback, and "Request user authorization
  // (OAuth) during installation" must be on so that redirect carries a code.
  // The one switch for the whole Runners product. OFF = invisible and inert:
  // /v1/runners answers 404, the dashboard hides Runners, the webhook admits
  // no new job (it still follows jobs already recorded to their end), and
  // nothing wakes for one. ON with no App configured still answers 503.
  'runners.enabled': { type: 'boolean', default: true, category: 'runners', description: 'Platinum Runners on this deployment. OFF = /v1/runners answers 404 for everyone, the dashboard hides Runners, the runner webhook is acknowledged but admits no new job (jobs already recorded are still followed to their end so their history closes), and no runner VM is started for one. Read on every request, so flipping it takes effect without a restart.' },
  'runners.github_app_id':            { type: 'string', default: process.env.RUNNERS_GITHUB_APP_ID ?? '',          category: 'runners', description: 'Runners GitHub App id: iss claim for the App JWT that mints installation tokens.' },
  'runners.github_app_slug':          { type: 'string', default: process.env.RUNNERS_GITHUB_APP_SLUG ?? '',        category: 'runners', description: 'Runners GitHub App slug: the install URL github.com/apps/<slug>/installations/new.' },
  'runners.github_app_private_key':   { type: 'string', secret: true, default: process.env.RUNNERS_GITHUB_APP_PRIVATE_KEY ?? '', validate: privateKeyProblem, category: 'runners', description: 'Runners GitHub App private key (PEM). Signs the RS256 App JWT.' },
  'runners.github_app_client_id':     { type: 'string', default: process.env.RUNNERS_GITHUB_APP_CLIENT_ID ?? '',     category: 'runners', description: 'Runners GitHub App OAuth client id: exchanges the install redirect\'s code for the installer\'s user token.' },
  'runners.github_app_client_secret': { type: 'string', secret: true, default: process.env.RUNNERS_GITHUB_APP_CLIENT_SECRET ?? '', category: 'runners', description: 'Runners GitHub App OAuth client secret. Also keys the HMAC on the install flow\'s state.' },
  'runners.max_job_minutes':        { type: 'number', default: 360, min: 5, max: 360, category: 'runners', description: 'Runners: the longest one job may run, in minutes, past which its runner VM is stopped (runners/abuse.ts). One org (or its tier) is set lower with limits.org_overrides[org].runnerMaxJobMinutes or limits.tiers[tier].runnerMaxJobMinutes; never above this. 360 is GitHub\'s own job limit.' },
  'runners.tests_upload_url':       { type: 'string', default: '', category: 'runners', description: 'Runners test analytics: the URL runner VMs upload test reports to (POST <url>/v1/runners/tests/upload). Empty = the public API URL. A loopback URL turns collection off (a VM cannot reach it).' },
  'runners.tests_retention_days':   { type: 'number', default: 90, min: 1, max: 3650, category: 'runners', description: 'Runners test analytics: days of test results and uploads kept; a test not seen for this long is forgotten unless quarantined.' },
  'runners.tests_max_upload_mb':    { type: 'number', default: 10, min: 1, max: 100, category: 'runners', description: 'Runners test analytics: the largest report one upload may carry, in MB, compressed or not.' },
  'runners.abuse_notify_emails':    { type: 'string', default: '', category: 'runners', description: 'Runners abuse notices: comma-separated operator addresses emailed when the guard flags or stops a runner VM. Empty = log only.' },
  'runners.abuse_notify_url':       { type: 'string', secret: true, default: '', category: 'runners', description: 'Runners abuse notices: a Slack-compatible webhook URL posted a `text` line and the notice. Empty = none.' },
  'runners.spawns_per_min_restricted': { type: 'number', default: 10, min: 0, max: 10000, category: 'runners', description: 'Runners: runner VMs a restricted org (free tier: never deposited) may start per minute (runners/abuse.ts spawnRoom, asked by the controller). 0 = none.' },
  'runners.spawns_per_min_global':  { type: 'number', default: 600, min: 0, max: 100000, category: 'runners', description: 'Runners: runner VMs this region may start per minute across every org (runners/abuse.ts spawnRoom).' },
  'runners.api_max_concurrent':     { type: 'number', default: 2, min: 0, max: 100000, category: 'runners', description: 'API runner VMs (POST /v1/sandboxes with runner, metadata runner=api): how many one org may have live at once (runners/apiRunners.ts apiRunnerAdmission). Raised for one org (or its tier) with limits.org_overrides[org].apiRunnerMax or limits.tiers[tier].apiRunnerMax; 0 there = none. A self-serve org starts at this.' },
  'runners.api_max_vcpu':           { type: 'number', default: 4, min: 2, max: 32, category: 'runners', description: 'API runner VMs: the most vCPUs one may have (runners/apiRunners.ts apiRunnerAdmission). Raised for one org (or its tier) with limits.org_overrides[org].apiRunnerMaxCpu or limits.tiers[tier].apiRunnerMaxCpu. The plan\'s per-sandbox cap (overSpecCap) still applies on top.' },
  'runners.api_free_minutes':       { type: 'number', default: 3000, min: 0, max: 10_000_000, category: 'runners', description: 'API runner VMs: free 2-vCPU runner minutes per org per calendar month (UTC), given back as a billing credit (a grant ledger row) for what the month\'s runner-tagged sandboxes (metadata runner=api) were actually charged (their settled uptime debits; usage metered while debits were off for the org earns nothing), up to what that many 2-vCPU minutes cost at the live prices. Each region credits its own sandboxes\' charges and all regions share the one cap (runners/allowance.ts, every 30 min on each region\'s leader). 0 = off. One org (or its tier): limits.org_overrides[org].apiRunnerFreeMinutes or limits.tiers[tier].apiRunnerFreeMinutes, 0 included.' },
  'runners.github_app_webhook_secret': { type: 'string', secret: true, default: process.env.RUNNERS_GITHUB_APP_WEBHOOK_SECRET ?? '', category: 'runners', description: 'Runners GitHub App webhook secret: verifies X-Hub-Signature-256 on its webhook deliveries.' },
  'runners.caches': { type: 'json', default: RUNNER_CACHES_DEFAULT, validate: validateRunnerCaches, category: 'runners', description: 'Runners: the caches beside actions/cache that a runner VM uses, each served by its host\'s runner cache (apps/runner-cache) and switched on per VM through run-job.sh\'s stdin (runners/caches.ts). Every one is off by default and each "on" is its kill switch, read at every spawn. {"git": {"on", "repos": [GitHub repository ids], "owners": [GitHub account ids], "autoMinJobs": N}: the git warm cache: a runner VM gets its job\'s repository\'s mirror (the default branch alone) during that job\'s checkout, once GitHub has said which job it took and that the checkout\'s token can read the repository, never at boot or job start; the listed repositories and owners, plus with autoMinJobs > 0 any repository with that many runner VMs that took a job in the last 24 h; no list and autoMinJobs 0 = every repository. "actions": {"on"}: the action archive cache. "releases": {"on", "redirect"}: Electron\'s release downloads through the cache, and with redirect JavaScript actions\' release downloads too. "eslint": {"on", "repos": {"<repository id>": "safe"|"local"|"all"}, "owners": {"<account id>": mode}}: the ESLint result cache for those repositories only. "dockerMirror": the Docker Hub mirror URL runner templates were built with (PT_DOCKER_MIRROR), kept in the VM; "" = taken out before dockerd starts. "dockerMirrorAll": true = dockerMirror on templates built without one too (daemon.json written, a plain http:// mirror listed as insecure); false (the default) = only where the template has a daemon.json. "aptProxy": the host\'s apt proxy, "http://10.42.0.1:3142" (infra/scripts/install-apt-proxy.sh): the stock Ubuntu and Debian http:// archives through it while it answers, directly otherwise; every other source directly; "" = off. "warm": {"on", "repos": {"<repository id>": ["2404", ...]}, "branches": {"<repository id>": "<branch>"}, "maxGb": 8, "minHours": 6}: warm templates (runners/images/warm.ts), the org\'s own template per listed repository and image with its pnpm store and the Docker images it lists in .github/runner-images.txt baked in, rebuilt when those inputs change, at most once per minHours.' },
  'runners.warm_pool': { type: 'json', default: RUNNER_WARM_POOL_DEFAULT, validate: validateRunnerWarmPool, category: 'runners', description: 'Runners: ready runner VMs kept waiting ahead of demand (runners/warmPool.ts), so a job is picked up by a runner that is already registered instead of waiting for a VM to be created and booted. {"on": kill switch, "orgs": {"<org id>": {"<label>": count}}, "activeMinutes": 60, "idleMinutes": 30, "reserveSlots": 1}. Each listed org keeps `count` idle runners of the label in every pool (runner scope and label) of its that ran a job of the label in the last activeMinutes, within its runner cap; queued jobs come first. A warm VM is an ordinary runner VM and is billed to the org like any idle runner VM (per second it exists). One idle for idleMinutes is replaced. A refill starts only while the hosts the org\'s runners are placed on keep reserveSlots slots of the label\'s size free beyond it, and never spills from runners.host_pool to the general fleet. Off, or an org not listed: VMs start on demand only, as before.' },
  'runners.runner_group': { type: 'string', default: '', validate: (v) => (typeof v === 'string' && v.length <= 200 ? null : 'must be a runner group name of at most 200 characters, or empty'), category: 'runners', description: 'The runner group an organization\'s runner VMs register in, by name (runners/github.ts runnerGroupId). Empty (the default): GitHub\'s Default group (id 1). The name is resolved to an id per installation through GitHub\'s runner-groups list and cached for 10 minutes; a name the organization has no group of falls back to Default, with one warning per installation. While the list cannot be read no runner is registered: the start fails and is tried again. A personal account\'s repository runners take no group. Set it when an organization keeps Default closed to some repositories (public ones, say) and makes a group for these runners.' },
  'runners.host_pool': { type: 'string', default: '', validate: (v) => (typeof v === 'string' && (v === '' || /^[a-z0-9][a-z0-9-]{0,31}$/.test(v)) ? null : 'must be empty or a pool name: 1-32 of [a-z0-9-], starting with a letter or digit'), category: 'runners', description: 'The dedicated host pool runner VMs ask for first (hostPools.ts), falling back to the general fleet when it has no room: the controller creates each runner sandbox with pool=<this> and pool_fallback from runners.host_pool_fallback. An org without a grant for the pool (limits.org_overrides[org].pools) gets the general fleet. Empty (the default) or "general": the general fleet only.' },
  'runners.host_pool_fallback': { type: 'boolean', default: true, category: 'runners', description: 'Runners: whether a runner VM may spill onto the general fleet when runners.host_pool has no room (hostPools.ts pool_fallback). ON (the default) = pool_fallback any: the general fleet takes it. OFF = pool_fallback none: the create gets the no-capacity 503, which the runner controller paces (the job stays queued and the next pass tries again, no spawn failure recorded), so runner VMs never land on general hosts. Applies to the image pipeline\'s boot check VM too. No effect while runners.host_pool is empty or the org has no grant for it. Read at every create.' },
  // Start traces (runners/trace.ts): the control plane's spans are buffered in
  // memory and written in batches; the host's ride on the create's completion;
  // the guest's are read with one exec when run-job.sh exits. Off: none of it.
  'runners.start_trace': { type: 'boolean', default: true, category: 'runners', description: 'Record each runner job\'s start trace (runners/trace.ts): one span per step from the webhook to the first step, read at GET /internal/admin/runners/jobs/:id/trace, and one [runners] trace log line per job. The control plane buffers its spans and writes them in batches; the host\'s ride on the sandbox create\'s completion; the guest\'s are read with one exec when run-job.sh exits. Off: no spans are recorded and no exec is made.' },
  // Named tiers: a tier bundles {sandboxes,inflight,templates}. An org is put on
  // a tier via limits.org_overrides[orgId].tier; the tier supplies the base caps.
  // Tiers are pure UI/operator convenience — the resolver still reads numbers, so
  // an org can also carry explicit per-field numbers that override its tier.
  // The ladder tiers free < t1 < t2 < t3 < t4 < t5 are the rungs the automatic
  // tier-upgrade engine (tierUpgrade.ts, gated by flags.tier_auto_upgrade) climbs
  // on email-verify / real cash paid — see billing.tier_ladder for
  // the qualification rules. Each rung is >= the free floor on every dimension, so
  // an upgrade never reduces an org (upgrades-only). `pro`/`enterprise` are kept
  // for existing manual assignments and are NOT part of the auto-ladder — the
  // engine never touches an org sitting on a non-ladder tier.
  'limits.tiers':             { type: 'json',   default: {
    free: { inflight: 10, templates: 10, maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10, maxTotalCpu: 32, maxTotalRamMb: 65536, maxTotalDiskGb: 320, maxTotalGpus: 2 },
    t1: { inflight: 15, templates: 20, maxCpu: 4, maxRamMb: 4096, maxDiskGb: 20, maxTotalCpu: 48, maxTotalRamMb: 98304, maxTotalDiskGb: 480, maxTotalGpus: 2 },
    // From t2 up each rung doubles the pool. t3..t5 hold what t2..t4 held before
    // 2026-12-10, so an org that moved up one rung with the new thresholds kept
    // its pool; t2 is the new 64 vCPU step between t1 and that.
    t2: { inflight: 25, templates: 50, maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 64, maxTotalRamMb: 131072, maxTotalDiskGb: 1000, maxTotalGpus: 4 },
    t3: { inflight: 40, templates: 200, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000, maxTotalGpus: 8 },
    t4: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 256, maxTotalRamMb: 524288, maxTotalDiskGb: 4000, maxTotalGpus: 8 },
    t5: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 512, maxTotalRamMb: 1048576, maxTotalDiskGb: 8000, maxTotalGpus: 16 },
    pro: { inflight: 25, templates: 50, maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000, maxTotalGpus: 4 },
    // Every tier has a FINITE aggregate pool. An org that needs more gets a
    // larger custom tier or explicit numbers, sized against the fleet on the
    // admin Capacity page — never "unlimited".
    enterprise: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 512, maxTotalRamMb: 1048576, maxTotalDiskGb: 16000, maxTotalGpus: 16 },
    // Manual top tier (never on the auto-ladder). Its volume bundle
    // (VOL_TIER_DEFAULTS.ultra) has no volume-count cap.
    ultra: { inflight: 100, templates: 1000, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 1024, maxTotalRamMb: 2097152, maxTotalDiskGb: 32000, maxTotalGpus: 32 },
  }, validate: validateTiers, category: 'limits', description: 'Named resource tiers: per-sandbox and aggregate compute caps plus inflight/template/sandbox counts.' },
  'limits.org_overrides':     { type: 'json',   default: {},  validate: validateOrgOverrides, category: 'limits', description: 'EXPERIMENTAL Apps: apps grants access only with flags.apps_enabled also on (appsEnabled, api/apps.ts). GPU sandbox prototype uses its existing admin-only organization metadata.gpuEnabled grant instead; POST /internal/admin/orgs/:id/gpu-enabled, absent/false = off (gpu.ts). Managed PI keeps flags.agents_enabled and the agents grant. Per-org limit assignments: {"<orgId>":{"tier":"pro"}} to put an org on a named tier, or explicit {"sandboxes":N,"inflight":M,"templates":T} (explicit numbers override the tier). Absent orgs use the defaults above.' },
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
  // ── billing: the operator knobs ─────────────────────────────────────────
  // billing.mode is the one billing switch. It is DERIVED from the rows it
  // projects (see billingMode / setBillingMode), so it can never disagree with
  // what the sampler, the gate and the SQL triggers actually read.
  'billing.mode': { type: 'string', default: 'shadow', category: 'billing', validate: validateBillingMode, description: 'off = nothing is metered. shadow = everything is metered (compute, disk while running and stopped, volumes, volume snapshots, requests) and no balance is touched. live = balances are debited, spend-increasing requests 402 at $0, running sandboxes are stopped (never deleted) after 60 minutes negative, and auto top-up and promo codes are on. Admins and internal orgs are always exempt.' },
  // One-time signup grant so a fresh org can evaluate before paying. Granted
  // ONLY by the signup personal-org hook (auth/index.ts user.create.after) —
  // deliberately NEVER on POST /v1/auth/orgs, which would let one account farm
  // the grant by looping org creation. Idempotent per org via the ledger's
  // UNIQUE idempotency key. 0 disables the grant.
  // BOUNDED (0..1000): unbounded, a fat-fingered 100000 here grants $100,000 of
  // real credit to EVERY new signup, unreviewed, within one config-refresh (20s).
  'promotions.max_claims_per_hour': { type: 'number', default: 30, min: 0, max: 100000, category: 'billing', description: 'Velocity breaker for promotion codes: at most this many redemptions per claim group (or per promotion without a group) in any rolling hour. Past it, redemptions answer 429 busy and promo.velocity_breaker alerts, so a scripted farm cannot drain a printed code in minutes. 0 = off.' },
  // The referral program (referrals.ts, docs/referrals.md). Every number the
  // program promises is here, so the Referrals screen, the docs and the money
  // all read one value and an operator changes it without a release. A change
  // applies to cash that arrives after it; an earning keeps the rate it accrued at.
  'referrals.enabled': { type: 'boolean', default: true, category: 'billing', description: 'Referral program on/off. Off: no new attributions at signup, no new earnings, no links on the Referrals screen. Earnings already available can still be paid out. Read per call.' },
  'referrals.commission_pct': { type: 'number', default: 10, min: 0, max: 50, category: 'billing', description: 'Referral program: percent of the CASH a referred account pays (credit purchases and automatic top-ups; never trial, grant or promo credit) that its referrer earns. Applies to payments that arrive after a change.' },
  'referrals.window_months': { type: 'number', default: 12, min: 0, max: 120, category: 'billing', description: 'Referral program: months after the referred account signed up during which its payments earn a commission. 0 = no payment earns.' },
  'referrals.cap_per_referral_usd': { type: 'number', default: 500, min: 0, max: 100000, category: 'billing', description: 'Referral program: the most a referrer earns from one referred account, in USD, net of refunds.' },
  'referrals.hold_days': { type: 'number', default: 30, min: 0, max: 365, category: 'billing', description: 'Referral program: days an earning stays pending (refund and chargeback window) before it becomes available to pay out. Read when pending earnings are released, so a change applies to earnings still pending.' },
  'referrals.min_payout_usd': { type: 'number', default: 25, min: 0, max: 100000, category: 'billing', description: 'Referral program: the smallest available balance a user can request a payout of (PayPal, bank transfer or Platinum credits).' },
  'referrals.payout_notify_email': { type: 'string', default: '', category: 'billing', validate: validateOptionalEmail, description: 'Referral program: the team address a PayPal or bank payout request is emailed to. Empty = the contact form recipient (CONTACT_INBOX, else hello@platinum.dev).' },
  'billing.trial_credit_usd': { type: 'number', default: 0, min: 0, max: 1000, category: 'billing', description: 'One-time trial credit (USD) granted to the personal org created at SIGNUP (not to later POST /v1/auth/orgs orgs — that would allow farming trial credits by looping org creation). 0 = no trial. Affects future signups only; idempotent per org.' },
  // Prices for the egress, template build and snapshot meters. Unlike the
  // BILLING_POLICY prices these are operator settings: each settlement reads
  // the price once and stamps it on its billing_events row, so a change applies
  // from the next settlement and never reprices what was already settled.
  'pricing.egress_gib_micros': { type: 'number', default: 40000, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per GiB'), description: 'µ$ per GiB a sandbox sends to the internet (40000 = $0.04/GiB). Counted on the host: guest traffic to public addresses plus the egress proxy for domain-policy sandboxes. Not counted: preview/edge traffic, sandbox-to-sandbox, volumes and object storage, downloads. Applies from the next settlement (every 10 minutes); settled usage keeps its price.' },
  'pricing.residential_proxy_gib_micros': { type: 'number', default: 8000000, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per GiB'), description: 'µ$ per GiB moved through the residential proxy (8000000 = $8/GiB), both directions, counted on the host at the provider socket (TLS and CONNECT overhead included, the unit the provider bills). Charged on top of pricing.egress_gib_micros. Applies from the next settlement (every 10 minutes); settled usage keeps its price.' },
  'pricing.captcha_solve_micros': { type: 'json', default: { recaptcha_v2: 800, recaptcha_v2_enterprise: 1000, recaptcha_v3: 1000, recaptcha_v3_enterprise: 3000, turnstile: 1200, cloudflare_challenge: 1200, aws_waf: 2000, geetest: 1200 }, validate: validateCaptchaPrices, category: 'billing', description: 'Browsers: µ$ per SUCCESSFUL CAPTCHA solve, by type (browsers/captcha.ts; the default is the solver\'s own list price, 1:1). A failed or timed-out solve is free. A type missing here is not solved (captcha_unsupported). The org is charged price x (1 + pricing.captcha_markup_pct / 100), stamped on the billing event (browser.captcha_solve, size_class = the type) when the solve settles.' },
  'pricing.captcha_markup_pct': { type: 'number', default: 0, min: 0, max: 1000, category: 'billing', description: 'Browsers: the markup on pricing.captcha_solve_micros, in percent (0 = the solver\'s price passed through 1:1). Applies to solves asked from then on.' },
  'residential.keep_gb': { type: 'number', default: 2, min: 0, max: 1000, category: 'limits', description: 'GB of residential proxy traffic the provider sub-user of this deployment (IPROYAL_PROXY_USERNAME) keeps: every 5 minutes the leader moves the shortfall from the provider account pool, which the provider\'s own auto top-up refills (residentialRefill.ts). An empty sub-user fails every residential connection closed. 0 = never move traffic.' },
  'residential.monthly_cap_gb': { type: 'number', default: 100, min: 0, max: 100000, category: 'limits', description: 'The residential spend ceiling, every provider together: GB (10^9 bytes) of residential proxy traffic this deployment may move in the current UTC month, as the hosts metered it at the provider socket (residentialBudget.ts; each control-plane database counts its own sandboxes). At the cap every residential grant is refused (residential_proxy_budget_exhausted): hosts fail each residential sandbox\'s web connections closed within 5 minutes, never through the datacenter address, a new residential request answers 503, and it pages. It also stops the IPRoyal refill once the IPRoyal account has bought this many GB this month (its orders, every environment together), so that sub-user drains; an empty sub-user refuses its sessions rather than failing them over (residential.failover_past_cap). Raising it lifts the refusal within a minute. 0 = no cap.' },
  'residential.targeting_enabled': { type: 'boolean', default: false, category: 'limits', description: 'Residential exit targeting beyond the country (state, city, asn, network "mobile" on network.residential_proxy and a managed browser proxy; residentialTargeting.ts). Off (the default): a request that asks for any of them answers 400 residential_targeting_unsupported; a country alone is unaffected. Turn it on only after every control-plane node runs a release that has it: an older node builds a grant from the country alone, so a targeted sandbox it served would leave untargeted. Before rolling back past that release, turn it off and stop the targeted sandboxes (OPS.md 6c). Sandboxes created while it was on keep their targeting when it is turned off.' },
  'residential.failover_past_cap': { type: 'boolean', default: false, category: 'limits', description: 'Off (the default): a residential provider that is out of traffic (the IPRoyal sub-user empty because its refill reached residential.monthly_cap_gb or its pool is empty) refuses its sessions (residential_provider_exhausted), and none moves to another provider, which could be pay as you go with no cap. On: such a provider is skipped like a down one and its sessions move to the next provider, each with a new exit IP. residential.monthly_cap_gb still applies to all providers together.' },
  'pricing.template_build_minute_micros': { type: 'number', default: 1800, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per build-minute'), description: 'µ$ per wall-clock minute of a template build (1800 = $0.108/hour). Billed for the final attempt when the build is ready, fails on the tenant\'s own step, or is cancelled mid-build; a build reaped past its visibility timeout bills only when its streamed log shows the tenant\'s own step failed (the host never reported, which is otherwise a platform fault). Platform faults, retried attempts, builds whose command was never claimed, and global templates are free. Applies to builds completing after the change.' },
  // PROPOSED — pending founder sign-off (docs/internal/ptxp-v2.md, open
  // question 2): half the disk rate, because scratch is never replicated. Read
  // by the volume meter (resource_kind 'scratch'); an epoch without this key
  // settles at this default.
  'pricing.scratch_gb_hour_micros': { type: 'number', default: 36, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per GiB-hour'), description: 'PROPOSED — pending founder sign-off (docs/internal/ptxp-v2.md open question 2). µ$ per GiB-hour of a scratch disk\'s ALLOCATED bytes (st_blocks, what the sparse file really holds on host NVMe), running or stopped, from creation until it is evicted or its sandbox is deleted. Settled by the volume meter as resource_kind scratch; applies from the next settlement.' },
  'pricing.snapshot_gib_hour_micros': { type: 'number', default: 72, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per GiB-hour'), description: 'µ$ per GiB-hour of user snapshot data (POST /v1/sandboxes/:id/snapshot), from creation until the snapshot or its sandbox is deleted. Fork snapshots and snapshots taken before metering began are free. Applies from the next settlement (every 10 minutes); settled usage keeps its price.' },
  // Worker storage's stored bytes (workerStorageMeter.ts) are measured and
  // recorded by the volume meter in every case; this switch decides whether
  // they are CHARGED. A new charge to customers who have not been told about it
  // yet, so it ships off: receipts and billing events carry the GiB-hours at a
  // price of 0 (like "recorded, not charged" above) until the owner announces it
  // and turns this on. Snapshotted into the volume billing epochs (migration
  // 0165), so turning it on never reprices hours already settled.
  'billing.worker_storage_charge_enabled': { type: 'boolean', default: false, category: 'billing', description: 'Charge Worker storage (the bytes in each Worker folder, measured every 6 h) at billing.volume_gib_hour_micros. Off (the shipped default): measured and recorded in receipts and GET /v1/billing/events at $0, debited $0. On: charged from the moment it is set; hours already settled keep their $0 price. Turn on only after customers have been told.' },
  'billing.browser_recording_charge_enabled': { type: 'boolean', default: false, category: 'billing', description: 'Charge browser session recordings (the sealed bytes of each recording in the region\'s bucket, browsers/recordings.ts) at billing.volume_gib_hour_micros, from the moment a chunk is stored until the recording is deleted (DELETE, or browsers.recording_retention_days). Off (the shipped default): recorded in receipts and GET /v1/billing/events at $0, debited $0. On: charged from the moment it is set; hours already settled keep their $0 price. Turn on only after customers have been told.' },
  // When each recently deleted Worker was deleted (recordWorkerDeletion). A
  // Worker storage credential is stateless (workerStorage.ts) and lives up to
  // CREDENTIAL_TTL_MAX_S, so one minted before DELETE /v1/workers/:name kept
  // reading and writing that name's folder after the delete, re-creating it.
  // The gateway refuses a credential issued at or before its Worker's entry.
  // Code-written, never by an operator; entries older than the longest
  // credential are pruned on every write, so the map holds only the last 12 h.
  'workers.deleted_at': { type: 'json', default: {}, category: 'storage', description: 'Internal: {"<org>/<worker>": ms} for Workers deleted in the last 12 h. A Worker storage credential issued at or before its Worker\'s entry is refused (api/workerStorage.ts grantIsLive). Written by DELETE /v1/workers/:name only.', validate: validateWorkerDeletions, internal: true },
  'pricing.worker_storage_gib_micros': { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', validate: validateMicrosPrice('per GiB'), description: 'µ$ per GiB a worker-storage PUT stores through the S3 gateway (POST /v1/workers/:name/storage-credentials → /v1/worker-storage). 0 = recorded but not charged (the shipped default), so stock celld deploys are unaffected. Over its hard spend limit a worker-storage credential already refuses writes regardless of this price (apps/api/src/api/workerStorage.ts). Applies to writes completing after the change.' },
  // ── billing: rows owned by code (internal) ─────────────────────────────
  // Projected by setBillingMode. Kept as rows because SQL reads them; see
  // PROJECTED_POLICY. Never listed by the admin API and never writable through it.
  'flags.billing_enforced': { type: 'boolean', default: false, category: 'flags', description: 'Prepaid-credit enforcement, projected from billing.mode (true only in live). ON = the 60s sampler debits balances, create/start/resume/restore/clone/fork 402 at balance <= 0 (billingGate.ts), and the reconciler stops running sandboxes once a balance has been negative longer than the grace window. OFF = metering only (legacy). Admins and internal orgs (bauth_organization.metadata.internal=true) are exempt;', internal: true },
  'billing.volume_gib_hour_micros':          { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', description: 'µ$ per stored Volume GiB-hour. Projected from PROJECTED_POLICY; read by volume billing through its epoch snapshot.', validate: validateMicrosPrice('per GiB-hour'), internal: true },
  'billing.volume_snapshot_gib_hour_micros': { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', description: 'µ$ per stored legacy Volume snapshot GiB-hour. Projected from PROJECTED_POLICY.', validate: validateMicrosPrice('per GiB-hour'), internal: true },
  'billing.enforce_org_allowlist': { type: 'json', default: [], category: 'billing', description: 'Legacy pilot scope for enforcement. Projected from billing.mode as [] (every org except admins and internal orgs).', validate: validateOrgIdList, internal: true },
  // Rollout cutoff for PAID qualification: only cash paid at/after it counts
  // toward the paid rungs (t2+), so turning auto tiers on never promotes an org
  // for money it paid before. "" = no cutoff (dev/test only).
  'billing.tier_eligibility_started_at': { type: 'string', default: '', category: 'billing', description: 'ISO-8601 timestamp: only credit_ledger cash rows created at/after this count toward paid tier qualification (t2+). "" = no cutoff (all cash counts — use only in dev). Stamped automatically the first time flags.tier_auto_upgrade is turned on, so historical purchases never auto-promote existing orgs. Ignored while flags.tier_auto_upgrade is off.', validate: validateEligibilityStartedAt, internal: true },
  // Which BILLING_POLICY_VERSION last wrote the projected rows. See syncBillingPolicyRows.
  'billing.policy_version': { type: 'number', default: 0, min: 0, max: 1e9, category: 'billing', description: 'Internal: the policy version that last projected the billing rows.', internal: true },
  // ── placement / regions ──────────────────────────────────────────────────
  // The public↔datacenter map used both for scheduling and for the region a user
  // picks. Users only ever see/select the PUBLIC region; a host self-reports a raw
  // datacenter (hosts.region) that MUST appear under exactly one region here to be
  // placeable + to render (else its templates/sandboxes would show the raw DC).
  // Edit to add a region or move a datacenter between regions — live, no deploy.
  // Default seeded from code (regionsDefault.ts); blanking to {} falls back to it.
  // Volumes v1 knobs. Tier-dependent caps live in the tier bundle (volLimits).
  'vol.root_min_interval_ms': { type: 'number', default: 5000, min: 1000, max: 60000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: a twelfth of vol.rpo_target_s (5000 ms at 60 s).', internal: true },
  'vol.drive_log_flush_gap_min_ms': { type: 'number', default: 0, min: 0, max: 5000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else 0 = the host default (500 ms). vol/policy.ts DRIVE_LOG_FLUSH_GAP_MS.', internal: true },
  'vol.drive_log_flush_gap_max_ms': { type: 'number', default: 0, min: 0, max: 10000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else 0 = the host default (2000 ms). vol/policy.ts DRIVE_LOG_FLUSH_GAP_MS.', internal: true },
  'vol.background_commit_ms': { type: 'number', default: 5000, min: 1000, max: 600000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: a twelfth of vol.rpo_target_s (5000 ms at 60 s).', internal: true },
  'vol.rpo_target_s':         { type: 'number', default: 60, min: 20, max: 3600, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts RPO_TARGET_S (60). The durability target: the most seconds of acknowledged writes a host loss may cost a saved mount (policy.rpoTargetS); every other RPO point is derived from the effective value in vol/policy.ts.', internal: true },
  'vol.rpo_warn_s':           { type: 'number', default: 45, min: 10, max: 86400, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: three quarters of vol.rpo_target_s (45 s at 60 s).', internal: true },
  'vol.rpo_alert_s':          { type: 'number', default: 60, min: 30, max: 86400, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: vol.rpo_target_s.', internal: true },
  'vol.rpo_backpressure_s':   { type: 'number', default: 900, min: 60, max: 86400, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: 15 x vol.rpo_target_s (900 s at 60 s); only hosts at vol_v 12-14 read it.', internal: true },
  'vol.rpo_backpressure_bytes': { type: 'number', default: 4294967296, min: 268435456, max: 1099511627776, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts RPO_BACKPRESSURE_BYTES (4 GiB).', internal: true },
  'vol.retention_commits':    { type: 'number', default: 50, min: 1, max: 100000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts RETENTION_COMMITS (50).', internal: true },
  'vol.retention_days':       { type: 'number', default: 7, min: 1, max: 3650, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts RETENTION_DAYS (7). Head-chain and side commits younger than this are retained, and the _platform sweep runs this often.', internal: true },
  'vol.temp_ttl_s':           { type: 'number', default: 600, min: 60, max: 604800, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/gc.ts TEMP_VOLUME_TTL_S (600).', internal: true },
  'vol.intent_lease_s':       { type: 'number', default: 7200, min: 300, max: 86400, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/commits.ts INTENT_LEASE_S (7200).', internal: true },
  'vol.gc.block_sweep_paused': { type: 'boolean', default: false, category: 'volumes', description: 'Break-glass, read live: pause background reclamation, the org block sweeps and the _platform sweep alike (vol/gc.ts). A running sweep stops at its next progress check with its finished shards saved and its lease released; no new run starts until this is false. A pause only delays reclamation and the unique bytes on volume bills. Prod 2026-10-30: the sweep held ~1.9 GB of S3 listing buffers in the control plane while it degraded.' },
  'vol.gc_trash_hours':       { type: 'number', default: 48, min: 48, max: 720, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts GC_TRASH_HOURS (48; never below 48: a dedup refresh only moves LastModified after 24 h).', internal: true },
  'vol.gc.platform_sweep':    { type: 'string', default: 'off', category: 'volumes', validate: validatePlatformSweepMode, description: 'Retired from the admin page: a stored row is still honoured, else off. The _platform sweep mode (off | dry_run | on): rollout state of vol/platformSweep.ts. Paused with the block sweep by vol.gc.block_sweep_paused.', internal: true },
  'vol.gc.platform_sweep_days': { type: 'number', default: 7, min: 1, max: 90, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/policy.ts: every vol.retention_days days.', internal: true },
  'vol.gc.platform_sweep_max_quarantine': { type: 'number', default: 10000, min: 0, max: 100000000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/gc.ts PLATFORM_SWEEP_MAX_QUARANTINE (10000).', internal: true },
  'vol.root_seed_policy':     { type: 'string', default: 'eager', category: 'volumes', validate: validateRootSeedPolicy, description: 'Retired from the admin page: a stored row is still honoured, else eager. When root-volume seeds are built and retired (vol/rootVolume.ts).', internal: true },
  'vol.root_seed_idle_days':  { type: 'number', default: 7, min: 1, max: 365, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/rootVolume.ts SEED_IDLE_DAYS (7).', internal: true },
  'vol.sharedfs_writers_per_volume': { type: 'number', default: 10000, min: 1, max: 100000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/sharedfs.ts SHAREDFS_WRITERS_PER_VOLUME (10000). Shared volumes (type "sharedfs"): the most live read/write mounts of one volume at once, across the fleet; parked mounts (stopped sandboxes) do not count. A mount past it is refused at once (409 sharedfs_writers_full), never queued; read-only mounts do not count. A control plane\'s PT_SHAREDFS_WRITERS_PER_VOLUME overrides it for that control plane only (a per-region cap: this row replicates to every region). Measured limits: docs/internal/sharedfs-scaling.md.' , internal: true },
  'vol.prewarm_max_bytes': { type: 'number', default: 8589934592, min: 1048576, max: 1099511627776, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/prewarm.ts PREWARM_MAX_BYTES (8 GiB).', internal: true },
  'vol.subdir_max_bytes':     { type: 'number', default: 10737418240, min: 1048576, max: 1099511627776, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else config.ts SUBDIR_MAX_BYTES (10 GiB); per-org volSubPathMaxGiB stays.', internal: true },
  'vol.subimage_settle_ms':   { type: 'number', default: 500, min: 0, max: 20000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/mounts.ts SUBIMAGE_SETTLE_MS (500).', internal: true },
  'vol.subimage_fallback_max_age_s': { type: 'number', default: 3600, min: 0, max: 604800, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/mounts.ts SUBIMAGE_FALLBACK_MAX_AGE_S (3600).', internal: true },
  'vol.subimage_failed_fallback': { type: 'boolean', default: true, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else on. vol/mounts.ts: a failed sub_path derivation opens on an earlier image instead of 503.', internal: true },
  'vol.stored_bytes_factor':  { type: 'number', default: 4, min: 1, max: 100, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else config.ts STORED_BYTES_FACTOR (4).', internal: true },
  'flags.vol_fork_grow':      { type: 'boolean', default: true, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else on. A fork is made at the org\'s current volMaxGiB (vol/grow.ts).', internal: true },
  'vol.max_tags':             { type: 'number', default: 100, min: 1, max: 100000, category: 'volumes', description: 'Retired from the admin page: a stored row is still honoured, else vol/service.ts MAX_TAGS (100).', internal: true },
  'placement.regions': { type: 'json', default: DEFAULT_REGIONS, category: 'placement', description: 'Public region → datacenters map: {"<region>":{"label":"...","datacenters":["<dc>",...]}}. Users pick the public region; each host self-reports a raw datacenter that must be listed under exactly one region to be reachable and to display as that region. Optional egress_country (ISO 3166-1 alpha-2, a country the browser fingerprint supports; any other is refused) overrides the country whose timezone a browser with no proxy takes in the region; leave it unset and it comes from the zones of the region\'s ready hosts, else their datacenter tags (fr-par FR, nl-ams NL, pl-waw PL, us-east US; regionsDefault.ts DATACENTER_COUNTRIES).' },
  'placement.warm_spare_hosts': { type: 'number', default: 0, min: 0, max: 1000, category: 'placement', description: 'Warm spares (P4, docs/internal/volume-node-share-plan.md): how many healthy hosts with nothing allocated the fleet should keep, because a new bare-metal node takes 3-45 min to join. Below it the admin capacity recommendation says consider. Advisory only: nothing is bought or provisioned. 0 = off.' },
  'placement.resume_flap_host_cap': { type: 'number', default: 3, min: 1, max: 1000, category: 'placement', description: 'A stopped box whose resume keeps being REFUSED for a guest-IP conflict is re-placed onto another host each retry. When the conflict is a stale/leaked host-agent reservation (no live neighbour actually holds the IP) relocating does not help: the reservation follows the box, and each hop tears down its process and leaks the reservation onto one more host (prod 2026-10-13: ~1,003 boxes walking all 5 hosts, 30+ hops). Once a box has (re)started across this many DISTINCT hosts in the last 10 minutes, a further relocate for a stale-IP conflict is suppressed and it is held on its source to settle. A live IP neighbour or a dead/unreachable source still relocates. Read per-call; set very high to disable the guard.' },
  'placement.unarchive_home_spill_max': { type: 'number', default: 3, min: 1, max: 1000, category: 'placement', description: 'Max in-flight (pending + in_progress) sandbox.unarchive commands a /start restore lets pile on the archived box ORIGINAL host before spilling to the scheduler, which spreads the overflow across same-CPU-family hosts that can fetch from S3. /start re-homes an archived box to its prior host for CPUID and local-snap reasons, but a burst serializes behind that host 2-wide heavyOpsGate (prod 2026-10-13: 18 unarchives piled on one host, ~9-min tail while peers were idle). Spilling trades a one-time S3 refetch on another host for parallelism. Set very high to disable (pure affinity). Only applies when the archive has an S3 key and a target host can fetch it; read per-call so it retunes live like ram_alloc_ratio.' },
  'placement.unreported_guest_kernel': { type: 'string', default: '', category: 'placement', validate: validateGuestKernelSetting, description: 'The guest kernel (e.g. 6.8.0-88-generic) that a host NOT reporting one, and a template built before kernels were recorded, are taken to stage. Empty (the default) = unknown is compatible with everything, the rollout behaviour. A template boots only on a host staging its own guest kernel (pt-init loads vsock from /lib/modules/$(uname -r)), and fail-open lets a host with a NEW kernel take every legacy template, and its builds land on silent legacy hosts: prod 2026-10-15, a 6.8.0-100 host joined four unreporting 6.8.0-88 hosts and 118 creates failed in 2 h. Set it to the kernel the unreporting hosts actually stage. Read per-call.' },
  'placement.start_relocate_on_capacity': { type: 'boolean', default: true, category: 'placement', description: 'When /start of a stopped box is refused because its OWN host is full (reserveCapacity), re-place it on another host from its pushed S3 stop-snap instead of answering 503, the same stateful path a guest-IP conflict or a dead host already takes. Prod 2026-10-16: 89% of the remaining /start 503s were one host at 239/240 vCPU allocated (measured CPU 46%) holding ~1,261 stopped boxes, clients ignored Retry-After, and ~3,400 resumes/day gave up while other hosts sat half empty. Never for a box without a pushed generation-bound snapshot, a private volume mount its source host has not reported saved (one parked clean after the final commit of the stop moves; an unflushed generation lives only on the source), a GPU, or one already over placement.resume_flap_host_cap hosts in 10 min. Read per-call; set false to restore the plain capacity 503.' },
  // Resident-start admission (startAdmission.ts). A /start of a box already living on a host re-takes
  // RAM that /stop released; the host's MEASURED CPU is a transient signal during a resume storm (every
  // restore spikes it). With this on, such a start queues for one of a bounded number of per-host start
  // slots instead of answering 503 the instant cpu_used_pct crosses host_cpu_refuse_pct.
  'placement.start_admission_queue': { type: 'boolean', default: false, category: 'placement', description: 'Queue /start of a resident stopped box for a per-host start slot (bounded wait, per-org fair) instead of refusing it 503 when the host\'s measured CPU crosses overcommit.host_cpu_refuse_pct. Allocation limits still apply; creates keep their gate.' },
  'placement.start_admission_slots': { type: 'number', default: 8, min: 1, max: 256, category: 'placement', description: 'Concurrent resident starts per host while its measured CPU is under overcommit.host_cpu_refuse_pct (placement.start_admission_queue).' },
  'placement.start_admission_slots_saturated': { type: 'number', default: 2, min: 1, max: 256, category: 'placement', description: 'Concurrent resident starts per host while its measured CPU is at or over overcommit.host_cpu_refuse_pct: the queue keeps making progress instead of refusing.' },
  'placement.start_admission_wait_ms': { type: 'number', default: 30000, min: 0, max: 120000, category: 'placement', description: 'Longest a resident /start waits for a start slot before it is relocated (when eligible) or answered 503 + Retry-After. Capped by the call\'s wait_timeout_ms.' },
  'placement.start_admission_max_queue': { type: 'number', default: 64, min: 1, max: 4096, category: 'placement', description: 'Waiters per host beyond which a resident /start is answered 503 + Retry-After at once (bounded queue).' },
  'placement.volume_affinity_ram_line_pct': { type: 'number', default: 100, min: 0, max: 150, category: 'placement', description: 'A create\'s volume locality (scheduler.ts: prefer the hosts that hold its volumes\' blocks) holds only while the preferred host\'s allocated RAM after this placement stays at or under this % of its RAW RAM. Above it the create goes to the free-RAM lottery like any other, which leaves the band between raw RAM and the overcommit ratio to the host\'s own resident restarts: a box with a private volume mount can only restart where it lives. Prod 2026-10-31: one org\'s creates all mounted one drive, packed one host to 473 of 490 GiB allocatable, and its stopped boxes\' restarts answered 118 503s in 2 min. 150 = the old behaviour (locality up to the ratio); 0 = no volume locality.' },
  'placement.prefer_polling_hosts': { type: 'boolean', default: false, category: 'placement', description: 'In new-placement, break ties toward a host that is RIGHT NOW holding an open command long-poll (commandWake waiter registry), ranked below the locality keys and above the queue-depth/RAM lottery. A create\'s post-commit wakeHost() only lands if its chosen host has an armed waiter; a host mid-execution of a heavy byte-mover (backup) is between polls, misses the wake, and the create waits a whole poll window (prod 2026-10-14: create pickup p50 0.7s but p90 10.6s / max 74s — the tail is creates whose host was not polling, NOT advisory-lock serialization, which a dev burst measures at ~10ms/tx). Steers creates to hosts that will claim them immediately. A reorder only, never a filter: no host is excluded, so it cannot empty the fleet; a no-op when all or no hosts are polling. Read per-call so it retunes live like ram_alloc_ratio; default OFF.' },
  'placement.repoll_grace_ms': { type: 'number', default: 0, min: 0, max: 10000, category: 'placement', description: 'With placement.prefer_polling_hosts on, a host whose /commands/poll this process answered within the last N ms still counts as polling (commandWake.ts BETWEEN TWO POLLS): its agent asks again within tens of ms, and without this a burst built in that gap sends every create to the other host (prod 2026-12-23: 71 / 31). 0 = off: only hosts with a live waiter count. 1000 covers the re-poll gap; a host whose poll loop stalls drops out N ms after its last answer.' },
  'flags.volume_failure_evidence': { type: 'boolean', default: false, category: 'flags', description: 'KRTX-6409: report handled volume HTTP 500 failures, at most one per control-plane process per source per minute. Fixed gateway/control-plane source and suppressed count only; no request, path, provider text or retry change.' },
  'flags.sharedfs_metadata_evidence': { type: 'boolean', default: false, category: 'flags', description: 'KRTX-5758: bounded list/stat file API refusal evidence: operation, outcome, phase, cause class, elapsed/timeout, attempts, endpoint index and safe status/code. No volume IDs, paths, endpoint URLs, credentials or provider text. At most one event per operation/outcome/phase per minute; no retry or deadline change.' },
  'flags.db_zombie_evidence': { type: 'boolean', default: false, category: 'flags', description: 'KRTX-5496: attach up to 20 backend diagnostics (pid, fixed pool label, state, wait event, ages, write/termination booleans) to the existing zombie-reaper error, plus the omitted count. Never query text or raw application_name. No change to termination, severity, grouping or the existing context. Read each pass; off by default.' },
  'db.zombie_reaper_enabled': { type: 'boolean', default: true, category: 'flags', description: 'The control plane terminates its own database backends stranded mid-statement: active / ClientRead for over 60 s (db/zombieBackends.ts). postgres.js sends an unprepared parameterized statement as Parse + Describe + Flush, so a lost second half leaves the backend waiting forever while it holds the locks parsing took, and Postgres never ends it (statement_timeout is ignored while it waits for client input). Prod 2026-10-31: one such backend held ACCESS SHARE on hosts for 15 min, a deploy ALTER queued behind it, and every hosts query queued behind the ALTER (612 user 503s). Read per pass, so OFF stops it without a restart.' },
  'db.end_lost_backends': { type: 'boolean', default: true, category: 'flags', description: 'When a database socket goes away, other than by the control plane closing it, the control plane ends the backend behind it at once from another connection (db/lostBackends.ts). The database edge closes the client side and leaves the backend running, holding its locks, until db.zombie_reaper_enabled ends it after 60 s or more. OFF leaves them to the reaper.' },
  'db.zombie_reap_idle_in_tx': { type: 'boolean', default: false, category: 'flags', description: 'Also TERMINATE the control plane\'s backends idle inside a transaction for over 120 s. OFF (default) reports them ([db.zombie] would terminate, Sentry) without terminating: a path that opens a transaction and awaits S3, HTTP or a host command before COMMIT would be cut mid-operation, so read a day of reports before turning this on.' },
  'placement.compact_reservation_sql': { type: 'boolean', default: false, category: 'placement', description: 'PERF: send the host reservation (scheduler.ts allocationStatement) without its SQL comments. With them the pick statement is 18-19 KB, past the 16,384-character limit under which the database driver keeps a statement\'s described parameter types and warm-on-open prepares it, so on every request connection that has not run it yet (they live 42-70 s) the reservation is not one round trip: the pick waits a round trip to be described, then executes and takes the host row lock, and apply and COMMIT follow only once its reply is back. In a burst every reservation queued on that host row waits that round trip out (15 ms RTT, c100: server-side BEGIN-to-apply p90 128-155 ms on cold connections against 5-6 ms warm). Without comments it is ~5 KB: one round trip on every connection. The SQL is otherwise the same text. Read per reservation. OFF (default) = current behaviour.' },
  'placement.reserve_pick_once': { type: 'boolean', default: false, category: 'placement', description: 'PERF: a batch of one host\'s burst reservations (flags.create_gate_batch, scheduler.ts reservationBatcher) picks the host once instead of once per reservation. A burst create\'s pick is pinned to the host its rank read chose (at most one candidate), so with this on it carries none of the inputs that only rank (template, snapshot and volume locality, polling hosts), and a pick that is the same statement as the one sent just before it in the batch is left out: its apply still runs and re-checks every capacity term against the allocations ahead of it, and the host row stays locked by the first pick until COMMIT. Each left-out pick cost the database ~0.7 ms prepared, ~2.4 ms on a connection that had not prepared it, with the host row locked (local PG16, prod-shaped 111 KB host metadata), and a host\'s batches run one after another on that lock: a 16-reservation batch 22 -> 12 ms of server time prepared, 60 -> 25 ms not. 100 creates at once on 2 hosts through the create route, 9.5 ms from the database (scripts/cp-burst.sh, 7 bursts each way): resv~ p50 164 -> 120 ms, p95 217 -> 139 ms. Read per batch. OFF (default) = current behaviour.' },
  'placement.reserve_before_spawn_tx': { type: 'boolean', default: false, category: 'placement', description: 'PERF: reserve the create\'s host capacity in its own short statement BEFORE the spawn transaction, instead of inside it. Inside, schedule()\'s UPDATE hosts holds the chosen host\'s row lock until COMMIT, so every create placed on that host waits for the one ahead of it to finish its writes and commit; prod 2026-10-28 [create-timing]: schedule p50 519 ms / p90 3.7 s on the one-host fast pool (74-114 ms elsewhere). Reserved first, the lock lasts one statement; the reservation is released if the create does not commit, and the reconciler\'s every-cycle recompute reclaims one a crash leaks. Only the unpinned path (no worker, template not host-pinned); pinned creates are unchanged. OFF (default) = current behaviour.' },
};

// Key constants so wiring code can't typo a key (a typo would silently read the
// wrong/no key). Use these at call sites, not raw strings.
export const K = {
  CPU_PRICE:        'pricing.cpu_second_micros',
  RAM_PRICE:        'pricing.ram_gib_second_micros',
  STORAGE_PRICE:    'pricing.storage_gb_hour_micros',
  ARCHIVED_STORAGE_PRICE: 'pricing.archived_storage_gb_hour_micros',
  REQUESTS_PRICE:   'pricing.requests_micros',
  GPU_HOUR_PRICES:  'pricing.gpu_hour_micros',
  INPUT_TOKENS_PRICE:  'pricing.input_tokens_micros',
  OUTPUT_TOKENS_PRICE: 'pricing.output_tokens_micros',
  EGRESS_PRICE:       'pricing.egress_gib_micros',
  RESIDENTIAL_PRICE:  'pricing.residential_proxy_gib_micros',
  BUILD_MINUTE_PRICE: 'pricing.template_build_minute_micros',
  SNAPSHOT_PRICE:     'pricing.snapshot_gib_hour_micros',
  WORKER_STORAGE_PRICE: 'pricing.worker_storage_gib_micros',
  WORKER_STORAGE_CHARGE: 'billing.worker_storage_charge_enabled',
  BROWSER_RECORDING_CHARGE: 'billing.browser_recording_charge_enabled',
  WORKER_DELETIONS: 'workers.deleted_at',
  COMPETITOR_REF:   'pricing.competitor_reference',
  PLATINUM_FACTOR:  'pricing.platinum_target_factor',
  INFRA_COST_HOST_HR: 'pricing.infra_cost_per_host_hour_usd',
  CPU_REFUSE_PCT:   'overcommit.host_cpu_refuse_pct',
  RAM_REFUSE_PCT:   'overcommit.host_ram_refuse_pct',
  VM_SLICE_REFUSE_PCT: 'overcommit.vm_slice_refuse_pct',
  CPU_ALLOC_RATIO:  'overcommit.cpu_alloc_ratio',
  RAM_ALLOC_RATIO:  'overcommit.ram_alloc_ratio',
  RAM_ALLOC_RATIO_BY_POOL: 'overcommit.ram_alloc_ratio_by_pool',
  TEMPLATE_HOT_HOURS: 'overcommit.template_hot_hours',
  PEER_REPLICA_FANOUT: 'storage.peer_replica_fanout',
  CAS_SWEEP_SHARD_WORKERS: 'storage.cas_sweep_shard_workers',
  CAS_QUARANTINE_COPY_CONCURRENCY: 'storage.cas_quarantine_copy_concurrency',
  VOL_SOURCE_CONCURRENCY: 'storage.vol_source_concurrency',
  CAS_SWEEP_MAX_PASS_DAYS: 'storage.cas_sweep_max_pass_days',
  CAS_SWEEP_CATCHUP: 'storage.cas_sweep_catchup',
  CAS_SWEEP_AUTOTHROTTLE: 'storage.cas_sweep_autothrottle',
  CAS_TRASH_PURGE_MIN_AGE_DAYS: 'storage.cas_trash_purge_min_age_days',
  STOP_SNAP_LOCAL_TTL_MIN: 'stopsnap.local_ttl_min',
  WARMPOOL_SPARE_MULT: 'warmpool.spare_multiplier',
  BACKUP_MAX_NEW_CLAIMS_PER_HOST_PER_CYCLE: 'backup.max_new_claims_per_host_per_cycle',
  ONDEMAND_RESTORE: 'flags.ondemand_restore',
  STATEFUL_TEMPLATES: 'flags.stateful_templates',
  MEMORY_CLONE: 'flags.memory_clone',
  INLINE_GUEST_CONTRACT: 'flags.inline_guest_contract',
  SANDBOX_CREATE:   'flags.sandbox_creation_enabled',
  WEBHOOK_SECRET_AAD: 'flags.webhook_secret_aad',
  GITHUB_APP_ID:          'github.app_id',
  GITHUB_APP_SLUG:        'github.app_slug',
  GITHUB_APP_PRIVATE_KEY: 'github.app_private_key',
  GITHUB_APP_CLIENT_ID:     'github.app_client_id',
  GITHUB_APP_CLIENT_SECRET: 'github.app_client_secret',
  GITHUB_WEBHOOK_SECRET:  'github.webhook_secret',
  RUNNERS_ENABLED:                   'runners.enabled',
  RUNNERS_GITHUB_APP_ID:             'runners.github_app_id',
  RUNNERS_GITHUB_APP_SLUG:           'runners.github_app_slug',
  RUNNERS_GITHUB_APP_PRIVATE_KEY:    'runners.github_app_private_key',
  RUNNERS_GITHUB_APP_CLIENT_ID:      'runners.github_app_client_id',
  RUNNERS_GITHUB_APP_CLIENT_SECRET:  'runners.github_app_client_secret',
  RUNNERS_GITHUB_APP_WEBHOOK_SECRET: 'runners.github_app_webhook_secret',
  RUNNERS_MAX_JOB_MINUTES:           'runners.max_job_minutes',
  RUNNERS_HOST_POOL:                 'runners.host_pool',
  RUNNERS_START_TRACE:               'runners.start_trace',
  RUNNERS_HOST_POOL_FALLBACK:        'runners.host_pool_fallback',
  RUNNERS_RUNNER_GROUP:              'runners.runner_group',
  RUNNERS_TESTS_UPLOAD_URL:          'runners.tests_upload_url',
  RUNNERS_TESTS_RETENTION_DAYS:      'runners.tests_retention_days',
  RUNNERS_TESTS_MAX_UPLOAD_MB:       'runners.tests_max_upload_mb',
  RUNNERS_ABUSE_NOTIFY_EMAILS:       'runners.abuse_notify_emails',
  RUNNERS_ABUSE_NOTIFY_URL:          'runners.abuse_notify_url',
  RUNNERS_SPAWNS_PER_MIN_RESTRICTED: 'runners.spawns_per_min_restricted',
  RUNNERS_SPAWNS_PER_MIN_GLOBAL:     'runners.spawns_per_min_global',
  RUNNERS_API_MAX_CONCURRENT:        'runners.api_max_concurrent',
  RUNNERS_API_MAX_VCPU:              'runners.api_max_vcpu',
  RUNNERS_API_FREE_MINUTES:          'runners.api_free_minutes',
  RUNNERS_CACHES:                    'runners.caches',
  RUNNERS_WARM_POOL:                 'runners.warm_pool',
  BROWSER_ACTION_SPEED: 'flags.browser_action_speed',
  BROWSER_LEAN_LAUNCH: 'flags.browser_lean_launch',
  BROWSER_FAST_READY: 'flags.browser_fast_ready',
  BROWSER_REDUCED_MOTION: 'flags.browser_reduced_motion',
  BROWSER_INSTANT_RELEASE: 'flags.browser_instant_release',
  BROWSER_FIT_WINDOW: 'flags.browser_fit_window',
  BROWSER_FAST_CLAIM: 'flags.browser_fast_claim',
  BROWSER_UNLOCKED: 'flags.browser_unlocked',
  DIRECT_ROUTING: 'flags.direct_routing',
  EDGE_TLS: 'flags.edge_tls',
  DIRECT_ROUTING_CERTS: 'flags.direct_routing_certs',
  APPS_ENABLED:     'flags.apps_enabled',
  AGENTS_ENABLED:   'flags.agents_enabled',
  AGENTS_PROVISIONER: 'agents.provisioner',
  AGENTS_WORKER_API_URL: 'agents.worker_api_url',
  AGENTS_TEST_MODEL: 'agents.test_model_enabled',
  FORK_STOP_KEEPS_MEMORY: 'flags.fork_stop_keeps_memory',
  SANDBOX_FORK_STOP_KEEPS_MEMORY: 'flags.sandbox_fork_stop_keeps_memory',
  BROWSERS_ENABLED: 'flags.browsers_enabled',
  BROWSER_EXIT_RACE: 'flags.browser_exit_race',
  BROWSER_BFCACHE: 'flags.browser_bfcache',
  BROWSER_PROXY_SAVER: 'flags.browser_proxy_saver',
  BROWSER_PROXY_SAVER_ADS: 'flags.browser_proxy_saver_ads',
  CAPTCHA_SOLVING_ENABLED: 'flags.captcha_solving_enabled',
  BROWSER_AUTO_MODE_ENABLED: 'flags.browser_auto_mode_enabled',
  CAPTCHA_PRICES: 'pricing.captcha_solve_micros',
  CAPTCHA_MARKUP_PCT: 'pricing.captcha_markup_pct',
  CAPTCHA_MAX_SOLVES_PER_BROWSER: 'browsers.captcha_max_solves_per_browser',
  CAPTCHA_MAX_SPEND_PER_BROWSER: 'browsers.captcha_max_spend_micros_per_browser',
  CAPTCHA_ORG_MAX_SOLVES_PER_DAY: 'browsers.captcha_org_max_solves_per_day',
  CAPTCHA_ORG_MAX_SPEND_PER_DAY: 'browsers.captcha_org_max_spend_micros_per_day',
  CAPTCHA_WAIT_MS: 'browsers.captcha_wait_ms',
  CAPTCHA_LOW_BALANCE_USD: 'browsers.captcha_low_balance_usd',
  CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER: 'browsers.captcha_max_exit_moves_per_browser',
  CAPTCHA_MAX_ATTEMPTS_PER_BROWSER: 'browsers.captcha_max_attempts_per_browser',
  CAPTCHA_EXIT_MOVE: 'browsers.captcha_exit_move',
  CAPTCHA_CLICK: 'browsers.captcha_click',
  CAPTCHA_SLIDE: 'browsers.captcha_slide',
  CAPTCHA_CARRY: 'browsers.captcha_carry',
  CAPTCHA_HEDGE: 'browsers.captcha_hedge',
  CAPTCHA_HEDGE_TASKS: 'browsers.captcha_hedge_tasks',
  BROWSERS_PLATFORM_AUTO: 'browsers.platform_auto',
  BROWSERS_EXIT_HOSTING_FILTER: 'browsers.exit_hosting_filter',
  BROWSER_DISPLAY_STREAM: 'flags.browser_display_stream',
  BROWSER_FAST_CDP_CONNECT: 'flags.browser_fast_cdp_connect',
  BROWSER_HUMAN_LIKE: 'flags.browser_human_like',
  BROWSERS_DEFAULT_IDLE_TIMEOUT: 'browsers.default_idle_timeout_minutes',
  BROWSERS_SOLVE_CAPTCHAS_PER_HOUR: 'browsers.solve_captchas_per_hour',
  BROWSERS_RECORDING_RETENTION_DAYS: 'browsers.recording_retention_days',
  BROWSERS_RECORDING_MAX_FPS: 'browsers.recording_max_fps',
  BROWSERS_RECORDING_MAX_MINUTES: 'browsers.recording_max_minutes',
  BROWSERS_RECORDING_MAX_MB: 'browsers.recording_max_mb',
  BROWSERS_RECORDING_MAX_ORG_GB: 'browsers.recording_max_org_gb',
  BROWSERS_DEFAULT_PLATFORM: 'browsers.default_platform',
  BROWSERS_LIVE_IMAGE: 'browsers.live_image',
  BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS: 'browsers.live_image_max_age_hours',
  BROWSERS_LIVE_IMAGE_ANY_CPU: 'browsers.live_image_any_cpu',
  BROWSERS_WARM_POOL_SIZE: 'browsers.warm_pool_size',
  BROWSERS_WARM_POOL_BUCKETS: 'browsers.warm_pool_buckets',
  BROWSERS_WARM_POOL_MAX_REGION_SHARE: 'browsers.warm_pool_max_region_share',
  BROWSERS_PREFER_HOSTS: 'browsers.prefer_hosts',
  BROWSERS_WARM_POOL_FALLBACK_FLOOR: 'browsers.warm_pool_fallback_floor',
  BROWSERS_WARM_POOL_MIN_FREE_VCPU: 'browsers.warm_pool_min_free_vcpu',
  BROWSERS_WARM_POOL_TTL_MINUTES: 'browsers.warm_pool_ttl_minutes',
  BROWSERS_WARM_POOL_FILLS: 'browsers.warm_pool_fills',
  BROWSERS_WARM_POOL_IDLE_MINUTES: 'browsers.warm_pool_idle_minutes',
  BROWSERS_WARM_POOL_IDLE_FLOOR: 'browsers.warm_pool_idle_floor',
  BROWSERS_ANSWER_AT_RESTORE: 'browsers.answer_at_restore',
  BROWSERS_CAMO_WAVE3: 'browsers.camo_wave3',
  BROWSERS_CAMO_WAVE4: 'browsers.camo_wave4',
  INFERENCE_ENABLED: 'flags.inference_enabled',
  DURABLE_SNAPSHOTS: 'flags.durable_snapshots',
  SNAPSHOT_ROUTE_FAST: 'flags.snapshot_route_fast',
  INFERENCE_ERGO_FALLBACK: 'flags.inference_ergo_fallback',
  VOL_L2_ENABLED:   'flags.vol_l2_enabled',
  VOL_GIT_DRAIN:    'flags.vol_git_drain_enabled',
  VOL_ROOT_VOLUME:  'flags.vol_root_volume_enabled',
  VOL_EXCLUSIVE_MOUNTS: 'flags.vol_exclusive_mounts_enabled',
  VOL_PREWARM:      'flags.vol_prewarm_enabled',
  VOL_ASYNC_INDEX:  'flags.vol_async_index_enabled',
  VOL_RPO:          'flags.vol_rpo_enabled',
  VOL_RPO_WARN_S:   'vol.rpo_warn_s',
  VOL_RPO_TARGET_S: 'vol.rpo_target_s',
  VOL_RPO_ALERT_S:  'vol.rpo_alert_s',
  VOL_RPO_BP_S:     'vol.rpo_backpressure_s',
  VOL_RPO_BP_BYTES: 'vol.rpo_backpressure_bytes',
  SCRATCH_DISK:     'flags.scratch_disk_enabled',
  RESIDENTIAL_PROXY: 'flags.residential_proxy_enabled',
  RESIDENTIAL_KEEP_GB: 'residential.keep_gb',
  RESIDENTIAL_MONTHLY_CAP_GB: 'residential.monthly_cap_gb',
  RESIDENTIAL_FAILOVER_PAST_CAP: 'residential.failover_past_cap',
  RESIDENTIAL_TARGETING_ENABLED: 'residential.targeting_enabled',
  PTXP:             'flags.ptxp_enabled',
  EXEC_WAIT_COMING_UP: 'flags.exec_wait_coming_up',
  EXEC_ROUTE_PRIME: 'flags.exec_route_prime',
  TEMPLATE_DENSIFY: 'flags.template_densify',
  TEMPLATE_COMPACT: 'flags.template_compact',
  TEMPLATE_ZERO_HOLES: 'flags.template_zero_holes',
  TEMPLATE_PAGE_CACHE_WARM: 'templates.page_cache_warm',
  BROWSER_PROXY_PRESTART: 'flags.browser_proxy_prestart',
  BROWSER_TEMPLATE_DENSIFY: 'flags.browser_template_densify',
  GIT_CLONE_FAILURE_REASON: 'flags.git_clone_failure_reason',
  CH_EXIT_EVIDENCE: 'flags.ch_exit_evidence',
  ROOT_DISK_DIRECT: 'flags.root_disk_direct',
  TEMPLATE_EVICTION_SERIALIZED: 'flags.template_eviction_serialized',
  NET_LOCKS_CREATE_FIRST: 'flags.net_locks_create_first',
  RESTORE_ATTACH_FAST: 'flags.restore_attach_fast',
  L2_BIND_GROUP_COMMIT: 'flags.l2_bind_group_commit',
  METER_BIND_GROUP_COMMIT: 'flags.meter_bind_group_commit',
  GUEST_TMP_NO_FLUSH: 'flags.guest_tmp_no_flush',
  RESTORE_NET_FAST_VERIFY: 'flags.restore_net_fast_verify',
  GUEST_KVM: 'flags.guest_kvm',
  SNAPSHOT_WARM_CAPTURE: 'flags.snapshot_warm_capture',
  RESTORE_FAST_NET: 'flags.restore_fast_net',
  RESTORE_CPU_HEADROOM: 'flags.restore_cpu_headroom',
  RESTORE_CPU_HEADROOM_CPUS: 'flags.restore_cpu_headroom_cpus',
  SANDBOX_BURST_STORM_CREATES: 'limits.sandbox_burst_storm_creates',
  RESTORE_EXEC_PRIORITY: 'flags.restore_exec_priority',
  RESTORE_HOLES_NATIVE: 'flags.restore_holes_native',
  RESTORE_DEFER_GUEST_CHORES: 'flags.restore_defer_guest_chores',
  RESTORE_ONE_TRIP: 'flags.restore_one_trip',
  TEMPLATE_HOT_REFINE: 'flags.template_hot_refine',
  DB_BACKGROUND_POOL: 'db.background_pool',
  DB_STALL_OVERFLOW: 'db.stall_overflow',
  RELIABILITY_METRICS: 'flags.reliability_metrics',
  SCHED_BURST_SPREAD: 'flags.sched_burst_spread',
  SCHED_BURST_SPREAD_ADAPTIVE: 'flags.sched_burst_spread_adaptive',
  ORG_RAM_OVERCOMMIT: 'flags.org_ram_overcommit',
  HOT_PAUSE: 'flags.hot_pause',
  HOT_RESUME_FAST: 'flags.hot_resume_fast',
  SPAWN_FEWER_ROUND_TRIPS: 'flags.spawn_fewer_round_trips',
  API_KEY_AUTH_ONE_READ: 'flags.api_key_auth_one_read',
  DELETE_SETTLE_AFTER_ANSWER: 'flags.delete_settle_after_answer',
  COMPLETE_PIPELINED_SNAPSHOT: 'hosts.complete_pipelined_snapshot',
  SCRATCH_PRICE:    'pricing.scratch_gb_hour_micros',
  TEMPLATE_PUBLISH_PREWARM: 'flags.template_publish_prewarm',
  VOL_PREWARM_MAX_BYTES: 'vol.prewarm_max_bytes',
  VOL_SHAREDFS_WRITERS: 'vol.sharedfs_writers_per_volume',
  VOL_FAST_COMMIT_ACK: 'flags.vol_fast_commit_ack',
  ARCHIVE_SKIP_TAR: 'flags.archive_skip_tarball_when_refs',
  ARCHIVE_REAP:     'flags.archive_tarball_reap_enabled',
  ARCHIVED_BACKUP_REAP: 'flags.archived_backup_reap_enabled',
  ARCHIVE_DROP_MEMORY: 'flags.archive_drop_memory',
  ARCHIVE_DROP_MEMORY_AFTER_DAYS: 'storage.archive_drop_memory_after_days',
  ARCHIVE_DROP_MEMORY_PER_PASS: 'storage.archive_drop_memory_per_pass',
  ARCHIVE_DROP_MEMORY_DRY_RUN: 'storage.archive_drop_memory_dry_run',
  UNRESTORABLE_BACKUP_REAP:       'storage.unrestorable_backup_reap',
  UNRESTORABLE_BACKUP_GRACE_H:     'storage.unrestorable_backup_grace_h',
  BACKUP_BEHIND_TARBALL_REAP:      'storage.archived_backup_behind_tarball_reap',
  SNAPSHOT_GENERATION_REAP:        'storage.snapshot_generation_reap',
  SNAPSHOT_GENERATION_MIN_AGE_H:   'storage.snapshot_generation_min_age_h',
  BUILD_CONTEXT_REAP:              'storage.build_context_reap',
  BUILD_CONTEXT_MAX_AGE_DAYS:      'storage.build_context_max_age_days',
  ORPHAN_TEMPLATE_DIR_REAP:        'storage.orphan_template_dir_reap',
  ORPHAN_TEMPLATE_DIR_MIN_AGE_DAYS: 'storage.orphan_template_dir_min_age_days',
  LEAK_REAP_MAX_OBJECTS_PER_PASS:  'storage.leak_reap_max_objects_per_pass',
  ORG_ERASURE:                     'storage.org_erasure',
  ORG_ERASURE_ORGS_PER_PASS:       'storage.org_erasure_orgs_per_pass',
  ORG_ERASURE_LEAK_OBJECTS_PER_HOUR: 'storage.org_erasure_leak_objects_per_hour',
  BILL_VOLUMES:     'flags.bill_volumes',
  VOLUME_PRICE:     'billing.volume_gib_hour_micros',
  VOLUME_SNAPSHOT_PRICE: 'billing.volume_snapshot_gib_hour_micros',
  VOL_BACKGROUND_COMMIT_MS: 'vol.background_commit_ms',
  VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS: 'vol.drive_log_flush_gap_min_ms',
  VOL_DRIVE_LOG_FLUSH_GAP_MAX_MS: 'vol.drive_log_flush_gap_max_ms',
  VOL_ROOT_MIN_INTERVAL_MS: 'vol.root_min_interval_ms',
  VOL_RETENTION_COMMITS: 'vol.retention_commits',
  VOL_RETENTION_DAYS: 'vol.retention_days',
  VOL_TEMP_TTL_S:   'vol.temp_ttl_s',
  VOL_INTENT_LEASE_S: 'vol.intent_lease_s',
  VOL_GC_TRASH_HOURS: 'vol.gc_trash_hours',
  VOL_BLOCK_SWEEP_PAUSED: 'vol.gc.block_sweep_paused',
  VOL_PLATFORM_SWEEP: 'vol.gc.platform_sweep',
  VOL_PLATFORM_SWEEP_DAYS: 'vol.gc.platform_sweep_days',
  VOL_PLATFORM_SWEEP_MAX_QUARANTINE: 'vol.gc.platform_sweep_max_quarantine',
  VOL_ROOT_SEED_POLICY: 'vol.root_seed_policy',
  VOL_ROOT_SEED_IDLE_DAYS: 'vol.root_seed_idle_days',
  VOL_SUBDIR_MAX_BYTES: 'vol.subdir_max_bytes',
  VOL_SUBIMAGE_SETTLE_MS: 'vol.subimage_settle_ms',
  VOL_SUBIMAGE_FALLBACK_MAX_AGE_S: 'vol.subimage_fallback_max_age_s',
  VOL_SUBIMAGE_FAILED_FALLBACK: 'vol.subimage_failed_fallback',
  VOL_STORED_BYTES_FACTOR: 'vol.stored_bytes_factor',
  VOL_MAX_TAGS:     'vol.max_tags',
  VOL_FORK_GROW:    'flags.vol_fork_grow',
  CELL_RUNTIME:     'flags.cell_runtime_enabled',
  SPAWN_BURST_QUEUE: 'flags.spawn_burst_queue',
  CREATE_GATE_BATCH: 'flags.create_gate_batch',
  CREATE_ADMIT_SETWISE: 'flags.create_admit_setwise',
  CREATE_RESERVE_SETWISE: 'flags.create_reserve_setwise',
  HOST_TEMPLATE_PRESENCE_COLUMN: 'flags.host_template_presence_column',
  SANDBOX_EVENTS_DB_WAKE: 'flags.sandbox_events_db_wake',
  SNAPSHOT_RESOLVE_FOLLOWERS: 'flags.snapshot_resolve_followers',
  SANDBOX_POOL_BATCH_CLAIM: 'flags.sandbox_pool_batch_claim',
  FILES_FAST_PATH: 'flags.files_fast_path',
  FILES_PUT_STREAM_NEW: 'flags.files_put_stream_new',
  FILES_READ_GZIP: 'flags.files_read_gzip',
  RESUME_VIA_START: 'flags.resume_via_start',
  EXEC_LONG_STREAM: 'flags.exec_long_stream',
  SIGNUPS_PAUSED:   'flags.signups_paused',
  PROMOTIONS:       'flags.promotions',
  USAGE_EXPORT_CAPTURE_ENABLED:  'flags.usage_export_capture_enabled',
  USAGE_EXPORT_DELIVERY_ENABLED: 'flags.usage_export_delivery_enabled',
  USAGE_EXPORT_MAX_BACKLOG:      'limits.usage_export_max_backlog',
  USAGE_EXPORT_BATCH_SIZE:       'limits.usage_export_batch_size',
  DB_WARM_ON_OPEN:               'limits.db_warm_on_open',
  DB_EGRESS_BUDGET_MBPS:         'limits.db_egress_budget_mbps',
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
  TIER_AUTO_UPGRADE: 'flags.tier_auto_upgrade',
  COMPAT_E2B_ENABLED:     'flags.compat_e2b_enabled',
  COMPAT_DAYTONA_ENABLED: 'flags.compat_daytona_enabled',
  COMPAT_BROWSERBASE_ENABLED: 'flags.compat_browserbase_enabled',
  COMPAT_STEEL_ENABLED: 'flags.compat_steel_enabled',
  COMPAT_KERNEL_ENABLED: 'flags.compat_kernel_enabled',
  COMPAT_BROWSER_USE_ENABLED: 'flags.compat_browser_use_enabled',
  COMPAT_HYPERBROWSER_ENABLED: 'flags.compat_hyperbrowser_enabled',
  COMPAT_ANCHOR_ENABLED: 'flags.compat_anchor_enabled',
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
  DISK_AUTOGROW_MAX_GB: 'limits.disk_autogrow_max_gb',
  ROOT_DISK_MAX_GB: 'limits.root_disk_max_gb',
  ROOT_DISK_AUTOGROW: 'limits.root_disk_autogrow',
  MAX_ORGS_PER_USER: 'limits.max_orgs_per_user',
  ORG_MAX_TOTAL_CPU:     'limits.org_max_total_cpu',
  ORG_MAX_TOTAL_RAM_MB:  'limits.org_max_total_ram_mb',
  ORG_MAX_TOTAL_DISK_GB: 'limits.org_max_total_disk_gb',
  ORG_MAX_HEAVY_INFLIGHT: 'limits.org_max_heavy_inflight',
  MIN_CPU:               'limits.min_cpu',
  MIN_RAM_MB:            'limits.min_ram_mb',
  MIN_DISK_GB:           'limits.min_disk_gb',
  ORG_MAX_APPS:     'limits.org_max_apps',
  SPAWN_ORG_RATE_PER_S: 'limits.spawn_org_rate_per_s',
  VOL_WRITE_GLOBAL_SLOTS: 'limits.vol_write_global_slots',
  VOL_FILE_ORG_RATE: 'limits.vol_file_org_rate',
  VOL_TRANSFER_VOLUME_INFLIGHT: 'limits.vol_transfer_volume_inflight_bytes',
  VOL_TRANSFER_ORG_INFLIGHT: 'limits.vol_transfer_org_inflight_bytes',
  VOL_NEVER_EXPIRE_STORED_BYTES: 'limits.vol_never_expire_stored_bytes',
  SPAWN_ORG_BURST:      'limits.spawn_org_burst',
  SPAWN_SKIP_LOCK_UNLIMITED_ORGS: 'limits.spawn_skip_lock_unlimited_orgs',
  ORG_MAX_FLEET_SHARE_PCT: 'limits.org_max_fleet_share_pct',
  ORG_OVERRIDES:    'limits.org_overrides',
  TIERS:            'limits.tiers',
  MAX_RETENTION_DAYS: 'limits.max_retention_days',
  AUDIT_MAX_ROWS:     'limits.audit_max_rows',
  AUDIT_MAX_AGE_DAYS: 'limits.audit_max_age_days',
  BILLING_MODE:     'billing.mode',
  BILLING_POLICY_VERSION: 'billing.policy_version',
  BILLING_ENFORCED: 'flags.billing_enforced',
  SANDBOX_SCHEDULES: 'flags.sandbox_schedules',
  CREDIT_PACKS:     'billing.credit_packs',
  CUSTOM_AMOUNT:    'billing.custom_amount',
  TRIAL_CREDIT_USD: 'billing.trial_credit_usd',
  REFERRALS_ENABLED:          'referrals.enabled',
  REFERRAL_COMMISSION_PCT:    'referrals.commission_pct',
  REFERRAL_WINDOW_MONTHS:     'referrals.window_months',
  REFERRAL_CAP_USD:           'referrals.cap_per_referral_usd',
  REFERRAL_HOLD_DAYS:         'referrals.hold_days',
  REFERRAL_MIN_PAYOUT_USD:    'referrals.min_payout_usd',
  REFERRAL_PAYOUT_NOTIFY_EMAIL: 'referrals.payout_notify_email',
  PROMO_MAX_CLAIMS_PER_HOUR: 'promotions.max_claims_per_hour',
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
  USAGE_INVOICES:        'flags.usage_invoices',
  REGIONS:          'placement.regions',
  RESUME_FLAP_HOST_CAP: 'placement.resume_flap_host_cap',
  WARM_SPARE_HOSTS: 'placement.warm_spare_hosts',
  UNARCHIVE_HOME_SPILL_MAX: 'placement.unarchive_home_spill_max',
  PREFER_POLLING_HOSTS: 'placement.prefer_polling_hosts',
  REPOLL_GRACE_MS: 'placement.repoll_grace_ms',
  VOLUME_AFFINITY_RAM_LINE_PCT: 'placement.volume_affinity_ram_line_pct',
  SPAWN_RESERVE_BEFORE_TX: 'placement.reserve_before_spawn_tx',
  COMPACT_RESERVATION_SQL: 'placement.compact_reservation_sql',
  RESERVE_PICK_ONCE: 'placement.reserve_pick_once',
  SHAREDFS_METADATA_EVIDENCE: 'flags.sharedfs_metadata_evidence',
  DB_ZOMBIE_EVIDENCE: 'flags.db_zombie_evidence',
  DB_ZOMBIE_REAPER_ENABLED: 'db.zombie_reaper_enabled',
  DB_ZOMBIE_REAP_IDLE_IN_TX: 'db.zombie_reap_idle_in_tx',
  DB_END_LOST_BACKENDS: 'db.end_lost_backends',
  START_RELOCATE_ON_CAPACITY: 'placement.start_relocate_on_capacity',
  START_ADMISSION_QUEUE: 'placement.start_admission_queue',
  START_ADMISSION_SLOTS: 'placement.start_admission_slots',
  START_ADMISSION_SLOTS_SATURATED: 'placement.start_admission_slots_saturated',
  START_ADMISSION_WAIT_MS: 'placement.start_admission_wait_ms',
  START_ADMISSION_MAX_QUEUE: 'placement.start_admission_max_queue',
  UNREPORTED_GUEST_KERNEL: 'placement.unreported_guest_kernel',
  // Collapse redundant/sequential round trips in the create spawn transaction
  // (reuse the already-read host row for snapshot presence; pipeline the plain
  // path's sandbox INSERT + watermark + host_commands enqueue as one round trip
  // instead of three). Default off; the collapsed path is byte-equivalent in
  // effect to the sequential one — see the spawn handler in api/sandboxes.ts.
  COLLAPSE_SPAWN_TX: 'create.collapse_spawn_tx',
  START_ENV_BY_REF_MIN_BYTES: 'start.env_by_ref_min_bytes',
  ENV_VALUE_HASH_MIN_BYTES: 'hosts.env_value_hash_min_bytes',
  POLL_CLAIM_DEADLINE_MS: 'hosts.poll_claim_deadline_ms',
  POLL_CLAIM_MAX: 'hosts.poll_claim_max',
  COMPLETE_PIPELINED: 'hosts.complete_pipelined',
  COMPLETE_PIPELINED_CLONE: 'hosts.complete_pipelined_clone',
  COMPLETE_PIPELINED_STOP: 'hosts.complete_pipelined_stop',
  COMPLETE_CROSS_PROCESS: 'hosts.complete_cross_process',
  DELETE_POOL_SHARE: 'flags.delete_pool_share',
  CAPACITY_GIVEBACK_SETWISE: 'hosts.capacity_giveback_setwise',
  CREATE_ENV_BY_REF_MIN_BYTES: 'create.env_by_ref_min_bytes',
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
/**
 * A stored row's value as its key's type. A number, boolean or json key may
 * hold its value as a jsonb STRING ("true", "25", "{...}"): rows written as
 * text-then-cast, which used to load only because the column parsed every
 * string a second time. Those keep loading. A string key's value is taken as
 * stored, so "123456" stays the string it was saved as.
 */
export function storedValue(def: CfgDef, v: unknown): unknown {
  if (def.type === 'string' || typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}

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


/**
 * Reload the cache from app_config. Reloads run one at a time, and the promise
 * a caller gets settles only after a reload that STARTED after the call.
 *
 * Without that, two concurrent reloads raced, and the one that finished last
 * won even when it read the older snapshot. Each writer here commits and then
 * awaits loadConfig(), so two concurrent org-override patches (the DB holds
 * both, serialized by the advisory lock) could leave this node's cache with only
 * the first, until the next refresh tick. A read right after the write, such
 * as an admin grant followed by a region check, then saw the grant missing.
 * Concurrent callers share the next reload instead of each running one.
 */
let loadRunning: Promise<void> | null = null;
let loadQueued: Promise<void> | null = null;
export function loadConfig(): Promise<void> {
  if (!loadRunning) {
    loadRunning = loadConfigOnce().finally(() => { loadRunning = null; });
    return loadRunning;
  }
  // The running reload may have read before this caller's write committed.
  loadQueued ??= loadRunning.catch(() => {}).then(() => {
    loadQueued = null;
    return loadConfig();
  });
  return loadQueued;
}

async function loadConfigOnce(): Promise<void> {
  try {
    const rows = await db.select().from(appConfig);
    const next = new Map<string, number | boolean | string>();
    for (const r of rows) {
      const def = REGISTRY[r.key];
      if (!def) continue; // unknown/retired key — ignore
      const v = storedValue(def, r.value);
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
  syncReliabilityMetrics(cfgBool(K.RELIABILITY_METRICS));
  // Auto-tier assignments live in their own table; refresh them on the same beat.
  await loadAutoTiers();
  // The default background lane follows db.background_pool on every refresh (db/client.ts). A test's partial stub
  // of db/client has no syncBackgroundPool: nothing to switch.
  try {
    (dbClientModule as { syncBackgroundPool?: (on: boolean) => void }).syncBackgroundPool?.(cfgBool(K.DB_BACKGROUND_POOL));
  } catch (e: any) {
    console.warn(`[config] background lane switch failed (${e?.message ?? e}); statements stay where they were`);
  }
  // The request pool's stall overflow follows db.stall_overflow the same way (db/client.ts syncStallOverflow).
  try {
    (dbClientModule as { syncStallOverflow?: (on: boolean) => void }).syncStallOverflow?.(cfgBool(K.DB_STALL_OVERFLOW));
  } catch (e: any) {
    console.warn(`[config] stall overflow switch failed (${e?.message ?? e}); request statements keep failing fast during a stall`);
  }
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

// Test seam for BILLING_POLICY: tests that exercise a rail (a zero arrears
// window, a one-org settlement chunk) override the constant for the process.
const policyOverrides = new Map<string, PolicyValue>();
export function __setPolicyForTest(key: string, value: PolicyValue): void {
  if (!(key in BILLING_POLICY)) throw new Error(`not a billing policy key: ${key}`);
  policyOverrides.set(key, value);
}
export function __resetPolicyForTest(): void { policyOverrides.clear(); }

// Test seam for a stored config row: sets (or with `undefined` clears) the cached value of a REGISTRY key, after
// the same validation an admin write gets, so a test can never hold a value the API would refuse.
export function __setConfigValueForTest(key: string, value: unknown): void {
  const def = REGISTRY[key];
  if (!def) throw new Error(`not a config key: ${key}`);
  if (value === undefined) { cache.delete(key); return; }
  const bad = configValidationError(def, value);
  if (bad) throw new Error(`${key}: ${bad}`);
  cache.set(key, value as any);
}

/** Is this key a code-owned billing constant (not a stored config row)? */
export function isBillingPolicyKey(key: string): boolean { return key in BILLING_POLICY; }

function effective(key: string): number | boolean | string | object {
  if (policyOverrides.has(key)) return policyOverrides.get(key)!;
  const policy = BILLING_POLICY[key];
  if (policy !== undefined) return typeof policy === 'function' ? policy() : policy;
  if (key === K.BILLING_MODE) return billingMode();
  const def = REGISTRY[key];
  if (!def) throw new Error(`config: unknown key '${key}' (not in REGISTRY)`); // programmer error; keys are constants
  return cache.has(key) ? (cache.get(key) as any) : def.default;
}

// Hot-path accessors — synchronous, cache-only, never throw on a valid key.
export const cfgNumber = (key: string): number  => Number(effective(key));
export const cfgBool   = (key: string): boolean => Boolean(effective(key));
export const cfgString = (key: string): string  => String(effective(key));
export const cfgJson   = <T = any>(key: string): T => effective(key) as T;

/**
 * A retired setting (REGISTRY entry marked `internal` with a "Retired" note):
 * the value its stored app_config row holds, when one loaded, else the
 * caller's own constant or derivation. So retiring a key never changes what a
 * deployment that had set it runs, while the admin page no longer shows it
 * and the admin API refuses to write it. Delete the entry once no environment
 * holds a row for it (SELECT key, value FROM app_config WHERE key = '<key>').
 */
function retired<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  if (!REGISTRY[key]?.internal) throw new Error(`config: '${key}' is not a retired key`); // programmer error
  const v = cache.get(key);
  return v !== undefined && ok(v) ? v as T : fallback;
}
export const retiredNumber = (key: string, fallback: number): number => retired(key, fallback, (v) => typeof v === 'number' && Number.isFinite(v));
export const retiredBool   = (key: string, fallback: boolean): boolean => retired(key, fallback, (v) => typeof v === 'boolean');
export const retiredString = (key: string, fallback: string): string => retired(key, fallback, (v) => typeof v === 'string');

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
// and the manual entry wins in the resolvers. Orthogonal booleans (apps
// dark-launch) are deliberately NOT here — they don't express tier intent. Nor
// is maxTotalGpus: raising one org's GPUs must not take it off the tier it paid
// for (orgPoolLimits reads the entry's number either way).
const MANUAL_NUMERIC_KEYS = ['inflight','templates','maxCpu','maxRamMb','maxDiskGb','maxTotalCpu','maxTotalRamMb','maxTotalDiskGb','maxRetentionDays','auditMaxRows','auditMaxAgeDays'] as const;

// Does a manual override entry express a TIER or an explicit LIMIT (vs only an
// orthogonal dark-launch flag)? If so the org is admin-managed. Never throws.
function manualExpressesTier(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.tier != null && entry.tier !== '') return true;
  for (const k of MANUAL_NUMERIC_KEYS) {
    const v = entry[k];
    if (v != null && v !== '' && Number.isFinite(Number(v))) return true;
  }
  // 'apps' as a NUMBER is a quota override (manual); as a boolean it's the grant.
  if (typeof entry.apps === 'number' && Number.isFinite(entry.apps)) return true;
  return false;
}

/**
 * One tier's bundle: the stored limits.tiers entry, else the code default of a
 * built-in tier. A stored map saved before a built-in tier existed (ultra) must
 * not leave that tier without a bundle, which would resolve its orgs to free.
 * Never throws; an unknown or empty name is {}.
 */
function tierBundle(name: unknown): Record<string, any> {
  if (typeof name !== 'string' || !name) return {};
  let stored: unknown;
  try { stored = (cfgJson<Record<string, unknown>>(K.TIERS) || {})[name]; } catch { stored = undefined; }
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored as Record<string, any>;
  const def = (REGISTRY[K.TIERS]?.default as Record<string, unknown> | undefined)?.[name];
  return def && typeof def === 'object' ? def as Record<string, any> : {};
}

// The effective override entry for an org, MERGING the admin-owned manual override
// (limits.org_overrides) with the engine-owned auto tier (org_auto_tier). Manual
// ALWAYS wins: if it expresses a tier/limit it is returned as-is and the auto tier
// is ignored. Otherwise the auto tier supplies `tier` while any orthogonal manual
// flags are preserved. undefined when neither exists. Never throws.
function resolveOrgEntry(orgId: string): any {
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

/** The tier name an org resolves to (manual or auto), or null for the defaults. Never throws. */
export function orgTierName(orgId: string): string | null {
  try {
    const t = resolveOrgEntry(orgId)?.tier;
    return typeof t === 'string' && t ? t : null;
  } catch { return null; }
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
    const base = tierBundle(o.tier) as OvEntry;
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
// The BINDING dimension wins. Always finite: every org pool is (orgPoolLimits).
// Display-only: creation is gated by the pool + per-sandbox size, never by this number.
export function orgMaxSandboxes(orgId: string): number {
  const pool = orgPoolLimits(orgId);
  const min = sandboxSpecMin();
  const cands = [
    Math.floor(pool.maxTotalCpu    / Math.max(1, min.cpu)),
    Math.floor(pool.maxTotalRamMb  / Math.max(1, min.ramMb)),
    Math.floor(pool.maxTotalDiskGb / Math.max(1, min.diskGb)),
  ];
  return Math.max(1, Math.min(...cands));
}

// Per-SANDBOX spec ceilings for an org (max size of ONE sandbox). Same resolution as
// orgLimits(): explicit number on the org override wins, else its named tier, else the
// global default (which equals the create-schema hard max, so unset == no-op). Enforced
// on create + resize (enforceSpecCaps in api/sandboxes.ts). A returned cap ABOVE the
// create-schema max is harmless — Zod rejects the oversized request before this runs, so
// these only ever TIGHTEN. Never throws: a malformed map/tier yields the defaults.
export function orgSpecLimits(orgId: string): { maxCpu: number; maxRamMb: number; maxDiskGb: number } {
  let o: SpecEntry | undefined;
  try { o = resolveOrgEntry(orgId) as SpecEntry | undefined; } catch { o = undefined; }
  return entrySpecLimits(o);
}
type SpecEntry = { tier?: string; maxCpu?: number; maxRamMb?: number; maxDiskGb?: number };
/** orgSpecLimits of one override entry (an org's, or one a patch is about to write). */
function entrySpecLimits(o: SpecEntry | undefined): { maxCpu: number; maxRamMb: number; maxDiskGb: number } {
  const def = {
    maxCpu:    cfgNumber(K.ORG_MAX_CPU),
    maxRamMb:  cfgNumber(K.ORG_MAX_RAM_MB),
    maxDiskGb: cfgNumber(K.ORG_MAX_DISK_GB),
  };
  try {
    type OvEntry = SpecEntry;
    if (!o) return def;
    const base = tierBundle(o.tier) as OvEntry;
    const pick = (k: 'maxCpu' | 'maxRamMb' | 'maxDiskGb'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
      return def[k];
    };
    return { maxCpu: pick('maxCpu'), maxRamMb: pick('maxRamMb'), maxDiskGb: pick('maxDiskGb') };
  } catch { return def; }
}

/** How many times its plan's per-sandbox disk cap a root-volume sandbox's disk may be. */
const ROOT_DISK_CAP_FACTOR = 5;

/**
 * The largest disk (GB) one sandbox of this org may have when its root disk
 * is a volume: its plan's per-sandbox disk cap x ROOT_DISK_CAP_FACTOR, never
 * past limits.root_disk_max_gb. Such a disk lives in object storage and is
 * billed by the bytes it stores, so its size is a ceiling, not a cost.
 */
export function rootDiskCapGb(orgId: string): number {
  const max = cfgNumber(K.ROOT_DISK_MAX_GB) || 500;
  return Math.max(1, Math.min(max, orgSpecLimits(orgId).maxDiskGb * ROOT_DISK_CAP_FACTOR));
}

/**
 * The size a sandbox's disk may autogrow to: its own setting
 * (metadata.diskAutogrow.maxGb, 0 = off), else for a root-volume sandbox its
 * plan's root disk cap while limits.root_disk_autogrow is on, else
 * limits.disk_autogrow_max_gb. Never past the plan's cap for its kind of disk.
 */
export function diskAutogrowMaxGb(orgId: string, metadata: unknown, root: boolean): number {
  const cap = root ? rootDiskCapGb(orgId) : orgSpecLimits(orgId).maxDiskGb;
  const own = (metadata as any)?.diskAutogrow?.maxGb;
  let max: number;
  if (own != null && Number.isFinite(Number(own))) max = Number(own);
  else if (root) max = cfgBool(K.ROOT_DISK_AUTOGROW) ? cap : 0;
  else max = cfgNumber(K.DISK_AUTOGROW_MAX_GB);
  return Math.max(0, Math.min(max, cap));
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
    const fromTier = Number((tierBundle(o.tier) as OvEntry).maxTemplateSizeMb ?? NaN);
    if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
    return def;
  } catch { return def; }
}

// Per-ORG AGGREGATE resource pool (Daytona model): the max TOTAL vCPU / RAM / disk
// an org may hold allocated at once, summed across its sandboxes.
//
// ALWAYS FINITE. There is no unlimited org, by construction: for each field the
// first POSITIVE value wins, in this order —
//   1. the org's explicit override (limits.org_overrides[org].maxTotal*),
//   2. its tier as stored (limits.tiers[tier]),
//   3. that tier's bundle in the code registry (so a stored legacy 0 on
//      `enterprise` resolves to the registry's finite enterprise pool, not to
//      the small global default),
//   4. the global default (limits.org_max_total_*, min 1; DEFAULT_ORG_MAX_TOTAL_GPUS).
// A 0, a negative, an absent or a non-numeric value at any layer is skipped.
// Writes refuse a 0 (unlimitedPoolWriteError); migration 0169 rewrote the 0s
// stored before this rule. Prod 2026-11-02: three orgs resolved to 0 =
// "unlimited", and one of them took 1.3 TB of the shared fleet.
// maxTotalGpus follows the same rule: a 0 is skipped, never "unlimited" and never
// "none". An org gets no GPUs by its GPU access being off (gpu.ts), not by this.
const POOL_FIELDS = ['maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb', 'maxTotalGpus'] as const;
type PoolField = typeof POOL_FIELDS[number];
export type PoolLimits = Record<PoolField, number>;

/** The GPUs an org may hold at once when neither its entry nor its tier names a number. */
const DEFAULT_ORG_MAX_TOTAL_GPUS = 2;

const POOL_DEFAULT_KEY: Record<Exclude<PoolField, 'maxTotalGpus'>, string> = {
  maxTotalCpu: K.ORG_MAX_TOTAL_CPU, maxTotalRamMb: K.ORG_MAX_TOTAL_RAM_MB, maxTotalDiskGb: K.ORG_MAX_TOTAL_DISK_GB,
};

const positive = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

/** The pool a TIER NAME grants for one field: stored tier, registry tier, global default. Always >= 1. */
export function tierPoolCap(tier: unknown, field: PoolField): number {
  const name = typeof tier === 'string' && tier ? tier : null;
  if (name) {
    let stored: unknown;
    try { stored = (cfgJson<Record<string, any>>(K.TIERS) || {})[name]?.[field]; } catch { stored = undefined; }
    const fromStored = positive(stored);
    if (fromStored) return fromStored;
    const fromRegistry = positive((REGISTRY[K.TIERS]?.default as Record<string, any> | undefined)?.[name]?.[field]);
    if (fromRegistry) return fromRegistry;
  }
  if (field === 'maxTotalGpus') return DEFAULT_ORG_MAX_TOTAL_GPUS;
  return positive(cfgNumber(POOL_DEFAULT_KEY[field]))
    ?? positive(REGISTRY[POOL_DEFAULT_KEY[field]]?.default) ?? 1;
}

export function orgPoolLimits(orgId: string): PoolLimits {
  let o: { tier?: string } & Partial<Record<PoolField, unknown>> = {};
  try { o = (resolveOrgEntry(orgId) as typeof o | undefined) ?? {}; } catch { o = {}; }
  const pick = (k: PoolField): number => positive(o[k]) ?? tierPoolCap(o.tier, k);
  return { maxTotalCpu: pick('maxTotalCpu'), maxTotalRamMb: pick('maxTotalRamMb'), maxTotalDiskGb: pick('maxTotalDiskGb'), maxTotalGpus: pick('maxTotalGpus') };
}

/**
 * Why a write would make an org pool unlimited, or null. The load-time
 * validators accept a stored 0 on purpose (a failing validator drops the whole
 * key, every org's limits with it); the WRITE paths refuse one, so no operator
 * and no API can set "unlimited" again.
 */
export function unlimitedPoolWriteError(at: string, entry: unknown): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  for (const f of POOL_FIELDS) {
    if (!Object.hasOwn(entry, f)) continue;
    const v = (entry as Record<string, unknown>)[f];
    if (positive(v) === null) {
      return `${at}.${f} must be a positive integer: Platinum has no unlimited pool. ${f === 'maxTotalGpus' ? 'To give an org no GPUs, turn its GPU access off' : 'Size it on the admin Capacity page'}, got ${JSON.stringify(v)}`;
    }
  }
  return null;
}

// Create-path spawn-lock skip decision. The per-org/region advisory lock on the
// create tx SERIALIZES same-org same-region creates. With the flag on, no org
// takes it: the two counts it protected — the in-flight cap and the aggregate
// pool — are admitted before the transaction by sandbox_spawn_admit_pool
// (spawnInflightGate.ts), one short atomic statement per create. Name and
// vsock-cid uniqueness are backstopped by unique indexes with a post-tx 409/503,
// host capacity by schedule()'s SELECT..FOR UPDATE. The caller still gates
// admins separately. FAIL-SAFE flag (default OFF = always lock).
export function shouldSkipSpawnLock(_orgId: string): boolean {
  return cfgBool(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS);
}

// Per-sandbox FLOOR (global, boot-safety) — the smallest cpu/ram/disk a sandbox may be.
// Enforced on create + resize for everyone; the effective floor is max(this, the
// template's own minimum). Live-tunable in the admin config editor (category 'limits').
export function sandboxSpecMin(): { cpu: number; ramMb: number; diskGb: number } {
  return { cpu: cfgNumber(K.MIN_CPU), ramMb: cfgNumber(K.MIN_RAM_MB), diskGb: cfgNumber(K.MIN_DISK_GB) };
}

// The live signup brake (flags.signups_paused, auth/index.ts). A config read
// that fails leaves signups as the env says: the brake is for an operator who
// flipped it, not for a cold cache.
export function signupsPaused(): boolean {
  try { return cfgBool(K.SIGNUPS_PAUSED); } catch { return false; }
}
/** Whether a browser's stop keeps its memory (flags.fork_stop_keeps_memory); off on any read error. */
export function forkStopKeepsMemory(): boolean {
  try { return cfgBool(K.FORK_STOP_KEEPS_MEMORY); } catch { return false; }
}

/**
 * Managed PI for one organization. An org grant decides first:
 * limits.org_overrides[orgId].agents = true turns it on for that org while the
 * flag is off (how it is rolled out, one org at a time), false turns it off
 * while the flag is on. Otherwise the flag decides; admins pass when it is on.
 */
export function agentsEnabled(orgId: string, isAdmin: boolean): boolean {
  let grant: boolean | undefined;
  try {
    const v = (cfgJson<Record<string, { agents?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.agents;
    if (typeof v === 'boolean') grant = v;
  } catch { /* a malformed map grants nothing */ }
  if (grant === true) return true;
  if (!cfgBool(K.AGENTS_ENABLED)) return false;
  if (isAdmin) return true;
  return grant !== false;
}
// The Managed PI grant (agentsEnabled): PATCH /internal/admin/org-overrides/:orgId {"set":{"agents":true}}.
ORG_OVERRIDE_PATCH_FIELDS.add('agents');

/**
 * Agent runs (api/agentRuns.ts) and the pt-agents template for an org: the agents switch above AND
 * agent profiles, which give a run its agent, keys and model. An org with hosted agents alone sees neither.
 */
export function agentRunsEnabled(orgId: string, isAdmin: boolean): boolean {
  return agentProfilesEnabled(orgId) && agentsEnabled(orgId, isAdmin);
}

/** Whether Managed PI is on for anyone: the flag, or at least one org grant. Gates the worker channel. */
export function agentsOnAnywhere(): boolean {
  if (cfgBool(K.AGENTS_ENABLED)) return true;
  try {
    return Object.values(cfgJson<Record<string, { agents?: unknown }>>(K.ORG_OVERRIDES) || {}).some((o) => o?.agents === true);
  } catch { return false; }
}

/**
 * Whether a stop of one org's warm forks that are not browsers keeps their memory
 * (flags.sandbox_fork_stop_keeps_memory): the org's own `stopKeepsForkMemory` override (true/false),
 * else the flag (default off). As data for a statement: the flag, and the orgs whose override turns
 * it on or off. The stop claim (sandboxStopAdmission.ts) decides on the claimed row's org inside its
 * one statement, so it needs no read of the sandbox first. Never throws.
 */
export function stopKeepsForkMemoryOrgs(): { all: boolean; on: string[]; off: string[] } {
  let all = false;
  try { all = cfgBool(K.SANDBOX_FORK_STOP_KEEPS_MEMORY); } catch { all = false; }
  const on: string[] = [], off: string[] = [];
  try {
    const o = cfgJson<Record<string, { stopKeepsForkMemory?: unknown }>>(K.ORG_OVERRIDES) || {};
    for (const [org, v] of Object.entries(o)) {
      if (v?.stopKeepsForkMemory === true) on.push(org);
      else if (v?.stopKeepsForkMemory === false) off.push(org);
    }
  } catch { /* none */ }
  return { all, on, off };
}
ORG_BOOL_FIELDS.add('stopKeepsForkMemory');

/**
 * Whether this organization has Apps. Two switches, both needed: flags.apps_enabled
 * for the deployment, and a grant for the organization, limits.org_overrides[orgId].apps
 * = true, or a number, which is also how many apps it may have. Nobody passes on the
 * flag alone, operators included: an app's URL and its deploys are its org's, so an
 * org either has the feature or does not. Never throws.
 */
export function appsEnabled(orgId: string): boolean {
  if (!cfgBool(K.APPS_ENABLED)) return false;
  try {
    const grant = (cfgJson<Record<string, { apps?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.apps;
    return grant === true || (typeof grant === 'number' && grant > 0);
  } catch { return false; }
}

/**
 * Runners: the longest one job of this org may run, in milliseconds. The
 * org's own runnerMaxJobMinutes, else its tier's, else runners.max_job_minutes;
 * never above runners.max_job_minutes. Never throws.
 */
export function runnerJobLimitMs(orgId: string): number {
  const global = cfgNumber(K.RUNNERS_MAX_JOB_MINUTES);
  let minutes = global;
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; runnerMaxJobMinutes?: number } | undefined;
    const pick = [o?.runnerMaxJobMinutes, tierBundle(o?.tier).runnerMaxJobMinutes].map(Number).find((n) => Number.isFinite(n) && n > 0);
    if (pick !== undefined) minutes = Math.min(pick, global);
  } catch { /* the global limit */ }
  return minutes * 60_000;
}

/**
 * Runners: whether jobs from fork pull requests may run on this org's runners
 * when the repository is public. Off unless the org's override says
 * runnerForkPrs: true: anyone can open a pull request on a public
 * repository, and its workflow would run their code on the org's machines.
 */
export function runnerForkPrsAllowed(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { runnerForkPrs?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.runnerForkPrs === true;
  } catch { return false; }
}

/**
 * Camouflage wave 3 (browsers.camo_wave3) for one org's new browsers: its explicit camoWave3
 * override, else the flag (default off). Read at each create; a browser keeps what it got.
 */
export function browserCamoWave3(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { camoWave3?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.camoWave3; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  return cfgBool(K.BROWSERS_CAMO_WAVE3);
}

/**
 * The camouflage wave one org's new browsers get: 4 (browsers.camo_wave4, or the org's camoWave4
 * grant: wave 4 builds on wave 3), else 3 (browserCamoWave3), else 0 (main's). An explicit
 * camoWave4 false only takes wave 4 away. Read at each create; a browser keeps what it got.
 */
export function browserCamoWave(orgId: string | null | undefined): 0 | 3 | 4 {
  let override: unknown;
  if (orgId) {
    try { override = (cfgJson<Record<string, { camoWave4?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.camoWave4; }
    catch { override = undefined; }
  }
  if (override === true || (override !== false && cfgBool(K.BROWSERS_CAMO_WAVE4))) return 4;
  return browserCamoWave3(orgId) ? 3 : 0;
}

// /v1/browsers gate, the same shape as appsEnabled: the global flag first, then
// admins always, then every org that is not switched off by its override.
export function browsersEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.BROWSERS_ENABLED)) return false;
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { browsers?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browsers !== false;
  } catch { return true; }
}

/**
 * Browsers: the CAPTCHA ladder's automatic exit move for one org (browsers/captcha.ts
 * moveCaptchaExit): the org's captchaExitMove override, else browsers.captcha_exit_move (off).
 */
export function captchaExitMoveEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { captchaExitMove?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.captchaExitMove; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.CAPTCHA_EXIT_MOVE);
}

/**
 * Browsers: the managed exit's quality filter for one org (browsers/exitQuality.ts): the org's browserExitFilter
 * override, else browsers.exit_hosting_filter (off).
 */
export function exitHostingFilterEnabled(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { browserExitFilter?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserExitFilter; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  return cfgBool(K.BROWSERS_EXIT_HOSTING_FILTER);
}

/**
 * Browsers: the CAPTCHA ladder's click on a Cloudflare challenge page's checkbox, for one org's new
 * browsers (browsers/captcha.ts installCaptchaAgent, guest/captcha-agent.cjs): the org's captchaClick
 * override, else browsers.captcha_click (off).
 */
export function captchaClickEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { captchaClick?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.captchaClick; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.CAPTCHA_CLICK);
}

/**
 * Browsers: the CAPTCHA ladder's slide on DataDome's "slide right" CAPTCHA, for one org's new browsers
 * (browsers/captcha.ts agentConfig, guest/captcha-agent.cjs slideRung): the org's captchaSlide override,
 * else browsers.captcha_slide (off).
 */
export function captchaSlideEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { captchaSlide?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.captchaSlide; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.CAPTCHA_SLIDE);
}

/**
 * Browsers: the CAPTCHA agent's carry, for one org's new browsers (browsers/captcha.ts agentConfig,
 * guest/captcha-agent.cjs CARRY_TYPES): the org's captchaCarry override, else browsers.captcha_carry (off).
 */
export function captchaCarryEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { captchaCarry?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.captchaCarry; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.CAPTCHA_CARRY);
}

/**
 * Browsers: how many solver tasks one solve of `type` starts for one org (browsers/captcha.ts askSolve): where the
 * org's captchaHedge override, else browsers.captcha_hedge (off), turns hedging on, browsers.captcha_hedge_tasks[type]
 * (1 to 3; a type it does not name takes 1); otherwise 1, one task per solve as before.
 */
export function captchaHedgeTasks(orgId: string, type: string): number {
  let override: unknown;
  try { override = (cfgJson<Record<string, { captchaHedge?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.captchaHedge; }
  catch { override = undefined; }
  const on = override === true ? true : override === false ? false : cfgBool(K.CAPTCHA_HEDGE);
  if (!on) return 1;
  let tasks: unknown;
  try { tasks = (cfgJson<Record<string, unknown>>(K.CAPTCHA_HEDGE_TASKS) || {})[type]; }
  catch { tasks = undefined; }
  return typeof tasks === 'number' && Number.isSafeInteger(tasks) && tasks >= 1 && tasks <= 3 ? tasks : 1;
}

/**
 * Browsers: the platform rung for one org's new browsers (browsers/platformAuto.ts, guest/captcha-agent.cjs
 * platformRung): the org's browserPlatformAuto override, else browsers.platform_auto (off).
 */
export function browserPlatformAutoEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserPlatformAuto?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserPlatformAuto; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.BROWSERS_PLATFORM_AUTO);
}

/**
 * Browsers: CAPTCHA solving for one org (browsers/captcha.ts). Off unless the org's override
 * says captchaSolving: true, and never while flags.captcha_solving_enabled is off. Admin
 * credentials are not an exception: solving spends money per page and is granted per org.
 */
export function captchaSolvingEnabled(orgId: string): boolean {
  if (!cfgBool(K.CAPTCHA_SOLVING_ENABLED)) return false;
  try {
    const map = cfgJson<Record<string, { captchaSolving?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.captchaSolving === true;
  } catch { return false; }
}

/**
 * Browsers: mode "auto" for one org (browsers/auto.ts). Off unless the org's override says
 * browserAuto: true, and never while flags.browser_auto_mode_enabled is off. Admin credentials are
 * not an exception: an auto browser may move to the residential exit, which is billed per byte.
 */
export function browserAutoEnabled(orgId: string): boolean {
  if (!cfgBool(K.BROWSER_AUTO_MODE_ENABLED)) return false;
  try {
    const map = cfgJson<Record<string, { browserAuto?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserAuto === true;
  } catch { return false; }
}

/**
 * Browsers: first-page block recovery for one org (browsers/blockRecovery.ts): a page whose site
 * refuses the browser's exit gets one exit switch, a 429 right after a solve one wait on the same exit.
 * Off unless the org's override says browserBlockRecovery: true. Admin credentials are not an
 * exception: a switch takes a new residential exit, which is billed per byte.
 */
export function blockRecoveryEnabled(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { browserBlockRecovery?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserBlockRecovery === true;
  } catch { return false; }
}

/**
 * Browsers: whether first-page block recovery may put a blocked host on the datacenter address instead
 * of a new residential exit (browserBlockDirect: true), for an org that has recovery. Off unless granted:
 * a managed-proxy browser's caller asked for the residential exit.
 */
export function blockRecoveryDirectAllowed(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { browserBlockRecovery?: unknown; browserBlockDirect?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserBlockRecovery === true && map?.[orgId]?.browserBlockDirect === true;
  } catch { return false; }
}

/**
 * Browsers: whether first-page block recovery may take more than one exit for a site (browserBlockLadder: true),
 * for an org that has recovery: up to RECOVER_LADDER.switches checked exits within RECOVER_LADDER.budgetMs of
 * switching (browsers/captchaBody.ts), and a per-org, per-host memory of the exits that passed (reused first) and
 * failed (never handed out for that host again within the hour). Off unless granted: each switch takes a new
 * residential exit (billed per byte) and counts as one of the browser's exit moves.
 */
export function blockRecoveryLadderEnabled(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { browserBlockRecovery?: unknown; browserBlockLadder?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserBlockRecovery === true && map?.[orgId]?.browserBlockLadder === true;
  } catch { return false; }
}

/**
 * Browsers: whether first-page block recovery switches the exit of a page Cloudflare's edge refused outright
 * (browserBlockCloudflare: true), for an org that has recovery: a bare 403 from Cloudflare with no challenge in it
 * (guest/captcha-agent.cjs classifyBlock cloudflare_block), which no wait, click or solve can pass. Off unless
 * granted: each switch takes a new residential exit (billed per byte) and counts as one of the browser's exit moves.
 */
export function blockRecoveryCloudflareEnabled(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { browserBlockRecovery?: unknown; browserBlockCloudflare?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserBlockRecovery === true && map?.[orgId]?.browserBlockCloudflare === true;
  } catch { return false; }
}

/**
 * Browsers: whether first-page block recovery switches the exit once for a first page PerimeterX answered with its
 * press-and-hold challenge (browserBlockPerimeterX: true), for an org that has recovery, with or without the ladder
 * (guest/captcha-agent.cjs classifyBlock perimeterx_block). Without it only the ladder (browserBlockLadder) switches
 * for that page. Off unless granted: each switch takes a new residential exit (billed per byte) and counts as one of
 * the browser's exit moves.
 */
export function blockRecoveryPerimeterXEnabled(orgId: string): boolean {
  try {
    const map = cfgJson<Record<string, { browserBlockRecovery?: unknown; browserBlockPerimeterX?: unknown }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserBlockRecovery === true && map?.[orgId]?.browserBlockPerimeterX === true;
  } catch { return false; }
}

/** One org's own daily CAPTCHA caps (limits.org_overrides[org].captchaMaxSolvesPerDay, …), else the defaults. */
export function orgCaptchaCaps(orgId: string): { solvesPerDay: number; spendMicrosPerDay: number } {
  let o: Record<string, unknown> | undefined;
  try { o = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]; } catch { o = undefined; }
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
  return {
    solvesPerDay: num(o?.captchaMaxSolvesPerDay, cfgNumber(K.CAPTCHA_ORG_MAX_SOLVES_PER_DAY)),
    spendMicrosPerDay: num(o?.captchaMaxSpendMicrosPerDay, cfgNumber(K.CAPTCHA_ORG_MAX_SPEND_PER_DAY)),
  };
}

/**
 * A headful browser's display stream (screen_url) for an org: its explicit
 * `browserDisplayStream` override, else flags.browser_display_stream (default off).
 */
export function browserDisplayStreamEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserDisplayStream?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserDisplayStream; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.BROWSER_DISPLAY_STREAM);
}

/** flags.browser_fast_cdp_connect (default off): a CDP upgrade starts its revocation and handoff reads beside
 *  its route read (browsers/liveRelay.ts earlyCdpReads). Global: decided before the request's org is known.
 *  Never throws: a broken flag reads as off. */
export function browserFastCdpConnectEnabled(): boolean {
  try { return cfgBool(K.BROWSER_FAST_CDP_CONNECT); } catch { return false; }
}

/**
 * Live browser images (browsers.live_image) for one org: its browserLiveImage override, else the
 * flag. Off by default everywhere. Whether a create then uses one is browsers/liveImage.ts's
 * (its class, its template's age, the hosts' CPU vendors). Never throws.
 */
export function browserLiveImageOn(orgId: string): boolean {
  try {
    const o = (cfgJson<Record<string, { browserLiveImage?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserLiveImage;
    if (o === true || o === false) return o;
  } catch { /* the flag */ }
  return cfgBool(K.BROWSERS_LIVE_IMAGE);
}

/** Whether any org may use a live browser image: the flag, or one org's browserLiveImage = true.
 *  The home region keeps live templates only while this holds (browsers/liveImage.ts). */
export function browserLiveImageAnywhere(): boolean {
  if (cfgBool(K.BROWSERS_LIVE_IMAGE)) return true;
  try {
    const map = cfgJson<Record<string, { browserLiveImage?: unknown }>>(K.ORG_OVERRIDES) || {};
    return Object.values(map).some((e) => e?.browserLiveImage === true);
  } catch { return false; }
}

/**
 * Live browser images on any CPU (browsers.live_image_any_cpu) for one org: its browserLiveImageAnyCpu
 * override, else the flag. Off by default everywhere. On, browsers/liveImage.ts serves the org's
 * in-class creates whatever the hosts' CPUs, and each such create's guest reseeds the image's random
 * state before it lets the live Chromium serve (image.ts LIVE_RESEED). Never throws.
 */
export function browserLiveImageAnyCpuOn(orgId: string): boolean {
  try {
    const o = (cfgJson<Record<string, { browserLiveImageAnyCpu?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserLiveImageAnyCpu;
    if (o === true || o === false) return o;
  } catch { /* the flag */ }
  try { return cfgBool(K.BROWSERS_LIVE_IMAGE_ANY_CPU); } catch { return false; }
}

/** Whether some org has both live images and the any-CPU grant: the home region then keeps live
 *  templates whatever the hosts' CPUs (browsers/liveImage.ts keepLiveTemplates). Never throws. */
export function browserLiveImageAnyCpuAnywhere(): boolean {
  try {
    if (cfgBool(K.BROWSERS_LIVE_IMAGE) && cfgBool(K.BROWSERS_LIVE_IMAGE_ANY_CPU)) return true;
    const map = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
    return Object.keys(map).some((org) => browserLiveImageOn(org) && browserLiveImageAnyCpuOn(org));
  } catch { return false; }
}

/**
 * The warm pool (browsers/warmPool.ts) for one org: only its browserWarmPool override set to true,
 * and only while browsers.warm_pool_size is above 0. A grant, off for every org that was not given
 * it. Never throws: a config read that fails is off.
 */
export function browserWarmPoolEnabled(orgId: string): boolean {
  try {
    const entry = (cfgJson<Record<string, { browserWarmPool?: unknown; browserWarmPoolSizes?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId];
    if (!(entry?.browserWarmPool === true)) return false;
    return warmPoolSized(orgId, entry);
  } catch { return false; }
}

/**
 * The preferred-host entries for one org's browsers (browsers/preferHosts.ts): its own
 * limits.org_overrides[org].browserPreferHosts when set (an empty list turns the preference off for it),
 * else browsers.prefer_hosts. Never throws: a config read that fails, or a malformed list, is no preference.
 */
export function browserPreferHostsFor(orgId: string | null | undefined): string[] {
  try {
    const own = orgId ? (cfgJson<Record<string, { browserPreferHosts?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserPreferHosts : undefined;
    const list = own !== undefined ? own : cfgJson<unknown>(K.BROWSERS_PREFER_HOSTS);
    return preferHostsError(list) ? [] : (list as string[]);
  } catch { return []; }
}

/** limits.org_overrides[org].sandboxPreferHostsMinCpu's floor, and its value when unset: a create of fewer vCPUs
 *  (the 1 vCPU shape every create burst uses) never takes the org's preferred hosts, whatever is stored. */
export const SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR = 2;
/** The largest sandboxPreferHostsMinCpu the admin PATCH takes (a tier's maxCpu is at most 16). */
export const SANDBOX_PREFER_HOSTS_MIN_CPU_MAX = 64;

/**
 * One org's sandbox host preference (sandboxPreferHosts.ts): its limits.org_overrides[org].sandboxPreferHosts
 * list, the fewest vCPUs a create needs to take it (sandboxPreferHostsMinCpu, never under
 * SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR), and whether a lone create of any size takes it too
 * (sandboxPreferHostsLone === true). Null when the org has no list: unset, [], malformed, or a config read that
 * fails. There is no global list: the preference is a per-org grant. Never throws.
 */
export function sandboxPreferHostsFor(orgId: string | null | undefined): { hosts: string[]; minCpu: number; lone: boolean } | null {
  if (!orgId) return null;
  try {
    const own = (cfgJson<Record<string, { sandboxPreferHosts?: unknown; sandboxPreferHostsMinCpu?: unknown; sandboxPreferHostsLone?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId];
    const list = own?.sandboxPreferHosts;
    if (list === undefined || preferHostsError(list) || !(list as string[]).length) return null;
    const raw = own?.sandboxPreferHostsMinCpu;
    const minCpu = typeof raw === 'number' && Number.isSafeInteger(raw) ? Math.max(SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR, raw) : SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR;
    return { hosts: list as string[], minCpu, lone: own?.sandboxPreferHostsLone === true };
  } catch { return null; }
}

/** The shape of a region name in limits.org_overrides[org].browserRegion. */
export const BROWSER_REGION_RE = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * The region one org's browser creates land in when they name none: limits.org_overrides[org].browserRegion,
 * or null (unset, malformed, or a config read that fails), when a create lands where it always has (its
 * template's region, regions.ts landingRegionFor). Never throws.
 */
export function browserRegionFor(orgId: string | null | undefined): string | null {
  if (!orgId) return null;
  try {
    const own = (cfgJson<Record<string, { browserRegion?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserRegion;
    return typeof own === 'string' && BROWSER_REGION_RE.test(own) ? own : null;
  } catch { return null; }
}

/** A browser's RAM per vCPU (browsers/image.ts browserSpec: 1 GiB per vCPU, as the default 2 vCPU, 2 GiB). */
export const BROWSER_RAM_MB_PER_VCPU = 1024;

/**
 * One org's browser size in vCPUs: 4 when limits.org_overrides[org].browserVcpu is 4, else 2 (the
 * default every org has). A 4 vCPU browser has 4 GiB, runs on its own template (browsers/image.ts
 * browserSpec) and its own warm pool, and is billed as the 4 vCPU, 4 GiB sandbox it is.
 */
export function browserVcpuFor(orgId: string): 2 | 4 {
  try { return (cfgJson<Record<string, { browserVcpu?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserVcpu === 4 ? 4 : 2; }
  catch { return 2; }
}
/** Whether any org has 4 vCPU browsers: the template keeper builds the 4 vCPU templates only then. */
export function browserVcpu4Anywhere(): boolean {
  try { return Object.values(cfgJson<Record<string, { browserVcpu?: unknown }>>(K.ORG_OVERRIDES) || {}).some((e) => e?.browserVcpu === 4); }
  catch { return false; }
}

/** Why a sandboxWarmPoolWindows value is refused, or null (sandboxPool.ts PoolWindow; the same rules as its windowsError,
 *  which a test holds equal: config.ts cannot import sandboxPool.ts, which imports it). */
export function sandboxPoolWindowsError(raw: unknown): string | null {
  if (!Array.isArray(raw)) return 'must be an array of {utc, minutes, size, template}';
  if (raw.length > 4) return 'may hold at most 4 windows';
  for (const [i, w] of raw.entries()) {
    if (!w || typeof w !== 'object' || Array.isArray(w)) return `[${i}] must be an object`;
    const { utc, minutes, size, template, ...rest } = w as Record<string, unknown>;
    if (Object.keys(rest).length) return `[${i}] has unknown fields ${Object.keys(rest).join(', ')}`;
    if (typeof utc !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(utc)) return `[${i}].utc must be "HH:MM" (UTC)`;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 180) return `[${i}].minutes must be a whole number from 1 to 180`;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 128) return `[${i}].size must be a whole number from 1 to 128`;
    // Required: a window holds one template's bucket (the org's latest of it), never every bucket the org noted.
    if (typeof template !== 'string' || !/^tpl_[0-9A-Za-z_]{1,64}$/.test(template)) return `[${i}].template must be the burst's template id (tpl_...)`;
  }
  return null;
}
/** The most ready sandboxes one org's sandbox warm pool keeps per bucket (sandboxPool.ts SANDBOX_POOL_SIZE_MAX). */
export const SANDBOX_WARM_POOL_ORG_SIZE_MAX = 8;

/**
 * One org's warm pool size per bucket: its own (limits.org_overrides[org].browserWarmPoolSize, 0 to
 * BROWSER_WARM_POOL_ORG_SIZE_MAX, a larger stored value read as the maximum), else
 * browsers.warm_pool_size. 0 whenever browsers.warm_pool_size is 0: that key stays every pool's switch
 * (0 = no claims, and the keeper retires every pooled browser), whatever an org's own size says.
 */
export function browserWarmPoolSizeFor(orgId: string): number {
  let global = 0;
  try { global = Math.max(0, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_SIZE))) || 0; } catch { return 0; }
  if (!(global > 0)) return 0;
  try {
    const own = (cfgJson<Record<string, { browserWarmPoolSize?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserWarmPoolSize;
    if (typeof own === 'number' && Number.isSafeInteger(own) && own >= 0) return Math.min(own, BROWSER_WARM_POOL_ORG_SIZE_MAX);
  } catch { /* the platform's */ }
  return global;
}

/** A bucket's name in limits.org_overrides[org].browserWarmPoolSizes: browsers.warm_pool_buckets' syntax. */
const WARM_POOL_BUCKET_NAME = /^(headless|headful)(:[A-Z]{2})?(:restricted)?$/;

/** Why `v` is not a browserWarmPoolSizes map (bucket name to a whole number from 0 to `max`), or null.
 *  `names`: each name in browsers.warm_pool_buckets' syntax too (the admin PATCH). */
export function warmPoolSizesError(v: unknown, max: number, names = true): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `must be an object of bucket name to size, got ${j(v)}`;
  for (const [bucket, n] of Object.entries(v as Record<string, unknown>)) {
    if (names && !WARM_POOL_BUCKET_NAME.test(bucket)) return `has "${bucket}", not a bucket (headless or headful, then optionally :CC, then optionally :restricted)`;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) return `.${bucket} must be an integer from 0 to ${Math.min(max, BROWSER_WARM_POOL_ORG_SIZE_MAX)}, got ${j(n)}`;
  }
  return null;
}

/**
 * One org's size of one bucket of its warm pool (browsers/warmPool.ts bucketName): its own for that bucket
 * (limits.org_overrides[org].browserWarmPoolSizes[bucket], 0 to BROWSER_WARM_POOL_ORG_SIZE_MAX, a larger
 * stored value read as the maximum), else browserWarmPoolSizeFor (its own size for every bucket, else
 * browsers.warm_pool_size). `own`: the bucket is sized by name, so the keeper holds it at that size for
 * 48 hours after its last claim (an org that creates in bursts hours apart needs them ready then); any
 * other bucket shrinks after browsers.warm_pool_idle_minutes (browsers/warmPool.ts NAMED_IDLE_MS). 0 whenever browsers.warm_pool_size
 * is 0, the switch of every pool.
 */
export function browserWarmPoolBucketSize(orgId: string, bucket: string): { size: number; own: boolean } {
  const base = browserWarmPoolSizeFor(orgId);
  let global = 0;
  try { global = Math.max(0, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_SIZE))) || 0; } catch { return { size: 0, own: false }; }
  if (!(global > 0)) return { size: 0, own: false };
  try {
    const own = (cfgJson<Record<string, { browserWarmPoolSizes?: Record<string, unknown> }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserWarmPoolSizes?.[bucket];
    if (typeof own === 'number' && Number.isSafeInteger(own) && own >= 0) return { size: Math.min(own, BROWSER_WARM_POOL_ORG_SIZE_MAX), own: true };
  } catch { /* the org's size */ }
  return { size: base, own: false };
}

/**
 * The pooled browsers each of one org's warm-pool buckets keeps off its preferred hosts (browsers/preferHosts.ts
 * wantsFloorFill): its own (limits.org_overrides[org].browserWarmPoolFallbackFloor, 0 to
 * BROWSER_WARM_POOL_ORG_SIZE_MAX, a larger stored value read as the maximum), else
 * browsers.warm_pool_fallback_floor. A count, as the global key and the bucket sizes are: a host serves so many
 * browsers well whatever its bucket's size. Never throws: a config read that fails is the default, 1.
 */
export function browserWarmPoolFallbackFloorFor(orgId: string): number {
  try {
    const own = (cfgJson<Record<string, { browserWarmPoolFallbackFloor?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserWarmPoolFallbackFloor;
    if (typeof own === 'number' && Number.isSafeInteger(own) && own >= 0) return Math.min(own, BROWSER_WARM_POOL_ORG_SIZE_MAX);
  } catch { /* the platform's */ }
  try {
    const v = cfgNumber(K.BROWSERS_WARM_POOL_FALLBACK_FLOOR);
    return Number.isFinite(v) ? Math.min(Math.max(0, Math.floor(v)), BROWSER_WARM_POOL_ORG_SIZE_MAX) : 1;
  } catch { return 1; }
}

/** Whether a granted org has any bucket above 0: its size for every bucket, or one bucket's own. */
function warmPoolSized(orgId: string, entry: { browserWarmPoolSizes?: unknown } | undefined): boolean {
  if (browserWarmPoolSizeFor(orgId) > 0) return true;
  const own = entry?.browserWarmPoolSizes;
  if (!own || typeof own !== 'object') return false;
  return Object.keys(own).some((b) => browserWarmPoolBucketSize(orgId, b).size > 0);
}

/** The orgs granted the warm pool (browserWarmPool = true) with a size above 0 for any bucket
 *  (browserWarmPoolSizeFor, browserWarmPoolBucketSize); none while browsers.warm_pool_size is 0. The keeper
 *  fills pools for these and retires every other pooled browser. */
export function browserWarmPoolOrgs(): string[] {
  try {
    const map = cfgJson<Record<string, { browserWarmPool?: unknown; browserWarmPoolSizes?: unknown }>>(K.ORG_OVERRIDES) || {};
    return Object.entries(map).filter(([org, e]) => e?.browserWarmPool === true && warmPoolSized(org, e)).map(([org]) => org);
  } catch { return []; }
}

/**
 * Browser saved logins (browsers/credentials.ts: /v1/browsers/credentials, credentials on a create,
 * attach, detach, POST /v1/browsers/:id/login). Off unless the org is granted
 * limits.org_overrides[orgId].credentials = true (PATCH /internal/admin/org-overrides/:orgId
 * {"set":{"credentials":true}}); admins always. Off on any read error.
 */
export function credentialsEnabled(orgId: string, isAdmin: boolean): boolean {
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { credentials?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.credentials === true;
  } catch { return false; }
}

/**
 * Browsers that read like a person's (#4094) for an org: its explicit browserHumanLike override, else
 * flags.browser_human_like (default off). On, a create passes HUMAN_ENV (browsers/image.ts) and the
 * guest gives the start tab's page the keyboard focus, gives a client's CDP mouse press a mouse's
 * pressure, and starts a headful Chromium with no fork on its display wait. Off, nothing of it runs.
 */
export function browserHumanLikeEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserHumanLike?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserHumanLike; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.BROWSER_HUMAN_LIKE);
}

/**
 * Browser profile accounts (browsers/profiles.ts): a profile carries the caller's own id for it
 * (external_id), a create naming one the org has answers that profile, and the list finds it.
 * Off unless limits.org_overrides[orgId].browserAccounts is true; operator (admin) keys always.
 * Browsers themselves (browsersEnabled) are checked first by the route's gate.
 */
export function browserAccountsEnabled(orgId: string, isAdmin: boolean): boolean {
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { browserAccounts?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.browserAccounts === true;
  } catch { return false; }
}

/**
 * The exit race of a managed-proxy browser's create (browsers/exitRace.ts): the org's explicit
 * browserExitRace override, else flags.browser_exit_race (default off). `true` enables one org while
 * the flag is off; `false` disables one org while it is on. Never throws: a broken map reads as the flag.
 */
export function browserExitRaceEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserExitRace?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserExitRace; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_EXIT_RACE); } catch { return false; }
}

/**
 * The back/forward cache (flags.browser_bfcache, default off) for one org's new browsers: the org's explicit
 * browserBackForwardCache override, else the flag. Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserBackForwardCacheEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserBackForwardCache?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserBackForwardCache; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_BFCACHE); } catch { return false; }
}
ORG_BOOL_FIELDS.add('browserBackForwardCache');

/**
 * The residential bytes saver for an org's browsers on a managed proxy (browsers/proxy.ts
 * SAVER_SWITCHES): its explicit `proxySaver` override, else flags.browser_proxy_saver (default
 * off). `true` turns it on for one org while the flag is off; `false` keeps one org off while it
 * is on. Read at each create only: the switches ride on the create's env, so a browser keeps what
 * it was created with across pauses and resumes.
 */
export function browserProxySaver(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { proxySaver?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.proxySaver; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.BROWSER_PROXY_SAVER);
}

/**
 * The saver's ad and tracker sub-flag (browsers/adHosts.ts): only for an org that has the saver
 * (browserProxySaver), then its explicit `proxySaverAds` override, else
 * flags.browser_proxy_saver_ads (default off). Read at each create.
 */
export function browserProxySaverAds(orgId: string | null | undefined): boolean {
  if (!orgId || !browserProxySaver(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { proxySaverAds?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.proxySaverAds; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.BROWSER_PROXY_SAVER_ADS);
}

/** The longest idle_timeout_minutes a browser takes (POST /v1/browsers). */
export const BROWSER_IDLE_TIMEOUT_MAX = 43200;

/**
 * Browsers: the idle_timeout_minutes a create gets when it names none. The org's own
 * browserIdleTimeoutMinutes, else its tier's, else browsers.default_idle_timeout_minutes
 * (0 = never). 0 is a real value at every layer: an org may keep "never" under a tier
 * that pauses. Never above BROWSER_IDLE_TIMEOUT_MAX. Never throws.
 */
export function browserIdleTimeoutDefault(orgId: string): number {
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  const global = cfgNumber(K.BROWSERS_DEFAULT_IDLE_TIMEOUT);
  let minutes = ok(global) ? global : 0;
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; browserIdleTimeoutMinutes?: unknown } | undefined;
    const fromTier = tierBundle(o?.tier).browserIdleTimeoutMinutes;
    if (ok(o?.browserIdleTimeoutMinutes)) minutes = o.browserIdleTimeoutMinutes;
    else if (ok(fromTier)) minutes = fromTier;
  } catch { /* the global default */ }
  return Math.min(minutes, BROWSER_IDLE_TIMEOUT_MAX);
}

/**
 * Browser action speed (flags.browser_action_speed, default off) for one org's new browsers: the
 * org's explicit browserActionSpeed override, else the flag. `true` turns one org on while the flag
 * is off; `false` turns one org off while it is on. Read at each create; a browser keeps what it got.
 * Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserActionSpeedEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserActionSpeed?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserActionSpeed; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_ACTION_SPEED); } catch { return false; }
}

/**
 * The lean launch (flags.browser_lean_launch, default off) for one org's new browsers: the org's explicit
 * browserLeanLaunch override, else the flag. `true` turns one org on while the flag is off; `false` turns
 * one org off while it is on. Read at each create and in the warm pool's key; a browser keeps what it got.
 * Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserLeanLaunchEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserLeanLaunch?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserLeanLaunch; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_LEAN_LAUNCH); } catch { return false; }
}
ORG_BOOL_FIELDS.add('browserLeanLaunch');

/**
 * Fast ready (flags.browser_fast_ready, default off) for one org's new browsers: the org's explicit
 * browserFastReady override, else the flag. `true` turns one org on while the flag is off; `false` turns
 * one org off while it is on. Read at each create (the guest env's FAST_READY_ENV); a browser keeps what it
 * got. Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserFastReadyEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserFastReady?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserFastReady; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_FAST_READY); } catch { return false; }
}
ORG_BOOL_FIELDS.add('browserFastReady');

/**
 * Reduced motion (flags.browser_reduced_motion, default off) for one org's new browsers: the org's
 * explicit browserReducedMotion override, else the flag. `true` turns one org on while the flag is off;
 * `false` turns one org off while it is on. Read at each create (and in the warm pool's key); a browser
 * keeps what it got. Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserReducedMotionEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserReducedMotion?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserReducedMotion; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_REDUCED_MOTION); } catch { return false; }
}

/**
 * Instant release (flags.browser_instant_release, default off) for one org's browsers: the org's
 * explicit browserInstantRelease override, else the flag. `true` turns one org on while the flag is
 * off; `false` turns one org off while it is on. Never throws: a broken map reads as the flag, a
 * broken flag as off.
 */
export function browserInstantReleaseEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserInstantRelease?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserInstantRelease; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_INSTANT_RELEASE); } catch { return false; }
}

ORG_BOOL_FIELDS.add('browserClipboardPaste');

/** A browser's live UI may use the trusted native paste event only when its organization opts in. */
export function browserClipboardPasteEnabled(orgId: string): boolean {
  try { return (cfgJson<Record<string, { browserClipboardPaste?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserClipboardPaste === true; }
  catch { return false; }
}

/**
 * A person's window (flags.browser_fit_window, default off) for one org's browsers: the org's explicit
 * browserFitWindow override, else the flag. `true` turns one org on while the flag is off; `false` turns
 * one org off while it is on. Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserFitWindowEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserFitWindow?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserFitWindow; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_FIT_WINDOW); } catch { return false; }
}

/**
 * Fast claim (flags.browser_fast_claim, default off) for one org's warm-pool creates: the org's explicit
 * browserFastClaim override, else the flag. `true` turns one org on while the flag is off; `false` turns
 * one org off while it is on. Never throws: a broken map reads as the flag, a broken flag as off.
 */
export function browserFastClaimEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserFastClaim?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserFastClaim; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_FAST_CLAIM); } catch { return false; }
}

/**
 * The unlocked browser (flags.browser_unlocked, default off) for one org: the org's explicit browserUnlocked override,
 * else the flag. Only the first condition: browsers/unlocked.ts unlockRefusal adds the create's own. Never throws: a
 * broken map reads as the flag, a broken flag as off.
 */
export function browserUnlockedEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { browserUnlocked?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserUnlocked; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.BROWSER_UNLOCKED); } catch { return false; }
}
ORG_BOOL_FIELDS.add('browserUnlocked');

/**
 * Direct routing (flags.direct_routing, default off) for one org: its explicit `directRouting`
 * override, else the flag. Read on every direct admission and every sync (directRouting.ts), so
 * turning it off ends an org's direct access within one sync. Never throws.
 */
export function directRoutingEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { directRouting?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.directRouting; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.DIRECT_ROUTING); } catch { return false; }
}

/**
 * Browsers: the platform a new browser's fingerprint presents when neither its create nor its
 * profile names one (browsers.default_platform): 'linux', 'windows' or 'mac' ("macos" reads as
 * mac). Anything else (a row written around the validator) is linux, the guest's own OS. Never throws.
 */
export function browserDefaultPlatform(): 'linux' | 'windows' | 'mac' {
  let v: string;
  try { v = cfgString(K.BROWSERS_DEFAULT_PLATFORM); } catch { return 'linux'; }
  if (v === 'macos') return 'mac';
  return v === 'windows' || v === 'mac' ? v : 'linux';
}

/**
 * Restored managed-proxy creates answered before their exit check (browsers.answer_at_restore)
 * for one org: its browserAnswerAtRestore override, else the flag. Off by default. Never throws.
 */
export function browserAnswerAtRestoreOn(orgId: string): boolean {
  try {
    const o = (cfgJson<Record<string, { browserAnswerAtRestore?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserAnswerAtRestore;
    if (typeof o === 'boolean') return o;
  } catch { /* the flag */ }
  try { return cfgBool(K.BROWSERS_ANSWER_AT_RESTORE); } catch { return false; }
}

/** Platinum Runners is switched on for this deployment (runners.enabled). Off: /v1/runners 404s and nothing new runs. */
export const runnersOn = (): boolean => cfgBool(K.RUNNERS_ENABLED);

/**
 * /v1/inference gate: the org's explicit `inference` override, else
 * flags.inference_enabled. `true` enables one org while the flag is off (the
 * first customers of named-model inference); `false` disables one org while it
 * is on. The route and the dashboard tab both read this.
 */
export function inferenceEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { inference?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.inference; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.INFERENCE_ENABLED);
}

/**
 * Durable snapshots for one org (snapshotsDurable.ts): its user snapshots outlive
 * their sandbox. The org's own `durableSnapshots` wins either way, else
 * flags.durable_snapshots (off). Decided when a snapshot is taken, and stored on
 * its row, so turning the setting off later never deletes a kept snapshot.
 */
export function durableSnapshotsEnabled(orgId: string): boolean {
  let override: unknown;
  try { override = (cfgJson<Record<string, { durableSnapshots?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.durableSnapshots; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.DURABLE_SNAPSHOTS);
}

/**
 * Does this org's POST /v1/sandboxes/:id/snapshot take its fewer-round-trips path (flags.snapshot_route_fast,
 * api/sandboxes.ts)? The org's own `snapshotRouteFast` override (true/false), else the flag (default off).
 * Never throws.
 */
ORG_BOOL_FIELDS.add('snapshotRouteFast');
ORG_OVERRIDE_PATCH_FIELDS.add('snapshotRouteFast');
export function snapshotRouteFastEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { snapshotRouteFast?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.snapshotRouteFast; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.SNAPSHOT_ROUTE_FAST); } catch { return false; }
}

/**
 * Named models (inferenceModels.ts) are a default product: every org may call
 * them unless its override says `inference: false` (the per-org abuse switch).
 * They are billed by the same system as every meter (debited and gated with
 * 402 at a zero balance exactly when billing enforcement covers the org),
 * and the gate refuses before any
 * upstream call.
 */
export function namedInferenceAllowed(orgId: string): boolean {
  try { return (cfgJson<Record<string, { inference?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.inference !== false; }
  catch { return true; }
}

/**
 * May this org's ergo-1.0 requests fail over to its second vendor (inferenceModels.ts `optIn`)? The org's own
 * `inferenceErgoFallback` override (true/false), else flags.inference_ergo_fallback (default off). Never throws.
 */
ORG_BOOL_FIELDS.add('inferenceErgoFallback');
ORG_OVERRIDE_PATCH_FIELDS.add('inferenceErgoFallback');
export function inferenceErgoFallbackEnabled(orgId: string): boolean {
  try {
    const override = cfgJson<Record<string, { inferenceErgoFallback?: unknown }>>(K.ORG_OVERRIDES)?.[orgId]?.inferenceErgoFallback;
    return typeof override === 'boolean' ? override : cfgBool(K.INFERENCE_ERGO_FALLBACK);
  } catch { return false; }
}

/** The flag browserAgentCompatEnabled reads (REGISTRY 'flags.browser_agent_compat'). */
const BROWSER_AGENT_COMPAT = 'flags.browser_agent_compat';
// browserAgentCompat turns agent-client compatibility on or off for one org's new browsers: a boolean and nothing
// else, and patchable from the Admin UI (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('browserAgentCompat');
ORG_OVERRIDE_PATCH_FIELDS.add('browserAgentCompat');

/**
 * Agent-client compatibility (input focus, upload paths, a restored create's wait for Chromium) for one
 * org's new browsers (browsers/image.ts AGENT_COMPAT_ENV, guest/cdp-proxy.cjs
 * AGENT_COMPAT, browsers/service.ts): its explicit browserAgentCompat override, else flags.browser_agent_compat (default
 * off). `true` enables one org while the flag is off; `false` disables one org while it is on.
 * Read at each create; a browser keeps what it got. Never throws: a broken map reads as the flag.
 */
export function browserAgentCompatEnabled(orgId: string | null | undefined): boolean {
  let override: unknown;
  try { override = orgId ? (cfgJson<Record<string, { browserAgentCompat?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserAgentCompat : undefined; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(BROWSER_AGENT_COMPAT); } catch { return false; }
}

// Canary one org without changing other orgs' create behavior.
ORG_BOOL_FIELDS.add('regionalCreateIdempotency');
ORG_OVERRIDE_PATCH_FIELDS.add('regionalCreateIdempotency');
export function regionalCreateIdempotencyEnabled(orgId: string): boolean {
  const override = cfgJson<Record<string, { regionalCreateIdempotency?: boolean }>>(K.ORG_OVERRIDES)?.[orgId]?.regionalCreateIdempotency;
  return typeof override === 'boolean' ? override : cfgBool('flags.regional_create_idempotency');
}
ORG_BOOL_FIELDS.add('globalCreateIdempotency');
ORG_OVERRIDE_PATCH_FIELDS.add('globalCreateIdempotency');
export function globalCreateIdempotencyEnabled(orgId: string): boolean {
  const override = cfgJson<Record<string, { globalCreateIdempotency?: boolean }>>(K.ORG_OVERRIDES)?.[orgId]?.globalCreateIdempotency;
  return typeof override === 'boolean' ? override : cfgBool('flags.global_create_idempotency');
}
ORG_BOOL_FIELDS.add('webhookCreateIdempotency');
ORG_OVERRIDE_PATCH_FIELDS.add('webhookCreateIdempotency');
export function webhookCreateIdempotencyEnabled(orgId: string): boolean {
  const override = cfgJson<Record<string, { webhookCreateIdempotency?: boolean }>>(K.ORG_OVERRIDES)?.[orgId]?.webhookCreateIdempotency;
  return typeof override === 'boolean' ? override : cfgBool('flags.webhook_create_idempotency');
}

/** The flag volumesFollowPlacementEnabled reads (REGISTRY 'flags.volumes_follow_placement'). */
const VOLUMES_FOLLOW_PLACEMENT = 'flags.volumes_follow_placement';
// volumesFollowPlacement: one org's region-less volumes are made where its region-less sandboxes land, and its
// calls about a volume another region holds are forwarded there: a boolean, patchable from the Admin UI.
ORG_BOOL_FIELDS.add('volumesFollowPlacement');
ORG_OVERRIDE_PATCH_FIELDS.add('volumesFollowPlacement');

/**
 * Do this org's volumes follow its sandboxes' placement (vol/defaultRegion.ts, crossRegionProxy.ts
 * volumeRegionRouter)? Its explicit volumesFollowPlacement override, else flags.volumes_follow_placement
 * (default off). Never throws: a broken map reads as the flag.
 */
export function volumesFollowPlacementEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { volumesFollowPlacement?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.volumesFollowPlacement; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(VOLUMES_FOLLOW_PLACEMENT); } catch { return false; }
}

/** The flag mcpHostedLeanDefaultEnabled reads (REGISTRY 'flags.mcp_hosted_lean_default'). */
const MCP_HOSTED_LEAN_DEFAULT = 'flags.mcp_hosted_lean_default';
// mcpHostedLeanDefault: one org's hosted MCP requests without ?toolsets= register only the sandbox, volumes and
// runners toolsets (mcpHttp.ts): a boolean, patchable from the Admin UI (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('mcpHostedLeanDefault');
ORG_OVERRIDE_PATCH_FIELDS.add('mcpHostedLeanDefault');

/**
 * Does a hosted MCP request from this org that names no ?toolsets= get the lean default (mcpHttp.ts)?
 * Its explicit mcpHostedLeanDefault override, else flags.mcp_hosted_lean_default (default off).
 * Never throws: a broken map reads as the flag.
 */
export function mcpHostedLeanDefaultEnabled(orgId: string | null | undefined): boolean {
  let override: unknown;
  if (orgId) {
    try { override = (cfgJson<Record<string, { mcpHostedLeanDefault?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.mcpHostedLeanDefault; }
    catch { override = undefined; }
  }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(MCP_HOSTED_LEAN_DEFAULT); } catch { return false; }
}

/** The flag agentProfilesEnabled reads (REGISTRY 'flags.agent_profiles'). */
export const AGENT_PROFILES = 'flags.agent_profiles';
// agentProfiles: agent profiles (agentProfiles/) for one org: a boolean, patchable from the Admin UI
// (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('agentProfiles');
ORG_OVERRIDE_PATCH_FIELDS.add('agentProfiles');

/**
 * Agent profiles for an org: its explicit agentProfiles override, else flags.agent_profiles (default off).
 * No admin bypass, like ptxpEnabled. Every surface of the feature asks this one question.
 * Never throws: a broken map reads as the flag.
 */
export function agentProfilesEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { agentProfiles?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.agentProfiles; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(AGENT_PROFILES); } catch { return false; }
}

/** The flag chatgptSignInEnabled reads (REGISTRY 'flags.chatgpt_sign_in'). */
const CHATGPT_SIGN_IN = 'flags.chatgpt_sign_in';
// chatgptSignIn: one org's agent profiles may connect a ChatGPT plan (agentProfiles/chatgpt/): a boolean,
// patchable from the Admin UI (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('chatgptSignIn');
ORG_OVERRIDE_PATCH_FIELDS.add('chatgptSignIn');

/**
 * May this org's agent profiles use a ChatGPT plan? Its explicit chatgptSignIn override, else
 * flags.chatgpt_sign_in (default off). Also off for an org without agent profiles (agentProfilesEnabled).
 * Never throws: a broken map reads as the flag.
 */
export function chatgptSignInEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !agentProfilesEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { chatgptSignIn?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.chatgptSignIn; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(CHATGPT_SIGN_IN); } catch { return false; }
}

/** The flag imageCreatesFollowPlacementEnabled reads (REGISTRY 'flags.image_creates_follow_placement'). */
const IMAGE_CREATES_FOLLOW_PLACEMENT = 'flags.image_creates_follow_placement';
// imageCreatesFollowPlacement: one org's region-less image creates are made where its region-less sandboxes land
// (imageCreateRegion.ts): a boolean, patchable from the Admin UI (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('imageCreatesFollowPlacement');
ORG_OVERRIDE_PATCH_FIELDS.add('imageCreatesFollowPlacement');

/**
 * Does a sandbox create from an image that names no region follow this org's placement (imageCreateRegion.ts)?
 * Its explicit imageCreatesFollowPlacement override, else flags.image_creates_follow_placement (default off).
 * Never throws: a broken map reads as the flag.
 */
export function imageCreatesFollowPlacementEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { imageCreatesFollowPlacement?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.imageCreatesFollowPlacement; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(IMAGE_CREATES_FOLLOW_PLACEMENT); } catch { return false; }
}

/** The flag guestSrsoMicrocodeEnabled reads (REGISTRY 'flags.guest_srso_microcode'). */
const GUEST_SRSO_MICROCODE = 'flags.guest_srso_microcode';
// guestSrsoMicrocode: one org's plain sandboxes cold-boot (and its templates are captured) without the guest
// kernel's SRSO Safe RET: a boolean, patchable from the Admin UI (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('guestSrsoMicrocode');
ORG_OVERRIDE_PATCH_FIELDS.add('guestSrsoMicrocode');

/**
 * Does a cold boot or template capture owned by this org ask for the microcode-only SRSO mitigation in its guest
 * (host-agent guest_srso.go)? Its explicit guestSrsoMicrocode override, else flags.guest_srso_microcode (default
 * off); a platform template (no org) follows the flag alone. The caller excludes browsers (hostCommandPolicy.ts
 * withGuestSrso): this answers for the owner, not for the image. Never throws: a broken map reads as the flag.
 */
export function guestSrsoMicrocodeEnabled(orgId: string | null | undefined): boolean {
  let override: unknown;
  try { override = orgId ? (cfgJson<Record<string, { guestSrsoMicrocode?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.guestSrsoMicrocode : undefined; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(GUEST_SRSO_MICROCODE); } catch { return false; }
}

/**
 * Volumes are available exactly when this control plane has object storage
 * (PT_S3_*): every volume is a chain of commits in the bucket. Without it every
 * /v1/volumes* route, the sandbox volume routes and the `volumes` field on
 * sandbox create answer 503 with VOLUMES_UNAVAILABLE_MESSAGE.
 */
export function volumesAvailable(): boolean {
  return s3Cfg() !== null;
}

export const VOLUMES_UNAVAILABLE_MESSAGE = 'volumes need object storage: set PT_S3_BUCKET, PT_S3_ENDPOINT, PT_S3_ACCESS_KEY and PT_S3_SECRET_KEY on the control plane';

/**
 * Volumes for one org: object storage (volumesAvailable) AND no explicit
 * opt-out. limits.org_overrides[orgId].volV1 = false switches one org off (its
 * volume routes answer 404); any other value, `true` included, changes nothing.
 * Every per-org volume gate below starts here.
 */
export function orgVolumesEnabled(orgId: string): boolean {
  if (!volumesAvailable()) return false;
  try { return (cfgJson<Record<string, { volV1?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.volV1 !== false; }
  catch { return true; }
}

/**
 * Root volumes (create option root_volume): volumes for the org AND (the
 * org's rootVolume override, else flags.vol_root_volume_enabled).
 */
export function rootVolumeEnabled(orgId: string): boolean {
  if (!orgVolumesEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { rootVolume?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.rootVolume; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return retiredBool(K.VOL_ROOT_VOLUME, false);
}

/** vol.gc.platform_sweep (retired: a stored row only), read live; anything else is off. */
export function platformSweepMode(): PlatformSweepMode {
  const v = retiredString(K.VOL_PLATFORM_SWEEP, 'off');
  return (PLATFORM_SWEEP_MODES as readonly string[]).includes(v) ? v as PlatformSweepMode : 'off';
}

/** vol.root_seed_policy (retired: a stored row only), read live; anything else is eager. */
export function rootSeedPolicy(): RootSeedPolicy {
  const v = retiredString(K.VOL_ROOT_SEED_POLICY, 'eager');
  return v === 'lazy' ? 'lazy' : 'eager';
}

/**
 * Exclusive mounts (a create's volumes entry with exclusive: true, the PTXP v2
 * work volume): volumes for the org AND (the org's exclusiveMounts
 * override, else flags.vol_exclusive_mounts_enabled).
 */
export function exclusiveMountsEnabled(orgId: string): boolean {
  if (!orgVolumesEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { exclusiveMounts?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.exclusiveMounts; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return retiredBool(K.VOL_EXCLUSIVE_MOUNTS, false);
}

/** An org's boolean override of a volume flag: true/false, else the flag. */
function volOrgFlag(orgId: string, field: string, flag: () => boolean): boolean {
  if (!orgVolumesEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]?.[field]; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return flag();
}

ORG_BOOL_FIELDS.add('volEarlyCleanCommit');
ORG_OVERRIDE_PATCH_FIELDS.add('volEarlyCleanCommit');

/** Permit API checkpoints to confirm an already saved guest before the next save slot. */
export function volEarlyCleanCommitEnabled(orgId: string): boolean {
  return volOrgFlag(orgId, 'volEarlyCleanCommit', () => false);
}

/**
 * ptxp-v2 P1, the index off the save path (vol/mounts.ts policy.asyncIndex):
 * volumes for the org AND (the org's volAsyncIndex override, else
 * flags.vol_async_index_enabled, else `fallback`).
 */
export function volAsyncIndexEnabled(orgId: string, fallback = false): boolean {
  return volOrgFlag(orgId, 'volAsyncIndex', () => retiredBool(K.VOL_ASYNC_INDEX, fallback));
}

/**
 * The bounded RPO (vol/mounts.ts policy.rpo*, the heartbeat's volSave,
 * root_disk.unsaved_age_s), on for every org with volumes. The org's volRpo
 * = false is the incident switch. The limits are vol/policy.ts rpoPolicy.
 */
export function volRpoEnabled(orgId: string): boolean {
  return volOrgFlag(orgId, 'volRpo', () => retiredBool(K.VOL_RPO, true));
}

/**
 * Volume prewarm (vol/prewarm.ts): volumes for the org AND (the org's
 * volPrewarm override, else flags.vol_prewarm_enabled).
 */
/**
 * Scratch disks (create option scratch_gb, PTXP v2 P1): root volumes for the
 * org AND (the org's scratchDisk override, else flags.scratch_disk_enabled).
 */
export function scratchDiskEnabled(orgId: string): boolean {
  if (!rootVolumeEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { scratchDisk?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.scratchDisk; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.SCRATCH_DISK);
}

/**
 * Does /exec wait for this org's sandboxes that are on their way to running?
 * The org's own execWaitComingUp (true/false), else flags.exec_wait_coming_up
 * (default off). Never throws.
 */
export function execWaitComingUpEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { execWaitComingUp?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.execWaitComingUp; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.EXEC_WAIT_COMING_UP);
}

/**
 * Does a sandbox of this org that comes up prime the reads its first exec makes
 * (api/sandboxes.ts armExecRoutePrime)? The org's own execRoutePrime (true/false),
 * else flags.exec_route_prime (default off). Never throws.
 */
export function execRoutePrimeEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { execRoutePrime?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.execRoutePrime; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.EXEC_ROUTE_PRIME); } catch { return false; }
}

/**
 * Could any org have execRoutePrime on (the flag, or one org's override)? Lets
 * a host completion skip arming a prime at all while nobody has it. Never throws.
 */
export function execRoutePrimeAnyOrg(): boolean {
  try { if (cfgBool(K.EXEC_ROUTE_PRIME)) return true; } catch { /* fall through to the overrides */ }
  try {
    const o = cfgJson<Record<string, { execRoutePrime?: unknown }>>(K.ORG_OVERRIDES) || {};
    for (const v of Object.values(o)) if (v?.execRoutePrime === true) return true;
  } catch { /* none */ }
  return false;
}

/**
 * Do this org's restores skip the shell MAC stamp for a native agent? The
 * org's own restoreFastNet (true/false), else flags.restore_fast_net (default
 * off). Never throws.
 */
export function restoreFastNetEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreFastNet?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreFastNet; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESTORE_FAST_NET); } catch { return false; }
}

/**
 * The CPUs this org's restores may use above their vCPUs until their memory
 * prefault is done (host-agent restore_cpu_headroom.go): 0 when off. The org's
 * own restoreCpuHeadroom (true/false), else flags.restore_cpu_headroom (default
 * off); the amount is flags.restore_cpu_headroom_cpus (1-4, default 2). Never throws.
 */
export function restoreCpuHeadroomFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreCpuHeadroom?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreCpuHeadroom; }
  catch { override = undefined; }
  let on = override === true;
  if (override !== true && override !== false) {
    try { on = cfgBool(K.RESTORE_CPU_HEADROOM); } catch { on = false; }
  }
  if (!on) return 0;
  let n = 2;
  try { n = cfgNumber(K.RESTORE_CPU_HEADROOM_CPUS); } catch { /* the default */ }
  return Number.isInteger(n) ? Math.min(4, Math.max(1, n)) : 2;
}

/** The restore_clone payload's cpuHeadroom for this org's create: absent while it is off, so every
 *  other restore's payload is what it was. */
export function restoreCpuHeadroomPayload(orgId: string | null | undefined): { cpuHeadroom?: number } {
  const n = restoreCpuHeadroomFor(orgId);
  return n > 0 ? { cpuHeadroom: n } : {};
}

/**
 * Do this org's restored guests get exec priority (host-agent exec_priority.go):
 * for their first seconds, the RPCs relayed to them raise their scope's
 * cpu.weight while they run? The org's own restoreExecPriority (true/false),
 * else flags.restore_exec_priority (default off). Never throws.
 */
export function restoreExecPriorityEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreExecPriority?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreExecPriority; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESTORE_EXEC_PRIORITY); } catch { return false; }
}

/** The restore_clone payload's execPriority for this org's create: absent while it is off, so every
 *  other restore's payload is what it was. */
export function restoreExecPriorityPayload(orgId: string | null | undefined): { execPriority?: true } {
  return restoreExecPriorityEnabled(orgId) ? { execPriority: true } : {};
}

/**
 * Do this org's restores have their snapshot's holes served by the kernel instead of Cloud Hypervisor's fault
 * handler (host-agent holes_native.go, CH patch 0013)? The org's own restoreHolesNative (true/false), else
 * flags.restore_holes_native (default off). Never throws.
 */
export function restoreHolesNativeEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreHolesNative?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreHolesNative; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESTORE_HOLES_NATIVE); } catch { return false; }
}

/** The restore_clone payload's holesNative for this org's create: absent while it is off, so every
 *  other restore's payload is what it was. */
export function restoreHolesNativePayload(orgId: string | null | undefined): { holesNative?: true } {
  return restoreHolesNativeEnabled(orgId) ? { holesNative: true } : {};
}

/**
 * Do this org's restored guests start their upkeep (/tmp migration, baseline) a second after the restore,
 * past the create's first command (host-agent guest_chores.go)? The org's own restoreDeferGuestChores
 * (true/false), else flags.restore_defer_guest_chores (default off). Never throws.
 */
export function restoreDeferGuestChoresEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreDeferGuestChores?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreDeferGuestChores; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESTORE_DEFER_GUEST_CHORES); } catch { return false; }
}

/** The restore_clone payload's deferChores for this org's create: absent while it is off, so every
 *  other restore's payload is what it was. */
export function restoreDeferGuestChoresPayload(orgId: string | null | undefined): { deferChores?: true } {
  return restoreDeferGuestChoresEnabled(orgId) ? { deferChores: true } : {};
}

/**
 * Are this org's restored guests reseeded, moved without a link bounce and given their env and identity in one
 * restore_init (host-agent restore_one_trip.go)? The org's own restoreOneTrip (true/false), else
 * flags.restore_one_trip (default off). Never throws.
 */
export function restoreOneTripEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { restoreOneTrip?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.restoreOneTrip; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESTORE_ONE_TRIP); } catch { return false; }
}

/** The restore_clone payload's oneTrip for this org's create: absent while it is off, so every other restore's
 *  payload is what it was. */
export function restoreOneTripPayload(orgId: string | null | undefined): { oneTrip?: true } {
  return restoreOneTripEnabled(orgId) ? { oneTrip: true } : {};
}

/** The restore_clone payload's hotRefine (flags.template_hot_refine): how many restores of an image with a wake-up
 *  list also record their misses into it, per image per host. Absent while 0 (off) or the read fails, so every
 *  other restore's payload is what it was. Never throws. */
export function templateHotRefinePayload(): { hotRefine?: number } {
  let n = 0;
  try { n = cfgNumber(K.TEMPLATE_HOT_REFINE); } catch { return {}; }
  return Number.isInteger(n) && n > 0 && n <= 8 ? { hotRefine: n } : {};
}

/** limits.org_overrides[org].sandboxBurstVcpus's range. 8 is also the host-agent's own ceiling
 *  (cpu_burst.go burstMaxVcpus): a cap a host would cut is never asked for. */
export const SANDBOX_BURST_VCPUS_MIN = 2;
export const SANDBOX_BURST_VCPUS_MAX = 8;

/**
 * One org's burst vCPUs: limits.org_overrides[org].sandboxBurstVcpus, or 0 (off: unset, out of range, or a
 * config read that fails). There is no global switch: it is a per-org grant. With N, a create of fewer than N
 * vCPUs that restores a stateful capture restores one taken at N vCPUs (seedBaker.ts burstSnapshotName) when
 * its host has it: the guest has N vCPUs, while the sandbox row, placement, the org's pool and billing count
 * the cpu it asked for, and the host weighs its VM as that cpu and caps it at N (host-agent cpu_burst.go).
 * Never throws.
 */
export function sandboxBurstVcpusFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  try {
    return burstVcpusOf((cfgJson<Record<string, { sandboxBurstVcpus?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxBurstVcpus);
  } catch { return 0; }
}

/** A stored sandboxBurstVcpus as a grant: the number when in range, else 0 (off). */
function burstVcpusOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= SANDBOX_BURST_VCPUS_MIN && v <= SANDBOX_BURST_VCPUS_MAX ? v : 0;
}

/** limits.org_overrides[org].sandboxBurstRamMb's range, in whole MiB. */
export const SANDBOX_BURST_RAM_MB_MIN = 2048;
export const SANDBOX_BURST_RAM_MB_MAX = 16384;

/**
 * One org's burst RAM: limits.org_overrides[org].sandboxBurstRamMb, or 0 (off: unset, out of range, or a config
 * read that fails). There is no global switch: it is a per-org grant. With M, a create of less than M MiB that is
 * not part of a create storm (sandboxBurstStormed) and restores its template's stateful capture taken at M on its
 * host (seedBaker.ts burstRamMbForCreate, burstSnapshotConfigs) gets a guest of M MiB: it is placed on its host,
 * admitted to the org's pool and counted in both at M (sandboxes.burst_ram_mb, scheduler.ts GUEST_RAM_SQL), while its
 * row's ram_mb and its bill keep the RAM it asked for. A create that would cold-boot, and a disk copy of a burst
 * sandbox (api/sandboxes.ts diskCopyRam), keep the RAM they asked for: a cold boot's kernel initialises all of its
 * RAM. Never throws.
 */
export function sandboxBurstRamMbFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  try {
    return burstRamMbOf((cfgJson<Record<string, { sandboxBurstRamMb?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxBurstRamMb);
  } catch { return 0; }
}

/** A stored sandboxBurstRamMb as a grant: the number when in range, else 0 (off). */
function burstRamMbOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= SANDBOX_BURST_RAM_MB_MIN && v <= SANDBOX_BURST_RAM_MB_MAX ? v : 0;
}

// sandboxBurstRamDefaultTemplateOnly: a boolean, patchable (the org-overrides PATCH).
ORG_BOOL_FIELDS.add('sandboxBurstRamDefaultTemplateOnly');

/**
 * Is one org's burst RAM (sandboxBurstRamMbFor) for the creates of its default template only:
 * limits.org_overrides[org].sandboxBurstRamDefaultTemplateOnly === true. Its default template is the one its
 * defaultTemplate names (orgDefaultTemplate): a global template of that name or its own (seedBaker.ts
 * isOrgDefaultTemplate); with no defaultTemplate, no template gets burst RAM. Every other create of the org (its own
 * templates, its inline image templates) keeps the RAM it asked for, and the seed baker takes no capture at the
 * burst RAM of those templates. Its burst vCPUs (sandboxBurstVcpus) are unchanged. Prod us-east 2026-12-17: an org
 * granted 16384 MiB and 8 vCPUs for a build bench on its default template had its image creates restored at 16 GiB
 * too, and their create to first exec went from 240 to 297 ms. Unset or false: every template the grant covers, as
 * before. Never throws.
 */
export function sandboxBurstRamDefaultTemplateOnly(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  try {
    return (cfgJson<Record<string, { sandboxBurstRamDefaultTemplateOnly?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxBurstRamDefaultTemplateOnly === true;
  } catch { return false; }
}

/** The guest RAM a create of `ramMb` MiB gets under a burst RAM grant of `m` MiB: m when it is above ramMb, for a
 *  microVM without GPUs; 0 (no burst: the guest has ramMb) otherwise. */
export function burstRamOf(m: number, ramMb: number, gpus: number | null | undefined, runtime: string | null | undefined = 'microvm'): number {
  return m > ramMb && (runtime ?? 'microvm') === 'microvm' && !((gpus ?? 0) > 0) ? m : 0;
}

/**
 * Is a create that arrived with `inFlight` creates of its org under way in this process (createStorm.ts storm:
 * requests in flight or arrivals in the last 2 s, itself included) part of a create storm, so that it gets no burst
 * vCPUs: limits.sandbox_burst_storm_creates (default 8) or more. From this process's memory only, never the
 * database. Never throws.
 */
export function sandboxBurstStormed(inFlight: number): boolean {
  let k = 8;
  try { k = cfgNumber(K.SANDBOX_BURST_STORM_CREATES); } catch { /* the default */ }
  return inFlight >= (Number.isInteger(k) && k >= 2 ? k : 8);
}

/**
 * What a cold boot of one org's sandbox of `cpu` vCPUs asks the host for (host-agent cpu_burst.go
 * coldBurstFloor): `cpuMax`, its burst grant, when that is above cpu, for a microVM without GPUs; nothing
 * otherwise. Sent on every cold boot the control plane makes of the sandbox: its create, a restore's cold
 * fallback, a resize's restart and a failed cold boot's retry. An agent without it boots cpu vCPUs. Never throws.
 */
export function sandboxBurstColdPayload(orgId: string | null | undefined, cpu: number, gpus: number | null | undefined, runtime: string | null | undefined = 'microvm'): { cpuMax?: number } {
  return burstColdPayloadOf(sandboxBurstVcpusFor(orgId), cpu, gpus, runtime);
}

/** A cold boot's burst ask for a grant of `n` vCPUs, sandbox or browser (sandboxBurstColdPayload's rule): `cpuMax`
 *  n when it is above cpu, for a microVM without GPUs; nothing otherwise. */
export function burstColdPayloadOf(n: number, cpu: number, gpus: number | null | undefined, runtime: string | null | undefined = 'microvm'): { cpuMax?: number } {
  return n > cpu && (runtime ?? 'microvm') === 'microvm' && !((gpus ?? 0) > 0) ? { cpuMax: n } : {};
}

/** limits.org_overrides[org].browserBurstVcpus's least value: above a browser's own 2 vCPUs (browsers/image.ts
 *  DEFAULT_BROWSER_VCPU). Its most is SANDBOX_BURST_VCPUS_MAX, the host-agent's ceiling. */
export const BROWSER_BURST_VCPUS_MIN = 3;

/**
 * One org's browser burst vCPUs: limits.org_overrides[org].browserBurstVcpus, or 0 (off: unset, out of range,
 * or a config read that fails). A per-org grant, separate from sandboxBurstVcpus: with N, a browser that
 * restores its platform template's capture (headless or headful, at the org's browser size) restores the same
 * template's capture taken at N vCPUs (seedBaker.ts browserBurstSnapshotConfigs) when its host has it. The
 * guest has N vCPUs; the browser's sandbox row, placement, warm pool, the org's pool and billing keep the
 * browser's size (2 vCPU), and the host weighs its VM as that size and caps it at N (host-agent cpu_burst.go).
 * Never throws.
 */
export function browserBurstVcpusFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  try {
    return browserBurstVcpusOf((cfgJson<Record<string, { browserBurstVcpus?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.browserBurstVcpus);
  } catch { return 0; }
}

/** A stored browserBurstVcpus as a grant: the number when in range, else 0 (off). */
function browserBurstVcpusOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= BROWSER_BURST_VCPUS_MIN && v <= SANDBOX_BURST_VCPUS_MAX ? v : 0;
}

/**
 * Every org with browser burst vCPUs, with its browser size (browserVcpuFor): what the seed baker captures a
 * burst image of, the org's size's platform browser templates (seedBaker.ts browserBurstSnapshotConfigs).
 * Never throws.
 */
export function browserBurstOrgs(): Array<{ orgId: string; vcpus: number; browserVcpu: 2 | 4 }> {
  let all: Record<string, { browserBurstVcpus?: unknown } | null> = {};
  try { all = cfgJson<Record<string, { browserBurstVcpus?: unknown } | null>>(K.ORG_OVERRIDES) || {}; } catch { return []; }
  const out: Array<{ orgId: string; vcpus: number; browserVcpu: 2 | 4 }> = [];
  for (const [orgId, entry] of Object.entries(all)) {
    const vcpus = browserBurstVcpusOf(entry?.browserBurstVcpus);
    if (vcpus > 0) out.push({ orgId, vcpus, browserVcpu: browserVcpuFor(orgId) });
  }
  return out;
}

/**
 * Every org with burst vCPUs or burst RAM (0 for the one it lacks), with its default template's name
 * (orgDefaultTemplate; null when unset), and ramDefaultOnly when its burst RAM is for that template only
 * (sandboxBurstRamDefaultTemplateOnly): what the seed baker captures a burst image of (seedBaker.ts
 * burstSnapshotConfigs). Never throws.
 */
export function sandboxBurstOrgs(): Array<{ orgId: string; vcpus: number; ramMb: number; defaultTemplate: string | null; ramDefaultOnly?: true }> {
  let all: Record<string, { sandboxBurstVcpus?: unknown; sandboxBurstRamMb?: unknown; sandboxBurstRamDefaultTemplateOnly?: unknown } | null> = {};
  try { all = cfgJson<Record<string, { sandboxBurstVcpus?: unknown; sandboxBurstRamMb?: unknown; sandboxBurstRamDefaultTemplateOnly?: unknown } | null>>(K.ORG_OVERRIDES) || {}; } catch { return []; }
  const out: Array<{ orgId: string; vcpus: number; ramMb: number; defaultTemplate: string | null; ramDefaultOnly?: true }> = [];
  for (const [orgId, entry] of Object.entries(all)) {
    const vcpus = burstVcpusOf(entry?.sandboxBurstVcpus);
    const ramMb = burstRamMbOf(entry?.sandboxBurstRamMb);
    if (vcpus > 0 || ramMb > 0) {
      out.push({ orgId, vcpus, ramMb, defaultTemplate: orgDefaultTemplate(orgId),
        ...(ramMb > 0 && entry?.sandboxBurstRamDefaultTemplateOnly === true ? { ramDefaultOnly: true as const } : {}) });
    }
  }
  return out;
}

/**
 * Should a capture of this org's template be densified on the host? The org's
 * own templateDensify (true/false), else flags.template_densify (default off).
 * A platform template (no org) follows the flag. Never throws.
 */
export function templateDensifyEnabled(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { templateDensify?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.templateDensify; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  try { return cfgBool(K.TEMPLATE_DENSIFY); } catch { return false; }
}

/**
 * Should a capture of this org's template be compacted on the host, holes kept
 * and never densified? The org's own templateCompact (true/false), else
 * flags.template_compact (default off). A platform template (no org) follows
 * the flag. A capture that templateDensifyEnabled densifies is not asked for
 * this too (seedBaker templateSnapshotPayload). Never throws.
 */
export function templateCompactEnabled(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { templateCompact?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.templateCompact; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  try { return cfgBool(K.TEMPLATE_COMPACT); } catch { return false; }
}

/**
 * The command a template's builder runs to warm its guest page cache before the capture
 * (templates.page_cache_warm, keyed by template id), or null: no id, an unlisted one, or the key unreadable.
 * Never throws.
 */
export function templatePageCacheWarmCmd(templateId: string | null | undefined): string | null {
  if (!templateId) return null;
  let cmd: unknown;
  try { cmd = (cfgJson<Record<string, unknown>>(K.TEMPLATE_PAGE_CACHE_WARM) || {})?.[templateId]; }
  catch { return null; }
  return typeof cmd === 'string' && cmd.trim() ? cmd : null;
}

/**
 * Should a capture of this org's template have its memory image's all-zero page
 * runs punched to holes on the host (host-agent template_zero_holes.go)? The
 * org's own templateZeroHoles (true/false), else flags.template_zero_holes
 * (default off). A platform template (no org) follows the flag. Independent of
 * densify and compact, which rewrite the rootfs. Never throws.
 */
export function templateZeroHolesEnabled(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { templateZeroHoles?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.templateZeroHoles; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  try { return cfgBool(K.TEMPLATE_ZERO_HOLES); } catch { return false; }
}

/** Is a platform browser template captured with its CDP proxy prestarted (image.ts PROXY_PRESTART)?
 *  flags.browser_proxy_prestart, default off. Never throws. */
export function browserProxyPrestartEnabled(): boolean {
  try { return cfgBool(K.BROWSER_PROXY_PRESTART); } catch { return false; }
}

/**
 * Should the capture of a platform browser template (keepsPageCache in
 * seedBaker) be densified on the host? flags.browser_template_densify, default
 * off. Browser templates have no org, so templateDensifyEnabled reaches them
 * only through the platform-wide flags.template_densify, which would densify
 * every org's captures too. Never throws.
 */
export function browserTemplateDensifyEnabled(): boolean {
  try { return cfgBool(K.BROWSER_TEMPLATE_DENSIFY); } catch { return false; }
}

/**
 * The burst-spread pick (scheduler.ts reserveSpread) for an org's creates: its
 * explicit `schedBurstSpread` override, else flags.sched_burst_spread (default
 * off), else, for a create that arrived while another of its org was in flight
 * (`inBurst`, scheduler.ts noteCreateArrival), flags.sched_burst_spread_adaptive
 * (default off). `true`
 * enables one org while the flags are off; `false` disables one org while they
 * are on. Read once per create (api/sandboxes.ts). Never throws.
 */
export function schedBurstSpreadEnabled(orgId: string | null | undefined, inBurst = false): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { schedBurstSpread?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.schedBurstSpread; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { if (cfgBool(K.SCHED_BURST_SPREAD)) return true; } catch { /* unreadable: off */ }
  if (!inBurst) return false;
  try { return cfgBool(K.SCHED_BURST_SPREAD_ADAPTIVE); } catch { return false; }
}

/**
 * Fewer sequential database round trips on an org's create, clone and fork (see
 * flags.spawn_fewer_round_trips): its explicit `spawnFewerRoundTrips` override,
 * else the flag (default off). `true` enables one org while the flag is off;
 * `false` disables one org while it is on. Never throws.
 */
export function spawnFewerRoundTripsEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { spawnFewerRoundTrips?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.spawnFewerRoundTrips; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.SPAWN_FEWER_ROUND_TRIPS); } catch { return false; }
}

/**
 * One read for an API key whose cache entry expired (flags.api_key_auth_one_read, default off): the
 * explicit `apiKeyAuthOneRead` override of the key's org when the caller knows it (auth.ts remembers
 * it from the key's last read in this process), else the flag. Unlike the other per-org resolvers an
 * unknown org reads the flag rather than off: the org is what the read is about to return. Never throws.
 */
export function apiKeyAuthOneReadEnabled(orgId: string | null | undefined): boolean {
  if (orgId) {
    let override: unknown;
    try { override = (cfgJson<Record<string, { apiKeyAuthOneRead?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.apiKeyAuthOneRead; }
    catch { override = undefined; }
    if (override === true) return true;
    if (override === false) return false;
  }
  try { return cfgBool(K.API_KEY_AUTH_ONE_READ); } catch { return false; }
}

/**
 * Whether an org's burst reservations may apply set-wise (flags.create_reserve_setwise, scheduler.ts
 * reservationSetwise): only an org whose creates batch at all (createGateBatchEnabled), then its own
 * `createReserveSetwise` override (true/false), else the flag (default off). Never throws.
 */
export function createReserveSetwiseEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !createGateBatchEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { createReserveSetwise?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.createReserveSetwise; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.CREATE_RESERVE_SETWISE); } catch { return false; }
}

/**
 * Do this org's creates batch their pre-transaction gates (flags.create_gate_batch, gateBatch.ts)? The
 * org's own `createGateBatch` override (true/false), else the flag (default off). Never throws.
 */
export function createGateBatchEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { createGateBatch?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.createGateBatch; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.CREATE_GATE_BATCH); } catch { return false; }
}

/**
 * Do this org's pool claims that arrive together share one transaction (flags.sandbox_pool_batch_claim,
 * sandboxPool.ts)? The org's own `sandboxPoolBatchClaim` override (true/false), else the flag (default off).
 * Never throws.
 */
export function sandboxPoolBatchClaimEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { sandboxPoolBatchClaim?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxPoolBatchClaim; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.SANDBOX_POOL_BATCH_CLAIM); } catch { return false; }
}

/**
 * Do this org's sandbox files requests read the sandbox row from the exec row cache, with the row and host
 * address read as the request arrives (flags.files_fast_path)? The org's own `filesFastPath` override
 * (true/false), else the flag (default off). Never throws.
 */
export function filesFastPathEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { filesFastPath?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.filesFastPath; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.FILES_FAST_PATH); } catch { return false; }
}

/**
 * Is this org's plain PUT /files of a new file written into the guest while it uploads
 * (flags.files_put_stream_new)? The org's own `filesPutStreamNew` override (true/false), else the flag
 * (default off). Never throws.
 */
export function filesPutStreamNewEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { filesPutStreamNew?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.filesPutStreamNew; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.FILES_PUT_STREAM_NEW); } catch { return false; }
}

// One org's GET /files answers gzip-encoded when the client takes it: a boolean, patchable per org.
ORG_BOOL_FIELDS.add('filesReadGzip');
ORG_OVERRIDE_PATCH_FIELDS.add('filesReadGzip');
/**
 * Is this org's GET /v1/sandboxes/:id/files sent gzip-encoded to a client that takes gzip
 * (flags.files_read_gzip)? The org's own `filesReadGzip` override (true/false), else the flag
 * (default off). Never throws.
 */
export function filesReadGzipEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { filesReadGzip?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.filesReadGzip; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.FILES_READ_GZIP); } catch { return false; }
}

// One org's API-key POST /:id/resume is served by /start's handler: a boolean, patchable per org.
ORG_BOOL_FIELDS.add('resumeViaStart');
ORG_OVERRIDE_PATCH_FIELDS.add('resumeViaStart');
/**
 * Is this org's API-key POST /v1/sandboxes/:id/resume served by /start's handler (flags.resume_via_start,
 * api/sandboxes.ts)? The org's own `resumeViaStart` override (true/false), else the flag (default off). Never throws.
 */
export function resumeViaStartEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { resumeViaStart?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.resumeViaStart; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.RESUME_VIA_START); } catch { return false; }
}

/**
 * Does a host's report of this org's delete give the room back set-wise per host (hosts.capacity_giveback_setwise,
 * scheduler.ts foldCapacityGivebacks)? Only an org that batches its create gates (createGateBatchEnabled), then its own
 * `capacityGivebackSetwise` override (true/false), else the flag (default off). Never throws.
 */
export function capacityGivebackSetwiseEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !createGateBatchEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { capacityGivebackSetwise?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.capacityGivebackSetwise; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.CAPACITY_GIVEBACK_SETWISE); } catch { return false; }
}

/**
 * Do this org's deletes, and their hosts' reports, hold at most a quarter of a process's request pool each (flags.delete_pool_share,
 * deletePoolShare.ts)? Only an org that batches its create gates (createGateBatchEnabled), then its own
 * `deletePoolShare` override (true/false), else the flag (default off). Never throws.
 */
export function deletePoolShareEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !createGateBatchEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { deletePoolShare?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.deletePoolShare; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.DELETE_POOL_SHARE); } catch { return false; }
}

/**
 * Does a boot of this org reported to another control-plane process complete there in one round trip, waking the
 * serving process at that commit (hosts.complete_cross_process)? Only an org that batches its create gates
 * (createGateBatchEnabled) and whose completions may be pipelined (completePipelinedEnabled), then its own
 * `completeCrossProcess` override (true/false), else the flag (default off). Never throws.
 */
export function completeCrossProcessEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !createGateBatchEnabled(orgId) || !completePipelinedEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { completeCrossProcess?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.completeCrossProcess; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.COMPLETE_CROSS_PROCESS); } catch { return false; }
}

/**
 * Does a host's running report of this org's create, restore or start commit in one round trip
 * (hosts.complete_pipelined, api/hosts.ts completeRunningInOneTrip)? The org's own `completePipelined`
 * override (true/false), else the flag (default off). Never throws.
 */
export function completePipelinedEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { completePipelined?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.completePipelined; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.COMPLETE_PIPELINED); } catch { return false; }
}

/**
 * Does this org's DELETE /v1/sandboxes/:id answer before its billing settlement finishes
 * (flags.delete_settle_after_answer)? The org's own `deleteSettleAfterAnswer` override (true/false),
 * else the flag (default off). Never throws.
 */
export function deleteSettleAfterAnswerEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { deleteSettleAfterAnswer?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.deleteSettleAfterAnswer; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.DELETE_SETTLE_AFTER_ANSWER); } catch { return false; }
}

/**
 * Does a host's done report of this org's user snapshot commit in one round trip
 * (hosts.complete_pipelined_snapshot, api/hosts.ts completeSnapshotInOneTrip)? The org's own
 * `completePipelinedSnapshot` override (true/false), else the flag (default off). Never throws.
 */
ORG_BOOL_FIELDS.add('completePipelinedSnapshot');
ORG_OVERRIDE_PATCH_FIELDS.add('completePipelinedSnapshot');
export function completePipelinedSnapshotEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { completePipelinedSnapshot?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.completePipelinedSnapshot; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.COMPLETE_PIPELINED_SNAPSHOT); } catch { return false; }
}

/**
 * Does a host's running report of this org's clone or create from a snapshot commit in one round trip
 * (hosts.complete_pipelined_clone, api/sandboxes.ts restoreSnapshotAsNewSandbox)? Only with
 * completePipelinedEnabled as well (the one-trip statement checks that one on the row). The org's own
 * `completePipelinedClone` override (true/false), else the flag (default off). Never throws.
 */
export function completePipelinedCloneEnabled(orgId: string | null | undefined): boolean {
  if (!orgId || !completePipelinedEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { completePipelinedClone?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.completePipelinedClone; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.COMPLETE_PIPELINED_CLONE); } catch { return false; }
}

// completePipelinedStop: a host's report that one org's /stop or /pause stopped its sandbox commits in two round
// trips (true/false for one org), patchable through PATCH /internal/admin/org-overrides/:orgId.
ORG_BOOL_FIELDS.add('completePipelinedStop');
ORG_OVERRIDE_PATCH_FIELDS.add('completePipelinedStop');
/**
 * Does a host's report that this org's /stop or /pause stopped its sandbox commit in two round trips
 * (hosts.complete_pipelined_stop, api/hosts.ts completeStopInTwoTrips)? The org's own `completePipelinedStop`
 * override (true/false), else the flag (default off). Never throws.
 */
export function completePipelinedStopEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { completePipelinedStop?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.completePipelinedStop; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.COMPLETE_PIPELINED_STOP); } catch { return false; }
}

/**
 * hosts.complete_pipelined as data for a statement: the flag, and the orgs whose override turns it on or off.
 * The one-trip completion applies them to the sandbox row's org, so a setting changed after the boot was
 * noted is honoured by the statement too. Never throws.
 */
export function completePipelinedOrgs(): { all: boolean; on: string[]; off: string[] } {
  let all = false;
  try { all = cfgBool(K.COMPLETE_PIPELINED); } catch { all = false; }
  const on: string[] = [], off: string[] = [];
  try {
    const o = cfgJson<Record<string, { completePipelined?: unknown }>>(K.ORG_OVERRIDES) || {};
    for (const [org, v] of Object.entries(o)) {
      if (v?.completePipelined === true) on.push(org);
      else if (v?.completePipelined === false) off.push(org);
    }
  } catch { /* none */ }
  return { all, on, off };
}

/**
 * PTXP (the Platinum Experience) for an org: its explicit `ptxp` override, else
 * flags.ptxp_enabled (default off). `true` enables one org while the flag is
 * off; `false` disables one org while it is on. No admin bypass: an org that
 * is not enabled sees no PTXP anywhere. Read by the PTXP-only API routes (which
 * answer 404, never 403), GET /v1/auth/me features.ptxpEnabled (what the web
 * pages, the installer/releases routes and both CLIs check), and nothing else.
 */
export function ptxpEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { ptxp?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.ptxp; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.PTXP);
}

/**
 * Does this org's create burst wait for spawn slots with burst room? Its own
 * spawnBurstQueue (true/false), else flags.spawn_burst_queue (default off).
 * Never throws.
 */
export function orgSpawnBurstQueue(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { spawnBurstQueue?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.spawnBurstQueue; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.SPAWN_BURST_QUEUE);
}

/**
 * The `cell` runtime and Workers for an org: its explicit `cell` override, else
 * flags.cell_runtime_enabled (default off). `true` enables one org while the
 * flag is off; `false` disables one org while it is on. No admin bypass, like
 * the create refusal this replaces. celld is not safe for hostile multi-tenant
 * use (runtimes.ts), so every surface asks this one question: create, /v1/workers,
 * worker storage, GET /v1/runtimes, the template list and the dashboard.
 *
 * Off stops new cells and hides Workers. It does not stop a cell that is already
 * running, and nothing in an org's Worker folder is deleted.
 */
export function cellRuntimeEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { cell?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.cell; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.CELL_RUNTIME);
}

/**
 * Long commands over one /exec for an org (sandboxes.ts streamExec): its explicit
 * `execLongStream` override, else flags.exec_long_stream (default off). `true`
 * enables one org while the flag is off; `false` disables one org while it is
 * on. Off, a timeout_ms over MAX_EXEC_TIMEOUT_MS is clamped to it exactly as it
 * always was; on, such a call streams and its command gets up to 290 s. A call
 * at or under MAX_EXEC_TIMEOUT_MS is the same either way.
 */
export function execLongStreamEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { execLongStream?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.execLongStream; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return cfgBool(K.EXEC_LONG_STREAM);
}

/**
 * cellRuntimeEnabled as a set of orgs, for a query that must not page through
 * rows it would then skip: `only` the orgs it is on for (the flag off), or every
 * org `except` the ones it is off for (the flag on). Same overrides, same flag.
 */
export function cellRuntimeOrgs(): { only: string[] } | { except: string[] } {
  let overrides: unknown;
  try { overrides = cfgJson<Record<string, { cell?: unknown }>>(K.ORG_OVERRIDES); }
  catch { overrides = undefined; }
  const entries = overrides && typeof overrides === 'object' && !Array.isArray(overrides)
    ? Object.entries(overrides as Record<string, { cell?: unknown } | null>) : [];
  const ids = (v: boolean) => entries.filter(([, o]) => o?.cell === v).map(([id]) => id);
  return cfgBool(K.CELL_RUNTIME) ? { except: ids(false) } : { only: ids(true) };
}

/** A scratch disk's size bounds, GiB (docs/internal/ptxp-v2.md §3). */
export const SCRATCH_MIN_GB = 1;
export const SCRATCH_MAX_GB = 400;
/** A stopped sandbox's scratch disk is kept on its host this long, then evicted. */
export const SCRATCH_KEEP_STOPPED_MS = 7 * 86_400_000;

/**
 * Volume caches (/v1/caches, volcache/service.ts) for an org: the bytes its
 * entries may hold together (each entry counted at its file bytes when saved),
 * from limits.org_overrides[orgId].cacheMaxGiB. Absent, 0 or anything but a
 * positive number is off, and every /v1/caches route answers 404 for the org.
 * Experimental, so no tier carries it: an org is granted it alone.
 */
export function volumeCacheMaxBytes(orgId: string | null | undefined): number {
  if (!orgId || !orgVolumesEnabled(orgId)) return 0;
  let v: unknown;
  try { v = (cfgJson<Record<string, { cacheMaxGiB?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.cacheMaxGiB; }
  catch { v = undefined; }
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v * 1024 ** 3) : 0;
}

export function volPrewarmEnabled(orgId: string): boolean {
  if (!orgVolumesEnabled(orgId)) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { volPrewarm?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.volPrewarm; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  return retiredBool(K.VOL_PREWARM, false);
}

/**
 * Who gets a new template pre-assembled on every host at publish
 * (templatePrewarm.ts prewarmFreshTemplates): `all` is
 * flags.template_publish_prewarm, `on` / `off` are the orgs whose
 * limits.org_overrides[orgId].templatePublishPrewarm is true / false. A global
 * template (no org) follows the flag alone. Read per call, so it retunes live.
 */
export function templatePublishPrewarmScope(): { all: boolean; on: string[]; off: string[] } {
  const on: string[] = [];
  const off: string[] = [];
  let overrides: Record<string, { templatePublishPrewarm?: unknown }> = {};
  try { overrides = cfgJson<Record<string, { templatePublishPrewarm?: unknown }>>(K.ORG_OVERRIDES) || {}; }
  catch { overrides = {}; }
  for (const [orgId, o] of Object.entries(overrides)) {
    if (o?.templatePublishPrewarm === true) on.push(orgId);
    else if (o?.templatePublishPrewarm === false) off.push(orgId);
  }
  return { all: cfgBool(K.TEMPLATE_PUBLISH_PREWARM), on, off };
}

/**
 * An org's volume limits. volMaxCount and volMaxStoredGiB are null when
 * unlimited. volMaxStoredGiB is the org's stored-bytes budget across all its
 * volumes, history, tags and pending uploads included.
 */
type VolLimits = {
  volMaxCount: number | null; volMaxGiB: number; volCommitsPerMinute: number;
  volMaxMountsPerSandbox: number; volMaxStoredGiB: number | null;
  /** The folder-mount cap in bytes (sub_path), at most volMaxGiB: volSubPathMaxGiB, else SUBDIR_MAX_BYTES. */
  volSubPathMaxBytes: number;
  /** The size class (GiB) a new volume is made at: volMaxGiB, at most VOL_NEW_MAX_GIB, and grown from there up to volMaxGiB (at most VOL_GROW_MAX_GIB); a class past VOL_GROW_MAX_GIB (an override) is made at its size. */
  volNewGiB: number;
};
type VolDefaults = { volMaxCount: number; volMaxGiB: number; volCommitsPerMinute: number; volMaxMountsPerSandbox: number; volMaxStoredGiB?: number; volSubPathMaxGiB?: number };

/**
 * Code defaults per tier. A tier not listed here falls back to `free`. 0 is
 * unlimited for volMaxCount and volMaxStoredGiB. A tier without
 * volMaxStoredGiB stores at most volMaxCount x volMaxGiB x vol.stored_bytes_factor.
 *
 * volMaxGiB is the ceiling a volume grows to, not the size it is made at: a
 * volume is made at volNewGiB and moves up a size class when a writable mount
 * finds it half full (vol/grow.ts growTarget). Free keeps a fixed 10 GiB and
 * 3 volumes. Every other tier has no volume count and the largest class as
 * its ceiling; its stored budget is what the tier derived before that, with
 * the default factor of 4, so what an org may store is unchanged:
 *   t1:                     10 volumes x  50 GiB x 4 =  2000 GiB
 *   t2, t3, t4, t5, pro, enterprise: 25 x 100 GiB x 4 = 10000 GiB
 *   ultra: 51200 GiB, as it was.
 * Count is metadata (a row and a few objects while idle), so it is uncapped;
 * what an org can actually consume is bounded by stored bytes and mounts.
 */
const VOL_TIER_DEFAULTS: Record<string, VolDefaults> = {
  free:       { volMaxCount: 3, volMaxGiB: 10,   volCommitsPerMinute: 30,  volMaxMountsPerSandbox: 8 },
  t1:         { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 120, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 2000 },
  t2:         { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  t3:         { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  t4:         { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  t5:         { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  pro:        { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  enterprise: { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 10000 },
  ultra:      { volMaxCount: 0, volMaxGiB: 1024, volCommitsPerMinute: 600, volMaxMountsPerSandbox: 8, volMaxStoredGiB: 51200 },
};
/**
 * The size classes an empty image exists for. volMaxGiB always resolves to one
 * of them, and a volume grows through them up to VOL_GROW_MAX_GIB (vol/grow.ts).
 * An empty image stores only its ext4 metadata, so a bigger class stores no
 * more bytes when forked or held. Building the 1024 GiB one stores 537 of its
 * 1,048,576 blocks, but its scratch file briefly takes about 18 GiB on the
 * gateway host (mke2fs zero-ranges the inode tables under lazy_itable_init=0).
 * What a bigger class does cost is per mount, on its host: a dirty bitmap per
 * write epoch and the write sequence and image map in memory. That is why a
 * volume is made small and grows, rather than made at its ceiling. A class
 * holds one inode per 16 KiB (pt-volfs mkfs), so 16M at 250, 32M at 500 and
 * 64M at 1024 against 6.5M at 100; a grown filesystem (resize2fs) keeps that
 * ratio. A save indexes the whole tree in one walk held to the host's walk
 * budget (volimg walkcap.go, about 8M paths of 136 bytes at its floor), so a
 * tree past that stops saving whatever its class.
 *
 * The tiers stop at 1024 (VOL_GROW_MAX_GIB). The classes past it are reached
 * only by an org override (volSizeClass): a volume of the org is then made at
 * that class, never grown into it, and its empty image is built on its first
 * create, not ahead (VOL_EAGER_EMPTY_MAX_GIB). Past 40 TiB pt-volfs mkfs
 * allocates in clusters (bigalloc) so the filesystem keeps at most 2^18
 * groups: an empty 1 PiB or 10 PiB image is a few hundred 1 MiB blocks of
 * metadata, not a block every 2 GiB of its size.
 */
export const VOL_SIZE_CLASSES_GIB = [10, 50, 100, 250, 500, 1024, 16384, 40960, 131072, 1048576, 10485760] as const;
/** The largest per-volume size an org override may name. */
export const VOL_MAX_SIZE_CLASS_GIB = VOL_SIZE_CLASSES_GIB[VOL_SIZE_CLASSES_GIB.length - 1];
/**
 * The largest class a volume grows into on demand, and the largest a tier
 * resolves to. An ext4 made at 100 GiB or less stretches to here online; past
 * about 64 TiB its inode count overflows, and below that the resize writes
 * the metadata of every new group, so the larger classes are made at their
 * size instead.
 */
export const VOL_GROW_MAX_GIB = 1024;
/** The largest size class every store gets its empty image for ahead of a create. */
export const VOL_EAGER_EMPTY_MAX_GIB = 100;
/**
 * The largest size a new volume is made at: every paid tier made its volumes
 * at 100 GiB (t1 at 50) before they could grow, so a new volume costs a host
 * what it did then, and a session on a new volume can still write as much as
 * it could. Smaller would cost less per mount but cap the first session at
 * the smaller class: a mount cannot grow while it runs.
 */
const VOL_NEW_MAX_GIB = 100;

/**
 * The size class a volMaxGiB resolves to. Up to VOL_GROW_MAX_GIB it is
 * rounded up, as it always was. Past it only an org's own override reaches a
 * larger class, and it takes the largest class it covers: a tier value past
 * 1024 still resolves to 1024. (patchOrgOverride refuses a value past 1024
 * that is not a class, so a stored override names its class exactly.)
 */
function volSizeClass(gib: number, override: boolean): number {
  const up = VOL_SIZE_CLASSES_GIB.find((c) => c >= gib && c <= VOL_GROW_MAX_GIB);
  if (up !== undefined) return up;
  if (!override) return VOL_GROW_MAX_GIB;
  return [...VOL_SIZE_CLASSES_GIB].reverse().find((c) => c <= gib) ?? VOL_GROW_MAX_GIB;
}
/** Volume limit fields an org override may carry. */
export const VOL_LIMIT_FIELDS = ['volMaxCount', 'volMaxGiB', 'volCommitsPerMinute', 'volMaxMountsPerSandbox', 'volMaxStoredGiB', 'volSubPathMaxGiB'] as const;

const GIB_BYTES = 1024 ** 3;

/**
 * A volume may store at most this many times its size cap in object storage,
 * retained history, tags and pending uploads counted (the bill's measure).
 * Past it, file-API writes and upload plans answer quota_exceeded (limit
 * "stored_bytes"); a mount commit is never refused. Per org: volMaxStoredGiB.
 */
export const STORED_BYTES_FACTOR = 4;
/** One bounded, exact-volume incident recovery grant per org; absent means the normal budget. */
export const VOL_STORED_BUDGET_MAX = 10 * 1024 * GIB_BYTES;
type VolStoredBudgetGrant = { volumeId: string; bytes: number };
/**
 * Whether the stored-bytes budgets count an org's commits stored behind the ack by what they really uploaded, once the
 * writing host reports it (vol/fastack.ts settledSql), instead of every changed block whole until the next daily sweep.
 * The org's volSettleUploads grant only (limits.org_overrides), off without it. Read when a commit lands. Billing is
 * the same either way.
 */
export function volSettleUploadsEnabled(orgId: string): boolean {
  return volOrgFlag(orgId, 'volSettleUploads', () => false);
}

export function volStoredBudgetError(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'must be {volumeId, bytes}';
  const o = value as Record<string, unknown>;
  if (Object.keys(o).length !== 2 || typeof o.volumeId !== 'string' || !VOLUME_ID_RE.test(o.volumeId)) return 'must name one immutable volumeId and bytes, with no other fields';
  if (typeof o.bytes !== 'number' || !Number.isSafeInteger(o.bytes) || o.bytes < GIB_BYTES || o.bytes > VOL_STORED_BUDGET_MAX) return `bytes must be an integer from ${GIB_BYTES} to ${VOL_STORED_BUDGET_MAX}`;
  return null;
}
/** No database read on a file write: the existing runtime-config refresh distributes the grant. */
export function volumeStoredBudgetGrant(orgId: string, volumeId: string): number | null {
  const value = cfgJson<Record<string, { volStoredBudget?: VolStoredBudgetGrant }>>(K.ORG_OVERRIDES)?.[orgId]?.volStoredBudget;
  return value && !volStoredBudgetError(value) && value.volumeId === volumeId ? value.bytes : null;
}
export const volStoredBytesFactor = (): number => Math.max(1, retiredNumber(K.VOL_STORED_BYTES_FACTOR, STORED_BYTES_FACTOR));
/** Folder cap for a sub_path mount's folder through the file API. Per org: volSubPathMaxGiB. */
export const SUBDIR_MAX_BYTES = 10 * GIB_BYTES;

function resolveVolLimits(tierName: string, explicit: Record<string, unknown>): VolLimits {
  const tier = tierBundle(tierName);
  const def = VOL_TIER_DEFAULTS[tierName] ?? VOL_TIER_DEFAULTS.free!;
  const num = (v: unknown, zeroOk: boolean): number | undefined => {
    if (v === undefined || v === null || v === '' || typeof v === 'boolean') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && (zeroOk ? n >= 0 : n > 0) ? n : undefined;
  };
  const pick = (k: keyof VolDefaults, zeroOk = false): number | undefined =>
    num(explicit[k], zeroOk) ?? num(tier[k], zeroOk) ?? def[k];
  const gib = pick('volMaxGiB')!;
  const sizeClass = volSizeClass(gib, num(explicit.volMaxGiB, false) !== undefined);
  const count = Math.floor(pick('volMaxCount', true)!);
  let stored = pick('volMaxStoredGiB', true);
  if (stored === undefined) {
    // Derived budget. An uncapped count derives from the tier's own count, so
    // lifting the count never lifts storage with it. Nor does a size class
    // past VOL_GROW_MAX_GIB: a 10 PiB volume is sparse, so its size says
    // nothing about what the org may store, and an override that reaches it
    // must name volMaxStoredGiB to store more than it could at 1024 GiB.
    const n = count > 0 ? count : (def.volMaxCount > 0 ? def.volMaxCount : VOL_TIER_DEFAULTS.free!.volMaxCount);
    stored = n * Math.min(sizeClass, VOL_GROW_MAX_GIB) * volStoredBytesFactor();
  }
  return {
    volMaxCount: count > 0 ? count : null,
    volMaxGiB: sizeClass,
    // Made small and grown, up to VOL_GROW_MAX_GIB; a class past that (an
    // override) is made at its size.
    volNewGiB: sizeClass > VOL_GROW_MAX_GIB ? sizeClass : Math.min(sizeClass, VOL_NEW_MAX_GIB),
    volCommitsPerMinute: Math.floor(pick('volCommitsPerMinute')!),
    // PRIVATE mounts (disks) per sandbox; node-share mounts never count. 8 is
    // MAX_PRIVATE_MOUNTS_PER_SANDBOX in vol/mounts.ts (not imported: mounts.ts
    // imports this file).
    volMaxMountsPerSandbox: Math.min(8, Math.floor(pick('volMaxMountsPerSandbox')!)),
    volMaxStoredGiB: stored > 0 ? Math.floor(stored) : null,
    // A folder can never hold more than its volume, so a cap above the size
    // class would only promise what no write can reach.
    volSubPathMaxBytes: Math.min(sizeClass * GIB_BYTES, Math.floor(
      (num(explicit.volSubPathMaxGiB, false) ?? num(tier.volSubPathMaxGiB, false) ?? 0) * GIB_BYTES
      || retiredNumber(K.VOL_SUBDIR_MAX_BYTES, SUBDIR_MAX_BYTES) || SUBDIR_MAX_BYTES)),
  };
}

/**
 * Volume limits for an org: explicit per-org override, then the org's tier
 * bundle in limits.tiers, then the code default for that tier, then free.
 * volMaxGiB resolves to a size class (volSizeClass), because an empty image
 * exists only for those. Never throws.
 */
export function volLimits(orgId: string): VolLimits {
  let o: any;
  try { o = resolveOrgEntry(orgId); } catch { o = undefined; }
  const tierName = typeof o?.tier === 'string' ? o.tier : 'free';
  return resolveVolLimits(tierName, o && typeof o === 'object' ? o : {});
}

/**
 * The write ops per second one org may send to each shared-volume metadata
 * service (metad orgfair.go): limits.org_overrides[org].sfsWriteOpsPerSec, a
 * whole number; 0 = the service's own default (SFS_ORG_WRITE_OPS). Sent with
 * every metering pass, so clearing the override restores the default there.
 */
export function sfsOrgWriteOps(orgId: string): number {
  let o: any;
  try { o = resolveOrgEntry(orgId); } catch { o = undefined; }
  const v = o?.sfsWriteOpsPerSec;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0;
}

/** volLimits plus what produced it: the tier, the tier's limits alone, and the org's own override fields. */
export function volLimitsDetail(orgId: string): { tier: string; effective: VolLimits; tierDefaults: VolLimits; override: Partial<Record<typeof VOL_LIMIT_FIELDS[number], number>> } {
  let o: any;
  try { o = resolveOrgEntry(orgId); } catch { o = undefined; }
  const tierName = typeof o?.tier === 'string' ? o.tier : 'free';
  const override: Partial<Record<typeof VOL_LIMIT_FIELDS[number], number>> = {};
  for (const f of VOL_LIMIT_FIELDS) if (typeof o?.[f] === 'number') override[f] = o[f];
  return { tier: tierName, effective: volLimits(orgId), tierDefaults: resolveVolLimits(tierName, {}), override };
}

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

/** The DEDICATED host pools (src/hostPools.ts) this org may place into:
 *  limits.org_overrides[orgId].pools, e.g. {"pools":["fast"]}.
 *
 *  Same opt-in posture as regions. A dedicated pool exists to be reserved for
 *  the caller it was bought for (the CI runners on the fast hosts); if any
 *  org could name it, the first customer to guess "fast" would take the
 *  capacity the pool exists to keep free. Absent or malformed = no grant. */
export function grantedPoolsFrom(map: unknown, orgId: string | null | undefined): string[] {
  if (!orgId || !map || typeof map !== 'object') return [];
  const r = (map as any)?.[orgId]?.pools;
  return Array.isArray(r) ? r.filter((x: unknown): x is string => typeof x === 'string' && !!x).map((x) => x.toLowerCase()) : [];
}

export function orgGrantedPools(orgId: string | null | undefined): string[] {
  try { return grantedPoolsFrom(cfgJson<unknown>(K.ORG_OVERRIDES), orgId); }
  catch { return []; }
}

/** The dedicated pool this org's creates go to when they name no pool:
 *  limits.org_overrides[orgId].defaultPool, e.g. {"pools":["fast"],"defaultPool":"fast"}.
 *
 *  Only a pool the org is also granted (pools) counts: a default is a placement
 *  preference, never a way past the grant. 'general', absent or not granted = none,
 *  and the create goes to the general fleet as before. A create placed by its org's
 *  default falls back to the general fleet when the pool has no room (pool_fallback
 *  'any'), so a full pool never refuses a create its caller did not aim at it. */
export function defaultPoolFrom(map: unknown, orgId: string | null | undefined): string | null {
  if (!orgId || !map || typeof map !== 'object') return null;
  const r = (map as any)?.[orgId]?.defaultPool;
  if (typeof r !== 'string' || !r) return null;
  const pool = r.toLowerCase();
  if (pool === 'general') return null;
  return grantedPoolsFrom(map, orgId).includes(pool) ? pool : null;
}

export function orgDefaultPool(orgId: string | null | undefined): string | null {
  try { return defaultPoolFrom(cfgJson<unknown>(K.ORG_OVERRIDES), orgId); }
  catch { return null; }
}

/** The private inference models (inferenceModels.ts, `private: true`) this org
 *  may list and call: limits.org_overrides[orgId].inferenceModels, e.g.
 *  {"inferenceModels":["qwen3.8-27b","whisper-large-v3"]}.
 *
 *  Same opt-in posture as pools: a private model is served for the orgs it was
 *  set up for, and a grant nobody wrote is no grant. Absent or malformed = none. */
export function grantedInferenceModelsFrom(map: unknown, orgId: string | null | undefined): string[] {
  if (!orgId || !map || typeof map !== 'object') return [];
  const r = (map as any)?.[orgId]?.inferenceModels;
  return Array.isArray(r) ? r.filter((x: unknown): x is string => typeof x === 'string' && !!x) : [];
}

function orgGrantedInferenceModels(orgId: string | null | undefined): string[] {
  try { return grantedInferenceModelsFrom(cfgJson<unknown>(K.ORG_OVERRIDES), orgId); }
  catch { return []; }
}

/** A public model is every org's (namedInferenceAllowed still applies); a private one needs the grant. */
export function orgMayUseInferenceModel(orgId: string | null | undefined, model: { id: string; private?: boolean }): boolean {
  return !model.private || orgGrantedInferenceModels(orgId).includes(model.id);
}

/** True when this org may ask for `pool`. No pool and 'general' need no grant. */
export function orgMayUsePool(orgId: string | null | undefined, pool: string | null | undefined): boolean {
  if (!pool || pool === 'general') return true;
  return orgGrantedPools(orgId).includes(pool);
}

// Per-org live-app quota. Explicit override number wins, else the tier's, else
// the global default. Same resolution shape as orgLimits(); never throws.
export function orgMaxApps(orgId: string): number {
  const def = cfgNumber(K.ORG_MAX_APPS);
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; apps?: number } | undefined;
    if (!o) return def;
    // Only a number is a cap: `true` is the grant (appsEnabled), not a cap of 1.
    const explicit = typeof o.apps === 'number' ? o.apps : NaN;
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
    const fromTier = Number(tierBundle(o.tier).apps ?? NaN);
    if (Number.isFinite(fromTier) && fromTier >= 0) return fromTier;
    return def;
  } catch { return def; }
}

// Live runner VMs (runners/controller.ts) one org may have at once. Explicit
// override wins, else the tier's, else `def` (runners/vm.ts ORG_MAX_RUNNERS:
// config.ts sits under everything, so the default is passed in). 0 is a real
// value: no runners for this org. Never throws.
/**
 * The most one org's own disk limits may be (orgDiskLimits): far past what one
 * host's NVMe does, so a typo cannot hand out an unbounded bucket.
 */
export const ORG_VM_DISK_MBPS_MAX = 5000;
export const ORG_VM_DISK_IOPS_MAX = 500_000;

/** One org's own guest disk limits, as a VM-booting host command carries them. */
export type OrgDiskLimits = { mbps?: number; iops?: number };

/**
 * One org's own disk limits in place of each host's PT_VM_DISK_MBPS /
 * PT_VM_DISK_IOPS (host-agent vm_disklimits.go): its vmDiskMBps (MB/s per
 * guest disk) and vmDiskIOPS (operations/s per guest disk) from
 * limits.org_overrides. Only the org's own entry counts, never its tier. A
 * value clamps to ORG_VM_DISK_*_MAX; 0, a fraction or a non-number is unset
 * (the host's own value for that field). undefined when the org sets neither,
 * so its commands are unchanged. Never throws.
 */
export function orgDiskLimits(orgId: string | null | undefined): OrgDiskLimits | undefined {
  if (!orgId) return undefined;
  try {
    const o = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId];
    if (!o || typeof o !== 'object') return undefined;
    const own = (k: string, max: number): number | undefined => {
      const v = o[k];
      return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? Math.min(v, max) : undefined;
    };
    const mbps = own('vmDiskMBps', ORG_VM_DISK_MBPS_MAX);
    const iops = own('vmDiskIOPS', ORG_VM_DISK_IOPS_MAX);
    if (mbps === undefined && iops === undefined) return undefined;
    return { ...(mbps !== undefined ? { mbps } : {}), ...(iops !== undefined ? { iops } : {}) };
  } catch { return undefined; }
}

/**
 * The bounds of one org's own guest NIC cap (orgNetMbps), Mb/s each way. The
 * floor keeps a typo from starving the org's sandboxes (a guest at a few Mb/s
 * cannot install a package); the ceiling is ten 1 Gb/s links, past any one
 * guest NIC on the fleet.
 */
export const ORG_VM_NET_MBPS_MIN = 100;
export const ORG_VM_NET_MBPS_MAX = 10_000;

/**
 * One org's own guest NIC cap in place of each host's PT_VM_NET_MBPS
 * (host-agent vm_disklimits.go, netLimits): its vmNetMbps, Mb/s each way
 * (guest RX and TX), from limits.org_overrides. Only the org's own entry
 * counts, never its tier. A whole number clamps into
 * ORG_VM_NET_MBPS_MIN..ORG_VM_NET_MBPS_MAX; 0, a fraction or a non-number is
 * unset (the host's own cap). undefined when the org sets none, so its
 * commands are unchanged. Never throws.
 *
 * The cap is per sandbox, so it is not a share of the host's link: on a host
 * without fair sharing every guest's bucket is its own, and N of this org's
 * sandboxes downloading at once may ask for N x vmNetMbps of one link (the
 * host's own traffic then shares what is left with them through TCP). It is
 * both directions' bucket, as the host's is. On a host with fair sharing
 * active (vm_fairshare.go) it can only lower a guest's bucket: the tc classes
 * there already let one guest use the whole guest budget.
 */
export function orgNetMbps(orgId: string | null | undefined): number | undefined {
  if (!orgId) return undefined;
  try {
    const v = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]?.vmNetMbps;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) return undefined;
    return Math.min(Math.max(v, ORG_VM_NET_MBPS_MIN), ORG_VM_NET_MBPS_MAX);
  } catch { return undefined; }
}

// anyOrgVmLimits' answer for the overrides map it last saw (the cached object
// is replaced on every config load, so identity is its version).
let vmLimitsSeen: { map: unknown; any: boolean } | undefined;

/**
 * Does any org have its own guest NIC cap or disk limits? Lets the enqueue path
 * skip looking up a sandbox's org while no org uses either setting (the
 * default). Never throws.
 */
export function anyOrgVmLimits(): boolean {
  let map: unknown;
  try { map = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES); } catch { return false; }
  if (vmLimitsSeen && vmLimitsSeen.map === map) return vmLimitsSeen.any;
  const any = !!map && typeof map === 'object'
    && Object.keys(map as Record<string, unknown>).some((org) => orgDiskLimits(org) !== undefined || orgNetMbps(org) !== undefined);
  vmLimitsSeen = { map, any };
  return any;
}

/** The largest per-org RAM overcommit factor (orgRamOvercommit). */
export const ORG_RAM_OVERCOMMIT_MAX = 2;

/**
 * One org's RAM overcommit factor F for its creates (scheduler.ts
 * ScheduleRequest.ramOvercommit): a host has room for its create while
 * ram_allocated_mb + ram_mb <= ram_total_mb x the host's RAM ratio x F. Its own
 * limits.org_overrides entry's ramOvercommit, never a tier's. 1 (no overcommit,
 * placement exactly as before) when the org sets none, when the value is not a
 * finite number in [1, ORG_RAM_OVERCOMMIT_MAX], and for every org while
 * flags.org_ram_overcommit is off. Only the room check reads it: the sandbox is
 * still booked at its full ram_mb. Never throws.
 */
export function orgRamOvercommit(orgId: string | null | undefined): number {
  if (!orgId) return 1;
  try {
    if (!cfgBool(K.ORG_RAM_OVERCOMMIT)) return 1;
    const v = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]?.ramOvercommit;
    return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= ORG_RAM_OVERCOMMIT_MAX ? v : 1;
  } catch { return 1; }
}

/** The longest hot pause any org may be granted (limits.org_overrides[org].hotPause). The host bounds it too. */
export const HOT_PAUSE_MAX_S = 60;

/**
 * One org's hot pause window in whole seconds (hotPause.ts): its own limits.org_overrides entry's hotPause,
 * never a tier's, at most HOT_PAUSE_MAX_S. 0 (a /pause stops as before) when the org has none, when the value
 * is not a whole number above 0, and for every org while flags.hot_pause is off (its default). Never throws.
 */
export function hotPauseSecondsFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  try {
    if (!cfgBool(K.HOT_PAUSE)) return 0;
    const v = (cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]?.hotPause;
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? Math.min(v, HOT_PAUSE_MAX_S) : 0;
  } catch { return 0; }
}
// The grant: PATCH /internal/admin/org-overrides/:orgId {"set":{"hotPause":30}}; {"unset":["hotPause"]} takes it back.
ORG_OVERRIDE_PATCH_FIELDS.add('hotPause');

// One org's user /stop pauses in place as its /pause does: a boolean, patchable per org.
ORG_BOOL_FIELDS.add('hotPauseStop');
ORG_OVERRIDE_PATCH_FIELDS.add('hotPauseStop');
/**
 * One org's hot pause window for a user POST /v1/sandboxes/:id/stop that keeps memory (hotPause.ts): its
 * hotPauseSecondsFor window when its own limits.org_overrides entry also has hotPauseStop true, else 0 (a /stop
 * stops as before). For an org whose client pauses with /stop: an SDK's stop() keeps memory by default, so to
 * that client a stop IS its pause. Never a tier's and no flag of its own: flags.hot_pause and the org's
 * hotPause grant gate it as they gate /pause. Never throws.
 */
export function hotPauseStopSecondsFor(orgId: string | null | undefined): number {
  if (!orgId) return 0;
  try {
    if ((cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES) || {})?.[orgId]?.hotPauseStop !== true) return 0;
  } catch { return 0; }
  return hotPauseSecondsFor(orgId);
}
// PATCH /internal/admin/org-overrides/:orgId {"set":{"hotPauseStop":true}}; {"unset":["hotPauseStop"]} takes it back.

// One org's resume of a hot-paused box takes /start's fast path: a boolean, patchable per org.
ORG_BOOL_FIELDS.add('hotResumeFast');
ORG_OVERRIDE_PATCH_FIELDS.add('hotResumeFast');
/**
 * Does a client's resume of this org's hot-paused box take /start's fast path, without booking its host again
 * (flags.hot_resume_fast, api/sandboxes.ts)? The org's own `hotResumeFast` override (true/false), else the flag
 * (default off). Only a box that is hot-paused (hotPause.ts) is ever affected. Never throws.
 */
export function hotResumeFastEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { hotResumeFast?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.hotResumeFast; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.HOT_RESUME_FAST); } catch { return false; }
}

// One org's user snapshots are warm-captured, and creates from them restore the image: a boolean, patchable per org.
ORG_BOOL_FIELDS.add('snapshotWarmCapture');
ORG_OVERRIDE_PATCH_FIELDS.add('snapshotWarmCapture');
/**
 * Is a user snapshot of this org warm-captured, and does a create from it restore that image (flags.snapshot_warm_capture,
 * host-agent snapshot_warm.go)? The org's own `snapshotWarmCapture` override (true/false), else the flag (default off).
 * `orgId` is always the SNAPSHOT's org (its sandbox's), never the caller's: the snapshot command carries it as
 * warmCapture, and every sandbox.clone of the snapshot as warmRestore. Never throws.
 */
export function snapshotWarmCaptureEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  let override: unknown;
  try { override = (cfgJson<Record<string, { snapshotWarmCapture?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.snapshotWarmCapture; }
  catch { override = undefined; }
  if (override === true) return true;
  if (override === false) return false;
  try { return cfgBool(K.SNAPSHOT_WARM_CAPTURE); } catch { return false; }
}

/**
 * Could any org's snapshot be warm-captured (the flag, or one org's snapshotWarmCapture override)? The heartbeat
 * answer's snapshotWarmCaptureAny: while it is true a host keeps its warm builder's pool address out of allocIP's
 * hands, which every capture and every warm restore needs. It says nothing about which org: each command carries its
 * snapshot's org's own answer. Never throws.
 */
export function snapshotWarmCaptureAnyOrg(): boolean {
  try { if (cfgBool(K.SNAPSHOT_WARM_CAPTURE)) return true; } catch { /* fall through to the overrides */ }
  try {
    const o = cfgJson<Record<string, { snapshotWarmCapture?: unknown }>>(K.ORG_OVERRIDES) || {};
    for (const v of Object.values(o)) if (v?.snapshotWarmCapture === true) return true;
  } catch { /* none */ }
  return false;
}
// PATCH /internal/admin/org-overrides/:orgId {"set":{"snapshotWarmCapture":true}}; {"unset":["snapshotWarmCapture"]} takes it back.

export function orgMaxRunners(orgId: string, def: number): number {
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; maxRunners?: unknown } | undefined;
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
    if (ok(o?.maxRunners)) return o.maxRunners;
    const fromTier = tierBundle(o?.tier).maxRunners;
    return ok(fromTier) ? fromTier : def;
  } catch { return def; }
}

/**
 * API runner VMs (metadata runner=api): how many one org may have live at
 * once, and the most vCPUs one may have. The org's apiRunnerMax /
 * apiRunnerMaxCpu, else its tier's, else runners.api_max_concurrent /
 * runners.api_max_vcpu. 0 live runners is a real value. Never throws.
 */
export function apiRunnerCaps(orgId: string): { maxConcurrent: number; maxVcpu: number } {
  const def = { maxConcurrent: cfgNumber(K.RUNNERS_API_MAX_CONCURRENT), maxVcpu: cfgNumber(K.RUNNERS_API_MAX_VCPU) };
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; apiRunnerMax?: unknown; apiRunnerMaxCpu?: unknown } | undefined;
    const tier = tierBundle(o?.tier) as { apiRunnerMax?: unknown; apiRunnerMaxCpu?: unknown };
    const int = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
    const pick = (a: unknown, b: unknown, d: number, min: number) => (int(a, min) ? a : int(b, min) ? b : d);
    return {
      maxConcurrent: pick(o?.apiRunnerMax, tier.apiRunnerMax, def.maxConcurrent, 0),
      maxVcpu: pick(o?.apiRunnerMaxCpu, tier.apiRunnerMaxCpu, def.maxVcpu, 1),
    };
  } catch { return def; }
}

/**
 * API runner VMs: free 2-vCPU runner minutes this org gets per calendar
 * month. The org's apiRunnerFreeMinutes, else its tier's, else
 * runners.api_free_minutes; 0 = none. Never throws.
 */
export function apiRunnerFreeMinutes(orgId: string): number {
  const def = cfgNumber(K.RUNNERS_API_FREE_MINUTES);
  try {
    const o = resolveOrgEntry(orgId) as { tier?: string; apiRunnerFreeMinutes?: unknown } | undefined;
    const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (ok(o?.apiRunnerFreeMinutes)) return o.apiRunnerFreeMinutes;
    const fromTier = (tierBundle(o?.tier) as { apiRunnerFreeMinutes?: unknown }).apiRunnerFreeMinutes;
    return ok(fromTier) ? fromTier : def;
  } catch { return def; }
}

/**
 * The most one org's own write bucket may be raised to (orgMutLimits), so a
 * typo cannot make an org unlimited: 50x the platform's 20/s and burst 60.
 */
export const ORG_MUT_RATE_MAX = 1000;
export const ORG_MUT_BURST_MAX = 10000;

/**
 * One org's write bucket (orgMutationLimit.ts): its own mutRatePerS / mutBurst
 * from limits.org_overrides, else the platform's numbers it is handed
 * (PT_ORG_MUT_RATE / PT_ORG_MUT_BURST). Only the org's own entry counts, never
 * its tier, and values clamp to ORG_MUT_*_MAX. A platform rate of 0 (the
 * limiter switched off) stays 0. An org with neither field is limited exactly
 * as before. Never throws.
 *
 * `bucket: 's3Mut'` reads the org's S3 object write bucket instead
 * (s3MutRatePerS / s3MutBurst, platform PT_ORG_S3_WRITE_RATE / _BURST:
 * writeLimit.ts orgS3WriteDecision), under the same rules and maxima.
 */
export function orgMutLimits(orgId: string, ratePerS: number, burst: number, bucket: 'mut' | 's3Mut' = 'mut'): { ratePerS: number; burst: number } {
  try {
    const o = resolveOrgEntry(orgId) as Record<string, unknown> | undefined;
    if (!o || typeof o !== 'object' || ratePerS <= 0) return { ratePerS, burst };
    const own = (k: string, max: number): number | undefined => {
      const v = o[k];
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : undefined;
    };
    return { ratePerS: own(`${bucket}RatePerS`, ORG_MUT_RATE_MAX) ?? ratePerS, burst: own(`${bucket}Burst`, ORG_MUT_BURST_MAX) ?? burst };
  } catch { return { ratePerS, burst }; }
}

/** One org's spawn request limits, as spawnThrottled hands them to spawnAdmit. */
export type OrgSpawnLimits = {
  orgRatePerS: number; orgBurst: number;
  ipRatePerS: number; ipBurst: number;
  /**
   * True when the org's per-IP limits are its own (an override or its tier set
   * one). Its IP bucket is then keyed by org as well. The plain per-IP bucket is
   * shared by every org behind that address, and rateCheck rewrites a bucket's
   * rate and burst on every call, so one org's raised limit on that shared key
   * would raise or lower it for its neighbours too.
   */
  ipOwnBucket: boolean;
};

/**
 * The spawn rate limits for one org: limits.org_overrides, then its tier, then
 * the platform defaults passed in (limits.spawn_org_* and PT_SPAWN_*).
 *
 * The platform defaults are tuned against abuse: an IP that creates many orgs,
 * or one org that floods creates. A known customer that creates 100 sandboxes
 * at once from one CI runner trips the per-IP burst of 20 and waits ~16 s in
 * 429 retries. Giving that org its own numbers fixes it without loosening
 * anyone else.
 *
 * A field counts only when it is a POSITIVE finite number. A stored 0 or a
 * garbage value inherits the next level, as orgPoolLimits does: a per-org 0
 * must not switch a limiter off. Values are clamped to the maximum of the
 * matching platform key, so a typo cannot make an org unlimited (the admin
 * PATCH refuses them outright). spawnIpRatePerS / spawnIpBurst are read from
 * the org's own override only; a tier's are ignored. Never throws.
 */
export function orgSpawnLimits(
  orgId: string,
  orgRatePerS: number, orgBurst: number, ipRatePerS: number, ipBurst: number,
): OrgSpawnLimits {
  const def: OrgSpawnLimits = { orgRatePerS, orgBurst, ipRatePerS, ipBurst, ipOwnBucket: false };
  try {
    const o = resolveOrgEntry(orgId) as Record<string, unknown> | undefined;
    if (!o || typeof o !== 'object') return def;
    const base = tierBundle(o.tier);
    const rateMax = REGISTRY[K.SPAWN_ORG_RATE_PER_S].max!;
    const burstMax = REGISTRY[K.SPAWN_ORG_BURST].max!;
    // The per-IP numbers come from the org's OWN override only, never its tier.
    // An org with its own IP numbers gets its own IP bucket, so a tier carrying
    // them would hand every org on it (t1 is $5 and a verified email away) a
    // separate per-IP bucket: one address with K such orgs would get K bursts,
    // which is the abuse the shared per-IP bucket exists to stop. The org-bucket
    // numbers may come from the tier: that bucket is the org's own either way.
    const own = (k: string, max: number, fromTier: boolean): number | undefined => {
      for (const v of fromTier ? [o[k], base[k]] : [o[k]]) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.min(v, max);
      }
      return undefined;
    };
    // A platform rate of 0 is an operator's "this limiter is off" (an incident
    // dial). An org's own numbers never switch it back on for that org alone.
    const ipOn = ipRatePerS > 0;
    const ipRate = ipOn ? own('spawnIpRatePerS', rateMax, false) : undefined;
    const ipBurstOwn = ipOn ? own('spawnIpBurst', burstMax, false) : undefined;
    return {
      orgRatePerS: orgRatePerS > 0 ? (own('spawnRatePerS', rateMax, true) ?? orgRatePerS) : 0,
      orgBurst: own('spawnBurst', burstMax, true) ?? orgBurst,
      ipRatePerS: ipRate ?? ipRatePerS,
      ipBurst: ipBurstOwn ?? ipBurst,
      ipOwnBucket: ipRate !== undefined || ipBurstOwn !== undefined,
    };
  } catch { return def; }
}

/** /exec's output cap for every org without its own (invmAgent.ts MAX_RPC_REPLY_BYTES). */
export const EXEC_OUTPUT_DEFAULT_MIB = 16;
/**
 * The smallest and largest execOutputMaxMiB. 256 MiB holds the largest read
 * measured: a 128 MiB base64-text file (178,956,972 bytes) through `base64 < f`
 * is 241,748,892 bytes of stdout, ~233.5 MiB once JSON-escaped.
 */
export const EXEC_OUTPUT_MIN_MIB = 17;
export const EXEC_OUTPUT_MAX_MIB = 256;

/**
 * The most one /exec of this org may return, in bytes: stdout and stderr
 * together, as the guest's JSON reply. The org's own execOutputMaxMiB from
 * limits.org_overrides, clamped to 17..256 MiB. Unset, at most 16, or not a
 * number: 16 MiB, the platform cap, and /exec runs exactly as before. Only the
 * org's own entry counts, never its tier. Never throws.
 */
export function orgExecOutputMaxBytes(orgId: string | null | undefined): number {
  const dflt = EXEC_OUTPUT_DEFAULT_MIB * 1024 * 1024;
  if (!orgId) return dflt;
  try {
    const v = (resolveOrgEntry(orgId) as Record<string, unknown> | undefined)?.execOutputMaxMiB;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= EXEC_OUTPUT_DEFAULT_MIB) return dflt;
    return Math.min(Math.max(Math.floor(v), EXEC_OUTPUT_MIN_MIB), EXEC_OUTPUT_MAX_MIB) * 1024 * 1024;
  } catch { return dflt; }
}

/**
 * The template name a create of this org that names no template (or names the
 * `pt-base` alias) looks up first, in place of the environment's default
 * (api/sandboxes.ts, defaultTemplate.ts resolveOrgDefaultTemplate): the org's
 * own limits.org_overrides entry's defaultTemplate. null (the default: every
 * create exactly as before) when the org sets none, or the value is not a
 * template name. Only the org's own entry counts: never a tier, and never a
 * "*" entry, which this map cannot hold (validateOrgOverrides takes org ids
 * only); the environment-wide default is PT_DEFAULT_TEMPLATE. Never throws.
 */
/**
 * Whether one org's inline-image templates (`inline-<spec hash>`, built for POST /v1/sandboxes with an `image`)
 * capture a warm memory image: capture='stateful', so the seed baker boots one builder, snapshots it, and creates
 * restore that image instead of cold-booting the disk (prod bench-lab 2026-12-07, ubuntu:24.04: create 718 ms cold,
 * 445 ms restored, medians of 5). It covers the org's default template too when that is an inline build. A create
 * that brings env or secrets still cold-boots (templates.ts inlineCreateMayRestore). A grant, off for every org that
 * was not given it: each distinct image's warm image is baked on every ready host in the org's pools and kept 7 days
 * after its last use. Never throws: a config read that fails is off.
 */
export function inlineStatefulEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  try {
    return (cfgJson<Record<string, { inlineStateful?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.inlineStateful === true;
  } catch { return false; }
}

export function orgDefaultTemplate(orgId: string | null | undefined): string | null {
  if (!orgId) return null;
  try {
    const v = (cfgJson<Record<string, { defaultTemplate?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.defaultTemplate;
    return typeof v === 'string' && ORG_DEFAULT_TEMPLATE_NAME.test(v) ? v : null;
  } catch { return null; }
}

// For the admin GET — every key with its effective value, default, and source.
// Internal keys are absent: they are owned by code, not operators. billing.mode
// is derived from the rows it projects, so its source is 'derived' and it has
// no override to reset.
export function effectiveConfig() {
  return Object.entries(REGISTRY).filter(([, def]) => !def.internal).map(([key, def]) => {
    const derived = key === K.BILLING_MODE;
    const effective = derived ? billingMode() : cache.has(key) ? cache.get(key) : def.default;
    // A secret's value and default never leave the server: only whether each is set.
    const secret: { secret?: true; set?: boolean; default_set?: boolean } = def.secret
      ? { secret: true, set: isSecretSet(effective), default_set: isSecretSet(def.default) } : {};
    return {
      key,
      category: def.category,
      type: def.type,
      description: def.description,
      default: def.secret ? null : def.default,
      value: def.secret ? null : effective,
      source: derived ? 'derived' : cache.has(key) ? 'db' : 'default',
      ...(def.min !== undefined ? { min: def.min } : {}),
      ...(def.max !== undefined ? { max: def.max } : {}),
      ...secret,
    };
  });
}

const isSecretSet = (v: unknown): boolean => typeof v === 'string' ? v.length > 0 : v != null;

/** Is this registry key a credential whose value must never leave the server? */
export function isSecretKey(key: string): boolean {
  return !!REGISTRY[key]?.secret;
}

/**
 * The shape an operator-facing response or audit row may carry for a key's
 * value: the value itself, or for a secret key `{ value: null, set }`.
 */
export function redactConfigValue(key: string, v: unknown): { value: unknown; set?: boolean } {
  return isSecretKey(key) ? { value: null, set: isSecretSet(v) } : { value: v };
}

/** May an operator write this key through the admin API? */
export function isOperatorKey(key: string): boolean {
  const def = REGISTRY[key];
  return !!def && !def.internal;
}

type OrgOverridePatch = {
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
  if (set.volStoredBudget !== undefined) {
    const bad = volStoredBudgetError(set.volStoredBudget);
    if (bad) throw new Error(`set.volStoredBudget ${bad}`);
    const grant = set.volStoredBudget as VolStoredBudgetGrant;
    // volumes is regional; app_config is global. Validate here, never through dbGlobal.
    // The resolver also binds org + immutable id + block type if the volume moves/deletes later.
    const live = await db.execute(sql`SELECT id FROM volumes WHERE id = ${grant.volumeId}
      AND org_id = ${orgId} AND driver = 'vold' AND fs_type = 'block'
      AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'`);
    if (!live.length) throw new Error('volStoredBudget must name an existing live block data volume of this organization on this region');
  }
  const unlimited = unlimitedPoolWriteError('set', set);
  if (unlimited) throw new Error(unlimited);
  // volLimits caps a bigger value at the largest class without a word, so the
  // operator would see their number stored and get less. Refused on this write
  // path only: the stored-map validator stays lenient (a failure there drops
  // every org's overrides, see validateOrgOverrides).
  // Past VOL_GROW_MAX_GIB only an exact class is taken, for the same reason.
  // orgSpawnLimits reads a 0 as "inherit" and clamps a value over the platform
  // key's maximum, so an operator would see one number stored and get another.
  // Refused here; unset a field to inherit. (The stored-map validator stays
  // lenient for the reason above.)
  for (const [field, max, integer] of [
    ['spawnRatePerS', REGISTRY[K.SPAWN_ORG_RATE_PER_S].max!, false],
    ['spawnIpRatePerS', REGISTRY[K.SPAWN_ORG_RATE_PER_S].max!, false],
    ['spawnBurst', REGISTRY[K.SPAWN_ORG_BURST].max!, true],
    ['spawnIpBurst', REGISTRY[K.SPAWN_ORG_BURST].max!, true],
    ['mutRatePerS', ORG_MUT_RATE_MAX, false],
    ['mutBurst', ORG_MUT_BURST_MAX, true],
    ['s3MutRatePerS', ORG_MUT_RATE_MAX, false],
    ['s3MutBurst', ORG_MUT_BURST_MAX, true],
  ] as const) {
    const v = set[field];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > max || (integer && !Number.isInteger(v))) {
      throw new Error(`set.${field} must be ${integer ? 'an integer' : 'a number'} above 0 and at most ${max} (unset it to inherit the tier or platform value), got ${JSON.stringify(v)}`);
    }
  }
  // browserWarmPoolSizeFor clamps past the maximum, so an operator would see one number stored and get
  // another. Refused here; unset the field for browsers.warm_pool_size.
  if (set.browserWarmPoolSize !== undefined) {
    const v = set.browserWarmPoolSize;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > BROWSER_WARM_POOL_ORG_SIZE_MAX) {
      throw new Error(`set.browserWarmPoolSize must be an integer from 0 to ${BROWSER_WARM_POOL_ORG_SIZE_MAX} (unset it for browsers.warm_pool_size), got ${JSON.stringify(v)}`);
    }
  }
  // browserWarmPoolFallbackFloorFor clamps past the maximum too: refused here, as browserWarmPoolSize is.
  if (set.browserWarmPoolFallbackFloor !== undefined) {
    const v = set.browserWarmPoolFallbackFloor;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > BROWSER_WARM_POOL_ORG_SIZE_MAX) {
      throw new Error(`set.browserWarmPoolFallbackFloor must be an integer from 0 to ${BROWSER_WARM_POOL_ORG_SIZE_MAX} (unset it for browsers.warm_pool_fallback_floor), got ${JSON.stringify(v)}`);
    }
  }
  if (set.sandboxWarmPoolWindows !== undefined) {
    const bad = sandboxPoolWindowsError(set.sandboxWarmPoolWindows);
    if (bad) throw new Error(`set.sandboxWarmPoolWindows ${bad}`);
  }
  // sandboxPool.ts reads past the maximum as the maximum: refused here, as browserWarmPoolSize is.
  if (set.sandboxWarmPool !== undefined) {
    const v = set.sandboxWarmPool;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > SANDBOX_WARM_POOL_ORG_SIZE_MAX) {
      throw new Error(`set.sandboxWarmPool must be an integer from 0 to ${SANDBOX_WARM_POOL_ORG_SIZE_MAX} (unset it to turn the pool off), got ${JSON.stringify(v)}`);
    }
  }
  if (set.browserWarmPoolSizes !== undefined) {
    const bad = warmPoolSizesError(set.browserWarmPoolSizes, BROWSER_WARM_POOL_ORG_SIZE_MAX);
    if (bad) throw new Error(`set.browserWarmPoolSizes ${bad} (unset a bucket for browserWarmPoolSize)`);
  }
  // orgExecOutputMaxBytes reads anything at or under 16 as "unset" and clamps
  // past the ceiling, so an operator would see one number stored and get
  // another. Refused here; unset the field for the default.
  if (set.execOutputMaxMiB !== undefined) {
    const v = set.execOutputMaxMiB;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < EXEC_OUTPUT_MIN_MIB || v > EXEC_OUTPUT_MAX_MIB) {
      throw new Error(`set.execOutputMaxMiB must be an integer from ${EXEC_OUTPUT_MIN_MIB} to ${EXEC_OUTPUT_MAX_MIB} (unset it for the default ${EXEC_OUTPUT_DEFAULT_MIB} MiB), got ${JSON.stringify(v)}`);
    }
  }
  if (typeof set.volMaxGiB === 'number' && (set.volMaxGiB > VOL_MAX_SIZE_CLASS_GIB
    || (set.volMaxGiB > VOL_GROW_MAX_GIB && !(VOL_SIZE_CLASSES_GIB as readonly number[]).includes(set.volMaxGiB)))) {
    throw new Error(`set.volMaxGiB must be at most ${VOL_GROW_MAX_GIB}, or exactly one of the size classes ${VOL_SIZE_CLASSES_GIB.filter((c) => c > VOL_GROW_MAX_GIB).join(', ')} GiB, got ${set.volMaxGiB}`);
  }
  // An org's own disk limits: a whole number above 0, at most the clamp. 0 is
  // refused rather than stored: it would read as "the host's limits", which is
  // what unsetting the field says.
  for (const [field, max] of [['vmDiskMBps', ORG_VM_DISK_MBPS_MAX], ['vmDiskIOPS', ORG_VM_DISK_IOPS_MAX]] as const) {
    const v = set[field];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v > max) {
      throw new Error(`set.${field} must be a whole number above 0 and at most ${max} (unset it to use each host's own limit), got ${JSON.stringify(v)}`);
    }
  }
  // An org's own NIC cap: a whole number in range. A value outside would be
  // clamped by orgNetMbps, so an operator would see one number stored and get another.
  if (set.vmNetMbps !== undefined) {
    const v = set.vmNetMbps;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < ORG_VM_NET_MBPS_MIN || v > ORG_VM_NET_MBPS_MAX) {
      throw new Error(`set.vmNetMbps must be a whole number from ${ORG_VM_NET_MBPS_MIN} to ${ORG_VM_NET_MBPS_MAX} Mb/s (unset it to use each host's own PT_VM_NET_MBPS), got ${JSON.stringify(v)}`);
    }
  }
  // sandboxPreferHostsFor reads a value under the floor as the floor, so an operator would see one number stored
  // and get another: refused here, as browserWarmPoolSize is. The list is judged by validateOrgOverrides below.
  if (set.sandboxPreferHostsMinCpu !== undefined) {
    const v = set.sandboxPreferHostsMinCpu;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR || v > SANDBOX_PREFER_HOSTS_MIN_CPU_MAX) {
      throw new Error(`set.sandboxPreferHostsMinCpu must be an integer from ${SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR} to ${SANDBOX_PREFER_HOSTS_MIN_CPU_MAX} (by size alone a 1 vCPU create never takes the preference; unset it for ${SANDBOX_PREFER_HOSTS_MIN_CPU_FLOOR}), got ${JSON.stringify(v)}`);
    }
  }
  // sandboxBurstVcpusFor reads a value outside the range as off, so an operator would see a number stored and
  // get no burst: refused here. Unset it to turn the burst off.
  if (set.sandboxBurstVcpus !== undefined) {
    const v = set.sandboxBurstVcpus;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < SANDBOX_BURST_VCPUS_MIN || v > SANDBOX_BURST_VCPUS_MAX) {
      throw new Error(`set.sandboxBurstVcpus must be an integer from ${SANDBOX_BURST_VCPUS_MIN} to ${SANDBOX_BURST_VCPUS_MAX} (unset it to turn burst vCPUs off), got ${JSON.stringify(v)}`);
    }
  }
  // sandboxBurstRamMbFor reads a value outside the range as off: refused here, as sandboxBurstVcpus is.
  if (set.sandboxBurstRamMb !== undefined) {
    const v = set.sandboxBurstRamMb;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < SANDBOX_BURST_RAM_MB_MIN || v > SANDBOX_BURST_RAM_MB_MAX) {
      throw new Error(`set.sandboxBurstRamMb must be an integer from ${SANDBOX_BURST_RAM_MB_MIN} to ${SANDBOX_BURST_RAM_MB_MAX} MiB (unset it to turn burst RAM off), got ${JSON.stringify(v)}`);
    }
  }
  // browserBurstVcpusFor reads a value outside the range as off: refused here, as sandboxBurstVcpus is.
  if (set.browserBurstVcpus !== undefined) {
    const v = set.browserBurstVcpus;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < BROWSER_BURST_VCPUS_MIN || v > SANDBOX_BURST_VCPUS_MAX) {
      throw new Error(`set.browserBurstVcpus must be an integer from ${BROWSER_BURST_VCPUS_MIN} to ${SANDBOX_BURST_VCPUS_MAX} (a browser has 2 vCPUs; unset it to turn browser burst vCPUs off), got ${JSON.stringify(v)}`);
    }
  }
  // browserVcpuFor reads anything but 4 as 2: refused here, so a number stored is the size given.
  if (set.browserVcpu !== undefined && set.browserVcpu !== 2 && set.browserVcpu !== 4) {
    throw new Error(`set.browserVcpu must be 2 or 4 (unset it for 2), got ${JSON.stringify(set.browserVcpu)}`);
  }
  // orgRamOvercommit reads a value outside [1, max] as 1, so an operator would
  // see a number stored and get no overcommit. Refused here; unset it for 1.
  if (set.ramOvercommit !== undefined) {
    const v = set.ramOvercommit;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > ORG_RAM_OVERCOMMIT_MAX) {
      throw new Error(`set.ramOvercommit must be a number from 1 to ${ORG_RAM_OVERCOMMIT_MAX} (unset it for 1, no overcommit), got ${JSON.stringify(v)}`);
    }
  }
  // hotPauseSecondsFor reads 0 as off and caps the rest at the maximum: refused here, so a number stored is
  // the window given. Unset it to turn the hot pause off.
  if (set.hotPause !== undefined) {
    const v = set.hotPause;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > HOT_PAUSE_MAX_S) {
      throw new Error(`set.hotPause must be a whole number of seconds from 1 to ${HOT_PAUSE_MAX_S} (unset it to turn the hot pause off), got ${JSON.stringify(v)}`);
    }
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
    // A bigger browser is a bigger sandbox: the org's per-sandbox caps (its own, else its tier's, else
    // the platform's) must take it, or every browser create of the org would be refused at the sandbox
    // create (sandboxes.ts overSpecCap). Judged when the patch touches the size or those caps.
    if (entry.browserVcpu === 4 && ['browserVcpu', 'maxCpu', 'maxRamMb', 'tier'].some((f) => f in set || unset.includes(f))) {
      const lim = entrySpecLimits(entry as SpecEntry);
      const ram = 4 * BROWSER_RAM_MB_PER_VCPU;
      if (lim.maxCpu < 4 || lim.maxRamMb < ram) {
        throw new Error(`browserVcpu 4 needs the org's per-sandbox caps at 4 vCPU and ${ram} MB or more (they are ${lim.maxCpu} vCPU, ${lim.maxRamMb} MB): set maxCpu and maxRamMb with it`);
      }
    }
    // Browser burst vCPUs at or under the org's browser size would never burst (the burst capture is taken above
    // the template's size): refused, so a number stored is a burst given. Judged when the patch touches either.
    if (typeof entry.browserBurstVcpus === 'number' && ['browserBurstVcpus', 'browserVcpu'].some((f) => f in set || unset.includes(f))) {
      const size = entry.browserVcpu === 4 ? 4 : 2;
      if (entry.browserBurstVcpus <= size) {
        throw new Error(`browserBurstVcpus ${entry.browserBurstVcpus} is not above this org's ${size} vCPU browsers: set it above ${size}, or unset it`);
      }
    }
    // Where a budget is derived (count x class x factor: a tier that names
    // none, free), it grows with the class: 3 volumes at 1024 GiB derive 12
    // TiB. An override that raises the size past its tier's then names its
    // stored budget (0 = unlimited) itself. A tier that names its budget (all
    // paid tiers) derives nothing, so a size override there needs none.
    // Judged only when the patch touches either field, so an unrelated patch
    // is never held up by an entry written before this rule.
    if (fields.includes('volMaxGiB') || fields.includes('volMaxStoredGiB')) {
      const tierName = typeof entry.tier === 'string' && entry.tier ? entry.tier : (orgTierName(orgId) ?? 'free');
      const tierDef = VOL_TIER_DEFAULTS[tierName] ?? VOL_TIER_DEFAULTS.free!;
      const tierGiB = resolveVolLimits(tierName, {}).volMaxGiB;
      const derived = (tierBundle(tierName).volMaxStoredGiB ?? tierDef.volMaxStoredGiB ?? '') === '' && (entry.volMaxStoredGiB ?? '') === '';
      if (derived && Number(entry.volMaxGiB) > tierGiB) {
        throw new Error(`volMaxGiB above ${tierGiB} (tier ${tierName}) needs an explicit volMaxStoredGiB on the same override (0 = unlimited)`);
      }
    }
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

/** When this org's Worker of that name was last deleted, in ms, or null (never, or more than 12 h ago). */
export function workerDeletedAt(orgId: string, worker: string): number | null {
  let map: unknown;
  try { map = cfgJson<Record<string, unknown>>(K.WORKER_DELETIONS); } catch { map = undefined; }
  const ms = map && typeof map === 'object' ? (map as Record<string, unknown>)[`${orgId}/${worker}`] : undefined;
  return typeof ms === 'number' && Number.isSafeInteger(ms) ? ms : null;
}

/** The deletion record holds `max` live entries of other orgs: this one cannot be added without dropping one of theirs. */
export class WorkerDeletionsFull extends Error {
  constructor(max: number) {
    super(`the Worker deletion record holds ${max} live deletions of other organizations`);
    this.name = 'WorkerDeletionsFull';
  }
}

/**
 * Record that a Worker was deleted now, for every control plane.
 *
 * The longest a storage credential lives bounds what is kept: a credential
 * issued before a deletion has expired once that deletion is older than
 * `keepMs`, so older entries are dropped on every write.
 *
 * Room is made from THIS org's entries only: its oldest go first, past
 * `perOrgMax` of its own or past `max` in all. Another org's entry is never
 * dropped while a credential could still need it. It was one newest-first map
 * of `max` across all orgs, so ~2000 create/delete loops in one org pushed
 * another org's deletion out, and that org's leaked credential for its deleted
 * Worker worked again. Dropping an org's own entry only revives a credential
 * of that org, which whoever is deleting its Workers could mint anyway. When
 * other orgs' live entries alone fill `max`, this throws WorkerDeletionsFull
 * and nothing is recorded (the delete answers 503 and deletes nothing).
 *
 * Serialized on the key, like patchOrgOverride, and written through dbGlobal:
 * app_config is GLOBAL.
 */
export async function recordWorkerDeletion(
  orgId: string, worker: string, opts: { at?: number; keepMs: number; max?: number; perOrgMax?: number },
): Promise<number> {
  const at = opts.at ?? Date.now();
  const key = `${orgId}/${worker}`;
  if (!WORKER_DELETION_KEY.test(key)) throw new Error('invalid org or worker');
  const max = opts.max ?? WORKER_DELETIONS_MAX;
  const perOrgMax = opts.perOrgMax ?? WORKER_DELETIONS_PER_ORG_MAX;
  const own = `${orgId}/`;
  await dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${K.WORKER_DELETIONS}))`);
    const rows = await tx.execute(sql`SELECT value FROM app_config WHERE key = ${K.WORKER_DELETIONS} FOR UPDATE`) as unknown as Array<{ value: unknown }>;
    const current = rows[0]?.value;
    const live = (current && typeof current === 'object' && !Array.isArray(current) ? Object.entries(current as Record<string, unknown>) : [])
      .filter(([k, ms]) => k !== key && WORKER_DELETION_KEY.test(k) && typeof ms === 'number' && Number.isSafeInteger(ms) && ms > at - opts.keepMs);
    const others = live.filter(([k]) => !k.startsWith(own));
    const room = max - 1 - others.length;
    if (room < 0) throw new WorkerDeletionsFull(max);
    const mine = live.filter(([k]) => k.startsWith(own))
      .sort((a, b) => (b[1] as number) - (a[1] as number))
      .slice(0, Math.min(room, Math.max(0, perOrgMax - 1)));
    const next: Record<string, number> = { [key]: at };
    for (const [k, ms] of [...mine, ...others]) next[k] = ms as number;
    await tx.insert(appConfig).values({ key: K.WORKER_DELETIONS, value: next as any, updatedBy: 'workers.delete', updatedAt: new Date() })
      .onConflictDoUpdate({ target: appConfig.key, set: { value: next as any, updatedBy: 'workers.delete', updatedAt: new Date() } });
  });
  await loadConfig();
  return at;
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
type BoundaryNow = { text: string; setAtMs: number | null;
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
  // All three are raw tx.execute statements: starting them in this order
  // pipelines them on the transaction's ONE connection, lock first. Keep the
  // reads as separate statements: in READ COMMITTED each takes its snapshot
  // when it executes, AFTER a blocking lock has seen its prior owner commit.
  // Putting the lock and the reads in one SELECT/CTE would read a pre-wait
  // snapshot. No caller may move these reads onto a different connection.
  const settled = await Promise.allSettled([
    tx.execute(lockMode === 'try-shared'
      ? sql`SELECT pg_try_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK})) AS ok`
      : lockMode === 'shared'
        ? sql`SELECT pg_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK}))`
        : sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`),
    tx.execute(sql`
      SELECT value #>> '{}' AS txt, updated_at FROM app_config WHERE key = ${K.COMPACT_READ_FROM}
    `),
    tx.execute(sql`
      SELECT key, value #>> '{}' AS txt FROM app_config
       WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})
    `),
  ]);
  // Drain even on failure (and failed try-lock), before the caller can roll
  // back/reuse the connection. Preserve the first SQL error, not a subsequent
  // 25P02, including when a speculative read failed after a denied try-lock.
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  const [locked, rows, mrows] = settled.map((r) => (r as PromiseFulfilledResult<any>).value);
  // These reads were unprotected if the try-lock failed. Discard them without
  // interpreting a boundary or mode from a generation we do not own.
  if (lockMode === 'try-shared' && !locked[0]?.ok) return null;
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

/** placement.regions: a region's egress_country, when it names one, must be a country the browser
 *  fingerprint knows (browsers/fingerprint.ts SUPPORTED_COUNTRIES). Anything else would quietly
 *  give its browsers the US default, so the write is refused instead. The rest of the map is not
 *  judged here. Checked on WRITE only (setConfig), never at load: a stored value that later stops
 *  being supported must not throw the whole region map back to its default for every placement,
 *  and the read side (regions.ts egressCountryForRegion) already ignores a value it cannot use. */
export function validatePlacementRegions(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  for (const [region, def] of Object.entries(v as Record<string, unknown>)) {
    if (!def || typeof def !== 'object') continue;
    const cc = (def as Record<string, unknown>).egress_country;
    if (cc === undefined || cc === null) continue;
    if (typeof cc !== 'string' || !SUPPORTED_COUNTRIES.includes(cc.trim().toUpperCase())) {
      return `${region}.egress_country: ${JSON.stringify(cc)} is not a country the browser fingerprint supports `
        + '(ISO 3166-1 alpha-2, such as NL; the United Kingdom is GB)';
    }
  }
  return null;
}

export async function setConfig(key: string, value: unknown, updatedBy: string): Promise<{ old: unknown; value: unknown }> {
  const def = REGISTRY[key];
  if (!def) throw new Error(`unknown config key: ${key}`);
  const why = configValidationError(def, value);
  if (why) throw new Error(`invalid value for ${key}: ${why}`);
  if (key === K.TIERS && value && typeof value === 'object') {
    for (const [name, bundle] of Object.entries(value as Record<string, unknown>)) {
      const unlimited = unlimitedPoolWriteError(`tiers[${JSON.stringify(name)}]`, bundle);
      if (unlimited) throw new Error(`invalid value for ${key}: ${unlimited}`);
    }
  }
  if (key === K.REGIONS) {
    const egress = validatePlacementRegions(value);
    if (egress) throw new Error(`invalid value for ${key}: ${egress}`);
  }
  if (key === K.BILLING_MODE) {
    const r = await setBillingMode(value as BillingMode, updatedBy);
    return { old: r.old, value: r.value };
  }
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
  } else if (key === K.TIER_AUTO_UPGRADE && value === true) {
    // The cash cutoff is stamped by the switch itself, in the same transaction,
    // so turning auto tiers on can never promote an org for money it paid
    // before. See stampTierEligibilityOnce for why it is stamped only once.
    await dbGlobal.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${K.TIER_ELIGIBILITY_STARTED_AT}))`);
      await stampTierEligibilityOnce(tx, updatedBy);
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


// Revert a key to its default (deletes the override row).
//
// A reset is a mode TRANSITION like any other: reverting billing.write_mode
// resumes metering at the shipped default of 'events'. It therefore goes through
// the same handler setConfig does — see reanchorIfMeteringResumes for what a
// resume that skipped it cost.
export async function resetConfig(key: string, _updatedBy: string): Promise<void> {
  const def = REGISTRY[key];
  if (!def) throw new Error(`unknown config key: ${key}`);
  if (key === K.BILLING_MODE) {
    throw new Error(`${K.BILLING_MODE} has no override to reset: it is derived from the rows it sets. Choose off, shadow or live.`);
  }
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

// ── billing.mode: the one billing switch ─────────────────────────────────
//
// off    = write_mode 'disabled', enforcement off.
// shadow = metering on, enforcement off: everything is metered, nothing debited.
// live   = metering on, enforcement on.
//
// The mode is READ from the rows it writes rather than stored beside them, so
// it cannot disagree with what the sampler, the gate, the reaper and the SQL
// triggers act on. Every row it touches keeps its old key on purpose: the fence
// and volume-billing triggers read them in SQL, and an older colour of a
// blue-green deploy reads flags.billing_enforced, so an old process sees the
// same enforcement as a new one instead of silently running unenforced.

/** The billing mode in effect, derived from the projected rows. */
export function billingMode(): BillingMode {
  if (cfgBool(K.BILLING_ENFORCED)) return 'live';
  return String(cfgString(K.BILLING_WRITE_MODE)) === 'disabled' ? 'off' : 'shadow';
}

type Ex = { execute: (q: any) => Promise<any> };

/** Same jsonb text a reader sees through `value #>> '{}'`. */
const rowText = (v: unknown) => (v !== null && typeof v === 'object') ? JSON.stringify(v) : String(v);
const unquote = (raw: unknown) => {
  const t = String(raw ?? '').trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
};

async function upsertRow(tx: Ex, key: string, value: unknown, updatedBy: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${updatedBy}, now())
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`);
}

/**
 * Bring PROJECTED_POLICY's rows to this build's values, writing only the ones
 * that differ (each write records a volume-billing epoch, so a no-op write is
 * not free). An absent row counts as its registry default. Returns the keys
 * written. Skips everything when a NEWER build has already projected.
 */
async function projectPolicyRows(tx: Ex, updatedBy: string): Promise<string[]> {
  const keys = [...Object.keys(PROJECTED_POLICY), K.BILLING_POLICY_VERSION];
  const rows = await tx.execute(sql`
    SELECT key, value #>> '{}' AS txt FROM app_config WHERE key = ANY(${'{' + keys.join(',') + '}'}::text[])
  `) as Array<{ key: string; txt: string | null }>;
  const stored = new Map(rows.map((r) => [r.key, unquote(r.txt)]));
  const storedVersion = Number(stored.get(K.BILLING_POLICY_VERSION) ?? 0);
  if (Number.isFinite(storedVersion) && storedVersion > BILLING_POLICY_VERSION) return [];
  const written: string[] = [];
  for (const [key, want] of Object.entries(PROJECTED_POLICY)) {
    const have = stored.has(key) ? stored.get(key)! : rowText(REGISTRY[key].default);
    if (have === rowText(want)) continue;
    await upsertRow(tx, key, want, updatedBy);
    written.push(key);
  }
  if (storedVersion !== BILLING_POLICY_VERSION) await upsertRow(tx, K.BILLING_POLICY_VERSION, BILLING_POLICY_VERSION, updatedBy);
  return written;
}

/**
 * Which write mode metering resumes into when leaving 'off'.
 *
 * Before a cutover there are no segment readers, so 'events'. After one,
 * 'accumulators' if the full readiness gate passes right now, else 'dual' —
 * which is always readable — and promoteMeteringIfReady moves it on once the
 * segment writers have been seen again. The attempt runs in a savepoint so a
 * refusal leaves the transaction usable.
 */
async function resumeWriteMode(tx: Ex, now: BoundaryNow): Promise<BillingWriteMode> {
  if (now.text === '') return 'events';
  await tx.execute(sql`SAVEPOINT pt_mode_resume`);
  try {
    await refuseUnreadableWriteMode(K.BILLING_WRITE_MODE, 'accumulators', now, tx);
    await tx.execute(sql`RELEASE SAVEPOINT pt_mode_resume`);
    return 'accumulators';
  } catch {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT pt_mode_resume`);
    return 'dual';
  }
}

export const GO_LIVE_TOPUP_REASON = 'billing went live: re-enable auto top-up to confirm';

type BillingModeChange = {
  old: BillingMode; value: BillingMode; writeMode: BillingWriteMode;
  projected: string[]; topupsSuspended: number;
};

/**
 * Set the billing mode. One transaction under the billing-config lock: the
 * write-mode transition goes through the same refusals and resume re-anchor as
 * before, the projected rows follow, then enforcement.
 *
 * GOING LIVE PAUSES THE AUTO TOP-UPS THAT WOULD CHARGE AT ONCE. Customers could
 * save a card and a threshold while charging was inert, and a balance already
 * under that threshold would be charged on the very next sweep. Those accounts
 * are suspended with a reason the customer sees; one click re-arms them.
 */
export async function setBillingMode(target: BillingMode, updatedBy: string): Promise<BillingModeChange> {
  const bad = validateBillingMode(target);
  if (bad) throw new Error(`invalid value for ${K.BILLING_MODE}: ${bad}`);
  refuseCrossRegionPairedEdit(K.BILLING_WRITE_MODE);
  let change!: BillingModeChange;
  let reanchored: string | null = null;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
    const now = (await lockBillingConfig(tx))!;
    const [e] = await tx.execute(sql`
      SELECT value #>> '{}' AS txt FROM app_config WHERE key = ${K.BILLING_ENFORCED}
    `) as Array<{ txt: string | null }>;
    const wasLive = unquote(e?.txt) === 'true';
    const old: BillingMode = wasLive ? 'live' : now.mode === 'disabled' ? 'off' : 'shadow';

    const from = now.mode as BillingWriteMode;
    let writeMode: BillingWriteMode = from;
    if (target === 'off') writeMode = 'disabled';
    else if (from === 'disabled') writeMode = await resumeWriteMode(tx, now);
    if (writeMode !== from) {
      // 'accumulators' was just proven by resumeWriteMode in this transaction.
      if (writeMode !== 'accumulators') await refuseUnreadableWriteMode(K.BILLING_WRITE_MODE, writeMode, now, tx);
      reanchored = await reanchorIfMeteringResumes(tx, K.BILLING_WRITE_MODE, from, writeMode, updatedBy);
      await upsertRow(tx, K.BILLING_WRITE_MODE, writeMode, updatedBy);
    }

    const projected = await projectPolicyRows(tx, updatedBy);

    const live = target === 'live';
    // Written only on a change: the reaper anchors its grace clock on this
    // row's updated_at, so going live starts every org's grace fresh.
    if (live !== wasLive) await upsertRow(tx, K.BILLING_ENFORCED, live, updatedBy);

    let topupsSuspended = 0;
    if (live && !wasLive) {
      const r = await tx.execute(sql`
        UPDATE credit_accounts
           SET auto_topup_suspended_at = now(),
               auto_topup_suspended_reason = ${GO_LIVE_TOPUP_REASON},
               updated_at = now()
         WHERE auto_topup_enabled
           AND auto_topup_suspended_at IS NULL
           AND auto_topup_payment_method_id IS NOT NULL
           AND auto_topup_threshold_micros IS NOT NULL
           AND balance_micros < auto_topup_threshold_micros
        RETURNING org_id
      `) as unknown[];
      topupsSuspended = r.length;
    }
    change = { old, value: target, writeMode, projected, topupsSuspended };
  });
  if (reanchored != null) console.log(`[billing] metering resumed into '${change.writeMode}': ` +
    `recorded lazy resume epoch ${reanchored}; the disabled period is not billed`);
  console.log(`[billing] mode ${change.old} -> ${change.value} by ${updatedBy}` +
    (change.projected.length ? `; projected ${change.projected.join(', ')}` : '') +
    (change.topupsSuspended ? `; paused ${change.topupsSuspended} auto top-up(s) that would have charged at once` : ''));
  await loadConfig();
  return change;
}

/**
 * The billing mode a control plane starts in when nobody has chosen one.
 *
 * Billing defaults to shadow: everything is metered, nothing debited. That is
 * the right start for a control plane that will charge, and pure cost and noise
 * for one that never can. A control plane with no STRIPE_SECRET_KEY on a fresh
 * database starts in 'off' instead, exactly as if the operator had set
 * billing.mode=off; billing.mode=shadow or live later moves it on through the
 * usual resume re-anchor.
 *
 * Returns 'off' only when ALL of these hold, else null (the shadow default):
 *   - no Stripe key, so this control plane cannot charge anyone;
 *   - no billing.write_mode and no flags.billing_enforced row, so no mode was
 *     ever chosen (an explicit choice always wins);
 *   - no sandbox exists (rows are never deleted), so the database is fresh.
 *     An install that has been running is never switched under its feet.
 */
export function freshInstallBillingDefault(s: {
  stripeConfigured: boolean; modeChosen: boolean; hasHistory: boolean;
}): 'off' | null {
  return !s.stripeConfigured && !s.modeChosen && !s.hasHistory ? 'off' : null;
}

/** Applies freshInstallBillingDefault under the billing-config lock the caller holds. True when it wrote the row. */
async function defaultFreshInstallBillingOff(tx: Ex): Promise<boolean> {
  const stripeConfigured = !!process.env.STRIPE_SECRET_KEY;
  if (stripeConfigured) return false;
  const [r] = await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_ENFORCED})) AS chosen,
           EXISTS (SELECT 1 FROM sandboxes) AS history
  `) as Array<{ chosen: boolean; history: boolean }>;
  if (freshInstallBillingDefault({ stripeConfigured, modeChosen: !!r?.chosen, hasHistory: !!r?.history }) !== 'off') return false;
  await upsertRow(tx, K.BILLING_WRITE_MODE, 'disabled', 'billing.default:no-stripe');
  return true;
}

/**
 * Boot: bring the projected rows to this build's policy (e.g. a new volume
 * price ships with a deploy). Home region only — app_config is global and the
 * lock is the billing-config lock. Never throws: a failure leaves the rows as
 * they were, which is what the previous build was already running on.
 */
export async function syncBillingPolicyRows(): Promise<void> {
  if (GLOBAL_DB_IS_SEPARATE && !isHomeRegion()) return;
  try {
    let written: string[] = [];
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await lockBillingConfig(tx);
      written = await projectPolicyRows(tx, `billing.policy:v${BILLING_POLICY_VERSION}`);
      if (await defaultFreshInstallBillingOff(tx)) written.push(`${K.BILLING_WRITE_MODE}=disabled (no Stripe key, fresh install)`);
    });
    if (written.length) {
      console.log(`[billing] policy v${BILLING_POLICY_VERSION}: projected ${written.join(', ')}`);
      await loadConfig();
    }
  } catch (e: any) {
    console.warn(`[billing] policy sync failed (${e?.message ?? e}); rows unchanged`);
  }
}

/**
 * Move metering from 'dual' to 'accumulators' once that is provably safe.
 *
 * 'dual' is a transition, not a destination: it is where metering resumes when
 * the segment writers have not been seen recently, and it costs a second write
 * per settlement. With no operator knob for the write mode any more, this is
 * what finishes the transition. It is the same refusal an operator's write went
 * through, under the same lock, so it promotes exactly when a manual switch
 * would have been accepted and never otherwise.
 */
export async function promoteMeteringIfReady(): Promise<boolean> {
  if (cfgString(K.BILLING_WRITE_MODE) !== 'dual' || cfgString(K.COMPACT_READ_FROM).trim() === '') return false;
  if (GLOBAL_DB_IS_SEPARATE && !isHomeRegion()) return false;
  let promoted = false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      const now = (await lockBillingConfig(tx))!;
      if (now.mode !== 'dual' || now.text === '') return;
      await refuseUnreadableWriteMode(K.BILLING_WRITE_MODE, 'accumulators', now, tx);
      await upsertRow(tx, K.BILLING_WRITE_MODE, 'accumulators', 'billing.mode:promote');
      promoted = true;
    });
  } catch {
    return false;   // not ready yet; the next cycle asks again
  }
  if (promoted) {
    console.log("[billing] metering promoted 'dual' -> 'accumulators' (readiness gate passed)");
    await loadConfig();
  }
  return promoted;
}

/**
 * Stamp the paid-tier cash cutoff the first time auto tiers are turned on.
 *
 * ONCE, and only on a ladder that has never run: with reclaim on, re-stamping on
 * a later re-enable would stop counting the cash every existing paid tier rests
 * on and move those orgs back down. So the stamp is written only while the row
 * is empty AND billing_tier_grants holds no decision at all.
 */
async function stampTierEligibilityOnce(tx: Ex, updatedBy: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    SELECT ${K.TIER_ELIGIBILITY_STARTED_AT},
           to_jsonb(to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           ${updatedBy}, now()
     WHERE NOT EXISTS (SELECT 1 FROM app_config
                        WHERE key = ${K.TIER_ELIGIBILITY_STARTED_AT}
                          AND btrim(btrim(coalesce(value #>> '{}', ''), '"')) <> '')
       AND NOT EXISTS (SELECT 1 FROM billing_tier_grants)
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`);
}

// ── the billing write mode, as a snapshot ──────────────────────────────────
// Callers MUST resolve this ONCE per settlement and thread it through. Reading
// it twice inside one settlement lets a legal transition be observed as two
// different generations — old accumulator answer, new rows answer — and that
// interval advances the watermark while landing in neither sink.
type BillingWriteMode = 'disabled' | 'events' | 'dual' | 'accumulators';
type BillingSinks = {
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
