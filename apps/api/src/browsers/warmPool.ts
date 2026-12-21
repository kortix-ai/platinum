// The browser warm pool (grant browserWarmPool, browsers.warm_pool_size; off by default everywhere).
//
// A pooled browser is an ordinary browser of its org, made ahead by this region's leader through the
// one create path (service.ts createBrowser with `pool`): restored from the browser template, its
// managed exit acquired and checked (the exit race when it is on), its fingerprint drawn from its own
// seed and redrawn at its exit's zone, Chromium answering. Two marks set it apart until a create
// claims it:
//
// - browsers.pool_key: the pool it waits in (poolClass). Reads, lists, counts and events leave a row
//   with it out (service.ts load, listBrowsers, limits.ts runningBrowsers, events.ts).
// - its sandbox's metadata.pool = true: the mark billing and the reconciler already read as platform
//   inventory. The sampler never bills it, and its org gets no sandbox webhook for it and does not see
//   it in its sandbox list.
//
// A claim (service.ts claimFromPool, claimPooled below) is one transaction: the oldest ready row of
// the create's pool becomes the caller's browser (its name, metadata, idle timeout, key, creator), its
// sandbox leaves the pool, and its billing watermark moves to the claim, so the org pays from the
// claim on. A claimed browser never goes back; a pooled one that waits too long, or whose pool no
// longer matches its org's settings, is deleted (retired), never reused.
//
// The pool is per org (each org's own browsers, made under its own admission, quota and grants), so
// nothing crosses orgs. A shared pool would have to move a running sandbox between orgs; not done.

import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { regionState, sandboxes } from '../db/schema';
import { browsers } from './schema';
import {
  K, cfgNumber, cfgString, browserActionSpeedEnabled, browserReducedMotionEnabled, browserAgentCompatEnabled, browserCamoWave, exitHostingFilterEnabled, browserDefaultPlatform,
  browserBurstVcpusFor, browserHumanLikeEnabled, browserProxySaver, browserProxySaverAds, browserVcpuFor, browserWarmPoolBucketSize, browserWarmPoolOrgs, browsersEnabled, orgMayUseRegion,
} from '../config';
import { browserSpec, RESTRICTED_GENERATION, type BrowserKind } from './image';
import { browserBackForwardCacheEnabled } from '../config';
import { creditGateBlockReason, creditGateRefusal } from '../billingGate';
import { effectiveOrgPool, orgPoolViolation, regionSupply } from '../orgPool';
import { residentialBudgetRefusal, residentialOverride, residentialPaidRefusal, residentialProxyEnabled, residentialProxyPaidFor } from '../residentialGrants';
import type { Metadata } from './metadata';
import { browserFastReadyEnabled, browserLeanLaunchEnabled } from '../config';
import { ulid } from 'ulid';
import { spawnFewerRoundTripsEnabled } from '../config';
import { creditGateCached } from '../creditGateCache';
import { BROWSER_PORT } from './image';
import type { RawBrowserEvent } from './events';
import { placeOf, type Place } from './poolPlace';
import { inOrder, pipelinedTransaction, refuseWhen, refusalDetail } from '../db/pipeline';
import { PT_REGION } from '../cpRegion';
import { fillBudget, fillPlaceable, maxRegionShare, minFreeVcpu, regionRoom } from './poolCapacity';
import { preferredHostIds } from './preferHosts';
import { GENERAL_POOL } from '../hostPools';
import { pgTextArray } from '../scheduler';

/** The keeper's region in its log lines: each region's leader keeps its own region's pools. */
const REGION_TAG = PT_REGION ? ` (${PT_REGION})` : '';

/** One pool of an org: the browser's kind, its network (no proxy, or the managed proxy in a country),
 *  and its CDP access (restricted: the filter written and proven at the fill, as a cold create does). */
export type PoolBucket = { kind: BrowserKind; country: string | null; restricted?: boolean;
  /** With no managed proxy: the place its browsers' fingerprints are drawn for (poolPlace.ts), its org's
   *  creates' own. In the pool's key, not its name. */
  place?: Place };

export const bucketName = (b: PoolBucket): string => `${b.kind}${b.country ? `:${b.country}` : ''}${b.restricted ? ':restricted' : ''}`;
const sameBucket = (a: PoolBucket, b: PoolBucket) => a.kind === b.kind && a.country === b.country && !!a.restricted === !!b.restricted;

/** browsers.warm_pool_buckets, parsed: `headless` or `headful`, then optionally `:CC` (the managed proxy
 *  in that country), then optionally `:restricted` (cdp_access "restricted"). Unknown entries are dropped. */
export function parseBuckets(spec: string): PoolBucket[] {
  const out: PoolBucket[] = [];
  for (const raw of spec.split(',')) {
    const m = /^(headless|headful)(?::([A-Z]{2}))?(:restricted)?$/.exec(raw.trim());
    if (!m) continue;
    const b: PoolBucket = { kind: m[1] as BrowserKind, country: m[2] ?? null, ...(m[3] ? { restricted: true } : {}) };
    if (!out.some((x) => sameBucket(x, b))) out.push(b);
  }
  return out;
}

export function poolBuckets(): PoolBucket[] {
  try { return parseBuckets(cfgString(K.BROWSERS_WARM_POOL_BUCKETS)); } catch { return []; }
}
export const poolSize = (): number => { try { return Math.max(0, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_SIZE))); } catch { return 0; } };
export const poolTtlMs = (): number => { try { return Math.max(2, cfgNumber(K.BROWSERS_WARM_POOL_TTL_MINUTES) || 20) * 60_000; } catch { return 20 * 60_000; } };

/**
 * What a create may ask for and still be served from the pool: what the claim sets (the row's name and
 * metadata, the sandbox's idle timeout and run time), what the claim applies before it hands the browser
 * out (block_ads: the hosts file a running Chromium follows, service.ts writeAdHosts; the built-in
 * CAPTCHA solving, `captcha`: its agent goes in at the claim as at a create, after Chromium and the
 * exit), what a pooled browser already is (a fingerprint whose platform is the pool's
 * default platform and whose country is its managed proxy's), a headless viewport (the claim sizes the
 * running browser's windows to it: only a pooled browser whose own screen holds that window is taken,
 * service.ts claimFromPool), and the bucket itself (headful, the managed proxy's country, restricted
 * CDP, this region). Anything else a create carries changes the browser itself (a profile, any other
 * fingerprint, a restricted browser's viewport, a start page, extensions, credentials,
 * request signing, solve_captchas or mode auto, a recording, console events, a custom or targeted
 * proxy), so it takes the regular path. A field a later change adds is not in this list, so it takes
 * the regular path too.
 */
const CLAIMABLE_FIELDS = new Set(['name', 'idle_timeout_minutes', 'region', 'max_duration_minutes', 'on_expire', 'headful', 'metadata', 'proxy', 'cdp_access', 'captcha', 'fingerprint', 'viewport', 'block_ads']);

/** The pool a create can be served from, or null when it asks for anything a pooled browser lacks.
 *  `platform`: the platform a pooled browser is drawn with (browsers.default_platform). */
export function poolBucketOf(input: Record<string, unknown>, buckets: PoolBucket[] = poolBuckets(), platform: string = browserDefaultPlatform()): PoolBucket | null {
  // fingerprint: false is "no fingerprint", not an absent field: a pooled browser has one.
  if (input.fingerprint === false || (input.fingerprint !== undefined && (typeof input.fingerprint !== 'object' || input.fingerprint === null))) return null;
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === false || (Array.isArray(v) && v.length === 0)) continue;
    if (!CLAIMABLE_FIELDS.has(k)) return null;
  }
  if (input.cdp_access !== undefined && input.cdp_access !== 'full' && input.cdp_access !== 'restricted') return null;
  let country: string | null = null;
  if (input.proxy !== undefined && input.proxy !== null) {
    const p = input.proxy as Record<string, unknown>;
    if (p.type !== 'managed' || typeof p.country !== 'string') return null;
    // Only the country: a state, city, ASN, network or strict target is its own exit.
    if (Object.entries(p).some(([k, v]) => k !== 'type' && k !== 'country' && v !== undefined)) return null;
    country = p.country.toUpperCase();
  }
  // A fingerprint the pooled browser already has: its platform is the pool's; behind the managed proxy, a
  // country only where its exit is in it (the fill drew the place from that country and followed the exit),
  // and no timezone or locale of the caller's. With no proxy, the place it names (country, locale,
  // timezone) is the pool's key: only a browser its pool filled for that place is claimed (poolPlace.ts).
  let place: Place | null = null;
  if (input.fingerprint !== undefined) {
    const f = input.fingerprint as Record<string, unknown>;
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue;
      if (k === 'platform') { if (v !== platform) return null; } else if (k === 'country') {
        if (typeof v !== 'string') return null;
        if (country && v.toUpperCase() !== country) return null;
      } else if (k === 'timezone' || k === 'locale') {
        if (country || typeof v !== 'string') return null;
      } else return null;
    }
    if (!country) place = placeOf(f);
  }
  // The built-in CAPTCHA solving (captcha.ts), which the claim installs; never with solve_captchas or auto,
  // which a pooled browser cannot take (the first is in the CDP proxy from its start, the second is a mode).
  if (input.captcha !== undefined && input.captcha !== null && (typeof input.captcha !== 'object' || input.solve_captchas || input.auto)) return null;
  // A viewport is a headless browser's (a headful create with one is refused before this). Not a restricted
  // one's: its windows are sized at its start only.
  if (input.viewport !== undefined && input.viewport !== null
    && (typeof input.viewport !== 'object' || input.headful || input.cdp_access === 'restricted')) return null;
  const b: PoolBucket = { kind: input.headful ? 'headful' : 'headless', country, ...(input.cdp_access === 'restricted' ? { restricted: true } : {}) };
  return buckets.some((x) => sameBucket(x, b)) ? (place ? { ...b, place } : b) : null;
}

/**
 * The pool's key for an org: the bucket, then a hash of everything else the create path reads that
 * makes the browser what it is: the template, the region it lands in, and every setting of the org the
 * guest's env or Chromium's switches take (service.ts initializeSteps reads the same functions;
 * warmPool.guard.test.ts holds the two lists together). A pooled browser made under other settings
 * has another key: no create claims it, and the keeper retires it.
 */
export function poolClass(orgId: string, b: PoolBucket, templateId: string, region: string | null): string {
  const saver = b.country !== null && browserProxySaver(orgId);
  const cls = {
    b: bucketName(b), t: templateId, r: region ?? '',
    camo: browserCamoWave(orgId), human: browserHumanLikeEnabled(orgId), act: browserActionSpeedEnabled(orgId),
    compat: browserAgentCompatEnabled(orgId), saver, ads: saver && browserProxySaverAds(orgId), plat: browserDefaultPlatform(),
    // The org's browser size: its own template already (t), and its sandbox's size, both of the size.
    vcpu: browserVcpuFor(orgId),
    // The org's browser burst vCPUs (config.ts browserBurstVcpusFor): a fill restores the burst capture under
    // the grant (api/sandboxes.ts reads it), so a grant or a revoke retires what was filled before it. A key of its
    // own only where granted, so every other org's keys stay as they were. It keys the grant, not what a fill got: a
    // fill before its host has the burst capture, or in a create storm, is a plain browser under this key.
    ...(browserBurstVcpusFor(orgId) ? { burst: browserBurstVcpusFor(orgId) } : {}),
    // Chromium's back/forward cache (image.ts BFCACHE_ENV): a pooled browser started with it or without it.
    ...(browserBackForwardCacheEnabled(orgId) ? { bf: 1 } : {}),
    // Reduced motion is in the guest's env (REDUCED_MOTION_ENV): a key of its own only where it is on, so the
    // keys of every other org stay as they were.
    ...(browserReducedMotionEnabled(orgId) ? { rm: 1 } : {}),
    // A managed bucket's exit was checked at the fill with the org's exit quality filter as it was then
    // (exitQuality.ts): turning it on retires the pooled browsers whose exits it never judged.
    ...(b.country !== null && exitHostingFilterEnabled(orgId) ? { exitq: 1 } : {}),
    // A restricted one was proven at this control plane's filter generation: a release that moves it
    // (restrictedGate.ts) makes every pooled restricted browser another key's, retired, never claimed.
    ...(b.restricted ? { rg: RESTRICTED_GENERATION } : {}),
    // The lean launch picks Chromium's switch list at each start, from the env the fill was made with.
    ...(browserLeanLaunchEnabled(orgId) ? { lean: 1 } : {}),
    // Fast ready is in the guest's env (FAST_READY_ENV), read again at each Chromium start: a key of its own only
    // where it is on, so the keys of every other org stay as they were.
    ...(browserFastReadyEnabled(orgId) ? { fr: 1 } : {}),
    // The place its fingerprints are drawn for, with no proxy (poolPlace.ts): another place, another browser.
    ...(b.place ? { place: [b.place.country ?? '', b.place.locale ?? '', b.place.timezone ?? ''] } : {}),
    // The release: what the create path applies at a create (the fingerprint's drawing, the launch
    // switches, the filter's text) is the release's, so a deploy retires what the previous one filled.
    rel: process.env.PT_SOURCE_VERSION ?? '',
  };
  return `${bucketName(b)}/${createHash('sha256').update(JSON.stringify(cls)).digest('hex').slice(0, 16)}`;
}

export const bucketOfKey = (key: string): string => key.split('/')[0] ?? '';

/** What a claim writes: the caller's fields, as its create would have inserted them. */
export type ClaimFields = {
  name: string | null; metadata: Metadata | null; idleTimeoutMinutes: number;
  idempotencyKey: string | null; actorKey: string | null; createdBy: string | null;
  /** The sandbox's run-time limit (limits.ts lifetimeCreateBody), its clock from the claim; {} for none. */
  sandboxMetadata: Record<string, unknown>;
  /** The create request's start: the row's created_at, as a regular create's. */
  createdAt: Date;
  /** The built-in CAPTCHA solving the create asked for, written on the claimed row with its agent's token
   *  hash, as a create inserts them (the token names the browser, so it is minted once the claim has
   *  picked one). The browser is then not handed out yet: the row's ready mark is cleared and the
   *  sandbox's billing held, as a cold create's are while its agent goes in, and the caller marks it
   *  ready and starts its billing (billingHold.ts startBilling) once the agent is proven to run. Until
   *  then a retry with its Idempotency-Key answers 409 in_progress, and an agent that cannot start fails
   *  the create and deletes the browser, unbilled (forfeitUnbilled), as a cold create's would. */
  captcha?: { settings: unknown; mint: (browserId: string) => { token: string; hash: string } };
  /** The headless viewport the create asked for, written on the row as a create writes it. As with the
   *  CAPTCHA solving, the browser is not handed out yet: the caller sizes its windows (image.ts
   *  claimViewportCmd), then marks it ready and starts its billing. */
  viewport?: { width: number; height: number };
  /** Only these pooled browsers may be taken (a viewport: those whose screen holds its window). */
  ids?: string[];
  /** A step the claim still applies before its hand-out (block_ads' hosts write, service.ts claimFromPool):
   *  browser.ready is recorded once it has, not with the claim, so a failed one reads created, then failed. */
  readyEventLater?: boolean;
  /** Check the org's credit gate (billingGate.ts creditGateBlockReason) in the claim's transaction, sent with
   *  the claim: refused, nothing is claimed and the create takes the regular path, which refuses (402). */
  creditGate?: boolean;
  /** The region the create asked for (browsers.region, null for none), as its create inserts it: the
   *  fill named its own region (service.ts poolRegion), which is not the caller's ask. */
  region?: string | null;
  /** flags.browser_fast_claim (config.ts browserFastClaimEnabled): the claim in one round trip, its COMMIT
   *  sent with it (db/pipeline.ts pipelinedTransaction). Every reason not to claim (the sandbox no longer
   *  pooled, no room, the credit gate, the residential pay check) is a statement that fails (refuseWhen),
   *  so the COMMIT rolls back and nothing is claimed, as when the separate checks threw. */
  fast?: boolean;
  /** With `fast`, a managed-proxy bucket's claim: the org's residential pay check (residentialGrants.ts
   *  residentialPaidRefusal) goes in the claim's round trip instead of a read before it (poolAdmits). */
  residentialCheck?: boolean;
  /** With `fast`, reads of the claimed browser sent behind the claim in the same round trip, before its
   *  COMMIT (the claimed id is the transaction's `pt.claimed_browser` setting, CLAIMED_BROWSER): their
   *  answers come back as `readBack`, in order. */
  readBack?: (tx: any) => ReadonlyArray<unknown>;
};

/** SQL for the browser a fast claim took, in the claim's own transaction (claimPooled sets it, transaction-local). */
export const CLAIMED_BROWSER = sql`current_setting('pt.claimed_browser', true)`;

/**
 * Whether the org may have a browser of this bucket now, by the same checks a cold create meets at its
 * sandbox create (api/sandboxes.ts): the prepaid credit gate (and a deleted or suspended org), the
 * region, the residential proxy for a managed bucket (on for the deployment, paid for by the org, under
 * the deployment's budget), and room in the org's resource pool for one more browser (a pooled browser
 * does not count against it until its claim). False: no claim (the create takes the regular path,
 * which refuses with its own code), no fill, and the keeper retires that bucket's pooled browsers.
 */
export async function poolAdmits(orgId: string, b: PoolBucket, region: string | null, isAdmin = false, claim = false, fast = false): Promise<boolean> {
  if (region && !orgMayUseRegion(orgId, region)) return false;
  if (b.country && !residentialProxyEnabled()) return false;
  // The org's browser size (config.ts browserVcpuFor), as its sandbox create will ask.
  const size = browserSpec(b.kind, browserVcpuFor(orgId)).sandbox;
  // A claim's own transaction checks the room with the claimed browser in it, and the credit gate beside
  // it (claimPooled, ClaimFields.creditGate), so neither is read here: no round trip before the claim.
  // An org whose creates take the gate's recent admit (spawnFewerRoundTrips, creditGateCache.ts) is
  // checked against that here, as its create would be.
  const [gate, paid, budget, room] = await Promise.all([
    isAdmin ? null : claim ? (spawnFewerRoundTripsEnabled(orgId) ? creditGateCached(orgId) : null) : creditGateBlockReason(orgId),
    // A fast claim (ClaimFields.residentialCheck) checks the pay in its own round trip; only an override
    // that decides is read here, from the config.
    b.country ? (claim && fast ? residentialOverride(orgId) ?? true : residentialProxyPaidFor(orgId)) : true,
    b.country ? residentialBudgetRefusal() : null,
    claim ? null : orgPoolViolation(db, orgId, size.cpu, size.ram_mb, size.disk_gb),
  ]);
  return !gate && paid && !budget && !room;
}

/**
 * Takes the oldest ready browser of the org's pool `key` for a caller, in one transaction: the row
 * becomes the caller's (pool_key cleared, its fields written), its sandbox leaves the pool (metadata.pool
 * off, the caller's idle timeout and run-time limit on) and is billed from now on (its watermark moves
 * to the claim: the sampler never billed it while it was pooled). Ready means Chromium answered after
 * the fill and its sandbox runs. SKIP LOCKED: two creates never take the same browser, and neither
 * waits for the other. Null when none is ready. A unique-key conflict (another create with the same
 * Idempotency-Key) throws, and nothing is claimed.
 */
export async function claimPooled(orgId: string, key: string, f: ClaimFields): Promise<ClaimResult | null> {
  let caps: ReturnType<typeof effectiveOrgPool>;
  let preferred: string[];
  if (f.fast) {
    // Both together, and the region's supply read again in the background once its 30 s entry is half way
    // (orgPool.ts regionSupply `ahead`), so steady claims never wait for it.
    const [supply, hosts] = await Promise.all([regionSupply(db, Date.now(), true), preferredHostIds(orgId).catch(() => [] as string[])]);
    caps = effectiveOrgPool(orgId, supply);
    preferred = hosts;
  } else {
    caps = effectiveOrgPool(orgId, await regionSupply());
    // The org's preferred hosts (browsers.prefer_hosts, preferHosts.ts): a pooled browser on one is handed
    // out first, so the bucket's floor on the other hosts waits for a create that would fall back there.
    // A read that fails orders as without them.
    preferred = await preferredHostIds(orgId).catch(() => [] as string[]);
  }
  if (f.ids && !f.ids.length) return null;
  const now = new Date();
  const nowIso = now.toISOString();
  // Handed out by the claim itself, or (an agent to install, a viewport to apply) only once the caller has.
  const handOut = !f.captcha && !f.viewport;
  // A viewport's claim: only those whose screen is the one its create would draw (service.ts claimFromPool).
  // A plain one (CAPTCHA solving, restricted CDP, ...): any pooled browser of the key, those on their
  // machine's own screen first (no viewport hint, usualViewport). One whose fill drew its screen for the
  // org's usual viewport is still a valid draw. Taking only the former sent every plain and CAPTCHA create
  // of an org that also makes viewport creates to a cold start (the lane's warm_pool check, 2026-12-07).
  const only = f.ids ? sql` AND p.id IN (${sql.join(f.ids.map((x) => sql`${x}`), sql`, `)})` : sql``;
  const plainFirst = f.ids ? sql`` : sql`(p.viewport IS NULL) DESC, `;
  const port = String(BROWSER_PORT);
  // Its events, as a create records them (events.ts recordBrowserEvent): browser.created, and browser.ready
  // when the claim hands it out; written with the claim, and sent to the org's webhooks once it commits. None
  // for a viewport's claim: its caller has it only once the viewport is applied (service.ts claimFromPool).
  const evs = f.viewport ? sql`(SELECT NULL::text, 0, NULL::text, NULL::text WHERE false)`
    : handOut && !f.readyEventLater ? sql`(VALUES (${`bev_${ulid()}`}, 1, 'browser.created', 'starting'), (${`bev_${ulid()}`}, 2, 'browser.ready', 'running'))`
    : sql`(VALUES (${`bev_${ulid()}`}, 1, 'browser.created', 'starting'))`;
  // One statement does the claim (each step needs the one before it, so separate statements were one
  // round trip each: Prod EU 16 ms, US 8.4 ms): the oldest ready row of the pool `key` (SKIP LOCKED: two
  // creates never take the same browser, and neither waits for the other) becomes the caller's; its
  // sandbox leaves the pool (the pool mark off, the caller's idle timeout and run-time limit on) with its
  // CDP port exposed as a create's expose writes it (api/sandboxes.ts exposePorts: private, a token's
  // generation), so the claim's URL is only minted; its billing watermark moves to the claim (held while
  // an agent or a viewport goes in first); its events are recorded.
  // A fast claim also names the browser it took for the reads behind it (CLAIMED_BROWSER), and fails when
  // its sandbox did not leave the pool (lost the mark, deleted or stopped meanwhile): the check the
  // transaction below makes in JS, made in SQL so the COMMIT can go with it.
  const claim = sql`
      WITH pick AS (
        SELECT p.id FROM ${browsers} p JOIN ${sandboxes} s ON s.id = p.sandbox_id
         WHERE p.org_id = ${orgId} AND p.pool_key = ${key} AND p.deleted_at IS NULL AND p.failed_at IS NULL
           AND p.ready_at IS NOT NULL AND p.chromium_answered_at IS NOT NULL
           AND s.deleted_at IS NULL AND s.state = 'running' AND s.metadata->>'pool' = 'true'${only}
         ORDER BY ${plainFirst}${preferred.length ? sql`(s.host_id = ANY(${pgTextArray(preferred)}::text[])) DESC, ` : sql``}p.ready_at, p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
      ), b AS (
        UPDATE ${browsers} SET pool_key = NULL, name = ${f.name}, metadata = ${f.metadata ? JSON.stringify(f.metadata) : null}::jsonb,
               idle_timeout_minutes = ${f.idleTimeoutMinutes}::int, idempotency_key = ${f.idempotencyKey}, actor_key = ${f.actorKey},
               created_by = ${f.createdBy}, created_at = ${f.createdAt.toISOString()}::timestamptz,
               ready_at = ${handOut ? nowIso : null}::timestamptz, updated_at = ${nowIso}::timestamptz, last_error = NULL
               , viewport = ${f.viewport ? JSON.stringify(f.viewport) : null}::jsonb
               ${f.region !== undefined ? sql`, region = ${f.region}` : sql``}
          FROM pick WHERE ${browsers}.id = pick.id AND ${browsers}.org_id = ${orgId}
        RETURNING ${browsers}.id, ${browsers}.sandbox_id
      ), s AS (
        UPDATE ${sandboxes} x SET
               metadata = ((x.metadata - 'pool') || ${JSON.stringify(f.sandboxMetadata)}::jsonb)
                 || jsonb_build_object('exposures', COALESCE(x.metadata->'exposures', '{}'::jsonb) || jsonb_build_object(${port}::text,
                      jsonb_build_object('public', false, 'has_token', true, 'generation', GREATEST(
                        COALESCE((x.metadata->'exposures'->${port}->>'generation')::int, 0),
                        COALESCE((x.metadata->'revoked_generations'->>${port})::int, 0))))),
               exposed_ports = CASE WHEN COALESCE(x.exposed_ports, '[]'::jsonb) @> ${`[${port}]`}::jsonb THEN x.exposed_ports
                                    ELSE COALESCE(x.exposed_ports, '[]'::jsonb) || ${`[${port}]`}::jsonb END,
               auto_stop_minutes = ${f.idleTimeoutMinutes}::int, created_by = ${f.createdBy}::text, last_activity_at = ${nowIso}::timestamptz
          FROM b WHERE x.id = b.sandbox_id AND x.org_id = ${orgId} AND x.metadata->>'pool' = 'true'
           AND x.deleted_at IS NULL AND x.state = 'running'
        RETURNING x.id, x.region
      ), w AS (
        UPDATE sandbox_billing_watermark SET billed_through = ${nowIso}::timestamptz,
               storage_billed_through = ${nowIso}::timestamptz, updated_at = now()${handOut ? sql`` : sql`, held = TRUE`}
          FROM s WHERE sandbox_billing_watermark.sandbox_id = s.id
        RETURNING 1
      ), ev AS (
        INSERT INTO browser_events (id, org_id, browser_id, seq, type, status, sandbox_id, region, reason, occurred_at)
        SELECT e.id, ${orgId}, b.id, COALESCE((SELECT max(x.seq) FROM browser_events x WHERE x.browser_id = b.id), 0) + e.seq,
               e.type, e.status, b.sandbox_id, COALESCE(s.region, ${f.region ?? null}), NULL, date_trunc('milliseconds', clock_timestamp())
          FROM b JOIN s ON s.id = b.sandbox_id, ${evs} AS e(id, seq, type, status)
        RETURNING id, org_id, browser_id, seq, type, status, sandbox_id, region, reason, occurred_at
      )
      SELECT b.id, b.sandbox_id, (SELECT count(*) FROM s)::int AS moved,
             COALESCE((SELECT json_agg(ev ORDER BY ev.seq) FROM ev), '[]'::json) AS events${f.fast ? sql`,
             set_config('pt.claimed_browser', b.id, true) AS claimed,
             ${refuseWhen(sql`NOT EXISTS (SELECT 1 FROM s)`, sql`'unmoved ' || b.id`)} AS unmoved` : sql``}
        FROM b`;
  // The claimed sandbox now counts against the org's resource pool (it lost the mark): with it, and with
  // every create admitted and in flight, the pool must still be within its caps, as a create's admission
  // would require; else nothing is claimed and the create takes the regular path, which refuses (429).
  // Its own statement, after the claim's (it reads what the claim wrote), sent with it. A fast claim's
  // fails when not admitted (always one row: an answer missing or null is no room, as below).
  const roomCheck = sql`sandbox_spawn_check_pool(${orgId}, 2147483647, 0, 0, 0,
        ${caps.maxTotalCpu}::bigint, ${caps.maxTotalRamMb}::bigint, ${caps.maxTotalDiskGb}::bigint)`;
  const room = f.fast
    ? sql`SELECT ${refuseWhen(sql`r.admitted IS NOT TRUE`, sql`'no_room ' || coalesce(r.admitted::text, 'none')`)} AS refused
            FROM (SELECT (SELECT admitted FROM ${roomCheck} LIMIT 1) AS admitted) r`
    : sql`
      SELECT admitted FROM ${roomCheck}`;
  // THE ORG'S ADMISSION LOCK (the one a cold create's admission takes) IS TAKEN BY THE ROOM CHECK, after the
  // claim: sandbox_spawn_check_pool takes it, so it is held for the check and the COMMIT, never across the
  // claim's writes (the browser, its sandbox, its watermark, its events). Taken first, it made every admission
  // and claim of the org wait out each claim's writes, one claim after another (sandboxPool.ts claimPooledSandbox:
  // 4 claims at 347-503 ms held every admission of a 30-create burst past ~450 ms, prod 2026-12-10). The room
  // checked is still the room there is: the check counts, under the lock, every admission and claim committed
  // before it plus this claim's own. Two claims never take the same browser (FOR UPDATE OF p SKIP LOCKED).
  //
  // A KEYED claim still takes the lock first. Its Idempotency-Key goes into browsers_org_actor_idem_uniq with its
  // UPDATE, and a create of the same key that holds the lock would wait on that entry while this claim waited for
  // the lock: a cycle (sandboxPool.ts: the same for a named claim, reproduced as 40P01 after ~1 s). An unkeyed
  // claim writes no key; nothing else that holds the lock waits on a claim's rows.
  const lock = sql`SELECT pg_advisory_xact_lock(hashtext(${'sbx-admit:' + orgId}))`;
  const first: SQL[] = f.idempotencyKey ? [lock] : [];
  if (f.fast) return claimInOneTrip(orgId, f, first, claim, room);
  return db.transaction(async (tx) => {
    // In one round trip, in this order on the wire (db/pipeline.ts inOrder); the credit gate, a read the claim
    // does not change, beside them.
    const sent = inOrder(tx, [...first, claim, room]);
    const [claimP, roomP] = sent.slice(first.length);
    const [, [row], [checked], refused] = await Promise.all([
      Promise.all(sent.slice(0, first.length)), claimP as Promise<ClaimRow[]>,
      roomP as Promise<Array<{ admitted: boolean }>>,
      f.creditGate ? creditGateBlockReason(orgId, tx as never) : null]);
    if (refused) throw new PoolClaimRace();
    if (!row?.sandbox_id) throw new PoolClaimRace();
    // A sandbox that lost the mark, or was deleted or stopped meanwhile, is not handed out; nor one the
    // org has no room for: rolled back, the row stays pooled, and the create takes the regular path.
    if (!row.moved || !checked?.admitted) throw new PoolClaimRace();
    // The CAPTCHA solving the create asked for, as a create inserts it: with the claim, never apart from it
    // (its token names the browser, so it is minted once the claim has picked one).
    if (f.captcha) {
      const cap = f.captcha.mint(row.id);
      await tx.update(browsers).set({ captcha: f.captcha.settings as never, captchaTokenHash: cap.hash }).where(eq(browsers.id, row.id));
      return { id: row.id, sandboxId: row.sandbox_id, captchaToken: cap.token, events: row.events };
    }
    return { id: row.id, sandboxId: row.sandbox_id, events: row.events };
  }).catch((e) => { if (e instanceof PoolClaimRace) return null; throw e; });
}

type ClaimRow = { id: string; sandbox_id: string; moved: number; events: RawBrowserEvent[] };
/** What a claim took: the browser, its sandbox, the token of its CAPTCHA agent (when it asked for one), its
 *  events (written, to announce), and a fast claim's reads (ClaimFields.readBack) answered in its transaction. */
export type ClaimResult = { id: string; sandboxId: string; captchaToken?: string; events: RawBrowserEvent[]; readBack?: unknown[] };

/**
 * claimPooled with flags.browser_fast_claim: everything in one round trip. A keyed claim's admission lock
 * (`first`), the credit gate and the residential pay check (each a statement that fails when it refuses), the
 * claim, the room check (failing when there is none; it takes the org's admission lock), the caller's reads,
 * and the COMMIT, sent together in this order
 * (db/pipeline.ts pipelinedTransaction: BEGIN rides with the first, COMMIT with the last). Any refusal fails
 * its statement, so the transaction aborts, its COMMIT rolls back, nothing is claimed and the answer is
 * null, as when claimPooled throws PoolClaimRace. A unique-key conflict (an Idempotency-Key another create
 * took) and any other failure are thrown, as there. A claim with CAPTCHA solving writes the agent's token
 * hash once it knows the browser: a second round trip, which carries the COMMIT.
 */
async function claimInOneTrip(orgId: string, f: ClaimFields, first: SQL[], claim: SQL, room: SQL): Promise<ClaimResult | null> {
  const gate = f.creditGate ? creditGateRefusal(orgId) : null;
  const pay = f.residentialCheck ? residentialPaidRefusal(orgId) : null;
  const checks: SQL[] = [...first, ...(gate ? [gate] : []), ...(pay ? [pay] : [])];
  try {
    return await pipelinedTransaction(db, async (tx) => {
      const reads = f.captcha ? [] : (f.readBack?.(tx) ?? []);
      const answers = await tx.send([...checks, claim, room, ...reads as never[]], { commit: !f.captcha });
      const [row] = answers[checks.length] as ClaimRow[];
      if (!row?.sandbox_id) return null;
      if (f.captcha) {
        const cap = f.captcha.mint(row.id);
        await tx.send([tx.update(browsers).set({ captcha: f.captcha.settings as never, captchaTokenHash: cap.hash }).where(eq(browsers.id, row.id))], { commit: true });
        return { id: row.id, sandboxId: row.sandbox_id, captchaToken: cap.token, events: row.events };
      }
      return { id: row.id, sandboxId: row.sandbox_id, events: row.events, readBack: answers.slice(checks.length + 2) };
    });
  } catch (e) {
    if (refusalDetail(e) !== null) return null;
    throw e;
  }
}
class PoolClaimRace extends Error {}

/** The org's claimable pooled browsers of the key (as claimPooled picks them, unlocked), the machine each
 *  was drawn from, and the viewport its fill drew its screen for (usualViewport; null: its machine's own):
 *  a viewport's claim keeps those whose screen is the one its create would draw. */
export async function pooledMachines(orgId: string, key: string): Promise<Array<{ id: string; machine: unknown; viewport: { width: number; height: number } | null }>> {
  return db.select({ id: browsers.id, machine: browsers.fingerprint, viewport: browsers.viewport }).from(browsers)
    .where(and(eq(browsers.orgId, orgId), eq(browsers.poolKey, key), isNull(browsers.deletedAt), isNull(browsers.failedAt),
      isNotNull(browsers.readyAt), isNotNull(browsers.chromiumAnsweredAt)))
    .orderBy(asc(browsers.readyAt), asc(browsers.id)).limit(64);
}

/** A pooled row as the keeper sees it. `cpu`: its sandbox's vCPU, once it has one; `placed`: that sandbox
 *  is on a host, so its vCPU is in the host's allocation (poolCapacity.ts). */
export type PooledRow = { id: string; orgId: string; key: string; readyAt: Date | null; answered: boolean; createdAt: Date; sandboxRunning: boolean; failed?: boolean; cpu?: number; placed?: boolean };

/** Every pooled browser of this region (the table is regional), undeleted. */
export async function pooledRows(): Promise<PooledRow[]> {
  const rows = await db.select({
    id: browsers.id, orgId: browsers.orgId, key: browsers.poolKey, readyAt: browsers.readyAt, answeredAt: browsers.chromiumAnsweredAt,
    createdAt: browsers.createdAt, state: sandboxes.state, sbxDeleted: sandboxes.deletedAt, failedAt: browsers.failedAt,
    cpu: sandboxes.cpu, hostId: sandboxes.hostId,
  }).from(browsers).leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNotNull(browsers.poolKey), isNull(browsers.deletedAt))).orderBy(asc(browsers.createdAt));
  return rows.map((r) => ({
    id: r.id, orgId: r.orgId, key: r.key!, readyAt: r.readyAt, answered: !!r.answeredAt, createdAt: r.createdAt,
    sandboxRunning: r.state === 'running' && !r.sbxDeleted, ...(r.failedAt ? { failed: true } : {}),
    ...(r.cpu != null ? { cpu: r.cpu } : {}), placed: !!r.hostId && !r.sbxDeleted,
  }));
}

/**
 * Why a pooled row is retired now, or null to keep it. `current` maps each granted org to the key of
 * each of its buckets now (null where that bucket cannot be filled right now: its template is not
 * ready); an org not in it has lost its grant (or the size went to 0). A row still filling (not ready)
 * is the fill's own, and the stale-start sweep's if it never finishes.
 */
export function retireReason(r: PooledRow, current: Map<string, Map<string, string | null>>, now: number, ttlMs: number): string | null {
  // A fill the stale-start sweep failed: its row would stay pooled, hidden, for good.
  if (r.failed) return 'its fill failed';
  const keys = current.get(r.orgId);
  if (!keys) return 'the org has no warm pool';
  if (!keys.has(bucketOfKey(r.key))) return 'its bucket is no longer pooled';
  const want = keys.get(bucketOfKey(r.key));
  if (want && want !== r.key) return 'the org\'s settings or the template changed';
  if (!r.readyAt) return null;
  if (!r.sandboxRunning) return 'its sandbox is not running';
  if (now - r.readyAt.getTime() > ttlMs) return 'it waited longer than browsers.warm_pool_ttl_minutes';
  return null;
}

/** The ready pooled browsers above their bucket's size now, oldest first in each (org, key): a size lowered
 *  (an org's own browserWarmPoolSize, say from 40 to 4), or a bucket gone idle (bucketSize), gives them
 *  back now rather than at their TTL. `sizeOf`: the size of the org's bucket now. */
export function excessRows(current: Map<string, Map<string, string | null>>, rows: PooledRow[], sizeOf: (orgId: string, bucket: string) => number): PooledRow[] {
  const out: PooledRow[] = [];
  for (const [orgId, keys] of current) {
    for (const [bucket, key] of keys) {
      if (!key) continue;
      const size = sizeOf(orgId, bucket);
      const ready = rows.filter((r) => r.orgId === orgId && r.key === key && r.readyAt && !r.failed)
        .sort((a, b) => a.readyAt!.getTime() - b.readyAt!.getTime() || (a.id < b.id ? -1 : 1));
      out.push(...ready.slice(0, Math.max(0, ready.length - size)));
    }
  }
  return out;
}

/** How many fills each (org, key) needs now: the size of the org's bucket now (one for all, or each
 *  org's own, or an idle bucket's floor: bucketSize) less what it has, ready or filling. */
export function fillsNeeded(current: Map<string, Map<string, string | null>>, rows: PooledRow[], size: number | ((orgId: string, bucket: string) => number), inflight: Map<string, number>): Array<{ orgId: string; key: string; bucket: string; n: number }> {
  const out: Array<{ orgId: string; key: string; bucket: string; n: number }> = [];
  const sizeOf = typeof size === 'number' ? () => size : size;
  for (const [orgId, keys] of current) {
    for (const [bucket, key] of keys) {
      if (!key) continue;
      const size = sizeOf(orgId, bucket);
      const have = rows.filter((r) => r.orgId === orgId && r.key === key && !r.failed).length;
      const n = size - Math.max(have, inflight.get(`${orgId} ${key}`) ?? 0);
      if (n > 0) out.push({ orgId, key, bucket, n });
    }
  }
  return out;
}

// ── idle buckets ────────────────────────────────────────────────────────────
//
// A bucket nobody claims from holds its whole size in idle browsers, each a running 2 vCPU sandbox, refilled
// every TTL: Prod eu-west 2026-12-07, one org's 4 buckets of 32 (127 running browsers) for a benchmark that
// had created 3 browsers in the 17 hours since its last burst and never a headful one. Each region's keeper
// counts the claims of its own pooled browsers (a pooled row it saw that left the pool with pool_key
// cleared, which only a claim does), keeps the last per (org, bucket) in region_state, and holds a bucket
// with none in browsers.warm_pool_idle_minutes at browsers.warm_pool_idle_floor.

/** browsers.warm_pool_idle_minutes, in ms; 0: buckets never shrink. */
export const poolIdleMs = (): number => { try { return Math.max(0, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_IDLE_MINUTES))) * 60_000; } catch { return 30 * 60_000; } };
/** browsers.warm_pool_idle_floor: what an idle bucket keeps; at least 1, the browser whose claim wakes it. */
export const poolIdleFloor = (): number => { try { return Math.max(1, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_IDLE_FLOOR))); } catch { return 1; } };

/** The size a bucket keeps now: its org's size while a create claimed from it within `idleMs` (or with
 *  `idleMs` 0), else at most `floor`. No claim on record is idle: a new grant starts at the floor and
 *  grows at its first claim. */
export function bucketSize(size: number, lastClaimAt: number | undefined, now: number, idleMs: number, floor: number): number {
  if (idleMs <= 0) return size;
  if (lastClaimAt !== undefined && now - lastClaimAt <= idleMs) return size;
  return Math.min(size, floor);
}

/** How long a bucket the org sized by name (browserWarmPoolSizes) keeps its size after its last claim in
 *  this region, or after the keeper first saw that size here: an org that sizes a bucket for its bursts
 *  (a benchmark's, hours apart) has it ready for the next one, and a region where it no longer creates
 *  gives the browsers back two days later. */
export const NAMED_IDLE_MS = 48 * 60 * 60_000;
/** The region_state row of this region's warm pool: each (org, bucket)'s last claim here, and since when
 *  each bucket an org sizes by name has been so sized here: { claims: { "<org> <bucket>": ms }, named: {...} }. */
export const CLAIMS_KEY = 'browsers.warm_pool.last_claims';
/** A claim on record older than this is dropped from the row (every idle time, a named bucket's too, has passed). */
const CLAIM_KEEP_MS = NAMED_IDLE_MS + 24 * 60 * 60_000;

const lastClaims = new Map<string, number>();
/** Since when each (org, bucket) has been sized by name here: kept while it is named, whatever its age, and
 *  dropped once it is not, so naming it again starts a new hold. */
const namedSince = new Map<string, number>();
/** lastClaims or namedSince changed since region_state last took them (a failed save is retried). */
let claimsDirty = false;
/** The pooled browsers this keeper last saw (its last pass, and fills that finished since): id -> "<org> <bucket>". */
const seen = new Map<string, string>();
/** Whether this process read lastClaims from region_state (once, as the region's leader). */
let claimsLoaded = false;
/** (org, bucket)s held at the floor now: a bucket's change either way is logged once. */
const idleNow = new Set<string>();

async function loadClaims(): Promise<void> {
  if (claimsLoaded) return;
  const [row] = await db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, CLAIMS_KEY)).limit(1);
  const value = (row?.value ?? {}) as { claims?: Record<string, unknown>; named?: Record<string, unknown> };
  // Claims noted before a read that failed are kept (the later wins); the named marks are the row's.
  for (const [k, v] of Object.entries(value.claims ?? {})) if (typeof v === 'number' && Number.isFinite(v)) lastClaims.set(k, Math.max(v, lastClaims.get(k) ?? 0));
  namedSince.clear();
  for (const [k, v] of Object.entries(value.named ?? {})) if (typeof v === 'number' && Number.isFinite(v)) namedSince.set(k, v);
  claimsLoaded = true;
}

/**
 * Notes the claims since the last pass: a pooled row seen before and gone from the pool now was claimed
 * when its row has pool_key cleared (a claim, service.ts claimFromPool); one retired, or a fill refused
 * before its sandbox, keeps its key or is gone. New claims go to region_state, so the next leader keeps
 * them. Then `rows` is what this pass saw.
 */
async function noteClaims(rows: PooledRow[], now: number): Promise<void> {
  const here = new Set(rows.map((r) => r.id));
  const gone = [...seen.keys()].filter((id) => !here.has(id));
  if (gone.length) {
    const claimed = await db.select({ id: browsers.id }).from(browsers)
      .where(and(inArray(browsers.id, gone), isNull(browsers.poolKey)));
    for (const { id } of claimed) {
      const k = seen.get(id);
      if (k) { lastClaims.set(k, now); claimsDirty = true; }
    }
  }
  seen.clear();
  for (const r of rows) seen.set(r.id, `${r.orgId} ${bucketOfKey(r.key)}`);
}

/** lastClaims (those within CLAIM_KEEP_MS) and namedSince into region_state, when they changed. Never
 *  before this process read the row: what it holds then would replace the region's record. */
async function saveClaims(now: number): Promise<void> {
  if (!claimsDirty || !claimsLoaded) return;
  const claims: Record<string, number> = {};
  for (const [k, at] of lastClaims) if (now - at <= CLAIM_KEEP_MS) claims[k] = at;
  const value = { claims, named: Object.fromEntries(namedSince) };
  await db.insert(regionState).values({ key: CLAIMS_KEY, value, updatedBy: 'browsers-warm-pool' })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: 'browsers-warm-pool', updatedAt: new Date() } });
  claimsDirty = false;
}

// ── the keeper ──────────────────────────────────────────────────────────────

const TICK_MS = 3_000;
/** With no org granted (or the size 0), only leftovers are retired: one indexed read a minute. */
const OFF_TICK_MS = 60_000;
/** Fills at once: per org (browsers.warm_pool_fills, 2 unless set) and in all (6, or one org's if
 *  that is more). A fill is a whole browser create, so the per-org number is how fast a pool refills. */
export function fillLimits(): { perOrg: number; all: number } {
  let perOrg = 2;
  try { perOrg = Math.max(1, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_FILLS))) || 2; } catch { /* the default */ }
  return { perOrg, all: Math.max(6, perOrg) };
}
/** After a failed fill, the org's next waits this long, doubling to the max. */
const BACKOFF_MS = 30_000, BACKOFF_MAX_MS = 10 * 60_000;

const inflight = new Map<string, number>();
const backoff = new Map<string, { until: number; ms: number }>();
let running = false;
let kicked = false;

type KeeperDeps = {
  keyFor: (orgId: string, b: PoolBucket) => Promise<string | null>;
  admits: (orgId: string, b: PoolBucket) => Promise<boolean>;
  /** Where a fill would be placed (service.ts poolFillTarget); read only in a region with a GPU host. */
  target?: (orgId: string, b: PoolBucket) => Promise<{ region: string | null; hostId: string | null }>;
  fill: (orgId: string, b: PoolBucket) => Promise<string>;
  retire: (orgId: string, id: string, why: string) => Promise<boolean>;
};
async function serviceDeps(): Promise<KeeperDeps> {
  const s = await import('./service');
  return { keyFor: s.poolKeyFor, admits: s.poolBucketAdmits, target: s.poolFillTarget, fill: s.fillPoolBrowser, retire: s.retirePoolBrowser };
}

/** One pass: retire what must go, start the fills each granted org's pools need. The fills run on. */
export async function keepWarmPoolsOnce(deps?: KeeperDeps, now = Date.now()): Promise<{ retired: string[]; started: number }> {
  const d = deps ?? await serviceDeps();
  const buckets = poolBuckets();
  const current = new Map<string, Map<string, string | null>>();
  // Each (org, bucket)'s size, "<org> <bucket>" (browserWarmPoolBucketSize: the org's own for the bucket,
  // else its own size, else browsers.warm_pool_size): read once a pass. Only orgs with a bucket above 0 are
  // here (browserWarmPoolOrgs).
  const sizes = new Map<string, { size: number; own: boolean }>();
  // An org with Browsers off (flags.browsers_enabled, its override) gets no pool: its pooled ones are retired.
  for (const orgId of browserWarmPoolOrgs().filter((o) => browsersEnabled(o, false))) {
    const keys = new Map<string, string | null>();
    // A bucket the org may not have now (poolAdmits: credit, region, residential, room) is left out:
    // its pooled browsers are retired and none is filled. One bucket's answer never stops another's.
    // So is one the org has at 0 (browserWarmPoolSizes: { headful: 0 }).
    for (const b of buckets) {
      const size = browserWarmPoolBucketSize(orgId, bucketName(b));
      if (!(size.size > 0)) continue;
      sizes.set(`${orgId} ${bucketName(b)}`, size);
      if (!await d.admits(orgId, b).catch(() => false)) continue;
      keys.set(bucketName(b), await d.keyFor(orgId, b).catch(() => null));
    }
    current.set(orgId, keys);
  }
  const rows = await pooledRows();
  // The claims since the last pass, then each bucket's size now: an idle one's floor (bucketSize). Until
  // the last claims are read (a database error), no bucket counts as idle: it keeps its size, as before.
  await loadClaims().catch((e) => console.warn(`[browsers] warm pool: reading the last claims: ${(e as Error).message}`));
  await noteClaims(rows, now).catch((e) => console.warn(`[browsers] warm pool: noting claims: ${(e as Error).message}`));
  const idleMs = poolIdleMs(), floor = poolIdleFloor();
  // Since when each bucket sized by name has been so sized here (namedSince): one named now and not on
  // record from now; one no longer named is forgotten, so naming it again starts a new hold.
  if (claimsLoaded) {
    for (const [k, { own }] of sizes) if (own && !namedSince.has(k)) { namedSince.set(k, now); claimsDirty = true; }
    for (const k of namedSince.keys()) if (!sizes.get(k)?.own) { namedSince.delete(k); claimsDirty = true; }
  }
  const sizeOf = (orgId: string, bucket: string): number => {
    const k = `${orgId} ${bucket}`;
    const { size, own } = sizes.get(k) ?? { size: 0, own: false };
    if (!claimsLoaded) return size;
    // A bucket the org sized by name keeps its size NAMED_IDLE_MS after its last claim here, or after it
    // was named here if that is later: its org wants it ready for a burst hours after the last.
    const named = own && idleMs > 0;
    const window = named ? Math.max(idleMs, NAMED_IDLE_MS) : idleMs;
    const last = named ? Math.max(lastClaims.get(k) ?? -Infinity, namedSince.get(k) ?? now) : lastClaims.get(k);
    const n = bucketSize(size, last, now, window, floor);
    if (n < size && !idleNow.has(k)) {
      idleNow.add(k);
      console.log(`[browsers] warm pool: ${orgId} ${bucket} had no claim in ${Math.round(window / 60_000)} min: kept at ${n} of ${size}`);
    } else if (n >= size && idleNow.delete(k)) {
      console.log(`[browsers] warm pool: ${orgId} ${bucket} was claimed from: back to ${size}`);
    }
    return n;
  };
  const retired: string[] = [];
  for (const r of rows) {
    const why = retireReason(r, current, now, poolTtlMs());
    if (!why) continue;
    if (await d.retire(r.orgId, r.id, why).catch((e) => { console.warn(`[browsers] warm pool: retiring ${r.id}: ${(e as Error).message}`); return false; })) retired.push(r.id);
  }
  for (const r of excessRows(current, rows.filter((x) => !retired.includes(x.id)), sizeOf)) {
    const why = sizeOf(r.orgId, bucketOfKey(r.key)) < (sizes.get(`${r.orgId} ${bucketOfKey(r.key)}`)?.size ?? 0)
      ? 'its bucket had no claim in browsers.warm_pool_idle_minutes' : 'its org\'s pool is above its size';
    if (await d.retire(r.orgId, r.id, why).catch((e) => { console.warn(`[browsers] warm pool: retiring ${r.id}: ${(e as Error).message}`); return false; })) retired.push(r.id);
  }
  const kept = rows.filter((r) => !retired.includes(r.id));
  let started = 0;
  // The region's room (poolCapacity.ts): no fill past the pool's share of the region's vCPU, nor one
  // that leaves the region less free than creates keep. Unread (a database error): no fill this pass.
  const cpuOf = (orgId: string, key: string) => browserSpec(key.startsWith('headful') ? 'headful' : 'headless', browserVcpuFor(orgId)).sandbox.cpu;
  const rowCpu = (r: PooledRow) => r.cpu ?? cpuOf(r.orgId, r.key);
  // Fills in flight whose row is not written yet (createBrowser inserts it after its first reads): each
  // will be one, unplaced, so it counts now too.
  let rowless = 0;
  for (const [k, n] of inflight) {
    const [orgId, key] = [k.slice(0, k.indexOf(' ')), k.slice(k.indexOf(' ') + 1)];
    const filling = kept.filter((r) => r.orgId === orgId && r.key === key && !r.readyAt && !r.failed).length;
    rowless += Math.max(0, n - filling) * cpuOf(orgId, key);
  }
  const room = await regionRoom()
    .then((rm) => ({ rm, ...fillBudget(rm, kept.reduce((a, r) => a + rowCpu(r), 0) + rowless, kept.filter((r) => !r.placed).reduce((a, r) => a + rowCpu(r), 0) + rowless, maxRegionShare(), minFreeVcpu()) }))
    .catch((e) => {
      if (Date.now() - roomReadWarnedAt > 60_000) { roomReadWarnedAt = Date.now(); console.warn(`[browsers] warm pool${REGION_TAG}: the region's room could not be read, no fills until it is: ${(e as Error).message}`); }
      return null;
    });
  let roomCpu = room?.cpu ?? 0;
  // The last pass, judged whole: said once per region when the room stopped fills, and once when a pass
  // started fills and held none back again.
  if (lastPass.held && !regionFull) { regionFull = true; console.warn(`[browsers] warm pool${REGION_TAG}: fills stopped: ${lastPass.why}`); }
  else if (!lastPass.held && lastPass.started && regionFull) { regionFull = false; console.log(`[browsers] warm pool${REGION_TAG}: fills resumed: the region has room again`); }
  lastPass = { held: 0, started: 0, why: '' };
  const limits = fillLimits();
  let total = [...inflight.values()].reduce((a, b) => a + b, 0);
  for (const need of fillsNeeded(current, kept, sizeOf, inflight)) {
    const b = buckets.find((x) => bucketName(x) === need.bucket)!;
    // Backed off per bucket: a failing one (its residential exits down) does not hold the others up.
    const boKey = `${need.orgId} ${need.bucket}`;
    const bo = backoff.get(boKey);
    if (bo && bo.until > now) continue;
    const orgInflight = [...inflight.entries()].filter(([k]) => k.startsWith(`${need.orgId} `)).reduce((a, [, n]) => a + n, 0);
    const cpu = cpuOf(need.orgId, need.key);
    const wanted = Math.min(need.n, limits.perOrg - orgInflight, limits.all - total);
    // A browser names no pool: its fill goes to the general fleet, whatever its org's default pool.
    const placeable = !room?.rm.fleet || wanted <= 0 || fillPlaceable(room.rm, {
      pools: [GENERAL_POOL], ...(await d.target?.(need.orgId, b).catch(() => null) ?? { region: null, hostId: null }) });
    const n = placeable ? Math.min(wanted, Math.floor(roomCpu / cpu)) : 0;
    if (n > 0) { roomCpu -= n * cpu; lastPass.started += n; }
    if (wanted > n && room) {
      lastPass.held += wanted - n;
      lastPass.why = !placeable || room.by === 'gpu' ? 'no host without a GPU takes them, and a fill never takes a GPU host'
        : room.by === 'share'
        ? `pooled browsers hold the region's share (browsers.warm_pool_max_region_share ${maxRegionShare()} of ${room.rm.allocatable} allocatable vCPU)`
        : `a fill would leave the region less than browsers.warm_pool_min_free_vcpu ${minFreeVcpu()} free (${room.rm.free} of ${room.rm.allocatable} vCPU free)`;
    }
    for (let i = 0; i < n; i++) {
      const k = `${need.orgId} ${need.key}`;
      inflight.set(k, (inflight.get(k) ?? 0) + 1);
      total++; started++;
      void d.fill(need.orgId, b).then(
        // Seen from now on: one claimed before the next pass reads the pool still counts (noteClaims).
        (id) => { backoff.delete(boKey); if (id) seen.set(id, boKey); },
        (e) => {
          const prev = backoff.get(boKey)?.ms ?? 0;
          const ms = Math.min(BACKOFF_MAX_MS, prev ? prev * 2 : BACKOFF_MS);
          backoff.set(boKey, { until: Date.now() + ms, ms });
          console.warn(`[browsers] warm pool${REGION_TAG}: a fill for ${need.orgId} ${need.bucket} failed (next in ${Math.round(ms / 1000)} s): ${(e as Error).message}`);
        },
      ).finally(() => {
        const left = (inflight.get(k) ?? 1) - 1;
        if (left > 0) inflight.set(k, left); else inflight.delete(k);
      });
    }
  }
  await saveClaims(now).catch((e) => console.warn(`[browsers] warm pool: saving the last claims: ${(e as Error).message}`));
  return { retired, started };
}

/** Whether the region's room stops fills now (logged once a stop), and what the last pass held back. */
let regionFull = false;
let lastPass = { held: 0, started: 0, why: '' };
let roomReadWarnedAt = 0;
/** Tests: forget that the region's room stopped fills. */
export function __resetRegionRoomForTests(): void { regionFull = false; lastPass = { held: 0, started: 0, why: '' }; roomReadWarnedAt = 0; }

/** A claim took a browser: the next pass runs at once (on the leader; a no-op elsewhere). */
export function kickWarmPool(): void { kicked = true; }

/** Tests: forget the keeper's in-process state. */
export function __resetWarmPoolForTests(): void {
  inflight.clear(); backoff.clear(); running = false; kicked = false;
  lastClaims.clear(); namedSince.clear(); seen.clear(); idleNow.clear(); claimsLoaded = false; claimsDirty = false;
}

let started = false;
/** The region's leader keeps every granted org's pools full: every TICK_MS, or at once after a claim. */
export function startBrowserWarmPool(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  let last = 0;
  const tick = () => {
    if (running) return;
    // Not the leader now: another may note claims meanwhile, so the next lead reads them again (loadClaims).
    if (!isLeader()) {
      if (claimsLoaded) { claimsLoaded = false; claimsDirty = false; seen.clear(); lastClaims.clear(); namedSince.clear(); }
      return;
    }
    // Off (no org granted, or the size 0): a pass a minute retires what an earlier setting left.
    if (!kicked && Date.now() - last < (browserWarmPoolOrgs().length ? TICK_MS : OFF_TICK_MS)) return;
    kicked = false; last = Date.now(); running = true;
    keepWarmPoolsOnce()
      .then((r) => { if (r.retired.length || r.started) console.log(`[browsers] warm pool${REGION_TAG}: ${r.started} fill(s) started, ${r.retired.length} retired`); })
      .catch((e) => console.warn(`[browsers] warm pool keeper${REGION_TAG} failed: ${(e as Error).message}`))
      .finally(() => { running = false; });
  };
  setInterval(tick, 500).unref?.();
}

// ── an org's usual viewport ─────────────────────────────────────────────────
//
// A claim with a viewport takes only a pooled browser whose screen is the one a create with that viewport
// draws (fingerprint.ts withViewport): a 1920x1080 viewport's window needs a 2560x1440 screen, which ~15%
// of machines draw, so a benchmark creating with it found the pool 2-9 times in 30 (EU, 2026-12-07). Each
// viewport create of a pooled org notes its viewport here (region_state, per region), and a fill of a
// headless bucket draws its screen for the org's (service.ts fillPoolBrowser, onViewportScreen).

/** The region_state row: { "<org>": { w, h, at } }, the last viewport each pooled org's creates asked for. */
export const VIEWPORTS_KEY = 'browsers.warm_pool.viewports';
/** A viewport noted longer ago than this is no org's usual one any more. */
const VIEWPORT_KEEP_MS = 24 * 60 * 60_000;
/** How often one process writes an org's unchanged viewport again (to keep it fresh), and reads the row. */
const VIEWPORT_NOTE_MS = 60_000, VIEWPORT_READ_MS = 30_000;
const viewportNoted = new Map<string, { w: number; h: number; at: number }>();
let viewportsRead: { at: number; value: Promise<Record<string, { w: number; h: number; at: number }>> } | null = null;

/** A create of a pooled org asked for `vp`: noted for its pool's fills, off the create's path (not awaited). */
export function noteViewport(orgId: string, vp: { width: number; height: number }): void {
  const last = viewportNoted.get(orgId), now = Date.now();
  if (last && last.w === vp.width && last.h === vp.height && now - last.at < VIEWPORT_NOTE_MS) return;
  const entry = { w: vp.width, h: vp.height, at: now };
  viewportNoted.set(orgId, entry);
  void db.execute(sql`INSERT INTO region_state (key, value, updated_by) VALUES (${VIEWPORTS_KEY}, ${JSON.stringify({ [orgId]: entry })}::jsonb, 'browsers-warm-pool')
    ON CONFLICT (key) DO UPDATE SET value = region_state.value || EXCLUDED.value, updated_at = now()`)
    .catch((e) => console.warn(`[browsers] warm pool: noting ${orgId}'s viewport: ${(e as Error).message}`));
}

/** The viewport the org's creates asked for last (within VIEWPORT_KEEP_MS), or null. */
export async function usualViewport(orgId: string, now = Date.now()): Promise<{ width: number; height: number } | null> {
  if (!viewportsRead || now - viewportsRead.at > VIEWPORT_READ_MS) {
    const value = db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, VIEWPORTS_KEY)).limit(1)
      .then(([r]) => (r?.value ?? {}) as Record<string, { w: number; h: number; at: number }>);
    viewportsRead = { at: now, value };
    value.catch(() => { if (viewportsRead?.value === value) viewportsRead = null; });
  }
  const e = (await viewportsRead.value)[orgId];
  if (!e || !Number.isInteger(e.w) || !Number.isInteger(e.h) || now - Number(e.at) > VIEWPORT_KEEP_MS) return null;
  return { width: e.w, height: e.h };
}

/** Tests: forget what was noted and read. */
export function __resetViewportsForTests(): void { viewportNoted.clear(); viewportsRead = null; }
