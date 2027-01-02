// Platinum Browsers: a browser is one sandbox running Chromium (headless, or headful on a virtual
// display when asked), plus a row naming it.
//
// Every sandbox operation goes through the real /v1/sandboxes route in-process
// (internalRequest), so quota, credits, metering, audit, pause and delete are
// the sandbox layer's, unchanged. This module only adds what a browser needs on
// top: the template pin, waiting until Chromium's CDP endpoint answers, the
// CDP URL, and a status read off the sandbox's state.

import { createHash } from 'node:crypto';
import type { CreateCommit } from '../createCommit';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, like, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { forfeitUnbilled, startBilling, startBillingSql } from '../billingHold';
import { isUpstream } from './upstream';
import { hosts, sandboxes, templates } from '../db/schema';
import { browserProfiles, browsers } from './schema';
import { browserSealedById, whenFullCdpSealed } from './sealedSandbox';
import { dbGlobal } from '../db/global';
import { internalRequest, type ServiceMetadata } from '../compat/core/dispatch';
import { EXPOSE_FAST_COLUMNS, invalidateSbx, mintExposedPortUrl, mintFromExposure, type ExposureRow } from '../api/sandboxes';
import { orgScope } from '../api/_helpers';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import { openStartUrl, startUrlProblem } from './startUrl';
import { publicApiUrl } from '../publicUrl';
import { mintToken, SIGN_PATH, webBotAuthConfigured } from './webBotAuth';
import { scopeAllows } from '../scopes';
import { browserAgentCompatEnabled } from '../config';
import { AGENT_COMPAT_ENV } from './image';
import { LIFETIME_COLS, idleTimeoutFor, lifetimeCreateBody, lifetimeInputError, lifetimeView, restartClock, type OnExpire } from './limits';
import { browserUsage, usageWanted } from './usage';
import { egressCountryForRegion, landingRegionFor, normalizeToPublicRegion, publicRegionForDatacenter, resolveRegionToDatacenters } from '../regions';
import { GENERAL_POOL } from '../hostPools';
import { PT_REGION } from '../cpRegion';
import { servedHere } from '../crossRegionProxy';
import { requestResidency, residencyFor } from '../templateResidency';
import { cpuAllocRatioSql, hostHealthGate, ramAllocRatioSql } from '../scheduler';
import { regionScope } from '../regionSql';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { announceBrowserEvents, browserEventInsert, recordBrowserEvent, type RawBrowserEvent } from './events';
import { auditRaw } from '../audit';
import { LIST_STEP_ENVS } from './image';
import { blockRecoveryCloudflareEnabled, blockRecoveryEnabled, blockRecoveryLadderEnabled, blockRecoveryPerimeterXEnabled, browserAccountsEnabled, browserActionSpeedEnabled, browserReducedMotionEnabled, browserFastReadyEnabled, browserAnswerAtRestoreOn, browserFastClaimEnabled, browserInstantReleaseEnabled, browserVcpu4Anywhere, browserVcpuFor, browserWarmPoolEnabled, browserCamoWave, browserDefaultPlatform, browserHumanLikeEnabled, browserProxySaver, browserProxySaverAds, browserPlatformAutoEnabled, captchaCarryEnabled, captchaClickEnabled, captchaSlideEnabled, captchaSolvingEnabled, exitHostingFilterEnabled, cfgBool, cfgNumber, K, spawnFewerRoundTripsEnabled } from '../config';
import { PT_HOME_REGION, isHomeRegion } from '../cpRegion';
import {
  BROWSER_KINDS, BROWSER_PORT, HEADFUL_SCREEN, HUMAN_ENV, LAUNCH_FLAGS_ENV, envFor, kindOfTemplate, type BrowserKind,
  browserSpec, DEFAULT_BROWSER_VCPU, type BrowserVcpu,
  cdpProbeCmd, cdpProbeOk, oneCdpProbe, proxyListeningCmd, CDP_PROBE_WAIT_MS, CDP_PROBE_EXEC_SLACK_MS, CDP_PROBE_INTERVAL_MS,
  CDP_READY_TIMEOUT_MS, SANDBOX_RUNNING_TIMEOUT_MS, SANDBOX_RUNNING_POLL_MS, WBA_CONFIG, wbaReadyCmd,
  ACTION_SPEED_ENV, REDUCED_MOTION_ENV, FAST_READY_ENV, CAMO_ENV, CAPTCHA_SOLVER_FILE, CAPTCHA_SOLVER_JS, captchaSolverInstallCmd, CDP_ACCESS_ENV, CONSOLE_EVENTS_ENV, consoleEventsMarkCmd, CDP_FILTER_FILE, CDP_FILTER_JS, LAUNCH_DIR, restrictedCdpProbeCmd, restrictedNetCmd, writeRestrictedPolicyCmd, RESTART_CHROMIUM_CMD,
  RESTRICTED_GENERATION, RESTRICTED_LOCK_WAIT_S, RESTRICTED_STATE, RESTRICTED_UPGRADE_EXIT, restrictedMarkCmd, restrictedStateCmd, restrictedUpgradeCmd, restrictedSweepRestartCmd, RESTRICTED_SWEEP_HELD,
  DOH_ENV, SUM_ENV, exitDropCmd, exitReleaseCmd, exitRefuseCmd, exitStateCmd, poolNameProbeCmd, POOL_NAME_PROBE_WAIT_MS, claimViewportCmd,
} from './image';
import {
  checkFingerprintInput, countryPlace, countryZones, fingerprintEnv, fingerprintFor, FingerprintInputError, machineFor, onViewportScreen, parseMachine, pooledScreen, SUPPORTED_COUNTRIES, viewportEnv, viewportError, viewportFitsScreen, viewportWindow, withViewport,
  type Fingerprint, type FingerprintInput, type Machine, type Viewport,
} from './fingerprint';
import type { Geo } from './geo';
import {
  EXIT_ADVICE, PROFILE_EXIT_ADVICE, adHostsCmd, applyProxy, launchFlags, proxyView, resolveProxy, sandboxNetwork, sealUpstream,
  resolvedTarget, type Follow, type ProxyRequest, type ResolvedProxy,
} from './proxy';
import { EXIT_RACE_BUDGET_MS, refusedOutright, startExitRace, type ExitRaceSettled } from './exitRace';
import { attachedView, sealedExtensionRefusal, type AttachedExtension } from './extensions';
import { installExtensions } from './extensionsGuest';
import { freshResidentialExit, profileExitState, recordProfileExitSession, recordProfileExitUnverified, rotateResidentialSession } from './exitSession';
import { describeTarget, hasTargeting, targetFields, targetZone, type ResidentialTarget } from '../residentialTargeting';
import { type Metadata, metadataView, metadataWhere } from './metadata';
import { CaptchaError, captchaView, checkCaptchaCreate, installCaptchaAgent, mintCaptchaToken, preinstallCaptchaAgent, startPreinstalledCaptchaAgent, type CaptchaSettings } from './captcha';
import { platformAutoConfig, type PlatformAutoConfig } from './platformAuto';
import { UNLOCKED_ENV } from './image';
import { browserUnlockedFor, unlockInputOf } from './unlocked';
import { RESTRICTED_ENV_SQL, isCurrent, restrictedRecord } from './restrictedGate';
import { SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage } from './sealedSandbox';
import { AutoError, autoCreateFields, autoView, type AutoState } from './auto';
import { solverConfigured } from './captchaSolver';
import { LEAN_ENV } from './image';
import { browserLeanLaunchEnabled } from '../config';
import { inFlightOnce } from './inflight';
import { waitForCdp } from './cdpWait';
import { finishRecording, reassertHandoffHold, recorderSettings, releasePauseHold, releaseRecorder, settleOpen, startRecorder } from './recordingCollect';
import type { RecorderSettings } from './recordingGuest';
import type { ProfileStep } from './profiles';
import { recordingStore } from './recordingStore';
import { keepLiveTemplates, liveEligible, liveTemplateFor } from './liveImage';
import { notePlace, usualPlace } from './poolPlace';
import { wantsFloorFill } from './preferHosts';
import { CLAIMED_BROWSER, claimPooled, kickWarmPool, noteViewport, poolAdmits, poolBucketOf, poolClass, pooledMachines, usualViewport, type PoolBucket } from './warmPool';
import { pipelinedTransaction } from '../db/pipeline';
import { BFCACHE_ENV } from './image';
import { browserBackForwardCacheEnabled } from '../config';

type BrowserStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleting' | 'deleted';
type Row = typeof browsers.$inferSelect;
type Sbx = { state: string; deletedAt: Date | null; region: string | null; template: string | null;
  cpu?: number | null; sandboxCreatedAt?: Date | null; lifetime?: unknown } | null;

/**
 * The longest a create may take, end to end. initialize() fails a create that is still not ready
 * by then, whatever step it is in, and cleans up its sandbox. The steps' own timeouts add up to
 * about 7.4 minutes: sandbox start 120 s, the proxy check about 100 s, Chromium 90 s, a profile
 * load 90 s, the request signer 45 s. A full profile's load runs inside its own 180 s budget
 * instead (profiles.ts fullLoadBudgetMs, PT_BROWSER_PROFILE_LOAD_BUDGET_MS), which makes about
 * 8.9 minutes. A step that could take longer must fit inside this deadline, or raise it;
 * STARTING_STALE_MS follows.
 */
export const CREATE_DEADLINE_MS = 10 * 60_000;
/**
 * A row still unready this long was left by a create that stopped (its control plane restarted
 * mid-create): the deadline plus a margin for the create's own failure to land. Reads call such
 * a row failed, and the stale-start sweep marks it so. Derived, so the two cannot drift.
 */
export const STARTING_STALE_MS = CREATE_DEADLINE_MS + 5 * 60_000;
let createDeadlineMs = CREATE_DEADLINE_MS;
const INTERRUPTED = 'browser creation was interrupted before Chromium was ready';
export const DEFAULT_CDP_TTL_S = 3600;

export class BrowserError extends Error {
  /** The HTTP status it answers. Never 502 or 504 (upstream.ts): one raised as either is answered
   *  500 with its code, and `upstream` says so. */
  public status: number;
  /** Raised as 502 or 504 (an upstream failed: the proxy's exit, the guest, the sandbox layer). An
   *  idempotent request keeps the retry the SDKs give a 502/504 (api/browsers.ts refusal). */
  public readonly upstream: boolean;
  /** `extra`: fields the refusal's body carries beside `error` and `code` (external_id_taken's `profile_id`). */
  constructor(status: number, public code: string, message: string, public retryAfterS?: number, public extra?: Record<string, unknown>) {
    super(message);
    this.upstream = isUpstream(status);
    this.status = this.upstream ? 500 : status;
  }
}
const notFound = () => new BrowserError(404, 'not_found', 'browser not found');
// The browser API never answers 502 or 504: the edge in front of the API (Cloudflare) swaps those
// bodies for its own page, so a client read 'error code: 502' instead of the code and the reason
// (Dev 2026-12-03, a create with an unreachable proxy). A failure on our side is a 500 with its code.
const initFailed = (why: string) => new BrowserError(500, 'browser_init_failed', `browser failed to start: ${why}`);
// A sandbox-layer refusal (quota, credits, limits) reaches the caller with its own status and code.
// A template still being copied to the browser's region (409 template_not_resident, `state:
// replicating`, the sandbox create's own retry hint) keeps its state and hint, so a client asks the
// same create again instead of reading a failure; `state: failed` reaches it as one.
const passthrough = (res: { status: number; body: any }) => {
  const retryAfterS = typeof res.body?.retry_after_s === 'number' ? res.body.retry_after_s : undefined;
  const extra = typeof res.body?.state === 'string' ? { state: res.body.state, ...(retryAfterS !== undefined ? { retry_after_s: retryAfterS } : {}) } : undefined;
  return new BrowserError(res.status === 502 || res.status === 504 ? 500 : res.status, String(res.body?.code ?? 'sandbox_error'),
    String(res.body?.error ?? `sandbox request failed (${res.status})`), retryAfterS, extra);
};

/** Why a browser is `unresponsive`: its sandbox runs, Chromium does not answer. */
const NOT_ANSWERING = 'Chromium is not answering on its CDP endpoint. The browser restarts by itself '
  + 'within a minute, and the tabs that were open may be lost; retry shortly.';
/** How long a caller waits before asking again after NOT_ANSWERING. */
const NOT_ANSWERING_RETRY_S = 5;

/** A browser handed out before Chromium first answered (a restored create) whose Chromium has
 *  not answered yet: inside the create's own Chromium wait it is still starting, not stuck. */
const stillStarting = (b: Row, now: number) =>
  !b.chromiumAnsweredAt && !!b.readyAt && now - b.readyAt.getTime() < CDP_READY_TIMEOUT_MS;

/** The one place status is decided: the browser's own markers first, then its sandbox's
 *  state, then (when the caller asked the guest) whether Chromium answers. A failed create is
 *  also marked deleted once it is cleaned up (failAndClean), and still reads `failed`, with why. */
function deriveStatus(b: Row, sbx: Sbx, now = Date.now(), cdpAnswers = true): { status: BrowserStatus; lastError: string | null } {
  if (b.failedAt) return { status: 'failed', lastError: b.lastError };
  if (b.deletedAt) {
    // Instant release (deleteBrowser): deleted, and its sandbox not gone yet. Only for an org that has
    // it: every other org reads `deleted` as before.
    const going = !!sbx && !sbx.deletedAt && sbx.state !== 'deleted' && browserInstantReleaseEnabled(b.orgId);
    return { status: going ? 'deleting' : 'deleted', lastError: b.lastError };
  }
  if (!b.readyAt) {
    return now - b.createdAt.getTime() > STARTING_STALE_MS
      ? { status: 'failed', lastError: b.lastError ?? INTERRUPTED }
      : { status: 'starting', lastError: null };
  }
  // The sandbox deleted behind the browser's back takes the profile with it.
  if (!sbx || sbx.deletedAt || sbx.state === 'deleted') return { status: 'deleted', lastError: b.lastError };
  switch (sbx.state) {
    case 'running':
      if (cdpAnswers) return { status: 'running', lastError: null };
      // Nothing restarted: Chromium is still coming up. Once it has answered, or the wait is
      // over, a Chromium that does not answer is unresponsive.
      return stillStarting(b, now) ? { status: 'starting', lastError: null } : { status: 'unresponsive', lastError: NOT_ANSWERING };
    case 'stopping': case 'archiving': return { status: 'pausing', lastError: null };
    case 'stopped': case 'archived': return { status: 'paused', lastError: null };
    case 'failed-start': return { status: 'failed', lastError: b.lastError ?? 'the browser sandbox failed to start' };
    default: return { status: 'resuming', lastError: null };
  }
}

function view(b: Row, sbx: Sbx, cdpAnswers = true) {
  const { status, lastError } = deriveStatus(b, sbx, Date.now(), cdpAnswers);
  return {
    id: b.id, name: b.name, status, sandbox_id: b.sandboxId, headful: kindOfTemplate(sbx?.template) === 'headful',
    region: publicRegionForDatacenter(sbx?.region) ?? b.region, idle_timeout_minutes: b.idleTimeoutMinutes,
    // Its maximum run time (limits.ts): when a running browser is paused, or deleted, by it. A
    // handed-out browser whose Chromium is still starting runs, so its clock does too.
    ...lifetimeView(sbx, status === 'starting' && b.readyAt ? 'running' : status),
    // The proxy as reads show it: never its credentials (proxy.ts proxyView).
    proxy: b.proxy ?? null,
    // The org's own key it signs with; null = the platform's key (or not signing).
    web_bot_auth_key_id: b.webBotAuthKeyId ?? null,
    web_bot_auth: b.webBotAuthTokenHash !== null,
    // CAPTCHA solving (captcha.ts): off, or the mode and the caps in force.
    captcha: captchaView(b.captcha),
    // mode "auto" (auto.ts): the browser picks its egress and moves when a site blocks it.
    mode: b.auto ? 'auto' as const : null,
    auto: autoView(b.auto),
    // Whether it clicks Cloudflare Turnstile checkboxes itself (guest/captcha-solver.cjs), as created.
    solve_captchas: b.solveCaptchas,
    // The org's login credentials it may sign in with (credentials.ts): ids, never a value.
    credential_ids: b.credentialIds ?? [],
    metadata: metadataView(b.metadata),
    // The profile it started from, and whether it saves back into it at every stop (persist.ts).
    profile_id: b.profileId ?? null, persist: b.persist,
    last_persist_at: b.lastPersistAt?.toISOString() ?? null, last_persist_error: b.lastPersistError ?? null,
    // Created with record: true: its running periods are recorded (recordings.ts).
    record: b.record,
    // The page's viewport the create asked for; null: the fingerprint's drawn window.
    viewport: b.viewport ?? null,
    // The extensions it was created with (extensions.ts); left out when none.
    ...(b.extensions?.length ? { extensions: b.extensions } : {}),
    last_error: lastError, created_at: b.createdAt.toISOString(), updated_at: b.updatedAt.toISOString(),
    // How long its create took: from the request (the row is made first) to taking CDP connections.
    started_in_ms: b.readyAt ? Math.max(0, b.readyAt.getTime() - b.createdAt.getTime()) : null,
  };
}
type BrowserView = ReturnType<typeof view>;

const SBX_COLS = { state: sandboxes.state, deletedAt: sandboxes.deletedAt, region: sandboxes.region, template: templates.name, cpu: sandboxes.cpu, ...LIFETIME_COLS };

/** One ask: does Chromium answer inside the guest? A guest that does not answer the exec counts as no.
 *  Reads of one browser while its ask runs share it (inflight.ts): each ask is a node process in
 *  the guest, and a stalled guest holds one for seconds. */
const probeOnce = inFlightOnce<string, boolean>();
function cdpAnswering(sandboxId: string): Promise<boolean> {
  return probeOnce(sandboxId, async () => {
    const { cmd, timeoutMs } = oneCdpProbe();
    try { return cdpProbeOk(await execInvm(sandboxId, cmd, timeoutMs)); }
    catch { return false; }
  });
}

/** Chromium answered: from now on a probe that gets no answer means `unresponsive` (deriveStatus).
 *  Written once per browser; a later answer finds it set. */
async function markAnswered(id: string): Promise<void> {
  await db.update(browsers).set({ chromiumAnsweredAt: new Date() })
    .where(and(eq(browsers.id, id), isNull(browsers.chromiumAnsweredAt)));
}

/** The view a single read returns: a browser whose sandbox runs is asked whether Chromium
 *  answers (one exec into the guest), so a dead server shows as `unresponsive`, not `running`.
 *  A list never asks: one exec per row would make it slow. */
async function checkedView(b: Row, sbx: Sbx) {
  const v = view(b, sbx);
  if (v.status !== 'running' || !b.sandboxId) return v;
  if (!await cdpAnswering(b.sandboxId)) return view(b, sbx, false);
  // Best effort: a read is never failed by it.
  if (!b.chromiumAnsweredAt) await markAnswered(b.id).catch(() => {});
  return v;
}

/** `pooled`: the warm pool's own fill reading the browser it is making (initializeSteps), which is
 *  still pooled; every other read leaves pooled browsers out. */
async function load(auth: AuthCtx, id: string, pooled = false): Promise<{ row: Row; sbx: Sbx }> {
  const [r] = await loadQuery(db, auth, id, pooled);
  if (!r) throw notFound();
  return loaded(r);
}

/** load's read, on `q` (db, or a transaction that sends it with others: a fast claim's, claimFromPool). `id`:
 *  the browser's id, or SQL naming it (warmPool.ts CLAIMED_BROWSER). */
function loadQuery(q: Pick<typeof db, 'select'>, auth: AuthCtx, id: string | SQL, pooled = false) {
  return q.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
    // A pooled browser (warmPool.ts) is no caller's until a create claims it.
    .where(and(eq(browsers.id, id as string), orgScope(auth, browsers), pooled ? isNotNull(browsers.poolKey) : isNull(browsers.poolKey))).limit(1);
}
const loaded = (r: { row: Row; sbx: unknown }): { row: Row; sbx: Sbx } =>
  ({ row: r.row, sbx: (r.sbx as { state?: unknown } | null)?.state ? (r.sbx as NonNullable<Sbx>) : null });

// The route already checked browsers:<action>. The in-process sandbox call acts
// only on this browser's own sandbox, so the key's browsers grant is carried as
// the matching sandboxes grant, never wider.
function sandboxCaller(auth: AuthCtx): AuthCtx {
  if (!Array.isArray(auth.scopes) || auth.scopes.includes('*')) return auth;
  return { ...auth, scopes: [scopeAllows(auth.scopes, 'browsers', 'write') ? 'sandboxes:write' : 'sandboxes:read'] };
}
const sbxCall = (auth: AuthCtx, method: string, path: string, body?: unknown, query?: Record<string, string | number>, service?: ServiceMetadata) =>
  internalRequest<any>(sandboxCaller(auth), method, path, body, query, service);

// ── template ────────────────────────────────────────────────────────────────

/** The template a create runs on. Its region is the one a create that names none inherits. */
type BrowserTemplate = { id: string; name: string; region: string | null; vcpu?: BrowserVcpu };

/** A kind at a size: the default size is BROWSER_KINDS[kind] itself, a bigger one its own template
 *  (image.ts browserSpec). */
const kindSpec = (kind: BrowserKind, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU) => (vcpu === DEFAULT_BROWSER_VCPU ? BROWSER_KINDS[kind] : browserSpec(kind, vcpu));

// Each kind (image.ts BROWSER_KINDS) has its own template and its own earlier recipes; the
// prefixes do not overlap, so one kind's template never serves the other's create.
async function currentTemplate(kind: BrowserKind, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU, keep = false) {
  return keep ? keptTemplate(kind, vcpu) : readCurrentTemplate(kind, vcpu);
}
async function readCurrentTemplate(kind: BrowserKind, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU) {
  const [t] = await db.select({ id: templates.id, state: templates.state, region: templates.region, hostId: templates.hostId }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.name, kindSpec(kind, vcpu).template), inArray(templates.state, ['ready', 'building'])))
    .orderBy(sql`CASE ${templates.state} WHEN 'ready' THEN 0 ELSE 1 END`, desc(templates.createdAt)).limit(1);
  return t ?? null;
}

/**
 * flags.browser_fast_claim (readyTemplate `keep`): the current template of a kind and size, kept
 * TEMPLATE_KEEP_MS from when its read was sent, as a sandbox create keeps its template
 * (templateLookup.ts); read again in the background once half that old, so steady creates never wait for
 * it. Only a ready row is kept: a template still building, or none, is read every time, as before. Reads
 * of one key in flight are shared.
 */
const TEMPLATE_KEEP_MS = 5_000;
type CurrentTemplate = Awaited<ReturnType<typeof readCurrentTemplate>>;
const keptTemplates = new Map<string, { t: CurrentTemplate; at: number }>();
const templateReads = new Map<string, Promise<CurrentTemplate>>();
function keptTemplate(kind: BrowserKind, vcpu: BrowserVcpu): Promise<CurrentTemplate> {
  const key = `${kind}/${vcpu}`;
  const hit = keptTemplates.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < TEMPLATE_KEEP_MS) {
    if (age >= TEMPLATE_KEEP_MS / 2) void readTemplateKept(key, kind, vcpu).catch(() => {});
    return Promise.resolve(hit.t);
  }
  return readTemplateKept(key, kind, vcpu);
}
function readTemplateKept(key: string, kind: BrowserKind, vcpu: BrowserVcpu): Promise<CurrentTemplate> {
  const running = templateReads.get(key);
  if (running) return running;
  const sent = Date.now();
  const p = readCurrentTemplate(kind, vcpu).then((t) => {
    if (t?.state === 'ready') keptTemplates.set(key, { t, at: sent }); else keptTemplates.delete(key);
    return t;
  }).finally(() => { if (templateReads.get(key) === p) templateReads.delete(key); });
  templateReads.set(key, p);
  return p;
}
/** Test seam: forget the kept templates. */
export function __resetKeptTemplatesForTests(): void { keptTemplates.clear(); templateReads.clear(); }
/** Starts the reads readyTemplate(keep) makes for a kind at a size, so they run beside the caller's own. */
function prefetchTemplate(kind: BrowserKind, vcpu: BrowserVcpu): void {
  if (vcpu !== DEFAULT_BROWSER_VCPU) void keptTemplate(kind, vcpu).catch(() => {});
  void keptTemplate(kind, DEFAULT_BROWSER_VCPU).catch(() => {});
}

// The newest ready template of an earlier recipe of this kind (the name carries the recipe,
// image.ts), the image before this one included. The current one is not ready
// when this is asked, so any ready browser template of the kind is an older one.
async function previousTemplate(kind: BrowserKind): Promise<BrowserTemplate | null> {
  const [t] = await db.select({ id: templates.id, name: templates.name, region: templates.region }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.state, 'ready'), or(...BROWSER_KINDS[kind].prefixes.map((p) => like(templates.name, `${p}%`)))))
    .orderBy(desc(templates.createdAt)).limit(1);
  return t ?? null;
}

// Who builds a browser template: the home region only. The template catalogue is global
// (db/ownership.ts), and a build stamps its host's region on the global row (templates.ts), which
// every create that names no region then inherits (sandboxes.ts effectiveRegion). Built from
// another region, every such create would land there, and an org without that region's grant
// would get 403 region_not_enabled. Other regions read the replicated row and only wait.

/** The wait after the first failed build of a kind's current template; each further failure in a
 *  row doubles it, up to FAILED_BUILD_MAX_RETRY_MS. Every attempt pulls a 2-3 GB image. */
export const FAILED_BUILD_RETRY_MS = 10 * 60_000;
export const FAILED_BUILD_MAX_RETRY_MS = 6 * 60 * 60_000;
/** The wait before the next attempt after `failures` failed attempts in a row. */
export function buildRetryMs(failures: number): number {
  return Math.min(FAILED_BUILD_RETRY_MS * 2 ** Math.max(0, failures - 1), FAILED_BUILD_MAX_RETRY_MS);
}
/** Rows read for the failures in a row: past the count that reaches the cap. */
const FAILED_ROWS_READ = 8;
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
/** The last line of a build log: what the build said when it stopped. */
const lastLogLine = (log: string | null) => (log ?? '').trim().split('\n').pop()?.trim().slice(0, 300) || 'no build log';

// An attempt the templates route refused (no healthy build host, for one) leaves no row, so the
// rows cannot count it: this process does, per kind, until a build is accepted or the template
// is ready or building. A failed build leaves a failed row, which every control plane can count.
type Refusals = { count: number; at: number; reason: string };
const refusals = new Map<string, Refusals>();

// The one way a template gets built without an operator asking: the current template of a kind,
// on the home region, when it is missing (never built, or a recipe this deploy changed), or when
// the attempts before failed and buildRetryMs of them has passed since the last. A no-op while it
// is ready or building. Never two at once per kind in this process (the map), nor across control
// planes (the templates route admits one build per global name). Exactly one log line per attempt,
// none for a check that waits. The home region leader's keeper calls it at boot and every
// TEMPLATE_CHECK_MS, switching Browsers on calls it (as the admin who did), and so does a create
// that finds the current template missing. Resolves once the templates route answered.
const upgrading = new Map<string, Promise<void>>();
/** A kind at a size, as the build state below is kept: "headless", "headless@4". */
const sizeKey = (kind: BrowserKind, vcpu: BrowserVcpu) => (vcpu === DEFAULT_BROWSER_VCPU ? kind : `${kind}@${vcpu}`);
function startUpgradeBuild(kind: BrowserKind, as?: AuthCtx, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU): Promise<void> {
  if (!isHomeRegion()) return Promise.resolve();
  const key = sizeKey(kind, vcpu);
  const running = upgrading.get(key);
  if (running) return running;
  const name = kindSpec(kind, vcpu).template;
  const build = (async () => {
    const rows = await db.select({ id: templates.id, state: templates.state, createdAt: templates.createdAt, buildLogs: templates.buildLogs })
      .from(templates).where(and(isNull(templates.orgId), eq(templates.name, name))).orderBy(desc(templates.createdAt)).limit(FAILED_ROWS_READ);
    if (rows[0] && rows[0].state !== 'failed') { refusals.delete(key); return; }
    const failedRows = rows.findIndex((r) => r.state !== 'failed');
    const refused = refusals.get(key);
    const failures = (failedRows === -1 ? rows.length : failedRows) + (refused?.count ?? 0);
    const lastAt = Math.max(rows[0]?.createdAt.getTime() ?? 0, refused?.at ?? 0);
    if (failures > 0 && Date.now() - lastAt < buildRetryMs(failures)) return;
    const last = refused && refused.at >= (rows[0]?.createdAt.getTime() ?? 0) ? refused.reason
      : rows[0] ? `${rows[0].id}: ${lastLogLine(rows[0].buildLogs)}` : '';
    let reason: string | null = null;
    try {
      const auth: AuthCtx = { ...(as ?? { apiKeyId: null }), orgId: as?.orgId || await getAdminOrgId(), role: 'admin' };
      const r = await buildTemplate(auth, kind, vcpu);
      if (r.status >= 400) reason = `the templates route refused it (${r.status}: ${String(r.body?.error ?? JSON.stringify(r.body)).slice(0, 200)})`;
    } catch (e) { reason = `the build request failed (${(e as Error).message})`; }
    if (reason) {
      refusals.set(key, { count: (refused?.count ?? 0) + 1, at: Date.now(), reason });
      console.warn(`[browsers] template ${name}: build attempt ${failures + 1} failed: ${reason}; next attempt in ${minutes(buildRetryMs(failures + 1))}`);
      return;
    }
    refusals.delete(key);
    if (failures) console.warn(`[browsers] template ${name}: building it again, attempt ${failures + 1} after ${failures} failed in a row (last: ${last}); if it fails, the next waits ${minutes(buildRetryMs(failures + 1))}`);
    else console.log(`[browsers] template ${name} is not built; building it`);
  })().catch((e) => console.warn(`[browsers] template ${name}: could not read its builds: ${(e as Error).message}`))
    .finally(() => { upgrading.delete(key); });
  upgrading.set(key, build);
  return build;
}

/** Start the build of every kind's current template that needs one (startUpgradeBuild), as `as`
 *  when given: switching Browsers on passes its admin, so the build's audit row names them. */
export async function buildBrowserTemplates(as?: AuthCtx): Promise<void> {
  const sizes = browserSizesInUse();
  await Promise.all((Object.keys(BROWSER_KINDS) as BrowserKind[]).flatMap((kind) => sizes.map((v) => startUpgradeBuild(kind, as, v))));
}

/** The sizes whose templates are kept built: the 4 vCPU ones (browserSpec) only while an org has 4 vCPU
 *  browsers (config.ts browserVcpuFor), since each is a whole template build and a capture on every host. */
function browserSizesInUse(): BrowserVcpu[] {
  return browserVcpu4Anywhere() ? [DEFAULT_BROWSER_VCPU, 4] : [DEFAULT_BROWSER_VCPU];
}

/** One pass of the keeper: every kind's current template is built before any create asks for it.
 *  The home region's leader only (see above): nothing elsewhere, on a follower, or while Browsers
 *  are off. Whether it ran. */
export async function ensureBrowserTemplates(isLeader: () => boolean): Promise<boolean> {
  if (!isHomeRegion() || !isLeader() || !cfgBool(K.BROWSERS_ENABLED)) return false;
  await buildBrowserTemplates();
  // Live images (liveImage.ts): baked and retired here; nothing while browsers.live_image is off
  // everywhere and none exists.
  await keepLiveTemplates().catch((e) => console.warn(`[browsers] live template keeper failed: ${(e as Error).message}`));
  return true;
}

/**
 * A release's browser templates built before the release takes traffic. Until a recipe's template
 * is ready, a create that needs the current recipe (a proxy, restricted CDP, request signing,
 * CAPTCHA solving, a recording, a viewport or extensions: readyTemplate's needsCurrent) answers 503
 * browser_template_unavailable, because the previous recipe's guest may not do what this release's
 * create asks of it (a restricted filter, the proxy's DNS policy). Built only after the swap, that
 * was a window of every release that changed a recipe: Prod b3a3f49cb, 2026-12-06, restricted and
 * proxy creates of the Kortix Dev org refused from 22:54:46 to 22:56:17.
 *
 * So infra/deploy-bundle.sh runs this (scripts/prebuild-browser-templates.ts, the new tree, the
 * node's own env) on every region's first node after the migrations and before any swap. On the
 * home region it starts each kind's current template the way the leader's keeper would
 * (startUpgradeBuild: same request, same retry rules) and waits until every kind is ready; the old
 * release keeps serving meanwhile, on its own templates, which a new name never touches. It never
 * holds a release for long: a refused or failed build, Browsers off, or `timeoutMs` passed end the
 * wait, and the release goes out as it did before, its keeper building after the swap. Elsewhere
 * it does nothing (only the home region builds). Every size the keeper keeps (browserSizesInUse): an
 * org with 4 vCPU browsers otherwise got cold boots for the ~65 s its sized template took to build
 * after the swap (Dev b755233ee, 2026-12-07, 5.1 and 5.3 s creates). What it found, per kind and
 * size ("headless", "headless@4").
 */
export type PrebuildOutcome = 'ready' | 'skipped' | 'failed' | 'timeout';
export async function prebuildBrowserTemplates(opts: {
  timeoutMs: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>;
}): Promise<{ outcome: PrebuildOutcome; why: string; kinds: Record<string, string> }> {
  if (!isHomeRegion()) return { outcome: 'skipped', why: `not the home region (${PT_HOME_REGION}): it builds the browser templates`, kinds: {} };
  if (!cfgBool(K.BROWSERS_ENABLED)) return { outcome: 'skipped', why: 'Browsers are off', kinds: {} };
  const now = opts.now ?? Date.now, sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const kindsAll = Object.keys(BROWSER_KINDS) as BrowserKind[];
  const sizes = browserSizesInUse();
  const t0 = now();
  for (;;) {
    const kinds: Record<string, string> = {};
    for (const kind of kindsAll) for (const vcpu of sizes) {
      const key = sizeKey(kind, vcpu);
      let t = await currentTemplate(kind, vcpu);
      if (t?.state !== 'ready') { await startUpgradeBuild(kind, undefined, vcpu); t = await currentTemplate(kind, vcpu); }
      kinds[key] = t?.state ?? (refusals.get(key) ? `refused: ${refusals.get(key)!.reason}` : `failed: ${(await lastFailure(kind, vcpu))?.reason ?? 'no build'}`);
    }
    const states = Object.values(kinds);
    if (states.every((s) => s === 'ready')) return { outcome: 'ready', why: `ready after ${Math.round((now() - t0) / 1000)} s`, kinds };
    if (states.some((s) => s !== 'ready' && s !== 'building')) return { outcome: 'failed', why: 'a build was refused or failed: the keeper builds after the swap, as before', kinds };
    if (now() - t0 >= opts.timeoutMs) return { outcome: 'timeout', why: `still building after ${Math.round(opts.timeoutMs / 1000)} s: the keeper takes over after the swap`, kinds };
    await sleep(opts.pollMs ?? 5_000);
  }
}

/** How often the keeper checks every kind's current template. */
export const TEMPLATE_CHECK_MS = 10 * 60_000;
/** How soon a pass follows boot, a won election, or Browsers switched on. A tick that is not due costs nothing. */
const TEMPLATE_TICK_MS = 15_000;

let templateKeeperStarted = false;
/** The home region's leader only. A deploy that changed a recipe has both kinds' templates building
 *  within seconds of that leader coming up, so no create is the one that waits for a build. */
export function startBrowserTemplateKeeper(isLeader: () => boolean): void {
  if (templateKeeperStarted) return;
  templateKeeperStarted = true;
  let nextAt = 0;
  const tick = () => {
    if (Date.now() < nextAt) return;
    ensureBrowserTemplates(isLeader)
      .then((ran) => { if (ran) nextAt = Date.now() + TEMPLATE_CHECK_MS; })
      .catch((e: any) => console.warn(`[browsers] template keeper failed: ${e?.message ?? e}`));
  };
  tick();
  setInterval(tick, TEMPLATE_TICK_MS).unref?.();
}

/** Why the current template of a kind (at a size) is not there when its build failed: the newest row
 *  of its name is a failed one, or (this process's own) the templates route refused the last attempt. */
async function lastFailure(kind: BrowserKind, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU): Promise<{ id: string | null; reason: string } | null> {
  const [last] = await db.select({ id: templates.id, state: templates.state, createdAt: templates.createdAt, buildLogs: templates.buildLogs })
    .from(templates).where(and(isNull(templates.orgId), eq(templates.name, kindSpec(kind, vcpu).template)))
    .orderBy(desc(templates.createdAt)).limit(1);
  const refused = refusals.get(sizeKey(kind, vcpu));
  if (refused && refused.at >= (last?.createdAt.getTime() ?? 0)) return { id: null, reason: refused.reason };
  return last?.state === 'failed' ? { id: last.id, reason: lastLogLine(last.buildLogs) } : null;
}

/** What a create reads while its kind's current template is not ready and nothing older serves
 *  it. Nobody is told to build anything: it builds itself (startUpgradeBuild). After a failed
 *  build, everyone reads that it failed and is retried; an admin also reads why. */
function templateUnavailable(auth: AuthCtx, kind: BrowserKind, failure: { id: string | null; reason: string } | null, needsCurrent: boolean) {
  const what = needsCurrent ? 'Browsers with a proxy, request signing, restricted CDP or recording' : kind === 'headful' ? 'Headful browsers' : 'Browsers';
  if (!failure) {
    return new BrowserError(503, 'browser_template_unavailable', needsCurrent
      ? `${what} are being set up. Try again in a minute.`
      : `${what} are being set up for this release (a few minutes). Try again in a minute.`, 60);
  }
  const why = auth.role !== 'admin' ? ''
    : ` Last failure: ${failure.reason}${failure.id ? ` (template ${failure.id}; its build log: GET /v1/templates/${failure.id})` : ''}.`;
  return new BrowserError(503, 'browser_template_unavailable', `${what} are temporarily unavailable: the image build failed; retrying automatically.${why}`, 60);
}

// A ready current template is the whole hot path: one read, nothing started, nothing waited for.
// A building one is the first minutes after a deploy that changed the recipe, or after Browsers
// were switched on: the caller only waits. Meanwhile the previous recipe's template serves
// creates; browsers made from it keep running on it. A missing one starts its build here too, on
// the home region (its leader normally started it at boot), and a create nothing serves waits.
// A proxy needs the current recipe (its supervisor runs the forwarder): while an upgrade
// builds it, a create with a proxy waits rather than start on the previous image.
async function readyTemplate(auth: AuthCtx, kind: BrowserKind, needsCurrent = false, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU, keep = false): Promise<BrowserTemplate> {
  // A bigger browser (config.ts browserVcpuFor): its own template, whose capture is taken at its size, so
  // a create restores it. Until that is built (its first minutes for the org, or after a deploy that
  // changed the recipe), the kind's own template serves it at that size: a cold boot (a capture restores
  // only at the size it was taken at, sandboxes.ts), so slower to start, never smaller.
  if (vcpu !== DEFAULT_BROWSER_VCPU) {
    const sized = await currentTemplate(kind, vcpu, keep);
    if (sized?.state === 'ready') return { id: sized.id, name: kindSpec(kind, vcpu).template, region: sized.region, vcpu };
    if (!sized) void startUpgradeBuild(kind, undefined, vcpu);
  }
  const name = BROWSER_KINDS[kind].template;
  const t = await currentTemplate(kind, DEFAULT_BROWSER_VCPU, keep);
  if (t?.state === 'ready') return { id: t.id, name, region: t.region, vcpu };
  if (!t) void startUpgradeBuild(kind);
  const previous = await previousTemplate(kind);
  if (previous && !needsCurrent) return { ...previous, vcpu };
  throw templateUnavailable(auth, kind, t ? null : await lastFailure(kind), !!previous);
}

/** The operator path: build the pinned global template of a kind through the real templates route
 *  (admin only, checked there too). Optional: the home region builds it by itself. Elsewhere it
 *  only reads it: a build there would pin every create that names no region to that region. */
export async function buildTemplate(auth: AuthCtx, kind: BrowserKind = 'headless', vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU): Promise<{ status: number; body: any }> {
  const { template: name, build, route } = kindSpec(kind, vcpu);
  const t = await currentTemplate(kind, vcpu);
  if (t) return { status: 200, body: { id: t.id, name, state: t.state } };
  if (!isHomeRegion()) {
    return { status: 409, body: { error: `browser templates are built by the home region (${PT_HOME_REGION}), which builds this one by itself`, code: 'not_home_region' } };
  }
  const { templatesRoute } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', templatesRoute);
  const res = await app.request(route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(build),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// ── readiness ───────────────────────────────────────────────────────────────

// The create and resume calls already hold until the box is running (up to 60 s).
// Only a box their hold did not see get there is read again here.
async function waitRunning(sandboxId: string, deadline: number, stop?: AbortSignal): Promise<void> {
  for (;;) {
    if (stop?.aborted) throw new Error(ABANDONED);
    const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes)
      .where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!s || s.deletedAt || s.state === 'deleted') throw new Error('the browser sandbox was deleted');
    if (s.state === 'running') return;
    if (s.state === 'failed-start') throw new Error('the browser sandbox failed to start');
    if (Date.now() > deadline) throw new Error(`the browser sandbox did not reach running (state ${s.state})`);
    await Bun.sleep(SANDBOX_RUNNING_POLL_MS);
  }
}

/** How long a restored create waits for its CDP proxy to listen before it waits for Chromium instead. */
const PROXY_LISTEN_WAIT_S = 5;

/** A restored guest's CDP proxy listens (image.ts proxyListeningCmd); no on any failure.
 *  `exitHold`: the proxy holds every client until exitReleaseCmd (answerBeforeExitCheck). */
async function proxyListening(sandboxId: string, exitHold = false): Promise<boolean> {
  try {
    const r = await execInvm(sandboxId, proxyListeningCmd(PROXY_LISTEN_WAIT_S, exitHold), PROXY_LISTEN_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
    return (r?.exit_code ?? 1) === 0;
  } catch { return false; }
}

const SANDBOX_GONE = 'the browser sandbox was deleted';
const browserMarkedDeleted = async (id: string): Promise<boolean> =>
  Boolean((await db.select({ d: browsers.deletedAt }).from(browsers).where(eq(browsers.id, id)).limit(1))[0]?.d);

/** The CDP proxy lets clients through: no exit hold remains (image.ts exitReleaseCmd, idempotent). */
async function releaseExitHold(sandboxId: string): Promise<void> {
  const r = await execInvm(sandboxId, exitReleaseCmd(), 15_000);
  if ((r?.exit_code ?? 1) !== 0) throw new Error('the CDP proxy\'s exit hold could not be released');
}

/** A hold that was never confirmed goes away with no trace (image.ts exitDropCmd): not a release. */
async function dropExitHold(sandboxId: string): Promise<void> {
  const r = await execInvm(sandboxId, exitDropCmd(), 15_000);
  if ((r?.exit_code ?? 1) !== 0) throw new Error('the CDP proxy\'s exit hold could not be removed');
}

/** `fn` until it resolves, at most `tries` times, waiting `gapMs`, then twice that, between tries. */
async function retried<T>(fn: () => Promise<T>, tries = 3, gapMs = 500): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= tries) throw e; await Bun.sleep(gapMs * 2 ** (i - 1)); }
  }
}

/** The exit hold's state in a browser's guest (image.ts exitStateCmd); null when the guest does not answer. */
async function exitState(sandboxId: string): Promise<'refused' | 'held' | 'released' | 'none' | null> {
  try {
    const r = await execInvm(sandboxId, exitStateCmd(), 10_000);
    const v = String(r?.stdout ?? '').trim();
    return (r?.exit_code ?? 1) === 0 && ['refused', 'held', 'released', 'none'].includes(v) ? v as 'refused' | 'held' | 'released' | 'none' : null;
  } catch { return null; }
}

/** The longest an exit check after an early answer may take, below the guest's 30 s client hold
 *  (guest/cdp-proxy.cjs EXIT_HOLD_WAIT_MS), so a held client is refused with the check's own
 *  proxy_exit_unreachable, never the hold's 504. A setting object so a test can shorten it. */
export const EARLY_CHECK = { capMs: 25_000 };

/** finishAfterAnswer runs after the response; a shutdown waits for these (drainBrowserFinishes). */
const finishing = new Set<Promise<unknown>>();

/**
 * Waits (up to `timeoutMs`) for every exit check that runs after an early answer in this process,
 * so a deploy does not cut one off and strand its browser. Returns how many were still running.
 */
export async function drainBrowserFinishes(timeoutMs: number): Promise<number> {
  if (!finishing.size) return 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...finishing]),
    new Promise((r) => { timer = setTimeout(r, Math.max(0, timeoutMs)); }),
  ]);
  clearTimeout(timer);
  return finishing.size;
}

/**
 * browsers.answer_at_restore: the rest of a restored managed create, after it answered. The exit
 * check runs as it would have before the answer (setUpProxy's applyProxy: lookup, exit check,
 * Chromium's switches), then the CDP proxy's hold is released and the browser is ready. Until
 * then every client connection waits in the guest (guest/cdp-proxy.cjs), so none reaches an exit
 * nobody checked. A failed check refuses the held clients with its code first, then fails the
 * browser and deletes its sandbox, as a failed create does. Never throws.
 */
function finishAfterAnswer(
  auth: AuthCtx, id: string, sandboxId: string, proxy: ResolvedProxy, opts: ExitOptions, t0: number,
): Promise<Error | null> {
  const p = checkThenRelease(auth, id, sandboxId, proxy, opts, t0);
  finishing.add(p);
  void p.finally(() => finishing.delete(p));
  return p;
}

async function checkThenRelease(
  auth: AuthCtx, id: string, sandboxId: string, proxy: ResolvedProxy, opts: ExitOptions, t0: number,
): Promise<Error | null> {
  // 1. The check, capped below the clients' hold. Its failure refuses them and fails the browser.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const capS = Math.round(EARLY_CHECK.capMs / 100) / 10;
    await Promise.race([
      exitStep(id, sandboxId, proxy, opts, false),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BrowserError(500, 'proxy_exit_unreachable',
          `proxy: the residential exit was not checked within ${capS} s. Create the browser again for a new exit`)), EARLY_CHECK.capMs);
      }),
    ]);
  } catch (e) {
    clearTimeout(timer);
    const why = (e as Error).message;
    const code = e instanceof BrowserError ? e.code : 'browser_init_failed';
    await execInvm(sandboxId, exitRefuseCmd(code), 10_000).catch(() => {});
    console.warn(`[browsers] ${id}: answered at restore, then failed: ${code}: ${why}`);
    // Marked first: a delete failAndClean cannot make is retried by retryStrandedCleanups.
    await markForCleanup(sandboxId, 'after_answer').catch(() => {});
    await failAndClean(auth, id, why).catch((err) => console.warn('[browsers] cleanup', id, (err as Error).message));
    void auditRaw({
      orgId: auth.orgId, apiKeyId: auth.apiKeyId ?? null, actorUserId: auth.userId ?? null, action: 'browser.create',
      resourceType: 'browser', resourceId: id, status: 'error', metadata: { after_answer: true, code },
    });
    return e as Error;
  }
  clearTimeout(timer);
  // 2. Passed: clients are let through. From here on they may have reached the browser, so nothing
  //    below fails it: the release and the ready mark are retried, and a release that never lands
  //    is left to reapStrandedStarts, which reads the guest.
  try { await retried(() => releaseExitHold(sandboxId)); }
  catch (e) {
    console.warn(`[browsers] ${id}: exit checked, but the CDP hold was not released: ${(e as Error).message}`);
    return null;
  }
  try {
    await retried(async () => {
      const now = new Date();
      const readied = await db.update(browsers).set({ readyAt: now, updatedAt: now })
        .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt))).returning({ id: browsers.id });
      if (readied.length) { await billFromHandOut(id, sandboxId, now); await recordBrowserEvent(id, 'browser.ready', 'running'); }
    });
  } catch (e) {
    console.warn(`[browsers] ${id}: released, but its ready mark was not written: ${(e as Error).message}`);
    return null;
  }
  console.log(`[browsers] ${id}: exit checked and CDP released ${Date.now() - t0} ms after the create started`);
  return null;
}

// cdpWait.ts: each probe waits inside the guest, never past the deadline, and says why no client
// got through; a CDP proxy that holds every client is restarted once, and a browser that will not
// answer fails with what the guest showed instead of after the whole deadline.
async function waitCdp(sandboxId: string, deadline: number, stop?: AbortSignal): Promise<void> {
  if (stop?.aborted) throw new Error(ABANDONED);
  const wait = waitForCdp((cmd, timeoutMs) => execInvm(sandboxId, cmd, timeoutMs), deadline,
    { log: (msg) => console.warn(`[browsers] ${sandboxId}: ${msg}`) });
  wait.catch(() => {});
  // A sandbox that is gone or no longer running will not answer: say so now, not after the whole
  // wait (a browser deleted mid-create held its create 90 s, then the edge cut it: e2e 2026-12-03,
  // 3 of 3). Its client gone (initialize): the wait stops now too. The probe in flight ends by its
  // own deadline.
  let done = false, onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(new Error(ABANDONED)); });
  stop?.addEventListener('abort', onAbort, { once: true });
  const watched = (async (): Promise<never> => {
    for (;;) {
      await Bun.sleep(Math.max(1000, CDP_PROBE_INTERVAL_MS));
      if (done) return new Promise<never>(() => {});
      const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes)
        .where(eq(sandboxes.id, sandboxId)).limit(1);
      if (done) return new Promise<never>(() => {});
      if (!s || s.deletedAt || s.state === 'deleted') throw new Error(SANDBOX_GONE);
      if (s.state !== 'running') throw new Error(`the browser sandbox is ${s.state}`);
    }
  })();
  watched.catch(() => {});
  try { await Promise.race([wait, aborted, watched]); }
  finally { done = true; stop?.removeEventListener('abort', onAbort); }
}

/** `p`, or a rejection once `at` passes, whichever comes first. */
function beforeDeadline<T>(p: Promise<T>, at: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the browser was not ready within ${Math.round(createDeadlineMs / 1000)} s`)),
      Math.max(0, at - Date.now()));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Tests only: a shorter create deadline; the default when omitted. */
export function __setCreateDeadlineForTests(ms = CREATE_DEADLINE_MS): void { createDeadlineMs = ms; }

/** Ready to hand out: the sandbox is running and Chromium answers. `answered` is the
 *  state the create/resume call returned; `onRunning` runs once the box is running. */
async function waitReady(sandboxId: string, answered: unknown, runningDeadline: number, onRunning?: () => Promise<void>, stop?: AbortSignal): Promise<void> {
  if (answered !== 'running') await waitRunning(sandboxId, runningDeadline, stop);
  await onRunning?.();
  await waitCdp(sandboxId, Date.now() + CDP_READY_TIMEOUT_MS, stop);
}

// ── CDP URL ─────────────────────────────────────────────────────────────────

const wsScheme = (url: string) => url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');

/** `read`: the sandbox's exposure as a transaction already read it (a cold create's hand-out, handOutInOneTrip):
 *  the URL is minted from that row, with no read of its own; everything else is as without it. */
async function mintCdp(auth: AuthCtx, sandboxId: string, ttlS: number, read?: { exposure: ExposureRow | undefined }): Promise<{ cdp_url: string; expires_at: string; cdp_url_direct?: string }> {
  let minted = read ? await mintFromExposure(sandboxId, BROWSER_PORT, ttlS, read.exposure) : await mintExposedPortUrl(sandboxId, BROWSER_PORT, ttlS);
  if (!minted) {
    // The exposure was revoked (an unexpose, the operator's sweep): put it back (needs running), as
    // this browser's own (service metadata), the one expose the sandbox API takes on a browser's sandbox.
    const [own] = await db.select({ browserId: sql<string | null>`${sandboxes.metadata} ->> 'browser_id'` }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    const ex = await sbxCall(auth, 'POST', `/${sandboxId}/expose`, { port: BROWSER_PORT, public: false }, undefined, own?.browserId ? { browser_id: own.browserId } : undefined);
    if (ex.status === 409) throw new BrowserError(409, 'browser_not_running', 'the CDP port is not exposed; resume the browser first');
    if (ex.status >= 400) throw passthrough(ex);
    minted = await mintExposedPortUrl(sandboxId, BROWSER_PORT, ttlS);
    if (!minted) throw new BrowserError(500, 'internal_error', 'the CDP port could not be exposed');
    // That expose may have put back a port a cut had just taken away: the browser marked sealed with
    // full CDP while this request ran (after its refuseSealedFullCdp, during a guest probe). Its mark
    // commits before its cut (cutSealedFullCdp), and this read comes after the expose, so it sees the
    // mark: the URL is cut again and refused. A URL minted from an exposure that was there (above) needs
    // no read: a cut before that mint would have taken the exposure away, and a cut after it moves the
    // port's generation past the URL's.
    const [b] = await db.select({ orgId: browsers.orgId, sealedAt: browsers.sealedAt, cdpAccess: browsers.cdpAccess }).from(browsers)
      .where(eq(browsers.sandboxId, sandboxId)).limit(1);
    if (b?.sealedAt && b.cdpAccess !== 'restricted') {
      await cutSealedFullCdp(b.orgId, sandboxId);
      throw new BrowserError(409, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage('url'));
    }
  }
  const cdp_url = wsScheme(minted.url);
  // The same URL on the browser's own host, when its org holds direct routing and that host serves
  // it (directUrl.ts); the control-plane URL stays the one every client can use.
  const direct = (await import('../directUrl').then(({ directTwinFor }) => directTwinFor(sandboxId, auth.orgId ?? undefined)).catch(() => null))?.(cdp_url) ?? null;
  return { cdp_url, expires_at: minted.expiresAt.toISOString(), ...(direct ? { cdp_url_direct: direct } : {}) };
}

const withCdp = (v: BrowserView, cdp: { cdp_url: string; expires_at: string; cdp_url_direct?: string }) =>
  ({ ...v, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at, ...(cdp.cdp_url_direct ? { cdp_url_direct: cdp.cdp_url_direct } : {}) });

// ── cleanup ─────────────────────────────────────────────────────────────────

// The recorded sandbox; while none is recorded, the one a create made before it
// could record it (it carries metadata.browser_id, which only this service sets:
// sandboxes.ts serviceMetadataOf). A browser has one sandbox, so once it is
// recorded the tag is never consulted: a sandbox tagged any other way (a row
// from before the tag was reserved) is not this browser's to delete. Deleted
// only through the sandbox route; one already gone is fine.
async function liveSandboxIds(b: Pick<Row, 'id' | 'orgId' | 'sandboxId'>): Promise<string[]> {
  // Only sandboxes still alive: a repeated DELETE must not re-delete one that is gone.
  const live = await db.select({ id: sandboxes.id }).from(sandboxes)
    .where(and(eq(sandboxes.orgId, b.orgId), isNull(sandboxes.deletedAt),
      b.sandboxId ? eq(sandboxes.id, b.sandboxId) : sql`${sandboxes.metadata} ->> 'browser_id' = ${b.id}`));
  return live.map((r) => r.id);
}
// In the owner's own request: DELETE /v1/browsers/:id, the owner's create failing or finding its
// browser deleted, the owner's retry with the same Idempotency-Key.
async function deleteSandboxes(auth: AuthCtx, b: Row): Promise<void> {
  for (const sid of await liveSandboxIds(b)) {
    // Never handed out: nothing of its start is billed (billingHold.ts). One handed out is billed
    // from its hand-out, as before, held or not.
    if (!b.readyAt) await forfeitUnbilled(sid).catch((e) => console.warn(`[browsers] ${b.id}: unbilled start not forfeited: ${(e as Error).message}`));
    // DESTROY(browser-sandbox-delete): the browser's own sandbox, in its owner's request.
    const res = await sbxCall(auth, 'DELETE', `/${sid}`);
    if (res.status >= 400 && res.status !== 404) throw passthrough(res);
  }
}

// A DELETE can land while a create is still making the sandbox: it finds no
// sandbox to remove, marks the browser deleted and returns. The create then
// owns the cleanup. True when the browser was deleted, after removing every
// sandbox made for it (the recorded one and any tagged with its id).
const deletedWhileStarting = () => new BrowserError(404, 'not_found', 'the browser was deleted while it was starting');
async function cleanIfDeleted(auth: AuthCtx, id: string): Promise<boolean> {
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  // A failed create's own cleanup marks it deleted too (failAndClean): that is its failure, not a DELETE.
  if (row && (!row.deletedAt || row.failedAt)) return false;
  if (row) await deleteSandboxes(auth, row);
  return true;
}

// Failed first, then cleaned, then deleted: a failed create leaves nothing behind. Its sandbox
// goes, and the row is marked deleted, so no list shows it and no `total` counts it: its caller
// got an error, never its id (Browser Arena on Dev 2026-12-04 found 6 such `failed` rows under
// its tag, each after a create that had answered an error). A read by id still says `failed` and
// why (deriveStatus). If the cleanup is refused the row stays undeleted and still says failed, so
// a list shows it and DELETE /v1/browsers/:id retries the cleanup.
// Before ready (every caller but the one past browser.ready) the UPDATE also needs
// ready_at IS NULL: a create's ready write that commits first (the deadline firing as Chromium
// answers) wins, and the browser is kept rather than failed and cleaned up after browser.ready
// went out. False then, and nothing is deleted.
// `silent`: no browser.failed, for a browser whose id its caller never got nor will (a warm-pool claim that
// fell back to the regular path, claimFromPool).
async function failAndClean(auth: AuthCtx, id: string, why: string, afterReady = false, silent = false): Promise<boolean> {
  const now = new Date();
  const failed = await db.update(browsers).set({ failedAt: now, lastError: why, updatedAt: now })
    .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt),
      afterReady ? undefined : isNull(browsers.readyAt))).returning({ id: browsers.id });
  if (failed.length && !silent) await recordBrowserEvent(id, 'browser.failed', 'failed', why);
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  if (!afterReady && row?.readyAt && !row.failedAt && !row.deletedAt) return false;
  if (!row) return true;
  let swept = true;
  try { await deleteSandboxes(auth, row); }
  catch (e) { console.warn('[browsers] cleanup', id, (e as Error).message); swept = false; }
  // A create that failed gives its profile back: another create may take it now.
  await releaseProfile(row, auth.role === 'admin');
  if (!swept) return true;
  const done = new Date();
  await db.update(browsers).set({ deletedAt: done, updatedAt: done })
    .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNotNull(browsers.failedAt)));
  return true;
}

/** A browser that is gone (deleted, or its create failed) gives up the profile it holds
 *  (profileLease.ts). Only one that may hold one costs a statement: a persist browser always took
 *  it, any other only under the org's browserAccounts grant (exclusive: true). */
async function releaseProfile(b: Pick<Row, 'id' | 'orgId' | 'persist'>, isAdmin = false): Promise<void> {
  if (!b.persist && !browserAccountsEnabled(b.orgId, isAdmin)) return;
  const { releaseLease } = await import('./profileLease');
  await releaseLease(b.orgId, b.id).catch((e) => console.warn('[browsers] profile release', b.id, (e as Error).message));
}

// A create whose client closed the request before the browser was handed out, and that sent no
// Idempotency-Key, made a browser nobody can name: the error or the browser never reached its
// caller, and without a key it cannot come back for it. It used to run on, billed, until someone
// found it (Browser Arena on Dev 2026-12-04: 5 browsers whose creates its 90 s client timeout had
// abandoned). It is deleted the way a DELETE mid-create deletes it: marked first, so every check
// the create makes sees it (cleanIfDeleted), then its sandbox swept. A create with a key keeps
// going: a retry with the same key gets that browser (createBrowser's replay).
export const ABANDONED = 'the create request was closed by its client before the browser was handed out, '
  + 'and it carried no Idempotency-Key to come back for it with';
async function abandon(auth: AuthCtx, id: string): Promise<void> {
  const now = new Date();
  await db.update(browsers).set({ deletedAt: now, lastError: ABANDONED, updatedAt: now })
    .where(and(eq(browsers.id, id), isNull(browsers.deletedAt)));
  const [row] = await db.select().from(browsers).where(eq(browsers.id, id)).limit(1);
  if (row) await deleteSandboxes(auth, row).catch((e) => console.warn('[browsers] abandoned create cleanup', id, (e as Error).message));
  console.log(`[browsers] ${id}: its create was abandoned by its client; deleted`);
}
const clientGone = () => new BrowserError(499, 'client_closed_request', ABANDONED);

// ── operations ──────────────────────────────────────────────────────────────

export type CdpAccess = 'full' | 'restricted';

type CreateInput = {
  name?: string; idle_timeout_minutes?: number; region?: string;
  /** Omitted: the default fingerprint (fingerprint.ts); false: none. Its platform, when given,
   *  wins over the profile's pinned one for this browser (and does not re-pin the profile). */
  fingerprint?: FingerprintInput | false;
  /** The saved profile the browser starts from: its fingerprint's seed, unless pinned to another. */
  profileId?: string;
  /** The machine that profile is pinned to (profiles.ts profileLoader), null when none yet. */
  profilePin?: Machine | null;
  /** Paused (or deleted) once it has run this long in one go (limits.ts). */
  max_duration_minutes?: number; on_expire?: OnExpire;
  /** Checked by the route (proxy.ts checkProxy); resolved here once the browser has its id. */
  proxy?: ProxyRequest;
  /** "restricted": every CDP client goes through the guest's filter (guest/cdp-filter.cjs). */
  cdp_access?: CdpAccess;
  /** CDP clients' Runtime domain reaches Chromium: they get the page's console calls and uncaught
   *  errors, and pages can tell a client is attached (guest/cdp-proxy.cjs part 4). Off by default. */
  console_events?: boolean;
  /** The browser never sends a request to the ad and tracker hosts of adHosts.ts (writeAdHosts), on
   *  any egress. Off by default. */
  block_ads?: boolean;
  /** A real Chromium window on a virtual display instead of headless Chromium (image.ts). */
  headful?: boolean;
  /** The start tab opens it before the create answers, committed (startUrl.ts). */
  start_url?: string;
  /** With web_bot_auth: sign under this org key (signingKeys.ts keyForCreate) instead of the platform's. */
  web_bot_auth_key?: { kid: string; lineage: string };
  /** Sign every request the browser sends (browsers/webBotAuth.ts). */
  web_bot_auth?: boolean;
  /** With profileId: save into the profile at every stop the API makes (persist.ts), holding it (profileLease.ts). */
  persist?: boolean;
  /** The browser clicks Cloudflare Turnstile and challenge checkboxes itself (guest/captcha-solver.cjs). */
  solve_captchas?: boolean;
  /** Created from a sealed profile: the browser is marked (sealed_at) and saves only into sealed profiles. */
  sealed?: boolean;
  /** A holding create's (persist or exclusive) profile read, run once the lease is held: its `sealed` and `prepare` stand for the two above. */
  loadProfile?: () => Promise<{ pin: Machine | null; sealed: boolean; prepare?: ProfileStep }>;
  /** The caller's owner tags (metadata.ts), checked by the route. */
  metadata?: Metadata;
  /** CAPTCHA solving (captcha.ts), checked by the route; null = off, absent = not given (mode
   *  "auto" may then turn it on). */
  captcha?: CaptchaSettings | null;
  /** "auto" (auto.ts): what the caller left out is chosen by the browser, and its egress changes
   *  when a site blocks it. Resolved by the create into `auto`. */
  mode?: 'auto';
  /** Set by the create for mode "auto": the browser's egress state (auto.ts autoAtCreate). */
  auto?: AutoState;
  /** Record every running period as video (recordings.ts). */
  record?: boolean;
  /** The page's viewport, headless only (fingerprint.ts withViewport). */
  viewport?: Viewport;
  /** Set by the create for a recorded browser: the recorder's settings, taken once (recordings.ts). */
  recorder?: RecorderSettings;
  /** Chrome extensions from the org's store (extensions.ts extensionsForCreate, checked by the
   *  route): loaded at Chromium's start, before the browser is handed out (extensionsGuest.ts). */
  extensions?: AttachedExtension[];
  /** The org's login credentials the browser may sign in with (credentials.ts), checked by the route. */
  credentialIds?: string[];
  /** Runs before the browser is handed out (a saved profile's load): once Chromium answers, or,
   *  marked `early`, at once on a restored create (it waits for Chromium itself).
   *  Its BrowserError fails the create with that code; the browser is cleaned up either way. */
  prepare?: ProfileStep;
  /** With profileId and the org's browserAccounts grant (checked by the route): hold the profile
   *  without persisting into it (profileLease.ts). A persist create always holds it. */
  exclusive?: boolean;
  /** Set only by the warm pool's fill (fillPoolBrowser): this create makes a pooled browser of the
   *  bucket, for a later create of the org to claim (warmPool.ts). Never from a request. */
  pool?: PoolBucket;
  /** With `pool`: the viewport the org's creates ask for (warmPool.ts usualViewport). The fill draws the
   *  screen a create with it would (fingerprint.ts onViewportScreen), so such a create can claim it. */
  poolViewport?: Viewport;
};

/** The viewport a fill draws its screen for: its pool's usual one, when its machine's own screen would not
 *  hold it (a headless fill with a machine only); else null, its machine's own screen. Kept on the pooled
 *  row (browsers.viewport, until a claim writes its own) so a claim knows the screen (warmPool.ts pooledMachines). */
function poolScreenViewport(input: CreateInput, kind: BrowserKind, machine: Required<Machine> | null): Viewport | null {
  if (!input.pool || !input.poolViewport || kind !== 'headless' || !machine) return null;
  return viewportFitsScreen(fingerprintFor(machine.seed, { platform: machine.platform }), input.poolViewport) ? null : input.poolViewport;
}

/** mode "auto" at create (auto.ts autoCreateFields): fills only what the caller left out. */
async function withAuto(auth: AuthCtx, input: CreateInput): Promise<CreateInput> {
  try {
    return { ...input, ...await autoCreateFields(auth.orgId, input, captchaSolvingEnabled(auth.orgId) && solverConfigured()) };
  } catch (e) { if (e instanceof AutoError) throw new BrowserError(e.status, e.code, e.message); throw e; }
}

/** `clientSignal`: the create request's own (the route passes it), aborted when the client
 *  disconnects. A create without an Idempotency-Key whose client is gone before the browser is
 *  handed out stops and deletes what it made (abandon). */
export async function createBrowser(
  auth: AuthCtx, input: CreateInput, idemKey: string | null, clientSignal?: AbortSignal,
  // The route's point of no return (createCommit.ts): set once a warm-pool claim or this browser's row
  // may have reached the database. Before it, a database failure answers 503 retryable.
  commit?: CreateCommit,
): Promise<{ status: 200 | 201; body: any }> {
  const t0 = Date.now();
  // Cost guardrails (limits.ts): a policy needs its duration, and a create that names no idle
  // timeout gets the org's default.
  const lifetimeError = lifetimeInputError(input);
  if (lifetimeError) throw new BrowserError(400, 'bad_request', lifetimeError);
  // A sealed profile's browser has restricted CDP; the route already made it so (api/browsers.ts).
  if (input.sealed && input.cdp_access !== 'restricted') throw new BrowserError(400, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage('create'));
  input = { ...input, idle_timeout_minutes: idleTimeoutFor(auth, input.idle_timeout_minutes) };
  const actorKey = auth.apiKeyId ?? auth.userId ?? 'org';
  const prior = async () => idemKey
    ? (await db.select().from(browsers).where(and(eq(browsers.orgId, auth.orgId), eq(browsers.actorKey, actorKey), eq(browsers.idempotencyKey, idemKey))).limit(1))[0]
    : undefined;
  // flags.browser_fast_claim (config.ts browserFastClaimEnabled), decided once for this create: its template
  // is the one kept for TEMPLATE_KEEP_MS (keptTemplate), and a warm-pool claim takes one round trip
  // (warmPool.ts claimPooled `fast`). A fill (input.pool) reads its template as before: the keeper keyed it
  // on the template it read itself.
  const fast = !input.pool && browserFastClaimEnabled(auth.orgId);
  // A keyed create reads its template beside its replay read (readyTemplate then finds it kept, or joins the read).
  if (fast && idemKey) prefetchTemplate(input.headful ? 'headful' : 'headless', browserVcpuFor(auth.orgId));
  const replayed = await prior();
  if (replayed) return { status: 200, body: await replay(auth, replayed) };
  if (input.mode === 'auto') input = await withAuto(auth, input);

  // Checked before anything exists, so a bad zone or locale is a 400, not a failed browser.
  if (input.fingerprint) {
    try { checkFingerprintInput(input.fingerprint); }
    catch (e) { if (e instanceof FingerprintInputError) throw new BrowserError(400, 'bad_request', e.message); throw e; }
  }
  // An address restricted CDP would refuse to navigate to is refused before anything is made.
  if (input.start_url !== undefined) {
    const problem = startUrlProblem(input.start_url, input.cdp_access);
    if (problem) throw new BrowserError(400, 'bad_request', problem);
  }
  // A browser that says it is an agent does not get past the challenges a site sets for agents;
  // and the solver runs on the fingerprint's CDP session in the guest, which a browser without one has not.
  if (input.solve_captchas && input.web_bot_auth) {
    throw new BrowserError(400, 'bad_request', 'solve_captchas cannot be combined with web_bot_auth: a browser that identifies itself as an agent does not solve the CAPTCHAs sites show agents');
  }
  if (input.solve_captchas && input.fingerprint === false) {
    throw new BrowserError(400, 'bad_request', 'solve_captchas needs the fingerprint: it cannot be combined with fingerprint: false');
  }
  if (input.web_bot_auth && !input.web_bot_auth_key && !webBotAuthConfigured()) {
    throw new BrowserError(400, 'web_bot_auth_unavailable', 'Web Bot Auth is not set up on this installation');
  }
  try { checkCaptchaCreate(auth.orgId, input.captcha ?? null, { webBotAuth: !!input.web_bot_auth }); }
  catch (e) { if (e instanceof CaptchaError) throw new BrowserError(e.status, e.code, e.message); throw e; }
  // The auto ladder's click on a Cloudflare challenge page's checkbox (captchaClickEnabled), fixed for the
  // browser's life. Never beside solve_captchas: its own solver, in the CDP proxy, clicks that checkbox.
  if (input.captcha?.solve === 'auto' && !input.solve_captchas && captchaClickEnabled(auth.orgId)) {
    input = { ...input, captcha: { ...input.captcha, click: true } };
  }
  // The auto ladder's slide on DataDome's "slide right" CAPTCHA (captchaSlideEnabled), fixed for the browser's life.
  if (input.captcha?.solve === 'auto' && captchaSlideEnabled(auth.orgId)) {
    input = { ...input, captcha: { ...input.captcha, slide: true } };
  }
  // The agent's carry of a solve whose page went away (captchaCarryEnabled), fixed for the browser's life.
  if (input.captcha?.solve === 'auto' && captchaCarryEnabled(auth.orgId)) {
    input = { ...input, captcha: { ...input.captcha, carry: true } };
  }
  // The platform rung (browserPlatformAutoEnabled, platformAuto.ts), fixed for the browser's life: a browser with a
  // fingerprint, never one from a saved profile (its platform is its account's identity) or given saved logins.
  if (input.captcha && input.fingerprint !== false && !input.profileId && !input.credentialIds?.length && browserPlatformAutoEnabled(auth.orgId)) {
    input = { ...input, captcha: { ...input.captcha, platform_auto: true } };
  }
  if (input.viewport) {
    if (input.headful) throw new BrowserError(400, 'bad_request', 'viewport is for headless browsers: a headful browser\'s window fills its 1920x1080 display');
    const why = viewportError(input.viewport);
    if (why) throw new BrowserError(400, 'bad_request', why);
  }
  // Recordings are stored in this region's bucket: without one, refused before anything is made.
  if (input.record && !recordingStore()) {
    throw new BrowserError(503, 'browser_recording_unavailable', 'session recording needs object storage, which this region cannot reach right now');
  }
  const kind: BrowserKind = input.headful ? 'headful' : 'headless';
  // The recorder's settings, taken once: the guest gets them and the browser's row keeps the limits
  // the control plane holds its recordings to, whatever the config says later.
  if (input.record) input = { ...input, recorder: recorderSettings() };
  // A proxy, request signing, restricted CDP, the CAPTCHA solver, recording, a viewport and extensions all need the current recipe's guest.
  // The org's browser size (config.ts browserVcpuFor): its template carries it to the sandbox create.
  const template = await readyTemplate(auth, kind, !!input.proxy || !!input.web_bot_auth || input.cdp_access === 'restricted' || !!input.solve_captchas || !!input.captcha || !!input.auto
    || !!input.record || !!input.viewport || !!input.extensions?.length, browserVcpuFor(auth.orgId), fast);
  // The current recipe's template of the kind, at the default size or at the org's own (its own template).
  const current = template.name === BROWSER_KINDS[kind].template || template.name === kindSpec(kind, template.vcpu).template;
  // The warm pool (warmPool.ts): a create of a granted org that asks for nothing a pooled browser lacks
  // takes a ready one of its pool, which a fill made ahead on this template, in this region, under the
  // org's settings as they are now (the key). None ready, or any other create: the path below, as before.
  // A fill (input.pool) makes one for the pool with the same key.
  const bucket = input.pool ?? (browserWarmPoolEnabled(auth.orgId) ? poolBucketOf(input) : null);
  // A viewport create its pool could serve (a headless bucket's, never a restricted one's): its pool's fills
  // draw their screens for it (warmPool.ts usualViewport). Noted off this create's path.
  if (input.viewport && !input.pool && bucket?.kind === 'headless' && !bucket.restricted) noteViewport(auth.orgId, input.viewport);
  // The place its fingerprint names with no proxy, or none (poolPlace.ts): its pool's no-proxy buckets are
  // keyed and filled for the last one noted, so a plain create takes them back from a place. Off this
  // create's path.
  if (!input.pool && bucket && !bucket.country) notePlace(auth.orgId, bucket.place ?? null);
  const landing = landingRegionFor(normalizeToPublicRegion(input.region) ?? normalizeToPublicRegion(template.region), PT_REGION);
  // A fill is this region's (poolRegion: fillPoolBrowser names it), made here and never forwarded: the
  // in-process sandbox create has no caller's credential to forward. One that would land elsewhere
  // fails here, naming both regions, not as the other region's 404.
  if (input.pool && !servedHere(landing)) {
    throw new BrowserError(503, 'browser_pool_region', `warm pool: a fill would land in ${landing}, which this control plane (${PT_REGION || 'single region'}) does not serve; a fill is made in its own region, never forwarded`);
  }
  // Only on the template of the org's size: a bigger browser's pool waits for its own template (a cold-booted
  // fill at that size would be no faster to claim than to create).
  const poolKey = bucket && template.name === kindSpec(kind, template.vcpu).template ? poolClass(auth.orgId, bucket, template.id, landing) : null;
  // A claim meets the admission a cold create's sandbox create would (warmPool.ts poolAdmits): refused,
  // the create takes the regular path, which answers with its own code (402, 403, 429...).
  if (poolKey && !input.pool && bucket && await poolAdmits(auth.orgId, bucket, landing, auth.role === 'admin', true, fast)) {
    if (commit) commit.sent = true;   // a claim whose answer is lost may have taken a pooled browser
    const claim: ClaimOutcome = {};
    const claimed = await claimFromPool(auth, poolKey, input, idemKey, actorKey, prior, t0, idemKey ? undefined : clientSignal, fast ? { managed: !!bucket.country } : undefined, claim);
    if (!claimed && commit && claim.noneTaken) commit.sent = false;   // only an explicit "none" clears it
    if (claimed) return claimed;
  }
  // A fill that cannot carry its pool's key (the current template is not ready) makes nothing: an
  // unmarked browser would be the org's, billed and in its lists.
  if (input.pool && !poolKey) throw new BrowserError(503, 'browser_template_unavailable', 'warm pool: the current browser template is not ready');
  const id = `brw_${ulid()}`;
  const proxy = input.proxy ? resolveProxy(input.proxy, auth.orgId) : null;
  const wba = input.web_bot_auth ? mintToken(id) : null;
  // The guest's agent presents this token for the CAPTCHA routes and for auto's (captcha.ts).
  const cap = input.captcha || input.auto ? mintCaptchaToken(id) : null;
  // The machine it presents (fingerprint.ts machineFor), drawn only for the current recipe's
  // guest. It goes on the row for a save to pin; a browser without one presents Chromium as it
  // is, on the guest's own OS.
  let machine = input.fingerprint === false || !current
    ? null : machineFor(input, id, browserDefaultPlatform());
  // The unlocked browser (unlocked.ts), decided once here: the row records it (unlocked_at, which load-profile refuses),
  // and the same answer is the guest's env (and so the live-image exclusion, LIST_STEP_ENVS) in initializeSteps.
  const unlocked = browserUnlockedFor(auth.orgId, unlockInputOf(input));
  const insert = (q: Pick<typeof db, 'insert'>) => q.insert(browsers).values({
    ...(wba && input.web_bot_auth_key ? { webBotAuthKeyId: input.web_bot_auth_key.kid, webBotAuthKeyLineage: input.web_bot_auth_key.lineage } : {}),
    id, orgId: auth.orgId, name: input.name ?? null, region: input.region ?? null,
    idleTimeoutMinutes: input.idle_timeout_minutes ?? 0, webBotAuthTokenHash: wba?.hash ?? null,
    ...(cap ? { captcha: input.captcha!, captchaTokenHash: cap.hash } : {}),
    ...(input.auto ? { auto: input.auto } : {}),
    metadata: input.metadata ?? null, profileId: input.profileId ?? null, persist: !!input.persist,
    solveCaptchas: !!input.solve_captchas, record: !!input.record, viewport: input.viewport ?? poolScreenViewport(input, kind, machine),
    fingerprint: machine ?? { platform: 'linux' },
    ...(input.recorder ? { recordingLimits: { maxSegmentMs: input.recorder.maxSegmentMs, maxSegmentBytes: input.recorder.maxSegmentBytes } } : {}),
    ...(input.extensions?.length ? { extensions: input.extensions.map(attachedView) } : {}),
    ...(input.credentialIds?.length ? { credentialIds: input.credentialIds } : {}),
    cdpAccess: input.cdp_access ?? 'full',
    sealedAt: input.sealed ? new Date() : null, pristineAt: new Date(),
    ...(unlocked ? { unlockedAt: new Date() } : {}),
    ...(input.pool && poolKey ? { poolKey } : {}),
    ...(proxy ? { proxy: proxyView(proxy) } : {}),
    ...(proxy?.type === 'custom' ? { proxyEnc: sealUpstream(proxy.upstream, auth.orgId, id) } : {}),
    idempotencyKey: idemKey, actorKey: idemKey ? actorKey : null, createdBy: auth.userId ?? null,
  }).onConflictDoNothing().returning({ id: browsers.id });
  // A solve_captchas browser counts against the org's hourly cap, checked and taken in one go.
  if (commit) commit.sent = true;   // this browser's row may exist from here
  const inserted = input.solve_captchas
    ? await db.transaction(async (tx) => { await solveCaptchasCap(tx, auth.orgId); return insert(tx); })
    : await insert(db);
  if (!inserted.length) {
    // A concurrent create with the same key won the insert.
    const winner = await prior();
    if (winner) return { status: 200, body: await replay(auth, winner) };
    throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is in progress');
  }
  // The profile's one holder (profileLease.ts): a persist create always, an exclusive one under the
  // grant. Taken once the row exists, so a holder left by a create that died is judged by its row;
  // before any sandbox. Refused, the row goes as a refusal before any sandbox does, so a retry with
  // the key tries again.
  if (input.profileId && (input.persist || input.exclusive)) {
    const { takeLease } = await import('./profileLease');
    try { await takeLease(auth.orgId, input.profileId, id); }
    catch (e) { await db.delete(browsers).where(eq(browsers.id, id)); throw e; }
  }
  // The profile is read once the lease is held: no save of a previous holder lands after the read.
  // That read is also where its pinned machine and seal come from, so the machine the row recorded
  // above (drawn without the pin) is drawn again from it, and rewritten when it differs.
  if (input.loadProfile) {
    try {
      const { sealed, prepare, pin } = await input.loadProfile();
      // The route read the seal before the lease and made a sealed profile's create restricted
      // (sealedSandbox.ts SEALED_NEEDS_RESTRICTED). Sealed since, this create's CDP is not: refused.
      if (sealed && input.cdp_access !== 'restricted') throw new BrowserError(409, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage('sealed-since'));
      // The route checked the extensions against the seal as it stood then: a profile sealed since (or only
      // now read) still keeps out one that could export its state.
      if (sealed && input.extensions?.length) {
        const why = await sealedExtensionRefusal(auth.orgId, input.extensions);
        if (why) throw new BrowserError(400, 'extension_not_allowed', `extensions: ${why}`);
      }
      input = { ...input, sealed, prepare, profilePin: pin };
      const pinned = machine ? machineFor(input, id, browserDefaultPlatform()) : null;
      const moved = !!pinned && (pinned.seed !== machine!.seed || pinned.platform !== machine!.platform);
      if (moved) machine = pinned;
      if (sealed || moved) {
        await db.update(browsers).set({ ...(sealed ? { sealedAt: new Date() } : {}), ...(moved ? { fingerprint: machine! } : {}) })
          .where(eq(browsers.id, id));
      }
    } catch (e) {
      await releaseProfile({ id, orgId: auth.orgId, persist: !!input.persist }, auth.role === 'admin');
      await db.delete(browsers).where(eq(browsers.id, id));
      throw e;
    }
  }
  return { status: 201, body: await initialize(auth, id, template, kind, input, proxy, wba?.token ?? null, machine, idemKey ? undefined : clientSignal, cap?.token ?? null, unlocked) };
}

// The proxy goes in before Chromium is first asked: the check through it, then a restart
// of Chromium on it (none for a managed proxy whose switches came with the env, unless the exit's
// zone moves the identity). Its refusal (a bad password, an unreachable proxy) fails the create
// with its own code; the browser is cleaned up either way.
// With a fingerprint the timezone and languages are the fingerprint's (every layer of it agrees),
// so the proxy step leaves them alone; without one they follow the exit (geo.ts). A fingerprint
// that named no place is drawn again for the exit's country and timezone (`follow`), so the whole
// identity says where the exit is: the proxy's country when it gives one, the lookup's zone in it.
/** Whether the browser's sandbox was made from a saved profile (the browser_profile_id its create
 *  wrote), so it shares that profile's residential exit (residentialGrants.ts browserProfileOf). */
async function startedFromProfile(sandboxId: string): Promise<boolean> {
  const [r] = await db.select({ metadata: sandboxes.metadata }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  const m = r?.metadata as { browser_profile_id?: unknown } | null | undefined;
  return typeof m?.browser_profile_id === 'string' && m.browser_profile_id !== '';
}

async function setUpProxy(auth: AuthCtx, id: string, sandboxId: string, proxy: ResolvedProxy, opts: ExitOptions, launch: boolean): Promise<void> {
  try { await exitStep(id, sandboxId, proxy, opts, launch); }
  catch (e) {
    const err = e instanceof BrowserError && e.code === 'proxy_exit_unreachable' && await startedFromProfile(sandboxId)
      ? new BrowserError(e.status, e.code, e.message.replace(EXIT_ADVICE, PROFILE_EXIT_ADVICE)) : e;
    await failAndClean(auth, id, (err as Error).message); throw err instanceof BrowserError ? err : initFailed((err as Error).message);
  }
}

/**
 * How a create's exit is checked, built once per create (initialize) and passed whole to every
 * path that checks it, before the answer and after it. Whatever a later change adds to the check
 * (a rotation, a profile's sticky session, the host's lookup) is a field here, so no path can be
 * given one and not the other. Only `launch` differs between paths: whether Chromium already
 * runs with the proxy's switches.
 */
type ExitOptions = {
  /** The fingerprint owns the timezone and languages (proxy.ts applyProxy opts.geo false). */
  readonly fingerprinted: boolean;
  /** A fingerprint with no place, drawn again for the exit's (proxy.ts applyProxy opts.follow). */
  readonly follow: Follow | undefined;
  /** The fingerprint as drawn, and whether the caller named its place: with a fingerprint and no
   *  place of the caller's, the page runs the fingerprint's zone, which reads show (exitStep). */
  readonly fp?: Fingerprint | null;
  readonly ownPlace?: boolean;
  /** A managed proxy with a country: moves the sandbox to another exit when the check finds it
   *  elsewhere (proxy.ts managedExit, exitSession.ts rotateResidentialSession). */
  readonly rotate?: (sandboxId: string) => Promise<void>;
  /** The exit is a saved profile's sticky session (exitSession.ts): kept unless it is elsewhere. */
  readonly sticky?: boolean;
  /** The exit quality filter (exitQuality.ts, exitHostingFilterEnabled; proxy.ts applyProxy opts.hosting). */
  readonly hosting?: boolean;
  /** A managed proxy without a profile: gives the sandbox's exit up for a fresh one (exitSession.ts
   *  freshResidentialExit), for exitStep's second exit. */
  readonly fresh?: (sandboxId: string) => Promise<void>;
  /** The exit race of this create (exitRace.ts), set once the sandbox exists; null without one. */
  readonly race?: { settled: Promise<ExitRaceSettled> | null };
  /** The residential bytes saver (proxy.ts SAVER_SWITCHES) and its ad and tracker sub-flag (adHosts.ts),
   *  decided once at the create so the env and any launch file carry the same switches. */
  readonly saver?: boolean;
  readonly ads?: boolean;
};

/**
 * The one exit step of every create: before the answer (setUpProxy, restored or cold) and after it
 * (finishAfterAnswer, browsers.answer_at_restore). The check through the proxy (proxy.ts
 * applyProxy), then the row's proxy view with what it found. Anything that changes how an exit is
 * checked, moved or looked up belongs here, so both paths get it; applyProxy is called nowhere else
 * in this file (exitStep.guard.test.ts).
 */
async function exitStep(id: string, sandboxId: string, proxy: ResolvedProxy, opts: ExitOptions, launch: boolean): Promise<void> {
  const rotate = opts.rotate;
  // One slow or dead exit never loses a managed create on its own: an exit check that ends in
  // proxy_exit_unreachable (the race found no exit, or the exit it kept carried nothing or reached
  // neither DNS-over-HTTPS resolver) gives that exit up for a fresh session of the sandbox's own
  // (exitSession.ts freshResidentialExit: the race's key dropped, the session number moved on, pushed)
  // and checks it once more the way a create without the race does, in the guest, within the same
  // cap (proxy.ts EXIT_ACQUIRE). Once: a second failure fails the create, naming both. Never for a
  // saved profile's exit (its own rules, exitSession.ts), and never for a target the provider refused
  // on every session at once: that is a name it does not know, and a fresh session gets the same answer.
  // Measured on Dev 2026-12-06 (managed US, 50 creates, 5 at a time): 1 of 50 failed, its raced
  // exit reaching neither resolver, after 14.3 s.
  let race = opts.race;
  try {
    await once();
  } catch (e) {
    if (!(e instanceof BrowserError) || e.code !== 'proxy_exit_unreachable' || proxy.type !== 'managed' || opts.sticky || !opts.fresh) throw e;
    const r0 = race?.settled ? await race.settled : null;
    const target: ResidentialTarget = { country: proxy.country ? proxy.country.toLowerCase() : null, ...proxy.target };
    if (r0 && !r0.win && hasTargeting(target) && refusedOutright(r0.seen) !== null) throw e;
    const t0 = Date.now();
    try { await opts.fresh(sandboxId); } catch (m) {
      console.warn(`[browsers] ${id} ${sandboxId}: no second exit (the move failed: ${(m as Error).message}); the first: ${e.message.slice(0, 200)}`);
      throw e;
    }
    console.log(`[browsers] ${id} ${sandboxId}: a second exit after the first gave nothing: ${e.message.slice(0, 200)}`);
    race = undefined;
    try {
      await once();
    } catch (e2) {
      if (!(e2 instanceof BrowserError)) throw e2;
      throw new BrowserError(e2.status, e2.code, `${e2.message.replace(/\.?$/, '')}. A second exit was tried too; the first: ${e.message.replace(/^proxy: /, '').slice(0, 300)}`);
    }
    console.log(`[browsers] ${id} ${sandboxId}: the second exit passed in ${Date.now() - t0} ms`);
  }

  async function once(): Promise<void> {
    // With the exit race on (exitRace.ts), its answer is the exit lookup: the winner's IP and country,
    // through the session the sandbox now uses. No exit in the asked country within its budget fails
    // the create at once, with what each try saw. A winner the sandbox could not keep (a grant took
    // its own session first) leaves the lookup to the guest, as with the race off.
    // A targeted race passed over exits in the country but outside the rest of the target (its ASN, or
    // with strict_target its state or city): with none left, the create fails with that target's code,
    // as the guest's check would after the same tries.
    const r = race?.settled ? await race.settled : null;
    if (r && !r.win && r.tried > 0) {
      const tries = `${r.tried} tried within ${EXIT_RACE_BUDGET_MS} ms: ${r.seen.filter(Boolean).join('; ').slice(0, 400)}`;
      const miss = r.missed[0];
      if (miss) throw new BrowserError(502, miss.code, `proxy: ${miss.message} (${tries})`);
      // A target the provider refused on every session at once is not an exit that was slow: say so,
      // and what to ask instead.
      const target: ResidentialTarget | null = proxy.type === 'managed' ? { country: proxy.country ? proxy.country.toLowerCase() : null, ...proxy.target } : null;
      const refused = target && hasTargeting(target) ? refusedOutright(r.seen) : null;
      if (refused !== null) {
        throw new BrowserError(500, 'proxy_exit_unreachable',
          `proxy: the residential provider refused every session for ${describeTarget(target!)} at once (it answered ${refused} to `
          + `${r.tried} of ${r.tried}): it has no exit for that target by this name. Ask for another spelling of the city, a nearby city, `
          + `the state or the country (${r.seen.filter(Boolean).join('; ').slice(0, 300)})`);
      }
      // 500, as every other proxy_exit_unreachable: the edge swaps a 502's body for its own page.
      throw new BrowserError(500, 'proxy_exit_unreachable',
        `proxy: no residential exit${r.country ? ` in ${r.country}` : ''} answered within ${EXIT_RACE_BUDGET_MS} ms (${r.tried} tried: `
        + `${r.seen.filter(Boolean).join('; ').slice(0, 400)}). ${EXIT_ADVICE}${r.country ? ', or pick another country' : ''}`);
    }
    // The exit the race kept is the one used: its IP and country, and for a targeted race its city,
    // region, AS number and zone too, are what the browser's read records (proxyView: exit_ip, and
    // exit_city, exit_region, exit_asn, exit_in_target).
    const exit = r?.win && r.kept
      ? { ip: r.win.ip, country: r.win.country, timezone: r.win.timezone ?? null,
        ...(r.win.city ? { city: r.win.city } : {}), ...(r.win.region ? { region: r.win.region } : {}), ...(r.win.asn != null ? { asn: r.win.asn } : {}) }
      : undefined;
    const applied = await applyProxy(sandboxId, proxy, {
      geo: !opts.fingerprinted, follow: opts.follow, launch, rotate: rotate && (() => rotate(sandboxId)), sticky: opts.sticky ?? false, exit,
      saver: opts.saver ?? false, ads: opts.ads ?? false, ...(opts.hosting ? { hosting: true } : {}),
    });
    // With the fingerprint on and no place of the caller's, the page runs the fingerprint's zone,
    // redrawn at the exit or as drawn: the answer's timezone is that zone, never a country's main
    // zone the lookup did not name.
    const pageZone = opts.fp && !opts.ownPlace ? (applied.fingerprint ?? opts.fp).timezone : null;
    const shown = pageZone ? { ...applied, geo: { ...applied.geo, timezone: pageZone } } : applied;
    await db.update(browsers).set({ proxy: proxyView(proxy, shown), updatedAt: new Date() }).where(eq(browsers.id, id));
  }
}

/** One proxy session's remembered exit: its IP, its zone, and when it was last written (epoch seconds). */
type ExitZone = { ip: string; tz: string; at?: number };
/** Sessions a profile remembers at most. Each custom host:port is its own session, so without a cap
 *  a profile rotating through a proxy list would grow the row (and its replication, and every read
 *  of it) without end. */
const EXIT_ZONES_MAX = 16;
/** A session whose zone is unchanged is written again only this often, to keep its `at` fresh for
 *  eviction without a global write on every create. */
const EXIT_ZONE_REFRESH_S = 24 * 3600;
const validZone = (tz: unknown): tz is string => {
  if (typeof tz !== 'string') return false;
  try { checkFingerprintInput({ timezone: tz }); return true; } catch { return false; }
};

/** A managed target as a short stable string: its fields in a fixed order, hashed. */
const targetKeyOf = (proxy: Extract<ResolvedProxy, { type: 'managed' }>): string =>
  createHash('sha256').update(JSON.stringify(Object.entries(targetFields(resolvedTarget(proxy))).sort(([x], [y]) => (x < y ? -1 : 1)))).digest('hex').slice(0, 12);

/** The proxy session a profile's exit belongs to, which keys its remembered zone. A managed exit
 *  is kept per (org, profile, requested country) (residentialGrants.ts); a custom proxy is its type,
 *  host and port (hashed, never its credentials) and requested country. Not the country the exit
 *  lands in: a run that names no country, or another proxy, exiting in the same country would
 *  otherwise overwrite this session's zone. */
function exitSessionKey(proxy: ResolvedProxy, country: string): string {
  // A targeted exit (a state, city, ASN or the mobile pool) is its own session: the same profile in two
  // cities remembers two exits (residentialTargeting.ts targetedSessionKey keeps the provider's apart).
  if (proxy.type === 'managed') return proxy.target ? `managed:${country}:${targetKeyOf(proxy)}` : `managed:${country}`;
  const where = createHash('sha256').update(`${proxy.upstream.host.toLowerCase()}:${proxy.upstream.port}`).digest('hex').slice(0, 16);
  return `custom:${where}:${country}`;
}

/** The zone one proxy session's exit last had for a profile's browsers (browser_profiles
 *  exit_zones, keyed by exitSessionKey). Only that entry is read (`exit_zones -> key`), so a map of
 *  any size costs one entry. Null when there is none, it is not a zone, or the read fails. */
async function profileExitZone(auth: AuthCtx, profileId: string, session: string): Promise<ExitZone | null> {
  try {
    const [r] = await dbGlobal.select({ z: sql<unknown>`${browserProfiles.exitZones} -> ${session}::text` }).from(browserProfiles)
      .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, auth.orgId))).limit(1);
    const z = r?.z as { ip?: unknown; tz?: unknown; at?: unknown } | null | undefined;
    if (!z || typeof z !== 'object' || typeof z.ip !== 'string' || !validZone(z.tz)) return null;
    return { ip: z.ip, tz: z.tz, ...(typeof z.at === 'number' && Number.isFinite(z.at) ? { at: z.at } : {}) };
  } catch (e) {
    console.warn('[browsers] reading a profile\'s exit zone:', (e as Error).message);
    return null;
  }
}

/** Remembers the zone a profile's exit had, for its next browser whose lookup fails, and keeps the
 *  map at EXIT_ZONES_MAX sessions in the same statement: this session, then the managed ones, then
 *  the custom ones, each newest first by `at`. So a custom session is evicted before a managed one,
 *  and the oldest first. A map already over the cap is trimmed by its next write. A failed write
 *  costs only that memory, never the create. */
async function rememberExitZone(auth: AuthCtx, profileId: string, session: string, exit: ExitZone): Promise<void> {
  const entry = JSON.stringify({ [session]: { ip: exit.ip, tz: exit.tz, at: Math.floor(Date.now() / 1000) } });
  try {
    await dbGlobal.update(browserProfiles)
      .set({
        exitZones: sql`(
          SELECT coalesce(jsonb_object_agg(kept.k, kept.v), '{}'::jsonb) FROM (
            SELECT e.k, e.v FROM jsonb_each(coalesce(${browserProfiles.exitZones}, '{}'::jsonb) || ${entry}::jsonb) AS e(k, v)
            ORDER BY (e.k = ${session}::text) DESC, (e.k LIKE 'managed:%') DESC,
              (CASE WHEN e.v->>'at' ~ '^[0-9]{1,12}$' THEN (e.v->>'at')::bigint ELSE 0 END) DESC, e.k
            LIMIT ${EXIT_ZONES_MAX}
          ) AS kept
        )`,
      })
      .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, auth.orgId)));
  } catch (e) {
    console.warn('[browsers] remembering a profile\'s exit zone:', (e as Error).message);
  }
}

/** The country a browser with no proxy appears to be in: its region's (regions.ts
 *  egressCountryForRegion), from the ready general-pool hosts of the region's datacenters, the ones
 *  its sandbox create may land on (a browser names no dedicated pool). One small read of the hosts
 *  table; a failed read leaves only the region's override and its listed datacenters to go on. */
async function regionEgressCountry(publicRegion: string | null): Promise<string | null> {
  if (!publicRegion) return null;
  const dcs = resolveRegionToDatacenters(publicRegion);
  if (!dcs?.length) return egressCountryForRegion(publicRegion);
  try {
    const rows = await db.select({ region: hosts.region, zone: hosts.zone }).from(hosts)
      .where(and(inArray(hosts.region, dcs), eq(hosts.state, 'ready'), eq(hosts.pool, GENERAL_POOL)));
    return egressCountryForRegion(publicRegion, rows);
  } catch (e) {
    console.warn('[browsers] reading the hosts for the egress country:', (e as Error).message);
    return egressCountryForRegion(publicRegion);
  }
}

// The extensions go in once the sandbox runs and before Chromium is handed out: their files, the
// policy that allows them and the switch that loads them, then one Chromium restart. A failure
// fails the create with browser_extension_load_failed; the browser is cleaned up either way.
async function setUpExtensions(auth: AuthCtx, id: string, sandboxId: string, exts: AttachedExtension[], baseFlags: string[], restricted: boolean): Promise<void> {
  try { await installExtensions(sandboxId, exts, baseFlags, { restricted }); }
  catch (e) {
    const why = `the extensions could not be put into the browser: ${String((e as Error).message).slice(0, 300)}`;
    await failAndClean(auth, id, why);
    throw new BrowserError(502, 'browser_extension_load_failed', why);
  }
}

/**
 * START=2 and SUM for an env that releases a restored guest (it carries PT_BROWSER_START): the
 * guest exports it only once the file it reads holds exactly these lines (image.ts
 * ENV_COMPLETE_WAIT). SUM is the sha256 of the PT_BROWSER_ lines but SUM, as KEY=VALUE, sorted
 * bytewise, each ending in a newline: what `grep | LC_ALL=C sort | sha256sum` computes there.
 */
export function withEnvSum(env: Record<string, string>): Record<string, string> {
  if (!(START_ENV_KEY in env)) return env;
  const out: Record<string, string> = { ...env, [START_ENV_KEY]: '2' };
  delete out[SUM_ENV];
  const lines = Object.entries(out).filter(([k]) => k.startsWith('PT_BROWSER_')).map(([k, v]) => `${k}=${v}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  out[SUM_ENV] = createHash('sha256').update(lines.map((l) => l + '\n').join('')).digest('hex');
  return out;
}
const START_ENV_KEY = 'PT_BROWSER_START';

/**
 * The fingerprint a browser of this kind starts with. Headful: the screen is the virtual display's
 * (image.ts HEADFUL_SCREEN) and the window is maximized in its work area, so the fingerprint says
 * what the page will read rather than a drawn size. The work area keeps the drawn OS bars
 * (fingerprint.ts WORK_AREA: a Windows taskbar at the bottom, a GNOME or macOS bar at the top),
 * which the display keeps free once the env names them (image.ts HEADFUL_WORK_AREA_FROM_ENV); the
 * window is the display less those bars. With the display's own top bar for every OS, a Windows
 * fingerprint's env named the GNOME bar and its window sat below it.
 */
export function drawFingerprint(seed: string, kind: BrowserKind, fin: FingerprintInput, camo = false): Fingerprint {
  const drawn = fingerprintFor(seed, fin, undefined, camo);
  if (kind !== 'headful') return drawn;
  const { top, bottom } = drawn.workArea;
  return {
    ...drawn,
    screen: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height },
    window: { width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height - top - bottom },
  };
}

async function initialize(
  auth: AuthCtx, id: string, template: BrowserTemplate, kind: BrowserKind, input: CreateInput,
  proxy: ResolvedProxy | null = null, wbaToken: string | null = null, machine: Required<Machine> | null = null, gone?: AbortSignal, captchaToken: string | null = null,
  unlocked = false,
) {
  // Its client left (createBrowser): the browser is deleted at once, and the waits below stop.
  let abandoning: Promise<void> | null = null;
  const onGone = () => { abandoning ??= abandon(auth, id); };
  gone?.addEventListener('abort', onGone, { once: true });
  if (gone?.aborted) onGone();
  try {
    return await initializeSteps(auth, id, template, kind, input, proxy, wbaToken, machine, gone, captchaToken, unlocked);
  } catch (e) {
    if (!abandoning) throw e;
    await abandoning;
    throw clientGone();
  } finally {
    gone?.removeEventListener('abort', onGone);
  }
}

async function initializeSteps(
  auth: AuthCtx, id: string, template: BrowserTemplate, kind: BrowserKind, input: CreateInput,
  proxy: ResolvedProxy | null, wbaToken: string | null, machine: Required<Machine> | null, gone: AbortSignal | undefined, captchaToken: string | null,
  unlocked: boolean,
) {
  let sandboxId: string | null = null;
  const t0 = Date.now();
  // One deadline for the whole create (CREATE_DEADLINE_MS): past it the create fails itself and
  // cleans up, whatever step it is in, so the stale-start sweep never meets a create still going.
  // The step in flight carries on alone and records nothing after browser.failed: the sandbox-id
  // and ready writes are guarded by failed_at IS NULL, and failAndClean by its own guard.
  // browsers.answer_at_restore taken for this create, and how its exit is checked (built once below).
  let answerEarly = false;
  let exitOpts: ExitOptions | null = null;
  // What the hand-out read in its own transaction once its steps ended (handOutInOneTrip, handedOutReads); null
  // when it read nothing there.
  const handOut: { reads: ReturnType<typeof handedOutReads> } = { reads: null };
  const steps = (async () => {
    // The tag rides on the service channel: a caller's browser_id is stripped by the create.
    // So does the profile's, which keys a managed proxy's exit (residentialGrants.ts).
    // The machine (seed and platform) is the profile's pinned one, else the profile with the
    // default platform, so every browser started from it is the same machine; a browser without
    // one is its own (createBrowser, fingerprint.ts machineFor). Only the current recipe's guest
    // reads the fingerprint's env: no machine, no fingerprint.
    // A fingerprint that names no place (no country, timezone or locale) is put where the page
    // will see its address. Behind a proxy: in the proxy's country, then redrawn at the exit's zone
    // once the check finds it (`follow`, below). With no proxy, only the timezone moves, to the
    // zone of the country its region's hosts are in (regionEgressCountry); the languages stay US
    // English, which agents want and which is common with a European zone. A profile's browser
    // with no proxy keeps the US default: a profile stores no country, and the machine it signed
    // in as must not change with the region a browser of it lands in.
    const fpIn: FingerprintInput = { ...(input.fingerprint || {}), ...(machine ? { platform: machine.platform } : {}) };
    const placeNamed = !!(fpIn.country || fpIn.timezone || fpIn.locale);
    const proxyCountry = proxy?.country?.toUpperCase() ?? null;
    // A targeted state names the zone too (residentialTargeting.ts targetZone). A targeted city is
    // always left to the exit, state or not (El Paso is in Texas and on Mountain time): the fingerprint
    // follows the zone the lookup gives, with the state's only when it gives none (proxy.ts geoLookupFor).
    const proxyZone = proxy?.type === 'managed' ? targetZone(proxy.target) : null;
    if (!placeNamed && input.fingerprint !== false) {
      if (proxy) {
        if (proxyCountry && SUPPORTED_COUNTRIES.includes(proxyCountry)) fpIn.country = proxyCountry;
        if (proxyZone && fpIn.country && !(proxy.type === 'managed' && proxy.target?.city)) fpIn.timezone = proxyZone;
      } else if (!input.profileId) {
        // The region the sandbox create lands in: the one asked for, else the template's, else this
        // control plane's (sandboxes.ts effectiveRegion and landingRegion, which this mirrors).
        const egress = await regionEgressCountry(landingRegionFor(
          normalizeToPublicRegion(input.region) ?? normalizeToPublicRegion(template.region), PT_REGION));
        const zone = egress ? countryPlace(egress)?.timezone : undefined;
        if (zone) fpIn.timezone = zone;
      }
    }
    // Camouflage wave 3 (browsers.camo_wave3, per org): the draw, Chromium's switches and the init
    // script of a browser created with it on (image.ts CAMO_ENV); off, all three as they always were.
    // Wave 4 (browsers.camo_wave4) is wave 3's draw and switches, and more of the proxy's and the
    // init script's: the env names the wave.
    const camo = browserCamoWave(auth.orgId);
    // Browsers that read like a person's: on for the org (its grant, else flags.browser_human_like).
    const human = browserHumanLikeEnabled(auth.orgId);
    // Headful: the screen is the virtual display's and the window is maximized in its work area
    // (drawFingerprint); headless with a viewport: the page's viewport the create asked for.
    const poolVp = poolScreenViewport(input, kind, machine);
    const draw = (fin: FingerprintInput): Fingerprint => {
      const drawn = drawFingerprint(machine?.seed ?? id, kind, fin, camo >= 3);
      return kind !== 'headful' && input.viewport ? withViewport(drawn, input.viewport) : poolVp ? onViewportScreen(drawn, poolVp) : drawn;
    };
    const fp = machine ? draw(fpIn) : null;
    // No place named by the caller: the exit's, once the check finds it. A proxy's country picks
    // the country (geo.ts launchGeo keeps it over the lookup's), and the lookup the zone inside it,
    // so a US proxy whose exit is in New York presents America/New_York, not a zone drawn for the US.
    // The zone moves only on the lookup's word: with none (a failed lookup, or a zone outside the
    // country), a profile keeps the zone its exit last had (exit_zones; the same IP when the lookup
    // gave one), anyone else the zone it was drawn with. Same IP, cookies and a new zone is a strong
    // bot signal. The memory is per proxy session (exitSessionKey), so only a proxy that names a
    // country has one. No follow where nothing can move: a proxy country of one zone (or one the
    // fingerprint does not know) settles the identity at create.
    const canMove = !proxyCountry || countryZones(proxyCountry).length > 1;
    const exitKey = proxy && proxyCountry ? exitSessionKey(proxy, proxyCountry) : null;
    const keptExit = fp && !placeNamed && canMove && input.profileId && exitKey ? await profileExitZone(auth, input.profileId, exitKey) : null;
    const seen: { exit?: ExitZone } = {};
    const follow: Follow | undefined = fp && !placeNamed && canMove
      ? (geo, lookup) => {
        if (!geo.country || !SUPPORTED_COUNTRIES.includes(geo.country)) return null;
        const found = lookup?.country === geo.country && geo.timezone && lookup.timezone === geo.timezone ? geo.timezone : null;
        if (found && lookup?.ip && exitKey && !lookup.zoneFromTarget) seen.exit = { ip: lookup.ip, tz: found };
        const zone = found ?? (keptExit && (!lookup?.ip || lookup.ip === keptExit.ip) ? keptExit.tz : null);
        const next = draw({ ...fpIn, country: geo.country, ...(zone ? { timezone: zone } : {}) });
        // Nothing changes: no redraw, and Chromium keeps the identity it started with.
        return JSON.stringify(next) === JSON.stringify(fp) ? null : next;
      }
      : undefined;
    const restricted = input.cdp_access === 'restricted';
    // A managed proxy with the fingerprint on: all a proxy changes for Chromium is two constant
    // switches (proxy.ts launchFlags). They ride on the create's env (image.ts LAUNCH_FLAGS_ENV),
    // so Chromium starts with them: no launch file, no restart (1 s of the supervisor's loop plus a
    // Chromium start), and the browser takes the restored path. The exit is still checked before
    // the create answers. Chromium restarts only when the exit's zone moves the identity (`follow`
    // redraws it); a place known at create, a country of one zone, or an exit in the zone drawn
    // keeps it as it started. Measured on Dev 2026-12-03: 4.6-6.0 s per managed create against 1.2 s.
    const quickProxy = proxy?.type === 'managed' && fp !== null;
    // flags.browser_agent_compat, read once per create: the guest's input focus and upload paths
    // (image.ts AGENT_COMPAT_ENV) and the restored path's wait for Chromium (below).
    const agentCompat = browserAgentCompatEnabled(auth.orgId);
    // The residential bytes saver (proxy.ts SAVER_SWITCHES), for an org that has it: decided once, here,
    // so the create's env and any launch file written later carry the same switches. Its ad and
    // tracker sub-flag (adHosts.ts) writes the guest's /etc/hosts before the exit check.
    const saver = proxy?.type === 'managed' && browserProxySaver(auth.orgId);
    const ads = saver && browserProxySaverAds(auth.orgId);
    // A managed exit outside the country asked for is moved on from (exitSession.ts). A browser from
    // a profile starts on the exit its profile last kept in this country, and the exit it ends on
    // is the profile's from then on. One that found no exit in the country leaves the profile past
    // every exit it tried: the provider keeps each for days, so starting again on them would only
    // find them elsewhere again. An exit no lookup could place (proxy_exit_unverified) is counted
    // against, and given up only when that happens again in a row (exitSession.ts).
    const exitTarget: ResidentialTarget | null = proxy?.type === 'managed' ? resolvedTarget(proxy) : null;
    const sticky = !!(proxy?.type === 'managed' && proxy.country && input.profileId);
    const start = sticky ? await profileExitState(auth.orgId, input.profileId!, exitTarget!) : { n: 0, unverified: 0 };
    const startSession = start.n;
    let session = startSession;
    // How the exit is checked, built once (exitStep): the fingerprint and its place, the exit's
    // rotation and a profile's sticky session.
    exitOpts = {
      fingerprinted: fp !== null, follow, fp, ownPlace: placeNamed,
      rotate: async (sid: string) => { session = await rotateResidentialSession(sid); }, sticky, saver, ads,
      // The exit quality filter (exitQuality.ts) for the org: a hosting or proxy network's exit is moved from.
      hosting: proxy?.type === 'managed' && exitHostingFilterEnabled(auth.orgId),
      // A second exit for a create whose first gave nothing (exitStep): never a profile's, which keeps its own.
      ...(proxy?.type === 'managed' && !sticky ? { fresh: async (sid: string) => { session = await freshResidentialExit(sid); } } : {}),
      race: { settled: null },
    };
    // The exit race (exitRace.ts): beside the sandbox create, so the create waits for none of it.
    const race = startExitRace(auth.orgId, id, proxy?.type === 'managed' ? proxy : null, input.profileId);
    const proxyStep = async (sid: string, launch: boolean) => {
      try {
        await setUpProxy(auth, id, sid, proxy!, exitOpts!, launch);
      } catch (e) {
        if (sticky && e instanceof BrowserError && (e.code === 'proxy_exit_country_mismatch' || e.code === 'proxy_exit_asn_mismatch' || e.code === 'proxy_exit_outside_target')) {
          await recordProfileExitSession(auth.orgId, input.profileId!, exitTarget!, session + 1);
        } else if (sticky && e instanceof BrowserError && e.code === 'proxy_exit_unverified') {
          await recordProfileExitUnverified(auth.orgId, input.profileId!, exitTarget!, session);
        }
        throw e;
      }
      if (sticky && (session !== startSession || start.unverified > 0)) await recordProfileExitSession(auth.orgId, input.profileId!, exitTarget!, session);
      // The zone the exit had into the profile's memory when it is new (exit_zones).
      const exit = seen.exit;
      const same = keptExit && exit && keptExit.ip === exit.ip && keptExit.tz === exit.tz
        && (keptExit.at ?? 0) > Date.now() / 1000 - EXIT_ZONE_REFRESH_S;
      if (exit && exitKey && input.profileId && !same) await rememberExitZone(auth, input.profileId, exitKey, exit);
    };
    // The mode in the env too: the guest's CDP proxy refuses every client until the filter is in.
    // A managed proxy's DNS-over-HTTPS policy is written by the supervisor before Chromium first
    // starts when the env names it (image.ts DOH_ENV), and by the proxy step before its restart.
    // console_events in the env as well, so every start and resume of the box keeps it.
    const baseEnv: Record<string, string> = {
      ...envFor(template.name), ...(fp ? fingerprintEnv(fp) : input.viewport && kind === 'headless' ? viewportEnv(input.viewport) : {}),
      ...(restricted ? { [CDP_ACCESS_ENV]: 'restricted' } : {}),
      // The back/forward cache (flags.browser_bfcache, the org's browserBackForwardCache): read at the create.
      ...(browserBackForwardCacheEnabled(auth.orgId) ? { [BFCACHE_ENV]: '1' } : {}),
      ...(input.console_events ? { [CONSOLE_EVENTS_ENV]: '1' } : {}),
      // Action speed (flags.browser_action_speed, the org's browserActionSpeed): read at the create.
      ...(browserActionSpeedEnabled(auth.orgId) ? { [ACTION_SPEED_ENV]: '1' } : {}),
      // The lean launch (flags.browser_lean_launch, the org's browserLeanLaunch): the supervisor starts Chromium
      // from the lean switch list (image.ts LEAN_ENV) at every start of the box.
      ...(browserLeanLaunchEnabled(auth.orgId) ? { [LEAN_ENV]: '1' } : {}),
      // Reduced motion (flags.browser_reduced_motion, the org's browserReducedMotion): read at the create.
      ...(browserReducedMotionEnabled(auth.orgId) ? { [REDUCED_MOTION_ENV]: '1' } : {}),
      // Fast ready (flags.browser_fast_ready, the org's browserFastReady): read at the create.
      ...(browserFastReadyEnabled(auth.orgId) ? { [FAST_READY_ENV]: '1' } : {}),
      ...(camo ? { [CAMO_ENV]: String(camo) } : {}),
      ...(agentCompat ? { [AGENT_COMPAT_ENV]: '1' } : {}),
      ...(quickProxy ? { [LAUNCH_FLAGS_ENV]: launchFlags(null, 'managed', saver).join(' ') } : {}),
      // The unlocked browser (browsers/unlocked.ts), as createBrowser decided and recorded it (browsers.unlocked_at).
      ...(unlocked ? { [UNLOCKED_ENV]: '1' } : {}),
      // Browsers that read like a person's: on for the org (its grant, else flags.browser_human_like),
      // the guest focuses the start page, presses like a mouse and starts headful Chromium sooner.
      ...(human ? { [HUMAN_ENV]: '1' } : {}),
      ...(proxy?.type === 'managed' ? { [DOH_ENV]: '1' } : {}),
    };
    // A live image (liveImage.ts): the same browser from a template whose image holds Chromium
    // already running, for a create in a live class while browsers.live_image is on for the org.
    // Its env adds what the guest checks at the restore; anything else is the regular template.
    // Never for a warm-pool fill (warmPool.ts): each pooled browser starts its own Chromium, as a cold
    // create does, so no two claims share a resumed Chromium's state.
    const live = input.pool ? null : await liveTemplateFor(auth.orgId, baseEnv, liveEligible({
      // A live template is captured at the default size: never a bigger browser's.
      kind, current: template.name === BROWSER_KINDS[kind].template && (template.vcpu ?? DEFAULT_BROWSER_VCPU) === DEFAULT_BROWSER_VCPU,
      fingerprinted: fp !== null, profile: !!input.profileId || !!input.prepare,
      restricted, webBotAuth: !!wbaToken || !!input.web_bot_auth, consoleEvents: !!input.console_events,
      extensions: !!input.extensions?.length, proxy: proxy?.type ?? null, quickProxy: quickProxy && !follow,
      // A list step's env (image.ts LIST_STEP_ENVS) changes the regular template's switches, never a live image's.
      guestSteps: !!input.solve_captchas || !!input.record || !!input.viewport || camo > 0 || human || agentCompat || [...LIST_STEP_ENVS].some((k) => baseEnv[k] === '1'),
    }));
    if (live) console.log(`[browsers] ${id}: live image ${live.name}`);
    // A warm-pool fill whose bucket has fewer than its floor off the org's preferred hosts keeps that floor
    // there (preferHosts.ts): its create ranks the other hosts first, so a create that falls back is warm too.
    const hostFloor = input.pool ? await wantsFloorFill(auth.orgId, id).catch(() => false) : false;
    const createOn = (tpl: { id: string }, env: Record<string, string>) => sbxCall(auth, 'POST', '/', {
      template: tpl.id,
      envVars: Object.keys(env).length ? env : undefined,
      // A restricted browser's CDP port is exposed only once its filter is in and proven (the
      // mint at the end exposes it): a guest restored without the create's env serves full CDP
      // until the filter is written, and no URL can reach it before then.
      // Nor is a warm-pool fill's (warmPool.ts): its first URL is its claim's, so nothing reaches it before.
      expose: restricted || input.pool ? undefined : [{ port: BROWSER_PORT, public: false }],
      auto_stop_minutes: input.idle_timeout_minutes ?? 0,
      auto_resume: true,
      // The maximum run time rides on the sandbox (limits.ts LIFETIME_KEY).
      ...lifetimeCreateBody(input),
      wait: true,
      // Its size: the kind's at the org's vCPUs (image.ts browserSpec), whichever template serves it.
      ...kindSpec(kind, template.vcpu).sandbox,
      ...(input.region ? { region: input.region } : {}),
      // A managed proxy is the sandbox's residential proxy: its refusal (no provider,
      // not paid for) comes back before any sandbox exists.
      ...sandboxNetwork(proxy),
    }, undefined, { browser_id: id, ...(input.profileId ? { browser_profile_id: input.profileId } : {}), ...(startSession ? { residentialSession: startSession } : {}),
      ...(race ? { residentialExitRaceUntil: race.until } : {}),
      // A warm-pool fill's sandbox is platform inventory until a create claims it (warmPool.ts).
      ...(input.pool ? { pool: true as const } : {}),
      ...(hostFloor ? { hostFloor: true as const } : {}),
      // Not billed until the browser is handed out (billingHold.ts): a create that fails costs nothing.
      browserBillingHeld: true,
    });
    const tPre = Date.now();
    let res = await createOn(live ?? template, withEnvSum({ ...baseEnv, ...(live?.env ?? {}) }));
    // The live template went between the lookup and the create (the keeper retired it, or it is no
    // longer ready): the regular template, with the env a create without live images sends.
    if (live && !(res.body?.id ?? res.body?.sandbox_id) && (res.status === 404 || res.status === 409)) {
      console.log(`[browsers] ${id}: live image ${live.name} gone (${res.status} ${res.body?.code ?? res.body?.error ?? ''}); the regular template`);
      res = await createOn(template, withEnvSum(baseEnv));
    }
    sandboxId = res.body?.id ?? res.body?.sandbox_id ?? null;
    const tSbx = Date.now();
    // An error can come after the sandbox was made (the sandbox route lost its database connection
    // once the create had committed, and answered 503 with no id): its tag still finds it. It is then
    // this create's sandbox, failed and cleaned up below like any other; never a browser row deleted
    // as "refused before any sandbox existed" with its sandbox left running and billed, unseen by
    // every sweep (they all start from the browser row).
    if (res.status >= 400 && !sandboxId) sandboxId = (await liveSandboxIds({ id, orgId: auth.orgId, sandboxId: null }))[0] ?? null;
    // The winner goes on the sandbox as soon as both exist (its first grant waits for it); the exit
    // step reads the outcome.
    if (race && sandboxId) {
      const settled = race.settle(sandboxId);
      settled.catch(() => {});
      exitOpts.race!.settled = settled;
    }
    if (res.status >= 400 && !sandboxId) {
      // Refused before any sandbox existed: nothing to clean, and a retry with
      // the same key should try again rather than replay the refusal.
      // The lease first: a row deleted before its lease is released would name a holder no region has.
      await releaseProfile({ id, orgId: auth.orgId, persist: !!input.persist }, auth.role === 'admin');
      const gone = await db.delete(browsers).where(and(eq(browsers.id, id), isNull(browsers.failedAt))).returning({ id: browsers.id });
      // The sandbox layer said nothing of its create was saved (a database failure before its COMMIT:
      // retryable, apiOnError.ts) and this browser's row is gone: so is this create, and it says so.
      // A row this delete did not remove (marked failed meanwhile) still stands: not retryable then.
      const refused = passthrough(res);
      if (res.body?.retryable === true && gone.length === 1) refused.extra = { ...refused.extra, retryable: true };
      throw refused;
    }
    if (sandboxId) {
      // Not over a failed row either (the deadline passed, or the stale-start sweep marked it):
      // browser.created never follows browser.failed, and the new sandbox is cleaned up.
      const kept = await db.update(browsers).set({ sandboxId, updatedAt: new Date() })
        .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt))).returning({ id: browsers.id });
      if (!kept.length) {
        if (await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
        const why = 'the browser failed while its sandbox was being created';
        await failAndClean(auth, id, why);
        throw initFailed(why);
      }
      await recordBrowserEvent(id, 'browser.created', 'starting');
    }
    if (res.status >= 400 || !sandboxId) throw new Error(`sandbox create answered ${res.status}: ${res.body?.error ?? 'no sandbox id'}`);
    const tRow = Date.now();
    // Create exposes the port itself when its 60 s hold saw the box running, and
    // says so in `exposed`. Only a create whose hold ran out needs the call here.
    const exposed = res.status === 201 && Array.isArray(res.body?.exposed)
      && res.body.exposed.some((x: any) => x?.port === BROWSER_PORT);
    // A browser restored from the template's image (no proxy to set up, or a managed one whose
    // switches rode the create's env) is handed out once its sandbox runs and its CDP proxy
    // listens: its Chromium starts as
    // the restore ends, and the proxy holds a client's upgrade until Chromium answers and the
    // fingerprint's session is on it (guest/cdp-proxy.cjs). The listening check also releases a
    // guest whose host did not write the create's env (image.ts captureHold). No CDP probe runs
    // beside it: its answer was never read, and a second node in the guest, holding an upgrade on
    // the proxy, took CPU from the Chromium that is starting (its first answer 48-73 ms later, p50,
    // Dev guests with a warm page cache, 2026-12-03). Until a read's own probe gets an answer
    // (checkedView marks Chromium answered), a read shows such a browser `starting` (deriveStatus).
    // Anything else, or a restored guest whose proxy does not listen in time, waits for Chromium as
    // before. A restricted browser waits too: its filter goes in first.
    // A profile step marked early (the state loader: its script waits for Chromium inside the guest,
    // profileGuest.ts connect) runs below on the restored path too, so writing the state and starting
    // the script overlap Chromium's start; the create still answers only once loaded. Any other step
    // still waits for Chromium first.
    const sid = sandboxId;
    // Extensions restart Chromium on them (extensionsGuest.ts), so such a create waits for it too.
    // A warm-pool fill's port is never exposed (its claim exposes it): it is restorable all the same.
    // Not a restricted one, a fill's either: its filter is written and proven on the path below.
    const restorable = res.status === 201 && res.body?.via === 'restore' && res.body?.state === 'running' && (exposed || !!input.pool)
      && (!input.prepare || input.prepare.early === true) && (!proxy || quickProxy) && !restricted && !input.extensions?.length;
    // browsers.answer_at_restore: a restored managed create answers once its CDP proxy listens, as
    // one with no proxy does, and its exit check finishes after the answer (finishAfterAnswer). The
    // proxy holds every client from before the answer until the check releases it. Not with a
    // profile to load: that create answers after its exit check, as with the flag off.
    // Not a warm-pool fill: nobody waits for its answer, and it is claimable only once its exit is checked.
    answerEarly = restorable && !input.prepare && !input.profileId && !follow && proxy?.type === 'managed' && !input.pool && browserAnswerAtRestoreOn(auth.orgId);
    const restored = restorable && await proxyListening(sid, answerEarly);
    if (restored) {
      // flags.browser_agent_compat: the create answers once a client's upgrade is answered at once. A
      // client with a short connect deadline (agent-browser gives up after 5 s) otherwise met Chromium
      // still starting behind the proxy's hold: Dev 2026-12-05, the first upgrade after a 2.6 s create
      // took 1.6-6.5 s, later ones 0.1 s, and agent-browser's connect timed out at 5.1 s. Off: no probe
      // runs, as before. Not with answer_at_restore (answerEarly): its exit hold keeps every client
      // out until the check after the answer, by design. Same total time to a working connection.
      const ready: Promise<Error | null> = agentCompat && !answerEarly
        ? waitCdp(sid, Date.now() + CDP_READY_TIMEOUT_MS, gone).then(() => null, (e: Error) => e)
        : Promise.resolve(null);
      // The exit check runs while Chromium starts; a dead exit still fails the create.
      if (proxy && !answerEarly) await proxyStep(sid, false);
      const notReady = await ready;
      if (notReady) throw notReady;
    } else {
      // A hold asked for and not confirmed (the proxy did not listen in time) is dropped, not released:
      // this create checks its exit before it answers, and nothing in its guest may read as a check that
      // passed (reapStrandedStarts). Best effort now; retried first thing once the box runs below,
      // before anything probes Chromium through the proxy the hold would block.
      let holdLeft = false;
      if (answerEarly) { answerEarly = false; holdLeft = await dropExitHold(sid).then(() => false, () => true); }
      await waitReady(sid, res.status === 201 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS, async () => {
        if (holdLeft) { await retried(() => dropExitHold(sid)); holdLeft = false; }
        if (!exposed && !restricted && !input.pool) {
          // As this browser's own (service metadata): the sandbox API refuses any other expose of a browser's port.
          const ex = await sbxCall(auth, 'POST', `/${sid}/expose`, { port: BROWSER_PORT, public: false }, undefined, { browser_id: id });
          if (ex.status >= 400) throw new Error(`exposing port ${BROWSER_PORT} answered ${ex.status}: ${ex.body?.error ?? ''}`);
        }
        if (restricted) await restrictCdp(auth, id, sid, 'write');
        if (proxy) await proxyStep(sid, !quickProxy);
        // After the proxy's step, which may have written the launch flags: the extensions' switch
        // joins them. Without a flags file, Chromium's are the env's (a quick proxy's switches).
        if (input.extensions?.length) await setUpExtensions(auth, id, sid, input.extensions, quickProxy ? launchFlags(null, 'managed', saver) : [], restricted);
      }, gone);
    }
    const tReady = Date.now();
    // Proven before a profile's cookies go in: a client of the proxy cannot read them.
    if (restricted) await restrictCdp(auth, id, sid, 'prove');
    // Recording from before anything is loaded: a create that asked for it fails rather than hand
    // out a browser that does not record.
    if (input.record) {
      try { await startRecorder(sid, input.recorder, restricted); }
      catch (e) {
        await failAndClean(auth, id, `session recording could not start: ${(e as Error).message}`);
        throw new BrowserError(502, 'browser_recording_failed', `session recording could not start in the browser: ${(e as Error).message}`);
      }
    }
    if (input.console_events) await markConsoleEvents(auth, id, sid);
    if (input.block_ads && !await writeAdHosts(sid)) {
      await failAndClean(auth, id, BLOCK_ADS_FAILED);
      throw new BrowserError(500, 'browser_block_ads_failed', BLOCK_ADS_FAILED);
    }
    const tExtras = Date.now();
    // The solver goes in beside the steps below (two guest calls), and is proven before the browser
    // is handed out. Settled to its error, so a step below that fails first leaves nothing unhandled.
    const solver = input.solve_captchas ? installSolver(sid).then(() => null, (e: Error) => e) : null;
    if (input.prepare) {
      // chromiumUp: off the restored path the wait above saw Chromium answer, so the step need not wait for it.
      try { await input.prepare(sandboxId, { chromiumUp: !restored }); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e instanceof BrowserError ? e : initFailed((e as Error).message); }
    }
    if (wbaToken) {
      try { await startSigner(sandboxId, wbaToken); }
      catch (e) { await failAndClean(auth, id, (e as Error).message); throw e; }
    }
    const solverError = solver && await solver;
    if (solverError) {
      const why = `the CAPTCHA solver could not be set up in the browser: ${solverError.message}`;
      await failAndClean(auth, id, why);
      throw initFailed(why);
    }
    // The CAPTCHA agent goes in once the page's identity and proxy are settled, and is proven to run.
    // An auto browser runs it too: its verdict on each page is what moves the egress (auto.ts).
    if (captchaToken && (input.captcha || input.auto)) {
      // First-page block recovery (blockRecovery.ts): the org's grant, never for a saved profile's browser
      // (its exit is its account's identity), one given saved logins, or auto's own egress ladder.
      const recover = blockRecoveryEnabled(auth.orgId) && !input.profileId && !input.credentialIds?.length
        && (!input.auto || input.auto.egress === 'fixed');
      // The platform rung's identities, drawn from this browser's own seed, and the org's remembered hosts.
      const platformAuto = input.captcha?.platform_auto && machine && fp
        ? await platformAutoConfig(auth.orgId, fp.platform, (p) => drawFingerprint(machine.seed, kind, { ...fpIn, platform: p }, camo >= 3)).catch(() => null)
        : null;
      // Its exit ladder (browserBlockLadder): up to three checked exits for the browser's first site.
      const ladder = recover && blockRecoveryLadderEnabled(auth.orgId);
      // A first page Cloudflare's edge refused outright switches its exit too (browserBlockCloudflare).
      const cf = recover && blockRecoveryCloudflareEnabled(auth.orgId);
      // A first page PerimeterX challenged gets one switch without the ladder too (browserBlockPerimeterX).
      const px = recover && blockRecoveryPerimeterXEnabled(auth.orgId);
      try { await installCaptchaAgent(sandboxId, captchaToken, input.captcha ?? null, input.auto ?? null, { recover, ladder, cf, px, platformAuto }); }
      catch (e) {
        await failAndClean(auth, id, (e as Error).message);
        throw e instanceof CaptchaError ? new BrowserError(e.status, e.code, e.message) : e;
      }
    }
    // Last, so the start tab's first request goes out as every later one will: through the proxy,
    // signed, with the profile's cookies, through a restricted browser's filter.
    if (input.start_url) await openStart(auth, id, sandboxId, input.start_url);
    // A maximum run time counts from here, not from the create call (limits.ts CLOCK). Its own statement,
    // before the hand-out's transaction and never in it: that transaction would then hold this sandbox's row
    // beside the billing watermark's (handOutInOneTrip).
    if (input.max_duration_minutes !== undefined) await restartClock(sandboxId);

    // Answered before the exit check: ready (readyAt) once finishAfterAnswer has released the hold.
    // Every create but a restored one has seen Chromium answer by now (chromiumAnsweredAt); a
    // restored one's mark is a read's probe's (checkedView), never overwritten here.
    // A warm-pool fill's answer mark is fillPoolBrowser's, once its create path has returned: the claim
    // takes only an answered fill, so none is claimed while this create can still fail or pause it.
    const answered = !(restored || input.pool);
    if (!answerEarly) {
      // In one round trip (handOutInOneTrip): the ready mark, billing from it, browser.ready, and the reads the
      // hand-out below makes (the row, and the exposure its first URL is minted from), in one transaction, where
      // the steps one by one took six: ~48 ms fewer at Prod us-east's ~9.5 ms a round trip (2026-12-11). An org
      // with direct routing still reads its direct URL's host after it (mintCdp), as before.
      const inOne = await handOutInOneTrip(auth, id, sandboxId, new Date(), { answered, pooled: !!input.pool });
      handOut.reads = inOne ? handedOutReads(inOne.reads) : null;
      if (!inOne) {
        // Its transaction failed, so nothing of it was kept: the same steps one by one, as before. Only a browser
        // not marked ready yet, which on this path is every one but one whose transaction committed and whose
        // answer was lost: that one's billing and browser.ready went out with it, and are not sent twice.
        const now = new Date();
        const readied = await db.update(browsers).set({ readyAt: now, updatedAt: now, ...(answered ? { chromiumAnsweredAt: now } : {}) })
          .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt), isNull(browsers.readyAt))).returning({ id: browsers.id });
        if (readied.length) { await billFromHandOut(id, sandboxId, now); await recordBrowserEvent(id, 'browser.ready', 'running'); }
      }
    }
    // Where a create's steps spend their time, in order: pre= the reads before the sandbox create
    // (egress country, live template, profile exit, floor fill), sbx= the sandbox create (admission,
    // placement and, when it waits, the host's restore; a second create when the live image is gone),
    // row= the browser row and its created event, ready= the box running and Chromium answering or its
    // proxy listening, with expose, the restriction write, the proxy step and extensions (which restart
    // Chromium), extras= the restriction proof, recording, console, ad hosts, rest= solver, prepare,
    // signer, CAPTCHA agent, start URL, the clock restart, the ready mark and billing, and with them (in
    // one round trip, handOutInOneTrip) the row and exposure reads the answer is made from. Not in total=:
    // createBrowser's work before these steps, and the CDP URL after them (and the reads, for a hand-out
    // step by step or an early answer). A no-pool create on a busy host (2026-12-11) took 1,085 ms at
    // p50 against a 346 ms host restore, and nothing said where the other ~740 ms went.
    const tEnd = Date.now();
    console.log(`[browser-timing] ${id} ${sandboxId} total=${tEnd - t0} pre=${tPre - t0} sbx=${tSbx - tPre} row=${tRow - tSbx} ready=${tReady - tRow} extras=${tExtras - tReady} rest=${tEnd - tExtras} restored=${restored} early=${answerEarly} pool=${!!input.pool}`);
  })();
  steps.catch(() => {});   // past the deadline nobody awaits it; its failures are handled in it or guarded
  try {
    await beforeDeadline(steps, t0 + createDeadlineMs);
  } catch (e) {
    // Its client left: initialize deletes it (abandon), not as a failure.
    if (gone?.aborted) throw e;
    if (e instanceof BrowserError) throw e;
    // A sandbox deleted under the create (the CDP wait saw it gone) is a DELETE in flight: it
    // removes the sandbox, then marks the browser. Wait for that mark briefly, so the create
    // answers 404 'deleted while it was starting' rather than a failed start.
    if ((e as Error).message === SANDBOX_GONE) {
      for (let i = 0; i < 20 && !(await browserMarkedDeleted(id)); i++) await Bun.sleep(150);
    }
    if (await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
    const why = (e as Error).message;
    if (await failAndClean(auth, id, why)) throw initFailed(why);
    // The ready write committed before the failure could: browser.ready went out and the browser
    // is ready, so it is handed out below. Its steps only have the event left to record.
    await steps.catch(() => {});
    // Read again below, after the failure's own reads and writes, as before.
    handOut.reads = null;
  }
  // Started before anything below can fail: whatever happens to this answer, the browser's exit
  // check finishes, and either releases its clients or refuses them and cleans up.
  const finishing = answerEarly && proxy && exitOpts ? finishAfterAnswer(auth, id, sandboxId!, proxy, exitOpts, t0) : null;
  // The hand-out's own reads, made in its transaction after its ready mark (handOutInOneTrip): a browser marked
  // deleted (and not failed) by then is cleaned up here as cleanIfDeleted cleans it, from the same row. A delete
  // that commits after them lands on a browser already handed out, as one after cleanIfDeleted's read always did.
  // None (an early answer, a hand-out step by step, its row left out): read now, as before.
  const handed = handOut.reads;
  if (handed) {
    if (handed.row.deletedAt && !handed.row.failedAt) { await deleteSandboxes(auth, handed.row); throw deletedWhileStarting(); }
  } else if (await cleanIfDeleted(auth, id)) throw deletedWhileStarting();
  // Past ready the browser has sent browser.ready and is the caller's by id. Only a sandbox that
  // is gone or failed fails it now (browser.failed, cleanup). Anything else, such as a pause
  // landing or a transient error minting the CDP URL, keeps the browser and answers a retryable
  // error: a retry with the same Idempotency-Key, or POST /v1/browsers/:id/cdp-url, hands it out.
  let v: BrowserView;
  // A warm-pool fill reads the browser it pooled (Dev lane 2026-12-06: with the pooled rows left out
  // here, every fill failed "browser not found" and no create was ever served from a pool).
  try { const { row, sbx } = handed ?? await load(auth, id, !!input.pool); v = view(row, sbx); }
  catch (e) { throw notHandedOut(id, (e as Error).message); }
  // A check that already failed is the create's own error, with its code, as with the flag off.
  if (finishing && v.status === 'failed') {
    const err = await finishing;
    if (err instanceof BrowserError) throw err;
  }
  if (v.status === 'failed' || v.status === 'deleted') {
    const why = v.last_error ?? `the browser sandbox is ${v.status === 'deleted' ? 'gone' : 'failed'}`;
    await failAndClean(auth, id, why, true);
    throw initFailed(why);
  }
  // Answered before the exit check, the browser reads `starting` until the hold is released (or
  // `running`, when the check was already done).
  if (v.status !== 'running' && !(answerEarly && v.status === 'starting')) throw notHandedOut(id, `browser is ${v.status}`);
  // A warm-pool fill is handed to nobody: no URL is minted (its claim mints the first one).
  if (input.pool) return v;
  try {
    // Minted from the exposure the hand-out read, when it did (mintCdp `read`).
    const out = { ...withCdp(v, await mintCdp(auth, sandboxId!, DEFAULT_CDP_TTL_S, handed ? { exposure: handed.exposure } : undefined)), cdp_access: input.cdp_access ?? 'full', console_events: !!input.console_events, block_ads: !!input.block_ads };
    // The last look before it is handed out: a client gone by now never gets it either.
    if (gone?.aborted) throw new Error(ABANDONED);
    return out;
  } catch (e) {
    // Its client left: initialize deletes it (abandon), not as a failure.
    if (gone?.aborted) throw e;
    const err = e instanceof BrowserError ? e : notHandedOut(id, (e as Error).message);
    // With no Idempotency-Key nothing can ever come back for this id (the error is all the caller
    // gets): it is cleaned up like any failed create. With one, it is kept for the retry above.
    const [keyed] = await db.select({ key: browsers.idempotencyKey }).from(browsers).where(eq(browsers.id, id)).limit(1);
    if (!keyed?.key) await failAndClean(auth, id, (e as Error).message, true);
    throw err;
  }
}

// ── warm pool (warmPool.ts) ─────────────────────────────────────────────────

/**
 * A create served from its org's warm pool: claimPooled takes a ready browser of the pool `key` and
 * makes it the caller's (one transaction: the row's fields, the sandbox out of the pool and billed from
 * now); then its events, the same two a regular create records, and a CDP URL minted for it (the fill
 * left its port unexposed, so this is the first URL anyone gets). Null when none is ready, or the claim
 * failed before anything was taken: the caller takes the regular path. Past the claim the browser is
 * the caller's, and a failure is a regular create's after browser.ready (notHandedOut).
 */
/** How long a claim waits for the CDP proxy to have sized the browser's windows to the viewport (a few ms). */
const CLAIM_VIEWPORT_WAIT_MS = 3_000;

/** mintCdp's read of a sandbox's exposure (api/sandboxes.ts EXPOSE_FAST_COLUMNS), on `q`: a fast claim sends it
 *  in its own transaction. `sandboxId`: the id, or SQL naming it. */
function exposureQuery(q: Pick<typeof db, 'select'>, sandboxId: string | SQL) {
  return q.select(EXPOSE_FAST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, sandboxId as string)).limit(1);
}

/**
 * A fast claim's answer from reads made in its own transaction (loadQuery and exposureQuery, in that order:
 * warmPool.ts claimPooled `readBack`, or handOutInOneTrip's): the row as load reads it, and the first URL
 * minted from the exposure the transaction wrote (api/sandboxes.ts mintFromExposure, mintCdp's own check).
 * An exposure not there (the claim writes it, so never on this path) is put back as mintCdp does. Null when
 * there were no such reads, or no row: the caller reads them as before.
 */
async function fromReadBack(auth: AuthCtx, sandboxId: string, reads: unknown[] | undefined): Promise<[{ row: Row; sbx: Sbx }, { cdp_url: string; expires_at: string }] | null> {
  if (!reads || reads.length < 2) return null;
  const [rows, exposures] = reads as [Array<{ row: Row; sbx: unknown }>, ExposureRow[]];
  if (!rows?.[0]) return null;
  const minted = await mintFromExposure(sandboxId, BROWSER_PORT, DEFAULT_CDP_TTL_S, exposures?.[0]);
  const cdp = minted ? { cdp_url: wsScheme(minted.url), expires_at: minted.expiresAt.toISOString() } : await mintCdp(auth, sandboxId, DEFAULT_CDP_TTL_S);
  return [loaded(rows[0]), cdp];
}

/** What a hand-out in one round trip writes and reads besides its ready mark (handOutInOneTrip). */
type HandOutOpts = {
  /** browser.created first: a fast claim's viewport, which the claim left it for. */
  created?: boolean;
  /** Chromium marked answered at the ready mark: a cold create that waited for it (initializeSteps). */
  answered?: boolean;
  /** A warm-pool fill's own hand-out: its pooled row read back (load `pooled`), and no exposure (no URL is minted). */
  pooled?: boolean;
};

/**
 * A browser handed out in one round trip, in one transaction: browser.created when a claim left it for now
 * (`created`), its ready mark (with Chromium answered, for `answered`), its billing started from that mark
 * (billingHold.ts startBillingSql), browser.ready, its row and its exposure read back (loadQuery and exposureQuery,
 * in that order: `reads`), and COMMIT. Billing and browser.ready only when the mark landed (the browser not deleted
 * or failed meanwhile), as the separate steps do. The events go to the org's webhooks once it has committed. Null
 * when the transaction failed, so nothing of it was kept: the caller then takes the steps one by one, as before (a
 * COMMIT that landed but whose answer was lost would have its events recorded twice, unless the caller's ready mark
 * is guarded as initializeSteps' is). It locks the browser's row, then its billing watermark, and no other row:
 * never the sandbox's, which a sandbox DELETE's billing preparation waits for while it holds that watermark
 * (api/sandboxes.ts), across two connections no deadlock check sees. Used by flags.browser_fast_claim's claims that
 * applied a viewport or CAPTCHA solving first (claimFromPool), and by every cold create that is handed out when its
 * steps end (initializeSteps).
 */
async function handOutInOneTrip(auth: AuthCtx, id: string, sandboxId: string, now: Date, opts: HandOutOpts = {}): Promise<{ ready: boolean; reads: unknown[] } | null> {
  const marked = sql`EXISTS (SELECT 1 FROM ${browsers} r WHERE r.id = ${id} AND r.ready_at IS NOT NULL AND r.deleted_at IS NULL AND r.failed_at IS NULL)`;
  // Where each statement's answer is, in the order sent.
  const at = { created: -1, mark: -1, ready: -1, reads: -1 };
  let answers: unknown[];
  try {
    answers = await pipelinedTransaction(db, (tx) => {
      const q: Array<Parameters<typeof tx.send>[0][number]> = [];
      if (opts.created) at.created = q.push(browserEventInsert(id, 'browser.created', 'starting')) - 1;
      at.mark = q.push(tx.update(browsers).set({ readyAt: now, updatedAt: now, ...(opts.answered ? { chromiumAnsweredAt: now } : {}) })
        .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt))).returning({ id: browsers.id })) - 1;
      q.push(startBillingSql(sandboxId, now, marked));
      at.ready = q.push(browserEventInsert(id, 'browser.ready', 'running', undefined, marked)) - 1;
      at.reads = q.push(loadQuery(tx as never, auth, id, !!opts.pooled)) - 1;
      if (!opts.pooled) q.push(exposureQuery(tx as never, sandboxId));
      return tx.send(q, { commit: true });
    });
  } catch (e) {
    console.warn(`[browsers] ${id}: its hand-out in one transaction failed (${(e as Error).message}); handed out step by step`);
    return null;
  }
  announceBrowserEvents([...(at.created >= 0 ? answers[at.created] as RawBrowserEvent[] : []), ...answers[at.ready] as RawBrowserEvent[]]);
  return { ready: (answers[at.mark] as unknown[]).length > 0, reads: answers.slice(at.reads) };
}

/** A cold create's hand-out reads (handOutInOneTrip `reads`): its row as load reads it, and its exposure. Null when the
 *  row is not there (load's filters left it out): the caller then reads as before. */
function handedOutReads(reads: unknown[]): { row: Row; sbx: Sbx; exposure: ExposureRow | undefined } | null {
  const [rows, exposures] = reads as [Array<{ row: Row; sbx: unknown }> | undefined, ExposureRow[] | undefined];
  return rows?.[0] ? { ...loaded(rows[0]), exposure: exposures?.[0] } : null;
}

/** The platform rung's config for a claimed pooled browser: its stored machine, drawn as a create of its kind draws it. */
async function claimPlatformAuto(auth: AuthCtx, id: string, input: CreateInput): Promise<PlatformAutoConfig | null> {
  const [r] = await db.select({ fingerprint: browsers.fingerprint }).from(browsers).where(eq(browsers.id, id));
  const m = parseMachine(r?.fingerprint);
  if (!m) return null;
  const kind: BrowserKind = input.headful ? 'headful' : 'headless';
  const fin: FingerprintInput = { ...(input.fingerprint || {}) };
  return platformAutoConfig(auth.orgId, m.platform, (p) => drawFingerprint(m.seed ?? id, kind, { ...fin, platform: p }, browserCamoWave(auth.orgId) >= 3));
}

/** What a warm-pool claim said when it took nothing (createBrowser's point of no return, createCommit.ts). */
type ClaimOutcome = { noneTaken?: boolean };

async function claimFromPool(
  auth: AuthCtx, key: string, input: CreateInput, idemKey: string | null, actorKey: string,
  prior: () => Promise<Row | undefined>, t0: number, gone?: AbortSignal,
  /** flags.browser_fast_claim for this create (createBrowser): `managed`, a managed-proxy bucket's claim. */
  fastClaim?: { managed: boolean },
  /** Set `noneTaken` when the claim answered that no pooled browser was there: nothing was taken. */
  outcome?: ClaimOutcome,
): Promise<{ status: 200 | 201; body: any } | null> {
  const fast = !!fastClaim;
  // Handed out by the claim with nothing to apply before its answer (no viewport, CAPTCHA agent or ad hosts).
  const plain = !input.viewport && !input.captcha && !input.block_ads;
  // A viewport: only a pooled browser whose own screen holds its window (its screen is drawn from its
  // machine alone, fingerprint.ts fingerprintFor), so the claim changes nothing but the window, which
  // a cold create with this viewport would have drawn the same. None: the regular path.
  let ids: string[] | undefined;
  if (input.viewport) {
    const vp = input.viewport;
    ids = (await pooledMachines(auth.orgId, key)).filter((r) => {
      const m = parseMachine(r.machine);
      if (!m) return false;
      // Its screen (its machine's own, or the one its fill drew for the org's usual viewport) is the one a
      // create with this viewport draws for that machine.
      const natural = fingerprintFor(m.seed ?? r.id, { platform: m.platform });
      const has = pooledScreen(natural, r.viewport), wants = withViewport(natural, vp).screen;
      return has.width === wants.width && has.height === wants.height;
    }).map((r) => r.id);
    if (!ids.length) return null;
  }
  let got: Awaited<ReturnType<typeof claimPooled>>;
  try {
    got = await claimPooled(auth.orgId, key, {
      name: input.name ?? null, metadata: input.metadata ?? null, idleTimeoutMinutes: input.idle_timeout_minutes ?? 0,
      idempotencyKey: idemKey, actorKey: idemKey ? actorKey : null, createdBy: auth.userId ?? null,
      // The region the caller asked for, as its create would have written it (the fill named its own).
      region: input.region ?? null,
      // The credit gate, in the claim's transaction (poolAdmits read none for it), unless the org's creates
      // take its recent admit or the caller is an admin.
      creditGate: auth.role !== 'admin' && !spawnFewerRoundTripsEnabled(auth.orgId),
      // browser.ready only once the ad hosts are written (below), as before.
      ...(input.block_ads ? { readyEventLater: true } : {}),
      // Its run-time limit counts from the claim (limits.ts CLOCK): the claim is this browser's start.
      sandboxMetadata: lifetimeCreateBody(input).metadata ?? {}, createdAt: new Date(t0),
      // The built-in CAPTCHA solving, written with the claim; its agent goes in below, before the hand-out.
      ...(input.captcha ? { captcha: { settings: input.captcha, mint: mintCaptchaToken } } : {}),
      ...(input.viewport ? { viewport: input.viewport, ids } : {}),
      // A fast claim: one round trip (warmPool.ts claimInOneTrip), its residential pay check in it, and for a
      // plain claim its row and exposure read back in it too, so its answer needs no read (fromReadBack).
      ...(fast ? {
        fast: true, residentialCheck: fastClaim!.managed,
        ...(plain ? { readBack: (tx: any) => [loadQuery(tx, auth, CLAIMED_BROWSER), exposureQuery(tx, sql`(SELECT b.sandbox_id FROM ${browsers} b WHERE b.id = ${CLAIMED_BROWSER})`)] } : {}),
      } : {}),
    });
  } catch (e: any) {
    // A concurrent create with the same key won: as on the regular path.
    if ((e?.code ?? e?.cause?.code) === '23505') {
      const winner = await prior();
      if (winner) return { status: 200, body: await replay(auth, winner) };
      throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is in progress');
    }
    console.warn(`[browsers] warm pool claim failed (the regular path): ${e?.message ?? e}`);
    return null;
  }
  if (!got) { if (outcome) outcome.noneTaken = true; return null; }
  kickWarmPool();
  const { id, sandboxId } = got;
  // The sandbox route's cached row (up to 1 s) may still carry the pool mark, which refuses an expose.
  invalidateSbx(sandboxId);
  // The viewport first: its windows sized, and its fingerprint and Chromium's switch rewritten, before
  // anything else runs in it (claimViewportCmd). One that cannot be applied is no browser for this
  // create: it goes, unbilled and never handed out, and the create takes the regular path. Its key is
  // given up first, so that path can take it. Its caller never learns its id, so none of its events go
  // out either: browser.created only once the claim is this create's browser (below), and its cleanup
  // records no browser.failed (an org's webhooks would see a browser nobody was given).
  if (input.viewport) {
    const t1 = Date.now();
    const nonce = id.slice(-12) + Date.now().toString(36);
    const r = await execInvm(sandboxId, claimViewportCmd(viewportWindow(input.viewport), nonce, CLAIM_VIEWPORT_WAIT_MS),
      CLAIM_VIEWPORT_WAIT_MS + 5_000).catch((e) => ({ exit_code: -1, stdout: '', stderr: (e as Error).message }));
    if ((r?.exit_code ?? 1) !== 0) {
      const why = `the warm pool's browser could not take the viewport (exit ${r?.exit_code ?? 'none'}): ${String((r as any)?.stderr ?? '').slice(0, 160)}`;
      console.warn(`[browsers] ${id}: ${why}; the regular path`);
      await db.update(browsers).set({ idempotencyKey: null, actorKey: null }).where(eq(browsers.id, id));
      await failAndClean(auth, id, why, false, true);
      return null;
    }
    console.log(`[browsers] ${id}: warm pool claim sized to the viewport ${input.viewport.width}x${input.viewport.height} in ${Date.now() - t1} ms`);
  }
  // browser.created: recorded with the claim (warmPool.ts claimPooled), and with browser.ready when the claim
  // handed it out; a viewport's only now that the claim is this create's browser. A fast claim's viewport
  // with nothing else to apply records it with its hand-out (handOutInOneTrip), in the same transaction.
  const createdWithHandOut = fast && !!input.viewport && !input.captcha && !input.block_ads;
  if (input.viewport) { if (!createdWithHandOut) await recordBrowserEvent(id, 'browser.created', 'starting'); }
  else announceBrowserEvents(got.events);
  // The CAPTCHA agent, as a create installs it once the page's identity and exit are settled (both are, in
  // a pooled browser): proven to run before the browser is handed out. Till then the claim left the row
  // unready and its billing held (claimPooled), as a cold create's: a retry with its key answers 409
  // in_progress, and an agent that cannot start fails the create with its own code and deletes the
  // browser unbilled. Proven, it is ready and billed from then on, as a cold create from its ready mark.
  let ready = true;
  if (input.captcha) {
    try {
      if (!got.captchaToken) throw new CaptchaError(500, 'browser_captcha_failed', 'CAPTCHA solving could not be started in the browser');
      // First-page block recovery (blockRecovery.ts) as a cold create decides it: the org's grant, read now. A
      // pooled browser has no profile, no saved logins and no mode auto, so the grant alone decides.
      const recover = blockRecoveryEnabled(auth.orgId);
      const ladder = recover && blockRecoveryLadderEnabled(auth.orgId);
      const cf = recover && blockRecoveryCloudflareEnabled(auth.orgId);
      const px = recover && blockRecoveryPerimeterXEnabled(auth.orgId);
      // The agent the fill left idle (preinstallCaptchaAgent) takes the config at once; none there (a fill
      // of an org without CAPTCHA solving then, or one whose agent did not idle): installed as at a create.
      const t1 = Date.now();
      const platformAuto = input.captcha.platform_auto ? await claimPlatformAuto(auth, id, input).catch(() => null) : null;
      const how = await startPreinstalledCaptchaAgent(sandboxId, id, got.captchaToken, input.captcha, { recover, ladder, cf, px, platformAuto });
      if (how === 'absent') await installCaptchaAgent(sandboxId, got.captchaToken, input.captcha, null, { recover, ladder, cf, px, platformAuto });
      console.log(`[browsers] ${id}: warm pool claim's CAPTCHA agent ${how === 'started' ? 'started from idle' : 'installed'} in ${Date.now() - t1} ms`);
    } catch (e) {
      await failAndClean(auth, id, (e as Error).message);
      throw e instanceof CaptchaError ? new BrowserError(e.status, e.code, e.message) : e;
    }
  }
  // block_ads (writeAdHosts): the pooled browser's running Chromium follows the hosts file, so the claim
  // writes it before the hand-out and the browser stays a claim (one guest call) instead of a create.
  // The claim marked it ready already (claimPooled), so a failed write fails and cleans up a ready browser.
  if (input.block_ads && !await writeAdHosts(sandboxId)) {
    await failAndClean(auth, id, BLOCK_ADS_FAILED, true);
    throw new BrowserError(500, 'browser_block_ads_failed', BLOCK_ADS_FAILED);
  }
  // A fast plain claim read its row and exposure in its own round trip.
  let handed = fast ? await fromReadBack(auth, sandboxId, got.readBack).catch(() => null) : null;
  // Applied and proven: handed out now, and billed from now, as a cold create from its ready mark.
  if (input.captcha || input.viewport) {
    const now = new Date();
    const inOne = fast ? await handOutInOneTrip(auth, id, sandboxId, now, { created: createdWithHandOut }) : null;
    if (inOne) { ready = inOne.ready; handed = await fromReadBack(auth, sandboxId, inOne.reads).catch(() => null); }
    else {
      if (createdWithHandOut) await recordBrowserEvent(id, 'browser.created', 'starting');
      const readied = await db.update(browsers).set({ readyAt: now, updatedAt: now })
        .where(and(eq(browsers.id, id), isNull(browsers.deletedAt), isNull(browsers.failedAt))).returning({ id: browsers.id });
      ready = readied.length > 0;
      if (ready) await Promise.all([billFromHandOut(id, sandboxId, now), recordBrowserEvent(id, 'browser.ready', 'running')]);
    }
  } else if (input.block_ads) await recordBrowserEvent(id, 'browser.ready', 'running');
  try {
    // The row as the caller sees it, and its first URL: the claim exposed the port, so the URL is only
    // minted (mintCdp's read finds the exposure), beside the read. A fast claim read both already.
    const [{ row, sbx }, cdp] = handed ?? await Promise.all([load(auth, id), mintCdp(auth, sandboxId, DEFAULT_CDP_TTL_S)]);
    const v = view(row, sbx);
    if (v.status !== 'running') throw notHandedOut(id, `browser is ${v.status}`);
    const body = { ...withCdp(v, cdp), cdp_access: row.cdpAccess === 'restricted' ? 'restricted' as const : 'full' as const, console_events: false, block_ads: !!input.block_ads };
    // As on the regular path: a client gone before the answer (no Idempotency-Key) never gets it, so it goes.
    if (gone?.aborted) throw new Error(ABANDONED);
    return { status: 201, body };
  } catch (e) {
    if (gone?.aborted) { await abandon(auth, id); throw clientGone(); }
    const err = e instanceof BrowserError ? e : notHandedOut(id, (e as Error).message);
    // As on the regular path: with no Idempotency-Key nothing can come back for it, so it goes.
    if (!idemKey) await failAndClean(auth, id, (e as Error).message, true);
    throw err;
  }
}

/** The org itself, acting for its own warm pool: no key, no user. The fill runs the create path, its
 *  admission and quota included, exactly as a create of the org's would. */
const poolAuth = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' });

/**
 * The region a warm pool's fills land in and its key names (warmPool.ts poolClass): this control
 * plane's own. A pooled browser's row and sandbox are its region's (db/ownership.ts), and only this
 * region's creates can claim it. A fill that named no region landed on its template's region, the home
 * region's (browser templates are built there), so on any other region's control plane its in-process
 * sandbox create was forwarded there as `POST /` with no credential, which the home region answers 404
 * "no such route": Prod us-east 2026-12-07, every fill failed and no pooled browser existed there. A
 * single-region deployment (PT_REGION unset), or a PT_REGION the region map does not know, keeps the
 * template's, as before.
 */
export function poolRegion(templateRegion: string | null): string | null {
  return ownRegion() ?? landingRegionFor(normalizeToPublicRegion(templateRegion), PT_REGION);
}

/** This control plane's public region (PT_REGION, a region or one of its datacenters), when the region
 *  map knows it; else null. */
function ownRegion(): string | null {
  return PT_REGION ? normalizeToPublicRegion(landingRegionFor(null, PT_REGION)) : null;
}

/** Whether the org may have a pooled browser of the bucket now, in the region its fills land in
 *  (warmPool.ts poolAdmits): the keeper's check, the same as a claim's. */
export async function poolBucketAdmits(orgId: string, b: PoolBucket): Promise<boolean> {
  const t = await currentTemplate(b.kind, browserVcpuFor(orgId));
  return poolAdmits(orgId, b, poolRegion(t?.region ?? null));
}

/** Where a fill of the bucket is placed: its region, and the one host its template is pinned to, if any. */
export async function poolFillTarget(orgId: string, b: PoolBucket): Promise<{ region: string | null; hostId: string | null }> {
  const t = await currentTemplate(b.kind, browserVcpuFor(orgId));
  return { region: poolRegion(t?.region ?? null), hostId: t?.hostId ?? null };
}

/** The key the org's pool of a bucket has now (warmPool.ts poolClass), or null while the bucket's
 *  current template is not ready, or has no ready copy in this region yet (no fill then: a pooled
 *  browser is always on the current recipe, restored from this region's own copy). */
export async function poolKeyFor(orgId: string, b: PoolBucket): Promise<string | null> {
  // The org's size's template (a bigger browser's own): none filled until that one is ready.
  const t = await currentTemplate(b.kind, browserVcpuFor(orgId));
  if (t?.state !== 'ready') return null;
  const region = poolRegion(t.region);
  if (!await templateCopiedHere(t.id, region)) return null;
  return poolClass(orgId, await withUsualPlace(orgId, b), t.id, region);
}

/** A no-proxy bucket with the place its org's creates name (poolPlace.ts usualPlace), as its fills draw it
 *  and its claims key it; any other bucket as it is. */
async function withUsualPlace(orgId: string, b: PoolBucket): Promise<PoolBucket> {
  if (b.country || b.place) return b;
  const place = await usualPlace(orgId).catch(() => null);
  return place ? { ...b, place } : b;
}

/** Templates with a ready copy in a region (`<template> <region>` to when that was read): a minute, so a
 *  bucket added to the region map (placement.regions) is seen without a restart. */
const copiedHere = new Map<string, number>();
const COPIED_HERE_TTL_MS = 60_000;
/** Templates whose missing copy the keeper has already reported, so each is logged once. */
const copyReported = new Set<string>();

/**
 * Whether this region has its own ready copy of the template (templateResidency.ts): a fill restores
 * from it, and a sandbox create without it answers 409 until the copy lands. None yet (a new recipe's
 * image is copied from the home region for minutes after its build): the keeper asks for the copy, as a
 * create would, says so once naming the region, and fills nothing until it is there, rather than fail
 * each fill and back the bucket off past the copy's arrival.
 */
async function templateCopiedHere(templateId: string, region: string | null): Promise<boolean> {
  const key = `${templateId} ${region ?? ''}`;
  if (Date.now() - (copiedHere.get(key) ?? -Infinity) < COPIED_HERE_TTL_MS) return true;
  const [tpl] = await db.select({ id: templates.id, manifestS3Key: templates.manifestS3Key, manifestS3Bucket: templates.manifestS3Bucket, region: templates.region })
    .from(templates).where(eq(templates.id, templateId)).limit(1);
  if (!tpl) return false;
  const residency = await residencyFor(tpl, region);
  if (residency.resident) { copiedHere.set(key, Date.now()); return true; }
  const asked = requestResidency(tpl, residency);
  if (!copyReported.has(key)) {
    copyReported.add(key);
    console.warn(`[browsers] warm pool (${region}): template ${templateId} has no ready copy in this region (${residency.state}, copy ${asked}); no fills until it lands`);
  }
  return false;
}

/**
 * Makes one pooled browser of the bucket for the org: the regular create (createBrowser with `pool`),
 * which never exposes its CDP port nor mints a URL (nothing reaches the browser before its claim), then
 * Chromium asked until it answers. Only then is it claimable (chromium_answered_at). Anything failing
 * on the way retires it.
 */
export async function fillPoolBrowser(orgId: string, b: PoolBucket): Promise<string> {
  const auth = poolAuth(orgId);
  // This control plane's own region (poolRegion), named, so the sandbox create places it here; never
  // the template's (the home region's), which on another region's control plane was a forward that failed.
  const region = ownRegion();
  // A headless bucket's fill draws its screen for the viewport the org's creates ask for (usualViewport): a
  // restricted one's is never claimed with a viewport.
  const poolViewport = b.kind === 'headless' && !b.restricted ? await usualViewport(orgId).catch(() => null) : null;
  // A no-proxy bucket's fill names the place its org's creates name (poolPlace.ts), as their fingerprint:
  // drawn as their cold creates are, and keyed so only they claim it.
  b = await withUsualPlace(orgId, b);
  const out = await createBrowser(auth, {
    ...(b.place ? { fingerprint: { ...b.place } } : {}),
    ...(poolViewport ? { poolViewport } : {}),
    headful: b.kind === 'headful', idle_timeout_minutes: 0, ...(region ? { region } : {}),
    ...(b.country ? { proxy: { type: 'managed', country: b.country } as ProxyRequest } : {}),
    // Restricted: the create's own restricted path writes the filter and proves it (restrictCdp).
    ...(b.restricted ? { cdp_access: 'restricted' as const } : {}), pool: b,
  }, null);
  const id = String(out.body.id), sid = String(out.body.sandbox_id);
  try {
    // An org that may ask for CAPTCHA solving gets the agent idle in its pooled browsers, beside Chromium's
    // start (captcha.ts preinstallCaptchaAgent): a claim with it then only writes the config. Never a
    // config or a token here. One that does not idle leaves the browser as any other: no fill fails on it.
    const [, idle] = await Promise.all([
      waitCdp(sid, Date.now() + CDP_READY_TIMEOUT_MS),
      captchaSolvingEnabled(orgId) ? preinstallCaptchaAgent(sid) : Promise.resolve(null),
    ]);
    if (idle === false) console.warn(`[browsers] warm pool: ${id}'s CAPTCHA agent did not idle; a claim with CAPTCHA solving installs it`);
    // Last: Chromium's own resolver answers a name (image.ts poolNameProbeCmd). A browser claimed 1.2 s
    // after its restore went out resolving none (lane, 2026-12-07). One that never resolves is retired below.
    await proveNamesResolve(sid);
    const now = new Date();
    await db.update(browsers).set({ chromiumAnsweredAt: now, updatedAt: now })
      .where(and(eq(browsers.id, id), isNotNull(browsers.poolKey), isNull(browsers.deletedAt)));
  } catch (e) {
    await retirePoolBrowser(orgId, id, `its fill did not finish: ${(e as Error).message}`).catch(() => false);
    throw e;
  }
  return id;
}

/** A pooled browser's Chromium resolves a name (image.ts poolNameProbeCmd), or the fill fails with why. */
async function proveNamesResolve(sandboxId: string): Promise<void> {
  const t0 = Date.now();
  const r = await execInvm(sandboxId, poolNameProbeCmd(), POOL_NAME_PROBE_WAIT_MS + 10_000).catch((e) => ({ exit_code: -1, stdout: (e as Error).message }));
  const said = String((r as any)?.stdout ?? '').trim().split('\n').pop() ?? '';
  if ((r?.exit_code ?? 1) !== 0) throw new Error(`its browser resolved no name (exit ${r?.exit_code ?? 'none'}): ${said.slice(0, 200)}`);
  if (!/after 1 tries/.test(said)) console.log(`[browsers] warm pool: ${sandboxId} ${said} (${Date.now() - t0} ms)`);
}

/** Deletes a browser still in its org's pool (never a claimed one: the row must still carry its key),
 *  and its sandbox. False when it is no longer pooled (a create claimed it first) or already gone. */
export async function retirePoolBrowser(orgId: string, id: string, why: string): Promise<boolean> {
  const now = new Date();
  const [row] = await db.update(browsers).set({ deletedAt: now, lastError: `warm pool: ${why}`, updatedAt: now })
    .where(and(eq(browsers.id, id), eq(browsers.orgId, orgId), isNotNull(browsers.poolKey), isNull(browsers.deletedAt))).returning();
  if (!row) return false;
  // DESTROY(browser-pool-retire): a pooled browser's own sandbox, no caller's yet (pool_key still set above).
  await deleteSandboxes(poolAuth(orgId), row);
  return true;
}

/**
 * Makes room for a create that found none (api/sandboxes.ts, before it gives up with 503 capacity): retires
 * pooled browsers on one host the create could be placed on (ready, heartbeating, healthy as the scheduler
 * judges it, scheduler.ts hostHealthGate; of its pool and region; its pinned host only, when it has one)
 * until that host has the create's vCPU and RAM free: the host needing the fewest. A pooled browser is
 * platform inventory, never anyone's yet (retirePoolBrowser takes only a row still pooled), so a create
 * always comes before it. Ready ones first, oldest first (a filling one's fill would fail and back its
 * bucket off). One another create retired first is skipped and the next taken, so creates evicting at
 * once take different browsers. 0 when no host would have the room even with all its pooled browsers
 * gone: nothing is retired then. The caller recomputes the hosts' allocation and places again.
 */
export async function evictPooledFor(req: { cpu: number; ramMb: number; pool: string | null; region?: string | null; hostId?: string | null }): Promise<number> {
  const pool = req.pool ?? GENERAL_POOL;
  const dcs = req.region ? resolveRegionToDatacenters(req.region) : null;
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, s.host_id, s.cpu, s.ram_mb,
           FLOOR(h.cpu_total * ${cpuAllocRatioSql(sql`h.pool`)}) - h.cpu_allocated AS cpu_free,
           FLOOR(h.ram_total_mb * ${ramAllocRatioSql(sql`h.pool`, sql`h.gpu_total`)}) - h.ram_allocated_mb AS ram_free
      FROM ${browsers} b JOIN ${sandboxes} s ON s.id = b.sandbox_id JOIN ${hosts} h ON h.id = s.host_id
     WHERE b.pool_key IS NOT NULL AND b.deleted_at IS NULL AND s.deleted_at IS NULL AND s.metadata->>'pool' = 'true'
       AND s.host_id IN (SELECT id FROM ${hosts}
                          WHERE state = 'ready' AND last_heartbeat > now() - interval '30 seconds'
                            AND COALESCE(pool, ${GENERAL_POOL}) = ${pool} AND ${hostHealthGate()}
                            AND ${dcs?.length ? sql`region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : regionScope(sql`region`)}
                            ${req.hostId ? sql`AND id = ${req.hostId}` : sql``})
     ORDER BY s.host_id, b.ready_at ASC NULLS LAST, b.id`) as unknown as Array<{ id: string; org_id: string; host_id: string; cpu: number; ram_mb: number; cpu_free: number; ram_free: number }>;
  // The host whose fewest pooled browsers make the room.
  let best: { host: string; list: typeof rows; need: number } | null = null;
  for (const host of new Set(rows.map((r) => r.host_id))) {
    const list = rows.filter((r) => r.host_id === host);
    let cpu = Number(list[0].cpu_free), ram = Number(list[0].ram_free), need = 0;
    for (const r of list) {
      if (cpu >= req.cpu && ram >= req.ramMb) break;
      need++; cpu += Number(r.cpu); ram += Number(r.ram_mb);
    }
    if (cpu >= req.cpu && ram >= req.ramMb && need && (!best || need < best.need)) best = { host, list, need };
  }
  if (!best) return 0;
  let cpu = Number(best.list[0].cpu_free), ram = Number(best.list[0].ram_free), n = 0;
  for (const r of best.list) {
    if (cpu >= req.cpu && ram >= req.ramMb) break;
    if (await retirePoolBrowser(r.org_id, r.id, 'a create needed its room').catch((e) => { console.warn(`[browsers] warm pool: evicting ${r.id}: ${(e as Error).message}`); return false; })) {
      n++; cpu += Number(r.cpu); ram += Number(r.ram_mb);
    }
  }
  if (n) console.log(`[browsers] warm pool${PT_REGION ? ` (${PT_REGION})` : ''}: evicted ${n} pooled browser(s) on ${best.host} for a create of ${req.cpu} vCPU / ${req.ramMb} MB that found no room`);
  return n;
}

// start_url (startUrl.ts): the start tab commits it, or the create fails and the browser is cleaned
// up, like any other step a create asked for. 422: the caller's URL did not open, nothing of ours broke.
async function openStart(auth: AuthCtx, id: string, sandboxId: string, url: string): Promise<void> {
  const r = await openStartUrl(sandboxId, url);
  if (r.ok) return;
  const why = `the start tab could not open start_url: ${r.error}`;
  await failAndClean(auth, id, why);
  throw new BrowserError(422, 'start_url_failed', `${why}. The browser was cleaned up; create it again, or without start_url and navigate yourself.`);
}

// console_events in the guest as a file too (image.ts CONSOLE_EVENTS_FILE), written before the
// create answers, so the CDP proxy sees it at the first client even on a guest restored from the
// template's image that started before the host wrote the create's env (image.ts CAPTURE_HOLD). A
// create that asked for it fails rather than hand out a browser whose clients get no console events.
async function markConsoleEvents(auth: AuthCtx, id: string, sandboxId: string): Promise<void> {
  let ok = false;
  try { ok = ((await execInvm(sandboxId, consoleEventsMarkCmd(), 15_000))?.exit_code ?? 1) === 0; } catch { /* reported below */ }
  if (ok) return;
  const why = 'console events could not be turned on in the browser';
  await failAndClean(auth, id, why);
  throw new BrowserError(500, 'browser_console_events_failed', why);
}

/**
 * block_ads: the ad, ad-measurement and analytics-beacon hosts of adHosts.ts go into the guest's
 * /etc/hosts (proxy.ts adHostsCmd, the residential bytes saver's ad sub-flag's own write), each on an
 * address that never leaves the guest, before the create answers. Chromium reads the file before any
 * DNS lookup, over DNS-over-HTTPS too, and follows a change while it runs, so a request to one of them
 * fails in the guest at once: no lookup, no connection, no byte through a residential exit. It works on
 * every egress (none, custom proxy, managed proxy), and on a warm pool claim. The file is on the
 * browser's disk, so a pause and resume keep it. A page can tell these requests failed, as it can for
 * a person's ad blocker, which is why it is the caller's choice and off by default. Measured on Dev
 * (2026-12-06, 30 popular pages, the managed US exit): see the PR's evidence. True when the block is
 * in place; false when the guest step failed (the create then fails rather than hand out a browser
 * that loads them).
 */
export const BLOCK_ADS_FAILED = 'the ad and tracker block could not be written in the browser';
async function writeAdHosts(sandboxId: string): Promise<boolean> {
  try { return ((await execInvm(sandboxId, ['sh', '-c', adHostsCmd()], 15_000))?.exit_code ?? 1) === 0; } catch { return false; }
}

/**
 * How many solve_captchas browsers an org may create in any hour in this region (config
 * browsers.solve_captchas_per_hour). Browsers rows are regional (db/ownership.ts), so each region
 * counts its own: an org that creates in several regions gets the cap in each.
 * A browser's solver clicks at most 10 times an hour (guest/captcha-solver.cjs), so the cap bounds an
 * org's clicks too, however many browsers it makes and deletes: the count takes in deleted browsers.
 * Run in the create's insert transaction, under a lock per org, so concurrent creates cannot all
 * pass one count. 429 solve_captchas_rate_limited, with the wait until the oldest of the hour leaves it.
 */
export const SOLVE_CAPTCHAS_PER_HOUR_DEFAULT = 20;
async function solveCaptchasCap(tx: Pick<typeof db, 'execute' | 'select'>, orgId: string): Promise<void> {
  const v = cfgNumber(K.BROWSERS_SOLVE_CAPTCHAS_PER_HOUR);
  const cap = typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : SOLVE_CAPTCHAS_PER_HOUR_DEFAULT;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`browsers.solve_captchas:${orgId}`}))`);
  const [r] = await tx.select({ n: count(), oldestMs: sql<string | null>`(extract(epoch from min(${browsers.createdAt})) * 1000)::bigint` }).from(browsers)
    .where(and(eq(browsers.orgId, orgId), eq(browsers.solveCaptchas, true), sql`${browsers.createdAt} > now() - interval '1 hour'`));
  if ((r?.n ?? 0) < cap) return;
  const waitS = r?.oldestMs ? Math.max(1, Math.ceil((Number(r.oldestMs) + 3_600_000 - Date.now()) / 1000)) : 3600;
  throw new BrowserError(429, 'solve_captchas_rate_limited',
    `this organization created ${r?.n ?? 0} browsers with solve_captchas in the last hour, its limit is ${cap}; create one with solve_captchas again in ${waitS} s`, waitS);
}

/** How long the create waits for the guest's CDP proxy to say it loaded the solver. */
const SOLVER_PROVE_WAIT_S = 10;

// solve_captchas: the solver goes into the guest as a temporary file moved into place (root's, in
// the launch directory only root writes to), so the CDP proxy never loads half of one; then the
// proxy is made to load it and must say so (image.ts captchaSolverInstallCmd), as a restricted
// browser's filter is proven before it is handed out. On the root disk, so a browser that resumes
// cold keeps it. Throws what failed; the create fails rather than hand out a browser without it.
async function installSolver(sandboxId: string): Promise<void> {
  await writeFile(sandboxId, `${CAPTCHA_SOLVER_FILE}.new`, Buffer.from(CAPTCHA_SOLVER_JS), 0o644, 15_000);
  const r = await execInvm(sandboxId, captchaSolverInstallCmd(SOLVER_PROVE_WAIT_S), SOLVER_PROVE_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
  const code = r?.exit_code ?? 1;
  if (code === 3) throw new Error('the file was not moved into place');
  if (code !== 0) throw new Error('the CDP proxy did not load it');
}

/** How long the proof waits for a client to get through the filter (Chromium may be starting). */
const RESTRICT_PROVE_WAIT_S = 20;
/** The proof's exit when Chromium does not enforce the managed policy (image.ts restrictedCdpProbeCmd). */
const RESTRICT_POLICY_NOT_IN_FORCE = 4;

// Restricted CDP (guest/cdp-filter.cjs, and the managed policy that is its enforcing layer).
// `write`: the filter goes into the guest as a temporary file moved into place, so the proxy never
// loads half of one (the launch directory is the supervisor's, made at boot); then the policy
// (image.ts writeRestrictedPolicyCmd), which the supervisor also writes when the create's env
// reaches it, and a guest restored from the template's image may not have had that. `prove`: from
// inside the guest, Chromium must block its DevTools port and file:// by policy, and a client of
// the proxy must be refused the cookies. Chromium reads the policy only when it starts, so a proof
// that finds it not in force restarts Chromium once and asks again. A create that asked for it
// fails rather than hand out a browser whose CDP is not restricted.
async function restrictCdp(auth: AuthCtx, id: string, sandboxId: string, step: 'write' | 'prove'): Promise<void> {
  let ok = false;
  try {
    if (step === 'write') {
      await writeFilter(sandboxId);
      // The policy, then the network layer (image.ts restrictedNetScript): both as the supervisor writes them
      // when it has the create's env, and a guest restored without it has neither.
      ok = await execOk(sandboxId, writeRestrictedPolicyCmd()) && await execOk(sandboxId, restrictedNetCmd());
    } else {
      // Proven, then recorded as this control plane's generation, in the guest and here
      // (keepRestrictedCurrent and restrictedGate.ts read them).
      ok = await proveRestricted(sandboxId) && await execOk(sandboxId, restrictedMarkCmd());
      if (ok) await recordGeneration(id, RESTRICTED_GENERATION);
    }
  } catch { /* reported below */ }
  if (ok) return;
  const why = step === 'write' ? 'the restricted CDP filter could not be written into the browser'
    : 'the browser\'s CDP could not be proven restricted';
  await failAndClean(auth, id, why);
  throw new BrowserError(500, 'browser_cdp_restrict_failed', why);
}

const execOk = async (sandboxId: string, cmd: string[], timeoutMs = 15_000) => ((await execInvm(sandboxId, cmd, timeoutMs))?.exit_code ?? 1) === 0;

/** The filter into the guest as a temporary file moved into place, root's and 0644, so the proxy
 *  never loads half of one (the launch directory is the supervisor's, made at boot). Throws when
 *  it is not in place. */
async function writeFilter(sandboxId: string): Promise<void> {
  const tmp = `${CDP_FILTER_FILE}.new`;
  if (!await execOk(sandboxId, ['sh', '-c', `i=0; until [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done`])) throw new Error('no launch directory');
  await writeFile(sandboxId, tmp, Buffer.from(CDP_FILTER_JS), 0o644, 15_000);
  if (!await execOk(sandboxId, ['sh', '-c', `chown root:root ${tmp} && chmod 644 ${tmp} && mv -f ${tmp} ${CDP_FILTER_FILE}`])) throw new Error('the filter was not moved into place');
}

/** The proof from inside the guest (image.ts restrictedCdpProbeCmd); Chromium reads the policy
 *  only when it starts, so a proof that finds it not in force restarts Chromium once and asks
 *  again. True when proven. */
async function proveRestricted(sandboxId: string): Promise<boolean> {
  const prove = () => execInvm(sandboxId, restrictedCdpProbeCmd(RESTRICT_PROVE_WAIT_S), RESTRICT_PROVE_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
  let r = await prove();
  if ((r?.exit_code ?? 1) === RESTRICT_POLICY_NOT_IN_FORCE) {
    await execInvm(sandboxId, RESTART_CHROMIUM_CMD, 15_000);
    r = await prove();
  }
  return (r?.exit_code ?? 1) === 0;
}

/** The generation a browser's guest was proven to run, recorded (never lowered: a newer control
 *  plane's record stands), and its failed upgrades cleared. */
async function recordGeneration(id: string, generation: number): Promise<void> {
  await db.update(browsers).set({
    restrictedCdpVersion: sql`greatest(coalesce(${browsers.restrictedCdpVersion}, 0), ${generation})`, restrictedUpgradeFailures: 0, restrictedUpgradeFailedAt: null,
  }).where(eq(browsers.id, id));
}

/** Every CDP URL minted for a browser stops working: unexposing moves the port's generation (as a
 *  rotate does), and nothing reaches the guest until a mint exposes it again. */
async function revokeUrls(auth: AuthCtx, sandboxId: string): Promise<number | null> {
  const del = await sbxCall(auth, 'DELETE', `/${sandboxId}/expose/${BROWSER_PORT}`).catch(() => null);
  return del?.status ?? null;
}

const STALE_RESTRICTED = 'this restricted browser was set up under earlier restricted CDP rules and could not be brought '
  + 'up to date in place; its CDP URLs no longer work. Create a new browser (from the same profile to keep its sign-ins).';
/** Failed upgrades in a row after which a browser is given up on (409, recreate): before it, a
 *  failure is a 503 to retry. Only an upgrade that ran and failed counts: not one that waited too
 *  long for the guest's lock (exit 20), nor one whose exec never answered. */
export const RESTRICTED_UPGRADE_GIVE_UP = 3;
/** An hour after the last counted failure, the count starts over. */
const RESTRICTED_FAILURE_DECAY_MS = 60 * 60 * 1000;
/** The lock-wait exit of image.ts restrictedUpgradeCmd: another upgrade held the guest. */
const LOCK_TIMEOUT_EXIT = 20;
const givenUp = (rec: { failures: number; failedAt: Date | null }) =>
  rec.failures >= RESTRICTED_UPGRADE_GIVE_UP && !!rec.failedAt && Date.now() - rec.failedAt.getTime() < RESTRICTED_FAILURE_DECAY_MS;
/** How long the upgrade exec may take: the guest lock's wait, a restart, and two proofs. */
const UPGRADE_EXEC_MS = (RESTRICTED_LOCK_WAIT_S + 2 * RESTRICT_PROVE_WAIT_S + 30) * 1000;

/**
 * Before a restricted browser's CDP URL or live link is handed out, and once it resumes. Its guest
 * holds this control plane's filter generation and policy, or one a newer control plane brought it
 * to (image.ts restrictedStateCmd), or it is upgraded in place first. The filter and policy go in
 * only at a create and the CDP proxy keeps the filter it loaded for its life, so a browser an
 * older control plane set up keeps the older rules otherwise.
 *
 * A browser that is not running is not woken here. Recorded current (browsers.restricted_cdp_version),
 * its URL is minted as it is, and a connection may wake it (its guest's proof then holds it to the
 * rules it was proven with). Recorded stale, its URLs are revoked and the mint is refused: the edge
 * does not wake it either (restrictedGate.ts wakeRefused); its resume brings it up to date.
 *
 * Never fails open: a guest that cannot be checked is not handed out; an upgrade that fails revokes
 * every URL and answers 503 to retry, and after RESTRICTED_UPGRADE_GIVE_UP failures in a row, 409:
 * recreate it.
 */
async function keepRestrictedCurrent(auth: AuthCtx, id: string, sandboxId: string, status: BrowserStatus = 'running'): Promise<void> {
  const rec = await restrictedRecord(sandboxId);
  if (!rec.restricted) return;
  if (status !== 'running') {
    if (isCurrent(rec.version)) return;
    await revokeUrls(auth, sandboxId);
    throw new BrowserError(409, 'browser_not_running', 'this restricted browser was set up under earlier restricted CDP rules, and is brought up to date '
      + 'when it resumes: resume it (POST /v1/browsers/{id}/resume), then ask for its CDP URL. Its earlier URLs no longer work.');
  }
  if (givenUp(rec)) { await revokeUrls(auth, sandboxId); throw new BrowserError(409, 'browser_cdp_restrict_stale', STALE_RESTRICTED); }
  let state = -1, guest = 0;
  try {
    const r = await execInvm(sandboxId, restrictedStateCmd(), 15_000);
    state = r?.exit_code ?? -1;
    guest = Number.parseInt(String(r?.stdout ?? '').trim(), 10) || 0;
  } catch { /* not answered */ }
  if (state === RESTRICTED_STATE.current) {
    if ((rec.version ?? 0) < guest) await recordGeneration(id, guest);
    return;
  }
  if (state !== RESTRICTED_STATE.older && state !== RESTRICTED_STATE.policyStale) {
    throw new BrowserError(503, 'browser_not_ready', 'the browser\'s restricted CDP could not be checked; retry shortly', NOT_ANSWERING_RETRY_S);
  }
  // One upgrade per guest at a time in this process; across control planes, the guest's own lock.
  let run = restrictedUpgrades.get(sandboxId);
  if (!run) {
    run = upgradeRestricted(auth, id, sandboxId).finally(() => restrictedUpgrades.delete(sandboxId));
    restrictedUpgrades.set(sandboxId, run);
  }
  await run;
}
const restrictedUpgrades = new Map<string, Promise<void>>();

/** keepRestrictedCurrent's upgrade of a stale guest (image.ts restrictedUpgradeCmd): the filter goes
 *  in under a name of this upgrade's own, then one exec under the guest's lock asks again and does
 *  the rest. Recorded on success; on failure every URL is revoked, the guest's CDP proxy restarted
 *  (the WebSockets already open through an older filter close with it), the failure counted, and
 *  the caller told to retry, or after RESTRICTED_UPGRADE_GIVE_UP in a row, to recreate. */
async function upgradeRestricted(auth: AuthCtx, id: string, sandboxId: string): Promise<void> {
  const tmp = `${CDP_FILTER_FILE}.${ulid()}.new`;
  let r: Awaited<ReturnType<typeof execInvm>> | null = null;
  let why = '';
  try {
    await writeFile(sandboxId, tmp, Buffer.from(CDP_FILTER_JS), 0o644, 15_000);
    r = await execInvm(sandboxId, restrictedUpgradeCmd(tmp, RESTRICT_PROVE_WAIT_S), UPGRADE_EXEC_MS);
  } catch (e) {
    why = (e as Error).message;
    // The exec never answered (or never ran): its temporary filter goes, as its own exit would remove it.
    await deletePath(sandboxId, tmp).catch(() => {});
  }
  const done = r?.exit_code === 0 ? /^(current|upgraded) (\d+)$/m.exec(String(r.stdout ?? '')) : null;
  if (done) {
    await recordGeneration(id, Number(done[2]));
    console.log(`[browsers] restricted CDP: ${id} ${done[1] === 'upgraded' ? 'brought up to date in place' : 'found up to date'} (generation ${done[2]})`);
    return;
  }
  const code = r?.exit_code;
  why ||= code === undefined ? 'the upgrade did not answer' : RESTRICTED_UPGRADE_EXIT[code] ?? (code >= 30 ? `its proof exited ${code - 30}` : `it exited ${code}`);
  // Counted only when the upgrade ran and failed; an hour after the last counted one, from 1 again.
  const counted = code !== undefined && code !== LOCK_TIMEOUT_EXIT;
  const [n] = counted
    ? await db.update(browsers).set({
      restrictedUpgradeFailures: sql`CASE WHEN ${browsers.restrictedUpgradeFailedAt} > now() - make_interval(secs => ${RESTRICTED_FAILURE_DECAY_MS / 1000})
        THEN ${browsers.restrictedUpgradeFailures} + 1 ELSE 1 END`,
      restrictedUpgradeFailedAt: sql`now()`,
    }).where(eq(browsers.id, id)).returning({ failures: browsers.restrictedUpgradeFailures })
    : [];
  const revoked = await revokeUrls(auth, sandboxId);
  // The upgrade restarts the proxy on every way out once it has taken the mark off; this covers the
  // rest (an exec that never ran or never answered, a lock wait). Under an upgrade that holds the
  // guest's lock (RESTRICTED_SWEEP_HELD), that upgrade restarts it.
  const restart = await execInvm(sandboxId, restrictedSweepRestartCmd(), 15_000).then((x) => x?.exit_code ?? null, () => null);
  const failures = n?.failures ?? 0;
  console.warn(`[browsers] restricted CDP: ${id} could not be brought up to date (${why}; ${counted ? `${failures} in a row` : 'not counted'}; `
    + `unexpose answered ${revoked ?? 'nothing'}; proxy restart exited ${restart ?? 'nothing'})`);
  if (failures >= RESTRICTED_UPGRADE_GIVE_UP) throw new BrowserError(409, 'browser_cdp_restrict_stale', STALE_RESTRICTED);
  throw new BrowserError(503, 'browser_not_ready', `this restricted browser is being brought up to date to the current restricted CDP rules, and that `
    + `failed (${why}); its CDP URLs are off until it succeeds. Ask for its CDP URL again shortly.`, RESTRICTED_RETRY_S);
}
/** How long a caller waits before asking again after a failed upgrade. */
const RESTRICTED_RETRY_S = 10;

/**
 * The operator's sweep right after a deploy that raised the filter generation (OPS.md): every live
 * restricted browser not recorded current loses every CDP URL minted for it (the port unexposed;
 * nothing is resumed, so nothing is billed), and a running one's CDP proxy restarts, so the
 * WebSockets already open through it drop too. Each comes back through a mint or a resume, which
 * brings it up to date first; one an upgrade holds right now is left to it (proxies_upgrading).
 * `dryRun` (the default) only counts.
 */
export async function revokeStaleRestricted(auth: AuthCtx, dryRun = true): Promise<{
  dry_run: boolean; generation: number; stale: number; running: number; not_running: number; revoked: number; proxies_restarted: number;
  proxies_upgrading: number; failed: string[];
}> {
  const rows = await db.select({ id: browsers.id, sandboxId: browsers.sandboxId, state: sandboxes.state }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(browsers.deletedAt), isNull(browsers.failedAt), isNull(sandboxes.deletedAt), sql`${sandboxes.state} <> 'deleted'`, RESTRICTED_ENV_SQL,
      sql`coalesce(${browsers.restrictedCdpVersion}, 0) < ${RESTRICTED_GENERATION}`));
  const out = { dry_run: dryRun, generation: RESTRICTED_GENERATION, stale: rows.length, running: 0, not_running: 0, revoked: 0, proxies_restarted: 0, proxies_upgrading: 0, failed: [] as string[] };
  for (const b of rows) {
    const running = b.state === 'running';
    if (running) out.running++; else out.not_running++;
    if (dryRun) continue;
    const status = await revokeUrls(auth, b.sandboxId!);
    if (status !== null && status < 400 || status === 404) out.revoked++; else { out.failed.push(`${b.id}: unexpose answered ${status ?? 'nothing'}`); continue; }
    if (!running) continue;
    try {
      // Not under an upgrade that holds the guest's lock: it restarts the proxy itself.
      const exit = (await execInvm(b.sandboxId!, restrictedSweepRestartCmd(), 15_000))?.exit_code ?? 1;
      if (exit === RESTRICTED_SWEEP_HELD) out.proxies_upgrading++;
      else if (exit <= 1) out.proxies_restarted++;
      else out.failed.push(`${b.id}: the CDP proxy restart failed`);
    } catch (e) { out.failed.push(`${b.id}: ${(e as Error).message}`); }
  }
  console.log(`[browsers] restricted CDP revoke (${dryRun ? 'dry run' : 'done'}): ${JSON.stringify({ ...out, failed: out.failed.length })}`);
  return out;
}
/**
 * A browser that holds a sealed profile's state but whose CDP is not restricted: made before a sealed
 * profile's browsers were restricted (#4265), or running from a profile sealed after its create (it
 * keeps the CDP access it was created with). A CDP URL or a live link to it would hand a client every
 * cookie of the profile, so none is minted (409 sealed_profile_requires_restricted_cdp): not by
 * cdp-url, a live link (which asks cdp-url), a resume or a create's replay. Its mark, or (for a browser
 * started from a profile, one read of the global database, only when its CDP is full) its profile
 * sealed since or deleted while sealed (sealedSandbox.ts browserSealedById, which marks it).
 */
async function refuseSealedFullCdp(row: Row): Promise<void> {
  if (row.cdpAccess === 'restricted') return;
  if (row.sealedAt || (row.profileId && await browserSealedById(row.id))) {
    // Its URLs minted before are cut off too, not left to their own TTL.
    await cutSealedFullCdp(row.orgId, row.sandboxId);
    throw new BrowserError(409, SEALED_NEEDS_RESTRICTED, sealedNeedsRestrictedMessage('url'));
  }
}

/**
 * A full-CDP browser that holds a sealed profile's state (refuseSealedFullCdp): every URL minted for it
 * is cut off now, as the operator's sweep does for each (revokeSealedFullCdp): its CDP port unexposed,
 * which moves the port's generation, so earlier CDP URLs and live links stop working, and closes this
 * process's open sockets on it (api/sandboxes.ts DELETE /:id/expose/:port, forgetRoute); a running guest's
 * CDP proxy and Chromium restart, so connections through any other process drop too; and its active
 * hand-off ends as failed. Called the
 * moment such a browser is found or marked: a profile's seal (profiles.ts markBrowsersOf), a check that
 * marks it (sealedSandbox.ts browserSandboxSealed), a refused URL. Never throws: a failure is logged,
 * its next URL is refused all the same, and the operator's sweep cuts what is left.
 */
export async function cutSealedFullCdp(orgId: string, sandboxId: string | null | undefined): Promise<void> {
  if (!sandboxId) return;
  const status = await revokeUrls(ownerOf(orgId), sandboxId).catch(() => null);
  if (status === null || (status >= 400 && status !== 404)) {
    console.warn(`[browsers] ${sandboxId}: a full-CDP browser that holds sealed state, its URLs not cut off now (unexpose answered ${status ?? 'nothing'}); its next URL is refused`);
  }
  // The unexpose re-judges only this process's sockets: a running guest's CDP proxy and Chromium restart
  // (as the sweep does, image.ts restrictedSweepRestartCmd), so a connection through any control-plane
  // process drops.
  const [sbx] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (sbx?.state === 'running') {
    const exit = await execInvm(sandboxId, restrictedSweepRestartCmd(), 15_000).then((x) => x?.exit_code ?? null, () => null);
    if (exit === null || (exit > 1 && exit !== RESTRICTED_SWEEP_HELD)) console.warn(`[browsers] ${sandboxId}: its CDP proxy was not restarted (exit ${exit ?? 'none'})`);
  }
  // Its active handoff ends now, as failed: it would hold the CAPTCHA solver's and the recording's holds
  // until its own timeout, behind a link that no longer works.
  const { endHandoff } = await import('./live');
  await endHandoff(sandboxId, null, 'failed', 'this browser holds a sealed profile\'s state and its CDP is not restricted, so its links were cut off',
    { orgId, via: 'api' }).catch((e) => console.warn(`[browsers] ${sandboxId}: its handoff was not ended (${(e as Error).message})`));
}
// The seal module marks a browser when a check finds its profile sealed; it cannot load this one.
whenFullCdpSealed(cutSealedFullCdp);

/**
 * The operator's sweep for refuseSealedFullCdp's browsers that are live now: every URL minted for one
 * is cut off (the port unexposed, which bumps its generation, so earlier CDP URLs and live links stop
 * working), and a running one's CDP proxy and Chromium restart (image.ts restrictedSweepRestartCmd), so
 * the connections open through it drop too. Nothing is resumed. `dryRun` (the default) only counts.
 * Browsers whose profile was sealed in another region and that no check has marked yet are not listed:
 * their next URL is refused.
 */
export async function revokeSealedFullCdp(auth: AuthCtx, dryRun = true): Promise<{
  dry_run: boolean; found: number; running: number; not_running: number; revoked: number; proxies_restarted: number; failed: string[];
}> {
  const rows = await db.select({ id: browsers.id, sandboxId: browsers.sandboxId, state: sandboxes.state }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(browsers.deletedAt), isNotNull(browsers.sealedAt), sql`${browsers.cdpAccess} IS DISTINCT FROM 'restricted'`,
      isNull(sandboxes.deletedAt), sql`${sandboxes.state} <> 'deleted'`));
  const out = { dry_run: dryRun, found: rows.length, running: 0, not_running: 0, revoked: 0, proxies_restarted: 0, failed: [] as string[] };
  for (const b of rows) {
    const running = b.state === 'running';
    if (running) out.running++; else out.not_running++;
    if (dryRun) continue;
    const status = await revokeUrls(auth, b.sandboxId!);
    if (status !== null && status < 400 || status === 404) out.revoked++; else { out.failed.push(`${b.id}: unexpose answered ${status ?? 'nothing'}`); continue; }
    if (!running) continue;
    try {
      const exit = (await execInvm(b.sandboxId!, restrictedSweepRestartCmd(), 15_000))?.exit_code ?? 1;
      if (exit <= 1) out.proxies_restarted++; else out.failed.push(`${b.id}: the CDP proxy restart exited ${exit}`);
    } catch (e) { out.failed.push(`${b.id}: ${(e as Error).message}`); }
  }
  console.log(`[browsers] sealed full-CDP revoke (${dryRun ? 'dry run' : 'done'}): ${JSON.stringify({ ...out, failed: out.failed.length })}`);
  return out;
}

/** A ready browser the create could not hand out this time; it stays, and a retry gets it. */
const notHandedOut = (id: string, why: string) => new BrowserError(503, 'browser_not_ready',
  `browser ${id} started, but its CDP URL could not be issued (${why}); retry with the same Idempotency-Key, `
  + `or call POST /v1/browsers/${id}/cdp-url`, NOT_ANSWERING_RETRY_S);

/** Wait for the in-guest signer to intercept before Chromium's first request. */
const WBA_READY_WAIT_S = 15;

// The token reaches the guest only as a root-owned 0600 file (an exec's argv is
// readable by every guest user); the supervisor's signer loop picks it up. A
// create that asked for signed requests fails rather than hand out a browser
// that sends them unsigned.
async function startSigner(sandboxId: string, token: string): Promise<void> {
  const config = JSON.stringify({ endpoint: `${publicApiUrl().replace(/\/+$/, '')}${SIGN_PATH}`, token });
  let ok = false;
  try {
    await writeFile(sandboxId, WBA_CONFIG, Buffer.from(config), 0o600, 30_000);
    const r = await execInvm(sandboxId, wbaReadyCmd(WBA_READY_WAIT_S), WBA_READY_WAIT_S * 1000 + CDP_PROBE_EXEC_SLACK_MS);
    ok = (r?.exit_code ?? 1) === 0;
  } catch { /* reported below */ }
  if (!ok) throw new BrowserError(500, 'browser_web_bot_auth_failed', 'request signing could not be started in the browser');
}

// Same key again: the same browser with a fresh URL, the same failure, or
// "still running". A row a crashed create left behind is cleaned up here.
async function replay(auth: AuthCtx, b: Row) {
  const { row, sbx } = await load(auth, b.id);
  const v = await checkedView(row, sbx);
  // Starting after it was handed out (Chromium not answering yet) is a made browser: a URL works.
  if (v.status === 'starting' && !row.readyAt) throw new BrowserError(409, 'in_progress', 'a create with this Idempotency-Key is still running; retry shortly');
  if (!row.readyAt && v.status === 'failed') {
    await failAndClean(auth, row.id, v.last_error ?? INTERRUPTED);
    throw initFailed(v.last_error ?? INTERRUPTED);
  }
  if (v.status === 'deleted' || v.status === 'failed' || v.status === 'unresponsive' || !row.sandboxId) return v;
  await refuseSealedFullCdp(row);
  await keepRestrictedCurrent(auth, row.id, row.sandboxId, v.status);
  return withCdp(v, await mintCdp(auth, row.sandboxId, DEFAULT_CDP_TTL_S));
}

export async function getBrowser(auth: AuthCtx, id: string): Promise<BrowserView & { usage: Awaited<ReturnType<typeof browserUsage>> | null }> {
  const { row, sbx } = await load(auth, id);
  // Usage (usage.ts) is two indexed reads, run while the guest is asked whether Chromium answers.
  // A failed read is `usage: null`, never a failed get; a request another region forwards (its
  // ownership probe or a forwarded call, usage.ts withoutUsage) skips it.
  const usage = usageWanted() ? browserUsage(row, sbx?.cpu ?? null).catch(() => null) : Promise.resolve(null);
  const [v, u] = await Promise.all([checkedView(row, sbx), usage]);
  return { ...v, usage: u };
}

/** A running browser's sandbox and organization, for another module's guest steps (files.ts): the
 *  row read as every read reads it (orgScope), 409 browser_not_running (`hint` after the status)
 *  unless it runs. Chromium is not asked. */
export async function runningBrowserSandbox(auth: AuthCtx, id: string, hint: string): Promise<{ sandboxId: string; orgId: string }> {
  const { row, sbx } = await load(auth, id);
  const { status } = deriveStatus(row, sbx);
  if (status !== 'running' || !row.sandboxId) throw new BrowserError(409, 'browser_not_running', `browser is ${status}; ${hint}`);
  return { sandboxId: row.sandboxId, orgId: row.orgId };
}

/** Whether a browser holds a sealed profile's state (sealedSandbox.ts browserSealedById): its row's
 *  mark, its profile sealed since, or deleted while sealed. For another module's guest steps (files.ts). */
export const browserSealed = (browserId: string): Promise<boolean> => browserSealedById(browserId);

/** The machine a browser presents (its row's fingerprint, fingerprint.ts Machine), for a save to
 *  pin on its profile. Null for a browser made before the row recorded it. 404 like a get. */
export async function browserMachine(auth: AuthCtx, id: string): Promise<Machine | null> {
  const [r] = await db.select({ fingerprint: browsers.fingerprint }).from(browsers)
    .where(and(eq(browsers.id, id), orgScope(auth, browsers))).limit(1);
  if (!r) throw notFound();
  return parseMachine(r.fingerprint);
}

/** The view right after an operation that already knows where Chromium stands. */
async function loadView(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  return view(row, sbx);
}

// Newest first by the created_at reads show (milliseconds), then id: the key GET /v1/browsers
// merges several regions' pages on (regionFanout.ts mergeRows). Postgres keeps microseconds, and
// ordering by them would disagree with the merge for two browsers in one millisecond, so a page
// boundary between them would list one twice and drop the other. No index serves the expression,
// so Postgres sorts the org's live browsers (top-N) instead of reading browsers_org_created_idx in
// order; the count beside it reads all of them anyway. Once created_at is stored in milliseconds
// (#3928), the expression changes nothing and the plain column order is the same order.
const LIST_ORDER = [desc(sql`date_trunc('milliseconds', ${browsers.createdAt})`), desc(browsers.id)] as const;

/** One page of this region's browsers, newest first. `match`: only browsers whose metadata
 *  has every pair (metadata.ts). */
export async function listBrowsers(auth: AuthCtx, limit: number, offset: number, match: Metadata = {}) {
  const where = and(orgScope(auth, browsers), isNull(browsers.deletedAt), isNull(browsers.poolKey), metadataWhere(browsers.metadata, match));
  const [rows, [{ n }]] = await Promise.all([
    db.select({ row: browsers, sbx: SBX_COLS }).from(browsers)
      .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
      .where(where).orderBy(...LIST_ORDER).limit(limit).offset(offset),
    db.select({ n: count() }).from(browsers).where(where),
  ]);
  return {
    rows: rows.map((r) => view(r.row, r.sbx?.state ? (r.sbx as NonNullable<Sbx>) : null)),
    total: Number(n), has_more: offset + rows.length < Number(n),
  };
}

const touch = (id: string) => db.update(browsers).set({ updatedAt: new Date() }).where(eq(browsers.id, id));

/** What the CAPTCHA routes need of a browser (captcha.ts): its org, sandbox and settings. A deleted one is not found. */
/** The browser whose CAPTCHA solves are asked for. `deleted`: a deleted one too (its report is read
 *  after a trial, as GET /v1/browsers/:id reads it); a solve needs a live one. */
export async function captchaRow(auth: AuthCtx, id: string, opts: { deleted?: boolean } = {}) {
  const [r] = await db.select({ id: browsers.id, orgId: browsers.orgId, sandboxId: browsers.sandboxId, captcha: browsers.captcha })
    .from(browsers).where(and(eq(browsers.id, id), orgScope(auth, browsers), opts.deleted ? undefined : isNull(browsers.deletedAt), isNull(browsers.poolKey))).limit(1);
  if (!r) throw notFound();
  return r;
}

export async function pauseBrowser(auth: AuthCtx, id: string): Promise<BrowserView> {
  const { row, sbx } = await load(auth, id);
  if (deriveStatus(row, sbx).status !== 'running') throw new BrowserError(409, 'browser_not_running', 'browser is not running');
  // A recording ends with the running period: the recorder finishes it and its chunks are read
  // out before the guest stops (bounded; what does not make it is read out at the next run).
  const hold = row.record ? await finishRecording(row, 'paused') : null;
  // A persist browser saves into its profile first (one save at a time, held until the stop is
  // done); a failed save is recorded and the pause goes on.
  const release = row.persist ? await (await import('./persist')).saveBeforeStop(row) : async () => {};
  let res: Awaited<ReturnType<typeof sbxCall>>;
  // The stop claim closes every open CDP connection; the URLs stay valid (cdpClose.ts).
  try { res = await sbxCall(auth, 'POST', `/${row.sandboxId}/pause`, {}, { wait_for_state: 'stopped', wait_timeout_ms: 60_000 }); }
  finally { await release(); }
  if (res.status >= 400 && hold) void releaseRecorder(row.sandboxId!, hold);
  if (res.status === 409 && res.body?.code === 'sandbox_not_running') throw new BrowserError(409, 'browser_not_running', 'browser is not running');
  if (res.status >= 400) throw passthrough(res);
  await touch(id);
  const v = await loadView(auth, id);
  await recordBrowserEvent(id, 'browser.paused', v.status);
  return v;
}

export async function resumeBrowser(auth: AuthCtx, id: string) {
  const { row, sbx } = await load(auth, id);
  if (deriveStatus(row, sbx).status !== 'paused') throw new BrowserError(409, 'browser_not_paused', 'browser is not paused');
  // Its answer carries a CDP URL: refused before it is woken, as a cdp-url is.
  await refuseSealedFullCdp(row);
  const sid = row.sandboxId!;
  // A restricted browser recorded stale wakes with no URL that reaches it, until it is up to date.
  const rec = await restrictedRecord(sid);
  if (rec.restricted && !isCurrent(rec.version)) await revokeUrls(auth, sid);
  await resumeSandbox(auth, id, sid);
  // A pause that kept memory resumes the recorder under the pause's hold: it records again at once.
  // An active handoff with block "all" is held first, so nothing it covers is recorded in between;
  // if that hold is not acknowledged, the pause's stays and runs out by itself.
  if (row.record) {
    try { await reassertHandoffHold(sid); await releasePauseHold(sid); }
    catch (e) { console.warn(`[browsers] recording of ${id} after a resume: ${(e as Error).message}; the pause's hold runs out by itself`); }
  }
  // A maximum run time counts from here, as on a create, not from the resume call: the start
  // claim restarted it (lifetimeKey.ts clockRestartSql), but the wait for Chromium is no time to use.
  if (sbx?.lifetime) await restartClock(sid);
  // Chromium answered: a browser paused before its first answer has one now.
  if (!row.chromiumAnsweredAt) await markAnswered(id).catch(() => {});
  const v = await loadView(auth, id);
  await recordBrowserEvent(id, 'browser.resumed', v.status);
  try {
    await keepRestrictedCurrent(auth, id, sid);
  } catch (e) {
    // It runs now: a second /resume would answer browser_not_paused. The CDP URL is what to ask for.
    if (e instanceof BrowserError && e.status === 503) {
      const why = e.message.replace(/[;.]?\s*(retry shortly|Ask for its CDP URL again shortly)\.?$/i, '');
      throw new BrowserError(503, e.code, `the browser resumed and is running, but ${why}. Ask for its CDP URL `
        + '(POST /v1/browsers/{id}/cdp-url) shortly; do not resume it again.', e.retryAfterS);
    }
    throw e;
  }
  return withCdp(v, await mintCdp(auth, sid, DEFAULT_CDP_TTL_S));
}

/** Resumes a paused browser's sandbox and waits until Chromium answers. */
async function resumeSandbox(auth: AuthCtx, id: string, sid: string): Promise<void> {
  const t0 = Date.now();
  // Marked as this browser's own resume (service metadata), the one start a restricted browser
  // recorded stale may have (api/sandboxes.ts restrictedStartRefusal): its URLs are revoked first.
  const res = await sbxCall(auth, 'POST', `/${sid}/resume`, {}, { wait_for_state: 'running', wait_timeout_ms: 60_000 }, { browser_id: id });
  if (res.status === 409 && res.body?.code === 'sandbox_not_paused') throw new BrowserError(409, 'browser_not_paused', 'browser is not paused');
  if (res.status >= 400) throw passthrough(res);
  await touch(id);
  // A resumed box is not ready until Chromium answers again. It is left
  // running on a timeout: the profile is the customer's, never ours to drop.
  try {
    await waitReady(sid, res.status === 200 ? res.body?.state : undefined, t0 + SANDBOX_RUNNING_TIMEOUT_MS);
  } catch (e) {
    // Its machine did not come back (failed-start): the browser is failed, not 'still running'.
    const now = await loadView(auth, id).catch(() => null);
    if (now?.status === 'failed') {
      throw new BrowserError(500, 'browser_failed', `the browser failed while resuming (${(e as Error).message}). `
        + 'Delete it and create a new one; a saved profile keeps its logins.');
    }
    throw new BrowserError(500, 'browser_not_ready', `browser resumed but is not ready yet: ${(e as Error).message}. `
      + 'It stays running; call get and connect when it is running.');
  }
}

export async function cdpUrl(auth: AuthCtx, id: string, ttlS: number, rotate: boolean) {
  const { row, sbx } = await load(auth, id);
  const sid = row.sandboxId!;
  // A live link asks here first (live.ts createLiveUrl), so it is refused the same way.
  await refuseSealedFullCdp(row);
  if (rotate) {
    // Cutting off earlier URLs never waits on Chromium: the guest is not asked.
    if (deriveStatus(row, sbx).status !== 'running') throw new BrowserError(409, 'browser_not_running', 'rotating the CDP URL needs a running browser');
    await keepRestrictedCurrent(auth, id, sid);
    // Unexpose bumps the port's generation, which kills every earlier token.
    const del = await sbxCall(auth, 'DELETE', `/${sid}/expose/${BROWSER_PORT}`);
    if (del.status >= 400 && del.status !== 404) throw passthrough(del);
    return mintCdp(auth, sid, ttlS);
  }
  const { status, last_error } = await checkedView(row, sbx);
  // A browser answered before its exit check (browsers.answer_at_restore) is `starting` while its
  // guest holds every client (image.ts EXIT_HOLD_FILE): a URL for it is safe, its clients wait.
  // A compat create (Kernel's) mints one right after the create answers. Any other starting browser
  // has no hold, and a client could reach it before its create is done: still refused.
  if (status === 'starting' && sid && sbx?.state === 'running' && await exitState(sid) === 'held') return mintCdp(auth, sid, ttlS);
  if (status === 'unresponsive') throw new BrowserError(503, 'browser_not_ready', last_error!, NOT_ANSWERING_RETRY_S);
  // Starting after the create handed it out: Chromium is still coming up, and the guest's CDP
  // proxy holds a client's upgrade until it answers (guest/cdp-proxy.cjs), so the URL works.
  const handedOut = status === 'starting' && !!row.readyAt;
  if (!handedOut && !['running', 'paused', 'pausing', 'resuming'].includes(status)) {
    throw new BrowserError(409, 'browser_not_running', `browser is ${status}`);
  }
  await keepRestrictedCurrent(auth, id, sid, status);
  return mintCdp(auth, sid, ttlS);
}

/** `saveBudgetMs`: how long a persist browser's save may hold the delete (a sweep's delete gives it longer).
 *  `instant`: the caller's own DELETE /v1/browsers/:id, which may answer before the sandbox goes
 *  (instant release, browserInstantReleaseEnabled). */
export async function deleteBrowser(auth: AuthCtx, id: string, saveBudgetMs?: number, opts: { instant?: boolean } = {}): Promise<{ id: string; status: 'deleted' | 'deleting' }> {
  // Instant release: one statement marks the caller's own browser deleted and reads it, and the
  // answer goes now; the sandbox goes right after, in the background (releaseInBackground). Not a
  // browser whose guest has work to finish first (a persist save, a recording), a failed one (its
  // cleanup is retried by this DELETE, below), nor one already deleted (a repeated DELETE sweeps,
  // below): those match nothing here and wait, as before.
  if (opts.instant && auth.orgId && browserInstantReleaseEnabled(auth.orgId)) {
    const now = new Date();
    const [marked] = await db.update(browsers).set({ deletedAt: now, updatedAt: now })
      .where(and(eq(browsers.id, id), eq(browsers.orgId, auth.orgId), orgScope(auth, browsers), isNull(browsers.poolKey),
        isNull(browsers.deletedAt), isNull(browsers.failedAt), eq(browsers.persist, false), eq(browsers.record, false)))
      .returning();
    if (marked) {
      releaseInBackground(auth, marked);
      return { id, status: 'deleting' };
    }
  }
  const [row] = await db.select().from(browsers).where(and(eq(browsers.id, id), orgScope(auth, browsers), isNull(browsers.poolKey))).limit(1);
  if (!row) throw notFound();
  // A running recorded browser's last recording is finished and read out before its guest goes.
  if (row.record && !row.deletedAt && row.sandboxId) {
    const [s] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, row.sandboxId)).limit(1);
    if (s?.state === 'running') await finishRecording(row, 'deleted');
  }
  // A running persist browser saves into its profile first (a paused one saved when it paused; a
  // second DELETE waits for the first one's save instead of saving again); a failed save is
  // recorded and never blocks the delete.
  const release = row.persist && !row.deletedAt ? await (await import('./persist')).saveBeforeStop(row, saveBudgetMs) : async () => {};
  try {
    // Always sweep the sandboxes, even for a browser already marked deleted: a
    // repeated DELETE is how a leftover sandbox gets removed. Swept first, so a sweep that
    // fails leaves the browser undeleted for the expiry sweep's next pass to retry.
    await deleteSandboxes(auth, row);
    if (!row.deletedAt) {
      const now = new Date();
      const marked = await db.update(browsers).set({ deletedAt: now, updatedAt: now }).where(and(eq(browsers.id, id), isNull(browsers.deletedAt))).returning({ id: browsers.id });
      if (marked.length) await recordBrowserEvent(id, 'browser.deleted', 'deleted');
    } else if (row.failedAt) {
      // A failed create's cleanup already hid the row (failAndClean) without a browser.deleted; the
      // first explicit DELETE of it records one, once.
      const [had] = await db.execute(sql`SELECT 1 AS one FROM browser_events WHERE browser_id = ${id} AND type = 'browser.deleted' LIMIT 1`) as unknown as Record<string, unknown>[];
      if (!had) await recordBrowserEvent(id, 'browser.deleted', 'deleted');
    }
  } finally { await release(); }
  // The profile it held is let go after its last save, so the next holder starts from that save. On
  // every DELETE, a repeated one too: that is how a release that failed is retried.
  await releaseProfile(row, auth.role === 'admin');
  // Its recordings stay (until their retention); one still open ended with it.
  if (row.record) await settleOpen(id).catch((e) => console.warn(`[browsers] recordings of ${id}: ${(e as Error).message}`));
  return { id, status: 'deleted' };
}

/**
 * The rest of an instant release, after its answer: the sandbox through DELETE /v1/sandboxes/:id,
 * started at once, so its billing ends where the synchronous delete's did; then browser.deleted,
 * then the profile it held. One that does not land is retried by retryLostReleases.
 */
function releaseInBackground(auth: AuthCtx, row: Row): void {
  void (async () => {
    await deleteSandboxes(auth, row);
    await recordBrowserEvent(row.id, 'browser.deleted', 'deleted');
    await releaseProfile(row, auth.role === 'admin');
  })().catch((e) => console.warn(`[browsers] ${row.id}: release left for the sweep (retryLostReleases): ${(e as Error).message}`));
}

/** How long an instant release's own teardown has before retryLostReleases takes it over. */
export const LOST_RELEASE_GRACE_MS = 60_000;
/** Browsers read per pass; the next pass takes the rest. */
const LOST_RELEASE_BATCH = 50;

/**
 * A deleted browser whose own sandbox is still live past LOST_RELEASE_GRACE_MS: an instant release
 * whose teardown did not land (the process stopped before it, or the sandbox delete was refused),
 * or a DELETE that landed during a create that then died. Each pass deletes those sandboxes through
 * DELETE /v1/sandboxes/:id, records browser.deleted once and lets the profile go, as the release
 * would have. Never a failed browser (retryStrandedCleanups owns those), a pooled one, one deleted
 * more than a day ago, or one never ready while its create could still be running (that create
 * owns its cleanup: cleanIfDeleted). A refused delete is tried again on the next pass.
 */
export async function retryLostReleases(now = new Date()): Promise<{ released: string[]; failed: string[] }> {
  const out = { released: [] as string[], failed: [] as string[] };
  const at = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const rows = await db.select({ row: browsers }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(sandboxes.deletedAt), ne(sandboxes.state, 'deleted'),
      isNotNull(browsers.deletedAt), isNull(browsers.failedAt), isNull(browsers.poolKey),
      sql`${browsers.deletedAt} < ${at(LOST_RELEASE_GRACE_MS)}::timestamptz`,
      sql`${browsers.deletedAt} > ${at(24 * 3600_000)}::timestamptz`,
      or(isNotNull(browsers.readyAt), sql`${browsers.createdAt} < ${at(STARTING_STALE_MS)}::timestamptz`)))
    .orderBy(asc(browsers.deletedAt))
    .limit(LOST_RELEASE_BATCH);
  for (const { row: b } of rows) {
    try {
      // DESTROY(browser-lost-release): the sandbox of a browser already deleted, past the grace.
      await deleteSandboxes(ownerOf(b.orgId), b);
    } catch (e) {
      out.failed.push(b.id);
      console.warn('[browsers] lost release', b.id, (e as Error).message);
      continue;
    }
    const [had] = await db.execute(sql`SELECT 1 AS one FROM browser_events WHERE browser_id = ${b.id} AND type = 'browser.deleted' LIMIT 1`) as unknown as Record<string, unknown>[];
    if (!had) await recordBrowserEvent(b.id, 'browser.deleted', 'deleted');
    await releaseProfile(b);
    out.released.push(b.id);
    void auditRaw({
      orgId: b.orgId, action: 'browser.delete', resourceType: 'browser', resourceId: b.id, actorType: 'system',
      status: 'ok', metadata: { release_retry: true, sandbox_id: b.sandboxId },
    });
  }
  if (out.released.length || out.failed.length) console.log(`[browsers] lost releases: ${out.released.length} sandbox(es) deleted, ${out.failed.length} refused`);
  return out;
}

// ── orphans ─────────────────────────────────────────────────────────────────

/** How long a browser keeps its row after its sandbox was deleted, before the sweep marks it. */
export const ORPHAN_GRACE_MS = 5 * 60_000;
/** Rows marked per pass; the next pass takes the rest. */
const ORPHAN_BATCH = 1000;
export const ORPHAN_REASON = 'the browser sandbox was deleted outside the browsers API';

/**
 * A browser whose sandbox was deleted behind its back (through the sandbox API, an
 * org's cleanup, a reaper) reads as `deleted` (deriveStatus) but kept its row, so it
 * stayed in every list and in `total` for good. This marks those rows deleted, on
 * proof only: the sandbox row exists and says it is deleted, for longer than
 * ORPHAN_GRACE_MS. A missing sandbox row is never proof (production never removes one),
 * and a browser that never became ready, or failed, is left as it is. The row stays
 * readable by id with its reason; only lists stop showing it. Regional, like the table.
 */
export async function reapOrphanedBrowsers(now = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - ORPHAN_GRACE_MS);
  // DESTROY(browser-orphan-row-deleted): a browsers row only; the sandbox state is read as proof.
  const rows = await db.execute(sql`
    UPDATE browsers SET deleted_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz,
                        last_error = COALESCE(browsers.last_error, ${ORPHAN_REASON})
     WHERE browsers.id IN (
       SELECT b.id FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
        WHERE b.deleted_at IS NULL AND b.failed_at IS NULL AND b.ready_at IS NOT NULL
          AND (s.deleted_at IS NOT NULL OR s.state = 'deleted')
          AND COALESCE(s.deleted_at, b.updated_at) < ${cutoff.toISOString()}::timestamptz
        LIMIT ${ORPHAN_BATCH})
       AND browsers.deleted_at IS NULL
    RETURNING browsers.id, browsers.org_id, browsers.persist`) as unknown as { id: string; org_id: string; persist: boolean }[];
  const ids = Array.from(rows, (r) => r.id);
  // Each row this UPDATE changed, once: browser.deleted, as a DELETE of the browser records it.
  for (const id of ids) await recordBrowserEvent(id, 'browser.deleted', 'deleted');
  if (ids.length) console.log(`[browsers] marked ${ids.length} browser(s) deleted whose sandbox was deleted`);
  for (const r of rows) await releaseProfile({ id: r.id, orgId: r.org_id, persist: r.persist });
  return ids;
}

// ── interrupted creates ─────────────────────────────────────────────────────

/** Rows marked, or cleaned, per pass; the next pass takes the rest. */
const STALE_START_BATCH = 100;
/** How long a failed create's own cleanup gets before cleanFailedStarts looks at its sandbox. */
const FAILED_CLEANUP_GRACE_S = 60;
/** How far back cleanFailedStarts looks: a failed browser's sandbox is checked for a day. */
const FAILED_CLEANUP_WINDOW_S = 86_400;

/**
 * The live sandboxes of a browser that failed before it was ever ready, deleted through the
 * sandbox route. The row is read again here, so only a never-ready browser's go: a create hands
 * its CDP URL out only after ready_at is set, so nobody was given this sandbox. As the browser's
 * own org, as its owner: never an operator's powers.
 */
async function deleteNeverReadySandboxes(id: string): Promise<void> {
  const [b] = await db.execute(sql`
    SELECT id, org_id, sandbox_id FROM browsers
     WHERE id = ${id} AND ready_at IS NULL AND failed_at IS NOT NULL AND deleted_at IS NULL`) as unknown as
    { id: string; org_id: string; sandbox_id: string | null }[];
  if (!b) return;
  const auth: AuthCtx = { orgId: b.org_id, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] };
  for (const sid of await liveSandboxIds({ id: b.id, orgId: b.org_id, sandboxId: b.sandbox_id })) {
    await forfeitUnbilled(sid).catch((e) => console.warn(`[browsers] ${b.id}: unbilled start not forfeited: ${(e as Error).message}`));
    // DESTROY(browser-never-ready-sandbox): never handed out; the read above proves ready_at IS NULL.
    const res = await sbxCall(auth, 'DELETE', `/${sid}`);
    if (res.status >= 400 && res.status !== 404) throw passthrough(res);
  }
}

/**
 * A create that stopped before Chromium answered (its control plane restarted mid-create, as a
 * blue-green deploy does) leaves its row starting. A create still running fails itself at
 * CREATE_DEADLINE_MS, so a row unready past STARTING_STALE_MS has no create behind it. Reads
 * already call it failed (deriveStatus); this marks it so. One UPDATE, guarded by
 * failed_at IS NULL, sets failed_at with the database's clock and the reason reads show, and
 * browser.failed is recorded only for the rows it changed: one event per row however often the
 * sweep runs. Then the sandbox the create made goes (deleteNeverReadySandboxes). A crash between
 * the two leaves a failed row with a live sandbox, which cleanFailedStarts finds. Regional.
 */
export async function failStaleStarts(): Promise<string[]> {
  const rows = await db.execute(sql`
    UPDATE browsers SET failed_at = now(), updated_at = now(), last_error = COALESCE(browsers.last_error, ${INTERRUPTED})
     WHERE browsers.id IN (
       SELECT b.id FROM browsers b
        WHERE b.ready_at IS NULL AND b.failed_at IS NULL AND b.deleted_at IS NULL
          AND b.created_at < now() - make_interval(secs => ${STARTING_STALE_MS / 1000})
        LIMIT ${STALE_START_BATCH})
       AND browsers.ready_at IS NULL AND browsers.failed_at IS NULL AND browsers.deleted_at IS NULL
    RETURNING browsers.id, browsers.last_error`) as unknown as { id: string; last_error: string }[];
  const marked = Array.from(rows);
  for (const r of marked) {
    await recordBrowserEvent(r.id, 'browser.failed', 'failed', r.last_error);
    await deleteNeverReadySandboxes(r.id).catch((e) => console.warn('[browsers] cleanup', r.id, (e as Error).message));
  }
  if (marked.length) console.log(`[browsers] marked ${marked.length} interrupted create(s) failed`);
  return marked.map((r) => r.id);
}

/**
 * The second, idempotent step: a browser that failed before it was ever ready and still has a
 * live sandbox (a crash between failStaleStarts' mark and its delete, or a create's own cleanup
 * that was refused) gets that sandbox deleted. Past FAILED_CLEANUP_GRACE_S, so a failing
 * create's own cleanup goes first, and for FAILED_CLEANUP_WINDOW_S after the failure.
 */
export async function cleanFailedStarts(): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT b.id FROM browsers b
     WHERE b.ready_at IS NULL AND b.failed_at IS NOT NULL AND b.deleted_at IS NULL
       AND b.failed_at < now() - make_interval(secs => ${FAILED_CLEANUP_GRACE_S})
       AND b.failed_at > now() - make_interval(secs => ${FAILED_CLEANUP_WINDOW_S})
       AND CASE WHEN b.sandbox_id IS NOT NULL
                THEN EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = b.sandbox_id AND s.deleted_at IS NULL)
                ELSE EXISTS (SELECT 1 FROM sandboxes s WHERE s.org_id = b.org_id AND s.deleted_at IS NULL
                               AND s.metadata ->> 'browser_id' = b.id) END
     LIMIT ${STALE_START_BATCH}`) as unknown as { id: string }[];
  const ids = Array.from(rows, (r) => r.id);
  for (const id of ids) await deleteNeverReadySandboxes(id).catch((e) => console.warn('[browsers] cleanup', id, (e as Error).message));
  if (ids.length) console.log(`[browsers] cleaned the sandboxes of ${ids.length} failed create(s)`);
  return ids;
}

let staleStartSweepStarted = false;
/**
 * Billing starts at the browser's hand-out (billingHold.ts startBilling). A failure here leaves
 * the sandbox held; startHeldBilling starts it from the same instant within a minute, so nothing
 * of the browser's run goes unbilled.
 */
async function billFromHandOut(id: string, sandboxId: string | null, at: Date): Promise<void> {
  if (!sandboxId) return;
  await startBilling(sandboxId, at)
    .catch((e) => console.warn(`[browsers] ${id}: billing not started at its hand-out (the sweep starts it from then): ${(e as Error).message}`));
}

/**
 * startHeldBilling's read: the handed-out browsers whose watermark is still held and open. It reads
 * the held, open watermarks along sandbox_billing_watermark_held_open_idx
 * (migrations/2026-12-10-billing-watermark-held-open-index.sql), a few rows, so keep its predicate
 * (held IS TRUE AND finalized_at IS NULL) in step. Before that index it walked every open watermark
 * (78k on prod EU 2026-12-10, each a heap row of a 248 MB table, for the held flag) and usually found
 * none: 12-19 s of IO/DataFileRead every minute, plus the background lane's hedged copy.
 */
export const heldBillingSql = () => sql`
    SELECT b.id, b.sandbox_id, b.ready_at FROM browsers b JOIN sandbox_billing_watermark w ON w.sandbox_id = b.sandbox_id
     WHERE b.ready_at IS NOT NULL AND w.held IS TRUE AND w.finalized_at IS NULL
     LIMIT 100`;

/**
 * The browsers handed out whose sandbox is still held (a start that failed in billFromHandOut, or a
 * control plane that stopped between the ready mark and it): billing started from their ready mark.
 */
export async function startHeldBilling(): Promise<string[]> {
  const rows = await db.execute(heldBillingSql()) as unknown as { id: string; sandbox_id: string; ready_at: Date | string }[];
  const started: string[] = [];
  for (const r of rows) {
    if (await startBilling(r.sandbox_id, new Date(r.ready_at)).catch(() => false)) started.push(r.id);
  }
  if (started.length) console.warn(`[browsers] billing started late, from their hand-out, for ${started.length} browser(s): ${started.join(', ')}`);
  return started;
}

/** Region leader only: browsers is regional. Every minute: mark, then clean. */
export function startBrowserStaleStartSweep(isLeader: () => boolean): void {
  if (staleStartSweepStarted) return;
  staleStartSweepStarted = true;
  setInterval(() => {
    if (!isLeader()) return;
    // The guest decides first (reapStrandedStarts): a browser answered at restore whose exit check
    // passed is marked ready, never failed on its age alone. What it leaves (a silent guest, a
    // sandbox not running) is failed here as an interrupted create.
    reapStrandedStarts().catch((e: any) => console.warn(`[browsers] stranded-start reaper failed: ${e?.message ?? e}`))
      .then(() => failStaleStarts()).then(() => cleanFailedStarts()).then(() => startHeldBilling())
      .catch((e: any) => console.warn(`[browsers] stale-start sweep failed: ${e?.message ?? e}`));
  }, 60_000).unref?.();
}

/** The stranded-start reaper's knobs (a settings object, so a test can shrink them). */
export const STRANDED = {
  /** Browsers read per pass, oldest first. */
  batch: 50,
  /** A browser left for later (a silent guest, a sandbox not running) is not read again for this
   *  long, so a batch of those never starves the ones behind it. In this process only: a new
   *  leader reads them once more. */
  leaveMs: 30 * 60_000,
  /** Tries at deleting the sandbox of a browser it failed (or a failed early answer's), counted on
   *  the sandbox (CLEANUP_KEY), before it stops and audits that it gave up. */
  cleanupTries: 5,
};
const leftUntil = new Map<string, number>();
/** Tests: forget the browsers left for later. */
export function resetStrandedLeft(): void { leftUntil.clear(); }

/** On the sandbox of a browser failed by a path that cleans it up itself (the stranded-start reaper,
 *  an early answer's failed check): why, and how often its delete was tried. retryStrandedCleanups
 *  reads it, so a delete that failed once is not left billing until someone deletes the browser. */
export const CLEANUP_KEY = 'browser_cleanup';
async function markForCleanup(sandboxId: string, reason: 'stranded_start' | 'after_answer'): Promise<void> {
  await db.execute(sql`UPDATE sandboxes SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), ${`{${CLEANUP_KEY}}`}::text[],
    jsonb_build_object('reason', ${reason}::text, 'tries', 1::int, 'at', ${new Date().toISOString()}::text))
    WHERE id = ${sandboxId} AND deleted_at IS NULL`);
}

/** A system caller acting for the org that owns the browser, as the lifetime expiry does (expiry.ts). */
const ownerOf = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' } as AuthCtx);

/** Marks a browser failed only if it was never made ready (and is not failed or deleted), in one
 *  UPDATE; the row when it did, null when the browser changed since it was read. The proof the
 *  stranded-start reaper's delete rests on (destruction.ts never-handed-out). */
async function failNeverReady(id: string, why: string): Promise<Row | null> {
  const at = new Date();
  const [row] = await db.update(browsers).set({ failedAt: at, lastError: why, updatedAt: at })
    .where(and(eq(browsers.id, id), isNull(browsers.readyAt), isNull(browsers.failedAt), isNull(browsers.deletedAt))).returning();
  return row ?? null;
}

/**
 * Browsers still `starting` STARTING_STALE_MS after their create began, so no create is still on
 * them: the control plane that made them died (a deploy, a crash) before it marked them ready or
 * failed, and their sandbox kept running and billing. Runs whatever browsers.answer_at_restore says:
 * a create without it can be left the same way. Oldest first, STRANDED.batch a pass. The guest
 * decides, and nothing is destroyed on a guess:
 *   - released (exit-released: an early answer's check passed and clients were let through):
 *     marked ready;
 *   - held, but the row records the exit its check found (exit_ip): the check passed and only the
 *     release was lost, so the release is retried, and the browser marked ready once it lands;
 *   - held with no recorded exit, refused, or never held: never handed out ready (its ready_at is
 *     NULL in the very UPDATE that fails it), failed and its sandbox deleted, as a failed create is;
 *   - a running sandbox whose guest does not answer, or a sandbox that is not running: left, and not
 *     read again for STRANDED.leaveMs.
 * A browser that became ready or failed after the read is left as it is (each write is guarded).
 */
export async function reapStrandedStarts(now = new Date()): Promise<{ ready: string[]; failed: string[]; skipped: string[] }> {
  const cutoff = new Date(now.getTime() - STARTING_STALE_MS);
  for (const [id, until] of leftUntil) if (until <= now.getTime()) leftUntil.delete(id);
  const left = [...leftUntil.keys()];
  const rows = await db.select({ row: browsers, state: sandboxes.state, sbxDeleted: sandboxes.deletedAt }).from(browsers)
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(browsers.deletedAt), isNull(browsers.failedAt), isNull(browsers.readyAt), lt(browsers.createdAt, cutoff),
      left.length ? notInArray(browsers.id, left) : undefined))
    .orderBy(asc(browsers.createdAt))
    .limit(STRANDED.batch);
  const out = { ready: [] as string[], failed: [] as string[], skipped: [] as string[] };
  const leave = (id: string) => { out.skipped.push(id); leftUntil.set(id, now.getTime() + STRANDED.leaveMs); };
  const stillStarting = (id: string) => and(eq(browsers.id, id), isNull(browsers.readyAt), isNull(browsers.failedAt), isNull(browsers.deletedAt));
  const markReady = async (id: string, sandboxId: string | null) => {
    const at = new Date();
    const marked = await db.update(browsers).set({ readyAt: at, updatedAt: at }).where(stillStarting(id)).returning({ id: browsers.id });
    if (marked.length) { out.ready.push(id); await billFromHandOut(id, sandboxId, at); await recordBrowserEvent(id, 'browser.ready', 'running'); }
  };
  for (const { row: b, state, sbxDeleted } of rows) {
    const gone = !b.sandboxId || !state || !!sbxDeleted || state === 'deleted';
    if (!gone) {
      if (state !== 'running') { leave(b.id); continue; }
      const seen = await exitState(b.sandboxId!);
      if (seen === null) { leave(b.id); continue; }
      if (seen === 'released') { await markReady(b.id, b.sandboxId); continue; }
      if (seen === 'held' && (b.proxy as { exit_ip?: unknown } | null)?.exit_ip) {
        const released = await retried(() => releaseExitHold(b.sandboxId!)).then(() => true, () => false);
        if (released) await markReady(b.id, b.sandboxId); else leave(b.id);
        continue;
      }
    }
    // Held with no recorded exit, refused, never held, or its sandbox already gone.
    const failed = await failNeverReady(b.id, b.lastError ?? INTERRUPTED);
    if (!failed) continue;
    await recordBrowserEvent(b.id, 'browser.failed', 'failed', failed.lastError ?? INTERRUPTED);
    if (!gone) await markForCleanup(b.sandboxId!, 'stranded_start');
    // DESTROY(browser-stranded-start): only a browser failNeverReady found never ready, in the same UPDATE.
    await deleteSandboxes(ownerOf(b.orgId), failed).catch((e) => console.warn('[browsers] stranded start cleanup', b.id, (e as Error).message));
    void auditRaw({
      orgId: b.orgId, action: 'browser.create', resourceType: 'browser', resourceId: b.id, actorType: 'system', status: 'error',
      metadata: { stranded_start: true, sandbox_id: b.sandboxId },
    });
    out.failed.push(b.id);
  }
  if (out.ready.length || out.failed.length || out.skipped.length) {
    console.log(`[browsers] stranded starts: ${out.ready.length} marked ready, ${out.failed.length} failed and cleaned, ${out.skipped.length} left for later`);
  }
  return out;
}

/** Failed browsers, never made ready, whose sandbox is still there and carries CLEANUP_KEY with
 *  tries left, oldest failure first: the deletes that did not land. */
async function failedNeverReady(limit: number) {
  return db.select({ row: browsers, tries: sql<number>`COALESCE((${sandboxes.metadata} -> ${CLEANUP_KEY} ->> 'tries')::int, 1)` }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNotNull(browsers.failedAt), isNull(browsers.readyAt), isNull(sandboxes.deletedAt), ne(sandboxes.state, 'deleted'),
      sql`${sandboxes.metadata} ? ${CLEANUP_KEY}`,
      sql`COALESCE((${sandboxes.metadata} -> ${CLEANUP_KEY} ->> 'tries')::int, 1) < ${STRANDED.cleanupTries}`))
    .orderBy(asc(browsers.failedAt))
    .limit(limit);
}

/**
 * The second half of a cleanup: a browser the stranded-start reaper failed, or an early answer whose
 * check failed, had its sandbox delete refused or lost (failAndClean only logs that). Its sandbox
 * would run and bill until someone deleted the browser. Each pass tries again, at most
 * STRANDED.cleanupTries times in all, counted on the sandbox; one audit row when it lands, one
 * when it gives up.
 */
export async function retryStrandedCleanups(): Promise<{ cleaned: string[]; gaveUp: string[] }> {
  const out = { cleaned: [] as string[], gaveUp: [] as string[] };
  for (const { row: b, tries } of await failedNeverReady(STRANDED.batch)) {
    // The try is counted before it is made, and only by the pass that moved the count.
    const counted = await db.execute(sql`UPDATE sandboxes SET metadata = jsonb_set(metadata, ${`{${CLEANUP_KEY},tries}`}::text[], to_jsonb(${tries + 1}::int))
      WHERE id = ${b.sandboxId} AND deleted_at IS NULL AND COALESCE((metadata -> ${CLEANUP_KEY} ->> 'tries')::int, 1) = ${tries}
      RETURNING id`) as unknown as { id: string }[];
    if (!counted.length) continue;
    let ok = true;
    try {
      // DESTROY(browser-stranded-cleanup-retry): only a browser failedNeverReady found failed and never ready.
      await deleteSandboxes(ownerOf(b.orgId), b);
    } catch (e) {
      ok = false;
      console.warn('[browsers] cleanup retry', b.id, (e as Error).message);
    }
    if (ok) out.cleaned.push(b.id);
    else if (tries + 1 >= STRANDED.cleanupTries) out.gaveUp.push(b.id);
    if (ok || tries + 1 >= STRANDED.cleanupTries) {
      void auditRaw({
        orgId: b.orgId, action: 'browser.delete', resourceType: 'browser', resourceId: b.id, actorType: 'system',
        status: ok ? 'ok' : 'error', metadata: { cleanup_retry: true, tries: tries + 1, sandbox_id: b.sandboxId },
      });
    }
  }
  if (out.cleaned.length || out.gaveUp.length) console.log(`[browsers] cleanup retries: ${out.cleaned.length} sandbox(es) deleted, ${out.gaveUp.length} given up`);
  return out;
}

let orphanReaperStarted = false;
/** Region leader only: browsers is regional. Every 5 minutes. */
export function startBrowserOrphanReaper(isLeader: () => boolean): void {
  if (orphanReaperStarted) return;
  orphanReaperStarted = true;
  setInterval(() => {
    if (!isLeader()) return;
    reapOrphanedBrowsers().catch((e: any) => console.warn(`[browsers] orphan reaper failed: ${e?.message ?? e}`));
    retryLostReleases().catch((e: any) => console.warn(`[browsers] lost-release retries failed: ${e?.message ?? e}`));
    reapStrandedStarts()
      .catch((e: any) => console.warn(`[browsers] stranded-start reaper failed: ${e?.message ?? e}`))
      .then(() => retryStrandedCleanups())
      .catch((e: any) => console.warn(`[browsers] cleanup retries failed: ${e?.message ?? e}`));
  }, 5 * 60_000).unref?.();
}
