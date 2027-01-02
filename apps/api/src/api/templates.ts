import { isLiveBrowserTemplate } from '../browsers/liveTemplate';
import { Hono } from 'hono';
import { publicTemplate } from './publicShape';
import { plainRepoUrl } from '../repoUrl';
import type { Context } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { pinnableHostId } from '../templateHostPin';
import { hosts, templates, snapshots } from '../db/schema';
import { ulid } from 'ulid';
import { desc, eq, and, or, ne, isNull, inArray, sql as sqlExpr } from 'drizzle-orm';
import {
  normalizeToPublicRegion,
  resolveRegionToDatacenters,
  publicRegionForDatacenter,
  isPublicRegion,
  regionKeys,
} from '../regions';
import type { AuthCtx } from '../auth';
import { err } from '../apiError';
import { cellRuntimeEnabled, inlineStatefulEnabled, orgLimits, orgSpecLimits, orgTemplateSizeCapMb, cfgBool, K } from '../config';
import { rateCheck, rateRefund } from '../rateLimit';
import { cellTemplateAllowlist, cellTemplateRefusal } from '../cellStorage';
import { gpuTemplateListedSql } from '../gpu';
import { workerAccessAllowed, workerScopeRefusal } from '../scopes';
import { GUEST_CONTRACT, contractedSpecHash, previousSpecHashes } from '../guestContract';
import { COUNTS_IN_TEMPLATE_LIMIT, REBUILD_BACKOFF_MS, markRebuilt, rebuildOf, rebuildRefused, rebuildWaits, type Rebuild } from '../contractRebuild';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { BUILD_PRODUCING_OPS_SQL, BUILD_GATED_OPS_SQL, ENDED_PAYLOAD_SQL, HOST_BUILD_SLOTS_SQL, RUN_BEGAN_SQL } from '../buildOps';
import { creditGateBlockReason } from '../billingGate';
import { suspendedResponse } from '../orgSuspension';
import { SANDBOX_PINS_TEMPLATE_AGAINST_DELETE } from '../templatePins';
import { isCrossOrgActor } from './_helpers';
import { audit } from '../audit';
import { createHash } from 'node:crypto';
import { buildPathError } from '../buildPaths';
import { buildCacheScope } from '../buildCacheScope';
import { open } from 'node:fs/promises';
import { requestTemplateMaterialization } from '../templatePrewarm';
import { GENERAL_POOL } from '../hostPools';
import { switchesItsRegion } from '../buildVmHosts';
import { lineageAvoidHosts } from '../buildScheduler';
import { PT_REGION, PT_HOME_REGION } from '../cpRegion';
import { inlineTemplateName } from '../inlineTemplateName';
import { FLOATING_TAGS, floatingImageRefusal } from '../imageTag';
import { specSteps, templateCmd, TEMPLATE_CMD_MAX, TEMPLATE_VERSION_MAX, captureCondition, captureEnv, entrypointFor, scopedEntrypoint } from './templateSpecSteps';
// ready_cmd / entrypoint cap (templateSpecSteps.ts), re-exported for callers of this route module.
export { TEMPLATE_CMD_MAX, templateCmd };
import { s3Cfg, clientS3Cfg, presignObjectUrl } from '../s3';
import { FOREIGN_CONTEXT_KEY, buildContextKeyField, isForeignBuildContextKey, mintBuildContextKey } from '../buildContextKey';
import { gitTokenField } from '../gitToken';
import { tokenPayload } from '../buildToken';
import { regionalCreate, regionalTemplateMutation } from '../regionalCreate';
import { residencyFor, requestResidency, FAILED_RETRY_MS } from '../templateResidency';
import { finiteInt } from './queryInt';
import { scopeAllows } from '../scopes';
import { readTextCapped } from '../jsonBodyCap';
import { imageRefZ } from '../imageRef';

// Per-org limits for customer-built templates. Admins are unbounded.
// MAX_PER_ORG counts only non-deleted, non-deprecated templates owned by the org.
// MAX_SIZE_MB caps the on-disk ext4 image — keeps a single tenant from blowing up
// host disk. Admins build the cluster-wide images (pt-base, kortix-computer)
// without these limits.
// Per-org base-template quota is TIER-AWARE: orgLimits(orgId).templates resolves
// limits.org_overrides[orgId].templates (set per-org in the admin panel), falling
// back to the limits.org_max_templates default (env PT_ORG_MAX_TEMPLATES). No more
// one-size hardcode — kortix and other orgs get their own tier caps. See config.ts.
// Per-org build SIZE is likewise tier-aware: orgTemplateSizeCapMb(orgId) resolves
// limits.org_overrides[orgId].maxTemplateSizeMb > the org's tier > the
// limits.org_max_template_size_mb default (20480). This is the SOLE per-org
// build-size authority: the from-build/from-image/from-spec zod schemas allow up to
// 512000 MB so an oversize request REACHES this gate and gets the typed
// `template_size_cap_exceeded` error (with max_size_mb) the SDK can map — instead of
// a raw zod `too_big` 400 (the incident's confusing failure). Admins are uncapped
// (maxSizeMb: 0). The 20480 default fits real images (kortix suna-dev ~9.4 GiB);
// raise it per-tier for orgs that need more.
//
// NOTE: raising this raises the ext4 grow-to-fit ceiling of every sandbox built from
// the template, and the scheduler's disk over-provision guard reserves against that
// ceiling — so a tier bump here consumes host disk headroom proportionally.

// Tags that mean "give me whatever's current" (FLOATING_TAGS, imageTag.ts):
// they re-resolve over time and destroy build reproducibility. We reject both
// the template version and the image's tag against that set, and an untagged
// image is `latest`.

// A template delete asks every ready host for a cas.gc so the dead template's
// chunks leave the disk promptly. A host that already had one enqueued this
// recently is skipped: a sweep run again minutes later finds almost nothing new,
// because a chunk younger than the host's 2 h safety window is never swept and
// the host's own 6 h periodic sweep collects the rest. Not skipping was a herd:
// one org deleting a template every minute or two (prod 2026-10-14) put the
// whole fleet's live-set request on the database at once, every time, until
// those requests hit the statement timeout together.
const TEMPLATE_DELETE_GC_COOLDOWN_MIN = 30;
/**
 * How many of a template DELETE's host commands are queued at once. Each
 * enqueue is two round trips on the request pool (8 connections by default),
 * and a delete fans out to (derived children + itself) × ready hosts: 200 warm
 * seeds on 10 hosts was 2,000+ enqueues in one Promise.all (#3623 took them
 * off the serial path), every other request waiting behind them. Four leaves
 * that pool half free; 7 hosts still take two waves, not 21 serial enqueues.
 */
export const TEMPLATE_DELETE_FANOUT = 4;

/** `fn` over `items`, at most `limit` running at once; rejects with the first failure, like Promise.all. */
async function forEachBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// Fully-qualify a Docker image ref to its registry, Docker-CLI style. podman on
// our hosts has no unqualified-search-registries fallback, so a bare `oven/bun`
// or `python` fails the pull silently → the build dies with a confusing error
// 90s in. We resolve the registry up front so what we store == what we pull:
//   python              -> docker.io/library/python      (single name → library/)
//   oven/bun:debian     -> docker.io/oven/bun:debian     (user/repo → docker.io/)
//   ghcr.io/foo/bar     -> ghcr.io/foo/bar               (already has a registry)
//   localhost:5000/x    -> localhost:5000/x              (explicit host)
// A first path segment is a registry iff it contains '.' or ':' or is 'localhost'.
export function qualifyImageRef(ref: string): string {
  const slash = ref.indexOf('/');
  const firstSeg = slash === -1 ? '' : ref.slice(0, slash);
  const isRegistry = firstSeg === 'localhost' || /[.:]/.test(firstSeg);
  if (isRegistry) return ref;                       // already registry-qualified
  if (slash === -1) return `docker.io/library/${ref}`;  // bare name
  return `docker.io/${ref}`;                        // user/repo on Docker Hub
}

// Pick a healthy build host: state='ready', heartbeat fresh (<60s), optionally
// pinned to a region (resolved to DC codes, same as the scheduler) and/or
// excluding one specific host. Extracted out of pickBuildHost so the
// reconciler's template-build host-loss reaper (reconciler.ts,
// reconcileWedgedTemplateBuilds) can pick a REPLACEMENT host for a build whose
// original host went 'lost', using the EXACT same selection query the HTTP
// build endpoints use below — one source of truth for "what counts as a
// healthy build host", not a second copy of this SQL that can drift.
// Returns null (never a Response — there's no HTTP request in scope from the
// reconciler) when no healthy host qualifies.
// Heartbeat freshness tiers for build placement. FRESH is the normal path;
// TOLERANCE is the "missed a few beats" fallback. TOLERANCE must stay below the
// reconciler's HOST_LOST_GRACE_MS (10 min) so we never place on a host the CP
// has already declared lost — pinned by buildHostPick.test.ts.
export const BUILD_HOST_FRESH_S = 60;
export const BUILD_HOST_TOLERANCE_S = 300;

/** Whether a host's agent registered with version 1 or more of a capability. */
const hostHas = (key: string) => sqlExpr.raw(`(CASE WHEN jsonb_typeof(hosts.metadata->'${key}') = 'number' THEN (hosts.metadata->>'${key}')::numeric >= 1 ELSE false END)`);
/** It builds an app without a Dockerfile (host-agent build_railpack.go). */
const HOST_HAS_RAILPACK_SQL = hostHas('railpackV');
/** It can give a build a store of its own (host-agent build_store.go). */
const HOST_HAS_OWN_STORE_SQL = hostHas('ownStoreV');
/** It can pull an image with a login (host-agent registry_login.go). */
const HOST_HAS_LOGIN_SQL = hostHas('registryLoginV');
/** It asks for a repository's token when the build starts (host-agent repo_token.go). */
const HOST_ASKS_TOKEN_SQL = hostHas('repoTokenV');
/** It can keep one folder of a build, for a static site (host-agent build_folder.go). */
const HOST_KEEPS_FOLDER_SQL = hostHas('siteFolderV');
/** Its builds run in VMs, and it can do them (host-agent build_vm_room.go). */
const HOST_BUILDS_IN_VMS_SQL = hostHas('vmBuildV');
const inDatacenters = (h: 'hosts' | 'v', dcs: string[] | null) => (dcs
  ? sqlExpr`${sqlExpr.raw(h)}.region = ANY(ARRAY[${sqlExpr.join(dcs.map((d) => sqlExpr`${d}`), sqlExpr`, `)}]::text[])` : sqlExpr`true`);
/** The host takes builds of its region: any host, or one that builds in VMs when the region does (buildVmHosts.ts). */
const takesBuilds = (dcs: string[] | null) => sqlExpr`hosts.pool = ${GENERAL_POOL} AND ${inDatacenters('hosts', dcs)}
         AND (${HOST_BUILDS_IN_VMS_SQL} OR NOT EXISTS (SELECT 1 FROM hosts v WHERE ${switchesItsRegion('v')} AND ${inDatacenters('v', dcs)}))`;

/**
 * Whether a region cannot build a static site from a repository yet, however long one waits: it has a build host that
 * is there, and none that can keep a folder, not even one that is away.
 */
async function buildsNoSites(region: string | undefined): Promise<boolean> {
  const dcs = region ? resolveRegionToDatacenters(region) : null;
  if (region && !dcs?.length) return false;
  const [has] = await db.execute(sqlExpr`
    SELECT bool_or(hosts.state = 'ready' AND hosts.last_heartbeat > NOW() - (${BUILD_HOST_TOLERANCE_S} || ' seconds')::INTERVAL) AS live,
           bool_or(${HOST_KEEPS_FOLDER_SQL}) AS able
      FROM hosts WHERE hosts.state <> 'gone' AND ${takesBuilds(dcs)}`) as unknown as { live: boolean | null; able: boolean | null }[];
  return has?.live === true && has.able !== true;
}

export async function pickHealthyBuildHost(
  region?: string | null,
  excludeHostId?: string | null,
  // `forMove`: a queued build looking for a host that can run it now
  // (buildMoveTarget). GPU hosts then rank last among the hosts that can, below
  // the free-slot key too: above it, a full host without a GPU hid a GPU host
  // with a free slot. The cordon stays first and nothing is filtered, so a move
  // never leaves a live host's queue for a cordoned or stale host because the
  // healthy ones are full.
  // `railpack`: an app's build that names no Dockerfile. `prefer` puts the hosts
  // that can build one first among the hosts not cordoned; while a fleet is rolled
  // the answer may still be one that cannot. `require` is for a build whose command
  // says Railpack already: it runs on no other host.
  // `ownStore`: a build that must have a store of its own. A host without such
  // stores is never the answer, not at the first pick either. `login`, an image
  // that is pulled with one, is the same, and so are `asksToken`: a queued build whose
  // command does not say its token, and `siteFolder`: a static site's.
  // `orWait`: with no such host in a region whose builds run in VMs only
  // (buildVmHosts.ts), the answer is one that is away. The build waits there as
  // `pending` until another can take it (reconcileQueuedBuilds) or its time is up
  // (reconcileWedgedTemplateBuilds).
  opts: { avoidHostIds?: readonly string[]; forMove?: boolean; railpack?: 'prefer' | 'require'; ownStore?: boolean; login?: boolean; asksToken?: boolean; siteFolder?: boolean; orWait?: boolean } = {},
): Promise<{ id: string; region: string | null; freeSlots: number; cordoned: boolean; railpack: boolean; asksToken: boolean; stale: boolean } | null> {
  const avoid = [...(opts.avoidHostIds ?? [])];
  const dcs = region ? resolveRegionToDatacenters(region) : null;
  if (region && (!dcs || dcs.length === 0)) return null;
  // TWO-TIER liveness. Tier 1 is a fresh heartbeat; tier 2 tolerates a host that
  // has merely missed a few beats.
  //
  // Why: the heartbeat cadence is ~15s and this used to demand < 60s, full stop
  // — so a host-agent restart (every host ROLL does one), a CP<->host blip, or a
  // beat delayed under load made the ONLY answer a hard 503 to the customer with
  // no retry. Kortix saw 6 of those in 14 days and read them as "Platinum build
  // capacity runs out"; there is no capacity check here at all, it was a
  // liveness window failing closed.
  //
  // A build is a 6-9 MINUTE job. Queueing it on a host that missed four beats is
  // strictly better than failing the caller outright: the command waits in
  // host_commands and the agent picks it up the moment it is back, and if the
  // host really is gone the reconciler's host-lost + build-retry paths
  // re-enqueue it elsewhere. The tolerance is deliberately BELOW the reconciler's
  // HOST_LOST_GRACE_MS (10 min) — see the invariant test — so this can never
  // hand a build to a host the CP has already written off.
  // A CORDONED host is one we have already decided not to give new work to, and
  // a build is the heaviest work there is. This query had no cordon filter at
  // all, so builds went on placing there.
  //
  // PROD 2026-08-06: node-4 was cordoned at 13:35:39 for a decayed /dev, and a
  // build was queued to it at 13:37:43 — two minutes later — while .121 and .125
  // sat healthy. It stalled for 45 minutes and was terminalized. Same blind spot
  // as scheduleOnHost(), which also ignored metadata.cordoned until it was fixed
  // for sandbox placement earlier today.
  //
  // PREFERENCE, not exclusion. Ordering cordoned hosts last (rather than
  // filtering them out) fixes the observed bug — never pick a sick host while a
  // healthy one exists — without inventing a new failure mode where a
  // fleet-wide cordon means builds 503 outright. The two-tier liveness below
  // exists for exactly that reason: this path is deliberately reluctant to fail
  // the caller.
  //
  // A DEDICATED pool is an exclusion, not a preference (hostPools.ts): a build
  // names no pool, so it goes to the general fleet like any unpooled create.
  // PROD 2026-10-15: the new fast-pool host (guest kernel 6.8.0-100, the fleet
  // runs 6.8.0-88) had the freshest heartbeat and took Kortix builds within
  // minutes of joining. Each one was ratified with guest_kernel 6.8.0-100 and
  // then failed to boot on every general host ("cold-boot exhausted 3
  // host(s)"), and the builds ate capacity the pool exists to keep free.
  // In order, below the cordon (PROD 2026-10-24, one eu-west host took 8 builds in a row
  // while others sat idle; one waited 73 min for a slot):
  //   1. not a host this build's lineage keeps failing on (buildScheduler.ts);
  //   2. not a GPU host (gpu_total > 0): a build needs no GPU, and the vCPUs and
  //      RAM it holds for minutes there are a GPU create's (scheduler.ts
  //      noGpuRank). A preference, so a fleet of GPU hosts only still builds,
  //      and below 1, so a build does not go back to a host it fails on while a
  //      GPU host is healthy. For a move, below 3 (`forMove` above);
  //   3. a free build slot (slots minus pending + in_progress builds);
  //   4. the fewest open builds;
  //   5. the freshest heartbeat.
  // A host with no free slot is still a valid answer: the build waits there as
  // `pending` and reconcileQueuedBuilds moves it the moment another host frees.
  // Concurrent picks read the same loads, so a parallel burst can land on one
  // host (Development 2026-10-24: 9 parallel builds → 6, 3, 0); the same pass
  // spreads it within one reconciler cycle of BUILD_REBALANCE_AFTER_S.
  const pick = async (withinSeconds: number | null) => {
    const rows = await db.execute(sqlExpr`
      SELECT hosts.id, hosts.region, (${HOST_BUILD_SLOTS_SQL} - load.open)::int AS "freeSlots",
             (COALESCE(hosts.metadata->>'cordoned','') = 'true') AS cordoned,
             ${HOST_HAS_RAILPACK_SQL} AS railpack, ${HOST_ASKS_TOKEN_SQL} AS "asksToken"
        FROM hosts
        CROSS JOIN LATERAL (
          SELECT count(*)::int AS open FROM host_commands hc
           WHERE hc.host_id = hosts.id
             AND hc.status IN ('pending', 'in_progress')
             AND hc.op IN ${BUILD_GATED_OPS_SQL}
        ) load
       WHERE ${withinSeconds === null
          ? switchesItsRegion('hosts')
          : sqlExpr`hosts.state='ready' AND hosts.last_heartbeat > NOW() - (${withinSeconds} || ' seconds')::INTERVAL`}
         AND ${takesBuilds(dcs)}
         ${excludeHostId ? sqlExpr`AND hosts.id <> ${excludeHostId}` : sqlExpr``}
         ${opts.railpack === 'require' ? sqlExpr`AND ${HOST_HAS_RAILPACK_SQL}` : sqlExpr``}
         ${opts.ownStore ? sqlExpr`AND ${HOST_HAS_OWN_STORE_SQL}` : sqlExpr``}
         ${opts.login ? sqlExpr`AND ${HOST_HAS_LOGIN_SQL}` : sqlExpr``}
         ${opts.asksToken ? sqlExpr`AND ${HOST_ASKS_TOKEN_SQL}` : sqlExpr``}
         ${opts.siteFolder ? sqlExpr`AND ${HOST_KEEPS_FOLDER_SQL}` : sqlExpr``}
       ORDER BY (COALESCE(hosts.metadata->>'cordoned','') = 'true') ASC,
                ${opts.railpack ? sqlExpr`${HOST_HAS_RAILPACK_SQL} DESC,` : sqlExpr``}
                ${avoid.length ? sqlExpr`(hosts.id = ANY(ARRAY[${sqlExpr.join(avoid.map((h) => sqlExpr`${h}`), sqlExpr`, `)}]::text[])) ASC,` : sqlExpr``}
                ${opts.forMove ? sqlExpr`` : sqlExpr`(hosts.gpu_total > 0) ASC,`}
                (${HOST_BUILD_SLOTS_SQL} - load.open > 0) DESC,
                ${opts.forMove ? sqlExpr`(hosts.gpu_total > 0) ASC,` : sqlExpr``}
                load.open ASC,
                hosts.last_heartbeat DESC
       LIMIT 1`);
    return (rows as any[])[0] ?? null;
  };
  const fresh = await pick(BUILD_HOST_FRESH_S);
  if (fresh) return { ...fresh, stale: false };
  const stale = await pick(BUILD_HOST_TOLERANCE_S);
  if (stale) {
    console.warn(`[build] no host with a fresh heartbeat; queueing on ${stale.id} `
      + `(last seen within ${BUILD_HOST_TOLERANCE_S}s) instead of 503ing the caller`);
  }
  const answer = stale ?? (opts.orWait ? await pick(null) : null);
  return answer ? { ...answer, stale: true } : null;
}

// Prepaid-credit gate for a build path, mirroring native create
// (api/sandboxes.ts): a build runs podman on the shared build fleet, so an org
// that may not start new compute must not start a build either. The /v1 spend
// gate (server.ts) already refuses a POST from a tombstoned/suspended/over-limit
// org before the handler runs; this adds the one check it does NOT make — the
// prepaid-credit balance — so an ENFORCED org with a $0/negative balance can't
// get a free build in front of the 402 it would hit on create. When enforcement
// is off (the shipped default) creditGateBlockReason returns null for balance,
// so high-volume builders on default settings are unaffected (they still meter).
// Admin builds (cluster-wide/global images) are exempt, like create. Returns a
// Response to short-circuit, or null to proceed. Kept here, not only in the
// middleware, so a future non-/v1 build caller inherits the same floor.
/** Build-context upload URLs per org: 30 at once, then one every 20 s (4,320 a day). */
export const PRESIGN_PACE = Object.freeze({ ratePerS: 1 / 20, burst: 30 });
/** A presign body holds one optional region name. */
export const PRESIGN_BODY_MAX_BYTES = 64 * 1024;

/**
 * New template builds per org: 30 at once, then one every 20 s (180 an hour).
 * Every path that inserts a template row for a build or a derive spends one:
 * from-image, from-spec, from-build, from-git, from-patch, an inline image
 * build, and /derive. The build quota counts only ready and building rows, and
 * a cancel flips its build to failed, so a build→cancel loop wrote a template
 * row and a host command per round with nothing to stop it, and every such row
 * lengthens the lineage scan each build pick runs (buildScheduler.ts
 * lineageOutcomesQuery), for every tenant. Busiest org on prod: 21 templates
 * in an hour (7 days to 2026-11-15).
 *
 * Spent only when the row is inserted: a dedup onto an existing template, a
 * quota refusal or a bad body spends nothing. Admins are not held.
 */
export const BUILD_START_PACE = Object.freeze({ ratePerS: 1 / 20, burst: 30 });
const buildStartKey = (orgId: string) => `build-start:${orgId}`;

/** Spend one build start for a non-admin org. null = go; a number = seconds to wait. */
function takeBuildStart(auth: AuthCtx): number | null {
  if (auth.role === 'admin') return null;
  const d = rateCheck(buildStartKey(auth.orgId), BUILD_START_PACE.ratePerS, BUILD_START_PACE.burst);
  return d.ok ? null : d.retryAfterS;
}

function buildStartPacedResponse(retryAfterS: number): Response {
  return Response.json(
    { error: 'too many template builds started, try again shortly', code: 'rate_limited', retry_after_s: retryAfterS },
    { status: 429, headers: { 'Retry-After': String(retryAfterS) } });
}

/**
 * At the top of a build route: refuse an org with no build start left before
 * any host pick or lineage scan runs, without spending one (the insert does).
 */
function buildStartRefusal(auth: AuthCtx): Response | null {
  if (auth.role === 'admin') return null;
  const wait = takeBuildStart(auth);
  if (wait !== null) return buildStartPacedResponse(wait);
  rateRefund(buildStartKey(auth.orgId), BUILD_START_PACE.burst);
  return null;
}

/** The first default a derive asks for that its org's plan does not allow, or null. */
export function derivedSpecOverPlan(
  orgId: string, body: { default_cpu?: number; default_ram_mb?: number; default_disk_gb?: number },
): { field: 'default_cpu' | 'default_ram_mb' | 'default_disk_gb'; value: number; cap: number } | null {
  const lim = orgSpecLimits(orgId);
  if (body.default_cpu != null && body.default_cpu > lim.maxCpu) return { field: 'default_cpu', value: body.default_cpu, cap: lim.maxCpu };
  if (body.default_ram_mb != null && body.default_ram_mb > lim.maxRamMb) return { field: 'default_ram_mb', value: body.default_ram_mb, cap: lim.maxRamMb };
  if (body.default_disk_gb != null && body.default_disk_gb > lim.maxDiskGb) return { field: 'default_disk_gb', value: body.default_disk_gb, cap: lim.maxDiskGb };
  return null;
}

async function buildCreditGate(c: Context, auth: AuthCtx): Promise<Response | null> {
  if (auth.role === 'admin') return null;
  const reason = await creditGateBlockReason(auth.orgId);
  if (reason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  if (reason === 'org_suspended') return suspendedResponse(c, auth.orgId);
  if (reason === 'insufficient_credits') {
    return c.json({ error: 'insufficient credits — add credits to build templates', code: 'insufficient_credits' }, 402);
  }
  return null;
}

// Shared prelude for every base-template build path: size cap + cheap collision
// precheck + floating-tag rejection + healthy-host pick. The atomic admission
// transaction below is the sole quota authority: a pre-admission quota read can
// become stale after this collision read and reject an adoption as over quota.
// Returns either the build host row or a Response to short-circuit the handler.
async function pickBuildHost(
  auth: AuthCtx,
  args: { name: string; version: string; image: string; sizeMb: number; region?: string; railpack?: boolean; ownStore?: boolean; login?: boolean; siteFolder?: boolean },
  c?: Context,
): Promise<{ id: string; region: string | null; railpack: boolean; asksToken: boolean } | Response> {
  if (c) {
    const regional = await regionalCreate(c, args.region, true);
    if (regional) return regional;
  }
  if (auth.role !== 'admin') {
    const capMb = orgTemplateSizeCapMb(auth.orgId);
    if (args.sizeMb > capMb) {
      return Response.json({ error: `size_mb exceeds per-org cap of ${capMb} MB`, code: 'template_size_cap_exceeded', max_size_mb: capMb }, { status: 400 });
    }
    // Name collision handling. Two rules:
    //  (1) PER-ORG scope — a template name is unique WITHIN an org, not globally.
    //      Clients use content-addressed names (kortix-default-<hash>,
    //      kortix-tpl-<hash>) that are identical across orgs for identical
    //      content, so a GLOBAL name check made org B's build fail because org A
    //      already built the same-named image (real prod incident: kortix-dev
    //      could not build kortix-default-ccb374fbbeb3 that the kortix org had).
    //      On-disk rootfs is org-prefixed (`<orgId>__<name>`, see the insert
    //      below), so two orgs owning the same name never clash on disk. We match
    //      this org's rows plus admin/global rows (org_id NULL — pt-base etc.).
    //  (2) IDEMPOTENT within the org — a rebuild of a name you already own is a
    //      no-op ADOPT, not an error. Content-addressed names mean an existing
    //      ready/building row under the same name IS the answer: return it (200
    //      ready / 202 building, existing:true) so the caller reuses it instead of
    //      failing the build. Same pattern as /derive. Dead rows (failed/deprecated)
    //      are ignored so a fresh build recovers from a prior failure / reaped swap.
    const [collision] = await db.select().from(templates)
      .where(and(
        eq(templates.name, args.name),
        or(eq(templates.orgId, auth.orgId), isNull(templates.orgId)),
        ne(templates.state, 'deprecated'), ne(templates.state, 'failed')))
      .limit(1);
    if (collision) {
      return Response.json(
        { id: collision.id, name: collision.name, state: collision.state, existing: true },
        { status: collision.state === 'ready' ? 200 : 202 });
    }
  }
  if (FLOATING_TAGS.has(args.version.toLowerCase())) {
    return Response.json({ error: 'pin a specific version like "1.0.0"', code: 'floating_tag_rejected', rejected: args.version }, { status: 400 });
  }
  const floating = floatingImageRefusal(args.image);
  if (floating) return Response.json(floating, { status: 400 });
  // Resolve a PUBLIC region (e.g. eu-west) to its datacenter codes, exactly like
  // the scheduler — hosts store DC codes (nl-ams), so a literal `region = 'eu-west'`
  // match finds nothing and 503s. null region = build anywhere. Delegates to
  // pickHealthyBuildHost (above) for the actual selection query.
  const host = await pickHealthyBuildHost(args.region, null, {
    avoidHostIds: await lineageAvoidHosts(auth.orgId, args.name),
    railpack: args.railpack ? 'prefer' : undefined,
    ownStore: args.ownStore,
    login: args.login,
    siteFolder: args.siteFolder,
    orWait: true,
  });
  if (!host) {
    if (args.siteFolder && await buildsNoSites(args.region)) {
      return Response.json({ error: 'this region cannot build static sites from a repository yet', region: args.region ?? null, code: 'region_unsupported' }, { status: 409 });
    }
    // Retry-After: this is a liveness condition, not a permanent rejection —
    // tell the caller to come back rather than surfacing a dead end.
    return Response.json(
      { error: `no healthy host available for ${args.siteFolder ? 'a static site built from a repository' : args.login ? 'an image that needs a login' : args.ownStore ? 'a build with a store of its own' : 'build'}`, region: args.region ?? null, code: 'unavailable', retry_after_s: 30 },
      { status: 503, headers: { 'Retry-After': '30' } });
  }
  return host;
}

type BaseTemplateAdmission =
  | { kind: 'created' }
  | { kind: 'existing'; template: typeof templates.$inferSelect }
  | { kind: 'quota_exceeded'; used: number; cap: number }
  | { kind: 'paced'; retryAfterS: number };

/**
 * Authoritative admission for every base-template build path. pickBuildHost's
 * earlier collision and quota reads remain cheap prechecks, but they cannot
 * authorize an insert: concurrent requests can all observe the same free slot.
 * This transaction serializes one organization's exact-name recheck, quota
 * count, and insert across every endpoint that consumes the shared quota. The
 * host command stays post-commit so a wakeup never races an invisible row.
 */
async function admitBaseTemplateBuild(
  auth: AuthCtx,
  values: typeof templates.$inferInsert,
  /** The older contract's build of the same image this one replaces (contractRebuild.ts). */
  replaces?: string,
): Promise<BaseTemplateAdmission> {
  if (auth.role !== 'admin' && values.orgId !== auth.orgId) {
    throw new Error('base-template admission org scope does not match the authenticated organization');
  }
  // The template CATALOGUE is global (db/ownership.ts): this whole admission —
  // the per-org build lock, the name-collision check, the quota count and the
  // insert — reads and writes `templates` and nothing else, so it belongs in
  // the global database. On a regional control plane the local copy is a
  // read-only replica; writing it fails with "permission denied for table
  // templates" (observed registering a template on us-east, 2026-09-17).
  return dbGlobal.transaction(async (tx): Promise<BaseTemplateAdmission> => {
    let rebuild: Rebuild | null = null;
    if (auth.role !== 'admin') {
      await tx.execute(sqlExpr`
        SELECT pg_advisory_xact_lock(hashtext(${`template-build:${auth.orgId}`}))
      `);

      const [collision] = await tx.select().from(templates)
        .where(and(
          eq(templates.name, values.name),
          or(eq(templates.orgId, auth.orgId), isNull(templates.orgId)),
          ne(templates.state, 'deprecated'), ne(templates.state, 'failed')))
        .limit(1);
      if (collision) return { kind: 'existing', template: collision };

      const rows = await tx.execute(sqlExpr`
        SELECT count(*)::int AS count FROM templates WHERE org_id = ${auth.orgId} AND ${COUNTS_IN_TEMPLATE_LIMIT}`) as any[];
      const used = Number(rows[0]?.count ?? 0);
      const cap = orgLimits(auth.orgId).templates;
      if (replaces) rebuild = await rebuildOf(tx, auth.orgId, replaces, values.name);
      if (!values.appId && !rebuild && used >= cap) return { kind: 'quota_exceeded', used, cap };
      // Last, so a dedup or a quota refusal spends no build start (BUILD_START_PACE).
      const wait = takeBuildStart(auth);
      if (wait !== null) return { kind: 'paced', retryAfterS: wait };
      if (rebuild?.on_us) await markRebuilt(tx, rebuild.rebuild_of, values.name);
    }

    // The admitting member pays for the build minutes in their per-member
    // total (buildMetering.ts); the org pays either way.
    // A new build starts 'queued': it is a pending command until a host with a
    // free build slot claims it. The host's first log post clears it.
    await tx.insert(templates).values({
      ...values,
      ...(rebuild ? { buildSpec: { ...values.buildSpec as object, ...rebuild } } : {}),
      createdBy: values.createdBy ?? auth.userId ?? null,
      ...(values.state === 'building' && values.buildPhase === undefined ? { buildPhase: 'queued' } : {}),
    });
    return { kind: 'created' };
  });
}

/**
 * Audit an early admission return, then hand the response back.
 *
 * Both branches of baseTemplateAdmissionResponse return BEFORE the handler
 * reaches its own audit(), so on prod every one of them landed as a generic
 * `unaudited_mutation` row: no action, no resource, no metadata — a tombstone.
 * Measured 24 h to 2026-09-23: six dedup 202s, plus the quota 429s inside the
 * 1,012 the safety net no longer records at all.
 *
 * A dedup is not nothing. "Your build was folded into an in-flight one" and
 * "you are at your template quota" are both answers an operator will be asked
 * to reconstruct, and neither was recoverable from the log.
 */
async function auditTemplateAdmission(c: any, admission: BaseTemplateAdmission): Promise<void> {
  if (admission.kind === 'existing') {
    await audit(c, 'template.build_deduped', {
      resourceType: 'template', resourceId: admission.template.id,
      metadata: { state: admission.template.state, existing: true },
    });
  } else if (admission.kind === 'quota_exceeded') {
    await audit(c, 'template.build_refused', {
      resourceType: 'template', resourceId: null, status: 'denied',
      metadata: { reason: 'org_template_quota_exceeded', used: admission.used, cap: admission.cap },
    });
  }
}

function baseTemplateAdmissionResponse(admission: BaseTemplateAdmission): Response | null {
  if (admission.kind === 'existing') {
    const existing = admission.template;
    return Response.json(
      { id: existing.id, name: existing.name, state: existing.state, existing: true },
      { status: existing.state === 'ready' ? 200 : 202 },
    );
  }
  if (admission.kind === 'quota_exceeded') {
    return Response.json({
      error: `org template quota reached (${admission.used}/${admission.cap}); delete an existing template first`,
      code: 'org_template_quota_exceeded',
      quota: admission.cap,
      used: admission.used,
    }, { status: 429 });
  }
  if (admission.kind === 'paced') return buildStartPacedResponse(admission.retryAfterS);
  return null;
}

const CreateBody = z.object({
  // Admin-only global opt-in (org_id NULL). A non-admin is hard-denied by
  // resolveTemplateScope, never silently downgraded. Default: caller's own org.
  global: z.boolean().optional(),
  name: z.string(),
  version: z.string().default('1.0.0'),
  kernelPath: z.string(),
  rootfsPath: z.string(),
  defaultCpu: z.number().int().default(1),
  defaultRamMb: z.number().int().default(512),
  defaultDiskGb: z.number().int().default(2),
  // Optional — auto-computed from rootfsPath if absent. Letting callers supply it
  // lets them assert "I know exactly what rootfs you should be registering".
  contentHash: z.string().optional(),
  // Region pin: null = anywhere. The on-disk rootfs is host-local (v1) so a
  // template registered with region='fr-par' can only be spawned on hosts in
  // fr-par. Cross-region distribution would need image push to an S3 layer
  // we can pull from anywhere — out of scope for v1.
  region: z.string().min(1).max(64).optional(),
  // Optional host pin (legacy templates whose rootfs is host-local). Forces
  // sandboxes from this template onto this host — needed when the rootfs only
  // exists on one host, and (for stateful capture) to keep capture + spawn on
  // the same host until cross-host stateful snapshots ship.
  hostId: z.string().optional(),
  // Stateful capture (experimental, opt-in). 'stateful' → the template is
  // snapshotted WARM and spawns CoW-fork it (see docs/stateful-templates.md).
  capture: z.enum(['none', 'stateful']).default('none'),
  captureCondition: captureCondition.optional(),
  // Capture-builder env (capture=stateful): bakes per-project state (cloned
  // repo, tokens) into the warm snapshot. INHERITED BY EVERY FORK of the
  // template — scope secrets accordingly.
  captureEnv: captureEnv.optional(),
});

// Shape callers pass when they want a template materialized from a spec.
// Mirror of /from-spec body, plus an internal `name` override (auto-derived
// from the spec hash for inline-image flows so identical specs dedupe).
interface ImageSpec {
  base_image: string;
  steps?: unknown[];
  entrypoint?: string | null;
  ready_cmd?: string | null;
  default_cpu?: number;
  default_ram_mb?: number;
  default_disk_gb?: number;
  size_mb?: number;
  region?: string | null;
}

/**
 * Deterministic 16-char hash of the build-affecting fields of a spec. Used as
 * the cache key for inline-image flows: identical specs from any caller hit
 * the same `inline-<hash>` template instead of triggering N parallel builds.
 * Stable JSON via sorted-key replacer so `{a:1,b:2}` and `{b:2,a:1}` collide.
 */
export function hashImageSpec(spec: ImageSpec): string {
  const normalized = {
    base_image: spec.base_image,
    steps: spec.steps ?? [],
    entrypoint: spec.entrypoint ?? null,
    ready_cmd: spec.ready_cmd ?? null,
  };
  const stable = JSON.stringify(normalized, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v);
  return createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

/**
 * Resolve a declarative image spec to a ready template_id. Cache-by-content:
 * specs that hash the same dedupe to one template row (`inline-<hash>`).
 *
 *   - ready    → return immediately
 *   - building → wait (another request triggered the build)
 *   - missing  → build it, wait
 *   - failed   → throw (caller decides whether to retry by changing the spec)
 *   - with flags.inline_guest_contract, a create that finds no ready build for
 *     the current GUEST_CONTRACT but one for an older contract is served that
 *     one at once while the current build runs in the background
 *
 * Used by:
 *   - POST /v1/sandboxes when body.image is present (inline build+boot)
 *   Could be used by future SDK calls that want fire-and-wait semantics.
 */
/** An inline template's capture condition: its spec's ready_cmd when it has one (the warm image is taken once the
 *  image's own service answers), else none (taken as soon as the guest answers). */
export function inlineCaptureCondition(spec: ImageSpec): { cmd: string } | null {
  return spec.ready_cmd ? { cmd: spec.ready_cmd } : null;
}

/** The seed baker's give-up (seedBaker.ts): after 3 unmet captures it sets capture back to none and says so in the
 *  build log. Such a template is never made stateful again here, or a doomed capture would be retried forever. */
export const BAKER_GAVE_UP = 'stateful capture unmet';


// ── THE INLINE LOOKUP CACHE (org setting spawnFewerRoundTrips; off by default) ─
// A create with an image reads its inline template by name (`inline-<hash>`, per
// org) before anything else can use it. That read was never cached, and it waited
// for the credit gate's answer: one more sequential round trip on every such
// create (prod: ~14 ms, and a request-pool connection while it runs). For an org
// with the setting (the route decides, readInlineTemplate `mode`):
//   - the read goes out beside the credit gate (api/sandboxes.ts); the gate still
//     refuses first, and nothing but this read is sent before it has;
//   - a READY row is kept per (org, name) for INLINE_CACHE_MS, aged from when its
//     read was SENT. Only ready rows: building, failed and missing ones take the
//     path they always did, read fresh every time.
// A STALE ENTRY. A ready inline template stops being one only by deprecation (it
// is renamed in the same UPDATE: DELETE /v1/templates/:id, the seed baker's reap,
// the reconciler's retirements). The spawn transaction does not re-check the
// template, so the route re-checks a cached answer with the by-id lookup it makes
// anyway (lookupTemplate, its own 5 s cache): a row that is gone, not ready, or a
// different row reads the inline template again, uncached, as before. A delete in
// THIS process also drops the entry at once (forgetInlineTemplate). What remains
// is the by-id lookup's own window, the one every by-id and by-name create
// already has: a template deprecated on another control plane may still be
// booted for up to 5 s.
const INLINE_CACHE_MS = 5_000;
type InlineHit = { id: string; capture: string | null; gaveUp: boolean; expires: number };
const inlineCache = new Map<string, InlineHit>();

/** The name, scope and cache key a spec's inline template is read under, computed once per create. */
type InlineKey = { hash: string; region: string | null; contract: number; name: string; orgScope: AuthCtx['orgId']; cacheKey: string };
function inlineKey(spec: ImageSpec, auth: AuthCtx): InlineKey {
  const hash = hashImageSpec(spec);
  const region = normalizeToPublicRegion(spec.region) ?? publicRegionForDatacenter(PT_REGION);
  // flags.inline_guest_contract: the guest contract joins the cache key, so a
  // guest-facing template-from-docker.sh change reaches default templates
  // (guestContract.ts). Off, names are what they always were.
  const contract = cfgBool(K.INLINE_GUEST_CONTRACT) ? GUEST_CONTRACT : 0;
  const name = inlineTemplateName(contract ? contractedSpecHash(hash, contract) : hash, region, PT_HOME_REGION);
  // Inline sandbox-image builds (POST /v1/sandboxes with body.image) are always
  // org-scoped — an implementation detail of that org's sandbox, never a global.
  const orgScope = auth.orgId;
  return { hash, region, contract, name, orgScope, cacheKey: `${orgScope ?? '*'}:${name}` };
}

/** resolveImageSpecToTemplate's first read: the row, or (mode 'cached') a ready row kept from an earlier read. */
export type InlineRead = { key: InlineKey; row?: typeof templates.$inferSelect; hit?: InlineHit };

/**
 * Read a spec's inline template by name, as resolveImageSpecToTemplate does
 * first. `off`: exactly that read (an org without spawnFewerRoundTrips).
 * `cached`: a kept ready row if one is under INLINE_CACHE_MS old, else the read,
 * whose ready row is kept. `fresh`: the read, kept (a cached answer that failed
 * its re-check). See THE INLINE LOOKUP CACHE.
 */
export async function readInlineTemplate(spec: ImageSpec, auth: AuthCtx, mode: 'off' | 'cached' | 'fresh'): Promise<InlineRead> {
  const key = inlineKey(spec, auth);
  if (mode === 'cached') {
    const hit = inlineCache.get(key.cacheKey);
    if (hit && hit.expires > Date.now()) return { key, hit };
  }
  const scope = key.orgScope ? eq(templates.orgId, key.orgScope) : sqlExpr`${templates.orgId} IS NULL`;
  const sent = Date.now();
  // Cache lookup: same org + same hash-derived name.
  const [row] = await db.select().from(templates).where(and(eq(templates.name, key.name), scope)).limit(1);
  if (mode !== 'off') {
    if (row?.state === 'ready') {
      if (inlineCache.size >= 10_000) inlineCache.clear();   // unbounded-growth backstop
      inlineCache.set(key.cacheKey, {
        id: row.id, capture: row.capture ?? null, gaveUp: (row.buildLogs ?? '').includes(BAKER_GAVE_UP), expires: sent + INLINE_CACHE_MS,
      });
    } else inlineCache.delete(key.cacheKey);
  }
  return { key, row };
}

/** Drop every kept inline answer naming this template (it was deprecated in this process). */
export function forgetInlineTemplate(templateId: string): void {
  for (const [k, v] of inlineCache) if (v.id === templateId) inlineCache.delete(k);
}

export async function resolveImageSpecToTemplate(
  spec: ImageSpec,
  auth: AuthCtx,
  // read: the route's readInlineTemplate, sent beside its credit gate (spawnFewerRoundTrips); none = read here, uncached.
  opts?: { waitTimeoutMs?: number; read?: Promise<InlineRead> },
): Promise<{ templateId: string; built: boolean; hash: string; cached?: true }> {
  const { key, row: existing, hit } = await (opts?.read ?? readInlineTemplate(spec, auth, 'off'));
  const { hash, region, contract, name, orgScope } = key;
  const scope = orgScope ? eq(templates.orgId, orgScope) : sqlExpr`${templates.orgId} IS NULL`;

  if (hit) {
    // A kept ready row (THE INLINE LOOKUP CACHE): the ready answer below, from what that read saw. The
    // stateful upgrade is sent once per kept row; its statement re-checks capture, as below.
    if (hit.capture === 'none' && !hit.gaveUp && inlineStatefulEnabled(orgScope)) {
      hit.capture = 'stateful';
      void dbGlobal.update(templates).set({ capture: 'stateful', captureCondition: inlineCaptureCondition(spec) as never })
        .where(and(eq(templates.id, hit.id), eq(templates.capture, 'none'),
          sqlExpr`position(${BAKER_GAVE_UP} in coalesce(${templates.buildLogs}, '')) = 0`))
        .catch((e) => console.warn(`[templates] ${hit.id}: making the inline template stateful: ${(e as Error).message}`));
    }
    return { templateId: hit.id, built: false, hash, cached: true };
  }

  const waitMs = opts?.waitTimeoutMs ?? 300_000;
  if (existing?.state === 'ready') {
    // A granted org's inline template built before its grant (capture none) is made stateful in place, off the
    // create's path: the seed baker then captures its warm image, and later creates restore it.
    if (existing.capture === 'none' && !(existing.buildLogs ?? '').includes(BAKER_GAVE_UP) && inlineStatefulEnabled(orgScope)) {
      // The catalogue is global (db/ownership.ts): written through dbGlobal, as admission writes it. Never over the
      // baker's give-up (BAKER_GAVE_UP), re-checked in the statement.
      void dbGlobal.update(templates).set({ capture: 'stateful', captureCondition: inlineCaptureCondition(spec) as never })
        .where(and(eq(templates.id, existing.id), eq(templates.capture, 'none'),
          sqlExpr`position(${BAKER_GAVE_UP} in coalesce(${templates.buildLogs}, '')) = 0`))
        .catch((e) => console.warn(`[templates] ${existing.id}: making the inline template stateful: ${(e as Error).message}`));
    }
    return { templateId: existing.id, built: false, hash };
  }

  // A contract bump must not make a create wait a build (66 s p50, 146 s p90 for
  // a default-image build on prod, 2026-10). Serve the newest ready build of an
  // older contract and build the current one behind it; the next create after
  // that build lands gets it.
  if (contract) {
    const waitKey = `${orgScope}:${name}`;
    const previousNames = previousSpecHashes(hash, contract).map((h) => inlineTemplateName(h, region, PT_HOME_REGION));
    const prevRows = await db.select().from(templates).where(and(
      inArray(templates.name, previousNames), scope, eq(templates.state, 'ready'),
    ));
    const previous = previousNames.map((n) => prevRows.find((r) => r.name === n)).find(Boolean);
    if (previous) {
      const recentFailure = existing?.state === 'failed'
        && Date.now() - new Date(existing.createdAt as any).getTime() < REBUILD_BACKOFF_MS;
      if (!rebuildWaits(waitKey) && (!existing || (existing.state === 'failed' && !recentFailure))) {
        if (existing) await dbGlobal.delete(templates).where(eq(templates.id, existing.id));
        // The same image, by its own spec: a template of such a name that was built from anything else replaces nothing.
        const same = !!previous.buildSpec && hashImageSpec(previous.buildSpec as ImageSpec) === hash;
        void buildInlineTemplate(spec, auth, name, hash, 0, same ? previous.id : undefined).catch((e) => {
          rebuildRefused(waitKey);
          console.warn(`[templates] background build of ${name} for ${orgScope ?? 'global'}: ${(e as Error).message}`);
        });
      }
      return { templateId: previous.id, built: false, hash };
    }
  }

  if (existing) {
    if (existing.state === 'building') {
      const ok = await waitForTemplateReady(existing.id, waitMs, auth);
      if (ok) return { templateId: existing.id, built: true, hash };
      throw new InlineBuildPendingError(existing.id, waitMs);
    }
    if (existing.state === 'failed') {
      // Transient build failures (mirror outage, podman flake) shouldn't trap
      // callers forever. Drop the failed row and fall through to rebuild — if
      // the spec is genuinely broken the rebuild will fail the same way and
      // the next call will see the new failed row.
      await dbGlobal.delete(templates).where(eq(templates.id, existing.id));
    }
  }

  return buildInlineTemplate(spec, auth, name, hash, waitMs);
}

/** Build the inline template `name` and wait up to waitMs for it (0 = return as
 *  soon as the build is admitted and queued). */
async function buildInlineTemplate(
  spec: ImageSpec,
  auth: AuthCtx,
  name: string,
  hash: string,
  waitMs: number,
  replaces?: string,
): Promise<{ templateId: string; built: boolean; hash: string }> {
  const orgScope = auth.orgId;
  const waitFor = async (id: string) => {
    if (waitMs === 0) return { templateId: id, built: true, hash };
    const ok = await waitForTemplateReady(id, waitMs, auth);
    if (ok) return { templateId: id, built: true, hash };
    throw new InlineBuildPendingError(id, waitMs);
  };
  const hostOrErr = await pickBuildHost(auth, {
    name, version: '1.0.0', image: spec.base_image,
    sizeMb: spec.size_mb ?? 1024,
    region: spec.region ?? undefined,
  });
  if (hostOrErr instanceof Response) {
    const responseText = await hostOrErr.text();
    let responseBody: {
      id?: string;
      state?: string;
      existing?: boolean;
    } = {};
    let jsonBody = false;
    try { responseBody = JSON.parse(responseText); jsonBody = !!responseBody && typeof responseBody === 'object'; } catch { /* Preserve the original error below. */ }
    if (responseBody.existing && responseBody.id) {
      if (responseBody.state === 'ready') {
        return { templateId: responseBody.id, built: false, hash };
      }
      if (responseBody.state === 'building') return waitFor(responseBody.id);
    }
    // A 4xx is pickBuildHost refusing the spec (a floating tag, a size over the
    // org cap): the caller's to fix, so it keeps its status and body.
    if (hostOrErr.status >= 400 && hostOrErr.status < 500 && jsonBody) {
      throw new InlineSpecRejectedError(hostOrErr.status, responseBody as Record<string, unknown>);
    }
    throw new Error(`No build host: ${responseText}`);
  }
  const host = hostOrErr;

  const tplId = `tpl_${ulid()}`;
  // Lowercase the dir name — podman uses it as part of the image tag and
  // rejects uppercase (orgId ULIDs are uppercase by convention). ULIDs are
  // case-insensitive in semantics so this stays unique.
  const tplDirName = templateDirName(orgScope, name);
  const rootfsPath = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;

  const admission = await admitBaseTemplateBuild(auth, {
    id: tplId,
    orgId: orgScope,
    name, version: '1.0.0',
    region: spec.region ?? host.region ?? null,
    kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
    rootfsPath,
    // Pin to the build host — rootfs is host-local (v1, no shared storage).
    // Sandboxes from this template MUST schedule onto this host or the boot
    // will fail-start trying to mount a rootfs that isn't there. Null on a
    // regional control plane: the catalogue is global and this host is not in
    // it, so the row would be rejected outright (templateHostPin.ts). The
    // build is routed by its host command, and a chunked template clears the
    // pin the moment its manifest lands.
    hostId: pinnableHostId(host.id),
    defaultCpu: spec.default_cpu ?? 1,
    defaultRamMb: spec.default_ram_mb ?? 512,
    defaultDiskGb: spec.default_disk_gb ?? 2,
    state: 'building',
    image: spec.base_image,
    entrypoint: spec.entrypoint ?? null,
    readyCmd: spec.ready_cmd ?? null,
    buildSpec: spec as unknown,
    buildLogs: '',
    // A granted org's inline image captures a warm memory image (inlineStatefulEnabled); else none, as before.
    ...(inlineStatefulEnabled(orgScope) ? { capture: 'stateful', captureCondition: inlineCaptureCondition(spec) } : {}),
  }, replaces);
  if (admission.kind === 'existing') {
    const existing = admission.template;
    if (existing.state === 'ready') return { templateId: existing.id, built: false, hash };
    return waitFor(existing.id);
  }
  // The org's template quota or its build pace: the caller's to act on, with the route's own status and body. As a
  // plain Error it reached the create's catch-all as a 502, whose body Cloudflare replaces: every inline-image create
  // of an org at its quota answered "error code: 502" with nothing to say why (Dev, 2026-12-26).
  if (admission.kind === 'quota_exceeded' || admission.kind === 'paced') {
    const response = baseTemplateAdmissionResponse(admission)!;
    throw new InlineSpecRejectedError(response.status, await response.json() as Record<string, unknown>);
  }

  await enqueueHostCommand({
    hostId: host.id, sandboxId: null,
    op: 'template.build_from_spec',
    payload: {
      templateId: tplId, templateName: tplDirName,
      baseImage: spec.base_image, steps: spec.steps ?? [],
      entrypoint: spec.entrypoint ?? null, readyCmd: spec.ready_cmd ?? null,
      sizeMb: spec.size_mb ?? 1024, rootfsPath,
      // Per-org cap enforced on the host against the post-grow size (see
      // /from-image). Inline-image builds on POST /v1/sandboxes route through
      // here, so without it they shared the same bypass. 0 = unlimited admins.
      maxSizeMb: auth.role === 'admin' ? 0 : orgTemplateSizeCapMb(auth.orgId),
      // RUN --mount=type=cache sees only this org's caches (buildCacheScope.ts).
      cacheScope: buildCacheScope(orgScope),
    },
  });

  return waitFor(tplId);
}

/**
 * pickBuildHost refused the spec before any build started, with a 4xx and a
 * JSON body (400 floating_tag_rejected with `rejected`, 400
 * template_size_cap_exceeded with `max_size_mb`). The create answers with that
 * status and body. It used to become a plain Error, and the create answered
 * 502, which Cloudflare replaces with its own "error code: 502" page (prod
 * 2026-11-17, `{"image":{"base_image":"alpine:latest"}}`). A 503 (no healthy
 * host) or an admission refusal is not this.
 */
export class InlineSpecRejectedError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(`inline image spec rejected (${status}): ${typeof body.error === 'string' ? body.error : JSON.stringify(body)}`);
    this.name = 'InlineSpecRejectedError';
  }
}

/** A failed build's error carries at most this much of the end of its log, so
 *  the create's answer stays small however much the build printed. */
export const INLINE_BUILD_LOG_TAIL_CHARS = 4000;

/**
 * The build a create waited for ended `failed`: the image did not build, and
 * its log says why. A wait that ran out is not this; it stays a plain Error.
 * buildLogs is the log's tail, or null when the caller does not own the
 * template (build logs go only to the owning org, see ownsTemplate).
 * hostLost: the reconciler failed it because its build host or build command
 * was lost (RECONCILE_LOST_BUILD), so the image itself may be fine.
 */
/**
 * The build a create waited for had not finished when the wait ran out (or its
 * row went away mid-wait). Nothing failed: a retry of the create resolves the
 * same spec, joins the build if it is still running, or starts it again. The
 * create answers this as a retryable 503 so the caller's SDK retries, instead of
 * the 502 it used to be, whose body Cloudflare replaces with its own page.
 */
export class InlineBuildPendingError extends Error {
  constructor(readonly templateId: string, readonly waitedMs: number) {
    super(`Template ${templateId} did not reach ready within ${waitedMs}ms`);
    this.name = 'InlineBuildPendingError';
  }
}

export class InlineBuildFailedError extends Error {
  constructor(readonly templateId: string, readonly buildLogs: string | null, readonly hostLost = false) {
    super(`Template ${templateId} build failed`);
    this.name = 'InlineBuildFailedError';
  }
}

/** The reconciler's terminal lines for a build that lost its host or its
 *  command, or that its host never started (reconciler.ts appends them at the
 *  end of build_logs): our failure, not the image's. A build that went silent
 *  while its host stayed up ("[reconcile] build produced no output ...") is not
 *  one of these: a RUN that hangs does that. templates.reconcile-lost-build.test.ts
 *  holds this to the reconciler's wording. */
export const RECONCILE_LOST_BUILD = /\n\[reconcile(\] (build host|build wedged|no build host) |: build delivered but no heartbeat )/;

/** Local-DB poll until template reaches `ready` (true) or `failed` (throws
 *  InlineBuildFailedError). false = the row is gone or the wait ran out. 500ms
 *  tick is fine here — builds take 30s+ so polling cost is negligible. */
async function waitForTemplateReady(tplId: string, timeoutMs: number, auth: AuthCtx): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db.select({ state: templates.state }).from(templates).where(eq(templates.id, tplId)).limit(1);
    if (!row) return false;
    if (row.state === 'ready') return true;
    if (row.state === 'failed') {
      // Only the tail crosses the wire: a build log runs to tens of KiB.
      const [failed] = await db.select({
        orgId: templates.orgId,
        tail: sqlExpr<string | null>`right(${templates.buildLogs}, ${INLINE_BUILD_LOG_TAIL_CHARS})`,
      }).from(templates).where(eq(templates.id, tplId)).limit(1);
      const tail = failed?.tail ?? '';
      throw new InlineBuildFailedError(tplId, failed && ownsTemplate(auth, failed) ? tail : null,
        RECONCILE_LOST_BUILD.test(tail));
    }
    await Bun.sleep(500);
  }
  return false;
}

// Compute SHA-256 of a file by streaming chunks. Used to fingerprint rootfs
// images so callers can verify a template is byte-identical to what they expect.
async function fileSha256(path: string): Promise<string | null> {
  try {
    const fh = await open(path, 'r');
    const hasher = createHash('sha256');
    const buf = new Uint8Array(1024 * 1024);   // 1 MiB chunks
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hasher.update(buf.subarray(0, bytesRead));
    }
    await fh.close();
    return hasher.digest('hex');
  } catch { return null; }   // file missing / unreadable — leave content_hash null
}

// Build internals — `buildLogs` (redacted build output) and `buildSpec` (the
// recipe) — are sensitive. Return them ONLY to the owning org or a super-admin,
// so a global (vendor-owned) template can't leak its build details to other
// tenants. Strictly per-org build-log scoping.
const ownsTemplate = (auth: AuthCtx, tpl: { orgId: string | null }) =>
  auth.role === 'admin' || (tpl.orgId != null && tpl.orgId === auth.orgId);

// resolveTemplateScope — THE single decision point for a new template's owner.
// Default is the caller's OWN org (scoped: visible only to that org). GLOBAL
// (org_id NULL — visible to and usable by EVERY org) is a deliberate,
// platform-admin-only action requested explicitly with `global: true`; it is
// NEVER a side effect of being an admin. A non-admin asking for global is a hard
// 403 (fail-closed), never a silent downgrade — so a global template can never
// originate outside an explicit admin action, and an admin's ordinary template
// is never global by accident. EVERY insert into `templates` MUST take its
// org_id from here — enforced structurally by templates.global-scope-guard.test.ts.
/** Is `name` a cell runner's (pt-celld, or <org>__pt-celld): the template every cell of the org boots? */
export function isCellRunnerName(name: string | null | undefined): boolean {
  return !!(name ?? '').trim() && cellTemplateRefusal('cell', name) === null;
}

export function resolveTemplateScope(c: any, auth: AuthCtx, wantGlobal?: boolean, name?: string | null):
  { orgId: string | null } | { deny: Response } {
  // A runner template is what every cell of the org boots, with its Worker's
  // gateway identity: creating one is Worker access (scopes.ts
  // workerAccessAllowed), on every route that creates a template.
  if (isCellRunnerName(name) && !workerAccessAllowed(auth)) {
    return { deny: c.json(workerScopeRefusal(auth, `a cell runner template ('${name}')`), 403) as unknown as Response };
  }
  if (!wantGlobal) return { orgId: auth.orgId };
  if (auth.role !== 'admin')
    return { deny: err(c, 403, 'global_template_forbidden', 'only platform admins can create global templates') as unknown as Response };
  return { orgId: null };
}

// On-disk rootfs dir for a template. Org-scoped templates live under an
// org-prefixed dir so two orgs can never collide on a name; global templates
// keep the flat layout. Keyed off the RESOLVED scope, not the caller's role —
// so an admin's org-scoped template is prefixed exactly like a tenant's.
export function templateDirName(orgId: string | null, name: string): string {
  return orgId == null ? name : `${orgId}__${name}`.toLowerCase();
}

/**
 * What an app's deploy adds to a build (apps/platform.ts), on the in-process
 * request only: no request body can set it. `env` reaches the build's RUN steps
 * and is never in the image; `envKey` changes whenever it does (host-agent
 * build_env.go) and `secrets` the names marked so. `railpack`: the app names no Dockerfile, so its source may have none.
 * `ownStore`: the build runs in a store of its own, deleted with it, or not at all. `login`: the image is pulled with the
 * login the app has when the pull starts (apps/imageLogin.ts), which goes with a store of its own.
 * `staticDir`, of a git build: only this folder of it is kept, and uploaded (apps/siteFolder.ts). It makes no template.
 */
export type AppBuild = { appId: string; commit: string | null; env: Record<string, string>; envKey: string; secrets: string[]; railpack: boolean; ownStore?: boolean; login?: boolean; staticDir?: string };
const appBuildPayload = (b: AppBuild | undefined) => (b
  ? { appId: b.appId, ...(Object.keys(b.env).length ? { buildEnv: b.env, buildEnvKey: b.envKey, buildSecrets: b.secrets } : {}),
    ...(b.railpack ? { noDockerfile: true } : {}) } : {});

/**
 * Whether an app's build on `host` is Railpack's when the source has no Dockerfile,
 * which its host finds out (host-agent build_railpack.go): it is on every host that
 * can. One that was not rolled yet builds the Dockerfile it finds, or refuses. Said
 * here, and in the command: its retries and moves stay on hosts that can
 * (buildScheduler.ts hostNeeds). One that refuses it for want of Railpack is not the last to try (railpackRetry).
 */
const railpackBuild = (b: AppBuild | undefined, host: { railpack: boolean }): boolean => !!b?.railpack && host.railpack;

/**
 * The Dockerfile a git build of Railpack's names: a path outside the clone from any
 * subdir. A host agent that knows `builder` ignores it. An older one refuses the path
 * before it looks for a framework, so a build that was queued on a host when its agent
 * was rolled back is never built with nixpacks. A context build needs none: such an
 * agent refuses a folder without a Dockerfile.
 */
export const RAILPACK_FENCE = `${'../'.repeat(101)}this-host-agent-cannot-build-every-app-with-railpack`;

/**
 * What the Dockerfile path begins with in the command of a build that must have a store
 * of its own; the path it means follows. A host agent that has such stores takes it off.
 * An older one skips the `store` it does not know, and would build in the store all builds
 * share: it refuses this path instead, as it does RAILPACK_FENCE. An image's reference
 * begins with it for the same reason: it names no image.
 */
export const OWN_STORE_FENCE = `${'../'.repeat(101)}this-host-agent-cannot-give-a-build-its-own-store/`;
/**
 * The same for a static site: a host agent that does not know `staticDir` would make a server of it, and refuses this path.
 * After OWN_STORE_FENCE and before RAILPACK_FENCE, when a command has those (host-agent build_folder.go).
 */
export const SITE_FOLDER_FENCE = `${'../'.repeat(101)}this-host-agent-cannot-keep-a-folder-of-a-build/`;
/** A git build's command, for a static site if its app is one. The host takes neither field without the other. */
const keepingFolder = <P extends { dockerfile: string }>(b: AppBuild | undefined, payload: P) =>
  (b?.staticDir !== undefined ? { ...payload, staticDir: b.staticDir, dockerfile: `${SITE_FOLDER_FENCE}${payload.dockerfile}` } : payload);
/** A git or a context build's command, with a store of its own if its app asks for one. The host takes neither field without the other. */
const inOwnStore = <P extends { dockerfile: string }>(b: AppBuild | undefined, payload: P) =>
  (b?.ownStore ? { ...payload, store: 'own', dockerfile: `${OWN_STORE_FENCE}${payload.dockerfile}` } : payload);
/** The same for an image. */
const imageInOwnStore = <P extends { image: string }>(b: AppBuild | undefined, payload: P) =>
  (b?.ownStore ? { ...payload, store: 'own', image: `${OWN_STORE_FENCE}${payload.image}`, ...(b.login ? { login: true } : {}) } : payload);

/** What changes in an app's build command when a host refused it for want of Railpack (buildScheduler.ts afterRefusal). */
export const railpackRetry = (op: string, payload: { store?: unknown; staticDir?: unknown }): Record<string, string> =>
  ({ builder: 'railpack', ...(op === 'template.build_from_git' ? { dockerfile: `${payload.store === 'own' ? OWN_STORE_FENCE : ''}${payload.staticDir !== undefined ? SITE_FOLDER_FENCE : ''}${RAILPACK_FENCE}` } : {}) });

/**
 * End every build of a template that is queued or runs, and have its host kill
 * it. Returns how many. Found by the template, in the statement that ends it: a
 * retry gives the command a new id (hosts.ts /commands/complete), and a pending
 * one can be claimed, between a look and a write. finished_at makes a late
 * /commands/complete a duplicate, so the reaper and the host change nothing more.
 */
export async function endBuildCommands(tpl: Pick<typeof templates.$inferSelect, 'id' | 'hostId' | 'orgId' | 'createdBy'>): Promise<number> {
  const ended = await db.execute(sqlExpr`
    UPDATE host_commands
       SET status = 'failed', finished_at = NOW(), payload = ${ENDED_PAYLOAD_SQL},
           error_message = 'cancelled by user'
     WHERE op IN ${BUILD_PRODUCING_OPS_SQL}
       AND payload->>'templateId' = ${tpl.id}
       AND status IN ('pending', 'in_progress') AND finished_at IS NULL
     RETURNING id, op, host_id, ${RUN_BEGAN_SQL} AS began`) as any[];
  for (const cmd of ended) {
    const hostId = cmd.host_id ?? tpl.hostId;
    if (hostId) await enqueueHostCommand({ hostId, sandboxId: null, op: 'template.build_cancel', payload: { templateId: tpl.id } });
    // Bill the CPU the build already burned before the SIGKILL. Without this,
    // a start→cancel loop is unmetered free compute on the shared build fleet:
    // the /commands/complete ratify path (hosts.ts) only meters ready /
    // tenant-fault builds, and the finished_at we just set makes a late
    // completion a no-op there. Only a build that was picked up (a never-claimed
    // 'pending' one, or one that still waits for its token or login, burned nothing:
    // RUN_BEGAN_SQL). Wall-clock from there to now; no host-reported
    // active window survives the kill, so wall-clock stands, exactly as it does
    // for an agent too old to report one. Idempotent on the command id, so a
    // concurrent ratify/stall meter never double-bills. Fired off the response
    // path (like ratify): a metering slip must not fail a cancel the user asked for.
    if (cmd.began) {
      void import('../buildMetering').then(({ meterTemplateBuild }) => meterTemplateBuild({
        commandId: cmd.id, op: cmd.op, templateId: tpl.id,
        orgId: tpl.orgId ?? null, userId: tpl.createdBy ?? null,
        pickedAt: new Date(cmd.began), finishedAt: new Date(), outcome: 'cancelled',
      })).catch((e: any) => console.error(`[build-billing] cancel ${cmd.id} not metered: ${e?.message ?? e}`));
    }
  }
  return ended.length;
}

export const templatesRoute = new Hono<{ Variables: { auth: AuthCtx; appBuild?: AppBuild } }>()
  .get('/', async (c) => {
    const auth = c.get('auth');
    // finiteInt, not parseInt: `?limit=abc` was NaN, and drizzle drops a NaN
    // LIMIT/OFFSET (the whole catalogue) instead of failing.
    const limit  = finiteInt(c.req.query('limit'),  { min: 1, max: 200, fallback: 50 })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: 2_000_000_000, fallback: 0 })!;
    const paginated = c.req.query('paginated') === 'true';
    // Org users see: their own templates + global templates (org_id IS NULL).
    // Cookie-session super-admins use the same view (so dashboard org switch
    // actually changes the list); only bare ADMIN_TOKEN can opt into cross-org.
    const adminCrossOrg = isCrossOrgActor(auth) && c.req.query('org_id') === '*';
    // Optional exact-name filter — clients that content-address template names
    // (e.g. per-project seeds) look one up without paginating the whole list.
    const nameFilter = c.req.query('name');
    const scope = adminCrossOrg
      ? sqlExpr`true`
      : sqlExpr`(org_id = ${auth.orgId} OR org_id IS NULL)`;
    // Deprecated rows are internal audit records, including soft-deleted templates.
    // Filter before pagination and reuse the predicate for the total count.
    // A cell's global runner template is only listed to an org that has cells.
    const runners = adminCrossOrg || cellRuntimeEnabled(auth.orgId)
      ? sqlExpr`true`
      : sqlExpr`NOT (org_id IS NULL AND name IN (${sqlExpr.join(cellTemplateAllowlist().map((n) => sqlExpr`${n}`), sqlExpr`, `)}))`;
    // The global GPU templates only to an org with GPU access.
    const gpuOnes = adminCrossOrg ? sqlExpr`true` : gpuTemplateListedSql(auth.orgId);
    const visible = sqlExpr`${scope} AND ${runners} AND ${gpuOnes} AND state <> 'deprecated'`;
    const where = nameFilter ? sqlExpr`${visible} AND name = ${nameFilter}` : visible;
    // A plain list (no limit, offset or paginated) is every template the org can see: it is what
    // `client.templates.list()` in both SDKs, MCP template_list, `pt template ls`, `pt sandbox create`'s default
    // and the dashboard's New-sandbox picker read. It was the 50 newest, so an org with more templates never saw
    // the older ones: prod 2026-11-17, four orgs held 81-952, and pt-base sat at row 72 of 96 behind inline image
    // builds. An org's count is bounded by its template quota (limits.org_max_templates); a row is ~460 bytes.
    // An explicit page still pages, and a cross-org admin read keeps the default page.
    const unpaged = !paginated && !adminCrossOrg
      && c.req.query('limit') === undefined && c.req.query('offset') === undefined;
    // EXCLUDE the multi-KB build_logs blob from the list view. Each row was
    // shipping ~31 KiB of buildLogs that the dashboard's <Templates/> grid
    // never reads — only the (per-template) GET /:id detail page does.
    // 10 templates = 310 KiB removed from the list payload; the templates
    // tab loads ~50× faster on slow connections + no longer spends 50ms
    // serializing strings.
    const listed = db.select({
      id: templates.id, orgId: templates.orgId, name: templates.name,
      version: templates.version, region: templates.region,
      kernelPath: templates.kernelPath, rootfsPath: templates.rootfsPath,
      defaultCpu: templates.defaultCpu, defaultRamMb: templates.defaultRamMb,
      defaultDiskGb: templates.defaultDiskGb,
      state: templates.state, contentHash: templates.contentHash,
      image: templates.image, entrypoint: templates.entrypoint,
      readyCmd: templates.readyCmd,
      // buildSpec (the build recipe) is intentionally NOT shipped in the list:
      // the dashboard grid never reads it, and for global templates it would
      // expose the vendor's recipe to every tenant. buildLogs is likewise out.
      createdAt: templates.createdAt,
    }).from(templates).where(where).orderBy(desc(templates.createdAt), desc(templates.id)).$dynamic();
    const rows = await (unpaged ? listed : listed.limit(limit).offset(offset));
    // Tenant surface shows the STANDARDIZED public region only — never the raw
    // datacenter (nl-ams / fr-par / …), which is a host-local placement detail.
    // Operators see the raw DC in the admin cluster view, not here. Mirrors the
    // sandbox serializer (publicRegionForDatacenter).
    const shaped = (rows as any[]).map((t) => publicTemplate(auth, { ...t, region: publicRegionForDatacenter(t.region) }));
    if (!paginated) return c.json(shaped);
    const r = await db.execute(sqlExpr`SELECT count(*)::int AS count FROM templates WHERE ${where}`);
    const total = Number((r as any[])[0]?.count ?? 0);
    return c.json({ rows: shaped, total, offset, limit, has_more: offset + shaped.length < total });
  })
  .post('/', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const body = CreateBody.parse(await c.req.json());
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    // Floating-tag rejection — see FLOATING_TAGS comment up top. Use the
    // module-level set so a new floating tag is one edit, not four.
    if (FLOATING_TAGS.has(body.version.toLowerCase())) {
      return c.json({
        error: 'floating version not allowed — pin a specific version like "1.0.0"',
        rejected: body.version,
      }, 400);
    }
    const id = `tpl_${ulid()}`;
    // Auto-compute content_hash if caller didn't supply one. If they did, verify it
    // matches the actual file — protects against accidentally registering a different
    // rootfs under the same hash.
    const actualHash = await fileSha256(body.rootfsPath);
    if (body.contentHash && actualHash && body.contentHash !== actualHash) {
      return c.json({ error: 'contentHash mismatch', expected: body.contentHash, actual: actualHash }, 400);
    }
    await dbGlobal.insert(templates).values({
      id, orgId: scope.orgId, name: body.name, version: body.version,
      kernelPath: body.kernelPath, rootfsPath: body.rootfsPath,
      defaultCpu: body.defaultCpu, defaultRamMb: body.defaultRamMb, defaultDiskGb: body.defaultDiskGb,
      state: 'ready',
      region: body.region ?? null,
      hostId: pinnableHostId(body.hostId),
      contentHash: body.contentHash ?? actualHash ?? null,
      capture: body.capture,
      captureCondition: body.captureCondition ?? null,
      captureEnv: body.captureEnv ?? null,
    }).onConflictDoUpdate({ target: templates.id, set: { state: 'ready' } });
    await audit(c, 'template.create', { resourceType: 'template', resourceId: id,
      metadata: { name: body.name, version: body.version, source: 'register', global: scope.orgId === null } });
    return c.json({ id, name: body.name, content_hash: body.contentHash ?? actualHash }, 201);
  })
  // Derive a STATEFUL child template from a ready parent — same rootfs/kernel/
  // manifest (no new build, no arbitrary paths, so org keys can call it), new
  // name + captureCondition + captureEnv. The warm-pool maintain loop sees the
  // new capture='stateful' row and bakes its warm snapshot (stateful-<id>) on
  // every ready host automatically; sandboxes created from it CoW-fork that
  // snapshot. This is how a client bakes per-project state (cloned repo, env)
  // into a sub-second-fork seed. See docs/stateful-templates.md.
  //
  //   POST /v1/templates/:id/derive
  //   { name, capture_condition?, capture_env?, default_cpu?, default_ram_mb?, default_disk_gb? }
  .post('/:id/derive', async (c) => {
    const auth = c.get('auth');
    const parentId = c.req.param('id');
    const body = z.object({
      global: z.boolean().optional(),   // admin-only global; see resolveTemplateScope
      name: z.string().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/),
      capture_condition: captureCondition.optional(),
      // INHERITED BY EVERY FORK of the derived template — scope secrets to the
      // project the seed serves.
      capture_env: captureEnv.optional(),
      default_cpu:     z.number().int().min(1).max(16).optional(),
      default_ram_mb:  z.number().int().min(128).max(32768).optional(),
      default_disk_gb: z.number().int().min(1).max(100).optional(),
    }).parse(await c.req.json());
    // A derived template is baked on the platform's own builder VMs (seedBaker:
    // four slots every tenant shares), at the size asked for here. That needs
    // what a build needs: credit, and sizes inside the org's plan, the same caps
    // a create from it would hit (spec_over_tier_cap, sandboxes.ts overSpecCap).
    if (auth.role !== 'admin') {
      const gate = await buildCreditGate(c, auth);
      if (gate) return gate;
      const paced = buildStartRefusal(auth);
      if (paced) return paced;
      const over = derivedSpecOverPlan(auth.orgId, body);
      if (over) return c.json({
        error: `${over.field}=${over.value} exceeds your plan's per-sandbox limit (${over.cap})`,
        code: 'spec_over_tier_cap', field: over.field, requested: over.value, cap: over.cap,
      }, 400);
    }
    const [parent] = await db.select().from(templates).where(eq(templates.id, parentId)).limit(1);
    if (!parent || (auth.role !== 'admin' && parent.orgId != null && parent.orgId !== auth.orgId)) {
      return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    }
    if (parent.state !== 'ready') {
      return c.json({ error: `parent template is ${parent.state}, not ready` }, 409);
    }
    // A global live browser template (browsers/liveImage.ts) holds a running Chromium in its image
    // and is the browsers service's alone; the keeper deletes it within a day, which would take a
    // child derived from it along (deprecated with its parent). Admins included.
    if (isLiveBrowserTemplate(parent)) {
      return c.json({ error: 'this template is reserved for Platinum Browsers and cannot be derived from', code: 'template_reserved' }, 403);
    }
    // Name collision: callers use content-addressed names (seed-<proj>-<sha>),
    // so an existing ready row under the same name IS the answer — return it.
    // Only in the org the row would land in (names are unique per org,
    // 0013_template_name_per_org.sql): a lookup across every org leaked another
    // org's template id and state for a guessed name, and let a pre-claimed
    // name hand the victim the claimer's row.
    const targetScope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in targetScope) return targetScope.deny;
    const [collision] = await db.select().from(templates).where(and(
      eq(templates.name, body.name),
      targetScope.orgId == null ? isNull(templates.orgId) : eq(templates.orgId, targetScope.orgId),
    )).limit(1);
    if (collision) {
      return c.json({ id: collision.id, name: collision.name, state: collision.state, existing: true },
                    collision.state === 'ready' ? 200 : 409);
    }
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    const id = `tpl_${ulid()}`;
    // Derived seeds don't consume the build quota (no build slot used) but get
    // their own generous cap so a runaway client can't insert unbounded rows.
    // The name recheck, the cap count and the insert run under the org's build
    // lock (admitBaseTemplateBuild's): counted outside any transaction, N
    // parallel derives all read the same count under the cap and all inserted.
    const refused = await dbGlobal.transaction(async (tx): Promise<Response | null> => {
      if (auth.role !== 'admin') {
        await tx.execute(sqlExpr`
          SELECT pg_advisory_xact_lock(hashtext(${`template-build:${auth.orgId}`}))
        `);
        const [dup] = await tx.select({ id: templates.id, name: templates.name, state: templates.state })
          .from(templates).where(and(
            eq(templates.name, body.name),
            scope.orgId == null ? isNull(templates.orgId) : eq(templates.orgId, scope.orgId),
          )).limit(1);
        if (dup) {
          return c.json({ id: dup.id, name: dup.name, state: dup.state, existing: true },
                        dup.state === 'ready' ? 200 : 409);
        }
        const r = await tx.execute(sqlExpr`
          SELECT count(*)::int AS count FROM templates
           WHERE org_id = ${auth.orgId} AND state = 'ready'
             AND build_spec->>'derived_from' IS NOT NULL`) as any[];
        if (Number(r[0]?.count ?? 0) >= 200) {
          return c.json({ error: 'derived template cap reached (200); delete stale seeds first', code: 'derived_template_quota_exceeded' }, 429);
        }
        // After the cap, so a refused derive spends no build start (BUILD_START_PACE).
        const wait = takeBuildStart(auth);
        if (wait !== null) return buildStartPacedResponse(wait);
      }
      await tx.insert(templates).values({
        id,
        orgId: scope.orgId,
        name: body.name,
        version: parent.version,
        region: parent.region,
        kernelPath: parent.kernelPath,
        rootfsPath: parent.rootfsPath,
        hostId: pinnableHostId(parent.hostId),
        defaultCpu: body.default_cpu ?? parent.defaultCpu,
        defaultRamMb: body.default_ram_mb ?? parent.defaultRamMb,
        defaultDiskGb: body.default_disk_gb ?? parent.defaultDiskGb,
        state: 'ready',
        contentHash: parent.contentHash,
        image: parent.image,
        entrypoint: parent.entrypoint,
        readyCmd: parent.readyCmd,
        manifestS3Key: parent.manifestS3Key,
        // Same manifest key, so the same bucket. Left out, the derived row read
        // NULL and every regional control plane resolved it against its own
        // bucket (templateResidency.ts) — 89 ready EU templates on 2026-10-04.
        manifestS3Bucket: parent.manifestS3Bucket,
        manifestSha256: parent.manifestSha256,
        chunkSize: parent.chunkSize,
        totalSizeBytes: parent.totalSizeBytes,
        chunkCount: parent.chunkCount,
        capture: 'stateful',
        captureCondition: body.capture_condition ?? parent.captureCondition,
        captureEnv: body.capture_env ?? null,
        // Same rootfs, so the same single guest kernel it boots on.
        guestKernel: parent.guestKernel,
        buildSpec: { derived_from: parent.id },
      });
      return null;
    });
    if (refused) return refused;
    await audit(c, 'template.derive', { resourceType: 'template', resourceId: id,
      metadata: { name: body.name, parent_id: parent.id, capture: 'stateful' } });
    return c.json({ id, name: body.name, parent_id: parent.id, state: 'ready' }, 201);
  })
  // Build a template from a Docker / OCI image. The control plane inserts a
  // template row with state='building', queues a host_commands entry for the
  // host-agent, and returns 202 with the template id. The host-agent runs
  // template-from-docker.sh (which already exists), then posts back state='ready'
  // (or 'failed' + buildLogs) via the standard commands/complete pipe.
  //
  //   POST /v1/templates/from-image
  //   { name, image, entrypoint?, version?, default_cpu?, default_ram_mb?, default_disk_gb?, size_mb? }
  //
  //   - image: "python:3.13-slim" or "ubuntu:22.04@sha256:..." — must be pinned.
  //   - entrypoint: optional. "sleep infinity" by default. The image's CMD/ENTRYPOINT
  //     is auto-discovered if entrypoint is omitted (see template-from-docker.sh).
  .post('/from-image', async (c) => {
    const auth = c.get('auth');
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    const paced = buildStartRefusal(auth);
    if (paced) return paced;
    const body = z.object({
      global:         z.boolean().optional(),   // admin-only global; see resolveTemplateScope
      name:           z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase + . _ - only'),
      image:          imageRefZ,
      entrypoint:     entrypointFor(auth).optional(),
      version:        z.string().max(TEMPLATE_VERSION_MAX, `at most ${TEMPLATE_VERSION_MAX} characters`).default('1.0.0'),
      default_cpu:    z.number().int().min(1).max(16).default(1),
      default_ram_mb: z.number().int().min(128).max(32768).default(512),
      default_disk_gb:z.number().int().min(1).max(100).default(2),
      size_mb:        z.number().int().min(128).max(512000).default(1024),
      // Region pin. If set, the build runs on a host in that region and the
      // resulting template is region-scoped (since the rootfs is host-local).
      region:         z.string().min(1).max(64).optional(),
      // Stateful capture (opt-in): snapshot the template WARM once its capture
      // condition passes; spawns CoW-fork that running state (docs/templates.md).
      // capture_condition is the spelling /derive, /from-build and /from-spec
      // read. This route read only captureCondition, so a caller using the
      // snake_case name lost the condition without an error, and the bake
      // snapshotted the builder the moment it booted. Both spellings work.
      capture:        z.enum(['none', 'stateful']).default('none'),
      capture_condition: captureCondition.optional(),
      captureCondition: captureCondition.optional(),
      capture_env:    captureEnv.optional(),
    }).parse(await c.req.json());
    // Resolve the registry now so the stored image == the one we pull (podman
    // on the hosts won't auto-qualify a bare `oven/bun` or `python`).
    body.image = qualifyImageRef(body.image);

    const hostOrErr = await pickBuildHost(auth, {
      name: body.name, version: body.version, image: body.image, sizeMb: body.size_mb, region: body.region,
      ownStore: c.get('appBuild')?.ownStore, login: c.get('appBuild')?.login,
    }, c);
    if (hostOrErr instanceof Response) return hostOrErr;
    const host = hostOrErr;

    const tplId = `tpl_${ulid()}`;
    // Org-scoped templates land under org-prefixed dirs so two orgs can't
    // collide on the same template name. Admin/global templates keep the flat
    // /var/platinum/data/templates/<name>/ layout for backwards compat.
    // Lowercased because podman uses this as the image tag and rejects upper
    // (orgId ULIDs are uppercase). ULIDs are case-insensitive, stays unique.
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    scopedEntrypoint(scope.orgId, body.entrypoint);
    const tplDirName = templateDirName(scope.orgId, body.name);
    const expectedRootfs = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;
    const expectedKernel = '/var/platinum/data/templates/_kernel/vmlinux';

    const admission = await admitBaseTemplateBuild(auth, {
      id: tplId,
      orgId: scope.orgId,
      name: body.name,
      version: body.version,
      // Persist the build host's region (or whatever the caller asked for —
      // they're identical here because we filtered the host pick on it).
      region: body.region ?? host.region ?? null,
      kernelPath: expectedKernel,
      rootfsPath: expectedRootfs,
      defaultCpu: body.default_cpu,
      defaultRamMb: body.default_ram_mb,
      defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: body.image,
      entrypoint: body.entrypoint ?? null,
      capture: body.capture,
      captureCondition: body.capture_condition ?? body.captureCondition ?? null,
      captureEnv: body.capture_env ?? null,
      buildLogs: '',
      appId: c.get('appBuild')?.appId ?? null,
    });
    const admissionResponse = baseTemplateAdmissionResponse(admission);
    if (admissionResponse) { await auditTemplateAdmission(c, admission); return admissionResponse; }

    await enqueueHostCommand({
      hostId: host.id,
      sandboxId: null,
      op: 'template.build_from_image',
      payload: imageInOwnStore(c.get('appBuild'), {
        ...(c.get('appBuild')?.login ? { appId: c.get('appBuild')!.appId } : {}),
        templateId: tplId,
        // templateName here = the on-disk dir name (under /var/platinum/data/templates/),
        // which is org-prefixed for non-admin builds to avoid name collisions.
        templateName: tplDirName,
        image: body.image,
        entrypoint: body.entrypoint ?? null,
        sizeMb: body.size_mb,
        // Per-org rootfs cap, enforced on the host against the size the build
        // ACTUALLY needs after auto-grow — closes the under-declare bypass where
        // a small size_mb passes the CP check but a large image grows past the
        // cap. 0 = unlimited for admins (cluster-wide images). See /from-build.
        maxSizeMb: auth.role === 'admin' ? 0 : orgTemplateSizeCapMb(auth.orgId),
        rootfsPath: expectedRootfs,
      }),
    });

    await audit(c, 'template.build', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source: 'image', image: body.image } });
    return c.json({
      id: tplId,
      name: body.name,
      image: body.image,
      state: 'building',
      global: scope.orgId === null,
      message: 'build queued — poll GET /v1/templates to see state=ready (or state=failed with build_logs)',
    }, 202);
  })

  // POST /v1/templates/from-spec — declarative build, E2B parity.
  //
  // Body:
  //   {
  //     name, version?, base_image,
  //     steps: [
  //       { op: "env",      key, value },
  //       { op: "workdir",  path },
  //       { op: "user",     user },
  //       { op: "run",      cmd },                // RUN <cmd>
  //       { op: "pip",      packages: [...] },    // RUN pip install --no-cache-dir ...
  //       { op: "npm",      packages: [...] },    // RUN npm install -g ...
  //       { op: "apt",      packages: [...] },    // RUN apt-get update && apt-get install -y ...
  //       { op: "kernel_modules", profile: "container" }, // full guest module tree for nested containers
  //       { op: "copy",     content_b64, dst, mode? }, // small inline files; large copies → use file upload
  //     ],
  //     entrypoint?, ready_cmd?,
  //     default_cpu?, default_ram_mb?, default_disk_gb?, size_mb?
  //   }
  //
  // host-agent picks up op = "template.build_from_spec", writes the Dockerfile,
  // runs `podman build`, then funnels the resulting local image through the
  // existing template-from-docker.sh script.
  .post('/from-spec', async (c) => {
    const auth = c.get('auth');
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    const paced = buildStartRefusal(auth);
    if (paced) return paced;
    const body = z.object({
      global:         z.boolean().optional(),   // admin-only global; see resolveTemplateScope
      name:           z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/),
      version:        z.string().max(TEMPLATE_VERSION_MAX, `at most ${TEMPLATE_VERSION_MAX} characters`).default('1.0.0'),
      base_image:     imageRefZ,
      steps:          specSteps.default([]),
      entrypoint:     entrypointFor(auth).optional(),
      ready_cmd:      templateCmd.optional(),
      default_cpu:    z.number().int().min(1).max(16).default(1),
      default_ram_mb: z.number().int().min(128).max(32768).default(512),
      default_disk_gb:z.number().int().min(1).max(100).default(2),
      size_mb:        z.number().int().min(128).max(512000).default(1024),
      // Region pin (same semantics as /from-image).
      region:         z.string().min(1).max(64).optional(),
      // Stateful capture, the same three fields /from-build and /derive take.
      // The SDKs' Template.build() posts here, so without them a template
      // built from code could never be captured warm.
      capture:           z.enum(['none', 'stateful']).default('none'),
      capture_condition: captureCondition.optional(),
      capture_env:       captureEnv.optional(),
    }).parse(await c.req.json());
    // Qualify the FROM base so `podman build` resolves it (see from-image).
    body.base_image = qualifyImageRef(body.base_image);

    const hostOrErr = await pickBuildHost(auth, {
      name: body.name, version: body.version, image: body.base_image, sizeMb: body.size_mb, region: body.region,
    }, c);
    if (hostOrErr instanceof Response) return hostOrErr;
    const host = hostOrErr;

    const tplId = `tpl_${ulid()}`;
    // Lowercased — see /from-image comment. podman image tags reject uppercase.
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    scopedEntrypoint(scope.orgId, body.entrypoint);
    const tplDirName = templateDirName(scope.orgId, body.name);
    const rootfsPath = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;
    const admission = await admitBaseTemplateBuild(auth, {
      id: tplId,
      orgId: scope.orgId,
      name: body.name, version: body.version,
      region: body.region ?? host.region ?? null,
      kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
      rootfsPath,
      defaultCpu: body.default_cpu, defaultRamMb: body.default_ram_mb, defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: body.base_image,
      entrypoint: body.entrypoint ?? null,
      readyCmd: body.ready_cmd ?? null,
      capture: body.capture,
      captureCondition: body.capture_condition ?? null,
      captureEnv: body.capture_env ?? null,
      // capture_env stays out of the recipe: it lives in its own column, which
      // the GET strips and masks per scope, while build_spec reaches admin reads.
      buildSpec: { ...body, capture_env: undefined } as unknown,
      buildLogs: '',
    });
    const admissionResponse = baseTemplateAdmissionResponse(admission);
    if (admissionResponse) { await auditTemplateAdmission(c, admission); return admissionResponse; }
    await enqueueHostCommand({
      hostId: host.id, sandboxId: null,
      op: 'template.build_from_spec',
      payload: {
        templateId: tplId, templateName: tplDirName,
        baseImage: body.base_image, steps: body.steps,
        entrypoint: body.entrypoint ?? null, readyCmd: body.ready_cmd ?? null,
        sizeMb: body.size_mb, rootfsPath,
        // Per-org cap enforced on the host against the post-grow size (see
        // /from-image). 0 = unlimited for admins.
        maxSizeMb: auth.role === 'admin' ? 0 : orgTemplateSizeCapMb(auth.orgId),
        // RUN --mount=type=cache sees only this org's caches (buildCacheScope.ts).
        cacheScope: buildCacheScope(scope.orgId),
      },
    });
    await audit(c, 'template.build', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source: 'spec', base_image: body.base_image, steps: body.steps.length } });
    return c.json({
      id: tplId, name: body.name, base_image: body.base_image, steps: body.steps.length, state: 'building',
      message: 'build queued — poll GET /v1/templates for state=ready/failed',
    }, 202);
  })

  // POST /v1/templates/from-build/presign — phase 1 of build-from-context.
  // Build contexts (a .tar.gz with a Dockerfile + baked binaries) are often
  // 100s of MB — too big to push through the API gateway (CDN body caps).
  // So the caller uploads the tar DIRECTLY to object storage via a presigned
  // PUT (no gateway in the path, no size cap), then calls /from-build with the
  // returned key. Same pattern large-artifact builders use.
  .post('/from-build/presign', async (c) => {
    // An upload URL is up to 5 GiB in the platform's bucket, signed with no size
    // and kept until storage.build_context_reap deletes it (off by default). It
    // used to need nothing at all: an org at $0 could mint them at the write
    // budget. Same credit gate as the build it is for, and a per-org pace well
    // above any build pipeline (PRESIGN_PACE).
    const auth = c.get('auth');
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    if (auth.role !== 'admin') {
      const d = rateCheck(`presign:${auth.orgId}`, PRESIGN_PACE.ratePerS, PRESIGN_PACE.burst);
      if (!d.ok) {
        c.header('retry-after', String(d.retryAfterS));
        return c.json({ error: 'too many build uploads requested, try again shortly', code: 'rate_limited' }, 429);
      }
    }
    // Both phases use the same region so the build reads its own object store.
    // An empty body retains the original home-region presign contract.
    // At most a region name: 64 KiB, not Bun's 128 MiB (a text body never
    // met the /v1 JSON cap, which only covers c.req.json()).
    const text = await readTextCapped(c.req.raw, PRESIGN_BODY_MAX_BYTES);
    const body = z.object({ region: z.string().min(1).max(64).optional() }).parse(text ? JSON.parse(text) : {});
    const regional = await regionalCreate(c, body.region, true);
    if (regional) return regional;
    const s3 = s3Cfg();
    if (!s3) {
      return c.json({ error: 'from-build requires object storage (PT_S3_* not configured)', code: 'unavailable' }, 503);
    }
    // Bound to this org: /from-build, /from-patch and apps refuse it from any
    // other (buildContextKey.ts).
    const contextS3Key = mintBuildContextKey(String(auth.orgId ?? ''));
    // 1h to upload — generous for a multi-100MB context over a slow link.
    // presignObjectUrl, not Bun's presign(): that one 403s for an access key
    // holding a reserved character (Scaleway's key@project form), see s3.ts. Signed for the
    // client-facing endpoint (PT_S3_PUBLIC_ENDPOINT); hosts keep PT_S3_ENDPOINT.
    const uploadUrl = await presignObjectUrl(clientS3Cfg(s3), contextS3Key, { method: 'PUT', expiresIn: 3600 });
    await audit(c, 'template.upload_presigned', { resourceType: 'template',
      metadata: { context_s3_key: contextS3Key } });
    return c.json({ context_s3_key: contextS3Key, upload_url: uploadUrl });
  })

  // POST /v1/templates/from-build — phase 2. The context tar is already in S3
  // (uploaded via the presigned URL above); we just register the template +
  // enqueue the host build (download from S3 → podman build → bake microVM via
  // template-from-docker.sh, same path as from-spec). A server-side
  // Dockerfile build, for layered images we can't
  // express as inline from-spec steps (large baked binaries).
  .post('/from-build', async (c) => {
    const auth = c.get('auth');
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    const paced = buildStartRefusal(auth);
    if (paced) return paced;
    const body = z.object({
      global:          z.boolean().optional(),  // admin-only global; see resolveTemplateScope
      name:            z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase + . _ - only'),
      context_s3_key:  buildContextKeyField('must be a build-contexts/ key from /from-build/presign'),
      // Inside the uploaded context, never a ../ or absolute path (LM1, buildPaths.ts).
      dockerfile:      z.string().min(1).max(256).default('Dockerfile').superRefine((v, ctx) => {
        const e = buildPathError(v);
        if (e) ctx.addIssue({ code: z.ZodIssueCode.custom, message: e });
      }),
      // Auto-size (omit → host sizes from the built image) is paired with the
      // host-agent that understands --size-mb auto; until that host roll ships,
      // keep the safe default so an omitted size never reaches an old host as 0.
      // (Auto-size flip happens WITH the host-agent deploy, not before it.)
      size_mb:         z.number().int().min(128).max(512000).default(8192),
      default_cpu:     z.number().int().min(1).max(16).default(1),
      default_ram_mb:  z.number().int().min(128).max(32768).default(512),
      default_disk_gb: z.number().int().min(1).max(100).default(2),
      entrypoint:      entrypointFor(auth).optional(),
      region:          z.string().min(1).max(64).optional(),
      // Stateful capture, same shape as register/derive — lets ANY client mark
      // its built base template warm-bakeable without admin help (parity with
      // what kortix gets via /derive; see docs/stateful-templates.md).
      capture: z.enum(['none', 'stateful']).default('none'),
      capture_condition: captureCondition.optional(),
      capture_env: captureEnv.optional(),
    }).parse(await c.req.json());
    if (isForeignBuildContextKey(auth, body.context_s3_key)) return c.json(FOREIGN_CONTEXT_KEY, 400);

    // sizeMb 0 when omitted → the host auto-sizes; pickBuildHost's cap check is
    // a no-op for 0 (the host enforces maxSizeMb against the computed size).
    const hostOrErr = await pickBuildHost(auth, { name: body.name, version: '1.0.0', image: `build:${body.name}`, sizeMb: body.size_mb ?? 0, region: body.region, railpack: c.get('appBuild')?.railpack, ownStore: c.get('appBuild')?.ownStore }, c);
    if (hostOrErr instanceof Response) return hostOrErr;
    const host = hostOrErr;

    const tplId = `tpl_${ulid()}`;
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    scopedEntrypoint(scope.orgId, body.entrypoint);
    const tplDirName = templateDirName(scope.orgId, body.name);
    const expectedRootfs = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;
    const admission = await admitBaseTemplateBuild(auth, {
      id: tplId,
      orgId: scope.orgId,
      name: body.name, version: '1.0.0',
      region: body.region ?? host.region ?? null,
      kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
      rootfsPath: expectedRootfs,
      defaultCpu: body.default_cpu, defaultRamMb: body.default_ram_mb, defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: `build:${body.name}`,
      entrypoint: body.entrypoint ?? null,
      capture: body.capture,
      captureCondition: body.capture_condition ?? null,
      captureEnv: body.capture_env ?? null,
      buildLogs: '',
      appId: c.get('appBuild')?.appId ?? null,
    });
    const admissionResponse = baseTemplateAdmissionResponse(admission);
    if (admissionResponse) { await auditTemplateAdmission(c, admission); return admissionResponse; }
    await enqueueHostCommand({
      hostId: host.id, sandboxId: null,
      op: 'template.build_from_context',
      payload: inOwnStore(c.get('appBuild'), {
        templateId: tplId, templateName: tplDirName,
        contextS3Key: body.context_s3_key, dockerfile: body.dockerfile, entrypoint: body.entrypoint ?? null,
        // sizeMb 0 → host sizes from the built image. maxSizeMb is the per-org
        // cap (0 = unlimited for admins), enforced on the host against the
        // size actually needed — so auto-sized builds still can't blow it.
        sizeMb: body.size_mb ?? 0,
        maxSizeMb: auth.role === 'admin' ? 0 : orgTemplateSizeCapMb(auth.orgId),
        rootfsPath: expectedRootfs,
        // RUN --mount=type=cache sees only this org's caches (buildCacheScope.ts).
        cacheScope: buildCacheScope(scope.orgId),
        ...appBuildPayload(c.get('appBuild')),
        ...(railpackBuild(c.get('appBuild'), host) ? { builder: 'railpack' } : {}),
      }),
    });
    await audit(c, 'template.build', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source: 'context', context_s3_key: body.context_s3_key, dockerfile: body.dockerfile } });
    return c.json({
      id: tplId, name: body.name, state: 'building',
      message: 'build queued — poll GET /v1/templates for state=ready (or failed with build_logs)',
    }, 202);
  })

  // POST /v1/templates/from-git — clone a PUBLIC git repo on a build host and
  // build it: a Dockerfile if present (or the given path), else nixpacks
  // framework auto-detect, or Railpack for an app (railpackBuild). Mirrors /from-build, minus the S3 context upload.
  // Powers apps' `source:{kind:'git'}` but is a general template primitive.
  .post('/from-git', async (c) => {
    const auth = c.get('auth');
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    const paced = buildStartRefusal(auth);
    if (paced) return paced;
    const body = z.object({
      global:          z.boolean().optional(),  // admin-only global; see resolveTemplateScope
      name:            z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase + . _ - only'),
      repo:            z.string().min(1).max(512).regex(/^https?:\/\/.+/i, 'repo must be an http(s) git URL'),
      ref:             z.string().min(1).max(200).optional(),
      subdir:          z.string().max(200).optional(),
      dockerfile:      z.string().min(1).max(256).optional(),
      // Private-repo access token — travels the authenticated internal build
      // channel to the host, injected as x-access-token into the clone. Not
      // persisted on the template row; redacted from build logs on the host.
      token:           gitTokenField().optional(),
      size_mb:         z.number().int().min(128).max(512000).default(8192),
      default_cpu:     z.number().int().min(1).max(16).default(1),
      default_ram_mb:  z.number().int().min(128).max(32768).default(512),
      default_disk_gb: z.number().int().min(1).max(100).default(2),
      region:          z.string().min(1).max(64).optional(),
    }).superRefine((b, ctx) => {
      // LM1 (buildPaths.ts): the subdir, and the dockerfile RELATIVE TO it, must
      // stay inside the clone. `../../Dockerfile` from a monorepo package is fine.
      const sub = b.subdir ? buildPathError(b.subdir) : null;
      if (sub) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['subdir'], message: sub });
      const df = b.dockerfile ? buildPathError(b.dockerfile, sub ? '' : b.subdir ?? '') : null;
      if (df) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dockerfile'], message: df });
    }).parse(await c.req.json());

    const hostOrErr = await pickBuildHost(auth, { name: body.name, version: '1.0.0', image: `git:${body.name}`, sizeMb: body.size_mb ?? 0, region: body.region, railpack: c.get('appBuild')?.railpack, ownStore: c.get('appBuild')?.ownStore, siteFolder: c.get('appBuild')?.staticDir !== undefined }, c);
    if (hostOrErr instanceof Response) return hostOrErr;
    const host = hostOrErr;

    // The build clones the address it was given, a credential in it included. What
    // is kept of it, on the template and in the audit log, is the address alone.
    const shownRepo = plainRepoUrl(body.repo);

    const tplId = `tpl_${ulid()}`;
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    const tplDirName = templateDirName(scope.orgId, body.name);
    const expectedRootfs = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;
    const admission = await admitBaseTemplateBuild(auth, {
      id: tplId,
      orgId: scope.orgId,
      name: body.name, version: '1.0.0',
      region: body.region ?? host.region ?? null,
      kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
      rootfsPath: expectedRootfs,
      defaultCpu: body.default_cpu, defaultRamMb: body.default_ram_mb, defaultDiskGb: body.default_disk_gb,
      state: 'building',
      image: `git:${shownRepo}`.slice(0, 256),
      entrypoint: null,
      capture: 'none',
      captureCondition: null,
      captureEnv: null,
      buildLogs: '',
      appId: c.get('appBuild')?.appId ?? null,
    });
    const admissionResponse = baseTemplateAdmissionResponse(admission);
    if (admissionResponse) { await auditTemplateAdmission(c, admission); return admissionResponse; }
    await enqueueHostCommand({
      hostId: host.id, sandboxId: null,
      op: 'template.build_from_git',
      payload: inOwnStore(c.get('appBuild'), keepingFolder(c.get('appBuild'), {
        templateId: tplId, templateName: tplDirName,
        repo: body.repo, ref: body.ref ?? '', subdir: body.subdir ?? '', dockerfile: body.dockerfile ?? '',
        ...tokenPayload(body.token, host.asksToken),
        sizeMb: body.size_mb ?? 0,
        maxSizeMb: auth.role === 'admin' ? 0 : orgTemplateSizeCapMb(auth.orgId),
        rootfsPath: expectedRootfs,
        // RUN --mount=type=cache sees only this org's caches (buildCacheScope.ts).
        cacheScope: buildCacheScope(scope.orgId),
        commit: c.get('appBuild')?.commit ?? '',
        ...appBuildPayload(c.get('appBuild')),
        ...(railpackBuild(c.get('appBuild'), host) ? { builder: 'railpack', dockerfile: RAILPACK_FENCE } : {}),
      })),
    });
    await audit(c, 'template.build', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source: 'git', repo: shownRepo, ref: body.ref ?? null } });
    return c.json({
      id: tplId, name: body.name, state: 'building',
      message: 'build queued — poll GET /v1/templates for state=ready (or failed with build_logs)',
    }, 202);
  })

  // POST /v1/templates/from-patch — general file-patch fast path (NO podman
  // rebuild). Derive the NEW template (body.name) from a PREDECESSOR template's
  // rootfs by replacing the given files in place + re-chunking to CAS — seconds
  // instead of a multi-minute rebuild. Each file's content is uploaded as .gz via
  // /from-build/presign; pass the returned keys + their absolute guest paths and
  // (optional) octal mode. The predecessor must be a READY, CAS-chunked template
  // the caller can see. GENERAL: any binary/config, any path — the kortix agent
  // binary (one file at /usr/local/bin/kortix-agent) is just one caller. Completes through the SAME
  // host-result handler as a build. Stateful sources inherit capture='stateful'
  // and get a fresh warm-capture (the memory dump still runs the OLD files).
  .post('/from-patch', async (c) => {
    const auth = c.get('auth');
    // A patch runs on the shared build hosts like every other build path, so
    // it is spend-gated like them (it was the one route that skipped this).
    const gate = await buildCreditGate(c, auth);
    if (gate) return gate;
    const paced = buildStartRefusal(auth);
    if (paced) return paced;
    const body = z.object({
      global:               z.boolean().optional(), // admin-only global; see resolveTemplateScope
      name:                 z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase + . _ - only'),
      source_template_name: z.string().min(1).max(64),
      files: z.array(z.object({
        s3_key:     buildContextKeyField('must be a key from /from-build/presign'),
        // Strict allowlist: an absolute path of [A-Za-z0-9._-/] only. The value is
        // interpolated into the host's debugfs patch script, so a permissive check
        // (e.g. just /^\//) would let a newline/space smuggle extra debugfs commands
        // that run as root on the build host. No whitespace, control chars, or `..`.
        guest_path: z.string().min(1).max(512)
          .regex(/^\/[A-Za-z0-9._\-/]+$/, 'guest_path must be a clean absolute path ([A-Za-z0-9._-/] only)')
          .refine((p) => !p.split('/').includes('..'), 'guest_path must not contain ".."'),
        mode:       z.number().int().min(0).max(0o177777).optional(),
      })).min(1).max(32),
    }).parse(await c.req.json());
    if (body.files.some((f) => isForeignBuildContextKey(auth, f.s3_key))) return c.json(FOREIGN_CONTEXT_KEY, 400);

    // Predecessor lookup, scoped to what the caller can see (own org for tenants,
    // anything for admins). Must be READY + CAS-chunked — the patch materializes
    // its rootfs from S3 chunks on the build host.
    const srcConds = [eq(templates.name, body.source_template_name), eq(templates.state, 'ready')];
    if (auth.role !== 'admin') srcConds.push(eq(templates.orgId, auth.orgId));
    const [src] = await db.select().from(templates).where(and(...srcConds)).limit(1);
    if (!src) return c.json({ error: `ready source template "${body.source_template_name}" not found`, code: 'source_not_found' }, 404);
    if (!src.manifestS3Key || !src.totalSizeBytes) {
      return c.json({ error: 'source template has no CAS manifest (not chunked) — patch requires a chunked template', code: 'source_not_chunked' }, 409);
    }

    const hostOrErr = await pickBuildHost(auth, { name: body.name, version: '1.0.0', image: `patch:${body.name}`, sizeMb: 0, region: src.region ?? undefined }, c);
    if (hostOrErr instanceof Response) return hostOrErr;
    const host = hostOrErr;

    const tplId = `tpl_${ulid()}`;
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    const tplDirName = templateDirName(scope.orgId, body.name);
    const expectedRootfs = `/var/platinum/data/templates/${tplDirName}/rootfs.ext4`;
    const admission = await admitBaseTemplateBuild(auth, {
      id: tplId,
      orgId: scope.orgId,
      name: body.name, version: '1.0.0',
      region: src.region ?? host.region ?? null,
      kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
      rootfsPath: expectedRootfs,
      // Same user image → inherit the predecessor's spec verbatim.
      defaultCpu: src.defaultCpu, defaultRamMb: src.defaultRamMb, defaultDiskGb: src.defaultDiskGb,
      state: 'building',
      image: src.image,
      entrypoint: src.entrypoint,
      capture: src.capture,
      captureCondition: src.captureCondition,
      captureEnv: src.captureEnv,
      // Files are replaced inside the source's rootfs; its kernel modules — and
      // so the one guest kernel it boots on — carry over (guestKernel.ts).
      guestKernel: src.guestKernel,
      buildLogs: '',
    });
    const admissionResponse = baseTemplateAdmissionResponse(admission);
    if (admissionResponse) { await auditTemplateAdmission(c, admission); return admissionResponse; }
    await enqueueHostCommand({
      hostId: host.id, sandboxId: null,
      op: 'template.patch',
      payload: {
        templateId: tplId,
        sourceTemplateId: src.id,
        sourceManifestS3Key: src.manifestS3Key,
        sourceTotalSizeBytes: src.totalSizeBytes,
        files: body.files.map((f) => ({ s3Key: f.s3_key, guestPath: f.guest_path, mode: f.mode ?? 0 })),
      },
    });
    await audit(c, 'template.patch', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source_template_id: src.id, files: body.files.length } });
    return c.json({
      id: tplId, name: body.name, state: 'building', source: src.name,
      message: 'template-patch queued — poll GET /v1/templates for state=ready',
    }, 202);
  })

  // Prepare regional object-store residency, not a VM or a host-local rootfs.
  // template_regions belongs to the TARGET CP; a home-DB ready row is not proof.
  .post('/:id/prepare', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl || tpl.state === 'deprecated' || !ownsTemplate(auth, tpl)) {
      return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    }
    const parsed = z.object({ region: z.string().min(1) }).strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'body must contain a public region', code: 'bad_request' }, 400);
    }
    const body = parsed.data;
    if (!isPublicRegion(body.region)) {
      return c.json({ error: 'unknown public region', code: 'bad_request', valid_regions: regionKeys() }, 400);
    }
    if (tpl.state !== 'ready') {
      return c.json({ error: 'template must be ready before preparation', code: 'template_not_ready' }, 409);
    }
    if (!tpl.manifestS3Key) {
      return c.json({ error: 'template has no portable CAS rootfs', code: 'template_not_chunked' }, 409);
    }

    // Recheck the existing create-region grant before reads, queueing or forwarding.
    // The target re-authenticates the original credential and checks ownership again.
    const regional = await regionalCreate(c, body.region);
    if (regional) return regional;
    const residency = await residencyFor(tpl, body.region);
    if (residency.resident) {
      return c.json({ template_id: id, region: body.region, state: 'ready', status: 'ready' }, 200);
    }
    const status = requestResidency(tpl, residency);
    if (status === 'unavailable') {
      return c.json({
        error: 'template cannot be copied to the requested region',
        code: 'template_prepare_unavailable',
        template_id: id,
        region: body.region,
      }, 503);
    }
    const retryAfterMs = status === 'cooling_down' && residency.updatedAt
      ? Math.max(1000, Date.parse(residency.updatedAt) + FAILED_RETRY_MS - Date.now())
      : 15_000;
    await audit(c, 'template.prepare_requested', {
      resourceType: 'template', resourceId: id,
      metadata: { region: body.region, state: residency.state, status },
    });
    c.header('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    return c.json({
      template_id: id,
      region: body.region,
      state: residency.state,
      status,
      retry_after_ms: retryAfterMs,
    }, 202);
  })

  // Materialize one exact, ready CAS template before its first sandbox boot.
  // The host assembles only the immutable rootfs. This route starts no VM and
  // consumes no running-sandbox quota.
  .post('/:id/materialize', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    // Materialization spends fleet disk and I/O. Only the owning org or an
    // admin can request it. Hide foreign and global rows from tenant callers.
    if (!tpl || !ownsTemplate(auth, tpl)) {
      return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    }
    if (tpl.state !== 'ready') {
      return c.json({
        error: 'template must be ready before materialization',
        code: 'template_not_ready',
      }, 409);
    }
    if (!tpl.manifestS3Key || !tpl.rootfsPath) {
      return c.json({
        error: 'template has no portable CAS rootfs',
        code: 'template_not_chunked',
      }, 409);
    }
    const dir = tpl.rootfsPath.match(/\/templates\/([^/]+)\/rootfs\.ext4$/)?.[1];
    if (!dir) {
      return c.json({
        error: 'template rootfs path is invalid',
        code: 'template_rootfs_invalid',
      }, 409);
    }

    const result = await requestTemplateMaterialization(id, {
      cpu: tpl.defaultCpu,
      ramMb: tpl.defaultRamMb,
      diskGb: tpl.defaultDiskGb,
      datacenters: resolveRegionToDatacenters(normalizeToPublicRegion(tpl.region)),
    });
    await audit(c, 'template.materialize_requested', {
      resourceType: 'template',
      resourceId: id,
      metadata: {
        status: result.status,
        queued: result.queued,
        host_id: result.hostId,
        command_id: result.commandId,
      },
    });
    const body = {
      template_id: id,
      status: result.status,
      queued: result.queued,
      ...(result.hostId ? { host_id: result.hostId } : {}),
      ...(result.commandId ? { command_id: result.commandId } : {}),
    };
    if (result.status === 'failed') {
      return c.json({
        ...body,
        error: result.error ?? 'template materialization failed',
        code: 'materialize_failed',
      }, 502);
    }
    if (result.status === 'unavailable') {
      return c.json({
        ...body,
        error: 'no eligible host can materialize this template',
        code: 'materialize_unavailable',
      }, 503);
    }
    return c.json(body, result.status === 'ready' ? 200 : 202);
  })

  // GET /v1/templates/:id — full row INCLUDING build_logs. The list view
  // strips build_logs for size; the detail page calls this when the user
  // clicks into a single template.
  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    // Org-scoped visibility: caller must own the template OR it's global,
    // OR they're a super-admin. Mirrors the list-view filter.
    if (auth.role !== 'admin' && tpl.orgId != null && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    }
    // The template is visible (own-org or global), but its build internals are
    // owner/admin-only — strip them for everyone else (e.g. a tenant viewing a
    // global vendor template) so we don't disclose the build recipe or logs.
    // The capture env and condition too: the env is what a stateful template
    // bakes into its warm snapshot (a cloned repo's token, project secrets),
    // and it was returned whole to every tenant who could see a global one.
    // Standardized public region only — never the raw datacenter (see list view).
    const shaped = publicTemplate(auth, { ...tpl, region: publicRegionForDatacenter(tpl.region) });
    const body: any = ownsTemplate(auth, shaped) ? shaped
      : { ...shaped, buildLogs: null, buildSpec: null, captureEnv: null, captureCondition: null };
    // A credential that cannot write templates (a read-only key, an OAuth
    // templates:read token) sees which capture env names a template bakes, not
    // their values, as sandbox reads return env_var_keys only. A session (no
    // scopes) and a templates:write key still get the values they can set.
    if (Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'templates', 'write')
        && body.captureEnv && typeof body.captureEnv === 'object') {
      body.captureEnv = Object.fromEntries(Object.keys(body.captureEnv).map((k) => [k, null]));
    }
    return c.json(body);
  })

  // PATCH /v1/templates/:id  — edit defaults, version, ready_cmd, entrypoint.
  // The image + rootfs are immutable (would require a rebuild). Org users can
  // only edit their own templates; admins can edit anything (including globals).
  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      version:        z.string().min(1).max(64).optional(),
      default_cpu:    z.number().int().min(1).max(16).optional(),
      default_ram_mb: z.number().int().min(128).max(32768).optional(),
      default_disk_gb:z.number().int().min(1).max(100).optional(),
      ready_cmd:      templateCmd.nullable().optional(),
      entrypoint:     entrypointFor(auth).nullable().optional(),
    }).parse(await c.req.json());
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    if (auth.role !== 'admin' && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'not yours' }, 403);
    }
    scopedEntrypoint(tpl.orgId, body.entrypoint);
    // Editing a runner edits what every cell of the org boots (its entrypoint,
    // its ready command): Worker access, as creating one is.
    if (isCellRunnerName(tpl.name) && !workerAccessAllowed(auth)) {
      return c.json(workerScopeRefusal(auth, `editing a cell runner template ('${tpl.name}')`), 403);
    }
    if (tpl.state === 'building') return c.json({ error: 'cannot edit while building' }, 409);
    if (body.version && FLOATING_TAGS.has(body.version.toLowerCase())) {
      return c.json({ error: 'pin a specific version like "1.0.0"' }, 400);
    }
    const set: Record<string, unknown> = {};
    if (body.version        !== undefined) set.version       = body.version;
    if (body.default_cpu    !== undefined) set.defaultCpu    = body.default_cpu;
    if (body.default_ram_mb !== undefined) set.defaultRamMb  = body.default_ram_mb;
    if (body.default_disk_gb!== undefined) set.defaultDiskGb = body.default_disk_gb;
    if (body.ready_cmd      !== undefined) set.readyCmd      = body.ready_cmd;
    if (body.entrypoint     !== undefined) set.entrypoint    = body.entrypoint;
    if (Object.keys(set).length === 0) return c.json({ error: 'nothing to update' }, 400);
    await dbGlobal.update(templates).set(set).where(eq(templates.id, id));
    // Read back from the same database we just wrote: the regional copy is a
    // replica and can still be a moment behind.
    const [updated] = await dbGlobal.select().from(templates).where(eq(templates.id, id)).limit(1);
    await audit(c, 'template.update', { resourceType: 'template', resourceId: id,
      metadata: { fields: Object.keys(set) } });
    return c.json(updated ? publicTemplate(auth, updated) : updated);
  })

  // POST /v1/templates/:id/cancel  — CANCEL an in-flight build (2026-07-22).
  //
  // Before this, a heavy kortix build ran 30-46 min with no way to stop it: DELETE
  // 409'd 'build_in_progress' the whole time, so a user who kicked off the wrong
  // build (or a wedged one) could only wait out the deadline. Cancel gives them the
  // stop button:
  //   1. Terminalize the live build host_command (status='failed') so the CP's
  //      stuck-in_progress reaper doesn't fight us and /commands/complete's late
  //      arrival is a no-op duplicate.
  //   2. Enqueue template.build_cancel to the BUILD HOST so it SIGKILLs the tracked
  //      build process group (podman → buildah → tar/mkfs). Idempotent host-side:
  //      no live pgroup → 0 killed → still success.
  //   3. Flip the template to 'failed' with a cancel note — which makes it deletable
  //      via the normal DELETE path (state != 'building').
  // Owner/admin scoped, idempotent: cancelling an already-terminal template is a
  // no-op 200 (so a double-click / retry is safe).
  .post('/:id/cancel', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    if (auth.role !== 'admin' && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'not yours' }, 403);
    }
    const regional = await regionalTemplateMutation(c, tpl.region);
    if (regional) return regional;
    // Idempotent: only a still-building template can be cancelled. A ready/failed/
    // deprecated row is already terminal — report the current state, don't error.
    if (tpl.state !== 'building') {
      return c.json({ id, state: tpl.state, cancelled: false, message: 'template is not building — nothing to cancel' });
    }
    const ended = await endBuildCommands(tpl);
    // Flip the template to failed with a cancel note so it's now deletable. Guard
    // on state='building' so we never clobber a build that raced to ready/failed in
    // the meantime, and never resurrect a deprecated row.
    const flipped = await dbGlobal.update(templates).set({
      state: 'failed',
      buildLogs: sqlExpr`COALESCE(NULLIF(build_logs, ''), '') || E'\n[cancel] build cancelled by user — process killed on the host; template is now deletable.'` as any,
      buildPhase: 'cancelled',
    }).where(and(eq(templates.id, id), eq(templates.state, 'building')))
      .returning({ id: templates.id });
    await audit(c, 'template.build_cancelled', { resourceType: 'template', resourceId: id,
      metadata: { cancelled: flipped.length > 0, killed_command: ended > 0 } });
    return c.json({ id, state: 'failed', cancelled: flipped.length > 0, killedCommand: ended > 0 });
  })

  // DELETE /v1/templates/:id  — org users can delete their own templates to free
  // up quota; admins can delete anything. Refuses if any non-deleted sandbox is
  // still bound to this template (otherwise sandboxes orphan with broken refs).
  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [tpl] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
    if (!tpl) return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    // Admins can delete any template; non-admin can only delete their own org's.
    if (auth.role !== 'admin' && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'not yours' }, 403);
    }
    const regional = await regionalTemplateMutation(c, tpl.region);
    if (regional) return regional;
    // Refuse while a build is actually in flight. Deprecating a building row
    // frees its name, and the rootfs dir is derived from the name — a same-name
    // rebuild would race the still-running build writing the SAME
    // /var/platinum/data/templates/<dir>/rootfs.ext4. Gate on the host command,
    // not on state='building' alone: a stuck row whose build command already
    // went terminal (host lost, visibility timeout) has nothing running and
    // must stay deletable — DELETE is the only escape hatch while builds have
    // no cancel op. commands/complete refuses to ratify deprecated rows, so a
    // corpse delete can't be resurrected by a zombie completion either.
    if (tpl.state === 'building') {
      const act = await db.execute(sqlExpr`
        SELECT 1 FROM host_commands
         WHERE op IN ${BUILD_PRODUCING_OPS_SQL}
           AND payload->>'templateId' = ${id}
           AND status IN ('pending', 'in_progress')
         LIMIT 1`) as any[];
      if (act.length > 0) {
        return c.json({
          error: 'build in progress — wait for it to reach ready/failed before deleting',
          code: 'build_in_progress',
        }, 409);
      }
    }
    // Refuse if sandboxes that could still need this template's ROOTFS reference
    // it. Which rows those are is templatePins.ts's job: an archived box
    // (self-contained tarball, never reads the template) and a never-run
    // failed-start corpse are excluded, and so is a CELL, whose every fresh
    // boot takes the current runner template (SANDBOX_PINS_TEMPLATE_AGAINST_DELETE).
    const r = await db.execute(sqlExpr`
      SELECT count(*)::int AS count FROM sandboxes
       WHERE template_id = ${id} AND ${SANDBOX_PINS_TEMPLATE_AGAINST_DELETE}`) as any[];
    const using = Number(r[0]?.count ?? 0);
    if (using > 0) {
      return c.json({ error: `template still in use by ${using} sandbox(es); delete those first`, code: 'template_in_use', in_use: using }, 409);
    }
    // Mark deprecated (soft delete) so historical sandboxes can still resolve
    // their templateId for billing/audit. Frees up quota.
    //
    // AND free the NAME: callers reference templates by id, but the unique-name
    // collision check (pickBuildHost) matches every row, deprecated included —
    // so without this a deleted template's name stayed reserved forever and you
    // could never rebuild it under the same name (which content-addressed
    // rebuilds, CI, and cache-misses all do). Recreating a
    // deleted snapshot; so must we. Mangle the stored name to keep the row
    // (and its templateId) intact for audit while releasing the original name.
    const freedName = `${tpl.name}__deleted_${id.slice(4, 12)}`;
    await dbGlobal.update(templates).set({ state: 'deprecated', name: freedName }).where(eq(templates.id, id));
    forgetInlineTemplate(id);   // THE INLINE LOOKUP CACHE: this process never serves it again
    // A build no host ever worked on left nothing on any host: it never became
    // ready (so no warm snapshot and no derived child), has no CAS manifest,
    // and no host ever posted /build-logs for it (every accepted post stamps
    // build_last_heartbeat_at, output stamps build_last_output_at, and a build
    // writes its rootfs only after producing output; template.patch works in a
    // temp dir). Deleting one, the tail of a build→cancel loop, sent
    // template.evict, cas.gc and drop_snapshot to every ready host anyway.
    const neverOnAHost = (tpl.state === 'building' || tpl.state === 'failed')
      && !tpl.manifestS3Key && tpl.buildLastHeartbeatAt == null && tpl.buildLastOutputAt == null;
    // Stateful templates carry warm snapshots (snapshot-templates/stateful-<id>)
    // on every host — those dirs are NOT covered by the orphan-template disk
    // reaper (different directory tree), so drop them explicitly.
    // The hosts' commands are independent: queued TEMPLATE_DELETE_FANOUT at a
    // time, not one host after another (see evictRootfs).
    // Each with the burst captures of it the host reports (seedBaker.ts snapshotDropNames): an older agent drops
    // only some of them with it.
    const dropSnapshots = async (tplIds: string[]) => {
      if (!tplIds.length) return;
      const { snapshotDropNames } = await import('../seedBaker');
      const ready = await db.execute(sqlExpr`SELECT id, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps FROM ${hosts} WHERE state = 'ready'`);
      const commands = (ready as any[]).flatMap((h) => tplIds.flatMap((t) => snapshotDropNames(`stateful-${t}`, h.snaps).map((name) => ({ hostId: h.id as string, name }))));
      await forEachBounded(commands, TEMPLATE_DELETE_FANOUT, ({ hostId, name }) => enqueueHostCommand({
        hostId, sandboxId: null,
        op: 'template.drop_snapshot',
        payload: { name },
      }));
    };
    await dropSnapshots(tpl.capture === 'stateful' && !neverOnAHost ? [id] : []);
    // Cascade to DERIVED children (warm seeds). They share this template's
    // rootfsPath — once the parent is deprecated the disk reaper removes the
    // rootfs, and every still-ready child becomes an unbakeable zombie whose
    // builders fail-start forever and starve the maintain loop (caught live
    // 2026-06-11: a deleted parent's seed churned materialize-failed builders
    // on two hosts for hours). Children are re-derivable by construction, so
    // deprecate them with the parent regardless of their sandbox usage —
    // existing sandboxes keep running; only NEW bakes/boots stop.
    const children = await dbGlobal.execute(sqlExpr`
      UPDATE templates
         SET state = 'deprecated',
             name = name || '__parent_deleted_' || ${id.slice(4, 12)}
       WHERE state = 'ready'
         AND build_spec->>'derived_from' = ${id}
       RETURNING id
    `) as any[];
    await dropSnapshots(children.map((r) => r.id));
    // ACTION-BASED disk reclaim (NOT the ≤72h atime cron reaper): the delete
    // itself enqueues the host to rm the now-dead template rootfs dir and cas-gc
    // its orphaned chunks, so a delete PROPAGATES TO DISK right away. Runs in the
    // BACKGROUND — this handler returns as soon as the commands are queued; the
    // host reclaims async. Idempotent + fail-safe: template.evict no-ops where the
    // dir is absent; only a deprecated, live-sandbox-free template reaches here
    // (the `using>0` guard above), and derived children share this same rootfs
    // dir, so one evict covers them. A still-running sandbox's rootfs is a
    // SEPARATE reflinked inode in vms/<id> that survives the template-dir removal.
    const evictRootfs = async () => {
      if (neverOnAHost) return;
      const dir = tpl.rootfsPath?.match(/\/templates\/([^/]+)\/[^/]+$/)?.[1];
      if (!dir || dir === '_kernel') return;
      // THE DIR MAY NOT BE THIS TEMPLATE'S TO EVICT. A derived child (/derive,
      // warm seeds) shares its PARENT's rootfs dir; deleting the child while
      // the parent is still ready used to evict the parent's rootfs on every
      // host. Measured on dev 2026-09-05 19:36Z: deleting the derived warm
      // template kortix-ci-v14-… enqueued template.evict for
      // org_…__kortix-ci-v11-…-base, the host removed it ("chunks kept"), the
      // chunks had never reached S3 (upload cancelled at build time), and the
      // next create on the still-`ready` parent failed with "rootfs missing on
      // this host". The dir is evicted only when no other live template still
      // resolves to it.
      const sharers = await db.execute(sqlExpr`
        SELECT id FROM templates
         WHERE id <> ${id}
           AND state IN ('ready', 'building')
           AND rootfs_path LIKE ${`%/templates/${dir}/%`}
         LIMIT 1`) as any[];
      if (sharers.length > 0) {
        console.log(`[templates] delete ${id}: rootfs dir ${dir} still owned by live template ${sharers[0].id} — not evicted`);
        return;
      }
      const ready = await db.execute(sqlExpr`SELECT id FROM ${hosts} WHERE state = 'ready'`) as any[];
      const recentlySwept = new Set((await db.execute(sqlExpr`
        SELECT DISTINCT host_id FROM host_commands
         WHERE op = 'cas.gc'
           AND created_at > now() - make_interval(mins => ${TEMPLATE_DELETE_GC_COOLDOWN_MIN})`) as any[])
        .map((r) => r.host_id));
      // TEMPLATE_DELETE_FANOUT hosts at a time; on one host the evict is queued
      // before its cas.gc. One host after another, each enqueue two round
      // trips, made the delete itself slow: prod 2026-11-19, 819 deletes in
      // 12 h, p90 963 ms, 28 over 3 s and one 10.6 s (an org deleting templates
      // in a loop), with 7 ready hosts and 3 enqueues each for a stateful template.
      await forEachBounded(ready, TEMPLATE_DELETE_FANOUT, async (h) => {
        await enqueueHostCommand({ hostId: h.id, sandboxId: null, op: 'template.evict', payload: { name: dir } });
        if (!recentlySwept.has(h.id)) {
          await enqueueHostCommand({ hostId: h.id, sandboxId: null, op: 'cas.gc', payload: {} });
        }
      });
    };
    await evictRootfs();
    await audit(c, 'template.delete', { resourceType: 'template', resourceId: id,
      metadata: { derived_deprecated: children.length } });
    return c.json({ id, state: 'deprecated', derived_deprecated: children.length });
  })

  // Promote a snapshot into a reusable template.
  // POST /v1/templates/from-snapshot { snapshot_id, name, version }
  .post('/from-snapshot', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    const body = (await c.req.json()) as { snapshot_id: string; name: string; version?: string; global?: boolean };
    const scope = resolveTemplateScope(c, auth, body.global, body.name);
    if ('deny' in scope) return scope.deny;
    const [snap] = await db.select().from(snapshots).where(eq(snapshots.id, body.snapshot_id)).limit(1);
    if (!snap) return c.json({ error: 'snapshot not found' }, 404);
    // A snapshot of a sealed browser's sandbox holds that profile's state (browsers/sealedSandbox.ts).
    const { browserSandboxSealed, sealedRefusal } = await import('../browsers/sealedSandbox');
    if (snap.sandboxId && await browserSandboxSealed(snap.sandboxId)) {
      const refusal = sealedRefusal('making a template from its snapshot');
      return c.json(refusal.body, refusal.status);
    }
    // The snapshot's manifest_key is the on-disk path; rootfs lives next to it.
    const tplId = `tpl_${ulid()}`;
    const rootfsPath = (snap as any).manifestKey ?? `/var/platinum/data/snapshots/${snap.sandboxId}/${snap.id}/rootfs-template.ext4`;
    const kernelPath = '/var/platinum/data/templates/_kernel/vmlinux';
    await dbGlobal.insert(templates).values({
      id: tplId, orgId: scope.orgId, name: body.name, version: body.version ?? '1.0.0',
      kernelPath, rootfsPath,
      defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2,
      state: 'ready',
    });
    await audit(c, 'template.create', { resourceType: 'template', resourceId: tplId,
      metadata: { name: body.name, source: 'snapshot', snapshot_id: body.snapshot_id } });
    return c.json({ id: tplId, name: body.name, fromSnapshot: body.snapshot_id }, 201);
  });
