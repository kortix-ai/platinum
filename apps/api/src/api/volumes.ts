// /v1/volumes and /v1/sandboxes/{id}/volumes — Volumes v1 (contract section 4).
//
// A volume is a chain of commits in object storage. Nothing here touches file
// bytes except by streaming them to or from the volume's gateway host; sandbox
// mounts are host commands. Every route is behind volumeGate: without object
// storage the whole surface answers 503; for an org opted out it answers 404.

import { Hono } from 'hono';
import { storedBytesCache } from '../vol/limitsStoredCache';
import { and, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { withRetry } from '../db/retry';
import { isTransientDbConnectionError } from '../dbErrors';
import { apiKeys, hostCommands, hosts, sandboxes, volumeCommits, volumes, volumeMounts } from '../db/schema';
import type { AuthCtx } from '../auth';
import { err } from '../apiError';
import { drainBeforeRefusal } from '../drainBody';
import { JsonBodyTooLargeError, readBytesCapped } from '../jsonBodyCap';
import { audit, sourceOf as clientOf } from '../audit';
import { browserSandboxSealed, pooledBrowserSandbox, sealedRefusal, sealedRouteFor } from '../browsers/sealedSandbox';
import { creditGateBlockReason } from '../billingGate';
import { suspendedResponse } from '../orgSuspension';
import { captureMessage, observabilityEnabled } from '../observability';
import { cfgBool, volLimits, volumesAvailable, orgVolumesEnabled, VOLUMES_UNAVAILABLE_MESSAGE, volStoredBytesFactor, rootVolumeEnabled } from '../config';
import { enqueueHostCommand, enqueueHostCommandUnless, hostCommandInsert } from '../hostCommandPolicy';
import { inOrder, pipelinedTransaction } from '../db/pipeline';
import { wakeHost } from '../commandWake';
import { createPhaseClock, type PhaseClock } from '../createPhaseClock';
import { orgScope, waitForCommand } from './_helpers';
import { runtimeRefusal } from '../runtimeGate';
import { suspendServerIdleTimeout } from '../responseStream';
import { COMMIT_ID_RE, TAG_NAME_RULE, VolPathError, apiPath, normalizeSubdir, normalizeVolPath, validTagName, volumeNameProblem, newMountId, validateGuestMountPath, volumeMountPathsOverlap } from '../vol/paths';
import { withVolumeWriteSlot } from '../vol/writeSlots';
import { detachOf, guardedMountUpdate } from '../vol/volumeMountState';
import { takeVolumeFileToken } from '../vol/fileRate';
import { VolConflict, commitById, refOf, type CommitRecord, type VolumeRecord } from '../vol/commits';
import { GatewayError } from '../vol/gateway';
import {
  assertCountQuota, createVolume, deleteTag, deleteVolume, forkVolume, history, listLegacyVolumes, listTags, listVolumes, liveMountCounts, putTag,
  updateVolume, resolveRef, resolveVolume, restorableCommit, restoreVolume, serializeCommit, serializeTag, serializeVolume, splitOverwritten, tagsFor, volumeFormat,
  type Author,
} from '../vol/service';
import { claimCommitObjects } from '../vol/gc';
import { templateVolumeSupport, type MountRow } from '../vol/mounts';
import { parseShare, parseShareFallback, requestedShare, shareColumns, type ShareMode } from '../vol/nodeShare';
import { hostVolV } from '../vol/fastack';
import {
  awaitMerge, BLOCK_CODECS, cancelUpload, commitUpload, diffCommits, listFiles, listUploads, mutateFiles, removeFiles, removeIfVersion, normalizePlan, planUpload, putUploadBlock, readFile, refForRead, statFile, writeFile,
  type CommitResultApi,
} from '../vol/files';
import { contentResponse } from '../vol/files';
import {
  MAX_MOUNTS_PER_SANDBOX, privateMountRefusal, runsPrivate, ensureSubimage, findSandboxMount, hostMountsWith, hostServesSharedfs, hostVolFacts, landedMountOf, mountsWithNames, prepareMounts, prepareMountSet,
  mayWriteVolumes, mountRef, mountScopeAllowed, volMountPayload, volumeDurabilityEffective, heldRowValues, holdFor, isHeld, mountedImages, mountedImagesChecks, WRITTEN_AT, type HeldMount, type MountSpec, type PreparedMount,
} from '../vol/mounts';
import { withHoldCode } from '../vol/mountHolds';
import { headKey, mountKey, waitUntil } from '../vol/events';
import { HANDOFF_MAX_WAIT_MS, containingSeq, waitApplied } from '../vol/handoff';
import { envInt, rateCheck } from '../rateLimit';
import {
  assertNoSharedAttribution, assertNotLostFound, attributionFromBody, attributionFromQuery, baseIdField, boolField, cappedText, isLostFound, jsonObjectBody, parseModeParam, parseModeValue, parseMtimeValue,
  pinCursor, pinDiffCursor, unpinCursor, unpinDiffCursor, usableRange, type Attribution,
} from '../vol/validate';
import { throwIfElsewhere, volumeElsewhere } from '../vol/directory';
import { volumeHealth } from '../vol/health';
import { BLOCK_MAX_BYTES, SINGLE_PUT_MAX_BYTES, limitRefusal, subPathMaxBytes, volumeLimitsOf, volumeSizeCap } from '../vol/limits';
import { assertFolderFits, assertPlanFits, assertTreeFits, holdPlan, measureFolder, releasePlan } from '../vol/folderUsage';
import { readVolumeView } from '../vol/volumeView';
import { countOut, orgTransfer, volumeTransfer, withTransfer } from '../vol/transfer';
import { UPLOAD_LEASE_MS, UPLOAD_MAX_BLOCKS, UPLOAD_MAX_FILES } from '../vol/files';
import { orgStoredBytes, assertNameFree, createSharedfsVolume, cacheVolumeCount } from '../vol/service';
import { finishRedaction, parseRedactBody, redactionById, serializeRedaction, startRedaction, type RedactionRow } from '../vol/redact';
import { canonical, openMatches, parseRetention } from '../vol/retention';
import { sharedfsWriterChecks, GUEST_LACKS_SHARE, GUEST_LACKS_SHARE_MSG, guestCanShare, hostSharedfsV, isSharedfs, createFsType, sharedfsAttachPayload, sharedfsServed, SHAREDFS_SHARE_COLUMNS, SHARE_ATTACH_OP, SHARE_DETACH_OP } from '../vol/sharedfs';
import { regionalCreate } from '../regionalCreate';
import { defaultVolumeRegionFor, followsPlacement, placementCallerOf } from '../vol/defaultRegion';
import { apiOriginForRegion } from '../regions';
import { forwardCreateToRegion, servedHere } from '../crossRegionProxy';
import { sfsFiles, sfsEntryOut, pinSfsCursor, unpinSfsCursor, sfsRange, sharedfsUsage, sfsMeter, STAMP_RE } from '../vol/sharedfsFiles';
import { versionSharedfsWrite } from '../vol/sharedfsCheckpoint';
import { blockRef, sfsCommitNow, sfsCommitOf, sfsHeadCommit, sfsDeleteTag, sfsFork, sfsHistoryPage, sfsListTags, sfsPutTag, sfsResolve, sfsRestore } from '../vol/sharedfsHistory';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { volumeFileRate } from '../vol/fileRate';
import { SourceError } from '../vol/source/providers';
import {
  DIRECTIONS, cancelRun, connectSource, disconnectSource, enqueueRun, listRuns, normalizeSourceInput, serializeRun, sourceOf, sourceView, sourceViews, testSource, type Direction,
} from '../vol/source/service';
import { openSourceKeys } from '../vol/source/keys';
import { VOLUME_S3_PATH, forgetCorsLookups, volumeS3Credential } from './volumeS3';
import { mappedName } from '../vol/s3MappedKeys';
import { S3ConfigError, parseS3Config, type S3Config } from '../vol/s3Config';
import { SCOPED_TTL_DEFAULT_S, SCOPED_TTL_MAX_S, mintVolumeS3Credential, validReadOnlyKeys } from '../vol/s3Credentials';
import { forgetVolumeObjects } from '../vol/s3Objects';
import { scopeAllows } from '../scopes';
import { scopedVolumeIds } from '../volumeScope';
import { internalAuth, internalRemovals, internalVolume } from '../internalRequest';
import { DEPRECATED_VOLUME_OPERATIONS, noteDeprecatedVolumeCall, operationKey } from '../vol/publicApi';
import { publicApiUrl } from '../publicUrl';


/**
 * used_stored_bytes for GET /v1/volumes/limits, per org, for two minutes, and
 * one query for every caller asking at once. orgStoredBytes sums the uploaded
 * bytes of every commit since each volume's last sweep, so it costs as much as
 * the org has committed since: prod 2026-11-01, 365 volumes x ~72 commits each
 * = 11,638 buffer reads, 7.4 s, p50 8.7 s at 23:00 (30 s timeouts, 503) for one
 * org polling every ~30 s, 1,201 s of DB time in that hour. The number is a
 * display figure between sweeps (the bill's own cap); the budget a write must
 * fit is still checked live in assertStoredBudget.
 *
 * A miss answers from the org's growth snapshot (vol/service.ts
 * orgStoredBound): prod 2026-11-04, Kortix polled every 2-4 minutes, so nearly
 * every call missed the two minutes and paid the 2,326-volume read (1-9 s).
 */
// A failed read (statement timeout) serves the org's last good figure and is not re-run for
// LIMITS_FAIL_BACKOFF_MS (vol/limitsStoredCache.ts): prod 2026-11-13 22:26 and 22:29, Kortix's exact read ran
// 35 s and 503'd the whole /limits answer on every poll.
const orgStoredBytesForLimits = storedBytesCache((orgId) => orgStoredBytes(orgId, undefined, { bounded: true }));

// inProcessCaller: set by a caller that sends a request through volumesRoute in process with no credential of its
// own (agents/provisioner.ts volumeCall), so nothing here forwards it to another region (vol/defaultRegion.ts).
type Env = { Variables: { auth: AuthCtx; inProcessCaller?: boolean } };

const BUFFERED_WRITE_MAX_BYTES = 4 * 1024 * 1024;
/** Upload plans in progress per org on one gateway (volgw upload.go maxUploadsPerOrg). */
const UPLOADS_PER_ORG = 4;
const MOUNT_WAIT_MS = 30_000;
/**
 * How long a mount commit (wait: true) or pull without `Prefer: respond-async` holds the
 * request for one still running. The edge answers a request whose
 * headers take longer than 90 s with an HTML 504 (infra/caddy/Caddyfile,
 * response_header_timeout), so this stays under it with room to answer, as
 * the SDK's MAX_EXEC_TIMEOUT_MS (85 s) does. Past 60 s the server's idle
 * timeout (limits.ts) would close the connection, so it is lifted to
 * COMMIT_HOLD_IDLE_S for the wait. Past the hold: the retryable 503 with the
 * command id. A save longer than that is polled: `Prefer: respond-async`.
 */
const COMMIT_HOLD_MS = 75_000;
/**
 * How long past its command wait a mount commit still waits for a queued
 * commit's merge; one not merged by then answers 'queued' with its id.
 */
const COMMIT_MERGE_GRACE_MS = 5_000;
/** The longest a queued commit's merge is waited on. */
const MERGE_WAIT_MS = 30_000;
const COMMIT_HOLD_IDLE_S = 85;
/**
 * A detach answers 202 with its command id after this; its final commit
 * keeps running on the host. The server closes a connection that has
 * written nothing for SERVER_IDLE_TIMEOUT_S (60 s, limits.ts), which the
 * edge answers as a 502: waiting 60 s turned the designed 202
 * into exactly that. This plus the merge wait (hostCommitToApi, 30 s at
 * most, normally none) stays under it.
 */
const DETACH_WAIT_MS = 20_000;
/**
 * A mount commit's or pull's wait for a client that asked for `Prefer: respond-async`:
 * a commit still running after it answers 202 with its command id, and the
 * client polls (POST again with `command_id`). Under the server's idle
 * timeout for the same reason as DETACH_WAIT_MS. A client that did not ask
 * waits COMMIT_HOLD_MS, then gets the retryable 503.
 */
const COMMIT_ASYNC_WAIT_MS = 20_000;
/** Sandbox states whose mounts the host has already closed and parked (or never opened). */
const SETTLED_STOPPED_STATES = new Set(['stopped', 'paused', 'archived', 'failed-start']);

/**
 * The commit author: always the authenticated caller. `said` (on_behalf_of
 * and message from the request) rides beside it and never changes kind or id.
 */
export const authorOf = (auth: AuthCtx, said?: Attribution): Author => ({
  ...(auth.apiKeyId
    ? { kind: 'api_key' as const, id: auth.apiKeyId, userId: auth.userId ?? null }
    : { kind: 'user' as const, id: auth.userId ?? null, userId: auth.userId ?? null }),
  ...(said ? { onBehalfOf: said.onBehalfOf, message: said.message } : {}),
});

// Two fixed slots, independent of tenant, path or error text. These handled
// 500s never reach apiOnError; report without forwarding upstream secrets.
const lastFailureEvidence = new Map<string, { at: number; suppressed: number }>();
function recordFailureEvidence(e: VolConflict | GatewayError): void {
  if (e.status !== 500 || !cfgBool('flags.volume_failure_evidence') || !observabilityEnabled()) return;
  try {
    const source = e instanceof GatewayError ? 'gateway' : 'control_plane';
    const now = Date.now();
    const prev = lastFailureEvidence.get(source);
    if (prev && now - prev.at < 60_000) { prev.suppressed++; return; }
    lastFailureEvidence.set(source, { at: now, suppressed: 0 });
    captureMessage('handled volume server failure', 'error', { alertKey: 'vol_handled_failure', source, suppressed: prev?.suppressed ?? 0 });
  } catch { /* diagnostics must not change the original response */ }
}

/** Map every error this surface can raise onto the {error, code, ...extra} envelope. */
export function fail(c: any, e: unknown) {
  if (e instanceof VolConflict || e instanceof GatewayError) {
    recordFailureEvidence(e);
    // The gateway names its own wait (retryAfterSeconds) on a full or
    // per-org-capped upload table; the CP's own refusals use retry_after.
    const x = (e.extra ?? {}) as Record<string, unknown>;
    const wait = Number(x.retry_after ?? x.retryAfterSeconds);
    if (e.code === 'commit_failed') c.header('Retry-After', '2');
    else if (e.status === 503 || (e.status === 429 && wait > 0)) c.header('Retry-After', String(wait > 0 ? Math.ceil(wait) : 2));
    return err(c, e.status, e.code, e.message, e.extra);
  }
  if (e instanceof VolPathError) return err(c, 400, 'bad_request', e.message);
  if (e instanceof SourceError) return err(c, e.status, e.code, e.message, e.extra);
  throw e;
}

// Connecting a bucket and testing one each make requests to an endpoint the
// caller names: a per-org budget so neither becomes a scanner or a hammer.
const SOURCE_PROBE_RATE_PER_S = 0.2;
const SOURCE_PROBE_BURST = 10;
function sourceProbeLimited(c: any): Response | null {
  const r = rateCheck(`vol-source-probe:${c.get('auth').orgId}`, SOURCE_PROBE_RATE_PER_S, SOURCE_PROBE_BURST);
  if (r.ok) return null;
  c.header('Retry-After', String(r.retryAfterS));
  return err(c, 429, 'rate_limited', `connecting or testing a bucket is limited; retry after ${r.retryAfterS} s`, { retry_after: r.retryAfterS });
}

/** What an audit row says about a source: where it is, never its keys. */
const sourceAudit = (s: { provider: string; bucket: string; prefix: string; endpoint: string }) =>
  ({ provider: s.provider, bucket: s.bucket, prefix: s.prefix, endpoint_host: new URL(s.endpoint).host });

const actorId = (auth: AuthCtx) => (auth.apiKeyId ? `api_key:${auth.apiKeyId}` : auth.userId ? `user:${auth.userId}` : null);

function wrap(h: (c: any) => Promise<Response>) {
  return async (c: any) => { try { return await h(c); } catch (e) { return fail(c, e); } };
}

/**
 * The sandbox create path's prepaid-credit gate (billingGate.ts), asked by
 * every request that adds stored bytes: creating or forking a volume, and
 * writing, uploading or copying into one. Stored bytes bill by the hour like
 * a running box, so an empty wallet in a live-billing org starts no more of
 * them. Reads, deletes, moves, restores and commits from running sandboxes
 * stay open: an org that ran out can still get its data out and shrink its
 * bill, and a sandbox's own lifecycle never waits on this.
 */
export async function volumeSpendGate(c: any): Promise<Response | null> {
  const auth = c.get('auth') as AuthCtx;
  if (auth.role === 'admin') return null;
  const reason = await creditGateBlockReason(auth.orgId);
  if (reason === 'org_deleted') return err(c, 410, 'organization_deleted', 'this organization has been deleted');
  if (reason === 'org_suspended') return suspendedResponse(c, auth.orgId);
  if (reason === 'insufficient_credits') return err(c, 402, 'insufficient_credits', 'insufficient credits — add credits to create or write to volumes');
  return null;
}

async function loadVolume(c: any) {
  const auth = c.get('auth') as AuthCtx;
  // The volume S3 API sends the record it just read with its request
  // (internalRequest.ts): a copy, as a block write refreshes its record in place.
  const given = internalVolume(c.req.raw, auth.orgId, c.req.param('v'));
  if (given) return { ...given };
  const vol = await resolveVolume(auth.orgId, c.req.param('v'));
  if (!vol) {
    await throwIfElsewhere(auth.orgId, c.req.param('v'));
    throw new VolConflict(404, 'volume_not_found', 'volume not found');
  }
  return vol;
}

/** "<iso time>~<commit id>" (GET /:v/conflicts), null for none, undefined when malformed. */
function parseConflictCursor(raw: string | undefined): { at: string; id: string } | null | undefined {
  if (!raw) return null;
  const i = raw.lastIndexOf('~');
  const at = raw.slice(0, i), id = raw.slice(i + 1);
  // Microseconds, as the cursor carries them: a Date would cut them to ms
  // and the page's last commit would come back on the next one.
  if (i <= 0 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(at) || !COMMIT_ID_RE.test(id)) return undefined;
  return { at, id };
}

const clampInt = (raw: string | undefined, dflt: number, min: number, max: number) => {
  const n = raw === undefined ? dflt : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : dflt;
};
const boolQ = (raw: string | undefined, dflt = false) => (raw === undefined ? dflt : raw === 'true' || raw === '1');

function toCommitResult(r: Partial<CommitResultApi> & Record<string, unknown>): CommitResultApi {
  return {
    commit_id: String(r.commit_id), outcome: r.outcome ?? 'fast', head_commit_id: String(r.head_commit_id),
    overwritten: r.overwritten ?? [], skipped: r.skipped ?? [], overwritten_count: r.overwritten_count ?? 0, duration_ms: r.duration_ms ?? 0,
  };
}
const withoutExtra = ({ extra: _extra, ...rest }: CommitResultApi & { extra?: unknown }) => rest;

/**
 * CLAIMS OF EXPIRED COMMITS. A claim (vol/gc.ts claimCommitObjects) is a HEAD
 * on every object the commit reaches, 32 at a time, plus a copy of each one
 * older than a day or already in trash, and nothing bounded it: concurrent
 * restores, tags or forks of one expired commit each ran the whole claim, and
 * a loop over restore re-ran it on every call.
 *   - At most CLAIMS_IN_FLIGHT_PER_ORG run at once per org on this server
 *     (in-memory, like handoffWaitsInFlight); past it, 429 with Retry-After.
 *   - A restore or tag onto an expired commit takes a token from a per-volume
 *     bucket (EXPIRED_CLAIM_PACE, non-admin). A commit still in retention
 *     needs no claim and takes nothing.
 */
const CLAIMS_IN_FLIGHT_PER_ORG = 1;
const CLAIM_BUSY_RETRY_S = 2;
export const EXPIRED_CLAIM_PACE = Object.freeze({ ratePerS: 1 / 6, burst: 10 });
const claimsInFlight = new Map<string, number>();

/**
 * A commit a restore, fork or tag may build on: a sub_path side commit means
 * its merge commit (restorableCommit), and an expired, not yet purged commit
 * has every object it reaches claimed back from the sweep first
 * (claimCommitObjects), or the new head would point at blocks the trash pass
 * is about to delete.
 */
async function pinnable(vol: VolumeRecord, found: CommitRecord, opts: { auth: AuthCtx; paced: boolean }): Promise<CommitRecord> {
  const c = await restorableCommit(vol, found);
  if (!c.expiredAt) return c;
  const org = vol.orgId;
  const busy = claimsInFlight.get(org) ?? 0;
  if (busy >= CLAIMS_IN_FLIGHT_PER_ORG) {
    throw new VolConflict(429, 'rate_limited',
      `this organization already has a claim of an expired commit in flight on this server; retry when it finishes`,
      { retry_after: CLAIM_BUSY_RETRY_S });
  }
  if (opts.paced && opts.auth.role !== 'admin') {
    const d = rateCheck(`vol-claim:${vol.id}`, EXPIRED_CLAIM_PACE.ratePerS, EXPIRED_CLAIM_PACE.burst);
    if (!d.ok) {
      throw new VolConflict(429, 'rate_limited',
        `too many restores or tags onto expired commits of volume ${vol.name}; retry shortly`, { retry_after: d.retryAfterS });
    }
  }
  claimsInFlight.set(org, busy + 1);
  try {
    await claimCommitObjects(vol, c);
  } finally {
    const n = (claimsInFlight.get(org) ?? 1) - 1;
    if (n > 0) claimsInFlight.set(org, n); else claimsInFlight.delete(org);
  }
  return c;
}

/** An optional ref (`head`, a commit id or a tag) from a JSON body. */
function refField(v: unknown, name: string, dflt: string | undefined): string | undefined {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'string' || !v) throw new VolConflict(400, 'bad_request', `${name} must be a commit id, a tag or head`);
  return v;
}

/** How long POST /redactions waits for the host before it answers 202. */
const REDACT_WAIT_MS = 600_000;

/** A redaction record as the answer: 202 while it runs, its refusal's status when it failed, else 200. */
function redactionAnswer(c: any, rec: RedactionRow) {
  const body = serializeRedaction(rec);
  if (rec.state === 'running' || rec.state === 'cleaning') return c.json(body, 202);
  const e = rec.error as { code?: string; status?: number; message?: string } | null;
  if (rec.state === 'failed' && e) {
    const { code, status, message, ...extra } = e;
    // A host refusal carries no status: a filesystem feature it does not read
    // and a scan past the host's cap are a 422, the rest a 502.
    const refused = code === 'ext4_feature_unsupported' || code === 'redaction_too_large';
    return err(c, status ?? (refused ? 422 : 502), code ?? 'redaction_failed', message ?? 'the redaction failed', { ...extra, redaction: body });
  }
  return c.json(body, 200);
}

/** Resolve a ref or answer 404 commit_not_found naming it and the volume. */
async function resolveOr404(vol: VolumeRecord, ref: string | undefined): Promise<CommitRecord> {
  const found = await resolveRef(vol, ref);
  if (!found) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(ref ?? 'head')}`, { ref: ref ?? 'head' });
  return found;
}

/**
 * `after` on a folder listing: start after this name (the folder's children
 * come in name order, by bytes), as a cursor would. One name, no '/'.
 */
function afterName(raw: string | undefined, recursive: boolean): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (recursive) throw new VolConflict(400, 'bad_request', 'after lists one folder; it does not combine with recursive');
  if (raw.includes('/') || raw.includes('\0') || Buffer.byteLength(raw) > 255) throw new VolConflict(400, 'bad_request', 'after must be one file or folder name');
  return raw;
}

/** A files-API path under /lost+found reads as missing: the directory is the filesystem's, not the volume's. */
function hideLostFound(rel: string): void {
  if (isLostFound(rel)) throw new VolConflict(404, 'path_not_found', 'path not found', { path: `/${rel}` });
}

/**
 * src and dst of a copy or move. A dst ending in `/` (or the root) names a
 * directory to put src into, as cp and mv read it; the gateway also puts src
 * into a dst that already is a directory.
 */
function copyTarget(b: Record<string, any>): { src: string; dst: string; into: boolean } {
  const src = normalizeVolPath(b.src);
  const dst = normalizeVolPath(b.dst);
  assertNotLostFound(src);
  assertNotLostFound(dst);
  return { src, dst, into: dst === '' || (typeof b.dst === 'string' && b.dst.endsWith('/')) };
}

/** The size of the regular file at `path` on the head, 0 when there is none: what an overwrite frees. */
async function replacedSize(vol: VolumeRecord, path: string): Promise<number> {
  const head = vol.headCommitId ? await commitById(vol.headCommitId) : null;
  if (!head) return 0;
  return statFile(vol, head, path).then((st) => (st.type === 'file' ? st.size : 0), () => 0);
}

/**
 * What a copy or move of `src` adds: the file's size, or the folder's
 * (summed as a sub_path mount counts it). Asked only when the destination
 * lies in a mounted folder.
 */
async function sizeAtHead(vol: VolumeRecord, src: string): Promise<number> {
  const head = vol.headCommitId ? await commitById(vol.headCommitId) : null;
  if (!head) return 0;
  return (await measureFolder(vol, head, src, subPathMaxBytes(vol))).bytes;
}

/** The final path of a copy or move: into a directory keeps src's own name. */
const finalDst = (t: { src: string; dst: string; into: boolean }) =>
  t.into ? [t.dst, t.src.split('/').pop()!].filter(Boolean).join('/') : t.dst;

/** The volume's head as it stands now (commit and pull answers must never report one older than what they did). */
async function currentHead(volumeId: string): Promise<string | null> {
  const [row] = await db.select({ h: volumes.headCommitId }).from(volumes).where(eq(volumes.id, volumeId)).limit(1);
  return row?.h ?? null;
}

// ── /v1/volumes ────────────────────────────────────────────────────────────

// The live per-org lever on the file API (vol/fileRate.ts), before any database work.
const fileRateGate = async (c: any, next: () => Promise<void>) => {
  const t = takeVolumeFileToken(c.get('auth').orgId);
  if (!t.ok) {
    c.header('Retry-After', String(t.retryAfterS));
    return err(c, 429, 'rate_limited', `volume file requests for this organization are limited to ${t.rate} per second; retry after ${t.retryAfterS} s`, { retry_after: t.retryAfterS });
  }
  return next();
};

/**
 * In front of every volume route: no object storage is 503 naming PT_S3_*, an
 * org switched off (orgVolumesEnabled) is 404 as if the routes did not exist.
 */
async function volumeGate(c: any, next: () => Promise<void>) {
  const auth = c.get('auth');
  if (!auth) return err(c, 404, 'not_found', 'no such route');
  if (!volumesAvailable()) return err(c, 503, 'unavailable', VOLUMES_UNAVAILABLE_MESSAGE);
  if (!orgVolumesEnabled(auth.orgId)) return err(c, 404, 'not_found', 'no such route');
  return next();
}

// An operation that left the public reference (vol/publicApi.ts) answers as
// it always did, says so in a Deprecation header with what replaces it, and is
// counted. A call the server sends itself (the volume S3 API) is not counted.
const markDeprecated = async (c: any, next: () => Promise<void>) => {
  await next();
  const op = operationKey(c.req.method === 'HEAD' ? 'GET' : c.req.method, c.req.routePath);
  const use = DEPRECATED_VOLUME_OPERATIONS[op];
  if (!use || internalAuth(c.req.raw)) return;
  try {
    c.res.headers.set('Deprecation', 'true');
    if (!use.startsWith('none')) c.res.headers.set('X-Pt-Replaced-By', use);
  } catch { /* a proxied answer's headers can be immutable: the count still runs */ }
  const auth = c.get('auth') as AuthCtx | undefined;
  if (auth?.orgId) noteDeprecatedVolumeCall(op, auth.orgId, clientOf(auth, c.req.raw.headers) ?? null);
};

/** The `include` values a read asks for (`include=a,b` or repeated), or a 400 naming the ones it takes. */
function includes(c: any, allowed: readonly string[]): Set<string> {
  const asked = ((c.req.queries('include') ?? []) as string[]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
  const bad = asked.filter((s) => !allowed.includes(s));
  if (bad.length) throw new VolConflict(400, 'bad_request', `include takes ${allowed.join(', ')}; not ${bad.join(', ')}`);
  return new Set(asked);
}

/** The organization's volume quotas and what it uses of them (GET /v1/volumes?include=limits, and the earlier GET /limits). */
async function orgVolumeLimits(auth: AuthCtx) {
  const l = volLimits(auth.orgId);
  // Root disks of sandboxes (vol/rootVolume.ts) are counted apart: they are
  // not held against max_volumes.
  // Volume cache entries' own volumes are not held against max_volumes either (cacheVolumeCount).
  const [{ n, roots }] = await db.execute(sql`
    SELECT (count(*) FILTER (WHERE mount_path IS DISTINCT FROM '/'))::int - ${cacheVolumeCount(auth.orgId)} AS n, count(*) FILTER (WHERE mount_path = '/')::int AS roots
      FROM volumes WHERE org_id = ${auth.orgId} AND driver = 'vold' AND deleted_at IS NULL
  `) as any[];
  const gib = 1024 ** 3;
  const rate = volumeFileRate(auth.orgId);
  // null = unlimited (max_volumes, max_stored_bytes, rates and caps that are off).
  return {
    max_volumes: l.volMaxCount, max_bytes_per_volume: l.volMaxGiB * gib, commits_per_minute: l.volCommitsPerMinute,
    max_stored_bytes: l.volMaxStoredGiB === null ? null : l.volMaxStoredGiB * gib,
    used_stored_bytes: await orgStoredBytesForLimits(auth.orgId),
    max_mounts_per_sandbox: l.volMaxMountsPerSandbox, max_total_mounts_per_sandbox: MAX_MOUNTS_PER_SANDBOX,
    // Always false: a share "node" request on a block volume runs private
    // and counts toward max_mounts_per_sandbox. Kept for older clients.
    node_share: false,
    // The folder-mount cap (sub_path), the same number twice: subdir_max_bytes is its older name.
    subdir_max_bytes: l.volSubPathMaxBytes, sub_path_max_bytes: l.volSubPathMaxBytes,
    max_file_bytes: l.volMaxGiB * gib,
    single_put_max_bytes: SINGLE_PUT_MAX_BYTES,
    max_request_body_bytes: MAX_REQUEST_BODY_BYTES,
    upload: {
      max_files: UPLOAD_MAX_FILES, max_blocks: UPLOAD_MAX_BLOCKS, block_bytes: BLOCK_MAX_BYTES,
      max_in_progress: UPLOADS_PER_ORG, lease_seconds: Math.round(UPLOAD_LEASE_MS / 1000),
    },
    file_requests_per_second: rate > 0 ? rate : null,
    transfer: orgTransfer(auth.orgId),
    used_volumes: Number(n),
    ...(rootVolumeEnabled(auth.orgId) ? { root_volumes: Number(roots) } : {}),
  };
}

/**
 * The volume of this name, made when there is none: 200 with the existing
 * volume, 201 when created. POST /v1/volumes with if_exists "open" and the
 * earlier PUT /v1/volumes/{name} both answer through it.
 */
async function openVolume(c: any, name: string, body: Record<string, any>): Promise<Response> {
  const auth = c.get('auth');
  // The sync_mode in the body or the query is accepted and ignored: a new
  // volume gets vol/service.ts SYNC_MODE, and an existing one is opened in
  // whatever mode it has (a volume made before keeps 'git' until the
  // converter moves it), never a 409.
  const asked = body.sync_mode ?? c.req.query('sync_mode');
  // The volume's own history retention, for a create; null or absent opens
  // whatever exists. One that names a retention gets a volume with that
  // retention or a 409: an open never changes it. The
  // compare is vol/retention.ts openMatches: the mode, a window's numbers,
  // and max_stored_bytes only when the open names it.
  const retention = parseRetention(body.retention) ?? null;
  const mismatch = (v: VolumeRecord) => {
    // A shared volume takes no setting at all (create and PATCH answer the same).
    if (retention && isSharedfs(v)) {
      return new VolConflict(400, 'bad_request', 'retention applies to Disks only: a Drive keeps its history on the default policy');
    }
    if (retention && !openMatches(retention, v.retention)) {
      return new VolConflict(409, 'retention_mismatch', `volume ${v.name} exists with retention ${JSON.stringify(canonical(v.retention))}, not ${JSON.stringify(canonical(retention))}; change it with PATCH, or open it without retention`,
        { retention: canonical(v.retention), requested: canonical(retention), volume_id: v.id });
    }
    return null;
  };
  const existing = await resolveVolume(auth.orgId, name);
  if (existing) {
    const m = mismatch(existing);
    if (m) throw m;
    await audit(c, 'volume.open', { resourceType: 'volume', resourceId: existing.id });
    const counts = await liveMountCounts([existing.id]);
    return c.json(serializeVolume(existing, counts.get(existing.id) ?? 0), 200);
  }
  // The name is taken in another region: opening it here would create a
  // second, empty volume of the same name that the caller never asked for.
  // With volumes following placement (flags.volumes_follow_placement) that
  // region opens it, so an open that created a volume where the org's
  // sandboxes land opens the same volume the next time; else 409.
  const placed = followsPlacement(placementCallerOf(c));
  if (placed) {
    const e = await volumeElsewhere(auth.orgId, name);
    if (e) return forwardCreateToRegion(c, apiOriginForRegion(e.region), e.region);
  } else {
    await throwIfElsewhere(auth.orgId, name);
  }
  const blocked = await volumeSpendGate(c);
  if (blocked) return blocked;
  // The create half, with volumes following placement: made where the org's
  // region-less sandboxes land, as a POST that names no region is.
  if (placed) {
    const home = await defaultVolumeRegionFor(c);
    if (home) {
      const regional = await regionalCreate(c, home);
      if (regional) return regional;
    }
  }
  // The type as a POST create picks it (vol/sharedfs.ts createFsType), except
  // that an open naming sync_mode "drive" (the default every open of a drive
  // sends) is an untyped open, so it gets a shared volume; "git" still asks
  // for a block volume (the mode itself is ignored: the volume is drive).
  const fsType = await createFsType({ type: body.type, ...(asked === 'git' ? { sync_mode: 'git' } : {}), retention }, () => sharedfsServed(db));
  if (typeof fsType !== 'string' && 'problem' in fsType) return err(c, 400, 'bad_request', fsType.problem);
  if (typeof fsType !== 'string') {
    return err(c, 503, 'sharedfs_unavailable', 'no host serves Drives right now; retry, or pass "type": "block" for a Disk',
      { retryable: true, retry_after: 30 });
  }
  try {
    const vol = await createVolume(auth.orgId, { name, fsType, author: authorOf(auth), retention });
    await audit(c, 'volume.create', { resourceType: 'volume', resourceId: vol.id, metadata: { name: vol.name, via: 'open', type: fsType, ...(retention ? { retention } : {}) } });
    return c.json(serializeVolume(vol), 201);
  } catch (e) {
    // Lost a create race to another open of the same name: that one is ours too.
    if (e instanceof VolConflict && e.code === 'volume_exists') {
      const again = await resolveVolume(auth.orgId, name);
      if (again) {
        const m = mismatch(again);
        if (m) throw m;
        await audit(c, 'volume.open', { resourceType: 'volume', resourceId: again.id });
        return c.json(serializeVolume(again), 200);
      }
    }
    throw e;
  }
}

/** Set the sections of a volume's S3 settings that `body` names, null removing one: PATCH /v1/volumes/{v} with s3_config and the earlier PATCH /s3-config. */
async function patchS3Config(c: any, vol: VolumeRecord, body: Record<string, any>): Promise<S3Config | null> {
  const parsed = parseS3ConfigOr400(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null)));
  // One statement: a concurrent PATCH of another section (PutBucketCors
  // beside PutBucketLifecycleConfiguration) keeps its own.
  const set: Record<string, unknown> = {};
  const drop: string[] = [];
  for (const k of ['cors', 'lifecycle', 'upload', 'public_read', 'mapped_keys'] as const) {
    if (!(k in body)) continue;
    if (parsed?.[k] !== undefined) set[k] = parsed[k]; else drop.push(k);
  }
  await checkMappingSlots(vol, parsed?.mapped_keys);
  const [row] = await db.update(volumes).set({
    s3Config: sql`nullif((coalesce(${volumes.s3Config}, '{}'::jsonb) - ${`{${drop.join(",")}}`}::text[]) || ${JSON.stringify(set)}::jsonb, '{}'::jsonb)`,
  }).where(and(eq(volumes.id, vol.id), 'mapped_keys' in body ? retainMappings(parsed) : undefined))
    .returning({ s3Config: volumes.s3Config });
  if (!row) throw mappingConflict();
  const cfg = (row?.s3Config ?? null) as S3Config | null;
  forgetCorsLookups();
  await audit(c, 'volume.s3_config', { resourceType: 'volume', resourceId: vol.id, metadata: { s3_config: cfg?.mapped_keys ? { ...cfg, mapped_keys: cfg.mapped_keys.length } : cfg } });
  return cfg;
}

/** What a volume holds now and when it last changed, counted from its files (GET /v1/volumes/{v}?include=usage, the earlier /usage). */
async function usageOf(vol: VolumeRecord) {
  if (isSharedfs(vol)) return sharedfsUsage(vol.id);
  return {
    used_bytes: Number(vol.logicalBytes), file_count: Number(vol.fileCount),
    last_change_at: vol.lastCommitAt ? new Date(vol.lastCommitAt).toISOString() : null, too_large: false,
  };
}

/** The volume's latest conversion and its type now (include=conversion, the earlier GET /convert). */
async function conversionOf(vol: VolumeRecord) {
  // type: the volume's type now ("sharedfs" or "block" once a move flipped it).
  const { readConvertRun, volumeTypeNow } = await import('../vol/convertVolume');
  const [run, type] = await Promise.all([readConvertRun(vol), volumeTypeNow(vol.id)]);
  return { ...(run ?? { volume_id: vol.id, state: 'none' }), type };
}

/** Test the connected bucket's stored keys, which never leave the server (POST /source with dry_run, the earlier /source/test). */
async function testConnectedSource(c: any, vol: VolumeRecord): Promise<Response> {
  const s = await sourceOf(vol.orgId, vol.id);
  if (!s) return err(c, 404, 'source_not_found', 'no bucket is connected to this volume');
  try {
    const r = await testSource({ provider: s.provider as any, endpoint: s.endpoint, region: s.region, bucket: s.bucket, prefix: s.prefix, keys: openSourceKeys(s) });
    await audit(c, 'volume.source.test', { resourceType: 'volume', resourceId: vol.id, metadata: { source_id: s.id, outcome: 'ok' } });
    return c.json(r);
  } catch (e) {
    await audit(c, 'volume.source.test', { resourceType: 'volume', resourceId: vol.id, metadata: { source_id: s.id, outcome: e instanceof SourceError ? e.code : 'error' } });
    throw e;
  }
}

/** A folder's size (its files summed, as a sub_path mount counts it) against the folder-mount cap (files/stat?include=usage, the earlier /files/usage). */
async function folderUsageOf(vol: VolumeRecord, at: CommitRecord, rawPath: string) {
  const path = normalizeVolPath(rawPath);
  hideLostFound(path);
  const u = await measureFolder(vol, at, path);
  const cap = subPathMaxBytes(vol);
  return {
    path: `/${path}`, commit_id: at.id, type: u.kind === 'missing' ? null : u.kind,
    bytes: u.bytes, files: u.files, dirs: u.dirs, complete: u.complete, stopped: u.stopped,
    sub_path_max_bytes: cap,
    // A sub_path mount needs a directory (a missing one starts empty); any size mounts.
    mountable: u.kind !== 'file' && path !== '',
  };
}

export const volumesRoute = new Hono<Env>()
  .use('*', markDeprecated)
  .use('*', volumeGate)
  // One pattern: Hono's `/:v/files/*` also matches `/:v/files`, and a second
  // `.use('/:v/files')` charged every list call twice.
  .use('/:v/files/*', fileRateGate)

  .post('/', wrap(async (c) => {
    const auth = c.get('auth');
    // if_exists "open": the volume of that name, made when there is none (the
    // earlier PUT /v1/volumes/{name}, the same code). "error", the default: a
    // taken name is a 409. Only a body naming if_exists is read before the
    // spend gate, so a create without it answers exactly as before.
    const early = await jsonObjectBody(c.req).catch(() => null);
    if (early && early.if_exists !== undefined) {
      if (early.if_exists !== 'open' && early.if_exists !== 'error') {
        return err(c, 400, 'bad_request', 'if_exists must be "open" or "error"');
      }
      if (early.if_exists === 'open') {
        if (early.temporary === true) return err(c, 400, 'bad_request', 'a temporary volume has no name to open: leave out if_exists');
        const nameProblem = volumeNameProblem(early.name);
        if (nameProblem) return err(c, 400, 'bad_request', nameProblem);
        return openVolume(c, early.name, early);
      }
    }
    // Read beside the spend gate (one round trip, not two); asked only when
    // the create turns out to want a shared volume (createFsType).
    const servedP = sharedfsServed(db);
    servedP.catch(() => {});
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const body = await jsonObjectBody(c.req);
    const temporary = boolField(body.temporary, 'temporary');
    const nameProblem = temporary ? null : volumeNameProblem(body?.name);
    if (nameProblem) return err(c, 400, 'bad_request', nameProblem);
    // sync_mode is accepted and ignored: a new block volume gets
    // vol/service.ts SYNC_MODE. Naming it still asks for a block volume when
    // no type is given (vol/sharedfs.ts parseFsType).
    // The volume's own history retention (vol/retention.ts): a 400 names the
    // rule. Naming it asks for a block volume, as sync_mode does.
    const retention = parseRetention(body.retention) ?? null;
    // A region other than this control plane's: the create runs on that
    // region's control plane (as a sandbox create does), so the volume lives
    // where its hosts are. Absent: this region, or, with volumes following
    // placement (flags.volumes_follow_placement), the region where the org's
    // region-less sandboxes land (vol/defaultRegion.ts). A temporary volume
    // stays here: it is never in the volume directory, so its later calls
    // (the heartbeat that keeps it) could not find it in another region.
    if (body.region !== undefined && body.region !== null && body.region !== '') {
      if (typeof body.region !== 'string') return err(c, 400, 'bad_request', 'region must be a string');
      const regional = await regionalCreate(c, body.region);
      if (regional) return regional;
    } else if (!temporary) {
      const home = await defaultVolumeRegionFor(c);
      if (home && !servedHere(home)) {
        // A name is the org's in every region: a create sent elsewhere would
        // otherwise make a second volume of a name taken here, or in a third
        // region, since that region checks only its own.
        await assertNameFree(auth.orgId, body.name);
        const taken = await volumeElsewhere(auth.orgId, body.name);
        if (taken) throw new VolConflict(409, 'volume_exists', `a volume named ${body.name} already exists in region ${taken.region}`, { name: body.name, region: taken.region });
      }
      if (home) {
        const regional = await regionalCreate(c, home);
        if (regional) return regional;
      }
    }
    // The volume's type, fixed at create (vol/sharedfs.ts createFsType). An
    // explicit "sharedfs" where no host serves shared volumes is refused,
    // never made a block volume instead; a create that names no type is block
    // there, as before shared volumes.
    const fsType = await createFsType(body, () => servedP);
    if (typeof fsType !== 'string' && 'problem' in fsType) return err(c, 400, 'bad_request', fsType.problem);
    if (typeof fsType !== 'string') {
      return err(c, 503, 'sharedfs_unavailable', 'no host serves Drives right now; retry, or pass "type": "block" for a Disk',
        { retryable: true, retry_after: 30 });
    }
    // A bucket to start from: checked and tested before the volume exists,
    // so a typo or a wrong key creates nothing. A create that will be refused
    // (count limit, taken name) is refused before the bucket is contacted;
    // createVolume checks again, and only its success connects and imports.
    const source = body.source === undefined || body.source === null ? null : normalizeSourceInput(body.source);
    if (source) {
      await assertCountQuota(db, auth.orgId, { lock: false });
      if (!temporary) await assertNameFree(auth.orgId, body.name);
      const limited = sourceProbeLimited(c);
      if (limited) return limited;
      await testSource(source);
    }
    const vol = await createVolume(auth.orgId, { name: body?.name, temporary, fsType, author: authorOf(auth), retention });
    await audit(c, 'volume.create', { resourceType: 'volume', resourceId: vol.id, metadata: { name: vol.name, temporary, type: fsType, ...(retention ? { retention } : {}), ...(source ? { source: sourceAudit(source) } : {}) } });
    if (!source) return c.json(serializeVolume(vol), 201);
    const view = await connectSource(auth.orgId, vol.id, source, actorId(auth), { tested: true });
    await audit(c, 'volume.source.connect', { resourceType: 'volume', resourceId: vol.id, metadata: sourceAudit(source) });
    return c.json({ ...serializeVolume(vol), source: view }, 201);
  }))

  // The volume S3 API's credential for the API key making this call
  // (api/volumeS3.ts): the key's public prefix and a secret derived from it.
  // The same answer every time, and it lives and dies with the key. A read
  // key makes a read-only credential (scopes.ts).
  //
  // With a `volume`, a SCOPED credential instead (vol/s3Credentials.ts): that
  // one bucket, keys under `prefix`, `access` read or read-write, expiring
  // after `ttl_seconds` (default 1 h, at most 7 days), and optionally the
  // largest object and the Content-Types a write may have. Nothing is stored;
  // it is the calling key narrowed, and dies with it or with the volume.
  .post('/s3-credentials', wrap(async (c) => {
    const auth = c.get('auth');
    if (!auth.apiKeyId?.startsWith('key_')) {
      return err(c, 400, 'bad_request', 'S3 credentials act as an API key: call this with the API key they should act as');
    }
    const body = await jsonObjectBody(c.req);
    const endpoint = `${publicApiUrl(new URL(c.req.url).origin)}${VOLUME_S3_PATH}`;
    if (body.volume === undefined || body.volume === null) {
      for (const k of ['prefix', 'access', 'ttl_seconds', 'max_object_bytes', 'content_types', 'read_only_keys']) {
        if (body[k] !== undefined) return err(c, 400, 'bad_request', `${k} scopes a credential to one volume: send volume too`);
      }
      const cred = await volumeS3Credential(auth.apiKeyId);
      if (!cred) return err(c, 404, 'not_found', 'the API key is not live');
      await audit(c, 'volume.s3_credentials', { resourceType: 'api_key', resourceId: auth.apiKeyId });
      return c.json({ ...cred, endpoint, region: 'auto' });
    }
    if (typeof body.volume !== 'string' || !body.volume) return err(c, 400, 'bad_request', 'volume is a volume name or id');
    const prefix = body.prefix ?? '';
    if (typeof prefix !== 'string' || Buffer.byteLength(prefix) > 1024 || prefix.startsWith('/')) return err(c, 400, 'bad_request', 'prefix is a key prefix of at most 1024 bytes, without a leading "/"');
    const access = body.access ?? 'read';
    if (access !== 'read' && access !== 'read-write') return err(c, 400, 'bad_request', 'access is "read" or "read-write"');
    if (access === 'read-write' && Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'volumes', 'write')) {
      return err(c, 403, 'forbidden', 'this API key may not write volumes, so it cannot mint a read-write credential');
    }
    const readOnlyKeys = body.read_only_keys;
    if (readOnlyKeys !== undefined && !validReadOnlyKeys(readOnlyKeys)) {
      return err(c, 400, 'bad_request', 'read_only_keys must be a non-empty list of exact file keys, at most 1024 bytes of JSON');
    }
    const ttl = body.ttl_seconds ?? SCOPED_TTL_DEFAULT_S;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > SCOPED_TTL_MAX_S) return err(c, 400, 'bad_request', `ttl_seconds is 60 to ${SCOPED_TTL_MAX_S}`);
    let limits: S3Config['upload'] | undefined;
    try {
      limits = parseS3Config({ upload: { max_object_bytes: body.max_object_bytes, content_types: body.content_types } })?.upload;
    } catch (e) {
      if (e instanceof S3ConfigError) return err(c, 400, 'bad_request', e.message.replace(/^upload\./, ''));
      throw e;
    }
    const vol = await resolveVolume(auth.orgId, body.volume);
    if (!vol) {
      // With volumes following placement (flags.volumes_follow_placement), the
      // volume's own region mints it: its endpoint is then that region's API,
      // which holds the bucket. Else 409 volume_in_other_region, as before.
      if (followsPlacement(placementCallerOf(c))) {
        const e = await volumeElsewhere(auth.orgId, body.volume);
        if (e) return forwardCreateToRegion(c, apiOriginForRegion(e.region), e.region);
      }
      await throwIfElsewhere(auth.orgId, body.volume);
      return err(c, 404, 'volume_not_found', 'volume not found');
    }
    const confined = scopedVolumeIds(auth.scopes);
    if (confined.length && !confined.includes(vol.id)) return err(c, 403, 'volume_out_of_scope', 'this API key is not scoped to this volume');
    const [key] = await db.select({ prefix: apiKeys.prefix }).from(apiKeys).where(and(eq(apiKeys.id, auth.apiKeyId), isNull(apiKeys.revokedAt))).limit(1);
    if (!key) return err(c, 404, 'not_found', 'the API key is not live');
    const now = Date.now();
    const expiresAt = Math.floor(now / 1000) + ttl;
    const cred = mintVolumeS3Credential({
      orgId: auth.orgId, volumeId: vol.id, bucket: vol.name ?? body.volume, prefix, access, expiresAt,
      ...(readOnlyKeys ? { readOnlyKeys } : {}),
      apiKeyId: auth.apiKeyId, apiKeyPrefix: key.prefix, userId: auth.userId ?? null, issuedAt: now,
      ...(limits?.max_object_bytes !== undefined ? { maxObjectBytes: limits.max_object_bytes } : {}),
      ...(limits?.content_types ? { contentTypes: limits.content_types } : {}),
    });
    await audit(c, 'volume.s3_credentials', { resourceType: 'volume', resourceId: vol.id, metadata: { scoped: true, prefix, access, ttl_seconds: ttl, ...(readOnlyKeys ? { read_only_keys: readOnlyKeys } : {}), ...(limits ?? {}) } });
    return c.json({
      access_key_id: cred.accessKeyId, secret_access_key: cred.secretAccessKey, endpoint, region: 'auto',
      ...(readOnlyKeys ? { volume_id: vol.id, read_only_keys: readOnlyKeys } : {}),
      bucket: vol.name, prefix, access, expires_at: new Date(expiresAt * 1000).toISOString(),
      ...(limits?.max_object_bytes !== undefined ? { max_object_bytes: limits.max_object_bytes } : {}),
      ...(limits?.content_types ? { content_types: limits.content_types } : {}),
    });
  }))

  // Test connection before a volume exists (the create dialog).
  .post('/sources/test', wrap(async (c) => {
    const limited = sourceProbeLimited(c);
    if (limited) return limited;
    const body = await jsonObjectBody(c.req, { allowEmpty: false });
    const input = normalizeSourceInput(body.source ?? body);
    try {
      const r = await testSource(input);
      await audit(c, 'volume.source.test', { metadata: { ...sourceAudit(input), outcome: 'ok' } });
      return c.json(r);
    } catch (e) {
      await audit(c, 'volume.source.test', { metadata: { ...sourceAudit(input), outcome: e instanceof SourceError ? e.code : 'error' } });
      throw e;
    }
  }))

  .get('/', wrap(async (c) => {
    const auth = c.get('auth');
    const want = includes(c, ['limits']);
    const page = await listVolumes(auth.orgId, {
      limit: clampInt(c.req.query('limit'), 50, 1, 200), before: c.req.query('before') || null,
      includeTemporary: boolQ(c.req.query('include_temporary')), q: c.req.query('q') || null,
      ...(scopedVolumeIds(auth.scopes).length ? { ids: scopedVolumeIds(auth.scopes) } : {}),
    });
    // A connected bucket shows on its volume's row: one query for the page.
    const sources = await sourceViews(auth.orgId, page.volumes.map((v: { id: string }) => v.id));
    if (sources.size) page.volumes = page.volumes.map((v: any) => (sources.has(v.id) ? { ...v, source: sources.get(v.id) } : v));
    // include=limits: the organization's quotas and use beside the page (the earlier GET /limits).
    const out: Record<string, unknown> = { ...page, ...(want.has('limits') ? { limits: await orgVolumeLimits(auth) } : {}) };
    // Volumes of the retired engines, read-only, so an owner can see what
    // still awaits import. Never paginated with v1 rows: a separate list.
    if (boolQ(c.req.query('include_legacy'))) out.legacy_volumes = await listLegacyVolumes(auth.orgId);
    return c.json(out);
  }))

  .get('/limits', wrap(async (c) => c.json(await orgVolumeLimits(c.get('auth')))))

  // Open-or-create by name: 200 with the existing volume, 201 when created.
  .put('/:v', wrap(async (c) => openVolume(c, c.req.param('v'), await jsonObjectBody(c.req))))


  .get('/:v', wrap(async (c) => {
    // The row and everything below it but the bucket and a shared volume's
    // live counters, in one statement (vol/volumeView.ts).
    const auth = c.get('auth') as AuthCtx;
    const view = await readVolumeView(auth.orgId, c.req.param('v'));
    if (!view) {
      await throwIfElsewhere(auth.orgId, c.req.param('v'));
      throw new VolConflict(404, 'volume_not_found', 'volume not found');
    }
    const { vol, stored, folders, durability: dur } = view;
    // Slower or larger parts, only when asked: the earlier /usage, /convert and /s3-config reads.
    const want = includes(c, ['usage', 'conversion', 's3_config']);
    const [scan, conversion] = await Promise.all([
      want.has('usage') ? usageOf(vol) : null,
      want.has('conversion') ? conversionOf(vol) : null,
    ]);
    const source = view.sourceId ? await sourceView(vol.orgId, vol.id) : null;
    const factor = volStoredBytesFactor();
    const size = volumeSizeCap(vol);
    // A shared volume's counters from the metadata service, as they are now;
    // the row's (recorded every minute, vol/sharedfsMeter.ts) when it cannot answer.
    let logical = Number(vol.logicalBytes), files = Number(vol.fileCount), storedNow = stored;
    // A shared volume's head stamp: it moves with every write, so a caller
    // compares it to see whether anything changed (null: never written, or
    // the service did not answer).
    let headStamp: string | null = null;
    // Its newest commit in the block volume's head fields, so a client that
    // reads head_commit_id / last_commit_at works on either type; without a
    // shared commit (or an answer) the row's stay (a drive moved onto a
    // shared volume keeps its block head).
    let head: { head_commit_id: string; last_commit_at: string | null } | null = null;
    // Where it sits in its branch family, and how deep one may go (a block
    // volume's forks have no limit: null).
    let branch: { depth: number; max_depth: number } | null = null;
    if (isSharedfs(vol)) {
      const [m, hc] = await Promise.all([sfsMeter(vol.id).catch(() => null), sfsHeadCommit(vol).catch(() => null)]);
      if (m) { logical = Number(m.bytes); files = Number(m.files); storedNow = m.stored_exact ? Number(m.stored) : m.fork ? stored : Math.max(stored, Number(m.bytes)); headStamp = m.head ?? null; if (m.max_depth) branch = { depth: Number(m.depth ?? 0), max_depth: Number(m.max_depth) }; }
      if (hc) head = { head_commit_id: hc.id, last_commit_at: hc.at };
    }
    return c.json({
      ...serializeVolume(vol, view.liveMounts),
      ...(isSharedfs(vol) ? { head_stamp: headStamp, ...(head ?? {}) } : {}),
      ...dur,
      // The connected bucket, without its keys; null when none is.
      source,
      branch,
      limits: volumeLimitsOf(vol, factor),
      usage: {
        logical_bytes: logical, free_bytes: Math.max(0, size - logical),
        stored_bytes: storedNow, file_count: files,
        // include=usage: counted from the files themselves, with when they last changed.
        ...(scan ? { scan } : {}),
      },
      ...(conversion ? { conversion } : {}),
      ...(want.has('s3_config') ? { s3_config: vol.s3Config ?? {} } : {}),
      // Folders sandboxes mount by sub_path, with the size their last derived image counted.
      folders,
      transfer: volumeTransfer(vol.id),
    });
  }))

  .patch('/:v', wrap(async (c) => {
    const vol = await loadVolume(c);
    const body = await jsonObjectBody(c.req, { allowEmpty: false });
    // sync_mode is accepted and ignored (vol/service.ts updateVolume): a body
    // of only sync_mode changes nothing and answers 200.
    // s3_config: the sections of the volume's S3 settings to set, null removing
    // one (the earlier PATCH /s3-config, the same code). Applied after the
    // other fields, so a refused rename leaves the settings as they were.
    const s3 = body.s3_config;
    if (s3 !== undefined && (s3 === null || typeof s3 !== 'object' || Array.isArray(s3) || !Object.keys(s3).length)) {
      return err(c, 400, 'bad_request', 's3_config must be an object naming the sections to set (cors, lifecycle, upload, public_read, mapped_keys); null removes one');
    }
    const fields = body.name !== undefined || body.sync_mode !== undefined || body.durability !== undefined || body.retention !== undefined;
    if (!fields && s3 === undefined) {
      return err(c, 400, 'bad_request', 'nothing to update: send name, durability, retention and/or s3_config');
    }
    if (!fields) {
      const cfg = await patchS3Config(c, vol, s3);
      return c.json({ ...serializeVolume(vol), ...await volumeDurabilityEffective(vol), s3_config: cfg ?? {} });
    }
    // One validated update: a refused rename leaves the durability and the
    // retention of the same request unapplied.
    const r = await updateVolume(vol, { name: body.name, durability: body.durability, retention: body.retention });
    if (r.retentionChanged) {
      // From never_expire to a window: the next retention run expires what
      // falls outside it. The entry keeps what the volume had.
      // sync: written before the answer, as a change that can delete history must be.
      // A failed write is logged (audit.ts) and does not undo the change.
      await audit(c, 'volume.update', { resourceType: 'volume', resourceId: vol.id, metadata: { retention: { from: canonical(vol.retention), to: canonical(r.row.retention) } }, sync: true });
    }
    if (r.durabilityChanged) {
      await audit(c, 'volume.update', { resourceType: 'volume', resourceId: vol.id, metadata: { durability: r.row.durability } });
    }
    if (r.renamed) await audit(c, 'volume.rename', { resourceType: 'volume', resourceId: vol.id, metadata: { from: vol.name, to: r.row.name } });
    const cfg = s3 === undefined ? undefined : await patchS3Config(c, r.row, s3);
    // The setting is per volume, the level per mount: say what the mounts get.
    return c.json({ ...serializeVolume(r.row), ...await volumeDurabilityEffective(r.row), ...(cfg === undefined ? {} : { s3_config: cfg ?? {} }) });
  }))

  .delete('/:v', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await resolveVolume(auth.orgId, c.req.param('v'));
    if (!vol) {
      // Even with missing_ok: a 204 here would report a delete of a volume
      // that still exists, in the region that owns it.
      await throwIfElsewhere(auth.orgId, c.req.param('v'));
      await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: c.req.param('v'), status: 'error', metadata: { missing: true } });
      if (boolQ(c.req.query('missing_ok'))) return c.body(null, 204);
      return err(c, 404, 'volume_not_found', 'volume not found');
    }
    const r = await deleteVolume(vol);
    if ('busy' in r) {
      await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: vol.id, status: 'denied', metadata: { busy: r.busy.length } });
      const mounts = await mountsWithNames(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt)));
      return err(c, 409, 'volume_busy', 'the volume is mounted; detach it first', { mounts: mounts.filter((m) => r.busy.some((b) => b.id === m.id)) });
    }
    await audit(c, 'volume.delete', { resourceType: 'volume', resourceId: vol.id });
    // The volume's S3 object records (vol/s3Objects.ts): the row is soft-deleted,
    // so its FK never cascades. Cleared now in the background, bounded; the
    // region leader's GC takes whatever is left (api/volumeS3.ts gcS3Objects).
    void forgetVolumeObjects(vol.id).catch((e) => console.warn(`[volumes] S3 records of ${vol.id} not cleared: ${e?.message ?? e}`));
    return c.body(null, 204);
  }))

  // ── the volume as an S3 bucket (vol/s3Config.ts) ─────────────────────────
  // Its CORS rules, lifecycle rules, upload limits and public_read. PUT replaces the whole
  // configuration ({} or null clears it); PATCH replaces only the sections it
  // names (null removes one), which is what the S3 ?cors and ?lifecycle calls
  // send.
  .get('/:v/s3-config', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json(vol.s3Config ?? {});
  }))

  .put('/:v/s3-config', wrap(async (c) => {
    const vol = await loadVolume(c);
    const cfg = parseS3ConfigOr400(await jsonObjectBody(c.req));
    await checkMappingSlots(vol, cfg?.mapped_keys);
    const [saved] = await db.update(volumes).set({ s3Config: cfg })
      .where(and(eq(volumes.id, vol.id), retainMappings(cfg))).returning({ id: volumes.id });
    if (!saved) throw mappingConflict();
    forgetCorsLookups();
    await audit(c, 'volume.s3_config', { resourceType: 'volume', resourceId: vol.id, metadata: { s3_config: cfg?.mapped_keys ? { ...cfg, mapped_keys: cfg.mapped_keys.length } : cfg } });
    return c.json(cfg ?? {});
  }))

  .patch('/:v/s3-config', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json((await patchS3Config(c, vol, await jsonObjectBody(c.req, { allowEmpty: false }))) ?? {});
  }))

  // ── a connected bucket (vol/source) ──────────────────────────────────────
  .get('/:v/source', wrap(async (c) => {
    const vol = await loadVolume(c);
    const want = includes(c, ['runs']);
    const view = await sourceView(vol.orgId, vol.id);
    if (!view) return err(c, 404, 'source_not_found', 'no bucket is connected to this volume');
    if (!want.has('runs')) return c.json(view);
    // include=runs: its sync runs, newest first (the earlier GET /source/runs).
    const s = await sourceOf(vol.orgId, vol.id);
    return c.json({ ...view, runs: s ? await listRuns(s.id, clampInt(c.req.query('limit'), 20, 1, 100)) : [] });
  }))

  .post('/:v/source', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    // A body without dry_run takes the earlier path unchanged: the spend gate,
    // then the same body checks and messages.
    const early = await jsonObjectBody(c.req).catch(() => null);
    const { dry_run: dryRaw, ...raw } = early ?? {};
    // dry_run: test a bucket and save nothing. With no bucket named, the
    // connected one's stored keys (the earlier POST /source/test).
    if (boolField(dryRaw, 'dry_run')) {
      const limited = sourceProbeLimited(c);
      if (limited) return limited;
      if (!Object.keys(raw).length) return testConnectedSource(c, vol);
      const input = normalizeSourceInput(raw);
      try {
        const r = await testSource(input);
        await audit(c, 'volume.source.test', { resourceType: 'volume', resourceId: vol.id, metadata: { ...sourceAudit(input), outcome: 'ok' } });
        return c.json(r);
      } catch (e) {
        await audit(c, 'volume.source.test', { resourceType: 'volume', resourceId: vol.id, metadata: { ...sourceAudit(input), outcome: e instanceof SourceError ? e.code : 'error' } });
        throw e;
      }
    }
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const { dry_run: _ignored, ...body } = await jsonObjectBody(c.req, { allowEmpty: false });
    const input = normalizeSourceInput(body);
    const limited = sourceProbeLimited(c);
    if (limited) return limited;
    const view = await connectSource(auth.orgId, vol.id, input, actorId(auth));
    await audit(c, 'volume.source.connect', { resourceType: 'volume', resourceId: vol.id, metadata: sourceAudit(input) });
    return c.json(view, 201);
  }))

  .delete('/:v/source', wrap(async (c) => {
    const vol = await loadVolume(c);
    const r = await disconnectSource(vol.orgId, vol.id);
    await audit(c, 'volume.source.disconnect', { resourceType: 'volume', resourceId: vol.id, metadata: { source_id: r.id } });
    return c.json(r);
  }))

  // Test the connected bucket's stored keys (they never leave the server).
  .post('/:v/source/test', wrap(async (c) => {
    const vol = await loadVolume(c);
    const limited = sourceProbeLimited(c);
    if (limited) return limited;
    return testConnectedSource(c, vol);
  }))

  .post('/:v/source/sync', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const body = await jsonObjectBody(c.req);
    const direction = (body.direction ?? 'import') as Direction;
    if (!DIRECTIONS.includes(direction)) return err(c, 400, 'bad_request', 'direction must be "import", "export" or "verify"');
    if (body.resume !== undefined && typeof body.resume !== 'boolean') return err(c, 400, 'bad_request', 'resume must be true or false');
    // An import adds stored bytes; an export only reads the volume.
    if (direction === 'import') {
      const blocked = await volumeSpendGate(c);
      if (blocked) return blocked;
    }
    const s = await sourceOf(vol.orgId, vol.id);
    if (!s) return err(c, 404, 'source_not_found', 'no bucket is connected to this volume');
    const run = await enqueueRun(s, direction, actorId(auth), { resume: body.resume === true });
    await audit(c, 'volume.source.sync', { resourceType: 'volume', resourceId: vol.id, metadata: { source_id: s.id, run_id: run.id, direction, ...(body.resume === true ? { resume: true } : {}) } });
    return c.json(serializeRun(run), 202);
  }))

  // Stop the running (or queued) sync. A cancelled import can be resumed.
  .post('/:v/source/cancel', wrap(async (c) => {
    const vol = await loadVolume(c);
    const s = await sourceOf(vol.orgId, vol.id);
    if (!s) return err(c, 404, 'source_not_found', 'no bucket is connected to this volume');
    const run = await cancelRun(s.id);
    if (!run) return err(c, 409, 'no_active_run', 'no sync of this volume is running');
    await audit(c, 'volume.source.cancel', { resourceType: 'volume', resourceId: vol.id, metadata: { source_id: s.id, run_id: run.id } });
    return c.json(serializeRun(run));
  }))

  .get('/:v/source/runs', wrap(async (c) => {
    const vol = await loadVolume(c);
    const s = await sourceOf(vol.orgId, vol.id);
    if (!s) return err(c, 404, 'source_not_found', 'no bucket is connected to this volume');
    return c.json({ runs: await listRuns(s.id, clampInt(c.req.query('limit'), 20, 1, 100)) });
  }))

  .post('/:v/heartbeat', wrap(async (c) => {
    const vol = await loadVolume(c);
    // Called every 30 s by a temporary volume's owner; one audit row each
    // would bury the log (audit-coverage exempts it).
    c.set('audited' as any, true);
    await db.update(volumes).set({ tempHeartbeatAt: new Date() }).where(eq(volumes.id, vol.id));
    return c.body(null, 204);
  }))

  .get('/:v/mounts', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json({ mounts: await mountsWithNames(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt))) });
  }))

  // What a volume holds now and when it last changed, one shape for both
  // types. A block volume answers from its head commit; a shared volume has
  // no commits, so its files are counted (vol/sharedfsFiles.ts sharedfsUsage).
  .get('/:v/usage', wrap(async (c) => c.json(await usageOf(await loadVolume(c)))))

  // Why a volume is stuck: its gateway lock, open intents, merge queue,
  // mounts and fast-acked blocks, with a verdict (vol/health.ts). Read-only:
  // it writes no row and audits nothing (a GET; audit-coverage.test.ts holds
  // it to that). ?probe=false skips asking the gateway host.
  .get('/:v/health', wrap(async (c) => {
    const vol = await loadVolume(c);
    return c.json(await volumeHealth(vol, { probe: boolQ(c.req.query('probe'), true) }));
  }))

  // ── publish and wait: a handoff barrier between mounts ──
  // Commit every read/write mount attached to a running sandbox (or the one
  // named) and answer the head commit that contains all of them: a reader
  // waits on that id (GET .../wait) until its mount shows it.
  .post('/:v/commit', wrap(async (c) => {
    const vol = await loadVolume(c);
    // A shared volume has every write live already: its commit is a
    // snapshot of now (vol/sharedfsHistory.ts), with no mount to wait for.
    if (isSharedfs(vol)) {
      const r = await sfsCommitNow(vol);
      await audit(c, 'volume.commit', { resourceType: 'volume', resourceId: vol.id, metadata: { commit_id: r.commit_id } });
      return c.json(r);
    }
    const body = await jsonObjectBody(c.req);
    // A client that sends `Prefer: respond-async` gets 202 with the command
    // ids while a commit is still running and polls with them; one that does
    // not is held PUBLISH_WAIT_MS, under the edge's budget, as before.
    const pref = preferAsync(c);
    const deadline = Date.now() + (pref.async ? pref.waitMs : PUBLISH_WAIT_MS);
    let jobs: PublishJob[];
    if (body.command_ids !== undefined) {
      const ids = body.command_ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > MAX_MOUNTS_PER_VOLUME_POLL || !ids.every((x: unknown) => typeof x === 'string')) {
        return err(c, 400, 'bad_request', 'command_ids must be the command ids a 202 of this volume named');
      }
      const own = await db.select({ id: hostCommands.id, mountId: volumeMounts.id, sandboxId: volumeMounts.sandboxId, base: volumeMounts.baseCommitId })
        .from(hostCommands).innerJoin(volumeMounts, sql`${volumeMounts.id} = ${hostCommands.payload}->>'mountId'`)
        .where(and(inArray(hostCommands.id, ids as string[]), eq(hostCommands.op, 'volume.commit'), eq(volumeMounts.volumeId, vol.id)));
      if (own.length !== new Set(ids).size) return err(c, 404, 'not_found', 'no such commit on this volume');
      jobs = own.map((r: any) => ({ mount_id: r.mountId, sandbox_id: r.sandboxId, command_id: r.id, base: r.base ?? null }));
    } else {
      const only = body.mount_id == null ? null : String(body.mount_id);
      const rows = await db.select({ m: volumeMounts, s: sandboxes }).from(volumeMounts).innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
        .where(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt), only ? eq(volumeMounts.id, only) : undefined));
      if (only && !rows.length) return err(c, 404, 'mount_not_found', `volume has no live mount ${only}`);
      if (only && rows[0]!.m.readOnly) return err(c, 409, 'read_only_mount', 'a read-only mount has nothing to commit');
      const writers = rows.filter((r: any) => !r.m.readOnly && r.m.state === 'mounted' && r.s.state === 'running' && r.s.hostId);
      if (only && !writers.length) return err(c, 409, 'sandbox_not_running', 'the mount is not attached to a running sandbox');
      await audit(c, 'volume.commit', { resourceType: 'volume', resourceId: vol.id, metadata: { mounts: writers.map((r: any) => r.m.id) } });
      jobs = await Promise.all(writers.map(async (r: any) => ({
        mount_id: r.m.id, sandbox_id: r.s.id, base: r.m.baseCommitId ?? null,
        command_id: (await apiCommitCommand({ id: r.s.id, hostId: r.s.hostId }, r.m.id)).cmdId,
      })));
    }
    const who = (j: PublishJob) => ({ mount_id: j.mount_id, sandbox_id: j.sandbox_id });
    const pending = () => jobs.map((j) => ({ ...who(j), command_id: j.command_id }));
    const running = () => {
      c.header('Location', c.req.path);
      c.header('Preference-Applied', 'respond-async');
      return c.json({ state: 'running', command_ids: jobs.map((j) => j.command_id), commits: pending() }, 202);
    };
    // A held request leaves its last 10 s to the merges and the barrier, which
    // share what is left until the deadline. A commit still running then is
    // given that reserve too: the request is held PUBLISH_WAIT_MS whichever
    // step runs long, and only then answered the 503.
    const cmdWait = Math.max(0, deadline - Date.now() - (pref.async ? 0 : 10_000));
    let cmds = await Promise.all(jobs.map((j) => waitForCommand(j.command_id, cmdWait)));
    if (!pref.async && cmds.some((x) => !x)) {
      const rest = Math.max(0, deadline - Date.now());
      cmds = await Promise.all(jobs.map((j, i) => cmds[i] ?? waitForCommand(j.command_id, rest)));
    }
    const still = jobs.filter((_, i) => !cmds[i]);
    if (still.length) {
      if (pref.async) return running();
      throw commitPending('the commit is still running; POST again with its command_ids to keep waiting', {
        command_id: still[0]!.command_id, command_ids: jobs.map((j) => j.command_id),
      });
    }
    for (const cmd of cmds) if (cmd!.status === 'failed') throw hostFailure(cmd!, 'commit_failed');
    const commits = await Promise.all(jobs.map(async (j, i) => {
      const r = (cmds[i]!.result ?? {}) as any;
      const res = (await hostCommitToApi(vol.id, r, deadline))
        ?? toCommitResult({ commit_id: j.base ?? '', outcome: 'noop', head_commit_id: (await currentHead(vol.id)) ?? r.headCommitId ?? '' });
      return { ...who(j), commit_id: res.commit_id, outcome: res.outcome };
    }));
    // The barrier is the first head holding every one of them (head is one
    // chain, so the latest of their heads holds the rest).
    const ids = commits.length ? commits.map((x) => x.commit_id).filter(Boolean) : [(await currentHead(vol.id)) ?? ''];
    const heads = await waitUntil(headKey(vol.id), Math.max(0, deadline - Date.now()), async () => {
      const hs = await Promise.all(ids.map((id) => containingSeq(vol.id, id)));
      return hs.every(Boolean) ? hs as Array<{ seq: number; id: string }> : null;
    });
    if (!heads) {
      if (pref.async && jobs.length) return running();
      throw commitPending('a commit is still merging; POST again with its command_ids to keep waiting', { command_ids: jobs.map((j) => j.command_id), commits });
    }
    const top = heads.reduce((a, b) => (b.seq > a.seq ? b : a));
    return c.json({ commit_id: top.id, head_commit_id: (await currentHead(vol.id)) ?? top.id, commits });
  }))

  // Wait until every mount attached to a running sandbox shows a head that
  // contains ?commit= (any commit id of the volume), for up to ?timeout=
  // seconds (default 30, at most 50; loop for longer). 408 when it runs out.
  .get('/:v/wait', wrap(async (c) => {
    const vol = await loadVolume(c);
    return handoffWait(c, vol.id, null);
  }))
  .get('/:v/mounts/:mount/wait', wrap(async (c) => {
    const vol = await loadVolume(c);
    return handoffWait(c, vol.id, c.req.param('mount'));
  }))

  // ── history and tags ──
  .get('/:v/commits', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return c.json(await sfsHistoryPage(vol, { limit: clampInt(c.req.query('limit'), 50, 1, 200), before: c.req.query('before') || null }));
    return c.json(await history(vol, {
      limit: clampInt(c.req.query('limit'), 50, 1, 200), before: c.req.query('before') || null, includeSide: boolQ(c.req.query('include_side')),
    }));
  }))

  // The conflict copies merges made, oldest first, from a cursor: a client
  // follows them without listing the volume.
  .get('/:v/conflicts', wrap(async (c) => {
    const vol = await loadVolume(c);
    const limit = clampInt(c.req.query('limit'), 100, 1, 500);
    const cur = parseConflictCursor(c.req.query('after'));
    if (cur === undefined) return err(c, 400, 'bad_request', 'after must be a cursor this endpoint returned');
    const rows = await db.execute(sql`
      SELECT id, sandbox_id, mount_id, overwritten,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM volume_commits
      WHERE volume_id = ${vol.id} AND overwritten_count > 0
        AND overwritten @> '[{"reason":"conflict_copy"}]'::jsonb
        ${cur ? sql`AND (created_at, id) > (${cur.at}::timestamptz, ${cur.id})` : sql``}
      ORDER BY created_at, id LIMIT ${limit}`) as unknown as Array<{ id: string; sandbox_id: string | null; mount_id: string | null; at: string; overwritten: Array<{ path: string; reason: string }> }>;
    const conflicts: Array<{ path: string; commit_id: string; sandbox_id: string | null; mount_id: string | null; created_at: string }> = [];
    for (const r of rows) {
      for (const o of r.overwritten ?? []) {
        if (o?.reason === 'conflict_copy' && typeof o.path === 'string') {
          conflicts.push({ path: o.path, commit_id: r.id, sandbox_id: r.sandbox_id, mount_id: r.mount_id, created_at: r.at });
        }
      }
    }
    const last = rows[rows.length - 1];
    const next = last ? `${last.at}~${last.id}` : (c.req.query('after') || null);
    return c.json({ conflicts, next_cursor: next, more: rows.length === limit });
  }))

  .get('/:v/commits/:ref', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return c.json(await sfsCommitOf(vol, c.req.param('ref')));
    // A redacted version reads as its tombstone (redacted_at set) here, and
    // as a 410 version_redacted everywhere else.
    const commit = await resolveRef(vol, c.req.param('ref'), db, { redacted: 'tombstone' });
    if (!commit) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(c.req.param('ref'))}`, { ref: c.req.param('ref') });
    const tags = await tagsFor(vol.id, [commit.id]);
    return c.json(serializeCommit(commit, tags.get(commit.id) ?? [], true));
  }))

  .get('/:v/tags', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return c.json({ tags: await sfsListTags(vol) });
    return c.json({ tags: await listTags(vol) });
  }))

  .put('/:v/tags/:tag', wrap(async (c) => {
    const vol = await loadVolume(c);
    const body = await jsonObjectBody(c.req);
    if (isSharedfs(vol)) {
      const tag = await sfsPutTag(vol, c.req.param('tag'), refField(body.commit, 'commit', 'head'));
      await audit(c, 'volume.tag', { resourceType: 'volume', resourceId: vol.id, metadata: { tag: tag.name, commit_id: tag.commit_id } });
      return c.json(tag);
    }
    if (!validTagName(c.req.param('tag'))) return err(c, 400, 'bad_request', TAG_NAME_RULE, { tag: c.req.param('tag') });
    const found = await resolveOr404(vol, refField(body.commit, 'commit', 'head'));
    const commit = await pinnable(vol, found, { auth: c.get('auth'), paced: true });
    const tag = await putTag(vol, c.req.param('tag'), commit);
    await audit(c, 'volume.tag', { resourceType: 'volume', resourceId: vol.id, metadata: { tag: tag.name, commit_id: commit.id } });
    return c.json(serializeTag(tag));
  }))

  .delete('/:v/tags/:tag', wrap(async (c) => {
    const vol = await loadVolume(c);
    const gone = isSharedfs(vol) ? await sfsDeleteTag(vol, c.req.param('tag')) : await deleteTag(vol, c.req.param('tag'));
    await audit(c, 'volume.untag', { resourceType: 'volume', resourceId: vol.id, status: gone ? 'ok' : 'error', metadata: { tag: c.req.param('tag') } });
    if (!gone) return err(c, 404, 'tag_not_found', `volume ${vol.name} has no tag ${JSON.stringify(c.req.param('tag'))}`, { tag: c.req.param('tag') });
    return c.body(null, 204);
  }))

  .post('/:v/restore', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const body = await jsonObjectBody(cappedText(c.req.raw));
    if (typeof body.to !== 'string' || !body.to) return err(c, 400, 'bad_request', 'to is required (a commit id, a tag or head)');
    if (body.path !== undefined && body.path !== null && typeof body.path !== 'string') return err(c, 400, 'bad_request', 'path must be a volume path');
    const rpath = typeof body.path === 'string' ? normalizeVolPath(body.path) : '';
    const said = attributionFromBody(body);
    // A shared volume restores in place (vol/sharedfsHistory.ts): the whole
    // volume or one path, as ordinary writes every mount sees live.
    if (isSharedfs(vol)) {
      assertNoSharedAttribution(said);
      const r = await sfsRestore(vol, body.to, `/${rpath}`);
      await audit(c, 'volume.restore', { resourceType: 'volume', resourceId: vol.id, metadata: { to: body.to, path: `/${rpath}`, commit_id: r.commit.id } });
      return c.json({ ...r.commit, restore: r.restore });
    }
    if (rpath !== '') return err(c, 422, 'block_unsupported', 'a Disk restores whole: restore without path, or copy the path from the commit');
    const to = await pinnable(vol, await resolveOr404(vol, body.to), { auth, paced: true });
    const row = await restoreVolume(vol, to, authorOf(auth, said));
    await audit(c, 'volume.restore', { resourceType: 'volume', resourceId: vol.id, metadata: { to: to.id, commit_id: row.id } });
    return c.json(serializeCommit(row));
  }))

  // POST /:v/convert {"to": "shared" | "block", "dry_run"?}: convert the
  // volume between block and shared, live and in place (vol/convertVolume.ts,
  // the admin's drive-to-shared engine both ways): same id, name, size and
  // mount paths. 202 with the run; GET reads it. A volume the move would
  // refuse answers its code here, before anything runs. dry_run answers the
  // same checks and starts nothing.
  .post('/:v/convert', wrap(async (c) => {
    const auth = c.get('auth') as AuthCtx;
    const vol = await loadVolume(c);
    const body = await jsonObjectBody(cappedText(c.req.raw));
    const { isConvertTarget, CONVERT_TARGETS_TEXT } = await import('../vol/convertTargets');
    if (!isConvertTarget(body.to)) return err(c, 400, 'bad_request', `to must be ${CONVERT_TARGETS_TEXT}`);
    const to = body.to;
    const dryRun = boolField(body.dry_run, 'dry_run');
    const { convertRefusal, startConvertRun } = await import('../vol/convertVolume');
    const refused = await convertRefusal(vol, to);
    if (refused) {
      if (!dryRun) await audit(c, 'volume.convert', { resourceType: 'volume', resourceId: vol.id, status: 'denied', metadata: { to, code: refused.code } });
      throw refused;
    }
    if (dryRun) {
      return c.json({ dry_run: true, volume_id: vol.id, to, eligible: true, logical_bytes: Number(vol.logicalBytes), file_count: Number(vol.fileCount) });
    }
    const run = await startConvertRun(vol, to, { createdBy: actorId(auth) });
    await audit(c, 'volume.convert', { resourceType: 'volume', resourceId: vol.id, metadata: { to, run_id: run.id }, sync: true });
    return c.json(run, 202);
  }))

  .get('/:v/convert', wrap(async (c) => c.json(await conversionOf(await loadVolume(c)))))

  .post('/:v/fork', wrap(async (c) => {
    const auth = c.get('auth');
    let vol = await loadVolume(c);
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const body = await jsonObjectBody(c.req);
    const atRef = refField(body.at, 'at', 'head');
    if (isSharedfs(vol)) {
      const nameProblem = volumeNameProblem(body.name);
      if (nameProblem) return err(c, 400, 'bad_request', nameProblem);
      await assertCountQuota(db, vol.orgId, { lock: false });
      const src = vol;
      const fork = await sfsFork(src, atRef, (from) => createSharedfsVolume(src.orgId, body.name, false, authorOf(auth), Date.now(), from));
      await audit(c, 'volume.fork', { resourceType: 'volume', resourceId: fork.id, metadata: { from: vol.id, at: fork.forkedFromCommitId } });
      return c.json(serializeVolume(fork), 201);
    }
    // Over the count limit is refused before the head wait and the claim of
    // an expired commit, not after it (forkVolume checks again under its lock).
    await assertCountQuota(db, vol.orgId, { lock: false });
    // A fork at head of a root disk (or work volume) whose box just stopped
    // waits for that box's last save, then reads the head again; refused
    // while it is still draining (rootVolume.ts awaitSingleWriterSettled).
    // A named commit is what it is.
    if (!atRef || atRef.toLowerCase() === 'head') {
      await (await import('../vol/rootVolume')).awaitSingleWriterSettled(vol.id);
      vol = await loadVolume(c);
    }
    const at = await pinnable(vol, await resolveOr404(vol, atRef), { auth, paced: false });
    const fork = await forkVolume(vol, at, body.name, authorOf(auth));
    await audit(c, 'volume.fork', { resourceType: 'volume', resourceId: fork.id, metadata: { from: vol.id, at: at.id } });
    return c.json(serializeVolume(fork), 201);
  }))

  // ── redaction: remove versions' content for good (vol/redact.ts) ──
  // The delete gate (volumes:write), plus confirm_data_loss and a reason. It
  // waits up to REDACT_WAIT_MS for the host, then answers 202 with the record
  // to poll; a refusal the host's answer leads to is its own status (409
  // content_still_live, content_in_fork, redaction_blocked, volume_changed).
  .post('/:v/redactions', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const input = parseRedactBody(await jsonObjectBody(cappedText(c.req.raw)));
    // sync: a redaction deletes data for good; the request is on the record before anything runs.
    await audit(c, 'volume.redact', { resourceType: 'volume', resourceId: vol.id, metadata: { commits: input.commits, reason: input.reason, dry_run: input.dryRun }, sync: true });
    let rec = await startRedaction(vol, input, { apiKeyId: auth.apiKeyId ?? null, userId: auth.userId ?? null });
    if (rec.state === 'running' && rec.commandId) {
      await waitForCommand(rec.commandId, REDACT_WAIT_MS);
      rec = (await finishRedaction(rec.id)) ?? rec;
    }
    return redactionAnswer(c, rec);
  }))

  .get('/:v/redactions/:id', wrap(async (c) => {
    const vol = await loadVolume(c);
    const rec = await redactionById(c.req.param('id'), vol.id);
    if (!rec) return err(c, 404, 'redaction_not_found', `volume ${vol.name} has no redaction ${JSON.stringify(c.req.param('id'))}`);
    return c.json(serializeRedaction(rec));
  }))

  // ── files (no sandbox) ──
  .get('/:v/files', wrap(async (c) => {
    const vol = await loadVolume(c);
    // A shared volume's files live in the shared file system, read through
    // its file API as of one stamp (vol/sharedfsFiles.ts); a cursor carries
    // the stamp its first page read. A drive moved onto a shared volume
    // reads a commit from before the move on the block side (blockRef), as
    // does a page of such a listing (its cursor is a block one).
    const cur = c.req.query('cursor');
    if (isSharedfs(vol) && !blockRef(vol, c.req.query('at')) && !(vol.headCommitId && cur && !cur.startsWith('s.'))) {
      const pin = unpinSfsCursor(cur);
      const atQ = c.req.query('at');
      const at = pin?.stamp ?? await sfsAt(vol, atQ);
      const path = normalizeVolPath(c.req.query('path') ?? '/');
      const limit = clampInt(c.req.query('limit'), 1000, 1, 10_000);
      const recursive = boolQ(c.req.query('recursive'));
      const after = afterName(c.req.query('after'), recursive);
      const r = await sfsFiles.list(vol.id, { path: `/${path}`, at, recursive, limit, cursor: pin?.cursor ?? after });
      if (r.stamp) c.header('X-Pt-Stamp', r.stamp);
      return c.json({ entries: r.entries.map(sfsEntryOut), next_cursor: pinSfsCursor(r.stamp, r.next_cursor), commit_id: r.stamp, stamp: r.stamp });
    }
    // A cursor carries the commit its first page read, and every later page
    // reads that commit: re-resolving `at` (head, a tag) per page mixed two
    // commits into one listing (a concurrent move listed a file twice).
    const pin = unpinCursor(c.req.query('cursor'));
    const atQ = c.req.query('at');
    if (pin.commitId && atQ && COMMIT_ID_RE.test(atQ) && atQ !== pin.commitId) {
      return err(c, 400, 'bad_request', `the cursor belongs to a listing of commit ${pin.commitId}, not ${atQ}`);
    }
    // A volume with no head commit has nothing committed: a shared volume
    // (its files live in the shared file system, not in commits) or one
    // whose first commit has not landed. Its head is an empty root, not a
    // missing commit; a named commit or tag still 404s below.
    if (!vol.headCommitId && !pin.commitId && (!atQ || atQ.toLowerCase() === 'head')) {
      const p = normalizeVolPath(c.req.query('path') ?? '/');
      if (p !== '') return err(c, 404, 'path_not_found', 'path not found');
      return c.json({ entries: [], next_cursor: null, commit_id: null });
    }
    const at = await refForRead(vol, pin.commitId ?? atQ);
    const path = normalizeVolPath(c.req.query('path') ?? '/');
    hideLostFound(path);
    const recursive = boolQ(c.req.query('recursive'));
    const after = afterName(c.req.query('after'), recursive);
    const res = await listFiles(vol, at, {
      path, recursive,
      limit: clampInt(c.req.query('limit'), 1000, 1, 10_000), cursor: pin.cursor ?? (after === undefined ? undefined : apiPath(path ? `${path}/${after}` : after)),
    });
    c.header('X-Pt-Commit', at.id);
    return c.json({
      ...res,
      entries: res.entries.filter((e: { path: string }) => !isLostFound(e.path.slice(1))),
      next_cursor: pinCursor(at.id, res.next_cursor),
    });
  }))

  // ── diff: the file-level changes between two commits, from their indexes ──
  .get('/:v/diff', wrap(async (c) => {
    const vol = await loadVolume(c);
    // A cursor carries both commits its first page compared, so a moving head
    // (or a retagged ref) never mixes two diffs into one listing.
    const pin = unpinDiffCursor(c.req.query('cursor'));
    const fromQ = c.req.query('from'), toQ = c.req.query('to');
    if (pin && ((fromQ && COMMIT_ID_RE.test(fromQ) && fromQ !== pin.from) || (toQ && COMMIT_ID_RE.test(toQ) && toQ !== pin.to))) {
      return err(c, 400, 'bad_request', `the cursor belongs to a diff of ${pin.from}..${pin.to}`);
    }
    const to = await refForRead(vol, pin?.to ?? toQ);
    let from: CommitRecord;
    if (pin?.from ?? fromQ) from = await refForRead(vol, pin?.from ?? fromQ);
    else if (to.parentId) from = await refForRead(vol, to.parentId);
    else return err(c, 400, 'bad_request', `commit ${to.id} has no parent: pass from=`);
    if (from.subPath || to.subPath) {
      return err(c, 400, 'bad_request', 'a sub_path mount\'s side commit holds only part of the volume and cannot be diffed; diff the volume commits it merged into');
    }
    const path = normalizeVolPath(c.req.query('path') ?? '/');
    hideLostFound(path);
    const res = await diffCommits(vol, from, to, {
      path, limit: clampInt(c.req.query('limit'), 1000, 1, 10_000), cursor: pin?.cursor,
    });
    c.header('X-Pt-Commit', to.id);
    return c.json({ ...res, next_cursor: pinDiffCursor(from.id, to.id, res.next_cursor) });
  }))

  // The size of a folder (its files' sizes summed, as a sub_path mount counts
  // it) against the folder-mount cap: can this folder be mounted?
  .get('/:v/files/usage', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_BLOCK_ONLY);
    const at = await refForRead(vol, c.req.query('at'));
    c.header('X-Pt-Commit', at.id);
    return c.json(await folderUsageOf(vol, at, c.req.query('path') ?? '/'));
  }))

  .get('/:v/files/stat', wrap(async (c) => {
    const vol = await loadVolume(c);
    // include=usage: a folder's size against the folder-mount cap (Disks).
    const want = includes(c, ['usage']);
    if (want.has('usage') && isSharedfs(vol)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_BLOCK_ONLY);
    if (isSharedfs(vol) && !blockRef(vol, c.req.query('at'))) {
      const path = normalizeVolPath(c.req.query('path'));
      const atQ = c.req.query('at');
      const r = await sfsFiles.stat(vol.id, `/${path}`, await sfsAt(vol, atQ));
      return c.json({ ...sfsEntryOut(r.entry), symlink_target: r.entry.symlink_target ?? null, version: r.entry.fp, commit_id: r.stamp, stamp: r.stamp });
    }
    const at = await refForRead(vol, c.req.query('at'));
    const path = normalizeVolPath(c.req.query('path'));
    hideLostFound(path);
    const res = await statFile(vol, at, path);
    c.header('X-Pt-Commit', at.id);
    return c.json(want.has('usage') ? { ...res, usage: await folderUsageOf(vol, at, c.req.query('path') ?? '/') } : res);
  }))

  .get('/:v/files/content', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol) && !blockRef(vol, c.req.query('at'))) {
      const path = normalizeVolPath(c.req.query('path'));
      const atQ = c.req.query('at');
      const range = sfsRange(usableRange(c.req.header('range')));
      const upstream = await sfsFiles.read(vol.id, `/${path}`, { at: await sfsAt(vol, atQ), ...(range ?? {}) });
      const size = Number(upstream.headers.get('x-sfs-size') ?? 0);
      const n = Number(upstream.headers.get('content-length') ?? 0);
      const headers = new Headers({ 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', etag: `"${upstream.headers.get('x-sfs-fp') ?? ''}"`, 'content-length': String(n) });
      if (range) headers.set('content-range', `bytes ${range.off}-${range.off + n - 1}/${size}`);
      countOut(vol.orgId, vol.id, n);
      return contentResponse(new Response(upstream.body, { status: range ? 206 : 200, headers: upstream.headers }), headers);
    }
    const at = await refForRead(vol, c.req.query('at'));
    const path = normalizeVolPath(c.req.query('path'));
    hideLostFound(path);
    // A Range header that is not one satisfiable-looking byte range is
    // ignored (the whole file), as HTTP says; only a real range past the end
    // is a 416, and that one says how long the file is.
    let upstream: Response;
    try {
      upstream = await readFile(vol, at, path, usableRange(c.req.header('range')));
    } catch (e) {
      if (!(e instanceof GatewayError) || e.status !== 416) throw e;
      const known = Number((e.extra as Record<string, unknown>)?.size);
      const size = Number.isSafeInteger(known) && known >= 0 ? known : await statFile(vol, at, path).then((s) => s.size, () => null);
      if (size !== null) c.header('Content-Range', `bytes */${size}`);
      return err(c, 416, 'range_not_satisfiable', 'the range starts past the end of the file', size !== null ? { size } : {});
    }
    const headers = new Headers({ 'content-type': 'application/octet-stream', 'x-pt-commit': at.id });
    for (const h of ['content-length', 'content-range', 'etag', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    countOut(vol.orgId, vol.id, Number(upstream.headers.get('content-length') ?? 0));
    return contentResponse(upstream, headers);
  }))

  .put('/:v/files/content', drainBeforeRefusal(wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const path = normalizeVolPath(c.req.query('path'));
    if (!path) return err(c, 400, 'bad_request', 'path must name a file, not the root');
    // The body is the file, so on_behalf_of and message come as query parameters.
    const said = attributionFromQuery((k) => c.req.query(k));
    if (isSharedfs(vol)) {
      assertNoSharedAttribution(said);
      return sharedfsPut(c, vol, path);
    }
    assertNotLostFound(path);
    const declared = c.req.header('content-length');
    const len = declared === undefined ? undefined : Number(declared);
    if (len !== undefined && (!Number.isFinite(len) || len > SINGLE_PUT_MAX_BYTES)) {
      return err(c, 413, 'payload_too_large', `a single write is capped at ${SINGLE_PUT_MAX_BYTES} bytes; use the upload protocol`,
        { limit: 'file_bytes', max: SINGLE_PUT_MAX_BYTES, max_bytes: SINGLE_PUT_MAX_BYTES, ...(Number.isFinite(len) ? { requested: len } : {}) });
    }
    const mode = parseModeParam(c.req.query('mode'));
    const overwrite = boolQ(c.req.query('overwrite'), true);
    // An overwrite frees the file it replaces; asked only when the write does not fit otherwise.
    let releaseFit = () => {};
    const fits = async (n: number) => { releaseFit = await assertFolderFits(vol, path, n, overwrite ? () => replacedSize(vol, path) : undefined); };
    // Before a byte is read: an undeclared length counts as the whole cap.
    const r = await withTransfer(vol.orgId, vol.id, len ?? SINGLE_PUT_MAX_BYTES, async () => {
      if (len !== undefined) await fits(len);
      // Without a declared length the body is buffered here, bounded by the cap.
      // A small body is buffered too: the gateway call can then be sent again
      // when its host is restarting, which a consumed stream cannot.
      let body: ReadableStream<Uint8Array> | Uint8Array;
      if (len === undefined || len <= BUFFERED_WRITE_MAX_BYTES) {
        // Read no further than the cap: a body with no Content-Length was
        // admitted at the cap and must not buffer past it (Bun's request cap
        // is 128 MiB).
        const buf = await readBytesCapped(c.req.raw, SINGLE_PUT_MAX_BYTES).catch((e) => {
          if (e instanceof JsonBodyTooLargeError) throw new VolConflict(413, 'payload_too_large', 'use the upload protocol', { limit: 'file_bytes', max: SINGLE_PUT_MAX_BYTES, max_bytes: SINGLE_PUT_MAX_BYTES });
          throw e;
        });
        if (len === undefined) await fits(buf.byteLength);
        body = buf;
      } else {
        body = c.req.raw.body ?? new Uint8Array();
      }
      // If-Match: the write lands only while the file is at that version (its
      // read ETag); otherwise 412 and nothing is written.
      const ifMatch = c.req.header('if-match');
      return withVolumeWriteSlot(vol.id, () => writeFile(vol, authorOf(auth, said), path, body, { overwrite, mode, contentLength: len, ...(ifMatch !== undefined ? { ifMatch } : {}) }));
    }, (w) => Number(w.extra.size ?? len ?? 0)).finally(() => releaseFit());
    await audit(c, 'volume.file.write', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, commit_id: r.commit_id, outcome: r.outcome } });
    const version = r.extra.version ?? r.commit_id;
    if (r.extra.version) c.header('ETag', `"${r.extra.version}"`);
    return c.json({ ...withoutExtra(r), path: `/${path}`, size: Number(r.extra.size ?? len ?? 0), version }, 201);
  })))

  .post('/:v/files/upload', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_BLOCK_ONLY);
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const body = await jsonObjectBody(c.req, { allowEmpty: false });
    const plan = normalizePlan(body);
    // Kept on the plan's intent until its commit lands.
    const said = attributionFromBody(body);
    // The commit the upload must land on: checked now and again at the commit.
    const baseId = baseIdField(body.base_id);
    // What the plan adds under each mounted folder (overwrites counted in full).
    const release = await assertPlanFits(vol, plan);
    const r = await planUpload(vol, plan, { attribution: said, ...(baseId ? { baseId } : {}) }).catch((e) => { release(); throw e; });
    holdPlan(vol.id, r.upload_id, release, r.expires_at);
    await audit(c, 'volume.upload.plan', { resourceType: 'volume', resourceId: vol.id, metadata: { upload_id: r.upload_id, files: plan.files.length, missing: r.missing.length } });
    return c.json(r);
  }))

  .get('/:v/files/upload', wrap(async (c) => c.json(await listUploads(await loadVolume(c)))))

  .delete('/:v/files/upload/:uploadId', wrap(async (c) => {
    const vol = await loadVolume(c);
    const r = await cancelUpload(vol, c.req.param('uploadId'));
    releasePlan(vol.id, c.req.param('uploadId'));
    await audit(c, 'volume.upload.cancel', { resourceType: 'volume', resourceId: vol.id, metadata: { upload_id: r.upload_id, staged_bytes: r.staged_bytes } });
    return c.json(r);
  }))

  .put('/:v/files/upload/:uploadId/blocks/:sha', wrap(async (c) => {
    const vol = await loadVolume(c);
    const sha = c.req.param('sha');
    if (!/^[0-9a-f]{64}$/.test(sha)) return err(c, 400, 'bad_request', 'block name must be a lowercase sha256');
    const codec = c.req.header('x-pt-block-codec') || undefined;
    if (codec && !BLOCK_CODECS.has(codec)) return err(c, 400, 'bad_request', `unknown block codec ${codec}`);
    const len = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(len) && len > BLOCK_MAX_BYTES) return err(c, 413, 'payload_too_large', 'a block is at most 1 MiB', { limit: 'file_bytes', max: BLOCK_MAX_BYTES, max_bytes: BLOCK_MAX_BYTES, requested: len });
    // Per-MiB data-plane traffic: one audit row per block would bury the log.
    c.set('audited' as any, true);
    await withTransfer(vol.orgId, vol.id, Number.isFinite(len) ? len : BLOCK_MAX_BYTES, async () => {
      // Admitted at 1 MiB, so read no more: a chunked body used to buffer up
      // to Bun's 128 MiB request cap per block while the transfer cap counted
      // 1 MiB, 128x past the bound vol/transfer.ts promises.
      const buf = await readBytesCapped(c.req.raw, BLOCK_MAX_BYTES).catch((e) => {
        if (e instanceof JsonBodyTooLargeError) throw new VolConflict(413, 'payload_too_large', 'a block is at most 1 MiB', { limit: 'file_bytes', max: BLOCK_MAX_BYTES, max_bytes: BLOCK_MAX_BYTES });
        throw e;
      });
      await putUploadBlock(vol, c.req.param('uploadId'), sha, buf, codec);
      return buf.byteLength;
    }, (n) => n);
    return c.body(null, 204);
  }))

  .post('/:v/files/upload/:uploadId/commit', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    // An empty body is {}; anything else must be a JSON object. When it names
    // on_behalf_of or message, its pair replaces the plan's whole. base_id:
    // land on that commit, on the head, or answer 409 head_moved.
    const body = await jsonObjectBody(cappedText(c.req.raw));
    const said = attributionFromBody(body);
    const baseId = baseIdField(body.base_id);
    const r = await withVolumeWriteSlot(vol.id, () => commitUpload(vol, authorOf(auth, said), c.req.param('uploadId'), baseId ? { baseId } : {})).finally(() => releasePlan(vol.id, c.req.param('uploadId')));
    await audit(c, 'volume.upload.commit', { resourceType: 'volume', resourceId: vol.id, metadata: { upload_id: c.req.param('uploadId'), commit_id: r.commit_id, files: r.files } });
    return c.json({ ...withoutExtra(r), files: r.files });
  }))

  .post('/:v/files/copy', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    if (isSharedfs(vol)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_BLOCK_ONLY);
    const blocked = await volumeSpendGate(c);
    if (blocked) return blocked;
    const b = await jsonObjectBody(cappedText(c.req.raw), { allowEmpty: false });
    const t = copyTarget(b);
    const said = attributionFromBody(b);
    const release = await assertTreeFits(vol, finalDst(t), t.src, { move: false }, (p) => sizeAtHead(vol, p));
    const r = await withVolumeWriteSlot(vol.id, () => mutateFiles(vol, authorOf(auth, said), [{ op: 'copy', ...t, recursive: boolField(b.recursive, 'recursive'), overwrite: boolField(b.overwrite, 'overwrite') }])).finally(release);
    await audit(c, 'volume.file.copy', { resourceType: 'volume', resourceId: vol.id, metadata: { src: b?.src, dst: b?.dst, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }))

  // A new (empty) folder, with any missing parents. Block: a one-folder
  // upload commit; shared: mkdir -p through the shared volume's file API.
  .post('/:v/files/folder', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const b = await jsonObjectBody(cappedText(c.req.raw), { allowEmpty: false });
    const path = normalizeVolPath(b.path);
    if (!path) return err(c, 400, 'bad_request', 'path must name a folder below the root');
    assertNotLostFound(path);
    const said = attributionFromBody(b);
    if (isSharedfs(vol)) {
      assertNoSharedAttribution(said);
      // The new folder's mode and modification time (unix ms), when given:
      // a drive copied between volumes keeps them.
      const attrs = {
        ...(b.mode !== undefined ? { mode: parseModeValue(b.mode, 'mode') } : {}),
        ...(b.mtime_ms !== undefined ? { mtimeMs: parseMtimeValue(b.mtime_ms, 'mtime_ms') } : {}),
      };
      const r = await sfsFiles.mkdir(vol.id, `/${path}`, attrs);
      await versionSharedfsWrite(vol.id, r.stamp, { changed: 1, deleted: 0 });
      await audit(c, 'volume.file.mkdir', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, stamp: r.stamp } });
      return c.json({ outcome: 'created', commit_id: r.stamp, stamp: r.stamp, path: `/${path}` }, 201);
    }
    const plan = normalizePlan({ overwrite: false, files: [], dirs: [`/${path}`] });
    const release = await assertPlanFits(vol, plan);
    try {
      const up = await planUpload(vol, plan, { attribution: said });
      const r = await withVolumeWriteSlot(vol.id, () => commitUpload(vol, authorOf(auth, said), up.upload_id));
      await audit(c, 'volume.file.mkdir', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, commit_id: r.commit_id } });
      // Like a file write, copy, move or removal, the answer names the commit
      // and does not repeat its on_behalf_of and message: history returns them.
      const { extra: _extra, on_behalf_of: _onBehalfOf, message: _message, ...res } = r;
      return c.json({ ...res, path: `/${path}` }, 201);
    } finally {
      release();
    }
  }))

  // A symbolic link. Shared volumes only: a block volume's files change by
  // commits, and its upload plan carries no links.
  .post('/:v/files/symlink', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (!isSharedfs(vol)) return err(c, 422, 'block_unsupported', SHAREDFS_ONLY);
    const b = await jsonObjectBody(cappedText(c.req.raw), { allowEmpty: false });
    const path = normalizeVolPath(b.path);
    if (!path) return err(c, 400, 'bad_request', 'path must name the link, not the root');
    assertNotLostFound(path);
    assertNoSharedAttribution(attributionFromBody(b));
    if (typeof b.target !== 'string' || b.target.length === 0 || Buffer.byteLength(b.target) > 4095 || b.target.includes('\0')) {
      return err(c, 400, 'bad_request', 'target must be 1 to 4095 bytes');
    }
    const mtimeMs = b.mtime_ms !== undefined ? parseMtimeValue(b.mtime_ms, 'mtime_ms') : undefined;
    const r = await sfsFiles.symlink(vol.id, `/${path}`, b.target, mtimeMs);
    await versionSharedfsWrite(vol.id, r.stamp, { changed: 1, deleted: 0 });
    await audit(c, 'volume.file.symlink', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, stamp: r.stamp } });
    return c.json({ outcome: 'created', commit_id: r.stamp, stamp: r.stamp, path: `/${path}` }, 201);
  }))

  // chmod and/or set the modification time of an existing file, folder or
  // link, without rewriting it. Shared volumes only (a block volume would
  // need a commit of the whole file).
  .patch('/:v/files', wrap(async (c) => {
    const vol = await loadVolume(c);
    if (!isSharedfs(vol)) return err(c, 422, 'block_unsupported', SHAREDFS_ONLY);
    const b = await jsonObjectBody(cappedText(c.req.raw), { allowEmpty: false });
    const path = normalizeVolPath(b.path);
    assertNotLostFound(path);
    assertNoSharedAttribution(attributionFromBody(b));
    const mode = b.mode !== undefined ? parseModeValue(b.mode, 'mode') : undefined;
    const mtimeMs = b.mtime_ms !== undefined ? parseMtimeValue(b.mtime_ms, 'mtime_ms') : undefined;
    if (!mode && !mtimeMs) return err(c, 400, 'bad_request', 'send mode (not 0) and/or mtime_ms');
    const r = await sfsFiles.setattr(vol.id, `/${path}`, { mode, mtimeMs });
    await versionSharedfsWrite(vol.id, r.stamp, { changed: 1, deleted: 0 });
    await audit(c, 'volume.file.attributes', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, stamp: r.stamp } });
    return c.json({ ...sfsEntryOut(r.entry), outcome: 'updated', commit_id: r.stamp, stamp: r.stamp, path: `/${path}` });
  }))

  .post('/:v/files/move', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    const b = await jsonObjectBody(cappedText(c.req.raw), { allowEmpty: false });
    const t = copyTarget(b);
    const said = attributionFromBody(b);
    if (isSharedfs(vol)) {
      assertNoSharedAttribution(said);
      const dst = finalDst(t);
      const r = await sfsFiles.move(vol.id, `/${t.src}`, `/${dst}`, boolField(b.overwrite, 'overwrite'));
      await versionSharedfsWrite(vol.id, r.stamp, { changed: 1, deleted: 1 });
      await audit(c, 'volume.file.move', { resourceType: 'volume', resourceId: vol.id, metadata: { src: b?.src, dst: b?.dst, stamp: r.stamp } });
      return c.json({ outcome: 'moved', commit_id: r.stamp, stamp: r.stamp, path: r.entry.path });
    }
    const release = await assertTreeFits(vol, finalDst(t), t.src, { move: true }, (p) => sizeAtHead(vol, p));
    const r = await withVolumeWriteSlot(vol.id, () => mutateFiles(vol, authorOf(auth, said), [{ op: 'move', ...t, overwrite: boolField(b.overwrite, 'overwrite') }])).finally(release);
    await audit(c, 'volume.file.move', { resourceType: 'volume', resourceId: vol.id, metadata: { src: b?.src, dst: b?.dst, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }))

  .delete('/:v/files', wrap(async (c) => {
    const auth = c.get('auth');
    const vol = await loadVolume(c);
    // Many paths of a block volume, removed in one commit: only a sender in
    // this process names them (internalRequest.ts; the S3 API's DeleteObjects).
    const together = internalRemovals(c.req.raw);
    if (together) {
      if (isSharedfs(vol)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_BLOCK_ONLY);
      const paths = together.map((p) => {
        const path = normalizeVolPath(p);
        if (!path) throw new VolConflict(400, 'bad_request', 'the volume root cannot be removed');
        assertNotLostFound(path);
        return path;
      });
      const r = await withVolumeWriteSlot(vol.id, () => removeFiles(vol, authorOf(auth, attributionFromQuery(() => undefined)), paths));
      await audit(c, 'volume.file.remove', { resourceType: 'volume', resourceId: vol.id, metadata: { paths: paths.length, commit_id: r.commitId } });
      return c.json({ outcome: 'removed', commit_id: r.commitId, kept: r.kept.map(apiPath) });
    }
    const path = normalizeVolPath(c.req.query('path'));
    const expected = c.req.header('x-pt-if-version');
    if (expected !== undefined && (!expected || boolQ(c.req.query('recursive')))) return err(c, 400, 'bad_request', 'expected a file version');
    if (!path) return err(c, 400, 'bad_request', 'the volume root cannot be removed');
    const said = attributionFromQuery((k) => c.req.query(k));
    if (isSharedfs(vol)) {
      assertNoSharedAttribution(said);
      const recursive = boolQ(c.req.query('recursive'));
      const r = await sfsFiles.remove(vol.id, `/${path}`, recursive, { expected });
      // a folder's removal counts the folder: what was in it is not known here
      await versionSharedfsWrite(vol.id, r.stamp, { changed: 0, deleted: 1, truncated: recursive });
      await audit(c, 'volume.file.remove', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, stamp: r.stamp } });
      return c.json({ outcome: 'removed', commit_id: r.stamp, stamp: r.stamp, path: `/${path}` });
    }
    assertNotLostFound(path);
    const r = await withVolumeWriteSlot(vol.id, () => expected
      ? removeIfVersion(vol, authorOf(auth, said), path, expected)
      : mutateFiles(vol, authorOf(auth, said), [{ op: 'remove', path, recursive: boolQ(c.req.query('recursive')) }]));
    await audit(c, 'volume.file.remove', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, commit_id: r.commit_id } });
    return c.json(withoutExtra(r));
  }));

/** An S3 configuration body, or a 400 naming what is wrong with it. */
// Never silently reinterpret an existing file or drop a key on concurrent
// configuration edits. The containment check runs in the UPDATE itself.
const retainMappings = (cfg: S3Config | null) =>
  sql`coalesce(${volumes.s3Config}->'mapped_keys', '[]'::jsonb) <@ ${JSON.stringify(cfg?.mapped_keys ?? [])}::jsonb`;
const mappingConflict = () => new VolConflict(409, 'conflict', 'keep all existing mapped_keys when updating S3 configuration');

async function checkMappingSlots(vol: VolumeRecord, keys?: string[]) {
  for (const key of keys ?? []) {
    if (vol.s3Config?.mapped_keys?.includes(key)) continue;
    const name = mappedName(key);
    try {
      if (isSharedfs(vol)) await sfsFiles.stat(vol.id, '/' + name);
      else await statFile(vol, await refForRead(vol, undefined), name);
    } catch (e) {
      if ((e instanceof VolConflict || e instanceof GatewayError) && e.status === 404) continue;
      throw e;
    }
    throw new VolConflict(409, 'conflict', 'a mapped key would shadow an existing volume entry');
  }
}

function parseS3ConfigOr400(v: unknown): S3Config | null {
  try {
    return parseS3Config(v);
  } catch (e) {
    if (e instanceof S3ConfigError) throw new VolConflict(400, 'bad_request', e.message);
    throw e;
  }
}

/**
 * PUT /:v/files/content on a shared volume: the body streams through to the
 * shared volume's file API, which writes it under a temporary name and
 * renames it into place, so a sandbox with the volume mounted sees the old
 * bytes or the new ones. overwrite=false refuses an existing file (409
 * path_exists); If-Match names the version (ETag) the file must still have.
 */
async function sharedfsPut(c: any, vol: VolumeRecord, path: string): Promise<Response> {
  const declared = c.req.header('content-length');
  const len = declared === undefined ? undefined : Number(declared);
  if (len !== undefined && (!Number.isSafeInteger(len) || len < 0)) return err(c, 400, 'bad_request', 'Content-Length must be a byte count');
  const mode = parseModeParam(c.req.query('mode'));
  // The file's modification time (unix ms), kept as given: a drive copied
  // between volumes keeps its files' mtimes. Absent = now.
  const mtimeQ = c.req.query('mtime_ms');
  const mtimeMs = mtimeQ === undefined ? undefined : parseMtimeValue(/^\d+$/.test(mtimeQ) ? Number(mtimeQ) : mtimeQ, 'mtime_ms');
  const overwrite = boolQ(c.req.query('overwrite'), true);
  const ifMatch = c.req.header('if-match')?.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  // '*' is any existing file: the file API checks it (and a version) in the
  // rename that installs the write, so a missing file is never created.
  if (c.req.header('if-match') !== undefined && (!ifMatch || ifMatch === 'absent')) return err(c, 412, 'precondition_failed', 'invalid file version');
  const cond = ifMatch ? ifMatch : overwrite ? undefined : 'absent';
  // Without a declared length the body is buffered, bounded by the block cap.
  const body: ReadableStream<Uint8Array> | Uint8Array = len === undefined
    ? await readBytesCapped(c.req.raw, SINGLE_PUT_MAX_BYTES).catch((e) => {
      if (e instanceof JsonBodyTooLargeError) throw new VolConflict(413, 'payload_too_large', 'send a Content-Length to write a larger file', { limit: 'file_bytes', max: SINGLE_PUT_MAX_BYTES, max_bytes: SINGLE_PUT_MAX_BYTES });
      throw e;
    })
    : (c.req.raw.body ?? new Uint8Array());
  const size = body instanceof Uint8Array ? body.byteLength : len!;
  await assertSharedfsRoom(vol, size);
  const r = await withTransfer(vol.orgId, vol.id, size, async () => {
    try {
      return await sfsFiles.put(vol.id, `/${path}`, body, { if: cond, mode, mtimeMs, mkdirs: true, size });
    } catch (e) {
      if (e instanceof VolConflict && e.code === 'precondition_failed' && cond === 'absent') {
        throw new VolConflict(409, 'path_exists', `/${path} already exists; pass overwrite=true to replace it`, { path: `/${path}`, paths: [`/${path}`] });
      }
      throw e;
    }
  }, () => size);
  await versionSharedfsWrite(vol.id, r.stamp, { changed: 1, deleted: 0 });
  await audit(c, 'volume.file.write', { resourceType: 'volume', resourceId: vol.id, metadata: { path: `/${path}`, stamp: r.stamp, outcome: 'written' } });
  c.header('ETag', `"${r.entry.fp}"`);
  return c.json({ outcome: 'written', commit_id: r.stamp, stamp: r.stamp, path: `/${path}`, size: Number(r.entry.size), version: r.entry.fp }, 201);
}

/**
 * The refusals a block volume's file write gives, before a shared volume's
 * write streams: a file bigger than the volume (413 file_too_large), an org
 * past its stored-bytes budget (403 quota_exceeded, scope org). A volume that
 * fills during the write answers 403 quota_exceeded from its quota (the
 * mounts' and this write's ENOSPC, vol/sharedfsFiles.ts).
 */
async function assertSharedfsRoom(vol: VolumeRecord, size: number): Promise<void> {
  const cap = volumeSizeCap(vol);
  if (cap > 0 && size > cap) {
    throw limitRefusal(413, 'file_too_large', 'file_bytes', { max: cap, requested: size }, `the file is ${size} bytes; one file holds at most ${cap}, the volume's size`);
  }
  const gib = volLimits(vol.orgId).volMaxStoredGiB;
  if (gib === null) return;
  const orgCap = gib * 1024 ** 3;
  const used = await orgStoredBytesForLimits(vol.orgId);
  if (used + size > orgCap) {
    throw new VolConflict(403, 'quota_exceeded', `the organization stores about ${used} bytes in volumes; its budget is ${orgCap}`,
      { limit: 'stored_bytes', scope: 'org', max: orgCap, bytes: used, used, requested: size });
  }
}

// A shared-volume write streams through (never buffered when its length is
// declared), so it has no cap of its own: the volume's size
// (assertSharedfsRoom) bounds it, from outside as from the control plane
// itself (a completed S3 multipart upload). This route is the one exempt from
// the 128 MiB request-body cap (requestBodyCap.ts); Bun's own cap is
// STREAMED_BODY_MAX_BYTES.

/** Routes a shared volume answers 422 on: they work on block commits. */
const SHAREDFS_BLOCK_ONLY = 'this works on Disks only; on a Drive write files with PUT /files/content and create folders with POST /files/folder';

/** Routes a block volume answers 422 on: they change a shared volume's files in place. */
const SHAREDFS_ONLY = 'this works on Drives only; a Disk changes by commits (PUT /files/content, the upload protocol)';

/**
 * Commit, pull, tag, restore and fork on a shared volume. The host's volume
 * daemon holds no writer for a shared mount, so a commit sent there would
 * come back as a detached mount (404), and the rest found no commit "head"
 * (404); the answer is given here instead.
 */
const SHAREDFS_NO_COMMITS = 'a Drive has no pull: every write is live on every mount already';

/**
 * A mount of a shared volume. Only such a mount is node-shared
 * (SHAREDFS_SHARE_COLUMNS); only then is the volume read, so a block mount's
 * commit costs no extra query.
 */
/** A shared volume's `at`: undefined for head, a stamp (a commit id) as it is, a tag resolved to its stamp. */
async function sfsAt(vol: VolumeRecord, atQ: string | undefined): Promise<string | undefined> {
  if (!atQ || atQ.toLowerCase() === 'head') return undefined;
  if (STAMP_RE.test(atQ)) return atQ;
  if (!validTagName(atQ)) throw new VolConflict(400, 'bad_request', 'at must be head, a commit id (a shared-volume stamp) or a tag');
  return (await sfsResolve(vol, atQ)).stamp ?? undefined;
}

async function isSharedfsMount(m: { volumeId: string; shareEffective: string | null }): Promise<boolean> {
  if (m.shareEffective !== 'node') return false;
  const [v] = await db.select({ fsType: volumes.fsType }).from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
  return isSharedfs(v);
}

/**
 * Whether a parked shared-volume attachment is in its running sandbox's guest.
 * A stop parks the row and a start leaves it parked (it only moves the row to
 * the host it boots on): the boot hands it to the guest as it stands
 * (vol/mounts.ts sharedfsBootEntry), a memory resume
 * brings the guest's share back with the image, and the row stays parked
 * until the host reports it mounted, a few seconds later. Only a host running
 * the shared-volume client is handed one (without it a required one refuses
 * the boot and an optional one is left out of it).
 */
async function parkedShareInGuest(m: { state: string; volumeId: string; shareEffective: string | null }, sbx: { state: string; hostId: string | null }): Promise<boolean> {
  if (m.state !== 'parked' || sbx.state !== 'running' || !sbx.hostId || !(await isSharedfsMount(m))) return false;
  // the one key, not the host's whole register metadata (dbEgress.guard.test.ts)
  const [h] = await db.select({ sharedfsV: sql<string | null>`${hosts.metadata}->>'sharedfsV'` }).from(hosts).where(eq(hosts.id, sbx.hostId)).limit(1);
  return hostSharedfsV({ metadata: { sharedfsV: h?.sharedfsV } }) >= 1;
}

/**
 * What a detach answers beside its commit when the folder can still refuse
 * writes: the command that opens it. The folder under a mounted Drive is closed
 * (immutable), and a conversion closes it under every mount of the volume, so
 * that no write lands beside the volume. Only the guest agent opens it, as it
 * takes a Drive off: nobody does for a Disk, or for a Drive that ended without
 * its guest.
 */
async function closedFolder(m: MountRow, takenOffInGuest: boolean): Promise<{ note?: string }> {
  const closed = m.shareEffective === 'node'
    ? !takenOffInGuest && m.state !== 'pending' && m.state !== 'failed'
    : (await db.execute(sql`SELECT 1 FROM volume_mounts m JOIN volume_convert_runs r ON r.volume_id = m.volume_id
        WHERE m.id = ${m.id} AND (r.finished_at IS NULL OR r.finished_at > m.created_at)`).catch(() => []) as unknown[]).length > 0;
  // To be pasted into a root shell, and whoever mounted the volume chose the path.
  const path = /^[\w./-]+$/.test(m.mountPath) ? m.mountPath : `'${m.mountPath.replaceAll("'", `'\\''`)}'`;
  return closed ? { note: `${m.mountPath} can still refuse writes (EPERM): the folder was closed so that nothing is written beside the volume. To open it, run as root in the sandbox: chattr -i ${path} (package e2fsprogs)` } : {};
}

/**
 * The answer to a held request whose commit (or pull) is still running: not a
 * failure, so `reason` says commit_pending (pull_pending). `code` stays
 * commit_failed, the retryable code every SDK already retries and polls on.
 */
function commitPending(message: string, extra: Record<string, unknown>, reason: 'commit_pending' | 'pull_pending' = 'commit_pending'): VolConflict {
  return new VolConflict(503, 'commit_failed', message, { reason, retryable: true, ...extra });
}

/**
 * A publish holds a client that did not ask for 202s this long in all, under
 * the server's 60 s idle timeout: an older SDK (70 s timeout) still gets the
 * typed retryable 503 with the command ids.
 */
const PUBLISH_WAIT_MS = 55_000;
/** The synchronous holds, for the test that keeps them under the edge's budget. */
export const COMMIT_HOLDS = {
  mountMs: COMMIT_HOLD_MS, mergeGraceMs: COMMIT_MERGE_GRACE_MS, mountIdleS: COMMIT_HOLD_IDLE_S, publishMs: PUBLISH_WAIT_MS, asyncMs: COMMIT_ASYNC_WAIT_MS,
} as const;
/** A publish poll names at most this many commands (one per mount). */
const MAX_MOUNTS_PER_VOLUME_POLL = 256;
/** One commit of a publish: a mount's own. */
type PublishJob = { mount_id: string; sandbox_id: string; command_id: string; base: string | null };

/**
 * Run `wait` with the request's idle timeout lifted to COMMIT_HOLD_IDLE_S
 * (responseStream.ts), so a wait past the server's 60 s still answers.
 */
async function holdingRequest<T>(c: any, wait: () => Promise<T>): Promise<T> {
  const restore = suspendServerIdleTimeout(c.env, c.req.raw, COMMIT_HOLD_IDLE_S);
  try {
    return await wait();
  } finally {
    restore(false);
  }
}

/**
 * HANDOFF WAITS IN FLIGHT, PER ORG, ON THIS CONTROL PLANE PROCESS. One wait
 * holds its request for up to 50 s and reads the main pool every 250 ms while
 * it does (vol/handoff.ts), and nothing bounded how many one org ran at once:
 * a script looping waitFor over many commits held as many pool readers as it
 * had requests open. Same in-memory counter as the audit log's reads
 * (api/audit.ts). A slot is released when the wait ends, however it ends; a
 * client that hangs up ends its wait at the next read, within one backstop.
 * PT_VOL_WAIT_PER_ORG_MAX, read per call (rateLimit.ts envInt), at least 1.
 */
const HANDOFF_WAITS_PER_ORG_DEFAULT = 8;
const handoffWaitsInFlight = new Map<string, number>();
export const handoffWaitsPerOrg = (): number => Math.max(1, envInt('PT_VOL_WAIT_PER_ORG_MAX', HANDOFF_WAITS_PER_ORG_DEFAULT));

export async function handoffWait(c: any, volumeId: string, mountId: string | null) {
  const commit = c.req.query('commit');
  if (!commit || !COMMIT_ID_RE.test(commit)) return err(c, 400, 'bad_request', 'commit must be a commit id of this volume');
  const raw = c.req.query('timeout');
  const secs = raw == null || raw === '' ? 30 : Number(raw);
  if (!Number.isFinite(secs) || secs < 0) return err(c, 400, 'bad_request', 'timeout is a number of seconds');
  const org = String(c.get('auth')?.orgId ?? '');
  const busy = handoffWaitsInFlight.get(org) ?? 0;
  const max = handoffWaitsPerOrg();
  if (busy >= max) {
    c.header('Retry-After', '1');
    return err(c, 429, 'rate_limited', `this organization already has ${max} volume waits in flight on this server; retry when one finishes`, { retry_after: 1 });
  }
  handoffWaitsInFlight.set(org, busy + 1);
  try {
    const r = await waitApplied(volumeId, commit, mountId, Math.min(secs * 1000, HANDOFF_MAX_WAIT_MS), c.req.raw?.signal);
    if (!r.applied) return c.json({ error: 'the commit was not applied before the timeout', code: 'wait_timeout', retryable: true, ...r }, 408);
    return c.json(r);
  } finally {
    const n = (handoffWaitsInFlight.get(org) ?? 1) - 1;
    if (n > 0) handoffWaitsInFlight.set(org, n); else handoffWaitsInFlight.delete(org);
  }
}

/**
 * The API commit command for this mount: one the host has not yet picked up,
 * or a new one. A commit promises the writes made before it was asked for,
 * so a request may only join a commit that cannot have frozen the guest yet:
 * one still pending (picked_at unset; the host sets it as it takes the
 * command, before anything freezes). A commit already running gets one
 * follow-up, and every request until the host takes that follow-up joins it.
 * The advisory lock makes two requests racing here agree on one row.
 */
async function apiCommitCommand(sbx: { id: string; hostId: string }, commitMountId: string): Promise<{ cmdId: string; joined: boolean }> {
  const out = await db.transaction(async (tx: any) => {
    // The lock, then one statement that joins a pending commit or enqueues a
    // new one, both in one round trip. inOrder puts the lock first on the
    // transaction's connection, so the enqueue runs once the lock is held,
    // and its check and insert share one snapshot.
    const [locked] = inOrder(tx, [sql`SELECT pg_advisory_xact_lock(hashtextextended(${`volume.commit:${commitMountId}`}, 0))`]);
    const [, enq] = await Promise.all([locked, enqueueHostCommandUnless(
      { hostId: sbx.hostId, sandboxId: sbx.id, op: 'volume.commit', payload: { sandboxId: sbx.id, mountId: commitMountId, reason: 'api' } }, tx,
      sql`SELECT id FROM host_commands
           WHERE sandbox_id = ${sbx.id} AND host_id = ${sbx.hostId} AND op = 'volume.commit'
             AND status = 'pending' AND picked_at IS NULL
             AND payload->>'mountId' = ${commitMountId} AND payload->>'reason' = 'api'
           ORDER BY created_at DESC LIMIT 1`,
    )]);
    return { cmdId: enq.id, joined: enq.joined };
  });
  if (!out.joined) wakeHost(sbx.hostId);
  return out;
}

/** `Prefer: respond-async[, wait=N]` (RFC 7240): answer 202 once N seconds (capped) pass. */
function preferAsync(c: any): { async: boolean; waitMs: number } {
  const prefs = String(c.req.header('prefer') ?? '').toLowerCase().split(',').map((p) => p.trim());
  if (!prefs.includes('respond-async')) return { async: false, waitMs: COMMIT_HOLD_MS };
  const n = Number(prefs.find((p) => p.startsWith('wait='))?.slice(5));
  return { async: true, waitMs: Number.isFinite(n) && n >= 0 ? Math.min(n * 1000, COMMIT_ASYNC_WAIT_MS) : COMMIT_ASYNC_WAIT_MS };
}

// ── /v1/sandboxes/{id}/volumes ─────────────────────────────────────────────

/** The sandbox row runtimeVolumeGate read for this request, for loadSandbox. */
const GATE_SBX = 'volumes.gateSandbox';

/**
 * The caller's whole sandbox row, read at most once per request: on a POST the
 * gates (sealedVolumeGate, runtimeVolumeGate) read it first and the handler
 * takes it from here.
 */
async function sandboxRow(c: any) {
  const id = c.req.param('id');
  const gated = c.get(GATE_SBX) as typeof sandboxes.$inferSelect | undefined;
  if (gated?.id === id) return gated;
  const auth = c.get('auth') as AuthCtx;
  const [sbx] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
  if (sbx) c.set(GATE_SBX, sbx);
  return sbx;
}

async function loadSandbox(c: any) {
  const sbx = await sandboxRow(c);
  if (!sbx || sbx.deletedAt) throw new VolConflict(404, 'sandbox_not_found', 'sandbox not found');
  return sbx;
}

/** What a sandbox that runs an app mounts is its release's to say, not a caller's. */
async function notAnAppVm(sbx: typeof sandboxes.$inferSelect): Promise<void> {
  const app = await (await import('../apps/platform')).appOfVm(sbx);
  if (app) throw new VolConflict(409, 'managed_by_app', `this sandbox runs an app: change the app's volumes instead (PATCH /v1/apps/${app})`, { app_id: app });
}

/**
 * `{mount}`: a mount id, or an absolute mount path URL-encoded as one segment
 * (%2Fdata). The router has already decoded it once; decoding again would turn
 * a literal '%' in a path into something else.
 */
function mountParam(c: any): string {
  return c.req.param('mount') as string;
}

/**
 * Turn a failed host command into the API error the host named in
 * `result.code`. Only a coded refusal carries the host's own message: those
 * are written for the caller. Anything else is an error string from the
 * host's plumbing (the hypervisor, the volume daemon, the guest agent) and
 * stays in the command row for operators; the caller gets what to do next.
 */
// ── attach replay ─────────────────────────────────────────────────────────

type AttachSpec = { volumeId: string; mountPath: string; subPath: string; readOnly: boolean; pinnedCommitId: string | null; share?: ShareMode };

/** Attach states a replay answers with; one unmounting or unflushed is leaving, so a new attach is a clash. */
const REPLAYABLE_STATES = new Set(['pending', 'mounted', 'pulling']);

/**
 * Whether a live mount row is exactly the attach being asked for. The share
 * compared is the one REQUESTED (an absent one reads as "private"), not the
 * effective one: a node request that fell back to private is still a node
 * request, and its retry replays.
 */
export function sameMountSpec(row: Pick<MountRow, 'volumeId' | 'mountPath' | 'subPath' | 'readOnly' | 'pinnedCommitId' | 'state'> & Partial<Pick<MountRow, 'shareRequested'>>, want: AttachSpec): boolean {
  return REPLAYABLE_STATES.has(row.state) && row.volumeId === want.volumeId && row.mountPath === want.mountPath
    && (row.subPath ?? '') === want.subPath && row.readOnly === want.readOnly && (row.pinnedCommitId ?? null) === want.pinnedCommitId
    && requestedShare(row.shareRequested) === requestedShare(want.share);
}

/**
 * The pre-check before prepareMounts: resolves the request's volume and ref
 * the way prepareMounts would, without its waits. A ref that has moved since
 * the first attach (a retagged tag) is a different mount, so it still clashes.
 */
async function isSameAttach(orgId: string, row: MountRow, req: { volume: string; subdir: string; readOnly: boolean; ref?: string; share?: ShareMode; required?: boolean }): Promise<boolean> {
  // A held optional mount (retry_at set) answers a retry of the same optional
  // attach; a required one takes its path over instead (the attach below).
  if (isHeld(row) && req.required !== false) return false;
  if (!REPLAYABLE_STATES.has(row.state) && !isHeld(row)) return false;
  const vol = await resolveVolume(orgId, req.volume);
  if (!vol || vol.id !== row.volumeId) return false;
  const pinned = req.ref ? (await resolveRef(vol, req.ref))?.id ?? null : null;
  if (req.ref && !pinned) return false;
  if (isHeld(row)) {
    return row.volumeId === vol.id && (row.subPath ?? '') === req.subdir && row.readOnly === req.readOnly
      && requestedShare(row.shareRequested) === requestedShare(req.share);
  }
  return sameMountSpec(row, { volumeId: vol.id, mountPath: row.mountPath, subPath: req.subdir, readOnly: req.readOnly, pinnedCommitId: pinned, share: req.share });
}

/**
 * The command a replayed attach waits on: the mount's own, while it is still
 * pending. A mounted row is the answer as it stands, whatever its commandId
 * names. That is not always the attach: a detach keeps its command on the row
 * after it gives up (gc.ts settleStuckMountCommands), and waiting on that
 * failed detach answered every attach of the same volume at the same path 503
 * "could not be attached; retry" while the mount sat there attached (rig
 * 2026-11-02, a host agent restarted mid-detach).
 */
function attachCommandOf(row: Pick<MountRow, 'state' | 'commandId'>): string | null {
  return row.state === 'mounted' ? null : (row.commandId ?? null);
}

/** Waits on the mount's command and answers: 201 a new mount, 200 a replayed one, 202 either still pending. */
async function answerAttach(c: any, mountId: string, cmdId: string | null, replayed: boolean, clock?: PhaseClock) {
  const cmd = cmdId ? await waitForCommand(cmdId, MOUNT_WAIT_MS) : null;
  clock?.mark('host');
  // A done completion hands over the mount row it read in its own commit
  // (vol/hostApi.ts mountLandedStatements): no read back.
  const landed = cmd ? await landedMountOf(cmd, mountId) : undefined;
  let [row] = landed ? [landed] : await mountsWithNames(eq(volumeMounts.id, mountId));
  // An optional mount the host could not attach is held (optionalMounts.ts
  // holdAfterHostFailure, run as the completion lands), not failed: 202 with it.
  if (cmd?.status === 'failed' && row && row.required === false) return c.json(row, 202);
  if (cmd?.status === 'failed') throw hostFailure(cmd, 'unavailable');
  // The completion is also the mounted report, written just after the
  // command's own row: a wait that saw the command done on its backstop
  // re-read can be a moment ahead of it.
  if (cmd?.status === 'done' && row?.state === 'pending') {
    row = (await waitUntil(mountKey(mountId), 2_000, async () => {
      const [r] = await mountsWithNames(eq(volumeMounts.id, mountId));
      return r && r.state !== 'pending' ? r : null;
    })) ?? row;
  }
  if (clock) { clock.mark('answer'); console.log(`[attach-timing] ${mountId} ${clock.line()}`); }
  const settled = cmd?.status === 'done' || (!cmdId && row?.state === 'mounted');
  return c.json(row, settled ? (replayed ? 200 : 201) : 202);
}

const DETACH_SETTLE_MS = 2_000;

/** Wait (bounded) until the mount row is no longer in `state` for this command: the completion that
 * moves it runs after the command's status is visible. One read when it already has. */
async function rowLeft(mountId: string, commandId: string, state: string, ms: number): Promise<void> {
  for (const until = Date.now() + ms; ;) {
    const [r] = await db.select({ state: volumeMounts.state, commandId: volumeMounts.commandId })
      .from(volumeMounts).where(eq(volumeMounts.id, mountId)).limit(1);
    if (!r || r.state !== state || r.commandId !== commandId || Date.now() >= until) return;
    await Bun.sleep(25);
  }
}

function hostFailure(cmd: { result: unknown; errorMessage: string | null }, fallback: 'commit_failed' | 'unavailable'): VolConflict {
  const r = (cmd.result ?? {}) as Record<string, any>;
  const msg = cmd.errorMessage ?? r.error ?? 'the host could not complete the volume operation';
  switch (r.code) {
    case 'volume_busy': return new VolConflict(409, 'volume_busy', msg, { holders: Array.isArray(r.holders) ? r.holders : [] });
    case 'read_only_mount': return new VolConflict(409, 'read_only_mount', msg);
    case 'template_lacks_volume_support': return new VolConflict(409, 'template_lacks_volume_support', msg);
    // The guest refused the mount path itself: the caller picks another.
    // (The host's message is "<code>: <what the guest said>".)
    case 'mount_path_in_use': return new VolConflict(409, 'path_exists', `${stripCode(msg, r.code)}; mount the volume at another path`);
    case 'mount_path_not_directory': return new VolConflict(409, 'not_a_directory', stripCode(msg, r.code));
    case 'mount_path_invalid': return new VolConflict(400, 'bad_request', stripCode(msg, r.code));
    // A detach, stop or delete took the mount while this command waited.
    case 'mount_gone': return new VolConflict(404, 'mount_not_found', 'the mount was detached, or its sandbox stopped, while the operation waited');
    case 'commit_failed': return new VolConflict(503, 'commit_failed', 'the commit did not complete; retry', { retryable: true });
    // The guest did not answer the detach's unmount, before anything changed
    // (host-agent vol_attach.go volCmdUnmount): the mount stays attached and
    // mounted (vol/hostApi.ts, a refused detach), so a retry sends it again.
    case 'guest_unavailable': return new VolConflict(503, 'guest_unavailable', 'the sandbox did not answer the unmount; the volume is still attached and nothing changed; retry the detach', { retryable: true, retry_after: 5 });
    // A detach the host's volume daemon could not take yet (vol/hostApi.ts sends it again).
    case 'volume_unavailable': return new VolConflict(503, 'unavailable', 'the volume service on the sandbox\'s host is restarting; the detach is retried by itself', { retryable: true, retry_after: 10 });
    default: return fallback === 'commit_failed'
      ? new VolConflict(503, 'commit_failed', 'the volume operation did not complete; retry', { retryable: true })
      : new VolConflict(503, 'unavailable', 'the volume could not be attached; retry', { retryable: true });
  }
}

const stripCode = (msg: string, code: string) => (msg.startsWith(`${code}: `) ? msg.slice(code.length + 2) : msg);

/**
 * The commit this mount landed during a discarding detach, if any. A commit
 * already running when the detach arrived finishes before the device closes;
 * the answer names it rather than claim nothing was committed.
 */
async function commitLandedSince(m: { id: string; volumeId: string }, since: Date): Promise<CommitResultApi | null> {
  const [row] = await db.select({ id: volumeCommits.id, onHead: volumeCommits.onHead }).from(volumeCommits)
    .where(and(eq(volumeCommits.volumeId, m.volumeId), eq(volumeCommits.mountId, m.id), gte(volumeCommits.createdAt, since)))
    .orderBy(desc(volumeCommits.createdAt)).limit(1);
  if (!row) return null;
  const [vol] = await db.select({ head: volumes.headCommitId }).from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
  return toCommitResult({ commit_id: row.id, outcome: row.onHead ? 'fast' : 'queued', head_commit_id: vol?.head ?? row.id });
}

/**
 * HostCommitResult → CommitResult, waiting for the merge when the commit was
 * queued: up to 30 s, and never past `deadline` (epoch ms) when given. A merge
 * not done by then answers the queued outcome with the commit's id.
 */
async function hostCommitToApi(volumeId: string, r: any, deadline?: number): Promise<CommitResultApi | null> {
  if (!r || !r.commitId) return null;
  const base = toCommitResult({
    commit_id: r.commitId, outcome: r.outcome, head_commit_id: r.headCommitId,
    overwritten: splitOverwritten(r.overwritten).overwritten, skipped: splitOverwritten(r.skipped).skipped,
    overwritten_count: r.overwrittenCount ?? 0, duration_ms: r.durationMs ?? 0,
  });
  let out: CommitResultApi = base;
  if (base.outcome === 'queued' && r.mergeJobId) {
    const waitMs = deadline === undefined ? MERGE_WAIT_MS : Math.min(MERGE_WAIT_MS, Math.max(0, deadline - Date.now()));
    const merged = await awaitMerge(volumeId, r.mergeJobId, r.commitId, waitMs);
    if (merged) out = { ...base, ...merged };
  }
  // The host names the head it knew when it committed, which can be older
  // than the commit the mount now sits on: answer with the head as it is.
  return { ...out, head_commit_id: (await currentHead(volumeId)) ?? out.head_commit_id };
}

async function enqueueTx(hostId: string, sandboxId: string, op: string, payload: unknown, tx: any): Promise<string> {
  return enqueueHostCommand({ hostId, sandboxId, op, payload } as any, tx);
}

/**
 * A runtime that declares volumes:false (a cell) gets its 501 here. The gate in
 * sandboxesRoute never sees these paths: this router is registered first
 * (server.ts), so `volumes: false` was declared and enforced nowhere, and an
 * attach to a cell enqueued a real mount. POST only (attach, commit, pull):
 * a GET lists nothing for such a sandbox, and DELETE stays open so a mount made
 * before this refusal can still be taken off.
 */
async function runtimeVolumeGate(c: any, next: () => Promise<void>) {
  if (c.req.method !== 'POST') return next();
  // The whole row: the handler takes it from here instead of reading it again.
  // sealedVolumeGate may have read it already in this request.
  const sbx = await sandboxRow(c);
  if (!sbx) return next(); // the route's own 404
  const refusal = runtimeRefusal(`/${c.req.param('id')}/volumes`, sbx.runtime);
  if (refusal) return c.json(refusal.body, refusal.status);
  return next();
}

// A sealed browser's sandbox (browsers/sealedSandbox.ts) takes no volume: attach, detach, commit, pull
// and the layout are refused for every key. Before the other gates, which may answer first otherwise.
async function sealedVolumeGate(c: any, next: () => Promise<void>) {
  const id = c.req.param('id');
  const what = sealedRouteFor(c.req.method, c.req.path.slice(c.req.path.indexOf('/' + id)));
  if (!what) return next();
  const auth = c.get('auth') as AuthCtx;
  // The whole row on a POST: runtimeVolumeGate and the handler take it from
  // here (sandboxRow) instead of reading it again. Other methods need only the
  // metadata.
  const [sbx] = c.req.method === 'POST' ? [await sandboxRow(c)]
    : await db.select({ metadata: sandboxes.metadata }).from(sandboxes)
      .where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
  // A warm-pool browser's sandbox is no caller's until claimed: not found, as on every other route.
  if (sbx && pooledBrowserSandbox(sbx.metadata)) return c.json({ error: 'sandbox not found', code: 'not_found' }, 404);
  if (!sbx || !(await browserSandboxSealed(id, sbx.metadata, { touch: true }))) return next(); // the route's own answer
  const refusal = sealedRefusal(what);
  await audit(c, 'sandbox.sealed_refused', { resourceType: 'sandbox', resourceId: id, status: 'denied', metadata: { code: refusal.body.code, what } });
  return c.json(refusal.body, refusal.status);
}

export const sandboxVolumesRoute = new Hono<Env>()
  .use('/:id/volumes/*', markDeprecated)
  .use('/:id/volumes', sealedVolumeGate)
  .use('/:id/volumes/*', sealedVolumeGate)
  .use('/:id/layout', sealedVolumeGate)
  .use('/:id/volumes', volumeGate)
  .use('/:id/volumes/*', volumeGate)
  .use('/:id/volumes', runtimeVolumeGate)
  .use('/:id/volumes/*', runtimeVolumeGate)

  .get('/:id/volumes', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    return c.json({ mounts: await mountsWithNames(and(eq(volumeMounts.sandboxId, sbx.id), isNull(volumeMounts.unmountedAt))) });
  }))

  .get('/:id/volumes/:mount', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'mount_not_found', `sandbox ${sbx.id} has no volume mount ${JSON.stringify(mountParam(c))}`);
    const [row] = await mountsWithNames(eq(volumeMounts.id, m.id));
    return c.json(row);
  }))

  .post('/:id/volumes/:mount', wrap(async (c) => {
    const clock = createPhaseClock();
    const auth = c.get('auth');
    const sbx = await loadSandbox(c);
    const body = await jsonObjectBody(c.req);
    const readOnly = boolField(body.read_only, 'read_only');
    const raw = mountParam(c);
    if (raw.startsWith('/') && typeof body?.mount_path === 'string' && body.mount_path !== raw) {
      return err(c, 400, 'bad_request', 'the mount path in the URL and mount_path in the body disagree');
    }
    const mountPath = validateGuestMountPath(raw.startsWith('/') ? raw : body?.mount_path);
    if (sbx.state !== 'running' || !sbx.hostId) return err(c, 409, 'sandbox_not_running', 'sandbox is not running');
    if (typeof body?.volume !== 'string' || !body.volume) return err(c, 400, 'bad_request', 'volume is required');
    if (body?.exclusive !== undefined && body.exclusive !== false) {
      return err(c, 400, 'bad_request', 'an exclusive mount is made by the create (volumes: {"/work": {"volume": "<name>", "exclusive": true}}), never attached to a running sandbox');
    }
    if (!mountScopeAllowed(auth, [{ readOnly: readOnly }])) {
      const required = `volumes:${readOnly ? 'read' : 'write'}`;
      return c.json({ error: `mounting a volume needs the ${required} scope`, code: 'insufficient_scope', required }, 403);
    }
    clock.mark('load');
    // Independent reads, in flight together; each is still decided in the
    // order the checks below make.
    const liveP = findSandboxMount(sbx.id, mountPath);
    const hostP = hostVolFacts(sbx.hostId);
    const ownP = notAnAppVm(sbx);
    liveP.catch(() => {}); hostP.catch(() => {}); ownP.catch(() => {});
    if ((await templateVolumeSupport(sbx.templateId)) === false) {
      return err(c, 409, 'template_lacks_volume_support', "this sandbox's template was built before volumes were available; build a new template from any image (for example `pt template build my-template --image ubuntu:24.04 --wait`) and create the sandbox from it; see the Templates docs", { template_id: sbx.templateId });
    }
    await ownP;
    const ref = mountRef(body.ref, readOnly, 'ref');
    const subdir = normalizeSubdir(body.subdir);
    const share = parseShare(body.share);
    const shareFallback = parseShareFallback(body.share_fallback);
    // required: false (vol/optionalMounts.ts): an attach that cannot be
    // prepared answers 202 with the mount held pending or failed, and the
    // control plane attaches it once it can.
    const required = boolField(body.required, 'required', true);
    const spec: MountSpec = {
      mountPath, volume: body.volume, readOnly, subdir, ...(ref ? { ref } : {}), ...(share ? { share } : {}), ...(shareFallback ? { shareFallback } : {}),
      ...(required ? {} : { required: false }),
    };
    // A retry of an attach that already landed (its response lost to a dropped
    // connection, a timeout or a 503) answers with that mount, before
    // prepareMounts pays the departing-writer and sub_path waits again.
    clock.mark('caps');
    const live = await liveP;
    clock.mark('replay');
    if (live && await isSameAttach(auth.orgId, live, { volume: body.volume, subdir, readOnly, ref, share, required })) {
      return answerAttach(c, live.id, attachCommandOf(live), true);
    }
    const set = await prepareMountSet(auth.orgId, [spec], { subimageWaitMs: MOUNT_WAIT_MS, mayCreateSubdirs: mayWriteVolumes(auth) });
    clock.mark('prepare');
    let prepared: PreparedMount | undefined = set.prepared[0];
    let held: HeldMount | undefined = set.held[0];
    const hostFacts = await hostP;
    if (prepared && !hostMountsWith(hostFacts, prepared.vol.storageConfigFingerprint)) {
      const why = "this sandbox's host cannot mount this volume; stop and start the sandbox to move it to a host that can";
      if (required) return err(c, 409, 'conflict', why);
      held = await holdFor(auth.orgId, spec, withHoldCode(new VolConflict(409, 'conflict', why), 'host_cannot_mount'), mayWriteVolumes(auth));
      prepared = undefined;
    }
    // A shared volume is served by the host's shared-volume client: a host
    // without one cannot attach it (sharedfsBootEntry refuses it at boot too).
    if (prepared?.sharedfs && !hostServesSharedfs(hostFacts)) {
      const why = "this sandbox's host does not serve Drives right now; retry, or attach it with \"required\": false";
      if (required) return err(c, 503, 'sharedfs_unavailable', why, { retryable: true, retry_after: 30 });
      held = await holdFor(auth.orgId, spec, withHoldCode(new VolConflict(503, 'sharedfs_unavailable', why), 'host_cannot_mount'), mayWriteVolumes(auth));
      prepared = undefined;
    }
    // A guest whose agent predates shared volumes answers every share attach
    // 'unknown op' and no retry changes it: refused here, required or not,
    // like a template without volumes, never sent to the host to fail.
    if (prepared?.sharedfs && !(await guestCanShare(sbx.id, sbx.templateId))) {
      return err(c, 409, GUEST_LACKS_SHARE as any, GUEST_LACKS_SHARE_MSG, { template_id: sbx.templateId });
    }
    // An optional attach whose volume does not resolve has no row to hold.
    if (held && !held.vol) return err(c, (held.cause as any)?.status ?? 404, held.code as any, held.error, (held.cause as any)?.extra);
    clock.mark('hostcheck');
    const maxPrivate = volLimits(auth.orgId).volMaxMountsPerSandbox;
    const { leaveMove, pathsInMove } = await import('../vol/driveToShared');
    let hostId = '';
    // Retrying the whole transaction on a dropped connection is safe because
    // of the replay check inside it: a first try whose COMMIT landed before
    // the drop leaves its row, and the second try answers with that row.
    // Pipelined (db/pipeline.ts): the statements go out in batches, in the
    // order they ran when each was awaited, so the server runs them in that
    // order under the same locks; the attach waits four round trips to the
    // database, not ten. A refusal found in a batch's answers throws, and the
    // transaction rolls back whatever that batch wrote.
    const out = await withRetry(() => pipelinedTransaction(db, async (tx: any) => {
      // The live rows are read once the sandbox row is locked: the server
      // runs the second statement after the first, and the third after it.
      const [[locked], liveFirst, moving] = await tx.send([
        tx.select().from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1).for('update'),
        tx.select().from(volumeMounts).where(and(eq(volumeMounts.sandboxId, sbx.id), isNull(volumeMounts.unmountedAt))),
        pathsInMove(sbx.id),
      ]);
      if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) throw new VolConflict(409, 'sandbox_not_running', 'sandbox is not running');
      let liveRows = liveFirst;
      // A mount that a change of its volume's type has off for a moment keeps
      // its path: with another one there it could not be put back.
      const off = moving.find((m: any) => volumeMountPathsOverlap(m.path, mountPath) && !liveRows.some((r: any) => r.mountPath === m.path));
      if (off) throw new VolConflict(503, 'volume_converting', `the volume at ${off.path} is changing storage type and its mount is off for a moment; retry the attach`, { retryable: true, retry_after: 5 });
      // A held optional mount at this path is a request, not a device: this
      // attach takes the path over (a required attach, or a different one).
      const heldHere = liveRows.find((m: any) => isHeld(m) && volumeMountPathsOverlap(m.mountPath, mountPath));
      // The same optional attach racing itself (both missed isSameAttach)
      // answers with the first one's held row; any other attach replaces it.
      const sameHeld = !!heldHere && !!held && !required && heldHere.mountPath === mountPath && heldHere.volumeId === held.vol!.id
        && (heldHere.subPath ?? '') === subdir && heldHere.readOnly === readOnly && requestedShare(heldHere.shareRequested) === requestedShare(share);
      if (heldHere && !sameHeld) {
        await leaveMove(tx, heldHere);
        await tx.update(volumeMounts).set({ state: 'unmounted', unmountedAt: new Date(), retryAt: null, updatedAt: new Date() })
          .where(and(eq(volumeMounts.id, heldHere.id), isNull(volumeMounts.unmountedAt)));
        liveRows = liveRows.filter((m: any) => m.id !== heldHere.id);
      }
      if (liveRows.length >= MAX_MOUNTS_PER_SANDBOX) throw new VolConflict(403, 'quota_exceeded', `a sandbox may have at most ${MAX_MOUNTS_PER_SANDBOX} volume mounts`, { limit: 'total_mounts', max: MAX_MOUNTS_PER_SANDBOX });
      if (held) {
        // Held: a row and no host command; the retry loop attaches it.
        if (sameHeld) return { row: heldHere, cmd: null as string | null, replayed: true };
        const clashHeld = liveRows.find((m: any) => volumeMountPathsOverlap(m.mountPath, mountPath));
        if (clashHeld) throw new VolConflict(409, 'path_exists', `mount path ${mountPath} is used by ${clashHeld.mountPath}`, { path: clashHeld.mountPath });
        const [row] = await tx.insert(volumeMounts).values(heldRowValues(held, sbx.id, auth.orgId, locked.hostId)).returning();
        return { row, cmd: null as string | null, replayed: false };
      }
      const clash = liveRows.find((m: any) => volumeMountPathsOverlap(m.mountPath, mountPath));
      // The same attach racing itself (a client retry while the first is in
      // flight): the sandbox row lock serialized them, so this one sees the
      // first one's row and answers with it rather than a 409.
      if (clash && !isHeld(clash) && sameMountSpec(clash, { volumeId: prepared!.vol.id, mountPath, subPath: prepared!.subPath, readOnly: prepared!.readOnly, pinnedCommitId: prepared!.pinnedCommitId ?? null, share })) {
        return { row: clash, cmd: attachCommandOf(clash), replayed: true };
      }
      if (clash) throw new VolConflict(409, 'path_exists', `mount path ${mountPath} is used by ${clash.mountPath}`, { path: clash.mountPath });
      // A volume some sandbox boots from, or mounts exclusively, has one
      // writer: rechecked under the lock a create takes for it
      // (assertAttachBeside, in one batch). A shared volume (vol/sharedfs.ts)
      // is always a share from the host's client mount, and takes a writer
      // slot when writable (admitSharedfsWriter, in the same batch, its lock
      // after the ownership release as before). A block mount is private
      // whatever `share` says, and counts toward the private cap.
      //
      // The mount row, its host command, the command's id on the row and the
      // COMMIT go out in the same batch, behind the checks: the server runs
      // them after the checks, under the same locks, as when each was
      // awaited. Each check refuses in SQL too (refuseInSql: its statement
      // fails), so a refusal aborts the transaction and the COMMIT behind it
      // rolls everything back; `check` judges the answers and that failure
      // first, so the caller sees the refusal, never a later statement's own
      // error (the insert's, its volume gone outright). The private cap is
      // known before the batch (liveRows): a sandbox at it sends its checks
      // alone, so a refusal they give still comes first, and is refused.
      const { attachBesideChecks, releaseOwnershipQuery } = await import('../vol/rootVolume');
      const beside = attachBesideChecks(prepared!.vol, { refuseInSql: true, pinned: !!prepared!.pinnedCommitId });
      const release = prepared!.vol.deleteWithSandbox !== false ? [releaseOwnershipQuery(tx, prepared!.vol.id)] : [];
      const writers = prepared!.sharedfs ? sharedfsWriterChecks(prepared!.vol.id, prepared!.readOnly, [], { refuseInSql: true }) : null;
      // The image it was prepared with is still its version's (a redaction may
      // have scrubbed it): read behind the ownership UPDATE of the volume row,
      // never ahead of it (mounts.ts mountedImages), and refused in SQL like
      // the checks before it.
      const images = mountedImagesChecks(mountedImages([prepared!]), { refuseInSql: true });
      const shareCols = prepared!.sharedfs ? { ...SHAREDFS_SHARE_COLUMNS } : shareColumns(share);
      const privateFull = runsPrivate(shareCols) && liveRows.filter(runsPrivate).length >= maxPrivate;
      const values = {
        id: newMountId(), volumeId: prepared!.vol.id, orgId: auth.orgId, sandboxId: sbx.id, hostId: locked.hostId, mountPath,
        subPath: prepared!.subPath, readOnly: prepared!.readOnly, generation: 1, baseCommitId: prepared!.sharedfs ? null : prepared!.baseCommitId,
        mountedCommitId: prepared!.sharedfs ? null : prepared!.commit.commitId, pinnedCommitId: prepared!.pinnedCommitId ?? null, state: 'pending' as const,
        ...(required ? {} : { required: false }),
        ...shareCols,
      };
      // The row as the insert writes it (its columns' defaults for the rest):
      // what the host command's payload is built from.
      const asInserted = { exclusive: false, required: true, rpoTargetOverrideS: null, ...values, subPath: values.subPath ?? '' } as any;
      // A shared-volume attachment has no device: the host serves it from its client mount.
      const enq = prepared!.sharedfs
        ? await hostCommandInsert({ hostId: locked.hostId, sandboxId: sbx.id, op: SHARE_ATTACH_OP, payload: sharedfsAttachPayload(asInserted) } as any, tx)
        : await hostCommandInsert({ hostId: locked.hostId, sandboxId: sbx.id, op: 'volume.mount', payload: { sandboxId: sbx.id, mount: volMountPayload(asInserted, prepared!.commit,
            locked.hostId === sbx.hostId && hostFacts ? hostFacts.volV : await hostVolV(locked.hostId, tx), prepared!.vol.syncMode, volumeFormat(prepared!.vol), undefined, prepared!.vol.forkedFromVolumeId != null) } } as any, tx);
      const cmd = enq.id;
      const checks = [...beside.queries, ...release, ...(writers?.queries ?? []), ...images.queries];
      const nb = beside.queries.length;
      const nw = nb + release.length + (writers?.queries.length ?? 0);
      const writes = privateFull ? [] : [
        tx.insert(volumeMounts).values({ ...values, createdAt: WRITTEN_AT }).returning(),
        enq.insert,
        tx.update(volumeMounts).set({ commandId: cmd }).where(eq(volumeMounts.id, values.id)),
      ];
      const checked = await tx.send([...checks, ...writes], {
        commit: !privateFull,
        // Each check judges the answers it has and the failure that stopped
        // them (a refusal in SQL); a check statement that failed for any
        // other reason (a lock timeout) rejects with its own error.
        check: (answers: unknown[][], failed?: unknown) => {
          beside.check(answers.slice(0, nb), answers.length < nb ? failed : undefined);
          if (answers.length < nb + release.length) return;
          writers?.check(answers.slice(nb + release.length, nw), answers.length < nw ? failed : undefined);
          if (answers.length < nw) return;
          if (privateFull) throw privateMountRefusal(maxPrivate);
          images.check(answers.slice(nw, checks.length), answers.length < checks.length ? failed : undefined);
        },
      });
      const [row] = checked[checks.length] as any[];
      hostId = locked.hostId;
      return { row, cmd: cmd as string | null, replayed: false };
    }), { alsoRetry: isTransientDbConnectionError, max: 3, baseDelayMs: 100 });
    clock.mark('tx');
    if (out.replayed) return answerAttach(c, out.row.id, out.cmd, true);
    if (held) {
      const [row] = await mountsWithNames(eq(volumeMounts.id, out.row.id));
      (await import('../vol/optionalMounts')).announceHolds(auth.orgId, sbx.id, row ? [row] : []);
      await audit(c, 'sandbox.volume.attach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: out.row.id, volume_id: held.vol!.id, mount_path: mountPath, required: false, held: held.state, code: held.code } });
      return c.json(row, 202);
    }
    wakeHost(hostId);
    await audit(c, 'sandbox.volume.attach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: out.row.id, volume_id: prepared!.vol.id, mount_path: mountPath, read_only: prepared!.readOnly, ...(share ? { share, share_effective: out.row.shareEffective ?? 'private' } : {}), ...(required ? {} : { required: false }) } });
    clock.mark('audit');
    return answerAttach(c, out.row.id, out.cmd, false, clock);
  }))

  // ptxp-v2 P1, §9 step 6: move a STOPPED root-volume box to the v2 layout
  // for its next start. PTXP-only: 404 (as an unknown route) for an org
  // without flags.ptxp_enabled / its `ptxp` override. Body: { work?: { volume, path? = "/work" },
  // scratch_gb?: 1..400 }. The work volume becomes the box's exclusive
  // (single-writer) mount at `path`; the scratch disk is made at the next
  // boot on whatever host it lands on. Nothing on the root disk is touched:
  // whatever was at `path` there stays underneath the mount (the migration
  // copies it into the work volume first and keeps the old copy). Gated by
  // flags.vol_exclusive_mounts_enabled / flags.scratch_disk_enabled for the
  // org. Idempotent: the same work volume or scratch size again answers 200
  // with what is there.
  .post('/:id/layout', wrap(async (c) => {
    const auth = c.get('auth');
    // PTXP-only (flags.ptxp_enabled / the org's `ptxp` override): an org
    // without PTXP gets exactly what a route that does not exist answers
    // (server.ts app.notFound), before the sandbox is even looked up, so the
    // route's existence is not revealed.
    const { ptxpEnabled } = await import('../config');
    if (!ptxpEnabled(auth.orgId)) {
      c.set('route_miss' as any, true);
      return c.json({ error: 'no such route', code: 'not_found' }, 404);
    }
    const sbx = await loadSandbox(c);
    const body = await jsonObjectBody(c.req);
    const { exclusiveMountsEnabled, scratchDiskEnabled, SCRATCH_MIN_GB, SCRATCH_MAX_GB } = await import('../config');
    const work = body.work && typeof body.work === 'object' ? body.work as Record<string, unknown> : null;
    const scratchGb = body.scratch_gb === undefined || body.scratch_gb === null ? null : Number(body.scratch_gb);
    if (!work && scratchGb === null) return err(c, 400, 'bad_request', 'nothing to change: give work and/or scratch_gb');
    if (work && (typeof work.volume !== 'string' || !work.volume)) return err(c, 400, 'bad_request', 'work.volume is required');
    const path = work ? validateGuestMountPath(typeof work.path === 'string' ? work.path : '/work') : null;
    if (path === '/') return err(c, 400, 'bad_request', 'the work volume cannot be mounted at /');
    if (scratchGb !== null && (!Number.isInteger(scratchGb) || scratchGb < SCRATCH_MIN_GB || scratchGb > SCRATCH_MAX_GB)) {
      return err(c, 400, 'bad_request', `scratch_gb must be an integer from ${SCRATCH_MIN_GB} to ${SCRATCH_MAX_GB}`);
    }
    if (work && !exclusiveMountsEnabled(auth.orgId)) return err(c, 404, 'not_found', 'exclusive mounts are not enabled for this organization');
    if (scratchGb !== null && !scratchDiskEnabled(auth.orgId)) return err(c, 404, 'not_found', 'scratch disks are not enabled for this organization');
    if (work && !mountScopeAllowed(auth, [{ readOnly: false }])) {
      return c.json({ error: 'mounting a volume needs the volumes:write scope', code: 'insufficient_scope', required: 'volumes:write' }, 403);
    }
    if (!SETTLED_STOPPED_STATES.has(sbx.state) || sbx.state === 'archived') {
      return err(c, 409, 'sandbox_not_stopped', `stop the sandbox first (it is ${sbx.state}); the new layout takes effect at its next start`, { state: sbx.state });
    }
    // Already this box's exclusive mount at `path` (a retry): answer it as is.
    let existing: { id: string; volumeId: string } | null = null;
    if (work) {
      const vol = await resolveVolume(auth.orgId, work.volume as string).catch(() => null);
      const own = vol ? await findSandboxMount(sbx.id, path!) : null;
      if (vol && own && own.volumeId === vol.id && (own as any).exclusive) existing = { id: own.id, volumeId: vol.id };
    }
    const prepared = work && !existing ? (await prepareMounts(auth.orgId, [{ mountPath: path!, volume: work.volume as string, readOnly: false, subdir: '', exclusive: true } as any], { subimageWaitMs: MOUNT_WAIT_MS, mayCreateSubdirs: false }))[0]! : null;
    const out = await withRetry(() => db.transaction(async (tx: any) => {
      const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1).for('update');
      if (!locked || locked.deletedAt || !SETTLED_STOPPED_STATES.has(locked.state) || locked.state === 'archived') {
        throw new VolConflict(409, 'sandbox_not_stopped', 'stop the sandbox first; the new layout takes effect at its next start', { state: locked?.state });
      }
      const liveRows = await tx.select().from(volumeMounts).where(and(eq(volumeMounts.sandboxId, sbx.id), isNull(volumeMounts.unmountedAt)));
      if (!liveRows.some((m: any) => m.mountPath === '/')) throw new VolConflict(409, 'not_a_root_volume_sandbox', 'only a sandbox that boots from a volume (root_volume) can take the v2 layout');
      let mountId: string | null = existing?.id ?? null;
      if (prepared) {
        const same = liveRows.find((m: any) => m.mountPath === path && m.volumeId === prepared.vol.id && m.exclusive);
        if (same) {
          mountId = same.id;
        } else {
          const clash = liveRows.find((m: any) => volumeMountPathsOverlap(m.mountPath, path!) && m.mountPath !== '/');
          if (clash) throw new VolConflict(409, 'path_exists', `mount path ${path} is used by ${clash.mountPath}`, { path: clash.mountPath });
          // The image it was prepared with is checked by assertSingleWriter
          // below, behind the volume row lock it takes (mounts.ts mountedImages).
          const [row] = await tx.insert(volumeMounts).values({
            id: newMountId(), volumeId: prepared.vol.id, orgId: auth.orgId, sandboxId: sbx.id, hostId: locked.hostId ?? null, mountPath: path!,
            subPath: '', readOnly: false, generation: 1, baseCommitId: prepared.baseCommitId, mountedCommitId: prepared.commit.commitId,
            state: 'parked', exclusive: true,
          }).returning();
          mountId = row.id;
          // Its one writer, rechecked under the lock a create takes.
          await (await import('../vol/rootVolume')).assertSingleWriter(tx, [{ ...prepared, exclusive: true } as any], sbx.id);
        }
      }
      if (scratchGb !== null) {
        const { insertScratchRow } = await import('../scratchDisk');
        await tx.execute(sql`UPDATE sandbox_scratch_disks SET size_gb = GREATEST(size_gb, ${scratchGb}), updated_at = now() WHERE id = ${sbx.id} AND state <> 'deleted'`);
        await insertScratchRow(tx, { sandboxId: sbx.id, orgId: auth.orgId, createdBy: auth.userId ?? null, sizeGb: scratchGb, hostId: locked.hostId ?? null as any });
      }
      return { mountId };
    }), { alsoRetry: isTransientDbConnectionError, max: 3, baseDelayMs: 100 });
    const workVolumeId = prepared?.vol.id ?? existing?.volumeId ?? null;
    await audit(c, 'sandbox.layout', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { work_mount_id: out.mountId, work_volume_id: workVolumeId, work_path: path, scratch_gb: scratchGb } });
    return c.json({ id: sbx.id, work: workVolumeId ? { mount_id: out.mountId, volume_id: workVolumeId, path, exclusive: true } : null, scratch_gb: scratchGb, applies_at: 'next_start' });
  }))

  .delete('/:id/volumes/:mount', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const [m] = await Promise.all([findSandboxMount(sbx.id, mountParam(c)), notAnAppVm(sbx)]);
    const { inMove, leaveMove } = await import('../vol/driveToShared');
    // A change of its volume's type takes a mount off and puts it back within
    // seconds. Detached in between, it came back all the same.
    if ((!m || m.state === 'unmounting') && await inMove(sbx.id, mountParam(c))) {
      throw new VolConflict(503, 'volume_converting', 'the volume is changing storage type and this mount is off for a moment; retry the detach', { retryable: true, retry_after: 5 });
    }
    if (!m) return err(c, 404, 'mount_not_found', `sandbox ${sbx.id} has no volume mount ${JSON.stringify(mountParam(c))}`);
    if (m.mountPath === '/') throw new VolConflict(409, 'root_volume', 'a sandbox\'s root disk cannot be detached or pulled; stop and start the sandbox instead');
    if (m.exclusive) throw new VolConflict(409, 'exclusive_volume', 'an exclusive mount cannot be detached or pulled: it is the volume\'s one writer and is always at the head; it goes with its sandbox');
    const commit = !m.readOnly && boolQ(c.req.query('commit'), true);
    if (m.state === 'unflushed') {
      await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, status: 'error', metadata: { mount_id: m.id, unflushed: true } });
      throw new VolConflict(503, 'commit_failed', 'the mount has changes that are not yet committed; retry once they flush', { retryable: true });
    }
    // A held optional mount has no device anywhere: detaching it ends the row.
    // A parked shared-volume attachment can be in the running guest
    // (parkedShareInGuest): its host takes it out, as from a mounted one.
    // Ended here instead, the guest kept the share and refused every attach
    // at the path, and the host's client, which the control plane no longer
    // vouched for, lost its credential with the mount still in use (prod
    // 2026-11-24, a Kortix /drives/me detached 1 s into a memory resume).
    // One that is being detached has its disk in the guest until the host
    // says otherwise.
    const attached = !isHeld(m) && (['mounted', 'pulling', 'pending', 'unmounting'].includes(m.state) || await parkedShareInGuest(m, sbx));
    const inGuest = sbx.state === 'running' && !!sbx.hostId && attached;
    // Decided under the row's lock, and only for the row as it was read above:
    // a start, stop, pull or second detach that moved the mount in between (a
    // boot re-pointing it, a stop parking it) must not be overwritten by a
    // decision made on the state before it.
    const sent = await db.transaction(async (tx: any) => {
      await leaveMove(tx, m);
      const [row] = await tx.select({ state: volumeMounts.state, hostId: volumeMounts.hostId, generation: volumeMounts.generation, commandId: volumeMounts.commandId, now: sql<Date | string>`now()` }).from(volumeMounts)
        .where(and(eq(volumeMounts.id, m.id), isNull(volumeMounts.unmountedAt))).limit(1).for('update');
      // A second detach waits for the one that runs and gives the same answer,
      // also once the sandbox has stopped. Ended here instead, the row said
      // detached while the host still saved the last writes: a new mount of the
      // volume opened without them, and a detach the host then refused had no
      // mount to go back to. One that has failed is sent again. Whether the
      // changes are saved is the first caller's word until the detach has ended:
      // one that asks for the other is refused, not joined, and never sent in
      // its place. Once it is done, that one finds no mount.
      const last = row?.state === 'unmounting' ? await detachOf(tx, row.commandId) : null;
      const otherWay = !!last && m.shareEffective !== 'node' && ((last.payload as any).commit !== false) !== commit;
      if (otherWay && (last!.status === 'failed' ? inGuest : last!.status !== 'done')) {
        throw new VolConflict(409, 'detach_in_progress', `a detach that ${commit ? 'drops this mount\'s changes (commit=false)' : 'saves this mount\'s changes'} is under way; one that ${commit ? 'saves' : 'drops'} them is refused until it has ended`);
      }
      if (last && last.status !== 'failed') return { cmdId: last.id, since: last.createdAt, joined: true, gone: otherWay };
      if (!row && !inGuest) return null;
      if (!row || row.state !== m.state || row.hostId !== m.hostId || row.generation !== m.generation) {
        throw new VolConflict(409, 'mount_state_changed', 'the mount changed state while the detach was deciding; retry', { retryable: true });
      }
      // A sandbox between states (stopping, starting, restoring) has a host
      // command deciding this mount right now: a stop's final commit, a boot's
      // device. Ended here, the row answered commit:null while the stop's
      // final commit still landed, or left a booting guest a device nothing
      // tracked. Once the sandbox settles the detach goes through.
      if (attached && sbx.hostId && sbx.state !== 'running' && !SETTLED_STOPPED_STATES.has(sbx.state)) {
        throw new VolConflict(409, 'sandbox_not_running', `the sandbox is ${sbx.state}; retry the detach once it is running or stopped`, { state: sbx.state, retryable: true });
      }
      // Not attached to a running guest: its final commit already ran (parked)
      // or there is nothing to flush (pending, failed, lost). End the row.
      if (!inGuest) {
        await tx.update(volumeMounts).set({ state: 'unmounted', unmountedAt: new Date(), updatedAt: new Date() }).where(eq(volumeMounts.id, m.id));
        return null;
      }
      // A shared-volume attachment commits nothing of its own: the host only
      // takes the share out of the guest.
      const id = m.shareEffective === 'node'
        ? await enqueueTx(sbx.hostId!, sbx.id, SHARE_DETACH_OP, { sandboxId: sbx.id, attachmentId: m.id, mountPath: m.mountPath }, tx)
        : await enqueueTx(sbx.hostId!, sbx.id, 'volume.unmount', { sandboxId: sbx.id, mountId: m.id, commit }, tx);
      // commandId names the detach: a late 'unmounted' report of this mount
      // ends it (mounts.ts detachRequested) instead of parking it.
      await tx.update(volumeMounts).set({ state: 'unmounting', commandId: id, updatedAt: new Date() }).where(eq(volumeMounts.id, m.id));
      return { cmdId: id, since: new Date(row.now), joined: false, gone: false };
    });
    if (!sent) {
      await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id } });
      return c.json({ commit: null, ...await closedFolder(m, false) });
    }
    const { cmdId, since, joined, gone } = sent;
    if (!joined) wakeHost(sbx.hostId!);
    if (!gone) await audit(c, 'sandbox.volume.detach', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, commit, joined } });
    const cmd = await waitForCommand(cmdId, DETACH_WAIT_MS);
    if (!cmd) {
      // The final commit is still running on the host. The row settles when
      // the command ends (or, if it never reports, via the vol reapers).
      const [row] = await mountsWithNames(eq(volumeMounts.id, m.id));
      return c.json({ commit: null, mount: row, command_id: cmdId, ...await closedFolder(m, true) }, 202);
    }
    // The host's completion ends or parks the row (onVolCommandComplete) only after the command
    // reads done or failed, and not before waiters see it (hosts.ts runs it after the commit,
    // unawaited, for an unmount). Answered at once, a caller saw 503 commit_failed beside a row
    // still 'unmounting', and its retry raced the parking (api-int on #3089, 2026-11-08); a done
    // detach answered 200 beside the same row. Answer once the row has settled, bounded: past
    // the bound the answer is the same, the row just has not caught up. A done detach ends its
    // mount here as well, should the control plane that took the completion be gone.
    if (cmd.status === 'done') await (await import('../vol/hostApi')).onVolCommandComplete(cmd, { status: 'done', result: cmd.result }, null);
    else await rowLeft(m.id, cmdId, 'unmounting', DETACH_SETTLE_MS);
    if (gone) return err(c, 404, 'mount_not_found', `sandbox ${sbx.id} has no volume mount ${JSON.stringify(mountParam(c))}`);
    if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
    const final = await hostCommitToApi(m.volumeId, (cmd.result as any)?.finalCommit);
    return c.json({ commit: final ?? (commit ? null : await commitLandedSince(m, since)), ...await closedFolder(m, true) });
  }))

  .post('/:id/volumes/:mount/commit', wrap(async (c) => {
    // The mount is looked up beside the sandbox (one round trip): it is keyed
    // by the sandbox id in the path, and nothing of it is used unless the
    // sandbox is the caller's.
    const [sbx, m] = await Promise.all([loadSandbox(c), findSandboxMount(c.req.param('id'), mountParam(c))]);
    if (!m) return err(c, 404, 'mount_not_found', `sandbox ${sbx.id} has no volume mount ${JSON.stringify(mountParam(c))}`);
    if (m.readOnly) return err(c, 409, 'read_only_mount', 'a read-only mount has nothing to commit');
    if (await isSharedfsMount(m)) {
      // every write of a shared mount is live already: its commit is a snapshot of the volume now
      const [v] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
      const r = await sfsCommitNow(v as VolumeRecord);
      await audit(c, 'sandbox.volume.commit', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, commit_id: r.commit_id } });
      return c.json(toCommitResult({ commit_id: r.commit_id, head_commit_id: r.head_commit_id, outcome: 'fast' }));
    }
    const body = await jsonObjectBody(c.req);
    const wait = boolField(body.wait, 'wait', true);
    const commitMountId = m.id;
    const pref = preferAsync(c);
    const running = (id: string) => {
      c.header('Location', c.req.path);
      if (pref.async) c.header('Preference-Applied', 'respond-async');
      return c.json({ command_id: id, state: 'running' }, 202);
    };
    let cmdId: string;
    if (body.command_id !== undefined) {
      // A poll of a commit this mount already started: answer for that
      // command, whatever the sandbox has done since.
      if (typeof body.command_id !== 'string') return err(c, 400, 'bad_request', 'command_id must be a string');
      const [own] = await db.select({ id: hostCommands.id }).from(hostCommands).where(and(eq(hostCommands.id, body.command_id),
        eq(hostCommands.sandboxId, sbx.id), eq(hostCommands.op, 'volume.commit'), sql`${hostCommands.payload}->>'mountId' = ${commitMountId}`)).limit(1);
      if (!own) return err(c, 404, 'not_found', `no commit ${JSON.stringify(body.command_id)} on this mount`);
      cmdId = own.id;
    } else {
      if (sbx.state !== 'running' || !sbx.hostId || m.state !== 'mounted') return err(c, 409, 'sandbox_not_running', 'the mount is not attached to a running sandbox');
      const started = await apiCommitCommand({ id: sbx.id, hostId: sbx.hostId }, commitMountId);
      cmdId = started.cmdId;
      await audit(c, 'sandbox.volume.commit', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: m.id, command_id: cmdId, joined: started.joined } });
    }
    if (!wait) return running(cmdId);
    // The command's wait, then a queued commit's merge for at most
    // COMMIT_MERGE_GRACE_MS past it: the whole answer stays inside the edge's
    // budget (COMMIT_HOLDS).
    const deadline = Date.now() + pref.waitMs;
    const cmd = pref.async ? await commandWithin(cmdId, pref.waitMs) : await holdingRequest(c, () => waitForCommand(cmdId, pref.waitMs));
    if (!cmd) {
      if (pref.async) return running(cmdId);
      throw commitPending('the commit is still running; POST again with its command_id to keep waiting', { command_id: cmdId });
    }
    if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
    const r = (cmd.result ?? {}) as any;
    const res = await hostCommitToApi(m.volumeId, r, Math.max(deadline, Date.now()) + COMMIT_MERGE_GRACE_MS);
    return c.json(res ?? toCommitResult({ commit_id: m.baseCommitId ?? '', outcome: 'noop', head_commit_id: (await currentHead(m.volumeId)) ?? r.headCommitId ?? '' }));
  }))

  .post('/:id/volumes/:mount/pull', wrap(async (c) => {
    const sbx = await loadSandbox(c);
    const m = await findSandboxMount(sbx.id, mountParam(c));
    if (!m) return err(c, 404, 'mount_not_found', `sandbox ${sbx.id} has no volume mount ${JSON.stringify(mountParam(c))}`);
    if (await isSharedfsMount(m)) return err(c, 422, 'sharedfs_unsupported', SHAREDFS_NO_COMMITS);
    const body = await jsonObjectBody(c.req);
    // A client that sends `Prefer: respond-async` gets 202 with the command id
    // while the pull is still running and polls with it; one that does not is
    // held COMMIT_HOLD_MS (its idle timeout lifted), then gets the retryable
    // 503 with the command id. Every wait below ends by `deadline`, and the
    // merge of the pull's own commit gets at most COMMIT_MERGE_GRACE_MS past it.
    const pref = preferAsync(c);
    const deadline = Date.now() + pref.waitMs;
    const left = () => Math.max(0, deadline - Date.now());
    const running = (id: string) => {
      c.header('Location', c.req.path);
      c.header('Preference-Applied', 'respond-async');
      return c.json({ command_id: id, state: 'running' }, 202);
    };
    const hold = <T>(wait: () => Promise<T>): Promise<T> => (pref.async ? wait() : holdingRequest(c, wait));
    return hold(async () => {
      let cmdId: string;
      let fresh: { headId: string; mountedId: string; generation: number } | null = null;
      let joinedId: string | null = null;
      if (body.command_id !== undefined) {
        // A poll of a pull this mount already started: answer for that command.
        if (typeof body.command_id !== 'string') return err(c, 400, 'bad_request', 'command_id must be a string');
        const own = await mountPullCommand(sbx.id, m.id, body.command_id);
        if (!own) return err(c, 404, 'not_found', `no pull ${JSON.stringify(body.command_id)} on this mount`);
        cmdId = own.id;
      } else {
        let cur = m;
        if (cur.state === 'pulling' && sbx.state === 'running') {
          // A pull still running on this mount (a retry of one whose answer
          // was lost, or a second caller): wait on that one instead of
          // refusing. One already finished is never joined: its commit holds
          // nothing written since. Its completion moves the mount out of
          // 'pulling' just after the command row; give that a moment, then
          // start a new pull.
          const latest = await mountPullCommand(sbx.id, m.id);
          if (latest && latest.status !== 'done' && latest.status !== 'failed') joinedId = latest.id;
          else {
            const after = await waitUntil(mountKey(m.id), Math.min(2_000, left()), async () => {
              const row = await findSandboxMount(sbx.id, m.id);
              return row && row.state !== 'pulling' ? row : null;
            });
            if (!after) throw new VolConflict(503, 'commit_failed', 'the mount is finishing its last pull; retry', { retryable: true, retry_after: 1 });
            cur = after;
          }
        }
        if (joinedId) cmdId = joinedId;
        else {
          if (cur.mountPath === '/') throw new VolConflict(409, 'root_volume', 'a sandbox\'s root disk cannot be detached or pulled; stop and start the sandbox instead');
          if (cur.exclusive) throw new VolConflict(409, 'exclusive_volume', 'an exclusive mount cannot be detached or pulled: it is the volume\'s one writer and is always at the head; it goes with its sandbox');
          if (sbx.state !== 'running' || !sbx.hostId || cur.state !== 'mounted') return err(c, 409, 'sandbox_not_running', 'the mount is not attached to a running sandbox');
          if (cur.pinnedCommitId) throw new VolConflict(409, 'conflict', 'this mount is pinned to a ref; detach it and mount the new ref instead');
          if (cur.shareEffective === 'node') throw new VolConflict(409, 'conflict', 'this mount is a Drive: every write is live on every mount, so there is nothing to pull');
          const [vol] = await db.select().from(volumes).where(eq(volumes.id, cur.volumeId)).limit(1);
          const head = vol?.headCommitId ? await commitById(vol.headCommitId) : null;
          if (!vol || !head) return err(c, 404, 'volume_not_found', 'volume not found');
          let headRef = refOf(head);
          if (cur.subPath) {
            const derived = await ensureSubimage(vol, head, cur.subPath, Math.min(MOUNT_WAIT_MS, left()));
            if (!derived) throw new VolConflict(503, 'unavailable', 'the head is still being prepared for this sub_path mount', { retry_after: 2 });
            headRef = derived;
          }
          // Only a mount still as read (mounted, on the sandbox's host, at that
          // generation) is pulled. One a stop, detach or start moved meanwhile was
          // sent a pull all the same, whose completion then wrote over the move.
          cmdId = await db.transaction(async (tx: any) => {
            const took = await guardedMountUpdate(tx, cur.id, ['mounted'], { state: 'pulling', updatedAt: new Date() }, { hostId: cur.hostId, generation: Number(cur.generation) });
            if (!took.length) throw new VolConflict(409, 'mount_state_changed', 'the mount changed state while the pull was starting; retry', { retryable: true });
            return enqueueTx(sbx.hostId!, sbx.id, 'volume.pull', { sandboxId: sbx.id, mountId: cur.id, head: headRef }, tx);
          });
          wakeHost(sbx.hostId);
          await audit(c, 'sandbox.volume.pull', { resourceType: 'sandbox', resourceId: sbx.id, metadata: { mount_id: cur.id, head: head.id, command_id: cmdId } });
          fresh = { headId: head.id, mountedId: headRef.commitId, generation: Number(cur.generation) };
        }
      }
      const cmd = await commandWithin(cmdId, left());
      if (!cmd) {
        if (pref.async) return running(cmdId);
        throw commitPending('the pull is still running; POST again with its command_id to keep waiting', { command_id: cmdId }, 'pull_pending');
      }
      if (cmd.status === 'failed') throw hostFailure(cmd, 'commit_failed');
      const r = (cmd.result ?? {}) as any;
      const tail = Math.max(deadline, Date.now()) + COMMIT_MERGE_GRACE_MS;
      const settled = await waitUntil(mountKey(m.id), Math.min(2_000, Math.max(0, tail - Date.now())), async () => {
        const [row] = await db.select({ s: volumeMounts.state, g: volumeMounts.generation }).from(volumeMounts).where(eq(volumeMounts.id, m.id)).limit(1);
        return row && row.s !== 'pulling' ? row : null;
      });
      const commit = await hostCommitToApi(m.volumeId, r.commit, tail);
      const asked = String((cmd.payload as any)?.head?.commitId ?? '');
      return c.json({
        commit, head_commit_id: (await currentHead(m.volumeId)) ?? fresh?.headId ?? asked,
        mounted_commit_id: r.mountedCommitId ?? fresh?.mountedId ?? asked,
        generation: Number(r.generation ?? (fresh ? fresh.generation + 1 : settled?.g ?? m.generation)),
      });
    });
  }));

/**
 * The pull command `id` of this mount's sandbox, or with no id the mount's
 * latest pull: the one a mount in 'pulling' is waiting on.
 */
async function mountPullCommand(sandboxId: string, mountId: string, id?: string): Promise<{ id: string; status: string } | null> {
  const [row] = await db.select({ id: hostCommands.id, status: hostCommands.status }).from(hostCommands)
    .where(and(id ? eq(hostCommands.id, id) : undefined, eq(hostCommands.sandboxId, sandboxId), eq(hostCommands.op, 'volume.pull'),
      sql`${hostCommands.payload}->>'mountId' = ${mountId}`))
    .orderBy(desc(hostCommands.createdAt)).limit(1);
  return row ?? null;
}

/**
 * waitForCommand, except that a wait of 0 (`Prefer: respond-async, wait=0`)
 * still reads the command once: a poll of one that has finished answers it.
 */
async function commandWithin(cmdId: string, waitMs: number) {
  if (waitMs > 0) return waitForCommand(cmdId, waitMs);
  const [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, cmdId)).limit(1);
  return cmd && (cmd.status === 'done' || cmd.status === 'failed') ? cmd : null;
}

