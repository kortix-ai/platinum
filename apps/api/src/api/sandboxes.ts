// Sandbox lifecycle API.
// Reference: BUILD.md §8.2.

import { isLiveBrowserTemplate } from '../browsers/liveTemplate';
import { convertRootAtStart, heldWaitMs, ROOT_PRECONVERT_KEY, ROOT_PRECONVERT_MISSES_KEY } from '../vol/convert';
import { PROC_IO_AUDIT_WINDOW_MS, procIoAuditRowFor } from '../procIoAuditFold';
import { watchPollScript } from './filesWatch';
import { guestDeleteErrorResponse, guestFileErrorResponse, guestUnreachableResponse, isGuestRoot, isRpcReplyTooLarge, listTooLargeResponse, unreachableLogLine, type GuestFileErrorResponse } from './guestFileErrors';
import { restoreFieldsFromRecord, LAST_START_KEY, LAST_STOP_KEY, memorySavedFromRow, stopFieldsFromRecord } from '../startRestore';
import { sedSubstExpr } from './sedExpr';
import { parsePortParam } from '../portParam';
import { publicSnapshot } from './publicShape';
import { Hono, type Context } from 'hono';
import { waitForSandboxState, SANDBOX_STATE_BACKSTOP_MS, sandboxNotifiedSince, sandboxNotificationVersion } from '../sandboxEvents';
import { z } from 'zod';
import { CronError, nextCronRun, parseCron } from '../cronExpr';
import { createSchedule, deleteSchedule, listSchedules, publicSchedule, SCHEDULES_PER_SANDBOX } from '../sandboxSchedules';
import { ulid } from 'ulid';
import { egressCidrList } from './egressCidr';
import { createHash } from 'node:crypto';
import {
  normalizeNetwork, policyFromLegacy, toHostPayload, toPublicView,
  storedPolicy, inheritedNetworkMetadata, effectivePolicy, effectivePolicyForApply,
  lockSandboxPolicy, PolicyCapError, PolicyLockBusyError, policyCapCode,
  blockedView, BLOCKED_CAPACITY, browserResidential, browserNetworkUpdate,
  type NetworkPolicy,
} from './network';
import { ResidentialProxyRequiresPayment, ResidentialProxyUnavailable } from '../residentialProxy';
import { MAX_RESIDENTIAL_SESSION, residentialBudgetRefusal, residentialProxyEnabled, residentialProxyPaidFor, residentialTargetingOff } from '../residentialGrants';
import { checkResidentialExit, type SandboxExit } from '../residentialExit';
import { hasTargeting, targetOf } from '../residentialTargeting';
import { db } from '../db/client';
import { inOrder, pipelinedTransaction, refuseWhen, refusalDetail } from '../db/pipeline';
import { claimResidentStart } from '../sandboxStartClaim';
import { hotResumeClaimSql, prepareHotResidentTerminal, prepareResidentTerminal } from '../sandboxStartTerminal';
import { mountPlacementForRows } from '../vol/mounts';
import { PUBLIC_EVENT_KINDS, SANDBOX_EVENTS_MAX, publicSandboxEvent, sandboxEventRows } from '../sandboxTimeline';
import { isLifecycleRequest, pinWarm } from '../db/warmOnOpen';
import { dbGlobal, inGlobalHalf, GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { sandboxes, templates, hosts, snapshots, sandboxIdempotencyKeys, browsers as browserRows } from '../db/schema';
import { UNLOCKED_ENV } from '../browsers/image';
import { templateNameById } from '../templateNames';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';
import { canonicalJson, sha256hex, idemActorKey, idemKeyInvalid, IDEM_KEY_MIN, IDEM_KEY_MAX } from '../idempotency';
import { claimProcKey, recordProcStart, releaseProcKey } from '../procIdempotency';
import { deleteTailOptions, deleteTerminalTail } from '../billingDeleteTail';
import { deleteTailAuditFirst, settleAfterAnswer, settleAfterAnswerRoom } from '../deleteSettlement';
import { createAuditTail, deleteAuditTail, audit as writeAudit, auditRaw, ctxActor, type AuditRow } from '../audit';
import { desc, inArray, isNull, ne, or, is } from 'drizzle-orm';
import { inlineCreateMayRestore } from '../inlineRestore';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { mintHmacToken, previewTokenSecret } from '../hmac';
import { closeRevokedPreviewToken, forgetRoute } from '../sandboxProxy';
import { previewTokenSignedFor } from '../../../edge/src/previewToken';
import { execInvm, execInvmLargeReply, isStreamedExecReply, type StreamedExecReply, statFile, listDir, deletePath, mkdir, readFileStream, writeFile, writeFileStream, probeReadinessInvm, WriteTooLargeForTransport, maxWriteFilePayloadBytes, hostHeartbeating, primeReadinessProxy, prefetchProxyRoute, forgetProxyRoute, proxyRouteCached, type ReadinessProxyRow, MAX_RPC_REPLY_BYTES, FileTooLargeToRead, type WriteFileAck, rpcReplyStarted, rpcRequestDelivered } from '../invmAgent';
import { retryWhileHostAgentRestarts, isConnectionRefused, isConnectionReset, RESTART_RETRY_BUDGET_MS, RESTART_RETRY_DELAY_MS } from '../hostAgentRestartRetry';
import {
  procStart, procList, procLogs, procStdin, procSignal, procKill, procResize, procWait, rpcRequestNotSent,
  isUnknownOpError, type ManagedProc, type ProcLogs,
} from '../invmAgent';
import { PROC_TAIL_WINDOW, PROC_TAIL_FLOOR_MS, PROC_TAIL_MIN_MS, nextTailNapMs } from '../procTail';
import { snapshotConfigForTemplate, isDynamicPoolTemplate, burstSnapshotFor, burstSnapshotName, hostHasBurstCapture, hostBootsDiskCopyAtRam, burstVcpusForTemplate, burstColdPayloadFor, burstRamMbForCreate } from '../seedBaker';
import { noteCreateRequest } from '../createStorm';
// Per-gen throttle for the cold-spawn divergence canary (once / 5 min / gen).
const coldGenWarnAt = new Map<string, number>();
import { emitCreate, getSandboxUsage } from '../billing';
import { bucketKey, claimMayFind, claimPooledSandbox, claimSlot, kickSandboxPool, noteDemand, parseBucketKey, poolRefusal, sandboxWarmPoolGranted, type ClaimedRoute } from '../sandboxPool';
import { APP_VM_KEY } from '../apps/charges';
import { LIFETIME_KEY, SANDBOX_DELETING, browserDeleting, clockRestartSql, dropLifetime, notDeletingSql, serviceLifetime } from '../browsers/lifetimeKey';
import { isApiRunner, runnerFinish, runnerPolicy, withRunnerCreate, type RunnerCreateCtx } from '../runners/apiRunner';
import { wakeRefused as restrictedWakeRefused } from '../browsers/restrictedGate';
import { isBrowserSandbox } from '../browsers/cdpClose';
import { TTL_MAX_S, TTL_MIN_S, expiresAtFor, expiresAtJson, expiresAtSql, ttlRefusal, ttlSecondsSchema } from '../sandboxTtl';
import { newLoadFence } from '../loadFence';
import { retryIdempotentWrite } from '../db/retry';
import { finalizeInterval, prepareDeleteInterval, isComputeState, ensureWatermark, ensureWatermarkStatement, noteDeferredSettlement } from '../billingFinalize';
import { closeOpenSegments } from '../billingSegmentWriter';
import { hasCompleteImmutableResumeRefs, migrateSandbox, snapRefsFreshForCurrentStop, crossHostTransferRefusal, unarchivePayloadFor, unarchiveSnapRefsPayloadFor } from '../migration';
import { rateAllow, rateCheck, rateRefund, envFloat, envInt, shouldAuditThrottle, spawnAdmit, clientIp, rateIpKey, spawnIpKey } from '../rateLimit';
import { importOnce } from '../importOnce';
import { orgExposeRefund } from '../writeLimit';
import { MAX_REQUEST_BODY_BYTES, MAX_RANGE_READ_BYTES } from '../limits';
import { acquireBodyTransfer, BodyBudgetExhausted, BODY_BUDGET_WAIT_MS } from '../bodyBudget';
import { DRAIN_IDLE_TIMEOUT_S, releaseOnSettle, suspendServerIdleTimeout } from '../responseStream';
import { FileUploadReceiveTimeout, FileUploadSpoolExhausted, FileUploadTooLarge, FileUploadLengthMismatch, spoolFileUpload, type FileUploadSpool } from '../fileUploadSpool';
import { spoolWhileWriting, statSaysMissing, wantsNewFileStream, wantsStreamedPut } from '../filePutStream';

/** 503 + Retry-After when the in-memory body budget cannot admit this request in time. */
function bodyBudgetRefused(c: any, e: BodyBudgetExhausted) {
  c.header('retry-after', String(e.retryAfterS));
  return c.json({ error: 'control plane is at its in-memory body budget, retry shortly', code: e.code, retry_after_s: e.retryAfterS }, 503);
}

/** The client went away mid-transfer (nginx's 499); nobody reads this body. */
function fileClientGone(message: string) {
  return new Response(JSON.stringify({ error: message }), { status: 499, headers: { 'content-type': 'application/json' } });
}
import {
  schedule, scheduleOnHost, reserveCapacity, releaseCapacity, releaseRamAboveLive, residentStartFits,
  requiredSecretPolicyVForSandbox, writeWithVsockCid, isVsockCidCollision,
  hostCpuRefusePct, hostRamRefusePct, placementExclusions, capacityShortfall, noCapacityMessage,
  reconcileHostCapacity, newCapacityReconcileDeferral, reserveHost, reserveHostStatements, placeReserved,
  newBurstSpread, settleBurstSpread, lastSpreadHost, noteCreateArrival,
  type CapacityReconcileDeferral, type ReservedHostFacts,
  templateDirFromRootfsPath, templateLocalityFor,
  resumeHostHops, resumeFlapHostCap,
  hostInflightUnarchiveCount, unarchiveHomeSpillMax, guestRamMb,
} from '../scheduler';
import { withSpawnSlot, SpawnBusyError, spawnAdmissionCap } from '../spawnAdmission';
import { requestPoolMax } from '../db/poolSize';
import { admitInflight, consumeInflight, releaseInflight } from '../spawnInflightGate';
import { claimWithinGpuLimit, effectiveOrgPool, lockOrgGpus, orgGpuViolation, orgPoolViolation, orgPoolUsageOf, orgPoolUsageStatement, poolViolationForUsage, poolExceededBody, PoolRefusedError, poolUnit, regionSupply, type PoolRefusal, type PoolResource } from '../orgPool';
import { capacityRelocationEligible, startRelocateOnCapacity } from '../startCapacityRelocation';
import { cpuFeaturesGate, cpuFeaturesMissing, cpuFeaturesOf, type CpuFeatures } from '../cpuFeatures';
import { reserveResidentStart, startAdmissionEnabled, startAdmissionWaitMs } from '../startAdmission';
import { hostReportsWedged, wedgedStartDecision, wedgedRefusalBody, WEDGED_RETRY_AFTER_S } from '../wedgedSandbox';
import { brakeShed, shedRetryAfterSeconds, spreadRetryAfterSeconds } from '../sheddingBrake';
import { snapshotRouteFastEnabled } from '../config';
import { expectSnapshotRecord, takeSnapshotRecorded } from '../snapshotRecorded';
import { userSnapshotCountQuery, userSnapshotCounts } from '../snapshotLimits';
import { acquireSandboxHold, sandboxHoldRefusalBody, SANDBOX_HOLD_STREAM_GRACE_MS, SANDBOX_HOLDS_RETRY_AFTER_S, type SandboxHoldKind } from '../sandboxHolds';
import type { SSEStreamingApi } from 'hono/streaming';
import { forgetBoot, noteBoot } from '../bootOrgHint';
import { noteStopCommand } from '../stopCompletionHint';
import { completePipelinedStopEnabled } from '../config';
import { agentProfilesEnabled, agentRunsEnabled, completePipelinedEnabled, filesFastPathEnabled, filesPutStreamNewEnabled, completePipelinedCloneEnabled, deleteSettleAfterAnswerEnabled, execRoutePrimeEnabled, apiRunnerCaps, cellRuntimeEnabled, cfgBool, cfgJson, cfgNumber, orgLimits, orgSpawnBurstQueue, orgSpawnLimits, orgSpecLimits, rootDiskCapGb, orgPoolLimits, shouldSkipSpawnLock, sandboxSpecMin, K, billingSinks, orgMayUseRegion, grantedPoolsFrom, orgDefaultPool, orgMayUsePool, volLimits, volumesAvailable, orgVolumesEnabled, VOLUMES_UNAVAILABLE_MESSAGE, rootVolumeEnabled, exclusiveMountsEnabled, scratchDiskEnabled, execWaitComingUpEnabled, restoreFastNetEnabled, restoreCpuHeadroomPayload, restoreExecPriorityPayload, restoreHolesNativePayload, restoreDeferGuestChoresPayload, restoreOneTripPayload, templateHotRefinePayload, sandboxBurstStormed, execLongStreamEnabled, schedBurstSpreadEnabled, orgExecOutputMaxBytes, spawnFewerRoundTripsEnabled, createGateBatchEnabled, durableSnapshotsEnabled, orgRamOvercommit, orgDefaultTemplate, hotPauseSecondsFor, hotPauseStopSecondsFor } from '../config';
import { HOT_PAUSE_HOLD_MAX_S, hotPauseHeld } from '../hotPause';
import { execOutputBusy, ExecOutputBusy } from '../execReplyBudget';
import { ExecReplyCut, ExecReplyInvalid, largeReplyBody, ReplyPipe } from './execLargeReply';
import { hostKeepsDurableSnapshots, snapshotPlacementFields } from '../snapshotsDurable';
import { completePipelinedSnapshotEnabled } from '../config';
import { noteSnapshotCapture } from '../snapshotCaptureHint';
import { RUNTIMES, DEFAULT_RUNTIME, knownRuntime, runtimeAvailable } from '../runtimes';
import { normalizePool, poolFallbackSchema, poolNameSchema, poolPlacementOf, poolTiers } from '../hostPools';
import { rejectedCellEnvKeys, celldEnvValueRefusal, celldRefusedEnvKeys, cellTemplateRefusal, cellRunnerName, defaultCellTemplate, storageIsHostManaged, templateRefusesRemovedCelldEnv, celldInternalPortRefusal, CELLD_INTERNAL_PORTS } from '../cellStorage';
import { scopeAllows, workerAccessAllowed, workerScopeRefusal } from '../scopes';
import { OAUTH_EXCLUDED_SCOPE_RESOURCES } from '../oauth';
import { defaultImageSpec, defaultTemplateName, isDefaultTemplateRequest, resolveOrgDefaultTemplate } from '../defaultTemplate';
import { lookupTemplate } from '../templateLookup';
import { lookupFreshTemplate, hasFreshTemplateObservation, lookupGlobalReadyTemplate, lookupTemplateAhead } from '../templateLookup';
import { consumeSandboxCreateOpening } from '../sandboxCreateOpening';
import { snapshotRefusal } from '../snapshotRefusal';
import { JsonBodyTooLargeError, readTextCapped } from '../jsonBodyCap';
import { allSnapshotLimitRefusal, countAllSnapshots, countUserSnapshots, snapshotLimitRefusal, SnapshotLimitError } from '../snapshotLimits';
import { requiredCapability, runtimeRefusal, createCapabilityRefusal } from '../runtimeGate';
import { APP_LOG, resolveLogSource, parseTailQuery, tailArgv, parseLogTail, MAX_TAIL, LOG_MISSING_EXIT } from '../sandboxLogs';
import { EnvKeyError, envArgv, envUnsetKeys, nextEnvUnset, ENV_KEY_RE } from '../sandboxEnvExec';
import { regionKeys, isPublicRegion, isKnownDatacenter, normalizeToPublicRegion, publicRegionForDatacenter, apiOriginForRegion, landingRegionFor } from '../regions';
import { previewHostname, previewRegionLabel } from '../previewHost';
import { PT_REGION } from '../cpRegion';
import { exposeReqSchema, pickTcpPublicPort, tcpPublicPortRange, tcpAllocationState, tcpExposuresPerOrg, TCP_EXPOSURES_PER_SANDBOX, TcpPortsExhausted, TcpExposureLimit, EXPOSURES_PER_SANDBOX, ExposureLimit } from '../tcpExpose';
import { refreshTcpIngress } from '../tcpIngress';
import { servedHere, forwardCreateToRegion, PROXY_HEADER, primeSandboxRegion } from '../crossRegionProxy';
import { residencyFor, requestResidency, FAILED_RETRY_MS } from '../templateResidency';

/** How long a client waits before retrying a create whose template is being copied to its region. */
const TEMPLATE_COPY_RETRY_AFTER_S = 15;
import { sandboxListPeers, regionalSandboxPages, mergeRows } from '../regionFanout';
import { regionalCreate } from '../regionalCreate';
import { withFencedNativeCreate, fencedNativeIdentity, fencedNativeActor } from '../fencedNativeCreate';
import { lockRegionalCreate, recordRegionalCreate } from '../regionalCreateFence';
import type { DbTx } from '../db/global';
import { trackCreateCommit } from '../createCommit';
import type { ServiceMetadata } from '../compat/core/dispatch';
import { browserPreferHostIds } from '../browsers/preferHosts';
import { sandboxPreferApplies, sandboxPreferHostIds } from '../sandboxPreferHosts';
import { directoryMatters, volumeInOtherRegion } from '../vol/directory';
import { resolveVolume } from '../vol/service';
import { scopedSandboxIds, confinementRoots, confinedCopyParent, inScope } from '../sandboxScope';
import { CODE_CONTEXT_RE, CODE_CONTEXTS_MAX, CLIENT_NO_KERNEL, CLIENT_KERNEL_DIED, CONTEXT_CODE_MAX, COUNT_CONTEXTS_SH, KERNEL_PY, KERNEL_START_WAIT_S, clientArgv, parseCellReply, resetContextSh } from '../codeContext';
import { sweepFailedSandboxes } from '../sweepFailed';
import { isGuestIpConflict } from '../buildRetry';
import { scheduleAvoidingGuestIp } from '../guestIpPlacement';
import { workerFleetHost, roomiestCellHost } from '../workerFleetHost';
import { recreateCell, CELL_RECREATABLE_STATES, type CellRecreateSource } from '../cellRecreate';

// The re-place lifecycle paths (start / clone / fork) all use the same atomic
// fail-closed reserveCapacity() that cold-boot uses — 503 rather than physically
// overcommit a host (RAM isn't overcommittable → host OOM kills neighbour VMs).
// Always on: leaving overcommit protection behind a flag is the indefensible
// part — an OOM cascade is a worse availability outcome than a predictable 503.
import { BUILDER_ORG_ID } from '../seedBaker';
import { withRetry } from '../db/retry';
import { isTransientDbConnectionError } from '../dbErrors';
import { readSandboxStartOpening, consumeSandboxStartOpening, setResumeOpeningReader } from '../sandboxStartOpening';
import { hotResumeFastEnabled, resumeViaStartEnabled } from '../config';
import { filesReadGzipEnabled } from '../config';
import { acceptsGzip } from '../fileReadGzip';
import { SANDBOX_LIST_COLUMNS, sandboxPage, sandboxChildPage } from '../sandboxInventoryPage';
import { consumeSandboxListOpening } from '../sandboxListOpening';
import { consumeSandboxGetOpening, sandboxGetAnnotations, sandboxGetMounts } from '../sandboxGetOpening';
import { createEnvPayload, startEnvPayloadOfRow } from '../hostCommandEnv';
import { enqueueHostCommand, enqueueDeleteWithTombstone, enqueueSpawnAndCommit, cloneCommandInsert, policyFor, prepareHostCommand, spawnVisibilityTimeoutS, LIVE_BACKUP_CMDS } from '../hostCommandPolicy';
import { holdStream, streamsFinishing } from '../streamHolds';
import { withPolicyApplySlot, PolicyApplyBusyError } from '../policyApplyGate';
import { wakeHost } from '../commandWake';
import { creditGateBlockReason } from '../billingGate';
import { creditGateCached, creditGateCachedAt } from '../creditGateCache';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { suspendedResponse } from '../orgSuspension';
import { deriveErrorCode, err } from '../apiError';
import { apiOnError } from '../apiOnError';
import { GUEST_LACKS_SHARE, GUEST_LACKS_SHARE_MSG, sharedfsServed, templateGuestShares } from '../vol/sharedfs';
import { discardUnreadBody, drainBeforeRefusal } from '../drainBody';
import { browserExposeRefusal, browserSandboxSealed, pooledBrowserSandbox, sealedExposeRefusal, sealedRefusal, sealedRouteFor } from '../browsers/sealedSandbox';
import { VolConflict } from '../vol/commits';
import { withHoldCode as withCode } from '../vol/mountHolds';
import { homeDiskFor, rootDiskFor, withRootDisks, workDiskFor, rootDisksFromRows, workDisksFromRows, homeDisksFromRows } from '../vol/rootDisk';
import { publicRestartFields, requestRestart, RestartRefused } from '../boxRestart';
import { parseScratchCreate, insertScratchRow, ScratchError, withScratchDisks, scratchDiskFor, scratchReserveGb, scratchDisksFromRows } from '../scratchDisk';
import { VOLUME_ID_RE, VolPathError } from '../vol/paths';
import { writeCreateMounts, type CreateMounts } from '../vol/createMounts';
import { requiredPrivateMount, terminalCreateMountPlan, writeTerminalCreateMounts } from '../vol/terminalCreateMounts';
import { settleBootImages, hostMeetsVol, mayWriteVolumes, mountScopeAllowed, mountsBlockingMemoryClone, mountPlacement, mountsHomeElsewhere, resolveMountVolumes, openingVolumeAffinity, type ResolvedVolumes, parseSandboxVolumes, sandboxMountPlacement, prepareMountSet, sandboxMounts, sandboxMountsQuery, sandboxMountsFromEvent, serializeNamedMountRows, templateVolumeSupport, volumeSupportFromCaps, volumeAffinityHosts, holdFor, isOptionalSpec, serializeUnresolvedHold, type HeldMount, type MountSpec, type PreparedMount } from '../vol/mounts';
// proveBackupObject lives in s3.ts, not here: api/admin.ts's orphan-adopt path
// needs the same three-valued proof, and importing a 5k-line route module to
// reach one S3 helper drags the whole sandbox tree into that module's tests.
import { proveBackupObject } from '../s3';
import { eq, and, sql as sqlExpr, type SQL } from 'drizzle-orm';
import { orgScope, isCrossOrgActor, waitForCommand, UNARCHIVE_INLINE_WAIT_MS, refuseOAuth } from './_helpers';
import { mintSandboxKey, listSandboxKeys, revokeSandboxKey } from '../sandboxKeys';
import {
  sandboxSecretsRoute, parseAttachSpecs, resolveAttachSet, sandboxSecretsState,
  committedCreateSecretsQueries, committedCreateSecretsState,
  denySecretsMutation, type AttachSpec, type ResolvedAttach,
} from './sandboxSecrets';
import { sandboxAgentRoute } from './sandboxAgent';
import { SecretInputError } from './secrets';
import { expandForCreate as expandProfileForCreate } from '../agentProfiles/service';
import { deliverChatgptLogins } from '../agentProfiles/chatgpt/deliver';
import type { ChatgptDelivery } from '../agentProfiles/chatgpt/files';
import { AGENTS_TEMPLATE, agentsImageSpec } from '../agentRuns/image';
import { mint as mintPlaceholder } from '../orgSecrets/placeholder';
import { hostCarriesSecretsAt, requiredSecretsWireV } from '../orgSecrets/lease';
import { livePlaceholderBindings, placeholderEnvConflictMessage, withoutPlaceholderEnv } from '../orgSecrets/placeholderEnv';
import { sandboxSecretBindings } from '../orgSecrets/schema';
import {
  boundSecretHosts, deriveRules, secretTrustEnvConflicts,
  unplacedBindings, withDerivedRules,
} from './network';
import type { AuthCtx } from '../auth';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { stopMemoryOption } from '../stopMemoryOption';
import { CPU_MAX_WITHOUT_GPU, gpuAccessRefusal, gpuTypeRefusal, gpuUnsupported, RAM_MAX_MB_WITHOUT_GPU } from '../gpu';
import { GPU_TYPE_RE, gpuTypeOf, hostServesGpuType } from '../gpuModels';
import { budgetRefusal, childBudgetRefusal, MAX_COST_USD_MAX, microsToUsd, noteOrgCap, usdToMicros } from '../sandboxBudget';
import { forgetPreviewRoute } from '../previewRouteCache';
import { claimAndEnqueueSandboxArchive, ROOT_VOLUME_ARCHIVED } from '../sandboxArchiveAdmission';
import { COLD_FALLBACK_KEY } from '../restoreColdFallback';
import { specSteps, templateCmd } from './templateSpecSteps';
import { createPhaseClock, type PhaseClock } from '../createPhaseClock';
import { recordCreateTiming } from '../createTimingLog';
import { imageRefZ } from '../imageRef';
import { imageCreateRegionFor } from '../imageCreateRegion';
import { METADATA_TOO_LARGE, metadataFits } from '../callerMetadata';
import { filesMark, filesOpDesc } from '../filesTiming';
import {
  START_JOINABLE_STATES as START_JOINABLE, START_TRANSIENT_STATES as START_TRANSIENT,
  transitionSandboxState, POLICY_STORE_STATES, type SandboxState,
} from '../sandboxState';

// The webhook emitter, imported on a create's first sandbox.created and once (importOnce.ts): an import() per
// create cost main-thread CPU.
const webhookEmitterModule = importOnce(() => import('../webhookEmitter'));

// CreateBody accepts BOTH Platinum-native fields AND the E2B SDK shape so the e2b-code-interpreter
// JS/Py clients work against our endpoint by swapping E2B_API_URL alone. E2B sends:
//   { templateID, metadata, envVars, autoPause, timeout }
// We map templateID → template, leave the rest passthrough.
// Declarative image spec — inline alternative to `template`. When set, the
// handler hashes the spec, looks up a cached `inline-<hash>` template, and
// either reuses it (instant) or builds it on-demand before continuing with
// the normal sandbox-create flow. Lets agents ship "one HTTP call: here's
// my Dockerfile-as-code, give me a sandbox" instead of the prior 2-call
// dance (POST /v1/templates/from-spec → poll → POST /v1/sandboxes).
const ImageSpecZ = z.object({
  base_image:      imageRefZ,
  steps:           specSteps.default([]),
  // Same 16 KiB bound as the template routes (templateSpecSteps.ts).
  entrypoint:      templateCmd.optional(),
  ready_cmd:       templateCmd.optional(),
  default_cpu:     z.number().int().min(1).max(16).optional(),
  default_ram_mb:  z.number().int().min(128).max(32768).optional(),
  default_disk_gb: z.number().int().min(1).max(100).optional(),
  size_mb:         z.number().int().min(128).max(20480).optional(),
});

// Map a sandbox row's internal datacenter (stored in `region`) to the PUBLIC
// region for API responses, keeping the physical DC visible as `datacenter` for
// transparency. So callers see region:'eu-west', datacenter:'fr-par' — never a
// bare DC code as if it were the region.
// agent_ready: in-VM agent liveness from the 30s heartbeat probe
// (metadata.agent, written by /heartbeat from the host's per-sandbox vsock RPC).
// Returns true/false when there's a fresh sample, null when the sandbox isn't
// running or the sample is stale/absent (= unknown, not "dead"). This is what
// lets a caller tell "running + agent answering" apart from a wedged guest that
// still shows state=running but 504s on exec. Advisory — does not gate state.
export function deriveAgentReady(sbx: any): boolean | null {
  if (sbx?.state !== 'running') return null;
  const a = (sbx?.metadata as any)?.agent ?? null;
  if (!a?.at) return null;
  if (Date.now() - new Date(a.at).getTime() >= LIVE_STALE_MS) return null;
  if (a.ready) return true;
  // Debounce: a single missed ping (misses<2) is treated as still-up — only a
  // sustained miss (>=2 cycles, ~60s) surfaces as false. Matches the misses
  // counter maintained by the /heartbeat writer.
  return (Number(a.misses) || 0) >= 2 ? false : true;
}

// deriveRuntimeReadiness surfaces the in-VM RUNTIME's own readiness, which is
// DISTINCT from deriveAgentReady above (that's the agent HTTP surface / vsock
// ping liveness). A runtime can have failed to initialize and be permanently
// unable to become ready while its agent stays up and answers probes — the
// Kortix incident where the CP showed agent_ready:true while /kortix/health
// reported {"reason":"initial_opencode_session_failed"} and every wake timed out
// with runtime_not_ready_timeout, with nothing in the CP explaining why.
//
// Returns:
//   runtime_ready: true   — runtime reports itself ready
//                  false  — runtime is up but reports NOT ready (see reason)
//                  null   — UNKNOWN: not running, no fresh sample, or the image
//                           has no runtime health endpoint (a plain non-Kortix
//                           template). null must read as "no opinion", NOT dead.
//   runtime_reason: the machine-readable reason (e.g.
//                  "initial_opencode_session_failed") when runtime_ready===false,
//                  else null. Lets an operator diagnose a wedged runtime without
//                  exec'ing into the VM.
// Advisory only — does not gate state, mirroring deriveAgentReady.
export function deriveRuntimeReadiness(sbx: any): { runtime_ready: boolean | null; runtime_reason: string | null } {
  const none = { runtime_ready: null, runtime_reason: null };
  if (sbx?.state !== 'running') return none;
  const a = (sbx?.metadata as any)?.agent ?? null;
  // Stamped alongside the verdict; use it (falling back to the liveness sample
  // timestamp) so an aged-out runtime verdict reads as UNKNOWN, not stale-true.
  const at = a?.runtimeReadyAt ?? a?.at;
  if (!at) return none;
  if (Date.now() - new Date(at).getTime() >= LIVE_STALE_MS) return none;
  const rr = a?.runtimeReady;
  if (rr === true) return { runtime_ready: true, runtime_reason: null };
  if (rr === false) return { runtime_ready: false, runtime_reason: a?.runtimeReason ?? null };
  return none; // absent → UNKNOWN (image without a runtime health surface)
}

// How long after start a PENDING readiness verdict is worth asking about live.
//
// Bounded deliberately. This exists for the boot window, where the host's 30s
// heartbeat cadence — not the sandbox — is what makes a caller wait. An older
// sandbox that still reads not-ready has a real problem, not a reporting delay,
// and must not add a guest RPC to every read of every box.
const READINESS_PROBE_WINDOW_MS = 10 * 60_000;

// Answer "is it ready?" by ASKING, when the cached answer is both pending and
// young enough that the 30s heartbeat is the likely reason.
//
// PROD 2026-08-05, cold-boot kortix sandbox: the guest reported
// {"runtimeReady":true} at 6.0s, and this API did not say so until 30.4s —
// 24 seconds of pure reporting lag, because readiness only arrives on the host's
// 30s heartbeat. Kortix polls this field before using the session, so a sandbox
// that was usable at 6s made the user wait 30, against ~6s on Daytona. Nothing
// was actually slow; we were just answering from a stale cache.
//
// Fail-open in every direction: an unreachable guest returns null and the cached
// verdict stands, so a transient probe failure can never regress a ready
// sandbox to not-ready.
// Whether asking the guest is warranted. Pure, so the policy is testable
// without mocking the RPC layer: probe ONLY a running sandbox whose readiness is
// still pending and which started recently enough that the 30s heartbeat is the
// plausible explanation.
export function shouldProbeReadiness(sbx: any, nowMs = Date.now()): boolean {
  if (!sbx || sbx.state !== 'running') return false;
  if (deriveAgentReady(sbx) === true && deriveRuntimeReadiness(sbx).runtime_ready === true) return false;
  const startedAt = sbx.startedAt ?? sbx.started_at ?? null;
  if (!startedAt) return false;
  const age = nowMs - new Date(startedAt).getTime();
  if (!Number.isFinite(age) || age < 0) return false;
  return age <= READINESS_PROBE_WINDOW_MS;
}

// How long a read waits for that probe before it answers from the row.
//
// A guest that answers in time (its ping is tens of ms) is used exactly as
// before. One that does not is not waited for: right after a resume, Kortix's
// daemon accepts /kortix/health and answers nothing until the in-VM agent's
// 1.2 s client gives up (invm-agent runtimeProbeClient), so every GET of a young
// pending box took 1.22 s. Prod 2026-11-10, 3 h: 286 of 25,486 Kortix GETs, on
// 24 of 352 starts, 2.5 such polls per start, one box polled for 117 s. That is
// the client waiting to hear "ready", the moment this probe exists to shorten.
// The probe still finishes and writes its verdict to the row, which the next
// read returns: the answer is no staler than before, the read is not held up.
export const READINESS_READ_WAIT_MS = 250;

type ReadinessVerdict = NonNullable<Awaited<ReturnType<typeof probeReadinessInvm>>>;
type ReadinessProbe = { verdict: Promise<ReadinessVerdict | null>; recorded: boolean };

// One probe per sandbox at a time. A client polling a pending box every few
// hundred ms shares the one in flight instead of stacking a guest RPC per read,
// and its verdict is written once, by whichever read sees it first.
const readinessProbes = new Map<string, ReadinessProbe>();

function readinessProbeFor(id: string): ReadinessProbe {
  let probe = readinessProbes.get(id);
  if (!probe) {
    const verdict = probeReadinessInvm(id).catch(() => null);
    probe = { verdict, recorded: false };
    readinessProbes.set(id, probe);
    const mine = probe;
    verdict.finally(() => { if (readinessProbes.get(id) === mine) readinessProbes.delete(id); });
  }
  return probe;
}

/** Test seam: where a verdict is written (the agent key of the row's metadata). */
export let writeReadinessAgent = (id: string, agent: Record<string, any>): Promise<unknown> => db.execute(sqlExpr`
    UPDATE ${sandboxes}
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('agent', ${JSON.stringify(agent)}::jsonb)
     WHERE id = ${id}
  `);
export function setReadinessAgentWriter(fn: typeof writeReadinessAgent): void { writeReadinessAgent = fn; }

/** The row's agent sample with this verdict applied. */
function agentWithVerdict(sbx: Record<string, any>, p: ReadinessVerdict): Record<string, any> {
  const now = new Date().toISOString();
  const prev = (sbx.metadata?.agent ?? {}) as Record<string, any>;
  return {
    ...prev,
    ready: p.alive,
    misses: p.alive ? 0 : (Number(prev.misses) || 0),
    at: now,
    // Absent runtimeReady (an older baked in-VM agent) must stay UNKNOWN rather
    // than being written as false — same tri-state discipline as the heartbeat.
    ...(p.runtimeReady === null
      ? {}
      : { runtimeReady: p.runtimeReady, runtimeReadyAt: now, runtimeReason: p.runtimeReason }),
  };
}

/** Write a verdict once per probe. Merges only the 'agent' key so a concurrent
 *  metadata write is not clobbered; a late one drops the cached row so the next
 *  read sees it. */
function recordReadiness(probe: ReadinessProbe, id: string, agent: Record<string, any>, late: boolean): void {
  if (probe.recorded) return;
  probe.recorded = true;
  writeReadinessAgent(id, agent).then(() => { if (late) invalidateSbx(id); }, () => {});
}

export async function freshenReadinessIfPending<T extends Record<string, any>>(sbx: T, waitMs = READINESS_READ_WAIT_MS): Promise<T> {
  if (!shouldProbeReadiness(sbx)) return sbx;
  const id = sbx.id as string;
  const probe = readinessProbeFor(id);
  const LATE = Symbol('late');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = await Promise.race([probe.verdict, new Promise<typeof LATE>((r) => { timer = setTimeout(() => r(LATE), waitMs); })]);
  clearTimeout(timer);
  if (p === LATE) {
    // Answer from the row now; the verdict lands in it for the next read.
    probe.verdict.then((v) => { if (v) recordReadiness(probe, id, agentWithVerdict(sbx, v), true); });
    return sbx;
  }
  if (!p) return sbx;                                              // unreachable → keep cached view
  const agent = agentWithVerdict(sbx, p);
  recordReadiness(probe, id, agent, false);
  return { ...sbx, metadata: { ...((sbx as any).metadata ?? {}), agent } } as T;
}

// Every column of `sandboxes` EXCEPT env_vars — the projection both list
// endpoints use.
//
// env_vars is the sandbox's environment: customer API keys, tokens, connection
// strings. It averages 12 kB per row and is 98% of the row's bytes (measured
// prod 2026-08-19: avg row 12 kB, avg env_vars 12 kB, avg metadata 598 B). A
// default page is 50 rows, so `SELECT *` made one list call serialise 683 kB
// of which 653 kB was environment variables.
//
// NOBODY READS IT FROM A LIST. The SDK declares envVars on CreateSandboxOptions
// (an INPUT), and SandboxState — the type list() actually returns — has no such
// field. It was shipped because the query said `db.select()` and the column
// happened to exist.
//
// WHAT IT COST, measured prod 2026-08-19. GET /v1/sandboxes runs at 570→2241
// calls/hour (4x in 12 h, all bare, all defaulting to 50 rows) and bursts to
// 145/min. At 683 kB a call that burst is 99 MB/min of Buffer churn, and the
// control plane's [mem] line reported growth=139MB/min with external=2.11 GB
// against heapTotal=0.07 GB — i.e. essentially all of it outside the JS heap,
// which is where serialised response bodies live. rss crossed the 3.00 GB
// handover line at 01:05:16Z and the CP performed a blue-green handover whose
// own log says: "THIS DOES NOT FIX THE LEAK ... A RISING count here is the leak
// getting worse and is the signal to escalate."
//
// Dropping the column takes the page from 683 kB to ~30 kB.
//
// SAME SHAPE AS #666, which stopped the admin list endpoints shipping
// host_commands.payload after 66.9% of polls were found carrying live tokens.
// Same defect, different table: a list query that selects everything, on a
// table with one sensitive fat column.
//
// getTableColumns rather than a hand-written allowlist ON PURPOSE: an allowlist
// silently drops any column added later, so a new field would go missing from
// list responses with nothing failing. This way the default is "included" and
// only env_vars is named.
export { SANDBOX_LIST_COLUMNS, sandboxPage, sandboxChildPage } from '../sandboxInventoryPage';
/**
 * The region of a fork or clone row. The child is placed on its source's host,
 * so it lives where that host lives: the answer create records (the placed
 * host's region), with the source's own column as the fallback for a host row
 * that no longer exists. Both inserts once left the column NULL, so the
 * serializer above answered `region: null` and pointed api_url at the home
 * apex, and the home control plane, unable to prove where the box lives,
 * refused GET and DELETE with 503 region_unavailable: a US fork could not be
 * deleted through api.platinum.dev and kept billing (2026-10-04).
 */
export function childRegion(sbx: { hostId: string | null; region: string | null }) {
  return sqlExpr<string | null>`COALESCE((SELECT region FROM hosts WHERE id = ${sbx.hostId}), ${sbx.region ?? null})`;
}

/**
 * env_var_keys of a row, derived from env_vars in the database exactly as the
 * sandboxes_env_derived trigger (drizzle 0137) derives the column: the names of
 * an object, '{}' for anything else. For a row whose column is NULL (the
 * backfill skipped archived rows); only the names come back, not the values.
 */
const ENV_VAR_KEYS_DERIVED = sqlExpr<string[]>`CASE WHEN jsonb_typeof(${sandboxes.envVars}) = 'object'
  THEN COALESCE((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(${sandboxes.envVars}) AS k), '{}'::text[])
  ELSE '{}'::text[] END`.mapWith(sandboxes.envVarKeys);
/** env_vars when it is neither an object nor JSON null (no writer stores one), else NULL. */
const ENV_VARS_IF_NOT_OBJECT = sqlExpr<unknown>`CASE WHEN jsonb_typeof(${sandboxes.envVars}) IN ('object', 'null') THEN NULL ELSE ${sandboxes.envVars} END`
  .mapWith(sandboxes.envVars);

// EVERY single-sandbox response goes through here (GET /:id, its tombstone and
// host-edge paths, PATCH /:id), so this is where env_vars stops. The row holds
// every value the owner injected (on Kortix, each project secret and connector
// credential of the session), and GET /:id returned them in plaintext to any
// holder of the org key and to a host key for every box on its host (reported
// 2026-09-25 alongside KRTX-197). The list endpoint had already dropped the
// column for size (SANDBOX_LIST_COLUMNS). Nothing in this repo reads the value
// back — the SDKs and CLI only SEND env on create — so the response carries
// the names alone, which is what a caller legitimately needs to know.
const withPublicRegion = <T extends { region?: string | null }>(row: T): Omit<T, 'envVars' | 'envVarKeys' | 'envVersion'> & { env_var_keys: string[]; datacenter: string | null; agent_ready: boolean | null; runtime_ready: boolean | null; runtime_reason: string | null; memory_saved: boolean | null } => {
  // env_var_keys and env_version are the trigger-derived columns (drizzle 0137): the
  // names come from env_var_keys when the row has them, and the version is internal.
  // A row the backfill did not reach (keys NULL) still answers from env_vars when
  // the caller loaded it; LIST never does, so it reports [] there exactly as before.
  // gpu_model is the model it was last placed on, by the name a create asks for
  // it with; gpuType is only what the create asked for.
  const { envVars, envVarKeys, envVersion: _envVersion, maxCostMicros, expiresAt, gpuModel, ...s } = row as T & {
    envVars?: Record<string, string> | null; envVarKeys?: string[] | null; envVersion?: number; maxCostMicros?: number | null; expiresAt?: Date | string | null;
    gpuModel?: string | null;
  };
  // The hard lifetime (ttl_seconds), when the row was read with it.
  const lifetime = Object.hasOwn(row as object, 'expiresAt') ? { expires_at: expiresAtJson(expiresAt) } : {};
  // The spend cap in the dollars it was set in (max_cost_usd); null = none.
  const max_cost_usd = maxCostMicros == null ? null : microsToUsd(Number(maxCostMicros));
  const env_var_keys = envVarKeys ? [...envVarKeys].sort() : Object.keys(envVars ?? {}).sort();
  const rr = deriveRuntimeReadiness(s as any);
  const pub = publicRegionForDatacenter(s.region ?? null);
  // api_url tells the client which control plane owns this sandbox. Today it is
  // the same apex for every sandbox (inert until PT_REGIONAL_API=1 and the
  // regional DNS exists), but shipping the FIELD now means SDKs can pin to it
  // before a second region exists — so deployed clients already route correctly
  // on the day it appears, instead of needing a coordinated upgrade.
  // memory_saved: whether the latest stop saved memory (startRestore.ts). false
  // means the next start cold-boots the disk: every process is gone.
  // restart / agent_unready_since / heal_after_s: a guest that stopped
  // answering, and what is being done about it (boxRestart.ts).
  return { ...s, gpu_model: gpuModel ? gpuTypeOf(gpuModel) : null, env_var_keys, max_cost_usd, ...lifetime, region: pub as any, datacenter: (s.region ?? null) as string | null, api_url: apiOriginForRegion(pub), agent_ready: deriveAgentReady(s as any), runtime_ready: rr.runtime_ready, runtime_reason: rr.runtime_reason, memory_saved: memorySavedFromRow(s as any), ...publicRestartFields(s as any) } as any;
};

/**
 * `root_disk` of one sandbox (vol/rootDisk.ts), null when it does not boot from
 * a volume. A failed lookup answers null rather than failing the read.
 */
/**
 * The create response's volume_mounts, every mount as GET /v1/sandboxes/:id
 * shows it (held optional ones included), and volume_mount_failures, the
 * optional mounts whose volume did not resolve (no row), only when there are
 * any. Announces the holds (vol/optionalMounts.ts).
 */
async function createdMounts(
  orgId: string, sandboxId: string, held: HeldMount[],
  read?: ReturnType<typeof sandboxMounts>,
) {
  // The sandbox is committed: a failed volume read must not turn that into a
  // 500 (a retry without an idempotency key would create a second sandbox).
  // The holds are still announced and the unresolved ones still reported.
  let mounts: Awaited<ReturnType<typeof sandboxMounts>> | null = null;
  try { mounts = await (read ?? sandboxMounts(sandboxId)); } catch (e) {
    console.warn('[volume_mounts] lookup failed after create', (e as Error)?.message);
  }
  const failures = held.filter((h) => !h.vol).map(serializeUnresolvedHold);
  if (held.length) {
    const rows = mounts
      ? [...mounts, ...failures.map((f) => ({ id: null, mount_path: f.mount_path, required: false, code: f.code, state: f.state }))]
      : held.map((h) => ({ id: null, mount_path: h.spec.mountPath, required: false, code: h.code, state: h.state }));
    (await import('../vol/optionalMounts')).announceHolds(orgId, sandboxId, rows);
  }
  return { ...(mounts ? { volume_mounts: mounts } : { mounts_unavailable: true }), ...(failures.length ? { volume_mount_failures: failures } : {}) };
}

/** volume_mounts of one sandbox, or `false` when the lookup failed (the read answers without them). */
async function safeSandboxMounts(sandboxId: string) {
  try { return await sandboxMounts(sandboxId); } catch (e) {
    console.warn('[volume_mounts] lookup failed', (e as Error)?.message);
    return false as const;
  }
}

/** A mount refusal from inside the create transaction; a lock timeout says when to retry. */
function volReply(c: any, e: VolConflict) {
  if (e.status === 503 && typeof e.extra.retry_after === 'number') c.header('Retry-After', String(e.extra.retry_after));
  return err(c, e.status, e.code, e.message, e.extra);
}

async function safeRootDisk(sandboxId: string) {
  try { return await rootDiskFor(sandboxId); } catch (e) {
    console.warn('[root_disk] lookup failed', (e as Error)?.message);
    return null;
  }
}

/** `work_disk` of one sandbox (ptxp-v2 P1: its exclusive work volume), null when it has none. */
async function safeWorkDisk(sandboxId: string) {
  try { return await workDiskFor(sandboxId); } catch (e) {
    console.warn('[work_disk] lookup failed', (e as Error)?.message);
    return null;
  }
}

/** `home_disk` of one sandbox (M0: its writable shared home volume), null when it has none. */
async function safeHomeDisk(sandboxId: string) {
  try { return await homeDiskFor(sandboxId); } catch (e) {
    console.warn('[home_disk] lookup failed', (e as Error)?.message);
    return null;
  }
}

// Optional human-friendly sandbox label. Letters,
// numbers, spaces, dots, underscores and hyphens; must start alphanumeric.
// Unique per-org among non-deleted sandboxes (enforced by the partial unique
// index sandboxes_org_name_uniq + a pre-check that returns a clean 409).
const SBX_NAME_MAX = 63;
const SBX_NAME_RE  = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const SBX_NAME_MSG = 'name may contain letters, numbers, spaces, dots, underscores and hyphens, and must start with a letter or number';
// A blank/whitespace-only string means "no name" — coerce to undefined/null so
// callers (and the dashboard, which always sends the field) don't 400 on "".
const sbxNameSchema = z.string().trim().min(1).max(SBX_NAME_MAX).regex(SBX_NAME_RE, SBX_NAME_MSG);

/**
 * PATCH /v1/sandboxes/:id/env body.
 *
 * A null value REMOVES that key; an absent key is left untouched. Merge rather
 * than replace, so a caller that knows about one variable cannot silently drop
 * every other variable the sandbox was created with.
 */
const SandboxEnvPatchBody = z.object({
  env: z.record(z.string(), z.string().nullable()),
});

/** Most keys one PATCH /:id/env names. A real patch names a handful. */
export const ENV_PATCH_MAX_KEYS = 1024;
/** Keys the PATCH /:id/env log line names before it says "+N more". */
const ENV_PATCH_LOG_KEYS = 64;

/**
 * Why a PATCH /:id/env body is refused before the row is touched, or null.
 * A key that is SET must be a name env(1) and the guest can carry
 * (ENV_KEY_RE): a stored key outside it makes every later /exec and /run-code
 * of the sandbox a 400 (envArgv). A REMOVED (null) key is judged against the
 * stored env instead (envPatchUnknownRemovals), so a box that already holds
 * such a key from create can still drop it.
 */
export function envPatchRefusal(env: Record<string, string | null>): string | null {
  const keys = Object.keys(env);
  if (keys.length > ENV_PATCH_MAX_KEYS) return `env names ${keys.length} keys; one PATCH takes at most ${ENV_PATCH_MAX_KEYS}`;
  const bad = keys.find((k) => env[k] !== null && !ENV_KEY_RE.test(k));
  return bad === undefined ? null : `invalid env var key ${JSON.stringify(bad.slice(0, 64))}: letters, digits and _ only, not starting with a digit`;
}

/** The null (remove) keys of a patch that are neither valid names nor stored: refused. */
export function envPatchUnknownRemovals(current: Record<string, string>, env: Record<string, string | null>): string[] {
  return Object.keys(env).filter((k) => env[k] === null && !ENV_KEY_RE.test(k) && !Object.hasOwn(current, k));
}

/** POST /:id/backup (manual, non-admin): 3 back to back, then one per 10 minutes per sandbox. */
export const BACKUP_BURST = 3;
export const BACKUP_RATE_PER_S = 1 / 600;

/** POST /:id/ssh-keys: at most this many keys, each 1..SSH_KEY_MAX_CHARS chars. */
export const SSH_KEYS_MAX = 64;
export const SSH_KEY_MAX_CHARS = 16 * 1024;

/** Why a POST /:id/ssh-keys `keys` array (or a create's `ssh_keys`, named by `field`) is refused, or null. */
export function sshKeysRefusal(keys: unknown[], field = 'keys'): string | null {
  if (keys.length > SSH_KEYS_MAX) return `${field}[] holds ${keys.length} keys; at most ${SSH_KEYS_MAX}`;
  const i = keys.findIndex((k) => typeof k !== 'string' || k.length < 1 || k.length > SSH_KEY_MAX_CHARS);
  return i === -1 ? null : `${field}[${i}] must be a string of 1 to ${SSH_KEY_MAX_CHARS} characters`;
}

/**
 * Ceiling on the RESULT of a patch, not on the patch itself — otherwise a
 * sequence of small patches walks past anything a single create could set.
 * Matches the practical bound create is held to by SPAWN_BODY_MAX.
 */
const SANDBOX_ENV_MAX_BYTES = 256 * 1024;

/**
 * Apply an env patch to a sandbox's current envVars.
 *
 * MERGE, not replace: a null value removes that key, an absent key is left
 * untouched. Replacing wholesale would mean a caller that knows about one
 * variable silently drops every other variable the sandbox was created with —
 * and for a sandbox whose env holds credentials, that is a box that can never
 * authenticate again.
 *
 * Exported so the rule is tested directly rather than through a copy of it.
 */
export function mergeSandboxEnv(
  current: Record<string, string>,
  patch: Record<string, string | null>,
): Record<string, string> {
  const next: Record<string, string> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  return next;
}

/**
 * Linux MAX_ARG_STRLEN: the most one environment string `KEY=VALUE\0` may be
 * for execve to accept it. The guest's PID 1 (pt-init) exports every envVar and
 * then execs invm-agent and the image entrypoint, so ONE longer string makes
 * every exec in the guest fail with E2BIG: the agent never starts and the create
 * fails as "in-VM agent didn't respond" — after 4 boot attempts on each of 3
 * hosts. Prod, 7 days to 2026-10-14: all 25 creates carrying a longer string
 * failed that way (212-330 s each); all 1,587 under it booted.
 */
export const GUEST_ENV_STRING_MAX_BYTES = 128 * 1024;

/** The envVars whose `KEY=VALUE\0` is longer than one exec will take, largest first. */
export function oversizedGuestEnv(env: Record<string, string>): { key: string; bytes: number }[] {
  const out: { key: string; bytes: number }[] = [];
  for (const [k, v] of Object.entries(env)) {
    const bytes = Buffer.byteLength(k, 'utf8') + 1 + Buffer.byteLength(v, 'utf8') + 1;
    if (bytes > GUEST_ENV_STRING_MAX_BYTES) out.push({ key: k, bytes });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function guestEnvTooLargeBody(over: { key: string; bytes: number }[]) {
  return {
    error: `env var ${over[0].key} is ${over[0].bytes} bytes as KEY=VALUE; one environment string is limited to `
      + `${GUEST_ENV_STRING_MAX_BYTES} bytes (Linux MAX_ARG_STRLEN), and a longer one stops the sandbox from booting. `
      + 'Write large values to a file instead (PUT /v1/sandboxes/:id/files) and pass its path.',
    code: 'env_var_too_large',
    keys: over.map((o) => o.key),
    limit: GUEST_ENV_STRING_MAX_BYTES,
  };
}

// PATCH /v1/sandboxes/:id body. name is nullable: a blank/whitespace string or
// explicit null clears the label (the id is displayed again).
const RenameBody = z.object({
  name: z.preprocess(
    (v) => (v == null || (typeof v === 'string' && v.trim() === '') ? null : v),
    sbxNameSchema.nullable(),
  ),
});

/**
 * A create body that lists ports under any name but `expose` is refused with
 * this, because the alternative is a sandbox that silently has none.
 */
const PORTS_ALIAS_MSG =
  'ports are exposed with `expose: [{ port, public }]` on create (or POST /v1/sandboxes/:id/expose afterwards); '
  + '`exposed_ports` is the READ-ONLY field on a sandbox row and is not accepted here';

/**
 * The largest disk_gb a sandbox whose root disk is NOT a volume may have, with
 * GPUs or without: its backup and its archive are one upload of the whole disk,
 * which must finish in 40 minutes (hostCommandPolicy.ts
 * BACKUP_UPLOAD_BUDGET_MAX_S), about 105 GB at the 45 MiB/s measured there.
 */
const NON_ROOT_DISK_MAX_GB = 100;
/** The schema's ceiling on disk_gb: a root-volume sandbox's, before its plan's cap (rootDiskCapGb). */
const ROOT_DISK_SCHEMA_MAX_GB = 1000;
/**
 * The largest ram_mb of a sandbox whose root disk is NOT a volume: its stop
 * saves a memory image, and the host's prefault budget is sized for at most
 * this (hostCommandPolicy.ts PREFAULT_HOST_CEILING_S, host-agent pause.go).
 */
const NON_ROOT_RAM_MAX_MB = RAM_MAX_MB_WITHOUT_GPU;
/** A root-volume sandbox's: a stop is a commit of its disk, never a memory image. */
const ROOT_RAM_SCHEMA_MAX_MB = 65536;
/** /resize's (and create's) ceiling on cpu. */
const RESIZE_CPU_SCHEMA_MAX = CPU_MAX_WITHOUT_GPU;
/**
 * A GPU sandbox's ceilings on cpu and ram_mb, whatever its root disk is. It
 * cold-boots and stops without memory, so no memory image bounds its RAM, only
 * the time a host takes to pin it before the boot (hostCommandPolicy.ts gpuPinS).
 */
const GPU_CPU_MAX = 64;
const GPU_RAM_MAX_MB = 262144;

// Strip RESERVED keys the control plane writes and trusts. 'pool' exempts
// a VM from the usage sampler AND the negative-balance reaper (perpetual
// free, unstoppable compute if user-settable — audit finding); maintenance,
// vmDisk and diskGrow drive drain force-stops and disk-pressure events; and
// last_start / last_stop are the records behind a sandbox's restore and
// memory_saved fields, which a caller must not be able to forge. Silent strip,
// not 400: SDKs pass metadata through opaquely and a reject would break them.
// liveResize (an open live-resize claim) and liveResizeRange (what the host
// says the VM can be resized to) are written by liveResize.ts and the heartbeat.
// browser_id marks the sandbox the browsers service made for a browser, and
// deleting the browser deletes it (browsers/service.ts deleteSandboxes): a
// caller's tag put any sandbox in the reach of a browsers:write key. The
// service sets it through serviceMetadataOf below. browser_profile_id is the
// saved profile that browser started from, and picks its residential session
// (residentialGrants.ts browserProfileOf): a caller's would put a sandbox on
// another profile's exit IP. residentialProvider (and residentialProviderMovedAt)
// is the residential provider a sandbox's grants come from, which keeps it
// there: a caller's would pick the provider the operator chooses.
// residentialSession is which exit of its residential session a sandbox has
// (residentialGrants.ts residentialSessionOf), moved on by a managed browser whose exit was
// outside its country; residentialExitKey is the session an exit race gave it (and
// residentialExitRaceUntil makes its grants wait for that race): a caller's would pick the exit.
// browserBillingHeld keeps a starting browser's sandbox out of the usage sampler until the browser
// is handed out (billingHold.ts): a caller's would buy unbilled compute. APP_VM_KEY is the app a
// sandbox's charges name (apps/charges.ts): a caller's would put any sandbox's on an app's bill.
export function stripReservedMetadata(m: Record<string, unknown>): Record<string, unknown> {
  const { pool, maintenance, vmDisk, diskGrow, liveResize: _lr, liveResizeRange: _lrr, [LAST_START_KEY]: _ls, [LAST_STOP_KEY]: _lt, [ROOT_PRECONVERT_KEY]: _rp, [ROOT_PRECONVERT_MISSES_KEY]: _rpm, browser_id: _bid, browser_profile_id: _bpid, residentialProvider: _rp2, residentialProviderMovedAt: _rpm2, residentialSession: _rs, residentialExitKey: _rek, residentialExitRaceUntil: _rer, browserBillingHeld: _bbh, [APP_VM_KEY]: _app, ...rest } = m;
  return rest;
}

const BROWSER_ID = /^brw_[0-9A-HJKMNP-TV-Z]{26}$/;
const BROWSER_PROFILE_ID = /^bpf_[0-9A-HJKMNP-TV-Z]{26}$/;
/** The furthest ahead an exit race's deadline may be (browsers/exitRace.ts EXIT_RACE_HOLD_MS is 3 s). */
const EXIT_RACE_UNTIL_MAX_AHEAD_MS = 10_000;
/**
 * The bucket a sandbox warm-pool fill names (sandboxPool.ts routeDeps), or null. Read from the request's env,
 * which only the in-process dispatcher fills (compat/core/dispatch.ts internalRequest's `service`): an HTTP
 * request's env is the Bun server, so no caller can mark its own create. Its own channel, apart from the
 * browsers service's (serviceMetadataOf), whose presence the create reads as a browser's.
 */
/** The host-pool request a copy (fork, clone) of `sbx` sends: the source's own, so it is placed like the box
 *  was, while its org may still use that pool (grantedPoolsFrom over `overrides`). A pool whose grant is gone,
 *  or an org default since removed (orgDefaultPool), is not asked for again: the copy is then a create that names
 *  no pool, never a 403 pool_not_enabled for a pool its caller did not name. */
export function inheritedPoolFrom(overrides: unknown, sbx: { orgId: string; pool?: string | null; poolFallback?: string | null })
  : { pool?: string; pool_fallback?: 'any' | 'none' } {
  const src = poolPlacementOf(sbx);
  if (!src.pool || (src.pool !== 'general' && !grantedPoolsFrom(overrides, sbx.orgId).includes(src.pool))) return {};
  return { pool: src.pool, pool_fallback: src.poolFallback };
}

export function sandboxPoolMarkOf(c: { env?: unknown }): string | null {
  const k = (c.env as { __serviceMetadata?: { sandbox_pool?: unknown } } | undefined)?.__serviceMetadata?.sandbox_pool;
  return typeof k === 'string' && parseBucketKey(k) ? k : null;
}

/**
 * The reserved metadata an in-process service asked a create to carry
 * (compat/core/dispatch.ts internalRequest's `service`), or null. Read from the
 * request's env, which only that dispatcher fills: an HTTP request's env is the
 * Bun server. Only browser_id, and with it the browser's browser_profile_id and
 * residentialSession (the exit its profile last kept, browsers/exitSession.ts), each in the
 * shape the browsers service mints, and an exit race's deadline (residentialExitRaceUntil,
 * epoch ms, at most 10 s ahead) for a browser without a profile, and `pool` for a warm-pool
 * browser without one.
 */
export function serviceMetadataOf(c: { env?: unknown }, now = Date.now()): ServiceMetadata | null {
  const s = (c.env as { __serviceMetadata?: { browser_id?: unknown; browser_profile_id?: unknown; residentialSession?: unknown; residentialExitRaceUntil?: unknown; pool?: unknown; browserBillingHeld?: unknown; hostFloor?: unknown } } | undefined)?.__serviceMetadata;
  if (!s || typeof s !== 'object') return null;
  const { browser_id: id, browser_profile_id: profile, residentialSession: session, residentialExitRaceUntil: until, pool, browserBillingHeld: held, hostFloor } = s;
  if (typeof id !== 'string' || !BROWSER_ID.test(id)) return null;
  const hasProfile = typeof profile === 'string' && BROWSER_PROFILE_ID.test(profile);
  const race = !hasProfile && typeof until === 'number' && Number.isSafeInteger(until) && until > now && until <= now + EXIT_RACE_UNTIL_MAX_AHEAD_MS;
  return {
    browser_id: id,
    ...(hasProfile ? { browser_profile_id: profile as string } : {}),
    ...(typeof session === 'number' && Number.isSafeInteger(session) && session > 0 && session <= MAX_RESIDENTIAL_SESSION ? { residentialSession: session } : {}),
    ...(race ? { residentialExitRaceUntil: until as number } : {}),
    // A warm-pool browser (browsers/warmPool.ts) has no profile: its sandbox is platform inventory
    // (metadata.pool) until a create claims it.
    ...(pool === true && !hasProfile ? { pool: true as const } : {}),
    // A starting browser's sandbox, not billed until the browser is handed out (billingHold.ts).
    ...(held === true ? { browserBillingHeld: true as const } : {}),
    // A warm-pool fill keeping its bucket's floor off the preferred hosts (browsers/preferHosts.ts).
    ...(hostFloor === true && pool === true && !hasProfile ? { hostFloor: true as const } : {}),
  };
}

/**
 * A restricted browser whose guest is not recorded at the current restricted CDP generation
 * (browsers/restrictedGate.ts) is started only by the browsers service's own resume, which marks
 * its call with the browser's id (service metadata, in-process only): never by the host edge's
 * wake-on-connect, nor the owner's /start, /resume or ?resume=true, each of which would bring the
 * older filter and policy back with every URL minted for it working. 403 for the edge, one of the
 * statuses it takes as a definitive refusal; 409 for anyone else.
 */
async function restrictedStartRefusal(c: any, sbx: { id: string; envVarKeys?: string[] | null; envVars?: Record<string, string> | null; state: string }): Promise<Response | null> {
  if (!await restrictedWakeRefused(sbx, serviceMetadataOf(c)?.browser_id)) return null;
  return c.json({ error: 'this restricted browser is brought up to date before it is woken; resume it with POST /v1/browsers/{id}/resume',
    code: 'browser_restricted_stale', state: sbx.state }, c.get('auth')?.role === 'host' ? 403 : 409);
}
/** A create from a global live browser template (browsers/liveImage.ts LIVE_TEMPLATE_PREFIX) that is
 *  not the browsers service's own: refused (the create route). An org's own template of such a name
 *  is the org's, and is not one. */
export const liveBrowserTemplateRefusal = (t: { name?: string | null; orgId?: string | null }, service: { browser_id: string } | null): boolean =>
  isLiveBrowserTemplate(t) && !service;

/** The create's ceilings on auto_stop_minutes and on auto_archive_days / auto_delete_days. */
const AUTO_STOP_MAX_MINUTES = 43200;
const AUTO_DAYS_MAX = 365;

const ProfileRef = z.object({ profile: z.string().min(1).max(64).optional() });
const CreateBody = z.object({
  template: z.string().optional(),
  // A cell's Worker: one plain path segment, its folder under the org prefix.
  worker: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'a worker name is 1-63 of [a-z0-9-], not starting with -').optional(),
  templateID: z.string().optional(),
  // Optional display name. Absent/blank → the sandbox id is shown instead.
  name: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    sbxNameSchema.optional(),
  ),
  image: ImageSpecZ.optional(),
  // All three (cpu / ram_mb / disk_gb) accept both snake & camel case AND
  // are optional — if the caller doesn't send them, the route handler falls
  // back to the TEMPLATE's defaults, not a hardcoded floor. Without this,
  // `POST {template:"kortix-computer"}` would silently get 1c/512m/2g and
  // either OOM (kortix wants 8 GiB) or skip the warm-pool path entirely
  // (the pool config is keyed on the exact 4c/8g/4g shape).
  // cpu: up to 16, or 64 with GPUs. ram_mb: up to 32 GB, or 64 GB when the root
  // disk is a volume (NON_ROOT_RAM_MAX_MB), or 256 GB with GPUs: only a box with
  // a disk-only stop may be that big (no memory image to save). The handler
  // checks which (overCpuSchemaMax, overRamSchemaMax).
  cpu:     z.number().int().min(1).max(GPU_CPU_MAX).optional(),
  ram_mb:  z.number().int().min(128).max(GPU_RAM_MAX_MB).optional(),
  ramMb:   z.number().int().min(128).max(GPU_RAM_MAX_MB).optional(),
  // Up to 100 GB, or up to 1000 GB when the root disk is a volume
  // (root_volume): checked in the handler (NON_ROOT_DISK_MAX_GB, rootDiskCapGb).
  disk_gb: z.number().int().min(1).max(ROOT_DISK_SCHEMA_MAX_GB).optional(),
  diskGb:  z.number().int().min(1).max(ROOT_DISK_SCHEMA_MAX_GB).optional(),
  gpus: z.number().int().min(0).max(8).default(0),
  // Which model the GPUs are (gpuModels.ts): a name such as 'h100', or a PCI id.
  gpu_type: z.string().trim().toLowerCase().regex(GPU_TYPE_RE, "a GPU model such as 'h100', or a PCI id such as '10de:2330'").optional(),
  // metadata serialized capped at 16 KiB so callers can't slip arbitrary blobs
  // (50 MiB JSON would land in sandboxes.metadata jsonb + pollute listings).
  // Keep it small; upload bulk data with the /files API instead.
  metadata: z.record(z.string(), z.unknown()).default({}).refine(
    metadataFits,
    { message: METADATA_TOO_LARGE },
  ).transform((m) => {
    return dropLifetime(stripReservedMetadata(m as Record<string, unknown>));
  }),
  envVars: z.record(z.string(), z.string()).default({}),
  env: z.record(z.string(), z.string()).optional(),   // E2B-style key
  // Parent sandbox. Omit for a root sandbox. Must be a live sandbox in the same
  // org — validated in the handler so an agent driving the API from inside a
  // sandbox can only ever build a subtree under something it already owns.
  parent_id: z.string().min(1).max(128).optional(),
  // Volume mounts: the map {"/data": {"volume", "read_only", "subdir"}} or the
  // legacy array [{"volume_id","mount_path","subpath","mode"}]. Parsed and
  // validated by vol/mounts.ts parseSandboxVolumes. `volume_ids` is the old
  // shorthand, refused explicitly so a caller never silently gets a sandbox
  // without the storage it asked for.
  volume_ids: z.array(z.unknown()).max(32).default([]),
  volumes: z.union([z.array(z.unknown()).max(32), z.record(z.string(), z.unknown())]).optional(),
  // Boot from a volume instead of a copy of the template: true makes one from
  // the template, {"volume": name} boots an existing one (vol/rootVolume.ts).
  root_volume: z.union([z.boolean(), z.object({ volume: z.union([z.string().min(1), z.literal(true)]), delete_with_sandbox: z.boolean().optional() })]).optional(),
  // A never-saved local disk at /scratch for rebuildable data (caches, package
  // stores, node_modules, build output, Docker, dev databases), in GiB. Only
  // with root_volume, behind flags.scratch_disk_enabled (scratchDisk.ts).
  // scratch_from: a sandbox whose scratch disk is copied when this one lands on
  // its host (a fork); empty otherwise.
  scratch_gb: z.number().int().min(0).max(400).optional(),
  scratch_from: z.string().min(1).max(128).optional(),
  ssh_keys: z.array(z.string()).default([]), // OpenSSH public keys, one per line
  // Auto-lifecycle — the sole description of a sandbox's lifecycle. 0 = disabled
  // (never make that transition). Omitted fields fall back to the defaults in the
  // transform below; explicit caller values (including 0) always win.
  auto_stop_minutes:  z.number().int().min(0).max(AUTO_STOP_MAX_MINUTES).optional(),
  auto_archive_days:  z.number().int().min(0).max(AUTO_DAYS_MAX).optional(),
  auto_delete_days:   z.number().int().min(0).max(AUTO_DAYS_MAX).optional(),
  // Whether an inbound preview request may wake this sandbox when it is
  // stopped or archived. Omitted = true (the historical behavior). false = only
  // an explicit /start or /resume by the owner brings it back.
  auto_resume:        z.boolean().optional(),
  // Spend cap for this sandbox over its life, in dollars (sandboxBudget.ts). Omitted = no cap.
  max_cost_usd:       z.number().positive().max(MAX_COST_USD_MAX).optional(),
  // Disposable CI jobs do not need periodic recovery snapshots. Opt-in field:
  // omission preserves the existing 60-minute policy for every other caller.
  backup_interval_min: z.number().int().min(0).max(43200).optional(),
  // Hard lifetime: past it the sandbox is deleted (sandboxTtl.ts). Written by
  // the create's INSERT (expires_at), in the create transaction; a runner
  // create's comes from its plan (runners/apiRunner.ts planRunner).
  ttl_seconds:        ttlSecondsSchema.optional(),
  // The runner shorthand: expanded by the wrapper into the fields above before
  // this parse, so a body here never carries it (runners/apiRunner.ts planRunner).
  runner:             z.unknown().optional(),
  language:           z.enum(['python', 'bash', 'node', 'sh']).optional(),
  // Public region (e.g. 'eu-west' — see GET /v1/regions). Optional: absent →
  // inherit the template's region, else anywhere. Validated against the region
  // registry in the handler (unknown → 400). The scheduler expands it to all
  // the datacenters in that region and places on any with capacity (fallback),
  // so callers never pin a single datacenter. Legacy raw DC codes still accepted.
  region:             z.string().min(1).max(64).optional(),
  // Execution backend (base layer — see src/runtimes.ts). Default 'microvm'.
  // Validated against the runtime registry in the handler; a registered-but-
  // unimplemented runtime (e.g. 'wasm') is refused 501 until its logic lands.
  runtime:            z.string().min(1).max(32).optional(),
  // Host pool (src/hostPools.ts) — e.g. 'fast'. Placed on a host in that pool
  // when one has room; otherwise `pool_fallback` decides: 'any' (the default)
  // places on the general fleet, 'none' refuses with the no-capacity 503.
  // 'general' = the general fleet only. Omitted = the general fleet, or the
  // org's default pool when an operator set one with its grant (orgDefaultPool,
  // fallback 'any'). A dedicated pool needs a per-org grant
  // (limits.org_overrides[org].pools). Not to be confused with the
  // reserved metadata.pool key below, which marks warm-pool VMs.
  pool:               poolNameSchema.optional(),
  pool_fallback:      poolFallbackSchema.optional(),
  // Force cold-boot (skip warm-pool claim). Default false. Useful for
  // predictable startup timing in benchmarks.
  skipWarmPool:       z.boolean().default(false),
  // Blocking create: hold the response until state=running (same as
  // `?wait_for_state=running`). Callers were already sending this.
  wait:               z.boolean().default(false),
  // Inline expose: do the work that POST /v1/sandboxes/:id/expose does, but
  // in the same round-trip as create. Saves one EU↔caller RTT (~50-200 ms)
  // and removes the awkward "running but not yet reachable" window where
  // /kortix/health 503s because the proxy route isn't wired yet. Each entry
  // is treated exactly the same as the standalone endpoint — same HMAC
  // token, same generation tracking, same metadata.exposures shape — so
  // SDKs can mix-and-match. Capped at 8 ports per spawn (abuse guard).
  expose: z.array(exposeReqSchema).max(8).optional(),
  // A CREATE THAT NAMES PORTS THE WRONG WAY IS A 400, NOT A SHRUG. The field a
  // caller READS BACK on every sandbox row is `exposed_ports`, so that is what
  // they send on the next create — and zod, non-strict, dropped it in silence.
  // The sandbox then came up with no ports at all and the failure surfaced much
  // later, from a different component, as an edge page reading
  // `port-not-exposed`. Measured 2026-09-06 while timing cells on dev: every
  // request to a freshly created cell 404'd for ~40 minutes of measurement
  // before the create body turned out to be the cause. Naming the right field
  // costs one line here and saves that hunt.
  exposed_ports: z.never({ error: PORTS_ALIAS_MSG }).optional(),
  exposedPorts:  z.never({ error: PORTS_ALIAS_MSG }).optional(),
  ports:         z.never({ error: PORTS_ALIAS_MSG }).optional(),
  // Network policy at create time. Deliberately NOT a post-create step: the
  // host applies this to the TAP before cloud-hypervisor starts, so a sandbox
  // created with a locked-down policy never has a route out — not even for the
  // duration of its own boot. Shape + validation live in ./network.ts; kept
  // loose here so its human error messages survive instead of collapsing into
  // a generic zod path.
  network: z.unknown().optional(),
  allow_internet_access: z.boolean().optional(),
  allowInternetAccess:   z.boolean().optional(),
  // Org secrets attached in the SAME request that creates the sandbox. Entries
  // are a secret id/name, or an object naming the alias and header — see
  // parseAttachSpecs in ./sandboxSecrets, which is the only definition of the
  // shape and is shared with PUT /v1/sandboxes/:id/secrets.
  //
  // Kept `unknown` here for the same reason `network` is: its refusals are
  // human sentences a caller can act on ("secret X is listed twice", "secret X
  // may not be written into Y — it permits Z"), and running them through zod
  // would collapse every one of them into a generic path error.
  secrets: z.unknown().optional(),
  // An agent profile (agentProfiles/), by name or id: its keys join `secrets` and its model settings join the env.
  // Unchecked here: with profiles off for the org it is dropped like any unknown field (ProfileRef checks it).
  profile: z.unknown().optional(),
}).transform((b) => {
  // Default lifecycle when a field is omitted: never auto-stop, auto-ARCHIVE 7d
  // after stop (offload to S3, local disk freed, resumable on start — never a
  // data loss), never auto-DELETE. An explicit caller value (including 0) always
  // wins. The create handler further clamps auto_archive_days to the org's
  // retention max / hard 30d ceiling once orgId is known.
  const d = { stop: 0, archive: 7, del: 0 };
  let stop    = b.auto_stop_minutes ?? d.stop;
  const archive = b.auto_archive_days ?? d.archive;
  const del     = b.auto_delete_days  ?? d.del;
  // Operator-enforced max idle cap. When PT_MAX_AUTO_STOP_MINUTES is set,
  // we clamp the resolved auto_stop_minutes — including the 0 ("never")
  // case — to the cap. Prevents zombie-VM accumulation at 10k-user scale
  // where most users won't set auto_stop_minutes explicitly. Default 0
  // (env unset) = no cap, preserving today's behaviour.
  const maxStopCap = parseInt(process.env.PT_MAX_AUTO_STOP_MINUTES ?? '0');
  if (maxStopCap > 0) {
    if (stop === 0 || stop > maxStopCap) stop = maxStopCap;
  }
  // No template is left null here: the handler resolves the default (see
  // src/defaultTemplate.ts), or, when `image` is present, rewrites this field
  // to the freshly-built (or cache-hit) template_id before the lookup runs.
  return {
    ...b,
    template: b.template ?? b.templateID ?? null,
    ram_mb:  b.ram_mb  ?? b.ramMb,
    disk_gb: b.disk_gb ?? b.diskGb,
    envVars: { ...(b.env || {}), ...b.envVars },
    auto_stop_minutes: stop,
    auto_archive_days: archive,
    auto_delete_days:  del,
  };
});

// `cmd` accepts either a string ("echo hi && ls") — which we wrap in
// sh -c — or an array (["echo","hi"]) for direct execve. Common SDKs both
// accept either; rejecting one form was a DX paper cut.
// POST /:id/schedules (flags.sandbox_schedules, sandboxSchedules.ts). The
// command is a managed process, so its deadline is the process ceiling (24 h),
// not /exec's.
const ScheduleBody = z.object({
  cron: z.string().min(1).max(200),
  cmd: z.union([z.string().min(1).max(16_384), z.array(z.string().max(16_384)).min(1).max(256)]).transform(
    (v) => Array.isArray(v) ? v : ['sh', '-c', v],
  ),
  timeout_s: z.number().int().min(1).max(86_400).default(3600),
  stop_after: z.boolean().default(true),
}).strict();

const schedulesOff = (c: any) => err(c, 403, 'schedules_not_enabled', 'schedules are not enabled in this environment');

// POST /:id/keys (sandboxKeys.ts): a key confined to this sandbox.
const SandboxKeyBody = z.object({
  name: z.string().min(1).max(120).optional(),
  expires_at: z.string().datetime({ offset: true }).optional(),
}).strict();

/**
 * The largest timeout_ms the exec routes ACCEPT. Not what applies: every
 * accepted value is clamped to the request budget (MAX_EXEC_TIMEOUT_MS, ~85 s)
 * and the response says so. It used to be 300000, refused with a 400 above
 * that, which contradicts the clamp's own rule (admit a generous timeout, shrink
 * the deadline): a benchmark harness that passes 600000 as a safety margin for
 * a command that finishes in seconds got a 400 on every call (a benchmark client's
 * cpu, fs-io and dax sandbox benchmarks, Dev 2026-12-04). One hour bounds the
 * field to a sane number without refusing such callers.
 */
export const EXEC_TIMEOUT_FIELD_MAX_MS = 3_600_000;

const ExecBody = z.object({
  cmd: z.union([z.string().min(1), z.array(z.string()).min(1)]).transform(
    (v) => Array.isArray(v) ? v : ['sh', '-c', v],
  ),
  timeout_ms: z.number().int().min(100).max(EXEC_TIMEOUT_FIELD_MAX_MS).default(30000),
});

/**
 * The edge's budget for ONE synchronous exec request, end to end.
 *
 * This is the edge's number, not a product choice. api.platinum.dev is reached
 * through a reverse proxy whose `response_header_timeout` is 90s (the
 * `proxy_to_bun` snippet in infra/caddy/Caddyfile), itself under the CDN's
 * ~100s origin ceiling. Past that the response the caller receives is not ours
 * at all — the edge substitutes an HTML error page, so a typed client sees
 * markup and an undefined error code. Measured against the hosted API: `sleep
 * 30` returned in 30.2s, `sleep 110` died at 90.2s with an HTML 504.
 *
 * Everything one request does has to fit inside this single number: reading the
 * body, the sandbox lookup, the guest RPC, a queued re-dispatch after a vsock
 * failure, and writing the response. So the handler stamps a deadline at
 * `EXEC_REQUEST_BUDGET_MS` from the moment it accepts the request, and every
 * wait below is derived from what is LEFT of it. Giving each stage its own
 * fresh allowance is exactly how this path outlived the edge even with the
 * command deadline clamped: a clamped 85s command, then a fresh `timeout_ms +
 * 5000` queued wait, is 90s of waiting plus whatever the request had already
 * spent getting there.
 *
 * 88s, not 90s: the cut was measured at 90.2s, and the 2s that leaves is 10x
 * the ~0.2s of end-to-end dispatch the same measurements show (30.2s for a 30s
 * command). src/exec.timeoutcap.test.ts pins this against the Caddyfile, and
 * pins every stage's share of it, so they cannot drift apart unnoticed.
 */
const EXEC_REQUEST_BUDGET_MS = 88_000;

/**
 * Held back from the budget for the work that happens AFTER the last wait
 * returns: serializing the result (guest stdout can be megabytes), the audit
 * write on the queued path, and putting the response on the socket. The
 * deadline bounds producing the answer; this is what pays for delivering it.
 */
const EXEC_RESPONSE_RESERVE_MS = 1_000;

/**
 * What execInvm adds to the command's own deadline when it dials the guest RPC
 * (`timeoutMs + 2000`, invmAgent.ts). The guest is expected to stop the command
 * at its deadline and answer; this is how long we then wait on the guest
 * itself, so it is the last thing that can still be running when the budget
 * runs out. Kept in step with invmAgent.ts by src/exec.timeoutcap.test.ts.
 */
const EXEC_RPC_SLACK_MS = 2_000;

/**
 * What the queued fallback needs on top of the command's own deadline: the
 * host-agent has to claim the row, dial the guest, and write the result back.
 * The same 5s this path has always allowed — but spent OUT of the budget now
 * rather than added on top of it.
 */
const QUEUED_DISPATCH_SLACK_MS = 5_000;

/**
 * The least command deadline worth enqueuing on the fallback path. Below this
 * the row is doomed on arrival — the host would run the payload a second time
 * and the request would be gone before the result landed — so the caller gets
 * the typed `exec_timeout` instead of a dispatch nobody is waiting for.
 */
const MIN_QUEUED_EXEC_MS = 1_000;

/**
 * The longest a command can run and still have its answer reach the caller:
 * the whole request budget, less what the guest RPC and the response need after
 * it. Derived, not chosen — 85s.
 *
 * An over-budget `timeout_ms` is CLAMPED to this, never refused — everything
 * that works today keeps working, and a caller that asked for more is told what
 * actually applied (`timeout_ms` + `timeout_ms_clamped` on the response). What
 * changes is only the failure mode past the budget: the product's own
 * `{ok:false, error:"timeout", timed_out:true}` result instead of an HTML page
 * from the edge. Going lower would start killing commands that succeed today —
 * a command that runs 85s returns at ~85.2s right now, and must keep doing so.
 *
 * It is a ceiling, not the deadline: a request that has already spent part of
 * the budget gets what is left of it, which is what makes the total hold.
 *
 * The exception is an org with long commands on (flags.exec_long_stream,
 * execLongStreamEnabled; off by default): there an over-budget `timeout_ms`
 * streams instead (STREAMED_EXEC_MAX_MS below), and a call at or under this is
 * answered exactly as for every other org.
 *
 * Work that genuinely needs longer belongs on POST /:id/processes, whose
 * deadline is enforced in the guest and needs no HTTP request held open.
 */
export const MAX_EXEC_TIMEOUT_MS = EXEC_REQUEST_BUDGET_MS - EXEC_RPC_SLACK_MS - EXEC_RESPONSE_RESERVE_MS;

/**
 * LONG COMMANDS OVER ONE REQUEST: the longest command a streamed /exec runs.
 * Per org, off by default: flags.exec_long_stream, or the org's own
 * limits.org_overrides[org].execLongStream (execLongStreamEnabled). Off, a
 * timeout_ms over MAX_EXEC_TIMEOUT_MS is clamped to it as it always was.
 *
 * A command asked to run longer than MAX_EXEC_TIMEOUT_MS used to be clamped to
 * it and killed there: on Dev (2026-12-05) `sleep 100; echo done` with
 * timeout_ms 150000 came back `timed_out` at 85.2 s. That is how a build step
 * of a benchmark (or a customer's npm install) failed over /exec, the one call
 * every SDK and adapter already makes, through adapters we cannot change.
 *
 * What binds at the edge is time to the first byte, not the length of the
 * response: the proxy in front of the CP waits 90 s for response HEADERS
 * (infra/caddy/Caddyfile response_header_timeout) and flushes every write
 * (flush_interval -1); the CDN waits ~100 s between two reads. So such a call
 * answers 200 at once, writes one space every STREAMED_EXEC_KEEPALIVE_MS until
 * the outcome is known, then the JSON body the synchronous path would have sent
 * (JSON allows leading whitespace). See streamExec.
 *
 * 290 s keeps the guest RPC (the command's deadline + EXEC_RPC_SLACK_MS) under
 * the host-agent's backstop on the vsock connection exec travels
 * (execVsockDeadline, 305 s, hosts/host-agent/cmd/host-agent/vsockrpc.go). A
 * longer `timeout_ms` (the field accepts up to 3600000) is clamped to it, with the
 * usual echo. src/exec.longstream.test.ts pins both numbers. Work that needs
 * longer, or its output while it runs, belongs on POST /:id/processes.
 */
export const STREAMED_EXEC_MAX_MS = 290_000;

/**
 * The streamed call's own budget, for the same one-budget rule as the
 * synchronous path (EXEC_REQUEST_BUDGET_MS): the direct attempt and a queued
 * re-dispatch after a lost dial both spend out of it. Sized so a command handed
 * STREAMED_EXEC_MAX_MS at the start of the budget fits with the guest RPC slack
 * and the response reserve after it, as MAX_EXEC_TIMEOUT_MS fits the edge's.
 */
const STREAMED_EXEC_BUDGET_MS = STREAMED_EXEC_MAX_MS + EXEC_RPC_SLACK_MS + EXEC_RESPONSE_RESERVE_MS;

/**
 * How often a streamed exec writes its keepalive space. Far under both cuts it
 * keeps alive (the proxy's 90 s, the CDN's ~100 s between reads) and under
 * Bun's own idle timeout, so one late tick never costs the call.
 * PT_EXEC_STREAM_KEEPALIVE_MS overrides it, read on every call, for tests.
 */
const STREAMED_EXEC_KEEPALIVE_MS = 15_000;
function streamedExecKeepaliveMs(): number {
  const n = Number(process.env.PT_EXEC_STREAM_KEEPALIVE_MS);
  return Number.isFinite(n) && n > 0 ? n : STREAMED_EXEC_KEEPALIVE_MS;
}

/**
 * How soon after dispatch a streamed call's lost connection still counts as a
 * dial that never landed. isRetryableExecFailure reads a reset or a refused
 * connection as "never delivered", which holds for a call that fails at once.
 * A streamed command can fail that way 200 s into its run (a host-agent
 * restart), and re-queueing it then runs it a second time. Within 5 s the
 * command cannot have meaningfully run; past it the call answers exec_transport
 * ("may still be running") instead of re-queueing. The synchronous path keeps
 * its rule unchanged.
 */
const STREAMED_REQUEUE_WINDOW_MS = 5_000;

/**
 * The visibility timeout of a streamed call's queued row. sandbox.exec's own is
 * 60 s (hostCommandPolicy.ts), after which the reaper fails an in_progress row:
 * fine for a synchronous call, which never queues a command longer than its
 * ~85 s budget allows, but it would fail a 240 s streamed command at 60 s. So
 * the row is given its command's deadline, the host's dispatch slack, and this
 * margin, never less than the op's default.
 */
const STREAMED_QUEUED_VISIBILITY_SLACK_S = 15;
function streamedQueuedVisibilityS(queuedTimeoutMs: number): number {
  return Math.max(policyFor('sandbox.exec').visibilityTimeoutS,
    Math.ceil((queuedTimeoutMs + QUEUED_DISPATCH_SLACK_MS) / 1000) + STREAMED_QUEUED_VISIBILITY_SLACK_S);
}

/**
 * Stamp a deadline. A synchronous exec handler calls this as the first thing it
 * does, because the edge's budget is spent from the moment the request is
 * accepted — not from the moment we get around to running the command. A
 * streamed exec stamps its own (STREAMED_EXEC_BUDGET_MS) when its stream
 * starts: from then on the edge is held by the keepalive, not by this clock.
 */
function execBudget(startedAt: number = Date.now(), totalMs: number = EXEC_REQUEST_BUDGET_MS) {
  const deadlineAt = startedAt + totalMs;
  return { deadlineAt, totalMs, remainingMs: () => deadlineAt - Date.now() };
}
type ExecBudget = ReturnType<typeof execBudget>;

/**
 * The command deadline this request can still honour: what the caller asked
 * for, brought inside what is LEFT of the budget after the transport slack for
 * the stage about to run and the response reserve.
 *
 * Reporting the clamp follows PUT /v1/billing/limits (`usage_alert_clamped`):
 * echo the value that actually applied and say that it moved. The echo is
 * absent entirely when nothing moved, so an in-budget response is byte-for-byte
 * the one this route has always returned.
 */
function clampExecTimeout(
  requestedMs: number,
  remainingMs: number,
  slackMs: number = EXEC_RPC_SLACK_MS,
): { timeoutMs: number; clamped: boolean } {
  const affordableMs = remainingMs - slackMs - EXEC_RESPONSE_RESERVE_MS;
  return requestedMs > affordableMs
    ? { timeoutMs: Math.max(affordableMs, 0), clamped: true }
    : { timeoutMs: requestedMs, clamped: false };
}

/** The clamp echo, spread into a response body. `{}` when nothing was clamped. */
function clampEcho(clamped: boolean, timeoutMs: number) {
  return clamped ? { timeout_ms: timeoutMs, timeout_ms_clamped: true } : {};
}

/**
 * /exec and /run-code when the command's reply is over the 16 MiB RPC frame cap
 * (invmAgent.ts RpcReplyTooLarge): the command ran, and its stdout + stderr do
 * not fit in one answer. docs/exec.md says that fails the call, and it still
 * does, but with a typed 413 a client can act on. It used to be exec's 504
 * exec_timeout ("timed out", which it had not) and run-code's 502 "exec
 * failed", and the edge swaps a 502/504 body for its own page: prod 2026-11-16
 * answered plain-text "error code: 502" and a bodiless 504, nothing an SDK
 * could surface. Not retryable: asking again runs the command again.
 */
function execOutputTooLarge(maxBytes?: number): { error: string; code: 'output_too_large'; max_bytes: number } {
  // An org's own cap (execOutputMaxMiB) when its call was refused by one; every other call, 16 MiB as always.
  const max = Number.isSafeInteger(maxBytes) && maxBytes! > 0 ? maxBytes! : MAX_RPC_REPLY_BYTES;
  return {
    error: `the command ran, but its output (stdout and stderr together) is larger than the ${max / (1024 * 1024)} MiB one call can return, `
      + 'so it was not returned. Sending the call again runs the command again. Redirect the output to a file '
      + '(`cmd > /tmp/out.log 2>&1`) and download it with GET /v1/sandboxes/:id/files, or start it as a managed '
      + 'process (POST /v1/sandboxes/:id/processes) and page through its logs.',
    code: 'output_too_large',
    max_bytes: max,
  };
}

/**
 * The 500 body of an /exec whose command ran but whose reply was not returned:
 * cut off, not a valid reply, or refused when it started (ExecOutputBusy).
 * Every one says the command ran and that sending it again is not a retry.
 */
function execRanNotReturnedBody(error: string, code: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { error, code, command_ran: true, retryable: false, ...extra };
}

/** A large reply refused when it started (execReplyBudget.ts): which bound, and how many it allows. */
function execOutputBusyBody(e: ExecOutputBusy, extra: Record<string, unknown>): Record<string, unknown> {
  return execRanNotReturnedBody(e.message, e.code, { limit_scope: e.scope, ...(e.limit !== null ? { limit: e.limit } : {}), ...extra });
}

/**
 * /exec's 200 for a reply over 16 MiB: the guest's JSON passed through as it
 * arrives, validated chunk by chunk, spliced into the answer (execLargeReply.ts),
 * never held or parsed. The status goes out now, the body as the client reads
 * it. A reply cut or turned invalid on the way, or a client below the minimum
 * read rate, aborts the response (and stops the host and the guest).
 */
function largeExecResponse(c: any, reply: StreamedExecReply, extra: Record<string, unknown>): Response {
  // The drain is ending every open stream (streamHolds.ts): this one would be
  // cut at once after its 200, so it is refused before it, saying so.
  if (streamsFinishing()) {
    reply.body.cancel(new Error('the control plane is restarting')).catch(() => {});
    return c.json(execOutputBusyBody(execOutputBusy('restarting', null), extra), EXEC_REPLY_CUT_STATUS);
  }
  const restoreIdle = suspendServerIdleTimeout(c.env, c.req.raw);
  // Registered with the drain (streamHolds.ts), as a streamed call is: a deploy
  // waits for it, bounded, and cuts it if it is still going.
  let releaseHold = () => {};
  const body = largeReplyBody(reply, extra, (failed) => { releaseHold(); restoreIdle(failed); }, undefined,
    (cut) => { releaseHold = holdStream(() => cut(new Error('the control plane restarted while the exec reply was being sent'))); });
  return c.body(body, 200, { 'content-type': 'application/json' });
}

// ── managed processes: request bodies ───────────────────────────────────────
//
// Same `cmd` union as ExecBody on purpose — a caller moving a command from
// /exec to /processes should not have to reshape it — but every other field
// differs, because the two verbs mean different things. /exec runs a command
// and holds the HTTP request open for its whole lifetime, SIGKILLing the
// process group the instant it returns. /processes hands the process to the
// guest agent's registry and returns immediately; the process then outlives
// this request, this connection, and any number of client restarts.
//
// timeout_ms therefore defaults to 0 = NO timeout, which is the exact opposite
// of ExecBody's 30s default and is deliberate: a managed process that silently
// died at 30s would defeat the only reason to start one. A caller that wants a
// deadline asks for one; the guest then SIGKILLs the group and marks the record
// timed_out, which stays readable for the retention window.
const ProcStartBody = z.object({
  cmd: z.union([z.string().min(1), z.array(z.string()).min(1)]).transform(
    (v) => Array.isArray(v) ? v : ['sh', '-c', v],
  ),
  cwd: z.string().min(1).max(4096).optional(),
  // Object form, not the guest's KEY=VALUE array: it is the shape `envVars`
  // already uses on create, and an object cannot express the one malformed
  // entry ("FOO", no '=') that an array can. Converted at the call site.
  env: z.record(z.string(), z.string()).optional(),
  pty: z.boolean().optional(),
  // 1000 is not a terminal size anyone has, it is the point past which the
  // number is certainly a bug; the guest's ioctl takes uint16 either way.
  cols: z.number().int().min(1).max(1000).optional(),
  rows: z.number().int().min(1).max(1000).optional(),
  // Ceiling is 24h rather than /exec's 300s: this deadline is enforced inside
  // the guest by the agent, not by an HTTP request anyone has to hold open, so
  // the vsock deadline that caps /exec does not apply.
  timeout_ms: z.number().int().min(0).max(86_400_000).default(0),
});

// 1 MiB per write. proc_stdin blocks in the guest until the child drains the
// pipe, so an unbounded body is a request that parks for as long as the child
// feels like not reading. A cap turns "the API hung" into "send it in chunks",
// and 1 MiB is ~16× the default pipe buffer, so a cooperating reader is never
// the one that hits it.
const PROC_STDIN_MAX_BYTES = 1024 * 1024;
const ProcStdinBody = z.object({
  data: z.string().default(''),
  // Text by default because that is what stdin is 99% of the time and base64ing
  // "yes\n" is a papercut. base64 exists for the other 1%: a tarball being piped
  // in, or a PTY control sequence that is not valid UTF-8. The wire to the guest
  // is base64 either way — this only says how WE should read `data`.
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  // Closes the pipe AFTER the write, which is the only way to make an
  // EOF-terminated reader (sort, cat, a REPL fed a script) finish. `data` may be
  // empty, so "just close it" is one call.
  close: z.boolean().default(false),
});

// Signals by number (what the guest takes) or by name (what a human writes).
// Linux amd64/arm64 share these numbers; the guest is Linux-only, so there is
// no architecture where this table is wrong for the platform it runs on.
const SIGNALS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGABRT: 6, SIGFPE: 8, SIGKILL: 9,
  SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15,
  SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGWINCH: 28,
};
const ProcSignalBody = z.object({
  signal: z.union([z.number().int().min(1).max(64), z.string().min(1).max(16)]).transform((v, ctx) => {
    if (typeof v === 'number') return v;
    const n = SIGNALS[v.toUpperCase().startsWith('SIG') ? v.toUpperCase() : `SIG${v.toUpperCase()}`];
    if (!n) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unknown signal '${v}' — use a number or one of ${Object.keys(SIGNALS).join(', ')}` });
      return z.NEVER;
    }
    return n;
  }),
  // Left OPTIONAL rather than defaulted to true, so the guest's own default
  // (true, via a *bool) stays the single source of truth. group:true is what
  // actually stops a shell that spawned children — signalling only the shell
  // leaves the real work running and reparented to PID 1.
  group: z.boolean().optional(),
});

const ProcResizeBody = z.object({
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
});

/**
 * Can this host enforce this policy?
 *
 * Agents advertise the network-policy wire version they implement in their
 * register/heartbeat metadata (`netPolicyV`). A missing value means an agent
 * from before the field existed.
 *
 * The bar depends on what the policy needs. Domain rules and request transforms
 * exist only in v2, so those REQUIRE an advertised v2. A pure address policy is
 * expressible in the original {mode, cidrs} surface, which every agent has
 * always understood and which the payload still carries — so those place
 * anywhere and are enforced identically.
 */
const SECRETS_UNSUPPORTED_BODY = {
  error: 'no host available that can carry this sandbox\'s org secret(s) — refusing to '
    + 'place it where the credential would not be applied',
  code: 'secrets_unsupported_host',
} as const;

const NO_HOST_FOR_ARCHIVE = {
  error: 'no compatible host currently has enough capacity to restore this archive',
  code: 'relocation_unavailable',
} as const;

function hostSupportsPolicy(hostMetadata: unknown, policy: NetworkPolicy): boolean {
  if (policy.domains.length === 0 && policy.rules.length === 0) return true;
  const v = Number((hostMetadata as any)?.netPolicyV ?? 0);
  return Number.isFinite(v) && v >= 2;
}

/** How long GET /:id/network/blocked waits for the host's answer. */
const BLOCKED_READ_WAIT_MS = 5_000;

type NetworkApplyResult =
  /** `owned`: the tenant policy as stored (a runner's carries its mandatory deny entries too). */
  | { ok: true; wire: NetworkPolicy; owned: NetworkPolicy; warning?: string; pending: boolean }
  | { ok: false; response: Response };

/** 409 for a sandbox whose state is moving: no stored policy can be promised to
 *  the boot already in flight, and the caller can repeat the request once the
 *  state settles. Same code and fields as before, plus `retryable`. */
function policyStateBusy(c: any, state: string): Response {
  return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state, retryable: true }, 409);
}

/**
 * Apply a network policy to a RUNNING sandbox and persist it, or STORE it for a
 * settled, not-running one (POLICY_STORE_STATES) so its next boot applies it.
 * Every other state is a retryable 409: a boot or a stop is in flight, and no
 * stored policy could be promised to it.
 *
 * The single write path behind both POST /:id/network and the legacy
 * POST /:id/egress-policy, so the two surfaces can never drift into enforcing
 * different things.
 *
 * Order matters: the host applies FIRST and the row is updated only after it
 * confirms. Persisting optimistically would leave `metadata.network` claiming a
 * restrictive policy the datapath never installed — and that stored value is
 * what every later start/migration replays, so the lie would become permanent.
 *
 * WHAT IS PUSHED IS NOT WHAT IS STORED, and the difference is deliberate. The
 * row gets `policy` — the TENANT's policy, verbatim, because POST /:id/network
 * has replace semantics and this field is theirs. The HOST gets the EFFECTIVE
 * policy: the same thing with the transform rules of the sandbox's live
 * org-secret bindings merged in (api/network.ts owns that merge). Because those
 * rules are derived here rather than stored, a tenant edit that changes only
 * CIDRs cannot silently disarm a bound credential — which it did, permanently,
 * with no way for the caller to restore it: the placeholder is never returned by
 * any endpoint, so nobody outside the control plane can author that rule.
 *
 * ── THE WHOLE SEQUENCE RUNS UNDER ONE POLICY LOCK ──────────────────────────
 * Read, push, wait, write. It used to run unlocked, which made the ordering
 * paragraph above true only of THIS request and false of the system: any other
 * pusher that read `sandboxes.metadata` during the ~15s host round trip
 * (a bind's post-commit push, an unbind, the arm-on-boot watcher, a routing
 * edit's re-push) re-derived from the policy this call was in the middle of
 * REPLACING, and handed the host the older, looser one — after the new one had
 * been applied. The caller got 200 {ok:true}, the row stored the lockdown, and
 * the datapath stayed open. That is a security control failing OPEN while
 * reporting success, so the lock is held all the way through the host's confirm
 * rather than released at the enqueue: see lockSandboxPolicy for why ordering
 * the reads alone is not enough.
 *
 * The metadata write is a jsonb MERGE, not a whole-object overwrite. The object
 * being written was read at the top of this function; storing it wholesale
 * silently reverted anything else committed to that row in between, and
 * `metadata.revoked_generations` — bumped by DELETE /:id/expose/:port to kill a
 * leaked preview-URL token — is one of them. Losing that bump makes a revoked
 * token valid again.
 */
async function applyNetworkPolicy(c: any, id: string, policy: NetworkPolicy): Promise<NetworkApplyResult> {
  const auth = c.get('auth');
  // Capped concurrency, wrapping the WHOLE entry. This transaction stays open
  // across a host round trip AND asks the pool for a second connection from
  // inside itself (the enqueue below), so enough concurrent applies deadlock the
  // request pool outright. See policyApplyGate.ts.
  // One slot per org (policyApplyGate.ts): the caller's org, which orgScope
  // below makes the sandbox's for every tenant.
  try {
    return await withPolicyApplySlot(String(auth?.orgId ?? ''), async () => {
  // A lost race for the per-sandbox serializer is a 409, not a 500: the caller
  // did nothing wrong and the operation is safe to repeat.
  return db.transaction(async (tx): Promise<NetworkApplyResult> => {
    await lockSandboxPolicy(tx, id);

    // Re-read on the locked handle rather than through loadSbx: loadSbx is a
    // plain autocommit SELECT, and `metadata` is the exact field a concurrent
    // pusher is racing us for. Same predicate, so the org scoping is identical.
    const [sbx] = await tx.select().from(sandboxes)
      .where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
    if (!sbx || sbx.deletedAt) {
      return { ok: false, response: err(c, 404, 'sandbox_not_found', 'sandbox not found') };
    }
    const storeOnly = (POLICY_STORE_STATES as readonly string[]).includes(sbx.state);
    if (sbx.state !== 'running' && !storeOnly) return { ok: false, response: policyStateBusy(c, sbx.state) };
    // A runner VM made with `runner` keeps its mining-pool deny entries through
    // every replace (runners/apiRunner.ts runnerPolicy): they are stored and
    // pushed with the caller's own, and a policy that would drop or override
    // them is refused before anything is written.
    if (isApiRunner(sbx.metadata)) {
      const kept = runnerPolicy(policy);
      if ('status' in kept) return { ok: false, response: c.json(kept.body, kept.status as any) };
      policy = kept;
    }

    // Merge CP-owned transforms onto the requested tenant base before applying
    // it. Refuse rather than clamp on the cap: a policy over a
    // host ceiling is rejected wholesale by egresspolicy.Parse, which would take
    // the sandbox's entire nft chain with it. Naming the cap here is the only
    // place a caller can act on it.
    let wire: NetworkPolicy;
    try {
      const merged = await effectivePolicyForApply(tx, id, policy);
      wire = merged.wire;
    } catch (e: any) {
      if (e instanceof PolicyCapError) {
        return { ok: false, response: c.json({
          error: `${e.message} — unbind a secret from this sandbox, or move the transform to another host`,
          code: policyCapCode(e.cap), cap: e.cap, limit: e.limit, host: e.host ?? null,
        }, 409) };
      }
      throw e;
    }
    // ── NOT RUNNING: store now, apply at the next boot ─────────────────────
    // There is no TAP to push to. The row IS the policy the next boot gets:
    // every fresh-TAP command reads `metadata` when it is enqueued
    // (withEgressReplay), and every boot is enqueued after a claim UPDATE that
    // moves the row out of POLICY_STORE_STATES. This UPDATE re-checks the state
    // on the row it locks, so the two serialize: the policy commits first and
    // the claim's command carries it, or the claim commits first and this
    // matches nothing and answers a retryable 409. Never stored-but-skipped.
    //
    // `applied_at: null` marks it pending. The boot that carries it clears the
    // mark (settlePendingPolicy, after the host reports `running`).
    if (storeOnly) {
      const stored = JSON.stringify({ network: { ...policy, applied_at: null } });
      const rows = await tx.execute(sqlExpr`
        UPDATE ${sandboxes}
           SET metadata = (coalesce(${sandboxes.metadata}, '{}'::jsonb) - 'egress') || ${stored}::jsonb
         WHERE ${sandboxes.id} = ${id}
           AND ${sandboxes.state} IN (${sqlExpr.join(POLICY_STORE_STATES.map((s) => sqlExpr`${s}`), sqlExpr`, `)})
           AND ${sandboxes.deletedAt} IS NULL
        RETURNING ${sandboxes.id} AS id`) as unknown as unknown[];
      if (!rows.length) {
        const [now] = await tx.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt })
          .from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
        if (!now || now.deletedAt) return { ok: false, response: err(c, 404, 'sandbox_not_found', 'sandbox not found') };
        return { ok: false, response: policyStateBusy(c, now.state) };
      }
      return { ok: true, wire, owned: policy, pending: true };
    }
    // Enqueued on `db`, NOT on `tx`: the host reads host_commands from its own
    // connection, so a command inserted inside this transaction stays invisible
    // until commit — and the commit is what waits for the command to run.
    const cmdId = await enqueueHostCommand({
      hostId: sbx.hostId!, sandboxId: id,
      op: 'sandbox.egress_policy',
      payload: toHostPayload(id, wire),
    });
    // nftables ops are sub-50ms; the extra budget covers a transform policy, which
    // also mints a certificate authority and imports it into the guest over vsock.
    // `tx`, NOT the pool: this wait happens with the advisory lock and this
    // transaction's connection already held, so polling the pool would need a
    // second connection per in-flight apply and deadlock the CP at pool size.
    // See waitForCommand.
    const cmd = await waitForCommand(cmdId, 15_000, 25, tx);
    if (!cmd) return { ok: false, response: c.json({ error: 'apply timed out', code: 'network_apply_timeout' }, 504) };
    if (cmd.status === 'failed') {
      return { ok: false, response: c.json({ error: 'apply failed', code: 'network_apply_failed', detail: cmd.errorMessage }, 500) };
    }
    // The host echoes the wire version it actually enforced. A host-agent that
    // predates domain filtering understands only {mode, cidrs} and applies the
    // conservative approximation — never weaker, but a caller who asked for
    // hostname rules deserves to be told they did not land rather than believe
    // they did.
    let warning: string | undefined;
    const appliedV = Number((cmd.result as any)?.v ?? 1);
    // Judged on the WIRE policy, not the stored one: a derived transform rule needs
    // a v2 host exactly as much as a tenant-authored one does.
    if (appliedV < 2 && (wire.domains.length > 0 || wire.rules.length > 0)) {
      warning = "this sandbox's host has not been upgraded for domain rules or transforms; "
        + 'the CIDR part of the policy is in force and everything else is denied';
    }
    // `metadata || {"network": …}` rather than a whole-object SET: the merge is
    // evaluated by Postgres against the row as it is NOW, so every key this
    // request never looked at survives. The pre-existing `egress` shape is still
    // dropped — keeping a stale metadata.egress next to a fresh metadata.network
    // would give storedPolicy() two answers.
    const stored = JSON.stringify({ network: { ...policy, applied_at: new Date().toISOString() } });
    await tx.update(sandboxes)
      .set({ metadata: sqlExpr`(coalesce(${sandboxes.metadata}, '{}'::jsonb) - 'egress') || ${stored}::jsonb` })
      .where(eq(sandboxes.id, id));
    return { ok: true, wire, owned: policy, warning, pending: false };
  }).catch((e: any) => {
    if (e instanceof PolicyLockBusyError) {
      return { ok: false as const, response: c.json({ error: e.message, code: 'policy_apply_busy' }, 409) };
    }
    throw e;
  });
    });
  } catch (e: any) {
    // Shed, with the same shape and status the per-sandbox lock already uses, so
    // a caller needs no new branch: both mean "busy, retry", and the operation
    // is safe to repeat.
    if (e instanceof PolicyApplyBusyError) {
      return { ok: false as const, response: c.json({ error: e.message, code: e.code }, 409) };
    }
    throw e;
  }
}

// Shell-escape a string into single-quoted bash form. Used by /files/find,
// /files/grep, /files/replace to safely interpolate user-supplied paths/patterns.
function shellq(s: string): string { return "'" + s.replace(/'/g, "'\\''") + "'"; }

// Per-sandbox SPEC ceiling for an org (orgSpecLimits: override > tier > default).
// Returns the FIRST field that exceeds the org's cap, else null. Checked against the
// FINAL resolved cpu/ram/disk on create AND resize — so it also closes the "omit the
// spec and inherit a big template default" path, not just explicit over-requests. With
// no tier/override configured the caps equal the create-schema max, so this is a no-op.
// A sandbox whose root disk is a volume (root) is held to its plan's root disk
// cap instead (rootDiskCapGb): that disk lives in object storage and is billed
// by the bytes it stores, not by its size.
function overSpecCap(orgId: string, cpu: number, ramMb: number, diskGb: number, root = false):
  { field: 'cpu' | 'ram_mb' | 'disk_gb'; value: number; cap: number } | null {
  const lim = orgSpecLimits(orgId);
  const diskCap = root ? rootDiskCapGb(orgId) : lim.maxDiskGb;
  if (cpu   > lim.maxCpu)    return { field: 'cpu',     value: cpu,   cap: lim.maxCpu };
  if (ramMb > lim.maxRamMb)  return { field: 'ram_mb',  value: ramMb, cap: lim.maxRamMb };
  if (diskGb > diskCap) return { field: 'disk_gb', value: diskGb, cap: diskCap };
  return null;
}

/**
 * The sizes /resize accepts for this sandbox, which bound its live range
 * (liveResize.ts liveResizeView): the template's minimums, the schema's and
 * the org's per-sandbox caps. The same checks as /resize, minus the
 * admin bypass (the range is shown to the org).
 */
function liveLimits(row: { orgId?: string; metadata?: unknown }, root: boolean, tplMin: { cpu?: number | null; ramMb?: number | null } | null) {
  const lim = row.orgId ? orgSpecLimits(row.orgId) : null;
  const m = sandboxSpecMin();
  // An API runner VM: its runner size limit too, as /resize holds it to.
  const runnerMax = row.orgId && isApiRunner(row.metadata) ? apiRunnerCaps(row.orgId).maxVcpu : Infinity;
  return {
    minCpu: Math.max(m.cpu, tplMin?.cpu ?? 0),
    minRamMb: Math.max(m.ramMb, tplMin?.ramMb ?? 0),
    maxCpu: Math.min(RESIZE_CPU_SCHEMA_MAX, lim?.maxCpu ?? RESIZE_CPU_SCHEMA_MAX, runnerMax),
    maxRamMb: Math.min(root ? ROOT_RAM_SCHEMA_MAX_MB : NON_ROOT_RAM_MAX_MB, lim?.maxRamMb ?? Infinity),
  };
}

/** A cpu past what a sandbox of this kind can ever have, admins included. */
function overCpuSchemaMax(cpu: number, gpus: number): number | null {
  const max = gpus > 0 ? GPU_CPU_MAX : RESIZE_CPU_SCHEMA_MAX;
  return cpu > max ? max : null;
}

/** A ram_mb past what a sandbox of this kind can ever have, admins included. */
function overRamSchemaMax(ramMb: number, root: boolean, gpus: number): number | null {
  const max = gpus > 0 ? GPU_RAM_MAX_MB : root ? ROOT_RAM_SCHEMA_MAX_MB : NON_ROOT_RAM_MAX_MB;
  return ramMb > max ? max : null;
}

/** A disk_gb past what a sandbox of this kind can ever have, admins included. */
function overDiskSchemaMax(diskGb: number, root: boolean): number | null {
  const max = root ? ROOT_DISK_SCHEMA_MAX_GB : NON_ROOT_DISK_MAX_GB;
  return diskGb > max ? max : null;
}

/** The 400 body of a create whose size no sandbox of its kind can have, or null. A size not given passes. */
function pastSchemaMax(spec: { cpu?: number; ram_mb?: number; disk_gb?: number; gpus: number }, root: boolean) {
  const past = (field: 'cpu' | 'ram_mb' | 'disk_gb', what: string, cap: number, unit: string, more: string) => ({
    error: `${field}=${spec[field]} is past the ${what} this sandbox can have (${cap}${unit}${more})`,
    code: 'spec_over_tier_cap', field, requested: spec[field], cap,
  });
  const onVolume = root ? '' : '; a sandbox whose root disk is a volume (root_volume) can have more';
  const withGpu = spec.gpus > 0 ? '' : '; a sandbox with a GPU can have more';
  const cpu = spec.cpu == null ? null : overCpuSchemaMax(spec.cpu, spec.gpus);
  if (cpu != null) return past('cpu', 'most vCPUs', cpu, '', withGpu);
  const ram = spec.ram_mb == null ? null : overRamSchemaMax(spec.ram_mb, root, spec.gpus);
  if (ram != null) return past('ram_mb', 'largest memory', ram, ' MB', onVolume);
  const disk = spec.disk_gb == null ? null : overDiskSchemaMax(spec.disk_gb, root);
  return disk == null ? null : past('disk_gb', 'largest disk', disk, ' GB', onVolume);
}

// GLOBAL per-sandbox FLOOR (sandboxSpecMin): reject a spec below the boot-safety minimum
// (too little RAM → the in-VM agent can't boot → spurious failed-start). Returns the
// first field under the floor, else null. Applies to EVERYONE (a broken box is broken for
// admins too) — unlike overSpecCap this is a safety floor, not a per-tier policy.
function belowSpecMin(cpu: number, ramMb: number, diskGb: number):
  { field: 'cpu' | 'ram_mb' | 'disk_gb'; value: number; min: number } | null {
  const m = sandboxSpecMin();
  if (cpu   < m.cpu)    return { field: 'cpu',     value: cpu,   min: m.cpu };
  if (ramMb < m.ramMb)  return { field: 'ram_mb',  value: ramMb, min: m.ramMb };
  if (diskGb < m.diskGb) return { field: 'disk_gb', value: diskGb, min: m.diskGb };
  return null;
}

// Per-ORG AGGREGATE resource pool check (Daytona model, orgPoolLimits: override > tier
// > default; 0 = UNLIMITED). Would adding `addCpu`/`addRamMb` push the org's total
// RUNNING vCPU/RAM past its pool? Returns the first violated resource, else null.
// `exec` is a tx OR db (the caller decides atomicity; create runs it inside the per-org
// spawn advisory lock). `excludeSbxId` drops one box from the sum — used by /resize so a
// grow is checked as (others' total + the NEW size), not double-counting the old size.
// The live predicate MIRRORS the per-host cpu_allocated recompute (scheduler/reconciler):
// stopped/archived free the pool; provisioning..stopping hold it. Never throws material:
// on unlimited it does zero DB work.
async function poolViolation(
  exec: { execute: (q: any) => Promise<any> },
  orgId: string, addCpu: number, addRamMb: number, addDiskGb: number, excludeSbxId?: string,
): Promise<PoolRefusal | null> {
  // orgPool.ts: min(configured pool, the org's share of the region). Every
  // role, every allocating path — there is no exemption.
  return orgPoolViolation(exec, orgId, addCpu, addRamMb, addDiskGb, excludeSbxId);
}

/**
 * The org pool for a clone or fork, re-checked INSIDE its insert transaction,
 * under the per-org, per-region spawn lock a create takes (the
 * `sbx-spawn:<org>:<region>` key, POST / above). The route's early check runs
 * on a plain read with no lock, and a fork then waits up to 180 s for its
 * snapshot before inserting, so N concurrent clones or forks of an org at its
 * pool all read the same sum and all inserted. Under the lock they serialize
 * with each other and with every locked create, and each one's count sees the
 * rows the others committed. Throws PoolRefusedError; the caller gives back the
 * capacity it reserved and answers 429 with poolExceededBody.
 *
 * Callers read the region supply (regionSupply, cached 30 s) just before the
 * transaction, so the in-lock count does not ask the pool for a second
 * connection while this one waits on, or holds, the lock (the nested-checkout
 * class scheduler.ts CapacityReconcileDeferral describes).
 */
async function lockedPoolRecheck(
  tx: { execute: (q: any) => Promise<any> },
  sbx: { orgId: string; region: string | null; cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number },
): Promise<void> {
  const key = `sbx-spawn:${sbx.orgId}:${normalizeToPublicRegion(sbx.region) ?? 'any'}`;
  await tx.execute(sqlExpr`select pg_advisory_xact_lock(hashtext(${key}))`);
  // A copy of a burst RAM sandbox's image has its guest's RAM (scheduler.ts guestRamMb).
  const pv = await poolViolation(tx, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb);
  if (pv) throw new PoolRefusedError(pv);
}

// ── CLONE AND FORK WITH FEWER ROUND TRIPS (org setting spawnFewerRoundTrips) ──
//
// WHY. POST /:id/clone answered in 887-914 ms on prod (2026-12-05) while its
// host needed ~500 ms: about fifteen sequential database round trips at ~20 ms
// each (one more for a write), most of them reads that depend on nothing but
// the request. Fork pays the same chain around its snapshot.
//
// WHAT CHANGES, for an org with the setting (and nothing for any other):
//   - once the source row is loaded and authorised, the reads that follow it
//     (the credit gate, the org pool, the root-volume and mount probes, the
//     snapshot, the template) are sent together instead of one after another
//     (copyReadsAhead): the same queries, each still judged at its own place, in
//     the original order, so which refusal wins when two apply is unchanged and
//     a read whose turn never comes is dropped. A missing or foreign source
//     costs its one read, and a memory fork none of these;
//   - the insert transaction sends its spawn-lock, its locked pool count and
//     BEGIN as one flight, then the child row, its host command and its billing
//     anchor with COMMIT as a second (copyInsertPipelined). The order on the
//     wire, and so on the connection, is the order the awaits had, and the
//     count still runs only once the lock is held (statements on one connection
//     run in order; each takes its own snapshot under READ COMMITTED);
//   - the command's egress-replay read of the row inserted a statement earlier
//     is replaced by that row's own values (hostCommandPolicy.ts
//     cloneCommandInsert); and the first vsock cid is drawn without a probe, the
//     unique index arbitrating as it already does for the race the probe cannot
//     close (scheduler.ts writeWithVsockCid).

/** The source template's whole row for clone and fork: the base path and the
 *  spawnFewerRoundTrips read-ahead read it through this one site, once per
 *  request either way (dbEgress.guard counts code sites of whole-row reads). */
function copySourceTemplateRow(templateId: string) {
  return db.select().from(templates).where(eq(templates.id, templateId)).limit(1);
}

/**
 * The pre-transaction reads of a clone or fork, sent together once the source
 * row is loaded and authorised (loadSbx scopes it to the caller): a missing or
 * foreign id costs the one read it always did. The same queries the route
 * sends one after another, each awaited at its own place.
 */
function copyReadsAhead(auth: AuthCtx, id: string, sbx: { orgId: string; cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number; templateId: string },
  opts: { snapshot?: { id: string | null }; template?: boolean }) {
  const quiet = <T>(p: Promise<T>): Promise<T> => { p.catch(() => {}); return p; };
  return {
    credit: auth.role !== 'admin' ? quiet(creditGateCached(auth.orgId)) : null,
    pool: quiet(poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb)),
    root: quiet(import('../vol/rootVolume').then((m) => m.isRootSandbox(id))),
    blocking: quiet(mountsBlockingMemoryClone(id)),
    snapshot: opts.snapshot ? quiet(Promise.resolve(opts.snapshot.id
      ? db.select().from(snapshots).where(and(eq(snapshots.id, opts.snapshot.id), eq(snapshots.sandboxId, id))).limit(1)
      : db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt)).limit(1))) : null,
    template: opts.template ? quiet(Promise.resolve(copySourceTemplateRow(sbx.templateId))) : null,
  };
}

/**
 * lockedPoolRecheck with the lock and the count sent as one flight. The count
 * is behind the lock on the same connection, so it runs once the lock is held
 * and counts what every earlier holder committed, exactly as when it waited
 * for the lock's reply first.
 */
async function lockedPoolRecheckPipelined(
  tx: { send: (q: any[]) => Promise<any[]> },
  sbx: { orgId: string; region: string | null; cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number },
): Promise<void> {
  const key = `sbx-spawn:${sbx.orgId}:${normalizeToPublicRegion(sbx.region) ?? 'any'}`;
  const pool = effectiveOrgPool(sbx.orgId, await regionSupply());
  const [, usage] = await tx.send([sqlExpr`select pg_advisory_xact_lock(hashtext(${key}))`, orgPoolUsageStatement(sbx.orgId)]);
  const pv = poolViolationForUsage(pool, orgPoolUsageOf(usage), sbx.cpu, guestRamMb(sbx), sbx.diskGb);
  if (pv) throw new PoolRefusedError(pv);
}

/**
 * The clone/fork insert transaction in two flights (see above): the locked pool
 * re-check, then the child row, its sandbox.clone command and its billing
 * anchor with COMMIT. Returns the vsock cid the child got.
 */
function copyInsertPipelined(
  sbx: { orgId: string; region: string | null; cpu: number; ramMb: number; burstRamMb: number | null; diskGb: number; hostId: string | null },
  // The child's values, as the ordinary transaction inserts them (region may be SQL).
  row: (cid: number) => { id: string; metadata: Record<string, unknown>; [column: string]: unknown },
  payload: (cid: number) => Record<string, unknown>,
  // Where the child goes (a clone: the source's host; a create from a durable snapshot: the snapshot's), and
  // the snapshot that must still be there when the child is written (FOR SHARE until the commit, as the
  // ordinary transaction's read: gone, the transaction rolls back and SnapshotGoneError is thrown).
  at: { hostId?: string; snapshotId?: string | null } = {},
): Promise<number> {
  const hostId = at.hostId ?? sbx.hostId!;
  const snapshotHeld = at.snapshotId
    // The detail names a column (held.n): a constant one is folded when the statement is planned, and the
    // refusal's cast then fails whatever the condition says.
    ? sqlExpr`SELECT ${refuseWhen(sqlExpr`held.n = 0`, sqlExpr`'snapshot_gone ' || held.n::text`)} AS refused
        FROM (SELECT count(*) AS n FROM (SELECT 1 FROM snapshots WHERE id = ${at.snapshotId} FOR SHARE) s) held`
    : null;
  return writeWithVsockCid(hostId, (cid) => pipelinedTransaction(db, async (tx) => {
    await lockedPoolRecheckPipelined(tx, sbx);
    const values = row(cid);
    const command = await cloneCommandInsert({
      hostId, sandboxId: values.id, op: 'sandbox.clone', payload: payload(cid),
      replayKnown: { metadata: values.metadata, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: null },
    }, tx);
    await tx.send([...(snapshotHeld ? [snapshotHeld] : []), tx.insert(sandboxes).values(values as typeof sandboxes.$inferInsert), command.insert, ensureWatermarkStatement(values.id, new Date())], { commit: true });
  }).catch((e) => { if (snapshotHeld && refusalDetail(e)?.startsWith('snapshot_gone')) throw new SnapshotGoneError(); throw e; }), { firstUnprobed: true });
}

// Reject path inputs that escape the intended subtree. The actual filesystem
// is jailed to the VM, so an attacker can't read host files via these — but
// `..` lets a sandbox user reach across `/workspace` into `/etc` or `/root`
// inside their own guest, which violates principle of least privilege and
// surprises SDK users. Always called on the `path=` query param of the
// /files/{find,grep,replace,watch} endpoints.
//
// Returns the sanitised path, or throws if rejected. Empty string defaults to "/".
function sanitiseGuestPath(p: string | undefined, fallback = '/'): string {
  const s = (p ?? fallback).trim();
  if (s === '') return fallback;
  // No NUL — `find` and friends won't parse it sanely.
  if (s.includes('\0')) throw new Error('path contains NUL');
  // Resolve `..` segments syntactically; ensure no segment remains as `..`.
  // (We don't normalize against an actual filesystem here, that's the guest's
  // job; we just want to refuse the literal traversal token.)
  const segs = s.split('/');
  for (const seg of segs) {
    if (seg === '..') throw new Error('path contains ..');
  }
  return s;
}

// Exec is NOT idempotent, so the retry below may only fire when the request
// provably never reached the guest: a dial/connect failure while invm-agent's
// vsock listener rebinds after a pause/resume or host-agent restart (the race
// this wrapper exists for). A TIMEOUT is the opposite — the request WAS
// delivered and the command may still be running — so re-sending it executes
// the payload a second time. Prod, 2026-07-30: one `setsid nohup cargo test &`
// exec hung on its pipe, timed out, was retried here, and became two live
// builds. Timeouts now surface to the caller instead.
const EXEC_RETRY_NEVER = /timeout|timed out|deadline|abort/i;
const EXEC_RETRY_TRANSPORT = /ECONNREFUSED|ECONNRESET|EPIPE|ENOENT|connection refused|connection reset|socket hang up|unreachable|not ready/i;

const execErrorText = (err: unknown): string => {
  const e = err as any;
  return `${e?.name ?? ''} ${e?.code ?? ''} ${e?.message ?? (typeof err === 'string' ? err : '')}`;
};

/** Exported for tests: the classification is pure, the transport is not. */
export function isRetryableExecFailure(err: unknown): boolean {
  // The guest ran the command and answered; the answer was too big to carry.
  if (isRpcReplyTooLarge(err)) return false;
  // The reply had begun to arrive, so the command ran (isExecReplyCut), or the
  // request had reached the guest and no reply came back, so it may have run
  // (isExecOutcomeUnknown). A reset there reads ECONNRESET exactly like a dial
  // that never landed, and sending it again ran the command twice.
  if (rpcReplyStarted(err) || rpcRequestDelivered(err)) return false;
  const text = execErrorText(err);
  if (EXEC_RETRY_NEVER.test(text)) return false;
  return EXEC_RETRY_TRANSPORT.test(text);
}

/**
 * The command ran and its reply was cut on the way back: the host agent had
 * answered 2xx (it writes its status line only once it holds the guest's whole
 * reply, and the guest replies only once the command has exited), or, on the
 * same-box path, the guest had sent a byte, and then the connection reset or
 * the body came up short. Answered exec_reply_cut, never sent again. A timeout
 * or abort keeps its own answer (exec_timeout), as before.
 */
export function isExecReplyCut(err: unknown): boolean {
  return rpcReplyStarted(err) && !isRpcReplyTooLarge(err) && !EXEC_RETRY_NEVER.test(execErrorText(err));
}

/**
 * The request reached the guest and the connection was lost before any reply
 * byte came back: the host agent's "vsock read header:" 502 (its write to the
 * guest had succeeded), or, on the same-box path, a completed send. The command
 * may have run, or may still be running. Answered exec_transport with
 * command_ran: null, never sent again. A timeout keeps exec_timeout. The dial
 * and the write are unmarked and still go to the queue.
 */
export function isExecOutcomeUnknown(err: unknown): boolean {
  return rpcRequestDelivered(err) && !rpcReplyStarted(err) && !isRpcReplyTooLarge(err)
    && !EXEC_RETRY_NEVER.test(execErrorText(err));
}

/**
 * HTTP status of exec_reply_cut and exec_transport (and of a large reply that was not valid or had no
 * stream slot: exec_reply_invalid, exec_output_busy). 500, not 502: Cloudflare in front of the API
 * replaces a 502's body with its own text/plain "error code: 502" (and a 504's
 * with nothing), which would hide `command_ran: true` from every caller; a
 * 500's body passes through. Not 503, which tells clients to retry.
 */
export const EXEC_REPLY_CUT_STATUS = 500;
export const EXEC_TRANSPORT_STATUS = 500;

/** One line of an exec transport error, for the journal. */
const execLogText = (e: any): string => String(e?.message ?? e).replace(/\s+/g, ' ').trim().slice(0, 160);

/**
 * exec_transport: the command was sent and no answer came back, so whether it
 * ran is unknown (command_ran: null). Never sent again: it may still be running.
 */
function execTransport(error: string): { error: string; code: 'exec_transport'; retryable: false; command_ran: null } {
  return { error, code: 'exec_transport', retryable: false, command_ran: null };
}

/** The body of a cut reply: the command ran, so asking again runs it again. */
function execReplyCut(): { error: string; code: 'exec_reply_cut'; retryable: false; command_ran: true } {
  return {
    error: 'the command ran in the sandbox, but its reply was cut off on the way back, so its output and exit code are lost. '
      + 'It was not run again; sending the call again runs the command again.',
    code: 'exec_reply_cut',
    retryable: false,
    command_ran: true,
  };
}

// Wrap execInvm with one retry, but ONLY for the never-delivered case above.
// Still returns null on failure — every caller turns null into a structured
// 502, and throwing here would instead surface a 500 AND raise a fresh alert
// for the very timeouts this change exists to stop duplicating. The one
// exception is at the end of this comment.
//
// `deadlineAt` is the request's own deadline (execBudget). When it is given,
// the retry is a SECOND stage sharing the request's one budget, not a fresh
// allowance: the first attempt's failure and the 250 ms pause have already been
// spent, so what is left is all the retry may take. Without it a 5s dial
// failure plus a full second attempt puts /run-code past the edge on its own.
// Callers whose deadline is nowhere near the budget (find, grep, touch) pass
// nothing and keep the original behaviour.
//
// The one thing it does throw is a reply over the RPC frame cap
// (RpcReplyTooLarge): the command ran and its output does not fit, which is
// neither a lost dial nor a null "exec failed", so the caller says what it is
// (run-code: execOutputTooLarge; find/grep/replace: apiOnError's 413).
async function execInvmRetry(sandboxId: string, cmd: string[], timeoutMs: number, deadlineAt?: number): Promise<Awaited<ReturnType<typeof execInvm>> | null> {
  try { return await execInvm(sandboxId, cmd, timeoutMs); }
  catch (err) {
    if (isRpcReplyTooLarge(err)) throw err;
    if (!isRetryableExecFailure(err)) return null;
    await new Promise(r => setTimeout(r, 250));
    let retryMs = timeoutMs;
    if (deadlineAt !== undefined) {
      const remaining = deadlineAt - Date.now();
      // The floor is on what is left of the budget, not on the command: a
      // short command with plenty of budget ahead of it still gets its retry.
      if (remaining - EXEC_RPC_SLACK_MS - EXEC_RESPONSE_RESERVE_MS < MIN_QUEUED_EXEC_MS) return null;
      retryMs = clampExecTimeout(timeoutMs, remaining).timeoutMs;
    }
    try { return await execInvm(sandboxId, cmd, retryMs); }
    catch (retryErr) {
      if (isRpcReplyTooLarge(retryErr)) throw retryErr;
      return null;
    }
  }
}

/**
 * One cell in a code context (codeContext.ts): the client asks the context's
 * interpreter; when none listens, one is started as a managed process with the
 * sandbox's env and the client asks again. Returns the HTTP status and the body
 * the run-code route answers with (duration, lang and context are added there).
 */
async function runInCodeContext(
  sbx: { id: string; metadata?: unknown }, name: string, code: string, timeoutMs: number, deadlineAt: number, reset: boolean,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const exitOf = (r: { exit_code?: number; ok?: boolean }) => r.exit_code ?? (r.ok ? 0 : 1);
  try {
    if (reset) await execInvmRetry(sbx.id, ['sh', '-c', resetContextSh(name)], 10_000, deadlineAt);
    let started = false;
    let r = await execInvmRetry(sbx.id, clientArgv(name, code, timeoutMs, 0), timeoutMs, deadlineAt);
    if (r && exitOf(r) === CLIENT_NO_KERNEL) {
      const n = await execInvmRetry(sbx.id, ['sh', '-c', COUNT_CONTEXTS_SH], 10_000, deadlineAt);
      if (n && Number(String(n.stdout ?? '').trim()) >= CODE_CONTEXTS_MAX) {
        return { status: 409, body: { error: `this sandbox runs ${CODE_CONTEXTS_MAX} code contexts, the most it may; reset one or reuse its name`, code: 'too_many_contexts' } };
      }
      const merged: Record<string, string> = { ...(await sandboxEnvCached(sbx as any)), MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1' };
      const env = Object.entries(merged).filter(([k, v]) => GUEST_ENV_KEY_RE.test(k) && typeof v === 'string' && !k.includes('\0') && !v.includes('\0'))
        .map(([k, v]) => `${k}=${v}`);
      const unsetKeys = envUnsetKeys(sbx.metadata as any, merged);
      const cmd = ['python3', '-c', KERNEL_PY, name];
      const p = await procStart(sbx.id, { cmd: unsetKeys.length ? [...envArgv({}, unsetKeys), ...cmd] : cmd, env, timeoutMs: 0 });
      if (!p.ok) return { status: 502, body: { error: `the context's interpreter did not start: ${(p as any).error ?? 'unknown'}`, code: 'context_start_failed' } };
      started = true;
      r = await execInvmRetry(sbx.id, clientArgv(name, code, timeoutMs, KERNEL_START_WAIT_S), timeoutMs, deadlineAt);
    }
    if (!r) return { status: 502, body: { stdout: '', stderr: '', exit_code: -1, error: 'exec failed' } };
    const exit = exitOf(r);
    if (exit === CLIENT_KERNEL_DIED || exit === CLIENT_NO_KERNEL) {
      return { status: 200, body: {
        stdout: '', stderr: String(r.stderr ?? ''), exit_code: 1, results: [], context_started: started,
        exception: { name: 'ContextLost', value: 'the context\'s interpreter exited during the cell; the next call starts it fresh', traceback: '' },
      } };
    }
    const reply = exit === 0 ? parseCellReply(String(r.stdout ?? '')) : null;
    if (!reply) {
      return { status: 502, body: { stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''), exit_code: exit, error: 'the context client gave no reply', code: 'context_failed' } };
    }
    return { status: 200, body: {
      stdout: reply.stdout, stderr: reply.stderr, exit_code: reply.error ? 1 : 0, results: reply.results,
      exception: reply.error, context_started: started,
      ...(reply.timed_out ? { timed_out: true } : {}), ...(reply.results_truncated ? { results_truncated: true } : {}),
    } };
  } catch (e) {
    if (isRpcReplyTooLarge(e)) return { status: 413, body: { ...execOutputTooLarge() } };
    throw e;
  }
}

// Resets the auto-stop timer. Call from EVERY route that represents a
// user action against the guest (exec, files, sessions, git, run-code,
// terminal). Without this, an ephemeral sandbox getting steady file traffic
// would still auto-stop because exec is the only thing that bumps.
// Fire-and-forget — never blocks the response, but DO log errors. If activity
// tracking silently breaks, ephemeral sandboxes won't auto-stop on idle and
// users keep getting charged. Loud-fail in the logs is the trip-wire.
// Throttled: the phantom reaper's window is 90s, so writing last_activity_at
// more than once per ~10s per sandbox is pure write-amplification on a hot row.
// A sandbox doing 50 exec/file-ops a second collapses to one write per 10s.
const lastBump = new Map<string, number>();
function bumpActivity(sandboxId: string): void {
  const now = Date.now();
  if (now - (lastBump.get(sandboxId) ?? 0) < 10_000) return;
  if (lastBump.size > 10_000) lastBump.clear();   // unbounded-growth backstop
  lastBump.set(sandboxId, now);
  // Setting a timestamp to now is safe to repeat after a dropped connection.
  retryIdempotentWrite(() => db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${sandboxId}`))
    .catch((e) => console.warn(`[bumpActivity] ${sandboxId} update failed:`, e?.message ?? e));
}

// The region's supply as a create reads it (the org pool's share ceiling,
// orgPool.ts). An entry at least half its 30 s TTL old is answered as it is and
// read again in the background (regionSupply `ahead`), so under steady traffic
// no create waits for that read; before, one create per 30 s per control plane
// paid it in line. The answer is the cached supply either way, never older than
// the TTL.
const createSupply = () => regionSupply(db, Date.now(), true);

// A create's template last_used_at bump (seedBaker's use-driven resolution).
// THROTTLED IN SQL: it only writes when the stamp is over 2 minutes old, so a
// burst of spawns from one hot template collapses to a single row write instead
// of N row-lock contentions — the baker only needs minute-granularity recency.
// THROTTLED HERE TOO: the SQL throttle still cost every create a request-pool
// connection and a round trip (~55 ms for a write on prod) to change nothing.
// This process sends it at most once per template per 2 minutes; the SQL
// throttle stays for the other control planes. A send that fails is forgotten,
// so the next create sends it again, as before.
const TEMPLATE_USE_BUMP_MS = 120_000;
const templateUseBumped = new Map<string, number>();
function bumpTemplateLastUsed(tplId: string): void {
  const now = Date.now();
  if (now - (templateUseBumped.get(tplId) ?? 0) < TEMPLATE_USE_BUMP_MS) return;
  if (templateUseBumped.size > 10_000) templateUseBumped.clear();   // unbounded-growth backstop
  templateUseBumped.set(tplId, now);
  fireForget('bump-last-used',
    dbGlobal.update(templates).set({ lastUsedAt: new Date() })
      .where(sqlExpr`${templates.id} = ${tplId} AND (${templates.lastUsedAt} IS NULL OR ${templates.lastUsedAt} < now() - interval '2 minutes')`)
      .then(() => undefined)
      .catch((e: any) => {
        if (templateUseBumped.get(tplId) === now) templateUseBumped.delete(tplId);
        console.warn(`[spawn] last_used bump ${tplId}: ${e?.message ?? e}`);
      }));
}

// Wrap fire-and-forget promises so failures land in journalctl instead of
// disappearing into the void. Use this instead of bare `.catch(() => {})`
// — silent swallow was hiding broken audit logging + missed webhook deliveries.
function fireForget(label: string, p: Promise<unknown>): void {
  p.catch((e) => console.warn(`[${label}] failed:`, e?.message ?? e));
}

/**
 * Bill an archived box's storage up to the instant a start claimed it out of
 * the archive, at the archived price.
 *
 * The sampler settles archived storage only every ARCHIVED_SETTLE_SECS and
 * skips 'unarchiving', and the hop out of it re-stamps billable_since, so
 * nothing later can reach the tail since the last archived settlement. Settled
 * from the claim, not the restore's outcome: a failed unarchive returns the box
 * to 'archived', re-stamped, and billing resumes from there. Never terminal,
 * and the compare-and-swap makes a repeat a no-op.
 *
 * A DEFERRAL IS RETRIED, not noted and dropped. The claim already re-stamped
 * billable_since, so once the box reaches a billed state the sampler floors
 * there and nothing else can reach this tail: a deferral used to lose all of it
 * (a busy billing-config lock is enough). The interval stays claimable for as
 * long as the watermark has not moved, so the same flush is retried: briefly in
 * the request, which covers the lock being held for a config write, then off
 * the request so a start is never held hostage to billing. Late retries are
 * safe: once the sampler has settled past the claim the flush bills nothing,
 * and before that it bills exactly [watermark, claim) at the archived price.
 */
const ARCHIVED_TAIL_RETRY_MS = [100, 250, 500, 1000];
const ARCHIVED_TAIL_BACKGROUND_MS = 120_000;
export async function settleArchivedTail(sbx: typeof sandboxes.$inferSelect, claim: any): Promise<void> {
  if (claim?.state !== 'unarchiving') return;   // the claim moved a stopped box: nothing archived
  if (String((sbx.metadata as any)?.pool ?? '') === 'true' || sbx.orgId === BUILDER_ORG_ID) return;
  const settled = async (): Promise<boolean> => {
    const flush = await finalizeInterval({
      spec: { sandboxId: sbx.id, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
              cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
      endAt: new Date(claim.lifecycle_claimed_at),
      computeUntil: false,
      terminal: false,
      fromArchived: { since: claim.prev_billable_since ? new Date(claim.prev_billable_since) : null },
      shipLater: true,
    });
    return !flush.deferred;
  };
  const failed = (e: any) =>
    console.error(`[billing] unarchive flush FAILED for ${sbx.id} — archived tail unbilled: ${e?.message ?? e}`);
  try {
    if (await settled()) return;
    for (const ms of ARCHIVED_TAIL_RETRY_MS) {
      await new Promise((r) => setTimeout(r, ms));
      if (await settled()) return;
    }
  } catch (e: any) { failed(e); return; }
  fireForget('archived-tail-retry', (async () => {
    const until = Date.now() + ARCHIVED_TAIL_BACKGROUND_MS;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 5_000));
      try { if (await settled()) return; } catch (e: any) { failed(e); return; }
    }
    noteDeferredSettlement(sbx.id, 'unarchive');
  })());
}

// The unarchive hasn't finished, so we must NOT boot the VM. 202 + Retry-After,
// row left in 'unarchiving'.
//
// This exists because both /start and /resume used to fall straight through to
// the start when the wait elapsed: waitForCommand returns NULL on timeout, and
// the only guard was `cmd?.status === 'failed'`, which null does not match. So
// a timeout — the *expected* outcome for any real archive — was treated as
// success. CH then opened a rootfs.ext4 that tar had not written yet and died
//   Fatal error: VmRestore(... Cannot open disk path ... No such file or
//   directory (os error 2))
// leaving the row in failed-start AND stranding the multi-GB extract on disk
// forever (nothing reconciles 'archived' against a jaildir that exists — 3 such
// dirs found on prod .121, 2026-07-25).
//
// This was the COMMON path, not an edge case: 23 of 29 prod unarchives ran
// longer than the old 60 s wait (p50 111 s, p90 167 s, max 1985 s).
//
// Leaving the row in 'unarchiving' is what makes the retry work — the state is
// already reconciled: reconcileStuckArchive flips 'unarchiving' + cmd done →
// 'stopped' (and + cmd failed → 'archived'), so the caller's next /start finds
// the bytes local and boots in seconds. Callers already drive off `state`; the
// dashboard and edge-proxy auto-resume both poll it.
function stillUnarchiving(c: any, id: string, hostId: string, commandId: string) {
  // The 202 answers the caller; it does not end the start.
  fireForget('start-after-restore', startWhenRestored(id, commandId, c.get('auth'), c.req.path.endsWith('/resume') ? 'resume' : 'start'));
  return c.json({
    id,
    state: 'unarchiving',
    host_id: hostId,
    command_id: commandId,
    message: 'restoring from archive — poll state or retry shortly',
  }, 202, { 'Retry-After': '20' });
}

// ── /start and /resume are idempotent ──────────────────────────────────────
// A start that is already in flight is JOINED, not refused. Prod 2026-10-13: a
// client that posted /start while the box was 'starting' got
// 409 {"error":"sandbox not stopped/archived"} and hand-rolled a poll; one gave
// up after 30 s with the box minutes from running. Asking for a start twice must
// mean "I want it running", exactly as it does on a running box.
//   starting, unarchiving, resuming -> a start IS in flight: 202 (200 once a
//                                      wait_for_state target is reached)
//   running                         -> 200, nothing to do
//   stopping, archiving, migrating, provisioning -> 409 code `in_progress`:
//                                      transient, retry once it settles
//   anything else (never-ran failed-start, lost, …) -> 409 `sandbox_not_startable`
// The join decision reads the row fresh: the cached row can be one replica stale.
const START_JOINABLE_STATES: readonly string[] = START_JOINABLE;
const START_TRANSIENT_STATES: readonly string[] = START_TRANSIENT;

/** Response for a /start (or /resume) that does not need a claim, or null when the box is startable now. */
async function joinOrRefuseStart(c: any, id: string, waitSince: number): Promise<Response | null> {
  const [cur] = await db.select({
    state: sandboxes.state, hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt, startedAt: sandboxes.startedAt,
  }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
  if (!cur || cur.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  if (cur.state === 'running') return c.json({ id, state: 'running', host_id: cur.hostId });
  if (START_JOINABLE_STATES.includes(cur.state)) {
    const seen: WaitSeen = {};
    const finalState = await maybeWait(c, id, cur.state, undefined, { since: waitSince, seen });
    const inFlight = START_JOINABLE_STATES.includes(finalState);
    return c.json({ id, state: finalState, host_id: cur.hostId, ...(await startRestoreFields(id, finalState, waitSince, seen)) },
      inFlight ? 202 : 200, inFlight ? { 'Retry-After': '5' } : {});
  }
  if (cur.state === 'stopped' || cur.state === 'archived' || (cur.state === 'failed-start' && !!cur.startedAt)) return null;
  const transient = START_TRANSIENT_STATES.includes(cur.state);
  return c.json({
    error: transient ? `sandbox is ${cur.state}; retry once it settles` : `sandbox cannot be started from state ${cur.state}`,
    code: transient ? 'in_progress' : 'sandbox_not_startable',
    state: cur.state,
  }, 409);
}

/**
 * The CPU features a box's memory image needs from its restore host
 * (cpuFeatures.ts): what its last stop recorded from the host it ran on. A stop
 * from before that record falls back to the current report of the host that
 * took it: the relocation origin while one is set, else the row's host, whose
 * metadata the caller usually has already.
 */
async function memoryImageCpuFeatures(
  sbx: { hostId: string | null; stopCpuFeatures?: unknown; relocationOriginHostId?: string | null },
  hostMetadata: unknown,
): Promise<CpuFeatures | null> {
  const stamped = cpuFeaturesOf({ cpuFeatures: sbx.stopCpuFeatures });
  if (stamped) return stamped;
  const origin = sbx.relocationOriginHostId && sbx.relocationOriginHostId !== sbx.hostId ? sbx.relocationOriginHostId : null;
  if (!origin) return cpuFeaturesOf(hostMetadata);
  const [h] = await db.select({ metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, origin)).limit(1);
  return cpuFeaturesOf(h?.metadata);
}

/** True only when both sides are known and `hostMetadata`'s host lacks something the image needs. */
const cannotRestoreOn = (image: CpuFeatures | null, hostMetadata: unknown) =>
  (cpuFeaturesMissing(image, cpuFeaturesOf(hostMetadata))?.length ?? 0) > 0;

/**
 * The claim one /start request holds: the state its atomic UPDATE wrote and a
 * token for the lifecycle_claimed_at it stamped (epoch text, because a JS Date
 * would cut the microseconds and never match). Every write that gives the claim
 * back goes through dropStartClaim, so a request whose claim was reaped or
 * superseded cannot overwrite the row's new owner (prod 2026-10-13: a failed
 * relocation wrote 'stopped' unconditionally).
 */
type StartClaim = { state: 'starting' | 'unarchiving'; token: string };

/**
 * The row's state while this request's claim still stands. An archived box's
 * claim lands on 'unarchiving', and reconcileStuckArchive moves a finished
 * restore to 'stopped' without touching the claim. Lane 2026-11-07 00:25:43: the
 * host finished the restore at .445, the reconciler moved the row at .544, /start
 * looked at .596 and told the owner of a healthy box 404 sandbox_not_found.
 * The token is what says the claim is ours: a new claim stamps a new one, and a
 * delete sets deleted_at. A failed archive and a resume migrate rollback do put a
 * row back on 'stopped' without a stamp; both leave the bytes local, so starting
 * it from there is safe.
 */
function startClaimHeld(claim: StartClaim) {
  return claim.state === 'unarchiving' ? sqlExpr`state IN ('unarchiving', 'stopped')` : sqlExpr`state = ${claim.state}`;
}

/**
 * An archived GPU box whose bytes are back takes its start claim again. The restore may have left the row
 * 'stopped' (startClaimHeld), which holds no GPU, so another box can have had the last one meanwhile: counted
 * again here, and from here on the claim is 'starting' like any other. null = the claim is no longer ours.
 */
async function reclaimRestoredGpuBox(sbx: { id: string; orgId: string; gpus: number }, claim: StartClaim): Promise<{ claim: StartClaim } | { refusal: PoolRefusal } | null> {
  const { claimed, refusal } = await claimWithinGpuLimit(sbx, sqlExpr`
    UPDATE ${sandboxes} SET state = 'starting', lifecycle_claimed_at = NOW()
     WHERE id = ${sbx.id} AND ${startClaimHeld(claim)} AND deleted_at IS NULL
       AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token}
    RETURNING extract(epoch from lifecycle_claimed_at)::text AS claim_token`);
  if (refusal) await dropStartClaim(sbx.id, claim);   // restored: a stopped box
  else invalidateSbx(sbx.id);
  return refusal ? { refusal } : claimed.length ? { claim: { state: 'starting', token: claimed[0].claim_token } } : null;
}

const hasAppId = (sbx: { metadata: unknown }) => typeof (sbx.metadata as { app_id?: unknown } | null)?.app_id === 'string';
/** What its app says about a visit waking this sandbox; null when it is no app's VM. No query, and nothing loaded, without a metadata.app_id. */
const appWakeOf = async (sbx: { id: string; orgId: string; templateId: string | null; metadata: unknown }) =>
  (hasAppId(sbx) ? (await import('../apps/sleep')).appWake(sbx) : null);

/** How long a hot resume's start waits, once, for a lock its publication lost (sandboxStartClaim.ts retryLockMs). */
const HOT_PUBLISH_LOCK_WAIT_MS = 2000;

/**
 * A fast hot resume's claim given back (flags.hot_resume_fast), to 'stopped'. Its pause's end report may have
 * landed while the box was claimed: that report found it starting, so it cleared the mark and took the hold away
 * but gave nothing back (endHotPause: the start would take the booking over). Going back to stopped without its
 * mark, the box must not keep that room either, so it is given back here, in the same transaction, as the report
 * would have given it back had the box been stopped. The row is locked first: a report still to come finds the
 * mark (and gives the room back itself) or finds it gone (and gives nothing), never both.
 */
async function dropHotStartClaim(id: string, claim: StartClaim): Promise<boolean> {
  const dropped = await db.transaction(async (tx: any) => {
    const [row] = await tx.select({
      hostId: sandboxes.hostId, hot: sandboxes.hotPausedUntil, cpu: sandboxes.cpu, ramMb: sandboxes.ramMb,
      burstRamMb: sandboxes.burstRamMb, diskGb: sandboxes.diskGb, gpus: sandboxes.gpus,
    }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
    const ok = await transitionSandboxState(tx, id, { from: claim.state, to: 'stopped', claimToken: claim.token });
    if (ok && row && !row.hot && row.hostId) {
      await releaseCapacity(row.hostId, row.cpu, guestRamMb(row), row.diskGb, row.gpus ?? 0, tx);
    }
    return ok;
  });
  invalidateSbx(id);
  return dropped;
}

/** Give the claim back (default: to 'stopped'). false = the row is no longer ours; nothing was written. */
async function dropStartClaim(id: string, claim: StartClaim, to: SandboxState = 'stopped'): Promise<boolean> {
  const dropped = await transitionSandboxState(db, id, { from: claim.state, to, claimToken: claim.token });
  invalidateSbx(id);
  return dropped;
}

/**
 * The claim a /start holds while none of its own host commands is queued yet:
 * from the claim to the first enqueue (unarchive, fetch_snap or the start
 * itself), and again from the re-claim to the start's enqueue. Keyed by the
 * request.
 *
 * A /start that THREW in that window left its claim standing: the row sat in
 * 'starting' with nothing queued until the reconciler reset it, and a client
 * retrying the 503 meanwhile joined a start that would never come. Prod
 * 2026-11-03 17:00:55: a dropped database connection (the PlanetScale idle
 * close, ~10 an hour) answered a Kortix /start 503 after its claim; the box
 * stayed 'starting' for 1 min 43 s ("starting w/ no start cmd").
 *
 * startClaimGuard releases it, back to the state the claim came from (an
 * archived box's claim is 'unarchiving'), and only while its token stands.
 */
/** `refusal`: answer with it instead of throwing on (a visit's wake: the edge asks again soon, and does not poll). */
const openStartClaims = new WeakMap<object, { id: string; claim: StartClaim; refusal?: () => Response }>();
const holdStartClaim = (c: object, id: string, claim: StartClaim, refusal?: () => Response) => { openStartClaims.set(c, { id, claim, refusal }); };
const handOffStartClaim = (c: object) => { openStartClaims.delete(c); };

type StartRouteContext = Context<{ Variables: SandboxRouteVars }, '/:id/start' | '/:id/resume'>;

/**
 * flags.resume_via_start (resumeViaStartEnabled): an API key's (or a session's) POST /:id/resume of a stopped
 * sandbox is served by /start's handler, on the same request. /resume was the older handler: prod us-east
 * 2026-12-25, the same box 1 s after a pause, /resume 327-329 ms against /start 181-194 ms (n=3 each), and
 * scripts/cp-roundtrips.ts counts 14 sequential database round trips before its host is asked + 5 in its
 * report, against /start's 2 + 1 (its row and credit reads leave with auth, its reads after the claim go out
 * together, its command is fenced by its claim in one statement, its report may commit in one round trip).
 *
 * What stays /resume's, so a caller cannot tell the two apart except by the time:
 *  - its answers: 409 sandbox_not_paused for a box that is not stopped, paused or archived (a failed start
 *    included, which /start would retry), the resume wording of the credit, claim and pool refusals, and the
 *    sandbox.resume audit row (resumeStateRefusal, and `asResume` in /start's handler);
 *  - its own way for what /start would do differently: an archived, GPU or root-volume box, and any box
 *    /resume would not start on its host as it is (resumeStaysOnItsHost: it moves it with its async migrate,
 *    answering `migrating`, or refuses in its own words). Those are handed to /resume's own handler
 *    (resumeOwnWay) before the claim, or, should /start still diverge after it (an archive or a move it
 *    decides, a host that cannot book it), with its claim and any booking given back first;
 *  - the host edge's auto-resume and an app's wake (a host key), an operator acting across orgs, and a
 *    request this router makes on a caller's behalf (asCaller) never come here: they are /resume's alone.
 *  - a hot-paused box (hotPause.ts) goes /resume's own way too, unless flags.hot_resume_fast: then this handler
 *    serves it (and a /start of it, which has always been its resume), claiming it only while still hot and
 *    publishing its start behind the claim with no booking (prepareHotResidentTerminal); whatever that path
 *    does not take goes /resume's own way, its claim given back first (hotResumeFastCounts).
 *
 * Where /start's handler is stricter, a resume it serves is too, on purpose: a memory fork still pinning the
 * box's stop image answers 409 memory_fork_in_progress instead of resuming under it, a wedged VMM on its host
 * answers 503 instead of a start queued behind it until it times out, a held exclusive volume answers its own
 * typed error at the enqueue, a required sub-path mount gets its boot image before the boot, and the box's
 * host capacity is booked again (/resume's own in-place start re-books nothing its stop released). When two
 * refusals apply at once, /start's order picks which one answers (an exclusive volume before the org pool).
 */
const servedAsResume = new WeakSet<object>();
/** flags.hot_resume_fast: how often a hot-paused box's resume went out the fast way, and how often, and why, it
 *  went to /resume's own handler instead. For tests and logs. */
export const hotResumeFastCounts = { published: 0, notHere: 0, noTerminal: 0, notClaimed: 0, notPublished: 0 };
const resumeOwnWay = new WeakSet<object>();
let startRouteHandler: (c: StartRouteContext) => Promise<Response>;
let resumeRouteHandler: (c: StartRouteContext) => Promise<Response>;
/** /resume's own handler, for a resume /start's handler was serving: it reads the row again and decides afresh. */
function resumeTheOwnWay(c: StartRouteContext): Promise<Response> {
  servedAsResume.delete(c);
  resumeOwnWay.add(c);
  return resumeRouteHandler(c);
}
/**
 * The source host's columns /resume's own handler judges an in-place resume by (resumeStaysOnItsHost), and
 * whether a live neighbour holds the box's guest address there, for one org's sandbox. Not the whole row:
 * hosts.metadata is ~115 KB per prod host.
 */
const resumeSourceHostOf = (sandboxId: string, orgId: string) => db.select({
  id: hosts.id, state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, secretPolicyV: hosts.secretPolicyV,
  volV: hosts.volV, volConfigFingerprint: hosts.volConfigFingerprint, proxyReachable: hosts.proxyReachable,
  cpuTotal: hosts.cpuTotal, cpuAllocated: hosts.cpuAllocated, ramTotalMb: hosts.ramTotalMb, ramAllocatedMb: hosts.ramAllocatedMb,
  diskTotalGb: hosts.diskTotalGb, diskAllocatedGb: hosts.diskAllocatedGb, pool: hosts.pool, gpuTotal: hosts.gpuTotal,
  metadata: sqlExpr<Record<string, unknown>>`jsonb_strip_nulls(jsonb_build_object(
    'mem_used_pct', ${hosts.metadata}->'mem_used_pct', 'cpu_used_pct', ${hosts.metadata}->'cpu_used_pct',
    'cpuFeatures', ${hosts.metadata}->'cpuFeatures', 'volChunkV', ${hosts.metadata}->'volChunkV',
    'sharedfsV', ${hosts.metadata}->'sharedfsV'))`,
  // As /resume's own: a deleted row is no neighbour, a stopped one proves nothing (a reused address).
  neighbour: sqlExpr<boolean>`EXISTS (SELECT 1 FROM sandboxes n WHERE n.host_id = ${sqlExpr.raw('"hosts"."id"')}
    AND n.internal_ip = ${sqlExpr.raw('"sandboxes"."internal_ip"')} AND n.id <> ${sqlExpr.raw('"sandboxes"."id"')} AND n.deleted_at IS NULL
    AND n.state IN ('running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating'))`,
}).from(sandboxes).innerJoin(hosts, eq(hosts.id, sandboxes.hostId))
  .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.orgId, orgId))).limit(1);

/** What resumeStaysOnItsHost reads: one round trip, sent with the start opening when auth sends it (auth.ts). */
function resumeOpeningReads(orgId: string, id: string) {
  return Promise.all([resumeSourceHostOf(id, orgId), requiredSecretPolicyVForSandbox(id), sandboxMountPlacement(id)]);
}
type ResumeReads = Awaited<ReturnType<typeof resumeOpeningReads>>;
setResumeOpeningReader(resumeOpeningReads);

/**
 * Would /resume's own handler start this stopped box on its host, as it is? Its stopped branch does only when
 * none of its reasons not to holds: the host gone or unready (no heartbeat for 30 s), a guest-address conflict
 * (a live neighbour on the address, or the host's own last refusal, which is also where its anti-flap hold
 * lives), no room by the admission rule, CPU at the refuse line, unreachable, without the secrets or volume
 * support the box needs, or unable to offer the CPU features its memory image was taken with. For any of them
 * it moves the box or refuses in its own words, so the resume goes its own way.
 */
async function resumeStaysOnItsHost(
  id: string,
  sbx: { orgId: string; hostId: string | null; internalIp: string | null; errorMessage: string | null; cpu: number; diskGb: number;
         stopCpuFeatures?: unknown; relocationOriginHostId?: string | null } & Parameters<typeof guestRamMb>[0],
  early?: Promise<unknown>,
  // A hot-paused box (hotPause.ts): its room on its host is still booked, so neither that room nor the host's CPU
  // load is a reason to move it, as /resume's own handler judges it (hotHere).
  hot = false,
): Promise<Date | false> {
  if (!sbx.hostId || isGuestIpConflict(sbx.errorMessage)) return false;
  // Read with the start opening (no round trip of its own), else now; /start reads the last two again after
  // its claim, as it always has. A host read for another host than the row's (it moved since) is read again.
  let reads = early ? await (early as Promise<ResumeReads>).catch(() => undefined) : undefined;
  if (!reads || reads[0][0]?.id !== sbx.hostId) reads = await resumeOpeningReads(sbx.orgId, id);
  const [[h], minSecretPolicyV, volNeeds] = reads;
  if (!h || h.id !== sbx.hostId || h.state !== 'ready' || !h.lastHeartbeat) return false;
  if (h.neighbour) return false;
  const cpuPct = (h.metadata as any)?.cpu_used_pct;
  if ((!hot && !residentStartFits(h, { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb }))
    || (!hot && cpuPct != null && Number(cpuPct) >= hostCpuRefusePct())
    || h.proxyReachable === false
    || Number(h.secretPolicyV ?? 0) < minSecretPolicyV
    || !hostMeetsVol(h, volNeeds)) return false;
  // The host's last heartbeat, for its age to be judged where the answer is used (resumeStays).
  return cannotRestoreOn(await memoryImageCpuFeatures(sbx, h.metadata), h.metadata) ? false : h.lastHeartbeat;
}
/** resumeStaysOnItsHost's answer, judged now: /resume calls a host gone after 30 s without a heartbeat. */
async function resumeStays(judged: Promise<Date | false>): Promise<boolean> {
  const heartbeat = await judged;
  return heartbeat !== false && Date.now() - heartbeat.getTime() <= 30_000;
}

/** The refusal /resume gives a box in `state` that /start would start or refuse otherwise; null to go on. */
function resumeStateRefusal(c: StartRouteContext, state: string): Response | null {
  if (state === 'stopped' || state === 'archived' || state === 'running' || START_JOINABLE_STATES.includes(state)) return null;
  if (state === 'migrating') return c.json({ error: 'resume already in progress', code: 'in_progress', state }, 409);
  return c.json({
    error: state === 'stopping' ? 'sandbox is still pausing; retry shortly' : 'sandbox not paused/stopped/archived',
    code: state === 'stopping' ? 'in_progress' : 'sandbox_not_paused', state,
  }, 409);
}
function startClaimGuard(handler: (c: StartRouteContext) => Promise<Response>): (c: StartRouteContext) => Promise<Response> {
  return async (c: StartRouteContext) => {
    try {
      return await handler(c);
    } catch (e: any) {
      const open = openStartClaims.get(c);
      if (open) {
        openStartClaims.delete(c);
        const to = open.claim.state === 'unarchiving' ? 'archived' : 'stopped';
        const released = await dropStartClaim(open.id, open.claim, to).catch(() => false);
        console.warn(`[start] ${open.id}: the request failed before its start was queued (${String(e?.code ?? e?.message ?? e).slice(0, 60)}); `
          + (released ? `claim released -> ${to}` : 'claim already moved on'));
        if (open.refusal) return open.refusal();
      }
      throw e;
    }
  };
}

/**
 * How long /start holds the request for a relocation fetch_snap. Overridable for
 * tests only; production uses the unarchive budget (Caddy's 90 s header timeout).
 */
const relocationInlineWaitMs = () => Number(process.env.PT_RELOCATION_INLINE_WAIT_MS) || UNARCHIVE_INLINE_WAIT_MS;
// The same override for the inline wait on an unarchive, so a test can reach the
// 202 branch (stillUnarchiving) without sitting through 45 s.
const unarchiveInlineWaitMs = () => Number(process.env.PT_UNARCHIVE_INLINE_WAIT_MS) || UNARCHIVE_INLINE_WAIT_MS;
// fetch_snap's own visibility timeout fails it long before this; it only bounds the waiter.
const RELOCATION_BACKGROUND_WAIT_MS = 10 * 60_000;

// The longest prod unarchive measured: 1985 s (2026-07-25).
export const RESTORE_THEN_START_WAIT_MS = 40 * 60_000;

/**
 * Finish a start whose restore outlived the inline wait. Before this, the box
 * stayed stopped once its restore landed until the caller asked again, and a
 * caller that never did (Kortix's wake, KRTX-197) left the user on "Waking the
 * agent" with the disk already back on the host: session ff9f5137, 2026-09-26,
 * a 57 s restore against the 45 s wait.
 *
 * The start goes through the same route with the caller's own auth, so
 * admission, placement, credit and audit are exactly the caller's. A caller
 * that does retry just finds the claim taken (409) or the box starting. Lost on
 * a control-plane restart, where the caller's retry still works as before.
 */
export async function startWhenRestored(
  id: string,
  unarchiveCmdId: string,
  auth: AuthCtx,
  route: 'start' | 'resume',
): Promise<void> {
  const cmd = await waitForCommand(unarchiveCmdId, RESTORE_THEN_START_WAIT_MS, 1_000);
  if (cmd?.status !== 'done') return;
  // reconcileStuckArchive's convergence, taken now rather than on its next
  // pass: the bytes are local, so the row is a stopped box. Only a row still
  // waiting on this restore moves; a delete or anything newer is left alone.
  const settled = await db.execute(sqlExpr`
    UPDATE ${sandboxes} SET state = 'stopped'
     WHERE id = ${id} AND state = 'unarchiving' AND deleted_at IS NULL
    RETURNING id`) as unknown as unknown[];
  invalidateSbx(id);
  if (!settled.length) {
    const [row] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt })
      .from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    // reconcileStuckArchive got there first (it keeps the same 'stopped'). Any
    // other state means someone moved the box on; the start is theirs now.
    if (!row || row.deletedAt || row.state !== 'stopped') return;
  }
  const res = await asCaller(auth).request(`/v1/sandboxes/${id}/${route}`, { method: 'POST' });
  if (res.status >= 400 && res.status !== 409) {
    console.warn(`[start-after-restore] ${id}: /${route} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * Finish a start whose relocation fetch_snap outlived the inline wait. Before
 * this the request gave the claim back and the NEXT /start enqueued a brand-new
 * fetch_snap: prod 2026-10-13 spent 53 s, 12 s and 4 s on three fetches of one
 * snapshot. Now the claim and the target booking are kept, the caller gets a 202,
 * and this waiter (the relocation twin of startWhenRestored) completes the host
 * hand-off when the fetch lands. A /start in between JOINS the claim (it sees
 * 'starting'); it does not enqueue a second fetch.
 *
 * The hand-off releases the claim to 'stopped' and re-enters /start as the
 * caller, rather than duplicating the pool check, capacity, tombstone re-check
 * and enqueue that follow in the route: the row now lives on the target with the
 * snapshot local, so that start is a plain local start. The target booking is
 * given back first because that start books it again.
 *
 * Lost on a control-plane restart. The row then holds a claim with no start
 * command; reconcileStuckTransitions reverts it once no fetch_snap is open, and
 * the caller's retry relocates again over a warm chunk cache.
 */
async function startWhenRelocated(
  id: string,
  o: {
    fetchCmdId: string; origHostId: string; targetHostId: string; claim: StartClaim;
    size: { cpu: number; ramMb: number; diskGb: number; gpus: number };
  },
  auth: AuthCtx,
): Promise<void> {
  const giveBookingBack = () =>
    releaseCapacity(o.targetHostId, o.size.cpu, o.size.ramMb, o.size.diskGb, o.size.gpus).catch(() => {});
  const cmd = await waitForCommand(o.fetchCmdId, RELOCATION_BACKGROUND_WAIT_MS, 1_000);
  if (cmd?.status !== 'done') {
    await giveBookingBack();
    await dropStartClaim(id, o.claim);
    console.warn(`[start] ${id}: relocation fetch ${cmd?.status ?? 'timed out'} after the inline wait — claim released`);
    return;
  }
  const moved = await db.execute(sqlExpr`
    UPDATE ${sandboxes} SET host_id = ${o.targetHostId}, error_message = NULL, state = 'stopped',
           relocation_origin_host_id = COALESCE(relocation_origin_host_id, ${o.origHostId})
     WHERE id = ${id} AND host_id = ${o.origHostId} AND deleted_at IS NULL AND state = ${o.claim.state}
       AND extract(epoch from lifecycle_claimed_at)::text = ${o.claim.token}
    RETURNING id`) as unknown as unknown[];
  invalidateSbx(id);
  await giveBookingBack();
  if (!moved.length) {
    console.warn(`[start] ${id}: claim lost while the relocation fetch ran (deleted or re-claimed) — not starting`);
    return;
  }
  console.warn(`[start] ${id}: re-placed on ${o.targetHostId} after a slow S3 stop-snap fetch — starting`);
  const res = await asCaller(auth).request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
  if (res.status >= 400 && res.status !== 409) {
    console.warn(`[start-after-relocation] ${id}: /start answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/**
 * /start and /resume of a sandbox whose root disk is a volume (the caller
 * already claimed the row). Nothing of it is on its last host: the start is a
 * cold boot of the volume's head, placed like a create (?host= pins the host,
 * ?move=1 avoids the last one). The mount moves to the next generation in the
 * same transaction that queues the boot, which fences any late commit of the
 * last one (vol/commits.ts assertRootWriter).
 */
async function startRootVolumeSandbox(c: any, auth: AuthCtx, sbx: typeof sandboxes.$inferSelect,
  o: { claim: StartClaim; minSecretPolicyV: number; volNeeds: any; waitSince: number; route: 'start' | 'resume' }) {
  const id = sbx.id;
  const rootVol = await import('../vol/rootVolume');
  const giveBack = async (status: 409 | 503 | 403, body: Record<string, unknown>) => {
    const back = sbx.state === 'failed-start' || sbx.state === 'archived' ? sbx.state : 'stopped';
    // Only the claim this request holds (a DELETE in between keeps the row).
    await transitionSandboxState(db, id, { from: ['starting', 'unarchiving'], to: back, claimToken: o.claim.token });
    invalidateSbx(id);
    return c.json(body, status);
  };
  const [tplRow] = sbx.templateId ? await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1) : [];
  if (!tplRow) return giveBack(409, { error: 'the sandbox template is gone; its kernel cannot be resolved', code: 'conflict' });
  // ?host=<target> names the placement host. Naming a target host is an
  // operator primitive, exactly as /migrate and /move are (both admin-only:
  // "naming a target host is an operator action", migrate FMEA G6). This
  // root-volume start IS the documented substitute for /migrate on a
  // volume-backed box (see /:id/migrate's root_volume refusal, which tells the
  // operator to "stop it and start it with ?host=<target>"), so the pin exists
  // for the operator draining/placing a box — not the tenant. Left open to a
  // tenant it was deterministic placement onto ANY ready host in the org's pool
  // tiers, and general ⊆ every tier, so it reached any shared-fleet host —
  // across regions too, since scheduleOnHost applies NO region fence that
  // schedule() does. That defeats "co-residence is opportunistic" (a tenant
  // could park its box on a host already running another org's sandboxes) and
  // leaks fleet topology. No SDK/CLI/web client sends ?host= (operator-only), so
  // reject it for a non-admin rather than scope it: scoping the target to the
  // caller's own region+pool would still leave same-region shared-fleet
  // targeting open, which is the whole attack. An admin pin keeps working.
  const requestedPin = c.req.query('host') || null;
  if (requestedPin && auth?.role !== 'admin') {
    return giveBack(403, { error: 'forbidden — naming a target host (?host=) is an operator (admin) action', code: 'forbidden' });
  }
  const pin = requestedPin;
  const move = c.req.query('move') === '1';
  // A verified no-flip conversion of this root disk (vol/convert.ts): the
  // delta to the stopped head is converted here, inside a bound, so the boot
  // mounts format 2. Read from the row loaded already: other starts pay nothing.
  const preconverted = (sbx.metadata as Record<string, any> | null)?.[ROOT_PRECONVERT_KEY];
  const held = preconverted?.volumeId ? await convertRootAtStart(id, sbx.orgId, String(preconverted.volumeId)) : null;
  // A flip raises what the mount needs of its host.
  const volNeeds = held === 'flipped' ? await sandboxMountPlacement(id) : o.volNeeds;
  // Its scratch disk's full size is reserved beside the root disk (scratchDisk.ts).
  const placeDiskGb = sbx.diskGb + await scratchReserveGb(id);
  // The guest's RAM (a burst RAM sandbox's burst_ram_mb above ram_mb, scheduler.ts guestRamMb): placed and booted at it.
  const shape = { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: placeDiskGb, gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, minSecretPolicyV: o.minSecretPolicyV, ...volNeeds,
    // The volume's head was cut from the template's rootfs: same guest kernel (guestKernel.ts).
    guestKernel: tplRow.guestKernel,
    capacityReconcileExcludeSandboxId: id };
  // A start is placed like a create, so a burst can find every host briefly
  // over a health gate (cpu, load) that a plain start on its own host never
  // meets. It retries for a few seconds, and falls back to its last host's
  // own capacity check, before it answers 503.
  const placeBy = Date.now() + 10_000;
  let placement: Awaited<ReturnType<typeof schedule>> = null;
  for (;;) {
    placement = pin
      ? await scheduleOnHost(pin, { ...shape, runtime: sbx.runtime, pools: poolTiers(poolPlacementOf(sbx)) })
      : await schedule({ ...shape, runtime: sbx.runtime, region: normalizeToPublicRegion(sbx.region) ?? undefined,
          ...poolPlacementOf(sbx),
          excludeHostIds: move && sbx.hostId ? [sbx.hostId] : null, preferHostId: move ? null : sbx.hostId });
    if (!placement && !pin && !move && sbx.hostId) placement = await scheduleOnHost(sbx.hostId, { ...shape, runtime: sbx.runtime });
    if (placement || Date.now() > placeBy) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!placement) return giveBack(503, { error: 'no capacity to start this sandbox right now', code: 'capacity', state: sbx.state, retry_after: 5 });
  // A stop answers once the VM is down; the device's close (and the last
  // commit) reaches the control plane a moment later. A start right behind
  // the stop waits for it rather than send the caller away.
  const closeBy = Date.now() + 15_000;
  // A root disk still busy long after the stop is settled with its host once
  // (rootVolume.ts settleStrandedRootMount): a close that never reached the
  // control plane must not wedge the sandbox for good.
  let settled = false;
  let settledExcl = false;
  try {
    for (;;) {
      try {
        await db.transaction(async (tx: any) => {
          await rootVol.repointRootMount(tx, id, placement.hostId);
          await rootVol.repointExclusiveMounts(tx, id, placement.hostId);
          const moved = await tx.update(sandboxes).set({
            state: 'provisioning', prevHostId: sbx.hostId, hostId: placement.hostId, vsockCid: placement.vsockCid,
            internalIp: null, errorMessage: null, lifecycleClaimedAt: new Date(),
          }).where(and(eq(sandboxes.id, id), isNull(sandboxes.deletedAt),
            // With GPUs only on the claim that counted them: a claim the reconciler took back holds none.
            sbx.gpus ? and(eq(sandboxes.state, o.claim.state), sqlExpr`extract(epoch from lifecycle_claimed_at)::text = ${o.claim.token}`) : undefined,
          )).returning({ id: sandboxes.id });
          // Deleted while the start waited: a row must not come back from that.
          if (!moved.length) throw new VolConflict(409, 'conflict', sbx.gpus ? 'the sandbox was deleted, or its start took too long and was given up; start it again' : 'the sandbox was deleted');
          await enqueueHostCommand({
            hostId: placement.hostId, sandboxId: id, op: 'sandbox.create',
            payload: { sandboxId: id, cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0,
              vsockCid: placement.vsockCid, kernelPath: tplRow.kernelPath, rootfsPath: tplRow.rootfsPath, templateId: tplRow.id,
              envVars: sbx.envVars ?? {}, runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker ?? undefined },
          }, tx);
        });
        break;
      } catch (e: any) {
        const code = e instanceof VolConflict ? e.code : '';
        const held = ['root_volume_busy', 'root_volume_flushing', 'root_volume_unsaved'].includes(code);
        // The work volume (an exclusive mount) is held back the same way.
        const heldExcl = ['exclusive_volume_busy', 'exclusive_volume_flushing', 'exclusive_volume_unsaved'].includes(code);
        if (held && !settled) {
          settled = true;
          if (await rootVol.settleStrandedRootMount(id) === 'released') continue;
        }
        if (heldExcl && !settledExcl) {
          settledExcl = true;
          if (await rootVol.settleStrandedExclusiveMounts(id) === 'released') continue;
        }
        const closing = ['root_volume_busy', 'root_volume_flushing', 'exclusive_volume_busy', 'exclusive_volume_flushing'].includes(code);
        if (!closing || Date.now() > closeBy) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  } catch (e: any) {
    await releaseCapacity(placement.hostId, sbx.cpu, guestRamMb(sbx), placeDiskGb, sbx.gpus ?? 0).catch(() => {});
    if (e instanceof VolConflict) return giveBack(e.status as 409 | 503, { error: e.message, code: e.code, ...(e.extra ?? {}) });
    console.warn(`[start] ${id}: root-volume start: ${e?.message ?? e}`);
    return giveBack(503, { error: 'failed to queue sandbox start; retry later', code: 'start_enqueue_failed', state: sbx.state });
  }
  invalidateSbx(id);
  wakeHost(placement.hostId);
  await audit(auth, o.route === 'start' ? 'sandbox.start' : 'sandbox.resume', id, c);
  const finalState = await maybeWait(c, id, 'provisioning', undefined, { since: o.waitSince, ...(held ? { maxMs: heldWaitMs(o.waitSince) } : {}) });
  return waitedLifecycleResponse(c, { id, state: finalState, host_id: placement.hostId }, ['provisioning', ...START_JOINABLE_STATES]);
}

/**
 * A /start or /resume of a sandbox without a root volume that mounts one
 * exclusively: rootVolume.ts awaitExclusiveResume's refusal, or null when it
 * may resume (or mounts none). It waits while the last session still holds a
 * mount, as a root-volume start does.
 */
async function exclusiveResumeRefusal(id: string, hostId: string | null): Promise<VolConflict | null> {
  try {
    await (await import('../vol/rootVolume')).awaitExclusiveResume(id, hostId);
    return null;
  } catch (e) {
    if (e instanceof VolConflict) return e;
    throw e;
  }
}

/**
 * What a fork/clone of a root-volume sandbox may set on the copy. Each one is
 * validated by the create it goes through, exactly as on POST /v1/sandboxes.
 * `volumes` replaces the carried mounts (`{}` = none), `metadata` is merged
 * over the carried metadata, `name` names the copy (the source's name is
 * never carried: names are unique per org).
 */
const RootForkBody = z.object({
  name: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  volumes: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).optional(),
});
type RootForkOpts = z.infer<typeof RootForkBody>;

function parseRootForkBody(c: any, raw: unknown): RootForkOpts | Response {
  const r = RootForkBody.safeParse(raw ?? {});
  if (r.success) return r.data;
  return err(c, 400, 'bad_request', r.error.issues.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '));
}

/**
 * Metadata keys the control plane writes on a sandbox row and reads back as
 * state of THAT sandbox. A copy starts without them: its exposures, agent
 * report, recovery records and lineage are its own. (`pool`, `maintenance`,
 * `vmDisk`, `liveResize` and `liveResizeRange` are stripped by the create too.)
 * The network policy is not carried as metadata either: the copy's create
 * applies it (copiedNetworkPolicy). Every other key is the caller's and is
 * carried.
 *
 * Markers other services find their own sandboxes by: `browser_id` is the
 * browser a sandbox was made for, and deleting the browser deletes every live
 * sandbox carrying it (browsers/service.ts deleteSandboxes), so a copy that
 * carried it would be deleted with someone else's browser. `browser_profile_id`
 * is that browser's saved profile, which keys its residential session
 * (residentialGrants.ts browserProfileOf); a copy is no browser and gets its
 * own. `probationProbe` marks a host-probation probe, which probation.ts
 * evaluates and removes. `residentialProvider` (and `residentialProviderMovedAt`)
 * is the provider the source's residential grants come from (residentialGrants.ts);
 * a copy has its own session and gets its provider on its own first grant.
 * `residentialSession` is which exit of the source's session it had; a copy's
 * session starts at its own first exit.
 *
 * Restart and heal records (boxRestart.ts): `restart` is the box's restart in
 * progress, which the reconciler drives (advanceRestarts) and GET /:id shows;
 * `heals` and `healExhaustedAt` are its auto-heal budget and its last page.
 * Carried, a copy of a box with a restart under way would be restarted by the
 * reconciler, and a copy of a box that spent its heals would never be healed.
 * `res` is the heartbeat's cgroup sample, which the next beat subtracts from.
 * `snapshotBuilder`, `snapshotName` and `builderAliveAt` mark a seed-baker VM,
 * which the reconciler deletes once its builder stops beating.
 */
const UNCARRIED_METADATA = new Set([
  'pool', 'maintenance', 'vmDisk', 'diskGrow', 'liveResize', 'liveResizeRange', 'res', 'browserBillingHeld',
  'network', 'egress', 'exposures', 'revoked_generations', 'ssh_keys', 'agent', 'envUnset',
  'clonedFrom', 'forkedFrom', 'snapshotId',
  'migratingSince', 'last_start', 'last_stop', 'restore_fallback', 'resize_prev', 'nodeShareMove',
  'autoRestoredAt', 'restoreFailedHosts', 'restoreFailedSince', 'bootFailedHosts', ROOT_PRECONVERT_KEY, ROOT_PRECONVERT_MISSES_KEY,
  'restart', 'heals', 'healExhaustedAt',
  LIFETIME_KEY,
  'snapshotBuilder', 'snapshotName', 'builderAliveAt',
  'browser_id', 'browser_profile_id', 'probationProbe',
  'residentialProvider', 'residentialProviderMovedAt', 'residentialSession', 'residentialExitKey', 'residentialExitRaceUntil',
  // A copy is not the runner VM it was made from (runners/apiRunner.ts RUNNER_META_KEY).
  'runner', 'runner_size', 'runner_image',
  // Nor the app's VM: a copy of one is its caller's own sandbox.
  APP_VM_KEY,
]);

export function carriedMetadata(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  return Object.fromEntries(Object.entries(meta as Record<string, unknown>).filter(([k]) => !UNCARRIED_METADATA.has(k)));
}

/**
 * A copy keeps the source's lifecycle: its idle-stop, archive and delete
 * timers and auto_resume. A fork of a box set to stop after 30 idle minutes
 * used to get the create defaults instead (never stop) and billed until
 * someone deleted it. These are the row's fields, which the memory fork/clone
 * writes directly.
 */
function copiedLifecycle(sbx: SandboxRow) {
  return {
    autoStopMinutes: sbx.autoStopMinutes, autoArchiveDays: sbx.autoArchiveDays,
    autoDeleteDays: sbx.autoDeleteDays, autoResume: sbx.autoResume,
    // A copy of a capped sandbox gets the same cap for its own spend, so forking is no way
    // around a budget (sandboxBudget.ts). The copy starts with nothing spent.
    maxCostMicros: sbx.maxCostMicros ?? null,
  };
}

/**
 * copiedLifecycle in the create's terms, for the root-volume copy that goes
 * through the create. A timer written outside the create (the compat planes'
 * setLifecycleTimers) can be negative or past the create's ceiling: negative
 * is sent as 0, which is what the reconciler makes of it (it acts on > 0 only),
 * and past the ceiling is sent at the ceiling, so the copy is never refused
 * for a value its caller did not send.
 */
function copiedLifecycleBody(sbx: SandboxRow) {
  const fit = (v: number | null, max: number) => Math.min(max, Math.max(0, v ?? 0));
  return {
    auto_stop_minutes: fit(sbx.autoStopMinutes, AUTO_STOP_MAX_MINUTES),
    auto_archive_days: fit(sbx.autoArchiveDays, AUTO_DAYS_MAX),
    auto_delete_days: fit(sbx.autoDeleteDays, AUTO_DAYS_MAX),
    auto_resume: sbx.autoResume,
    ...(sbx.maxCostMicros == null ? {} : { max_cost_usd: microsToUsd(Math.min(sbx.maxCostMicros, usdToMicros(MAX_COST_USD_MAX))) }),
  };
}

/**
 * The source's network policy, for the create a root-volume copy goes
 * through. The same policy a memory fork/clone writes on its row
 * (inheritedNetworkMetadata), so both kinds of copy inherit it from one place
 * and byte for byte; without the source's applied_at, which the create stamps
 * again. Only the tenant's policy is stored on a row: org-secret rules are
 * derived from the sandbox's own bindings on every push, and a copy has none.
 */
function copiedNetworkPolicy(sbx: { metadata?: unknown }): NetworkPolicy | undefined {
  const inherited = inheritedNetworkMetadata(sbx);
  if (!('network' in inherited)) return undefined;
  const { applied_at: _appliedAt, ...policy } = inherited.network as NetworkPolicy & { applied_at?: unknown };
  return policy as NetworkPolicy;
}

/**
 * The source's live mounts other than its root disk, as the create body's
 * `volumes` map: same volume, path, read_only, subdir and pinned ref, and the
 * share mode it ASKED for (the copy's placement decides the effective one).
 */
async function carriedMounts(sandboxId: string): Promise<Record<string, Record<string, unknown>>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const m of await sandboxMounts(sandboxId)) {
    // An exclusive mount is never shared with the copy: it gets a copy of the
    // volume instead (forkRootVolumeSandbox, rootVolume.ts forkExclusiveMounts).
    if (m.mount_path === '/' || m.exclusive) continue;
    out[m.mount_path] = {
      volume: m.volume_id, read_only: m.read_only, subdir: m.subdir, share: m.share,
      ...(m.pinned_commit_id ? { ref: m.pinned_commit_id } : {}),
      // An optional mount stays optional on the copy: one the source holds
      // (pending or failed) must not fail the fork.
      ...(m.required === false ? { required: false } : {}),
    };
  }
  return out;
}

/** How long /resize waits for a root disk's live grow (a grow lands in about a second). */
const ROOT_GROW_WAIT_MS = 45_000;

/**
 * /resize of a RUNNING root-volume sandbox's disk (diskGrow.ts): the guest's
 * filesystem grows live into the device the box booted on. Answers once the
 * host has: applies_at 'now' when it grew, 'next_start' when the box booted
 * on a device too small for the size (disk_gb keeps it and the grow lands
 * when the box next starts), 'pending' when the host has not answered yet
 * (the reconciler sends it again).
 */
async function growRootDiskLive(c: any, auth: AuthCtx, sbx: SandboxRow, newDisk: number) {
  const id = sbx.id;
  const { growRunningDisk, hostGrowsRootDisks, growWaitsForStart, GROW_UNSUPPORTED, liveGrowRefusal } = await import('../diskGrow');
  const refused = liveGrowRefusal(sbx.metadata);
  if (refused) {
    return err(c, 409, 'disk_grow_unsupported', `this sandbox cannot grow its disk while running (${refused})`);
  }
  const { hostMetadataOf } = await import('../liveResize');
  if (!sbx.hostId || !hostGrowsRootDisks(await hostMetadataOf(sbx.hostId))) {
    return err(c, 409, 'sandbox_not_resizable',
      "this box's host cannot grow a root disk live yet; resize it while it is stopped (the disk grows at its next start)",
      { state: sbx.state, hint: { action: 'stop_then_resize', applies_at: 'next_start' } });
  }
  const r = await growRunningDisk({
    id, orgId: sbx.orgId, hostId: sbx.hostId, cpu: sbx.cpu, ramMb: sbx.ramMb,
    diskGb: sbx.diskGb, createdBy: sbx.createdBy ?? null,
  }, newDisk, 'api');
  invalidateSbx(id);
  if (!r.ok) return err(c, r.code === 'capacity' ? 503 : 409, r.code, r.message);
  const base = { id, state: 'running', cpu: sbx.cpu, ram_mb: sbx.ramMb, disk_gb: newDisk, host_id: sbx.hostId };
  let cmd: Awaited<ReturnType<typeof waitForCommand>> = null;
  if (r.commandId) {
    wakeHost(sbx.hostId);
    cmd = await waitForCommand(r.commandId, ROOT_GROW_WAIT_MS);
  }
  invalidateSbx(id);
  if (cmd?.status === 'done' && !(cmd.result as any)?.deferred) {
    await audit(auth, 'sandbox.resize', `${id} disk ${sbx.diskGb}g -> ${newDisk}g live`, c);
    const fsBytes = Number((cmd.result as any)?.fsBytes ?? 0) || null;
    return c.json({ ...base, applies_at: 'now', fs_bytes: fsBytes });
  }
  if (cmd?.status === 'failed' && growWaitsForStart(cmd.errorMessage)) {
    await audit(auth, 'sandbox.resize', `${id} disk ${sbx.diskGb}g -> ${newDisk}g at next start`, c);
    return c.json({ ...base, applies_at: 'next_start', message: String(cmd.errorMessage).replace(/^grow_disk (later|unsupported): /, '') });
  }
  if (cmd?.status === 'failed' && cmd.errorMessage?.startsWith(GROW_UNSUPPORTED)) {
    return err(c, 409, 'disk_grow_unsupported', `this sandbox cannot grow its disk while running (${cmd.errorMessage.slice(GROW_UNSUPPORTED.length)})`);
  }
  await audit(auth, 'sandbox.resize', `${id} disk ${sbx.diskGb}g -> ${newDisk}g live (pending)`, c);
  return c.json({ ...base, applies_at: 'pending', message: 'the host has not finished the grow yet; it is sent again until it lands' }, 202);
}

/** One of the caller's org's snapshots (an operator: any org's), with its sandbox, deleted or not. */
async function loadOrgSnapshot(auth: AuthCtx, snapId: string) {
  const [r] = await db.select({ snap: snapshots, sbx: sandboxes }).from(snapshots)
    .innerJoin(sandboxes, eq(sandboxes.id, snapshots.sandboxId))
    .where(and(eq(snapshots.id, snapId), orgScope(auth, sandboxes))).limit(1);
  return r ?? null;
}

/**
 * Delete one snapshot: settle its storage bill and remove its row in one
 * transaction, then tell the host holding it to remove the dir. Shared by
 * DELETE /:id/snapshots/:snapId and DELETE /snapshots/:snapId.
 */
async function deleteSnapshotRow(c: any, auth: AuthCtx, sbx: typeof sandboxes.$inferSelect, snap: typeof snapshots.$inferSelect): Promise<Response> {
  const id = sbx.id;
  const snapId = snap.id;
  // A user snapshot is billed up to the moment it goes: its tail settles in
  // the transaction that removes the row, so there is no unbilled gap and no
  // row left for the sweep to find. That runs BEFORE the host is told to
  // remove the blob: a settle that cannot run (an enforcement lookup throws
  // rather than forgive the debit) leaves the row, the blob and the bill as
  // they were, and the caller retries. The other order removed the blob of a
  // snapshot the API still listed. A crash after the commit leaves only the
  // blob, reclaimed with the sandbox's snapshot dir when it is deleted.
  const { snapshotSettleCtx, settleSnapshotTx } = await import('../snapshotMetering');
  const { shipKeys } = await import('../billingSettlementShip');
  let keys: string[];
  // Whether THIS request's DELETE removed the row (RETURNING gave it back).
  // Two concurrent deletes both find the row above; only one removes it.
  let removed = false;
  try {
    const meterCtx = snap.kind === 'user' ? await snapshotSettleCtx([sbx.orgId]) : null;
    keys = await db.transaction(async (tx) => {
      const owed = meterCtx ? await settleSnapshotTx(tx, snapId, Date.now(), meterCtx) : [];
      const gone = await tx.delete(snapshots).where(eq(snapshots.id, snapId)).returning({ id: snapshots.id });
      removed = gone.length > 0;
      return owed;
    });
  } catch (e: any) {
    console.error(`[snapshots] delete ${snapId} not settled, nothing changed: ${e?.message ?? e}`);
    return err(c, 503, 'unavailable', 'the snapshot could not be settled right now; nothing was deleted, retry', { retryable: true });
  }
  // The host that holds it: recorded on the row (a sandbox that resumed on
  // another host left its snapshots behind), else the sandbox's own.
  const holder = snap.hostId ?? sbx.hostId;
  if (holder) {
    await enqueueHostCommand({
      hostId: holder,
      sandboxId: id,
      op: 'snapshot.delete',
      payload: { sandboxId: id, snapshotId: snapId },
    });
  }
  if (keys.length) await shipKeys(keys);
  // snapshot.removed, once, by the request whose DELETE removed the row. Not
  // for a snapshot of a deleted sandbox: DELETE /v1/sandboxes/:id announced
  // it already, with reason sandbox_deleted (snapshotWebhooks.ts).
  // A durable snapshot of a deleted sandbox announces its removal now: the
  // sandbox's delete did not (snapshotsDurable.ts).
  if (removed && (!sbx.deletedAt || snap.durable)) {
    import('../snapshotWebhooks').then(({ fireSnapshotRemoved }) =>
      fireSnapshotRemoved(sbx.orgId, snapId, id, 'deleted')).catch(() => {});
  }
  await audit(auth, 'snapshot.delete', snapId, c);
  return c.json({ id: snapId, deleted: true });
}

/** The snapshot a from-snapshot restores was deleted before its child was written. */
class SnapshotGoneError extends Error {}
/** Tests only: a step run just before a restore's child is written (a concurrent snapshot delete, in its window). */
export const restoreSnapshotHook: { beforeWrite: null | (() => Promise<void>) } = { beforeWrite: null };

/**
 * BURST RAM ON A DISK COPY. A clone, a fork or a create from a snapshot of a burst RAM sandbox (a guest of
 * burst_ram_mb above the ram_mb it asked for: limits.org_overrides[org].sandboxBurstRamMb) cold-boots the
 * snapshot's disk (host-agent restoreVM: a snapshot is disk-only), and a cold boot's kernel initialises all of its
 * RAM: a copy at 16 GiB of a 1 GiB ask restored in 616 ms where one at the ask took 330-345 (Prod 2026-12-17). The
 * burst is a restore of a capture taken at M (POST /v1/sandboxes, BURST RAM), never a cold boot, so the copy boots
 * at the RAM its source asked for, is booked on its host and counted in the org's pool at it, and has no
 * burst_ram_mb. Only an agent that advertises metadata.diskCloneRamV boots a disk copy at the command's ramMb
 * (host-agent restoreVM); on any other host the copy boots at the snapshot's RAM, booked and counted at it, as
 * before. A memory fork (forkFromStoppedMemory, forkFromRunningMemory) restores its source's memory image, whose
 * RAM is fixed: it keeps burst_ram_mb. `src` stands in for the source in every RAM sum of the copy; `payload`
 * goes on its sandbox.clone command.
 */
async function diskCopyRam<T extends { ramMb: number; burstRamMb: number | null }>(
  sbx: T, hostId: string,
): Promise<{ src: T; payload: { ramMb?: number } }> {
  // Only a burst RAM source asks the host anything: every other copy's path is what it was.
  if (!(sbx.burstRamMb != null && sbx.burstRamMb > sbx.ramMb)) return { src: sbx, payload: {} };
  const [h] = await db.select({ v: sqlExpr<unknown>`${hosts.metadata}->'diskCloneRamV'` }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  if (!hostBootsDiskCopyAtRam(h ? { diskCloneRamV: h.v } : null)) return { src: sbx, payload: {} };
  return { src: { ...sbx, burstRamMb: null }, payload: { ramMb: sbx.ramMb } };
}

/**
 * A new sandbox restored from `snapId`, a snapshot of `sbx` held on `hostId`:
 * the shared tail of POST /:id/clone and POST /from-snapshot
 * (snapshotsDurable.ts). Reserves capacity on that host, then writes the child
 * row, its sandbox.clone command and its billing anchor in one transaction.
 * The source may be deleted (a durable snapshot): nothing here reads it beyond
 * its row, and the host restores from the snapshot's own dir.
 */
async function restoreSnapshotAsNewSandbox(
  c: any, auth: AuthCtx, sbx: SandboxRow, snapId: string, hostId: string, meta: Record<string, unknown>,
  // ahead: the clone route's prefetch (spawnFewerRoundTrips): its template read, and the pipelined
  // insert, which only a clone onto the source's own host takes (from-snapshot re-checks the
  // snapshot inside its transaction, and may place on the snapshot's host).
  // ahead.pipelined: the same two-flight insert for a create from a durable snapshot (its org's
  // spawnFewerRoundTrips), onto the snapshot's host, with the snapshot held in the second flight.
  opts: { requireSnapshot?: boolean; ahead?: { template?: Promise<any> | null; pipelined?: boolean } | false | null;
    // The caller's [restore-timing] clock (POST /from-snapshot): marks `reserve`, `insert` (the template read and
    // the insert transaction) and `audit` (the clone's audit row, written while the host boots).
    timing?: PhaseClock } = {},
): Promise<{ ok: true; id: string } | { ok: false; res: Response }> {
  const newId = `sbx_${ulid()}`;
  // A `sandbox:<id>` key's clone is born a child of its scope root, as its
  // create would be — otherwise the key cannot read or delete what it just
  // made (confinedCopyParent). Null for every unconfined caller: no change.
  const cloneParent = confinedCopyParent(sbx, confinementRoots(auth));
  // A copy of a burst RAM source boots at the RAM the source asked for where its host can (diskCopyRam): `src`
  // is the source as every RAM sum of the copy counts it.
  const { src, payload: ramPayload } = await diskCopyRam(sbx, hostId);
  // Reserve capacity atomically BEFORE inserting the row — fail-closed so a
  // clone (or a fork loop) can't overcommit the source host into OOM.
  // At the copy's guest RAM (scheduler.ts guestRamMb of src).
  const ok = await reserveCapacity(hostId, {
    cpu: sbx.cpu,
    ramMb: guestRamMb(src),
    diskGb: sbx.diskGb,
    newPlacement: true,
  });
  opts.timing?.mark('reserve');
  if (!ok) return { ok: false, res: c.json({ error: 'host saturated — cannot place clone', code: 'capacity' }, 503) };
  const ahead = opts.ahead || null;
  const [tpl2] = await (ahead ? ahead.template! : copySourceTemplateRow(sbx.templateId));
  if (!tpl2) {
    await releaseCapacity(hostId, sbx.cpu, guestRamMb(src), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
    return { ok: false, res: c.json({ error: 'template missing' }, 500) };
  }
  // Re-roll the vsock cid if a concurrent same-host placement grabbed it
  // between allocation and write. The child row and host command are one
  // transaction per attempt: no billed orphan child can escape if the
  // enqueue fails.
  let newCid: number;
  await regionSupply();   // lockedPoolRecheck: warm before the lock
  // The child row, ONE definition for both insert transactions below.
  const cloneRow = (cid: number) => ({
    id: newId,
    // Operators may act across orgs. The child always belongs to its
    // source sandbox's org.
    orgId: sbx.orgId,
    createdBy: auth.userId ?? null,
    templateId: sbx.templateId,
    // The host that holds the snapshot: the source's own for a clone, the
    // snapshot's recorded host for a create from a durable snapshot.
    hostId,
    region: childRegion(sbx),
    state: 'resuming',
    lifecycleClaimedAt: sqlExpr`NOW()`,
    cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb,
    // Its guest's RAM above ram_mb (diskCopyRam): counted on its host and in the org's pool.
    burstRamMb: src.burstRamMb ?? null,
    vsockCid: cid,
    ...copiedLifecycle(sbx),
    ...(cloneParent ? { parentId: cloneParent } : {}),
    metadata: { ...meta, ...inheritedNetworkMetadata(sbx) } as Record<string, unknown>,
  });
  const clonePayload = (cid: number) => ({ sourceSandboxId: sbx.id, sandboxId: newId, snapshotId: snapId, vsockCid: cid,
    kernelPath: tpl2.kernelPath, rootfsPath: tpl2.rootfsPath, ...ramPayload });
  // The clone's command notes its id onto this as it is built (bootOrgHint.ts, hosts.complete_pipelined_clone):
  // the host's running report of this cold boot may then commit in one round trip instead of four, as a create's
  // does. Only for an org with the setting; a refusal below leaves an entry no completion ever takes (it ages out).
  if (completePipelinedCloneEnabled(sbx.orgId)) noteBoot(newId, sbx.orgId);
  try {
    // spawnFewerRoundTrips: the same transaction in two flights (copyInsertPipelined), for a clone
    // onto the source's own host only.
    if (restoreSnapshotHook.beforeWrite) await restoreSnapshotHook.beforeWrite();
    if (ahead && hostId === sbx.hostId && !opts.requireSnapshot) newCid = await copyInsertPipelined(src, cloneRow, clonePayload);
    else if (ahead && ahead.pipelined) newCid = await copyInsertPipelined(src, cloneRow, clonePayload, { hostId, snapshotId: opts.requireSnapshot ? snapId : null });
    else newCid = await writeWithVsockCid(hostId, (cid) => db.transaction(async (tx) => {
      await lockedPoolRecheck(tx, src);
      // from-snapshot: the snapshot must still be there when the child is
      // written (FOR SHARE holds off a concurrent delete until the commit).
      if (opts.requireSnapshot) {
        const [still] = await tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.id, snapId)).limit(1).for('share');
        if (!still) throw new SnapshotGoneError();
      }
      await tx.insert(sandboxes).values(cloneRow(cid));
      await enqueueHostCommand({
        hostId,
        sandboxId: newId,
        op: 'sandbox.clone',
        payload: clonePayload(cid),
      }, tx);
      // The billing anchor, in the SAME transaction as the child row — the
      // pattern POST /v1/sandboxes was already moved to. After the commit it
      // was a window: the sampler INNER JOINs this table, so a crash or a DB
      // blip between the commit and the call minted a RUNNING clone billing $0
      // until the reconciler's repair sweep adopted it at now(), forfeiting
      // everything it had run. The error was swallowed by a .catch, so nothing
      // even said so.
      await ensureWatermark(newId, new Date(), tx);
    }));
  } catch (error: any) {
    await releaseCapacity(hostId, sbx.cpu, guestRamMb(src), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
    if (error instanceof PoolRefusedError) return { ok: false, res: c.json(poolExceededBody(error.refusal), 429) };
    if (error instanceof SnapshotGoneError) return { ok: false, res: err(c, 404, 'snapshot_not_found', 'snapshot not found') };
    return { ok: false, res: c.json({ error: 'could not admit clone', detail: String(error?.message ?? error).slice(0, 200) }, 500) };
  }
  opts.timing?.mark('insert');
  wakeHost(hostId);
  await audit(auth, 'sandbox.clone', newId, c);
  opts.timing?.mark('audit');
  // Clone and fork used to write NO billing anchor: no sandbox.create row and
  // no watermark, so the sampler fell back to created_at for them and the
  // "emitCreate always writes a row" comment in billing.ts was false for two
  // production paths.
  fireForget('emitCreate', emitCreate(sbx.orgId, newId, auth.userId ?? null, sbx.cpu, sbx.ramMb, sbx.diskGb));
  return { ok: true, id: newId };
}

/**
 * A copy of a sandbox with GPUs, refused before anything else is asked (credit, spawn budget, pool) or done. A copy
 * of its memory: never. A copy of its root volume is a create that cold-boots and takes GPUs of its own, so it needs
 * the org's GPU access and room in its GPU limit, and before the volumes are saved and forked for it. Null for every other sandbox, unread.
 */
async function gpuCopyRefusal(c: any, auth: AuthCtx, sbx: SandboxRow, what: 'A clone' | 'A fork'): Promise<Response | null> {
  if (!((sbx.gpus ?? 0) > 0)) return null;
  const memory = what === 'A fork' && ((await c.req.json().catch(() => null)) as { memory?: unknown } | null)?.memory === true;
  if (memory || !await (await import('../vol/rootVolume')).isRootSandbox(sbx.id)) {
    return c.json(gpuUnsupported(sbx, memory ? 'A fork of its memory' : what,
      `Create a new sandbox with gpus instead${memory ? '' : '; one with a root_volume can be copied'}.`), 409);
  }
  const noAccess = await gpuAccessRefusal(sbx, auth.role === 'admin');
  if (noAccess) return c.json(noAccess, 403);
  // The create it becomes is held to the GPU limit for good; this spares the save and the fork.
  const over = await orgGpuViolation(db, sbx.orgId, sbx.gpus);
  return over && c.json(poolExceededBody(over), 429);
}

/**
 * Clone or fork of a sandbox whose root disk is a volume: no memory image is
 * involved. A running source commits its root disk first, the head is forked
 * (metadata only, blocks shared) and a new sandbox boots the fork, which it
 * owns. Created through the create route itself, so every admission rule of a
 * create applies.
 */
async function forkRootVolumeSandbox(c: any, auth: AuthCtx, sbx: SandboxRow, via: 'clone' | 'fork', opts: RootForkOpts = {}) {
  const rootVol = await import('../vol/rootVolume');
  const m = await rootVol.sandboxRootMount(sbx.id);
  if (!m) return err(c, 409, 'conflict', 'sandbox has no root volume');
  // A copy of the source's exclusive mounts (the work volume) is made when
  // the source's mounts are carried; an explicit `volumes` replaces them.
  const exclusives = opts.volumes === undefined
    ? (await sandboxMounts(sbx.id)).filter((x) => x.exclusive && x.mount_path !== '/')
    : [];
  if (sbx.state === 'running' && sbx.hostId && m.state === 'mounted') {
    // Root disk and work volume are saved together, so the copy has both as
    // they are now.
    const hostId = sbx.hostId;
    const toSave = [m.id, ...exclusives.filter((x) => x.state === 'mounted').map((x) => x.id)];
    const cmdIds = await Promise.all(toSave.map((mountId) => enqueueHostCommand({ hostId, sandboxId: sbx.id, op: 'volume.commit', payload: { sandboxId: sbx.id, mountId, reason: 'api' } })));
    wakeHost(hostId);
    const cmds = await Promise.all(cmdIds.map((cmdId) => waitForCommand(cmdId, 120_000)));
    const bad = cmds.findIndex((cmd) => !cmd || cmd.status !== 'done');
    if (bad >= 0) {
      const what = bad === 0 ? 'root disk' : `volume at ${exclusives.find((x) => x.id === toSave[bad])?.mount_path ?? toSave[bad]}`;
      return err(c, 503, 'commit_failed', `the source sandbox's ${what} could not be saved before the ${via}; retry`, { retryable: true, command_id: cmdIds[bad] });
    }
  } else if (!['stopped', 'archived', 'failed-start', 'running'].includes(sbx.state)) {
    return err(c, 409, 'sandbox_busy', `the sandbox is ${sbx.state}; ${via} it once it is running or stopped`, { state: sbx.state });
  }
  const author = auth.apiKeyId ? { kind: 'api_key' as const, id: auth.apiKeyId, userId: auth.userId ?? null } : { kind: 'user' as const, id: auth.userId ?? null, userId: auth.userId ?? null };
  let fork;
  let exclusiveForks: Array<{ mountPath: string; volume: { id: string } }> = [];
  try {
    fork = await rootVol.forkRootVolume(sbx.id, author);
    if (exclusives.length) exclusiveForks = await rootVol.forkExclusiveMounts(sbx.id, author);
  } catch (e: any) {
    if (e instanceof VolConflict) return err(c, e.status, e.code, e.message, e.extra);
    throw e;
  }
  // The copy is the same box: it mounts what the source mounts and carries its
  // metadata and lifecycle. All of it goes through the create below, so its
  // scope and single-writer rules grade them as if the caller had asked for them.
  const carried = opts.volumes === undefined ? await carriedMounts(sbx.id) : null;
  const body: Record<string, unknown> = {
    template: sbx.templateId, cpu: sbx.cpu, ram_mb: sbx.ramMb, disk_gb: sbx.diskGb,
    ...(sbx.gpus ? { gpus: sbx.gpus, gpu_type: sbx.gpuType ?? undefined } : {}),
    ...copiedLifecycleBody(sbx),
    root_volume: { volume: fork.id, delete_with_sandbox: true },
    metadata: { ...carriedMetadata(sbx.metadata), ...(opts.metadata ?? {}), [via === 'clone' ? 'clonedFrom' : 'forkedFrom']: sbx.id },
  };
  for (const f of exclusiveForks) {
    if (carried) carried[f.mountPath] = { volume: f.volume.id, exclusive: true, delete_with_sandbox: true };
  }
  if (carried && Object.keys(carried).length) body.volumes = carried;
  else if (opts.volumes !== undefined) body.volumes = opts.volumes;
  // A scratch disk of the same size, copied from the source's when the copy
  // lands on its host (preferred; scratchDisk.ts), empty anywhere else.
  // Rebuildable by definition, so a copy elsewhere starting empty is correct.
  const srcScratch = await scratchDiskFor(sbx as any);
  if (srcScratch && scratchDiskEnabled(sbx.orgId)) {
    body.scratch_gb = srcScratch.size_gb;
    if (srcScratch.state !== 'evicted') body.scratch_from = sbx.id;
  }
  if (opts.name !== undefined) body.name = opts.name;
  if (sbx.region) body.region = sbx.region;
  // The same parent a memory fork/clone gets (confinedCopyParent). Left to the
  // create below, a `sandbox:<id>` key's copy went under its FIRST scope root,
  // which for a key scoped to two sandboxes is not the one it was copied from.
  // Unconfined callers send no parent, as before.
  const copyParent = confinedCopyParent(sbx, confinementRoots(auth));
  if (copyParent) body.parent_id = copyParent;
  // Same host-pool request as the source, so a fork of a pooled box is placed
  // like the box was, while the org may still use that pool. A pool whose grant is
  // gone (or an org default since removed, orgDefaultPool) is not re-asked for: the
  // copy is then a create that names no pool (403 pool_not_enabled otherwise, for a
  // pool the caller never named).
  Object.assign(body, inheritedPoolFrom(cfgJson<unknown>(K.ORG_OVERRIDES), sbx));
  const qs = c.req.query('wait_for_state') ? `?wait_for_state=${encodeURIComponent(c.req.query('wait_for_state'))}` : '';
  // The source's network policy rides in the context, as the root-volume grant
  // does: the create applies it to the TAP before the copy boots, so a copy of
  // a deny-all box never has a route out.
  const res = await asCaller(auth, fork.id, exclusiveForks.map((f) => f.volume.id), copiedNetworkPolicy(sbx)).request(`/v1/sandboxes${qs}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (res.status >= 300) {
    // The fork belongs to no sandbox: the root-volume reaper removes it.
    if (carried && out.code === 'insufficient_scope' && body.volumes) {
      // Not a silent drop: say which mounts made the copy need the scope.
      // The copies of the source's exclusive mounts need no scope (volumeGrants).
      const paths = Object.keys(carried).filter((p) => !exclusiveForks.some((f) => f.mountPath === p));
      return c.json({
        ...out,
        error: `the source sandbox mounts volumes at ${paths.join(', ')}; a ${via} mounts them too, which needs the ${String(out.required ?? 'volumes:write')} scope. Pass "volumes": {} to ${via} without them`,
        mounts: paths,
      }, res.status);
    }
    // The fork exists whatever the create answered (the reaper removes it): sent again, this copy
    // would fork the root disk again, so a refusal the SDKs would otherwise re-send says not to
    // (a 503 `capacity`, or the create's own `retryable: true` for a database failure before its COMMIT).
    if (res.status === 429 || res.status >= 500) return c.json({ ...out, retryable: false }, res.status);
    return c.json(out, res.status);
  }
  await audit(auth, via === 'clone' ? 'sandbox.clone' : 'sandbox.fork', String(out.id ?? ''), c);
  return c.json({
    ...out, [via === 'clone' ? 'cloned_from' : 'forked_from']: sbx.id, root_volume_id: fork.id,
    ...(exclusiveForks.length ? { exclusive_volume_ids: Object.fromEntries(exclusiveForks.map((f) => [f.mountPath, f.volume.id])) } : {}),
  }, 201);
}

/** This router behind the given caller's auth, for a request made on its behalf.
 *  `rootVolumeGrant` names the one existing volume that request may boot as a
 *  root disk without volumes:write: the fork a fork/clone just made. It rides
 *  in the context, which no HTTP client can set. So does `inheritedNetwork`,
 *  the copy's network policy, which a create applies when its body sets none. */
function asCaller(auth: AuthCtx, rootVolumeGrant?: string, volumeGrants?: string[], inheritedNetwork?: NetworkPolicy) {
  const app = new Hono<{ Variables: SandboxRouteVars }>();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    c.set('onBehalf', true);
    if (rootVolumeGrant) c.set('rootVolumeGrant', rootVolumeGrant);
    if (volumeGrants?.length) c.set('volumeGrants', volumeGrants);
    if (inheritedNetwork) c.set('inheritedNetwork', inheritedNetwork);
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
}

// Shared expose logic. Called both from POST /v1/sandboxes (when caller
// passes `expose: [...]`) and POST /v1/sandboxes/:id/expose. Keeps the
// HMAC-token / generation / metadata.exposures contract identical across
// both paths so SDKs can swap freely.
type ExposeReq = z.input<typeof exposeReqSchema>;
type ExposedPort = {
  port: number; url: string; token?: string; public: boolean; protocol: 'http' | 'tcp';
  /** tcp only: connect to `host:public_port`. */
  host?: string; public_port?: number; proxy_protocol?: boolean;
  /** tcp + direct only: the same port on the sandbox's own host, one hop and no
   *  control plane in the path. It follows the host: re-read it after a move. */
  direct?: boolean; direct_host?: string; direct_url?: string;
  /** http, private: the same URL on the sandbox's own host (direct routing, directUrl.ts), when its
   *  org holds the grant and the host serves it. */
  url_direct?: string;
};
/**
 * What exposePorts' unlocked fast path reads: metadata.exposures and
 * metadata.revoked_generations (NULL when the key or the metadata is absent,
 * which the path reads exactly as it read an absent key), exposed_ports and
 * region. Exported for the test that pins the projection.
 */
export const EXPOSE_FAST_COLUMNS = {
  exposures: sqlExpr<Record<string, any> | null>`${sandboxes.metadata} -> 'exposures'`.mapWith(sandboxes.metadata),
  revokedGenerations: sqlExpr<Record<string, any> | null>`${sandboxes.metadata} -> 'revoked_generations'`.mapWith(sandboxes.metadata),
  exposedPorts: sandboxes.exposedPorts,
  region: sandboxes.region,
};

// Read, mint and write are ONE unit, under a row lock taken at the top.
//
// This used to accept `metadata` / `exposedPorts` as parameters — the caller's
// snapshot from an earlier SELECT — merge into them in memory, then blind-write
// both columns back. Two concurrent exposes both read before either wrote, so
// the second silently erased the first: both calls returned 200 with a signed
// URL, only one port survived, and the loser's URL 404'd `port-not-exposed`.
// Because `metadata` was overwritten wholesale it also reverted keys no expose
// has any business touching — `network` (an applied egress lockdown) and
// `revoked_generations` (which resurrects a revoked port AND re-validates every
// leaked token minted before the revoke).
//
// Why the lock rather than the atomic `||` merge the DELETE handler below uses:
// `generation` is derived from the row and then baked into the signed token, so
// a SQL-side merge alone would fix the write while still minting against a
// stale generation — handing the caller a URL the edge rejects as `bad-token`.
// Reading, minting and writing have to sit inside the same critical section.
//
// The section holds no network I/O — one SELECT plus WebCrypto — so a plain row
// lock is cheaper here than the advisory lock the policy path needs
// (`lockSandboxPolicy`, which spans a ~15s host round trip). `audit()` stays
// outside, at the call sites.
// `unchanged`: every port was already exposed exactly as asked and nothing was
// written (the fast path below). The expose route audits only a real change.
// How one sandbox's preview URLs are spelled. Shared by exposePorts and
// mintExposedPortUrl so a URL minted either way is the same URL.
function previewUrlParts(sbxId: string) {
  const sbxDomain = (process.env.PT_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
  const publicPort = parseInt(process.env.PT_SBX_PUBLIC_PORT ?? '443');
  const isStdPort = publicPort === 443 || publicPort === 80;
  const portSuffix = isStdPort ? '' : `:${publicPort}`;
  // Browsers treat *.localhost as loopback and nothing terminates TLS there.
  const loopback = sbxDomain === 'localhost' || sbxDomain.endsWith('.localhost');
  const scheme = publicPort === 80 || loopback ? 'http' : 'https';
  const shortId = sbxId.replace(/^sbx_/, '').toLowerCase();
  // Region label (`<port>-<shortid>.<region>.<domain>`) only on a regional
  // control plane: see previewRegionLabel for when and why.
  const regionLabelOf = (region: string | null | undefined): string => previewRegionLabel(region);
  const hostFor = (port: number, regionLabel: string): string =>
    previewHostname(port, shortId, regionLabel, sbxDomain, process.env.PUBLIC_HOST_IP ?? '127.0.0.1');
  const httpBaseUrl = (host: string): string => sbxDomain ? `${scheme}://${host}${portSuffix}/` : `http://${host}${portSuffix}/`;
  return { regionLabelOf, hostFor, httpBaseUrl };
}

/**
 * A fresh private URL for a port that is ALREADY exposed privately, whatever
 * state the sandbox is in. POST /:id/expose wants a running box because it may
 * create the exposure; this only signs a token against the exposure's current
 * generation, so a client can be handed a URL for a stopped sandbox and wake it
 * by connecting (the edge's token check runs before its wake). Null when the
 * port is not privately exposed, or a revoke has passed its generation.
 */
export async function mintExposedPortUrl(
  sbxId: string, port: number, ttlSeconds: number,
): Promise<{ url: string; expiresAt: Date } | null> {
  const [cur] = await db.select(EXPOSE_FAST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
  return mintFromExposure(sbxId, port, ttlSeconds, cur);
}

/** The exposure columns (EXPOSE_FAST_COLUMNS) of one sandbox, as read. */
export type ExposureRow = { exposures: Record<string, any> | null; revokedGenerations: Record<string, any> | null; exposedPorts: number[] | null; region: string | null };

/**
 * mintExposedPortUrl from a row the caller already read (EXPOSE_FAST_COLUMNS, inside the transaction
 * that wrote the exposure: browsers/warmPool.ts claimPooled with a fast claim): the same checks, the
 * same token. Null when the port is not exposed privately at an unrevoked generation.
 */
export async function mintFromExposure(
  sbxId: string, port: number, ttlSeconds: number, cur: ExposureRow | undefined,
): Promise<{ url: string; expiresAt: Date } | null> {
  const e = cur?.exposures?.[String(port)] as { public?: unknown; protocol?: unknown; generation?: unknown } | undefined;
  if (!cur || !(cur.exposedPorts ?? []).includes(port) || !e || typeof e !== 'object') return null;
  if (e.public !== false || e.protocol === 'tcp' || typeof e.generation !== 'number' || !Number.isInteger(e.generation)) return null;
  if (e.generation < Number(cur.revokedGenerations?.[String(port)] ?? 0)) return null;
  const { regionLabelOf, hostFor, httpBaseUrl } = previewUrlParts(sbxId);
  const expiresAt = new Date((Math.floor(Date.now() / 1000) + ttlSeconds) * 1000);
  const token = await mintHmacToken(sbxId, port, ttlSeconds, e.generation);
  return { url: `${httpBaseUrl(hostFor(port, regionLabelOf(cur.region)))}?t=${token}`, expiresAt };
}

// The pieces of exposePorts' write that a create's own INSERT shares (createExposures), so the
// two cannot drift: a port's next generation, the cap, an http port's record and its answer.
/** A port's next generation: its current one, never below its last revoke. */
function nextExposureGeneration(meta: any, port: number): number {
  const prev = meta.exposures[String(port)] ?? {};
  const revokedGen = meta.revoked_generations?.[String(port)] ?? 0;
  return Math.max(prev.generation ?? 0, revokedGen);
}
/** Whether exposing `reqs` takes the sandbox past EXPOSURES_PER_SANDBOX. */
function overExposureCap(exposures: Record<string, unknown>, reqs: ExposeReq[]): boolean {
  const adding = new Set(reqs.map((r) => String(r.port)).filter((p) => !(p in exposures)));
  return adding.size > 0 && Object.keys(exposures).length + adding.size > EXPOSURES_PER_SANDBOX;
}
/** An http port's metadata.exposures record: exactly what the unchanged fast path reads as its own. */
function httpExposureRecord(req: ExposeReq, generation: number) {
  const isPublic = req.public ?? false;
  return { public: isPublic, has_token: !isPublic, generation };
}
/** An http port's answer: its URL on `host`, with a token for a private one. */
async function httpExposedPort(sbxId: string, req: ExposeReq, generation: number, host: string, httpBaseUrl: (host: string) => string): Promise<ExposedPort> {
  const isPublic = req.public ?? false;
  let url = httpBaseUrl(host);
  let token: string | undefined;
  if (!isPublic) {
    token = await mintHmacToken(sbxId, req.port, req.ttl_seconds ?? 86400, generation);
    url = `${url}?t=${token}`;
  }
  return { port: req.port, url, token, public: isPublic, protocol: 'http' };
}

/**
 * A create's http exposures, written by its own INSERT instead of by exposePorts after the host's
 * running report: that was a read, then a locked read, an UPDATE and a COMMIT, 4 sequential round
 * trips between the report and the answer of every create that exposes a port (every browser create:
 * its CDP port). exposePorts' locked write applied to the row being inserted (`metadata` is that row's,
 * a caller's own exposures and revoked generations included), so the row is the one exposePorts
 * would leave. Null (exposePorts after the report, as before) for any tcp port, which takes a lock all
 * of a region's tcp exposes share, and for a list over EXPOSURES_PER_SANDBOX, which is refused there.
 * `generations` is each request's, in order, for createdExposures.
 *
 * One difference from exposing after the report: a waited create that does not end running (its wait
 * ran out, 202, or the box failed to start) keeps the exposures it asked for, and answers no URL. Before,
 * it exposed nothing. A private port still takes a token only the API mints (POST /:id/expose, which then
 * writes nothing), and the edge never wakes a failed box.
 */
type CreateExposures = { metadata: Record<string, unknown>; exposedPorts: number[]; generations: number[] };
function createExposures(metadata: Record<string, unknown>, reqs: ExposeReq[]): CreateExposures | null {
  if (!reqs.length || reqs.some((r) => r.protocol === 'tcp')) return null;
  const meta: any = { ...metadata };
  meta.exposures = { ...(meta.exposures ?? {}) };
  if (overExposureCap(meta.exposures, reqs)) return null;
  const ports = new Set<number>();
  const generations: number[] = [];
  for (const req of reqs) {
    ports.add(req.port);
    const generation = nextExposureGeneration(meta, req.port);
    meta.exposures[String(req.port)] = httpExposureRecord(req, generation);
    generations.push(generation);
  }
  return { metadata: meta, exposedPorts: Array.from(ports), generations };
}

/**
 * The answer's `exposed` for exposures createExposures wrote, once the box runs: what exposePorts
 * answers for them, from the row's region as the create's transaction read it, with no database
 * read. The tokens are minted now, so a URL's ttl_seconds counts from the answer, as before.
 */
async function createdExposures(sbxId: string, reqs: ExposeReq[], generations: number[], region: string | null): Promise<ExposedPort[]> {
  const { regionLabelOf, hostFor, httpBaseUrl } = previewUrlParts(sbxId);
  const regionLabel = regionLabelOf(region);
  const out: ExposedPort[] = [];
  for (const [i, req] of reqs.entries()) out.push(await httpExposedPort(sbxId, req, generations[i]!, hostFor(req.port, regionLabel), httpBaseUrl));
  // As exposePorts after its write. The row was born with these exposures, so any route read of it has
  // them; this only keeps the step exposePorts took.
  forgetRoute(sbxId);
  return out;
}

async function exposePorts(
  sbxId: string,
  reqs: ExposeReq[],
): Promise<{ ports: ExposedPort[]; unchanged: boolean }> {
  if (reqs.length === 0) return { ports: [], unchanged: true };
  const { regionLabelOf, hostFor, httpBaseUrl } = previewUrlParts(sbxId);

  // FAST PATH: a re-expose that changes nothing. Prod 2026-10-16: 12,270
  // exposes an hour on 260 sandboxes, the SAME port every ~5 s (median gap),
  // each one a locked read, an UPDATE writing back identical values, and an
  // awaited audit insert: ~24k database writes an hour that change nothing, on
  // a database reading at ~17 ms per random block (p50 106 ms per call).
  //
  // An HTTP port already exposed with the same public/token shape and a
  // generation no revoke has passed needs no write at all: the token is a
  // stateless HMAC, so mint it and answer from a plain read. Anything else (a
  // new port, a flipped public flag, a revoked generation, any tcp, a legacy
  // exposure record) takes the locked path below, unchanged.
  //
  // No lock here on purpose. The only writer that can race this read is a
  // revoke, and the worst it can do is make the token minted below carry the
  // pre-revoke generation, which the edge already refuses: the same outcome as
  // a token minted a moment before the revoke.
  if (!reqs.some((r) => r.protocol === 'tcp')) {
    // Only the two metadata keys this path reads (EXPOSE_FAST_COLUMNS), not
    // the whole object: ~0.9 KB a call on prod 2026-11-05, ~0.13 KB of it these.
    const [cur] = await db.select(EXPOSE_FAST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    const m: any = cur ? { exposures: cur.exposures, revoked_generations: cur.revokedGenerations } : {};
    const have = new Set<number>(cur?.exposedPorts ?? []);
    const unchanged = !!cur && reqs.every((req) => {
      const prev = m.exposures?.[String(req.port)];
      if (!have.has(req.port) || !prev || typeof prev !== 'object') return false;
      // Exactly the record the locked path writes, so skipping its write is a no-op.
      if (Object.keys(prev).sort().join(',') !== 'generation,has_token,public') return false;
      const isPublic = req.public ?? false;
      const revokedGen = m.revoked_generations?.[String(req.port)] ?? 0;
      return prev.public === isPublic && prev.has_token === !isPublic
        && Number.isInteger(prev.generation) && prev.generation >= revokedGen;
    });
    if (unchanged) {
      const regionLabel = regionLabelOf(cur!.region);
      const out: ExposedPort[] = [];
      for (const req of reqs) {
        const isPublic = req.public ?? false;
        let url = httpBaseUrl(hostFor(req.port, regionLabel));
        let token: string | undefined;
        if (!isPublic) {
          token = await mintHmacToken(sbxId, req.port, req.ttl_seconds ?? 86400, m.exposures[String(req.port)].generation);
          url = `${url}?t=${token}`;
        }
        out.push({ port: req.port, url, token, public: isPublic, protocol: 'http' });
      }
      return { ports: out, unchanged: true };
    }
  }

  const written = await db.transaction(async (tx) => {
    // FOR NO KEY UPDATE: serialises concurrent exposes (and the revoke below)
    // on this row. Re-read inside the lock — the caller's snapshot is never
    // trusted.
    //
    // Deliberately NOT `FOR UPDATE`, which is a strictly stronger lock than
    // this path needs and than the blind UPDATE it replaced. `FOR UPDATE`
    // conflicts with `FOR KEY SHARE`, which Postgres takes on the parent row
    // for every FK reference — and four tables reference sandboxes.id
    // (snapshots, sandboxes.parent_id, volumes.attached_to,
    // sandbox_replicas). Using it coupled exposes to snapshot/clone/fork/
    // volume-attach traffic in BOTH directions: measured on dev, a snapshot
    // INSERT against a sandbox under 8-way expose load went from p95 1.2 ms to
    // 51 ms, and an expose blocked behind a create transaction that holds
    // KEY SHARE on the parent for its whole body.
    //
    // `FOR NO KEY UPDATE` still self-conflicts and still conflicts with a plain
    // UPDATE, so the serialisation this fix depends on is identical — it just
    // stops blocking readers that only need the key to stay put. It is also
    // exactly the lock the previous blind UPDATE took implicitly, so this
    // restores main's concurrency behaviour against everything except another
    // writer of the same row.
    // `region` is read here too rather than passed in, so the datacenter the
    // URL is labelled with comes from the same consistent snapshot as the
    // exposures being written (a sandbox can be migrated between regions).
    const [row] = await tx.select({
      metadata: sandboxes.metadata,
      exposedPorts: sandboxes.exposedPorts,
      region: sandboxes.region,
      orgId: sandboxes.orgId,
    }).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1).for('no key update');
    const regionLabel = regionLabelOf(row?.region);
    const meta: any = { ...(row?.metadata ?? {}) };
    meta.exposures = { ...(meta.exposures ?? {}) };
    const ports = new Set<number>(row?.exposedPorts ?? []);
    const out: ExposedPort[] = [];
    // One allocator lock per transaction, taken only when a tcp port is asked
    // for: two concurrent tcp exposes on different sandboxes must not pick the
    // same free public port.
    let alloc: { used: Set<number>; perOrg: Map<string, number> } | null = null;
    // The host a direct exposure is reachable on, read once and only when asked.
    let hostIp: string | null | undefined;
    const directHost = async () => {
      if (hostIp !== undefined) return hostIp;
      const [h] = await tx.execute(sqlExpr`SELECT h.public_ip AS public_ip FROM sandboxes s JOIN hosts h ON h.id = s.host_id WHERE s.id = ${sbxId}`) as unknown as Array<{ public_ip: string | null }>;
      return (hostIp = h?.public_ip ?? null);
    };
    if (overExposureCap(meta.exposures, reqs)) {
      throw new ExposureLimit(`a sandbox can hold at most ${EXPOSURES_PER_SANDBOX} exposed ports`);
    }
    for (const req of reqs) {
      ports.add(req.port);
      const prev = meta.exposures[String(req.port)] ?? {};
      const generation = nextExposureGeneration(meta, req.port);
      const host = hostFor(req.port, regionLabel);
      if (req.protocol === 'tcp') {
        // Re-exposing keeps the address: a game server's players keep theirs.
        let publicPort: number | undefined = prev.protocol === 'tcp' ? prev.public_port : undefined;
        if (!publicPort) {
          const mine = Object.values(meta.exposures as Record<string, { protocol?: string }>).filter((e) => e?.protocol === 'tcp').length;
          if (mine >= TCP_EXPOSURES_PER_SANDBOX) throw new TcpExposureLimit(`a sandbox can hold at most ${TCP_EXPOSURES_PER_SANDBOX} tcp exposures`);
          if (!alloc) {
            await tx.execute(sqlExpr`SELECT pg_advisory_xact_lock(hashtext('pt_tcp_public_ports'))`);
            alloc = await tcpAllocationState(tx);
          }
          const orgId = row?.orgId ?? '';
          const perOrg = tcpExposuresPerOrg();
          if ((alloc.perOrg.get(orgId) ?? 0) >= perOrg) throw new TcpExposureLimit(`an organization can hold at most ${perOrg} tcp exposures in a region`);
          publicPort = pickTcpPublicPort(tcpPublicPortRange(), alloc.used) ?? undefined;
          if (!publicPort) throw new TcpPortsExhausted();
          alloc.used.add(publicPort);
          alloc.perOrg.set(orgId, (alloc.perOrg.get(orgId) ?? 0) + 1);
        }
        const proxyProtocol = req.proxy_protocol ?? (prev.protocol === 'tcp' ? prev.proxy_protocol === true : false);
        const direct = req.direct ?? (prev.protocol === 'tcp' ? prev.direct === true : false);
        meta.exposures[String(req.port)] = {
          public: true, has_token: false, generation, protocol: 'tcp', public_port: publicPort,
          ...(proxyProtocol ? { proxy_protocol: true } : {}),
          ...(direct ? { direct: true } : {}),
        };
        // An unplaced sandbox has no host yet: the direct address appears on the
        // next expose (or GET) once it runs somewhere.
        const dHost = direct ? await directHost() : null;
        out.push({
          port: req.port, url: `tcp://${host}:${publicPort}`, public: true, protocol: 'tcp', host, public_port: publicPort,
          ...(proxyProtocol ? { proxy_protocol: true } : {}),
          ...(direct ? { direct: true } : {}),
          ...(dHost ? { direct_host: dHost, direct_url: `tcp://${dHost}:${publicPort}` } : {}),
        });
        continue;
      }
      const exposedPort = await httpExposedPort(sbxId, req, generation, host, httpBaseUrl);
      meta.exposures[String(req.port)] = httpExposureRecord(req, generation);
      out.push(exposedPort);
    }
    // One UPDATE covers exposedPorts + metadata for all requested ports.
    await tx.update(sandboxes).set({
      exposedPorts: Array.from(ports),
      metadata: meta,
    }).where(eq(sandboxes.id, sbxId));
    return out;
  });
  // Committed: a new port or a public/private flip is what the preview proxy serves from now on.
  forgetRoute(sbxId);
  return { ports: written, unchanged: false };
}

// Server-side wait for `POST /v1/sandboxes?wait_for_state=running` (and
// /start, /stop, /archive could opt in too). Holds the HTTP response until
// the row reaches `target`, a terminal-failure state, or `wait_timeout_ms`
// elapses (capped at 60s). Local DB reads are ~1ms so a 50ms tick is fine
// and removes the cross-Atlantic poll loop from every caller.
const TERMINAL_FAIL_STATES = new Set(['failed-start', 'deleted', 'lost']);
// How long /resume holds for an in-flight pause/stop to settle before giving up
// with a typed in_progress 409. Under the server's 60 s wait cap.
const RESUME_SETTLE_WAIT_MS = 45_000;
// A /resume that has to move the box waits this long for a stop-snapshot upload
// that is plausibly in flight (the source can upload, and the stop is younger
// than RESUME_SNAPSHOT_UPLOAD_RECENT_MS) before refusing with
// relocation_snapshot_pending. An upload takes ~30 s for a small box and minutes
// for a large one, so a short wait covers the common case and Retry-After the rest.
const RESUME_SNAPSHOT_WAIT_MS = 15_000;
const RESUME_SNAPSHOT_UPLOAD_RECENT_MS = 10 * 60_000;
const RESUME_SNAPSHOT_RETRY_AFTER_S = 10;
// bodyWait: `{"wait": true}` in the create body — SDK/callers used it expecting
// a blocking create, but only `?wait_for_state=` was honored, so they silently
// got `provisioning` back and had to poll anyway. Body wait == wait for running.
// `since`: when the caller's own write of `currentState` BEGAN (Date.now()).
// With it, the first read is skipped unless the sandbox has been notified
// since then — the caller just wrote that state, so nothing this process
// knows of can have moved it. Without it the loop reads first, as before.
// `paused` is not a stored state: /pause is an alias for /stop and settles as
// `stopped`. Waiting for `paused` therefore means waiting for `stopped` —
// otherwise a `wait_for_state=paused` caller holds until the timeout.
function normalizeWaitTarget(target: string | undefined): string | undefined {
  return target === 'paused' ? 'stopped' : target;
}

/** The state maybeWait waits for on this request, if any. */
function waitTargetOf(c: any, bodyWait?: boolean): string | undefined {
  return normalizeWaitTarget(c.req.query('wait_for_state') ?? (bodyWait ? 'running' : undefined));
}

async function maybeWait(c: any, sbxId: string, currentState: string, bodyWait?: boolean, opts: WaitOpts = {}): Promise<string> {
  const target = waitTargetOf(c, bodyWait);
  if (!target || target === currentState || TERMINAL_FAIL_STATES.has(currentState)) return currentState;
  const timeoutMs = Math.min(Number.parseInt(c.req.query('wait_timeout_ms') ?? '30000') || 30000, 60000, opts.maxMs ?? 60000);
  return waitForSandboxTarget(sbxId, currentState, target, timeoutMs, opts);
}

// The restore fields of this request's start once the box is running (startRestore.ts):
// what the host restored, memory or disk only. Absent when the box is not running
// yet, or when its host agent does not report it.
async function startRestoreFields(id: string, state: string, since: number, seen?: WaitSeen) {
  if (state !== 'running') return {};
  // The record the completion committed with this state, handed over on its event.
  if (seen?.state === state && 'lastStart' in seen) return restoreFieldsFromRecord(seen.lastStart, since);
  const [r] = await db.select({ record: sqlExpr<unknown>`${sandboxes.metadata} -> ${LAST_START_KEY}` }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
  return restoreFieldsFromRecord(r?.record, since);
}

// The end of a hot pause's window (hotPause.ts), ISO, or null when the box is not
// hot-paused: its host ran an ordinary stop, or ended the pause already.
async function hotPauseUntilOf(id: string): Promise<string | null> {
  const [r] = await db.select({ until: sandboxes.hotPausedUntil }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
  return r?.until ? new Date(r.until).toISOString() : null;
}

// memory_saved of this request's stop once the box is stopped (startRestore.ts):
// false when the host could save only the disk. null when its host agent does
// not report it. Absent while the box is still stopping.
async function stopMemoryFields(id: string, state: string, commandId: string, seen?: WaitSeen) {
  if (state !== 'stopped') return {};
  if (seen?.state === state && 'lastStop' in seen) return stopFieldsFromRecord(seen.lastStop, commandId);
  const [r] = await db.select({ record: sqlExpr<unknown>`${sandboxes.metadata} -> ${LAST_STOP_KEY}` }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
  return stopFieldsFromRecord(r?.record, commandId);
}

// The answer to a lifecycle call after its optional wait. A caller that asked to
// wait (`?wait_for_state=`) and whose wait ran out while the box was still on its
// way gets 202 + Retry-After, never 200: every SDK reads a 200 to
// `?wait_for_state=running` as "running", and a box still `starting` answers its
// first exec 409 sandbox_not_running (giga chaos, a 30 s host↔CP link cut on the
// load lane, 2026-10-16: 3 starts answered 200 after their 30 s wait, then 409).
// A call that did not ask to wait keeps its answer.
function waitedLifecycleResponse(c: any, body: { id: string; state: string } & Record<string, unknown>, inFlight: readonly string[]) {
  const target = normalizeWaitTarget(c.req.query('wait_for_state'));
  const pending = !!target && body.state !== target && inFlight.includes(body.state);
  return pending
    ? c.json({ ...body, wait_timed_out: true }, 202, { 'Retry-After': '5' })
    : c.json(body);
}

// The same rule for a create: a create that asked to wait (`?wait_for_state=` or body
// `wait`) and whose wait ran out with the box still on its way answers 202 +
// Retry-After + wait_timed_out, never 201/200 — the body still names the box, so the
// caller keeps polling it. Giga prod pulse, 2026-10-17 00:17: a create placed on a host
// whose agent was restarting (deploy-hosts canary roll) answered 201 after its 30 s wait
// with state `provisioning`, and its first exec got 409 sandbox_not_running. A create
// that did not ask to wait keeps its 201; one that ended failed keeps its answer.
function createWaitExpired(c: any, bodyWait: boolean | undefined, state: string): boolean {
  const target = normalizeWaitTarget(c.req.query('wait_for_state') ?? (bodyWait ? 'running' : undefined));
  return !!target && state !== target && !TERMINAL_FAIL_STATES.has(state);
}

/**
 * What a wait saw on the committed transition's event (sandboxEvents.ts): the state
 * and, when that write set them, the metadata.last_start / last_stop record. The
 * restore fields below use it only when its state is the wait's final state, and
 * read the row otherwise (a backstop read, another control plane's completion).
 */
type WaitSeen = { state?: string; lastStart?: unknown; lastStop?: unknown; createMounts?: unknown };
type WaitOpts = { since?: number; seen?: WaitSeen; maxMs?: number };

async function waitForSandboxTarget(sbxId: string, currentState: string, target: string, timeoutMs: number, opts: WaitOpts = {}): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let state = currentState;
  let skipRead = opts.since !== undefined && !sandboxNotifiedSince(sbxId, opts.since);
  // One sleep, shared by both branches. A completion that commits a state
  // hands it over on the event (sandboxEvents.notifySandbox), so the common
  // case never touches the database here at all: the value was just written
  // by the process we are running in. An event without a payload, or the
  // backstop, falls through to a read, exactly as before.
  const sleep = async (): Promise<boolean> => {
    const ev = await waitForSandboxState(sbxId, Math.min(SANDBOX_STATE_BACKSTOP_MS, Math.max(1, deadline - Date.now())));
    if (ev.woken && ev.payload?.state) {
      state = ev.payload.state;
      if (opts.seen) {
        opts.seen.state = state;
        if ('lastStart' in ev.payload) opts.seen.lastStart = ev.payload.lastStart; else delete opts.seen.lastStart;
        if ('lastStop' in ev.payload) opts.seen.lastStop = ev.payload.lastStop; else delete opts.seen.lastStop;
        if ('createMounts' in ev.payload) opts.seen.createMounts = ev.payload.createMounts; else delete opts.seen.createMounts;
      }
      return true;
    }
    return false;
  };
  while (Date.now() < deadline) {
    if (skipRead) {
      skipRead = false;
      if (await sleep()) {
        if (state === target || TERMINAL_FAIL_STATES.has(state)) return state;
        skipRead = true;   // we know the state; keep waiting on events, not reads
      }
      continue;
    }
    const notificationVersion = sandboxNotificationVersion(sbxId);
    const [s] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!s) return state;
    state = s.state;
    if (opts.seen) { delete opts.seen.state; delete opts.seen.lastStart; delete opts.seen.lastStop; delete opts.seen.createMounts; }
    if (state === target || TERMINAL_FAIL_STATES.has(state)) return state;
    // A completion can commit/notify after this SELECT took its snapshot but
    // before it resolves. Re-read now rather than subscribing after the wake.
    if (sandboxNotificationVersion(sbxId) !== notificationVersion) continue;
    // Sleep until the host's completion handler says this row changed, or the
    // backstop passes — then re-read. One create used to spend 18 of its ~35
    // database round trips in this loop (sandboxEvents.ts).
    if (await sleep()) {
      if (state === target || TERMINAL_FAIL_STATES.has(state)) return state;
      skipRead = true;
    }
  }
  return state;
}

/**
 * The by-id sandbox read behind loadSbx, loadSbxLite and loadSbxCached, rendered
 * to SQL ONCE per process instead of once per request.
 *
 * drizzle renders a query from the schema every time it runs. For `sandboxes`
 * that means walking, quoting and joining ~70 columns plus the WHERE tree, for
 * text that never changes. CPU profile of the Dev control plane under the L9
 * read load (200 reads/s, 2026-10-18): drizzle was 30% of the JavaScript time on
 * the read path, ~0.2 ms of it per by-id row load. That made it the largest
 * single cost on GET /:id, /metrics and /usage, and on every write that loads
 * its row first (expose, and exec on a cache miss). The single control-plane
 * thread serves both, so a write queued behind that work.
 *
 * A prepared drizzle query keeps the rendered text and binds only `id` (and
 * `orgId`). The rows are the same as before:
 *   - scoped caller:  `id = $id AND org_id = $orgId`, which is orgScope() for
 *     everyone but bare ADMIN_TOKEN;
 *   - cross-org:      `id = $id`, which is orgScope()'s `true` for bare
 *     ADMIN_TOKEN.
 * The branch is isCrossOrgActor(), the predicate orgScope() itself uses, so the
 * two cannot drift apart.
 *
 * A `db` that is not a drizzle database (the route unit tests stub the client
 * with a bare select→from→where→limit chain) takes the per-call build, exactly
 * the query this replaced.
 */
let preparable: boolean | undefined;
const canPrepare = () => preparable ??= is(db, PgDatabase);
const byIdWhere = (crossOrg: boolean) => crossOrg
  ? eq(sandboxes.id, sqlExpr.placeholder('id'))
  : and(eq(sandboxes.id, sqlExpr.placeholder('id')), eq(sandboxes.orgId, sqlExpr.placeholder('orgId')));
type RunningSandboxRow = Pick<SandboxRow, 'id' | 'state' | 'internalIp' | 'deletedAt'>;
const RUNNING_SANDBOX_COLUMNS = {
  id: sandboxes.id, state: sandboxes.state, internalIp: sandboxes.internalIp, deletedAt: sandboxes.deletedAt,
};
const prepFull = (crossOrg: boolean) => db.select().from(sandboxes)
  .where(byIdWhere(crossOrg)).limit(1).prepare(crossOrg ? 'sbx_by_id_full_any' : 'sbx_by_id_full_org');
const prepLite = (crossOrg: boolean) => db.select(SANDBOX_LIST_COLUMNS).from(sandboxes)
  .where(byIdWhere(crossOrg)).limit(1).prepare(crossOrg ? 'sbx_by_id_lite_any' : 'sbx_by_id_lite_org');
const prepRunning = (crossOrg: boolean) => db.select(RUNNING_SANDBOX_COLUMNS).from(sandboxes)
  .where(byIdWhere(crossOrg)).limit(1).prepare(crossOrg ? 'sbx_by_id_running_any' : 'sbx_by_id_running_org');
const sbxByIdQ: {
  full: Partial<Record<'any' | 'org', ReturnType<typeof prepFull>>>;
  lite: Partial<Record<'any' | 'org', ReturnType<typeof prepLite>>>;
  running: Partial<Record<'any' | 'org', ReturnType<typeof prepRunning>>>;
} = { full: {}, lite: {}, running: {} };
const byIdParams = (auth: AuthCtx, id: string, crossOrg: boolean) => crossOrg ? { id } : { id, orgId: auth.orgId };

/** Every column, env_vars included. */
export async function sandboxRowById(auth: AuthCtx, id: string): Promise<typeof sandboxes.$inferSelect | undefined> {
  if (!canPrepare()) {
    const [row] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
    return row;
  }
  const crossOrg = isCrossOrgActor(auth);
  const q = sbxByIdQ.full[crossOrg ? 'any' : 'org'] ??= prepFull(crossOrg);
  const [row] = await q.execute(byIdParams(auth, id, crossOrg));
  return row;
}

/** /start's row (START_SANDBOX_COLUMNS). */
async function sandboxStartRowById(auth: AuthCtx, id: string) {
  return readSandboxStartOpening(auth.orgId, id, isCrossOrgActor(auth));
}

/** Every column but env_vars (SANDBOX_LIST_COLUMNS). */
export async function sandboxLiteRowById(auth: AuthCtx, id: string): Promise<SandboxRow | undefined> {
  if (!canPrepare()) {
    const [row] = await db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
    return row;
  }
  const crossOrg = isCrossOrgActor(auth);
  const q = sbxByIdQ.lite[crossOrg ? 'any' : 'org'] ??= prepLite(crossOrg);
  const [row] = await q.execute(byIdParams(auth, id, crossOrg));
  return row;
}

async function sandboxRunningRowById(auth: AuthCtx, id: string): Promise<RunningSandboxRow | undefined> {
  if (!canPrepare()) {
    const [row] = await db.select(RUNNING_SANDBOX_COLUMNS).from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1);
    return row;
  }
  const crossOrg = isCrossOrgActor(auth);
  const q = sbxByIdQ.running[crossOrg ? 'any' : 'org'] ??= prepRunning(crossOrg);
  const [row] = await q.execute(byIdParams(auth, id, crossOrg));
  return row;
}

// Owner-scoped fetch — admins see everything, normal callers see only their org.
// Super-admin via SESSION (cookie / dashboard) scopes to active org — a
// logged-in operator browsing as themselves should see what their current org
// sees, not every org's data. ADMIN_TOKEN bearer still bypasses (ops scripts /
// SDK need cross-org access). Both rules live in orgScope()/isCrossOrgActor().
//
// WITHOUT env_vars. It averages ~17 KB a row on prod and is TOASTed, so reading
// it on every lifecycle and /files request was the largest share of the
// sandboxes table's disk reads; only start, resume, fork and run-code pass the
// values on, and those use loadSbxWithEnv.
async function loadSbx(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const sbx = await sandboxLiteRowById(auth, id);
  return { sbx, auth, id };
}

/**
 * POST /:id/snapshot's reads before its capture, sent together (flags.snapshot_route_fast): its row,
 * the caller's credit gate (a caller scoped to its own org loads only its own rows, so the payer is the
 * caller; the route asks again for any other org), and the root-volume and exclusive-mount checks, which
 * need only the id. The route awaits each one where it awaited its read before, in the same order, so
 * every refusal and its precedence are as they were; a read whose answer it never reaches is never thrown.
 */
function snapshotReadsAhead(auth: AuthCtx, id: string) {
  const handled = <T,>(p: Promise<T>): Promise<T> => { p.catch(() => {}); return p; };
  const rootVolume = import('../vol/rootVolume');
  return {
    sbx: handled(sandboxLiteRowById(auth, id)),
    credit: handled(creditGateBlockReason(auth.orgId)),
    rootVolume: handled(rootVolume.then((m) => m.isRootSandbox(id))),
    exclusiveMount: handled(rootVolume.then((m) => m.liveExclusiveMount(id))),
  };
}

// loadSbx WITH env_vars, for the routes that hand the values to the guest.
async function loadSbxWithEnv(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const sbx = await sandboxRowById(auth, id);
  return { sbx, auth, id };
}

// loadSbx without env_vars, for routes that never use the values (GET /:id,
// /metrics, /usage, /expose).
async function loadSbxLite(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  const sbx = await sandboxLiteRowById(auth, id);
  return { sbx, auth, id };
}

/**
 * A tombstone the SYSTEM wrote, over a sandbox whose backup can bring it back.
 *
 * THE INCIDENT (2026-08-12 09:31:34). sbx_01KZP370WDB8DGYNAQM1B875VR — 14
 * normal start/stop cycles and 9 completed backups over two days, cleanly
 * parked by its owner at 08:03:51 — was tombstoned by the reconciler with
 * error_message = 'reconcile: stuck starting, guest dead', while holding a
 * COMPLETED 4.87 GB backup taken at 07:48:13 that was still in S3 the next day.
 * The one endpoint built for "the host-side state is gone",
 * POST /:id/restore-from-backup, refuses every row with deleted_at set. So it
 * could not serve the case it exists for, and 4.87 GB of intact customer data
 * had no API path to it at all.
 *
 * Two halves. Dropping either one is a different bug:
 *
 *   RESTORABLE — `backup_s3_key IS NOT NULL`, the backup half of the
 *   predicate in destruction.ts, so "the sweep spared it" and "restore reaches
 *   it" cannot disagree. The key is written only by a completed backup;
 *   backup_state is the latest attempt's status and says nothing about it.
 *
 *   SYSTEM-DESTROYED — a non-empty error_message. This is what stops the route
 *   becoming a general undelete. `error_message` on `sandboxes` is written only
 *   by system paths (reconciler.ts, and the host-agent's completions in
 *   api/hosts.ts); the sole tenant-request write to it in this file sets it to
 *   NULL. Measured against prod in one REPEATABLE READ snapshot on 2026-08-13,
 *   over the 669 tombstoned rows holding a completed backup:
 *
 *     error_message   sandbox.delete audit event   rows
 *     none            yes  (the user pressed it)    137
 *     none            no                            481
 *     PRESENT         no                             51
 *     PRESENT         yes                             0     ← empty, and that
 *                                                             is the predicate
 *
 *   Not one row carries both a system failure cause and a user-issued delete.
 *   The 481 with neither marker stay out: unattributable is not recoverable.
 *
 * Deliberately NOT read from the sandbox_deletions ledger, which would be the
 * more precise source: that trigger landed 2026-08-01, so only 179 of those 669
 * rows have a ledger row at all and every older row would be silently
 * unrecoverable. Where both exist they agree — for all 179, the error_message
 * frozen at delete time equals the column's value today, 0 disagreeing.
 */
function isRecoverableTombstone(sbx: any): boolean {
  return !!sbx?.deletedAt
    && !!sbx.backupS3Key
    && String(sbx.errorMessage ?? '').trim() !== '';
}

// A lifecycle admission that lost a race with a concurrent change to the same
// sandbox. Thrown inside a transaction so it rolls back, and answered as 409.
class AdmissionConflictError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

// Hot-path TTL cache for sandbox rows. /exec, /files, /run-code all need the row
// to find internal_ip + assert state=running; under burst that's a DB roundtrip
// per request. 1 s TTL is short enough that state changes (stop/start/delete)
// surface within a second across all clients.
// The row type, not `any`. A cache entry typed loosely makes every consumer of
// loadSbxCached untyped too — which is how the capability gate came to read
// `(sbx as any).runtime`, where a typo would have passed undefined and the gate
// would have read that as microVM and never fired.
// WITHOUT env_vars: the hot routes behind this cache (exec, logs, proc_*, the
// capability gate) read env through sandboxEnvCached() below, keyed by the
// trigger-derived env_version, instead of fetching the TOASTed jsonb on every
// miss — an average 24 KB, max 151 KB, ~238k execs a day (prod 2026-10-16).
type SandboxRow = Omit<typeof sandboxes.$inferSelect, 'envVars'>;
type CacheEntry = { row: SandboxRow | undefined; expires: number };
const sbxCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 1000;
// Keyed by sandbox id. A row read before a write committed must not be stored
// after invalidateSbx() ran for that write (loadFence.ts) — the stale-row exec
// below would otherwise come back for a full TTL.
const sbxFence = newLoadFence<string>();
// Row reads a files request started as it arrived (prefetchFilesRow), by cache
// key, while they are out: the request's own gates and guard join one instead
// of sending another. Only the prefetch adds an entry, so with
// flags.files_fast_path off this map stays empty. invalidateSbx drops an id's
// entries: a caller after a lifecycle write never joins a read sent before it.
const sbxInflight = new Map<string, Promise<SandboxRow | undefined>>();
/** GET /v1/sandboxes at or past this logs [list-slow] with its parameters. */
const LIST_SLOW_MS = 5_000;

// A sandbox's env, cached per id and VERSION. env_version is bumped by the
// sandboxes_env_derived trigger on every env change, and the version a caller
// passes comes from a row read at most CACHE_TTL_MS old, so a PATCH on any control
// plane reaches every exec within the same second the row cache already allows
// for state changes. The TTL is a backstop against a lost bump, not the
// mechanism. Callers must have authorised the row first (loadSbxCached is
// org-scoped); the env read is by id.
//
// A held entry the version or the TTL no longer vouches for is revalidated by
// CONTENT: the read returns env_vars only when its hash differs from the held
// one's, so an env that did not change is not sent again. The backstop is the
// same (the bytes are compared, not the version), only the bytes are not. Prod
// 2026-11-05: 158 TTL re-reads in 30 min of envs that had not changed, 127 KB
// each, ~11 KB/s of billed database egress; invalidateSbx (every lifecycle
// write) dropped the entry and added more.
const envCache = new Map<string, { version: number; env: Record<string, string>; hash: string | null; expires: number }>();
const ENV_CACHE_TTL_MS = 5 * 60_000;
/** sha256 of env_vars as Postgres renders it (jsonb's text form is canonical), computed in the database. */
const ENV_VARS_HASH = sqlExpr<string | null>`encode(sha256(convert_to(${sandboxes.envVars}::text, 'UTF8')), 'hex')`;
/** The env read: version, hash, and env_vars unless its hash is `known` (then NULL). */
function sandboxEnvReadQuery(id: string, known: { hash: string | null } | undefined) {
  return db.select({
    envVersion: sandboxes.envVersion,
    hash: ENV_VARS_HASH,
    envVars: known
      ? sqlExpr<Record<string, string> | null>`CASE WHEN ${ENV_VARS_HASH} IS NOT DISTINCT FROM ${known.hash}::text THEN NULL ELSE ${sandboxes.envVars} END`.mapWith(sandboxes.envVars)
      : sandboxes.envVars,
  }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
}
export async function sandboxEnvCached(
  sbx: { id: string; envVersion?: number | null; envVarKeys?: string[] | null },
): Promise<Record<string, string>> {
  // The derived names say there is no env at all: nothing to read.
  if (Array.isArray(sbx.envVarKeys) && sbx.envVarKeys.length === 0) return {};
  const version = sbx.envVersion ?? -1;
  const hit = envCache.get(sbx.id);
  if (hit && hit.version === version && hit.expires > Date.now()) return hit.env;
  const r = await sbxFence.load(sbx.id,
    async () => {
      const [row] = await sandboxEnvReadQuery(sbx.id, hit);
      if (!row) return undefined;
      // Same hash, same bytes: the held env is what env_vars holds now.
      const same = !!hit && row.hash === hit.hash;
      return { version: row.envVersion, hash: row.hash, env: (same ? hit!.env : row.envVars ?? {}) as Record<string, string> };
    },
    (r) => {
      envCache.set(sbx.id, { version: r?.version ?? version, env: r?.env ?? {}, hash: r?.hash ?? null,
        expires: Date.now() + ENV_CACHE_TTL_MS });
    });
  const env = r?.env ?? {};
  if (envCache.size > 10_000) {
    for (const [k, v] of envCache) { if (v.expires < Date.now()) envCache.delete(k); if (envCache.size < 5_000) break; }
  }
  return env;
}


/**
 * Drop every cached row for this sandbox, across org buckets.
 *
 * loadSbxCached serves a row for up to CACHE_TTL_MS, and NOTHING used to clear
 * it on a write — the only sbxCache.delete was the size-bound eviction of
 * already-expired entries. Prod 2026-07-30, sbx_01KYS327HKNPY1EVQZ8AJP2PY5:
 *
 *   08:47:21.633  sandbox.delete enqueued, row marked deleted
 *   08:47:21.729  exec accepted 96ms later — read a STALE cached row that still
 *                 said state='running', deleted_at=null, so the 404 guard passed
 *   08:47:26.909  vsock dial fails, 5s burned:
 *                 "connect: no such file or directory" — paged as an error
 *
 * The caller deserved an immediate 404; instead they got a 5s hang and an
 * alert fired for a sandbox that was correctly deleted.
 *
 * Keys are org-scoped (see loadSbxCached — that scoping is a cross-tenant
 * security property), so this sweeps by id suffix rather than guessing the
 * bucket: a delete by an admin must also drop the owner's cached row. O(cache)
 * per call, but writes are rare and exec is the hot path, so the cost lands on
 * the right side.
 */
/** Tests only: hold a row for this sandbox in the cache as loadSbxCached would (the `${orgId}:${id}` bucket). */
export function __primeSbxCacheForTests(orgId: string, id: string): void {
  sbxCache.set(`${orgId}:${id}`, { row: undefined, expires: Date.now() + 60_000 });
}
/** Tests only: whether any org bucket still holds a cached row for this sandbox. */
export function __sbxCachedForTests(id: string): boolean {
  const suffix = `:${id}`;
  for (const k of sbxCache.keys()) if (k.endsWith(suffix)) return true;
  return false;
}

export function invalidateSbx(id: string): void {
  const suffix = `:${id}`;
  for (const k of sbxCache.keys()) if (k.endsWith(suffix)) sbxCache.delete(k);
  for (const k of sbxInflight.keys()) if (k.endsWith(suffix)) sbxInflight.delete(k);
  // The env is no longer served from the cache, but its hash is kept: the next
  // read sends env_vars only if it changed (sandboxEnvCached).
  const heldEnv = envCache.get(id);
  if (heldEnv) heldEnv.expires = 0;
  sbxFence.invalidate(id);
  // The preview proxy's route (state, guest address) too: a request right after
  // a lifecycle write must not be signed with the state from before it.
  forgetPreviewRoute(id);
}

/**
 * flags.exec_route_prime: what a host's running report hands the exec path. The
 * transition UPDATE in api/hosts.ts returns the row (every column but env_vars,
 * as loadSbxCached reads it) and its host's address and region in the same
 * statement, so storing them costs no round trip.
 *
 * WHY. Under a burst a client creates sandboxes and runs one command on each as
 * soon as the create answers. That first exec found every per-sandbox cache
 * cold and waited for three reads in a row before it dialled the host: the
 * host region (sandboxRegionRouter), the row (loadSbxCached), the host address
 * (vsockProxyURLFor). Prod 2026-12-07, 100 creates each followed by one exec:
 * exec p50 403 ms, p95 671 ms against ~60 ms alone, on a pool every request
 * was queueing for.
 *
 * CORRECTNESS. Each entry is what its own read would have returned at that
 * commit, stored for that read's own TTL (CACHE_TTL_MS, 5 s, 30 s). The row goes
 * through sbxFence like a read: a lifecycle write that ran invalidateSbx after
 * the UPDATE was armed wins and nothing is stored. A report that moves the
 * sandbox to any other state drops the row and the address (dropExecRoute).
 */
export type ExecRoutePrime = { row: SandboxRow; route: (ReadinessProxyRow & { host_region?: string | null }) | null };

/**
 * Arm a prime of `id` BEFORE the transaction whose UPDATE may record it
 * running, and call what this returns once that transaction has settled: with
 * what the UPDATE returned after COMMIT, with undefined when it wrote nothing,
 * failed or the org has the setting off. Call it exactly once.
 */
export function armExecRoutePrime(id: string): (primed: ExecRoutePrime | undefined) => void {
  let settle!: (primed: ExecRoutePrime | undefined) => void;
  const committed = new Promise<ExecRoutePrime | undefined>((r) => { settle = r; });
  sbxFence.load(id, () => committed, (p) => { if (p) storeExecRoute(id, p); }).catch(() => {});
  return settle;
}

function storeExecRoute(id: string, p: ExecRoutePrime): void {
  const { row, route } = p;
  if (row.id !== id || row.state !== 'running' || row.deletedAt || sbxCache.size >= 10_000) return;
  // The org's own bucket, the one an org caller's loadSbxCached reads. The
  // cross-org '*' bucket is never primed: an admin's exec reads the row.
  sbxCache.set(`${row.orgId}:${id}`, { row, expires: Date.now() + CACHE_TTL_MS });
  if (!route) return;
  // The report is the newest word on where the sandbox runs: it replaces an
  // address cached before it (a start that moved the sandbox to another host).
  // A host outside this control plane's region throws: no address is cached.
  forgetProxyRoute(id);
  try { primeReadinessProxy(id, route); } catch { /* the dial's own lookup refuses it */ }
  primeSandboxRegion(id, route.host_region ?? row.region ?? null);
}

/**
 * flags.exec_route_prime for a warm-pool claim (POST /v1/sandboxes answered from the org's pool): the claimed
 * sandbox has been running since it was pooled, so no host report primes it, and its first exec waited for the
 * same three reads in a row a fresh one did (prod 2026-12-09, a bench org: first exec 93-118 ms in the control
 * plane against ~50 ms for the next ones). The claim's own statement returned the host address and region at its
 * commit (sandboxPool.ts Claimed.route): stored as the dial and the region router would have read them, for their
 * own TTLs. The row is read now, without waiting, through the same fenced load the exec does (loadSbxCached), so
 * the exec that follows the 201 finds it; a lifecycle write after the claim wins as for any read.
 */
function primeClaimedExecRoute(auth: AuthCtx, id: string, route: ClaimedRoute): void {
  forgetProxyRoute(id);
  try { primeReadinessProxy(id, route); } catch { /* a host outside this region: the dial's own lookup refuses it */ }
  primeSandboxRegion(id, route.host_region ?? null);
  const key = `${isCrossOrgActor(auth) ? '*' : auth.orgId}:${id}`;
  sbxFence.load(id, () => sandboxLiteRowById(auth, id),
    (row) => { if (row && sbxCache.size < 10_000) sbxCache.set(key, { row, expires: Date.now() + CACHE_TTL_MS }); }).catch(() => {});
}

/** A host report moved `id` off running: drop the row and the address an earlier prime may hold. */
export function dropExecRoute(id: string): void {
  invalidateSbx(id);
  forgetProxyRoute(id);
}

/** Does loadSbxCached hold this request's row right now ([exec-timing]). */
function sbxRowCached(c: any): boolean {
  const auth = c.get('auth');
  return (sbxCache.get(`${isCrossOrgActor(auth) ? '*' : auth.orgId}:${c.req.param('id')}`)?.expires ?? 0) > Date.now();
}

/** An exec that waited this long (ms, from the request's arrival) before its RPC logs its [exec-timing] line. */
const execTimingSlowMs = () => envInt('PT_EXEC_TIMING_SLOW_MS', 100);

// The path AS THE GATE TABLE SPELLS IT: `/<id>/<rest>`, independent of where
// this router happens to be mounted. Derived from the matched :id rather than
// by counting leading segments, so a mount-point change cannot silently stop
// every pattern from matching — which would disable the gate with no error
// anywhere.
//
// `c.req.path`, NOT `new URL(c.req.url).pathname`, AND THAT IS A BUG FIX.
//
// The two differ by percent-encoding, and Hono routes on the DECODED one. So
// `POST /v1/sandboxes/sbx_X/%65xec` reaches the /exec handler while the raw
// pathname still reads `%65xec`, which no pattern in GATED_ROUTES matches —
// the gate simply did not fire. One encoded character in a route name was
// enough to walk past it. Measured, not theorised:
//
//   /sbx_A/exec      routed to exec   pathname /sbx_A/exec     gate fires
//   /sbx_A/%65xec    routed to exec   pathname /sbx_A/%65xec   gate SILENT
//
// c.req.path is the string Hono itself matched against, so the gate and the
// router can no longer disagree about which route this is.
function gatePathOf(c: any): string {
  const id = c.req.param('id');
  const full: string = c.req.path;
  const i = id ? full.indexOf('/' + id) : -1;
  return i >= 0 ? full.slice(i) : full;
}

async function loadSbxCached(c: any) {
  const auth = c.get('auth');
  const id = c.req.param('id');
  return { sbx: await sbxRowFor(auth, id), auth, id };
}

/** loadSbxCached's row, for a caller that has the id but no routed `:id` param (prefetchFilesRow). */
async function sbxRowFor(auth: AuthCtx, id: string, share = false): Promise<SandboxRow | undefined> {
  // Cache key MUST mirror orgScope()'s predicate exactly: only the bare
  // ADMIN_TOKEN super-admin (no session) gets the cross-org '*' bucket. A
  // SESSION super-admin is org-scoped by the query below, so sharing the '*'
  // bucket would serve one org's sandbox row (and its internal_ip → execInvm)
  // to a super-admin of a different org — cross-tenant command execution.
  const key = `${isCrossOrgActor(auth) ? '*' : auth.orgId}:${id}`;
  const hit = sbxCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.row;
  const pending = sbxInflight.get(key);
  if (pending) return pending;
  // Same org scope as the key above (orgScope/isCrossOrgActor), every column but
  // env_vars.
  const load = sbxFence.load(id, () => sandboxLiteRowById(auth, id),
    (row) => sbxCache.set(key, { row, expires: Date.now() + CACHE_TTL_MS }));
  if (share && sbxInflight.size < 10_000) {
    sbxInflight.set(key, load);
    load.catch(() => {}).finally(() => { if (sbxInflight.get(key) === load) sbxInflight.delete(key); });
  }
  const sbx = await load;
  // Bound the map; 10k entries is plenty for any realistic burst.
  if (sbxCache.size > 10_000) {
    for (const [k, v] of sbxCache) { if (v.expires < Date.now()) sbxCache.delete(k); if (sbxCache.size < 5_000) break; }
  }
  return sbx;
}

// Single source of truth for live per-sandbox utilisation, read from the
// passive heartbeat sample (metadata.res = host cgroup cpu%/mem; metadata.vmDisk
// = in-VM disk). Gated so a stopped/stale sandbox never reports last-known
// values as current. Used by BOTH /:id/usage and /:id/metrics so they can't
// disagree, and so neither does a per-call guest exec for data we already have.
export const LIVE_STALE_MS = 95_000; // 3× the 30s heartbeat collection cadence + slack
export function liveUtil(sbx: any): {
  cpu_pct: number | null; mem_used_bytes: number | null; mem_used_mb: number | null;
  mem_limit_mb: number | null;
  disk_used_pct: number | null; disk_avail_bytes: number | null; disk_used_mb: number | null; at: string;
} | null {
  if (sbx.state !== 'running') return null;
  const res = (sbx.metadata as any)?.res ?? null;
  const vmDisk = (sbx.metadata as any)?.vmDisk ?? null;
  const now = Date.now();
  const resFresh = res?.at && now - new Date(res.at).getTime() < LIVE_STALE_MS;
  const diskFresh = vmDisk?.at && now - new Date(vmDisk.at).getTime() < LIVE_STALE_MS;
  if (!resFresh && !diskFresh) return null;
  const diskUsedMb = diskFresh && vmDisk.totalBytes != null && vmDisk.availBytes != null
    ? Math.round((vmDisk.totalBytes - vmDisk.availBytes) / (1024 * 1024)) : null;
  return {
    cpu_pct: resFresh ? (res.cpuPct ?? null) : null,
    mem_used_bytes: resFresh ? (res.memCurrentBytes ?? null) : null,
    mem_used_mb: resFresh && res.memCurrentBytes != null ? Math.round(res.memCurrentBytes / (1024 * 1024)) : null,
    // The denominator that belongs with mem_used_mb. Both are HOST cgroup v2
    // numbers for the VM's scope; `mem_total_mb` next to them is the guest's
    // SPEC RAM, a different accounting domain, which is why the published pair
    // could read >100% (measured 209% on a 2 GiB box doing plain buffered disk
    // I/O — the excess is host page cache the VMM is charged for, and nested
    // KVM is NOT required to reproduce it, contrary to issue #335's title).
    // memory.current can never exceed memory.max, so used/limit is bounded by
    // the kernel. null when the host-agent predates the field.
    mem_limit_mb: resFresh && res.memLimitBytes != null ? Math.round(res.memLimitBytes / (1024 * 1024)) : null,
    disk_used_pct: diskFresh ? (vmDisk.usedPct ?? null) : null,
    disk_avail_bytes: diskFresh ? (vmDisk.availBytes ?? null) : null,
    disk_used_mb: diskUsedMb,
    at: resFresh ? res.at : vmDisk.at,
  };
}

/**
 * States a sandbox passes through on its way to `running`. A call that lands in
 * one of them is not refused at once: it waits, bounded, for the sandbox it was
 * aimed at.
 *
 * Why: POST /:id/resume and /start answer before the guest runs (without
 * ?wait_for_state), and so does the SDK's resume(). A client that resumes and
 * then runs a command, which is what every "pause and resume" test does, got
 * 409 sandbox_not_running for a sandbox a few hundred ms from running.
 * A benchmark client's pause-resume benchmark does exactly that through
 * a published SDK adapter and scored 0 on Dev (2026-12-04).
 *
 * Off by default: an org opts in (execWaitComingUpEnabled, flags.exec_wait_coming_up).
 */
const COMING_UP_STATES = new Set(['provisioning', 'starting', 'resuming', 'restoring']);
/** The longest one call waits for a coming-up sandbox. Read per call (tests). */
function comingUpWaitMs(): number {
  const n = Number(process.env.PT_EXEC_COMING_UP_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
}
/** What the call keeps of its request budget for its own work after the wait. */
const COMING_UP_RESERVE_MS = 20_000;

/** How often the shared poll of a coming-up sandbox reads its row. */
const COMING_UP_POLL_MS = 100;

/** What a poll of a coming-up sandbox last read: its state, or null once it is gone or deleted. */
type ComingUpSeen = { state: string } | null;
interface ComingUpPoll {
  /** Settles with the first read, so a call never answers from nothing. */
  first: Promise<void>;
  last: ComingUpSeen;
  /** The latest deadline of any call waiting on it: the poll stops reading there. */
  until: number;
  /** Settles with the read that ended the poll. */
  done: Promise<ComingUpSeen>;
}

/**
 * ONE POLL PER SANDBOX, whatever the number of calls waiting on it. Each call
 * reading on its own made 50 parallel execs at one resuming sandbox 500 row
 * reads a second; they now share a single read every COMING_UP_POLL_MS.
 */
const comingUpPolls = new Map<string, ComingUpPoll>();

function comingUpPoll(id: string, until: number): ComingUpPoll {
  const live = comingUpPolls.get(id);
  if (live) {
    live.until = Math.max(live.until, until);
    return live;
  }
  let firstRead!: () => void;
  const poll: ComingUpPoll = { first: new Promise<void>((r) => { firstRead = r; }), last: null, until, done: null as any };
  comingUpPolls.set(id, poll);
  poll.done = (async () => {
    try {
      for (;;) {
        const [r] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt })
          .from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
        poll.last = !r || r.deletedAt ? null : { state: r.state };
        firstRead();
        if (!poll.last || !COMING_UP_STATES.has(poll.last.state) || Date.now() >= poll.until) return poll.last;
        await Bun.sleep(COMING_UP_POLL_MS);
      }
    } finally {
      if (comingUpPolls.get(id) === poll) comingUpPolls.delete(id);
      firstRead();
    }
  })();
  // Every waiter sees a failed read through its own race; this only keeps one
  // that outlived all of them from being an unhandled rejection.
  poll.done.catch(() => {});
  return poll;
}

/**
 * Wait until sandbox `id` leaves the coming-up states, reading the row fresh
 * (the request cache would keep answering the state it cached) through the
 * sandbox's shared poll. Returns the state it reached, or null once the row is
 * gone or deleted. The caller already read this row through its org scope.
 */
async function waitComingUp(id: string, maxMs: number): Promise<string | null> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const poll = comingUpPoll(id, deadline);
    await poll.first;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), Math.max(0, deadline - Date.now())); });
    const seen = await Promise.race([poll.done, timedOut]).finally(() => clearTimeout(timer));
    if (seen === 'timeout') return poll.last ? poll.last.state : null;
    if (!seen || !COMING_UP_STATES.has(seen.state) || Date.now() >= deadline) return seen ? seen.state : null;
    // The poll stopped at its deadline just before this call joined it with a
    // later one: read on with a new poll.
  }
}

// ── resume on call (`?resume=true`) ─────────────────────────────────────────
//
// A call that needs a running sandbox answers 409 sandbox_not_running while the
// sandbox is stopped. With `?resume=true` it starts the sandbox first, as the
// caller, by driving this module's own POST /:id/start?wait_for_state=running
// in-process: the same credit gate, capacity check, archive restore, join of a
// start already in flight and hold as the owner's own start, so nothing here
// re-decides any of them. The preview edge already wakes a stopped sandbox for
// an HTTP request (auto_resume); this gives API calls the same, when asked.
// The time the start takes counts against the call's own request budget.
//
// The loopback skips server.ts's scope guard, so the start's own grade is
// checked here: a key that may only read sandboxes (a GET /files call with
// `sandboxes:read`) does not get to start one. Object-level confinement of a
// `sandbox:<id>` key already passed for this id on the call itself.
function resumeRequested(c: any): boolean {
  const q = c.req.query('resume');
  return q === 'true' || q === '1';
}

/** Starts the sandbox for a `?resume=true` call. Null once it runs; otherwise the Response to answer instead. */
async function resumeForCall(c: any, id: string): Promise<Response | null> {
  const auth = c.get('auth');
  if (Array.isArray(auth?.scopes)
      && !scopeAllows(auth.scopes, 'sandboxes', 'write', auth.oauth ? OAUTH_EXCLUDED_SCOPE_RESOURCES : undefined)) {
    return c.json({ error: 'resume=true starts the sandbox, which needs sandboxes:write', code: 'insufficient_scope', required: 'sandboxes:write' }, 403);
  }
  const loop = new Hono<any>();
  loop.use('*', async (cc, next) => { cc.set('auth', auth); await next(); });
  loop.route('/', sandboxesRoute);
  const res = await loop.request(`/${encodeURIComponent(id)}/start?wait_for_state=running`, { method: 'POST' });
  invalidateSbx(id);
  if (res.status >= 300) return res; // the start's own refusal (credit, capacity, a deleted box …), unchanged
  const body: any = await res.json().catch(() => ({}));
  if (body?.state !== 'running') {
    return c.json({ error: 'the sandbox is starting but not running yet; retry the call', code: 'sandbox_not_running', state: body?.state ?? null, resumed: true }, 409);
  }
  return null;
}

// flags.files_fast_path: the routes whose guard may read the exec row cache.
// Matched on c.req.path, the decoded path Hono routes on (see gatePathOf).
const FILES_ROUTE_RE = /^\/v1\/sandboxes\/(sbx_[^/]+)\/files(?:\/(?:atomic|stat|list|find|grep|replace|watch|mkdir))?$/;
type FilesRowPrefetch = { id: string; row: Promise<SandboxRow | undefined>; hit: boolean };

/** Does the row cache hold this caller's row for `id` right now? */
function sbxRowHeld(auth: AuthCtx, id: string): boolean {
  return (sbxCache.get(`${isCrossOrgActor(auth) ? '*' : auth.orgId}:${id}`)?.expires ?? 0) > Date.now();
}

/**
 * flags.files_fast_path, as the request arrives (server.ts org gates, after the
 * in-memory write limiter, before the suspension and tombstone checks): start
 * the files guard's row read and the host address read now, so a request that
 * needs them waits for one round trip beside those checks, not up to four in
 * a row after them. Both are reads the request makes anyway (the gates'
 * loadSbxCached, vsockProxyURLFor), cached for their usual TTLs; the row is
 * read in the caller's org scope, and nothing is answered from either here. A
 * request refused after this has paid those reads for nothing.
 */
export function prefetchFilesRow(c: any): void {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth || !filesFastPathEnabled(auth.orgId)) return;
  const m = FILES_ROUTE_RE.exec(c.req.path);
  if (!m) return;
  const id = m[1];
  const hit = sbxRowHeld(auth, id);
  // Shared: the capability and sealed-browser gates (loadSbxCached) and the guard join this read.
  const row = sbxRowFor(auth, id, true);
  row.catch(() => {});
  c.set('filesRow', { id, row, hit } satisfies FilesRowPrefetch);
  prefetchProxyRoute(id);
}

// Fresh owner/state/address guard for file and SSH routes. These callers never
// consume metadata, environment or lifecycle fields; do not load/decode them.
// Keep the activity bump and immediate state/deletion checks, not the exec cache.
//
// EXCEPT for an org with flags.files_fast_path on, and on the files routes only
// (FILES_ROUTE_RE): there a running row comes from the exec row cache
// (loadSbxCached, CACHE_TTL_MS = 1 s, org-scoped, dropped by every lifecycle
// write this process makes, its in-flight reads too). A stop or delete made by
// ANOTHER control plane process can then go unseen for up to that second,
// exactly as for /exec: the guest call fails at the host instead of answering
// 409/404 here. A refusal is never answered from the cache: a cached row that
// would refuse (gone, deleted, not running, no address) is read again fresh,
// so a sandbox another process just created or started is served. The SSH key
// route keeps the per-request read.
//
// `meter: 'file_read'` (GET /files/stat, list, find, grep, watch) also charges
// the per-sandbox file-read bucket (sbxFileReadFlood) once ownership is proven,
// so a caller can only spend the budget of a sandbox it can see.
async function loadRunning(c: any, meter?: 'file_read'): Promise<RunningSandboxRow | Response> {
  filesMark(c, 'mw');
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id');
  let sbx: RunningSandboxRow | undefined;
  if (filesFastPathEnabled(auth?.orgId) && FILES_ROUTE_RE.exec(c.req.path)?.[1] === id) {
    const got = c.get('filesRow') as FilesRowPrefetch | undefined;
    const pre = got?.id === id ? got : undefined;
    let source = pre ? (pre.hit ? 'hit' : 'prefetch') : sbxRowHeld(auth, id) ? 'hit' : 'miss';
    // Through the cache, not the prefetch's own promise: a lifecycle write
    // here since the request arrived dropped both, and this reads afresh.
    sbx = await sbxRowFor(auth, id);
    if (!sbx || sbx.deletedAt || sbx.state !== 'running' || !sbx.internalIp) {
      sbx = await sandboxRunningRowById(auth, id);
      source = 'recheck';
    }
    filesMark(c, 'row', source);
  } else {
    sbx = await sandboxRunningRowById(auth, id);
    filesMark(c, 'row', 'db');
  }
  if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  if (sbx.state !== 'running' && resumeRequested(c)) {
    const refused = await resumeForCall(c, sbx.id);
    if (refused) return refused;
    sbx = await sandboxRunningRowById(c.get('auth'), c.req.param('id'));
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  }
  if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
  if (!sbx.internalIp) return c.json({ error: 'sandbox has no internal ip' }, 409);
  if (meter === 'file_read' && sbxFileReadFlood(sbx.id, c.get('auth'))) {
    await brakeShed('ratelimit');
    return sbxRpcRefusal(c, 'file read');
  }
  // Only once the caller is proven to own a live sandbox: the address cache is
  // shared by every caller, so a refusal must not say whether it held one.
  filesOpDesc(c, proxyRouteCached(sbx.id) ? 'route-hit' : 'route-miss');
  bumpActivity(sbx.id);
  return sbx;
}

// ── managed-process plumbing (the /processes/* family) ─────────────────────
//
// Every /processes route needs the same four answers before it may speak to the
// guest, and they are the SAME four /exec needs: does this caller own the row,
// is it alive, is it flooding, and has the user just proved they are here. So
// this mirrors /exec's guards exactly rather than loadRunning's — same
// loadSbxCached read (a process stream polls; a DB round trip per poll would be
// silly), same execFlood bucket (`exec:<id>`, shared on purpose: proc_* and exec
// are the same vsock channel through the same host-agent, and splitting the
// buckets would let a caller draw double the RPC budget by alternating verbs),
// same bumpActivity.
//
// Returns the loaded row, or the Response the caller must return unchanged.
async function loadProcTarget(c: any): Promise<{ sbx: any; auth: AuthCtx; id: string } | Response> {
  let { sbx, auth, id } = await loadSbxCached(c);
  if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  if (sbx.state !== 'running' && resumeRequested(c)) {
    const refused = await resumeForCall(c, id);
    if (refused) return refused;
    ({ sbx, auth, id } = await loadSbxCached(c));
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  }
  if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
  // Braked: an in-memory per-sandbox bucket, so the refusal is a Map lookup and
  // would otherwise set its own arrival rate (sheddingBrake.ts). The guest RPC
  // this protects has not been issued at this point.
  if (execFlood(id, auth)) {
    await brakeShed('ratelimit');
    return sbxRpcRefusal(c, 'process I/O');
  }
  bumpActivity(id);
  return { sbx, auth, id };
}

// stdin/resize audit is folded per process and window (procIoAuditFold.ts):
// one row per call saturated the shared database on 2026-10-18.
function auditProcIo(auth: AuthCtx, action: string, sbxId: string, handle: string, c: any): void {
  const row = procIoAuditRowFor(c, action, sbxId, handle);
  if (!row) return;
  fireForget('audit', audit(auth, action, sbxId, c, { handle, calls_since_last_row: row.callsSinceLastRow, window_ms: PROC_IO_AUDIT_WINDOW_MS }));
}

// Handles are opaque to the control plane — the guest mints them (`p_<16 hex>`,
// unique per agent boot) and is the only thing that interprets them. We still
// shape-check before spending a vsock round trip, so a typo is an instant 400
// rather than a 404 the guest had to be woken up to produce, and so nothing that
// is not a handle ever reaches the RPC frame. Deliberately LOOSER than the exact
// 16 hex the guest emits today: a future widening of the id space must not need
// a control-plane deploy before it is usable.
const PROC_HANDLE_RE = /^p_[0-9a-fA-F]{8,64}$/;
function procHandleOr400(c: any): string | Response {
  const h = c.req.param('handle') ?? '';
  if (!PROC_HANDLE_RE.test(h)) {
    return err(c, 400, 'bad_request', `invalid process handle — expected the p_… value returned by POST /processes, got '${h.slice(0, 64)}'`);
  }
  return h;
}

// SSE tail pacing (window, poll interval, idle decay) lives in procTail.ts,
// shared with the compat tail: a fixed 64 KiB per 100 ms here capped every
// stream at ~640 KB/s and the guest ring dropped the rest (giga L7).
// Well under the 30-60s idle timeout of every proxy in the path (Bun, nginx,
// Cloudflare), and far enough apart that it is invisible in the RPC budget.
const PROC_STREAM_KEEPALIVE_MS = 15_000;
// One transient RPC failure is a resume rebinding a vsock listener; five in a
// row is a guest that is not coming back.
const PROC_STREAM_MAX_FAILURES = 5;
// Bun aborts an otherwise-idle request at 60s. Keep one blocking wait slice
// below that edge; SDKs spend longer caller budgets as consecutive slices.
const PROC_HTTP_WAIT_MAX_MS = 55_000;
// How long a create waits for its inline-image build. Bun's held idle timeout
// (DRAIN_IDLE_TIMEOUT_S, 255 s) is not the binding limit for hosted callers:
// the edge answers its own 504 page at ~90-100 s (the reason exec budgets
// EXEC_REQUEST_BUDGET_MS = 88 s). An uncached image build runs 66 s p50 / 146 s
// p90, so on Dev (2026-12-04) the first `{"image":"node:22"}` create came back
// as Cloudflare's HTML 504. Wait inside the edge's budget, less the create's
// own work after the build, and past it answer a retryable 503
// (image_build_pending): the SDKs retry it, and the retry joins the same build.
/** The pause a create answered image_build_pending asks for before its retry. */
const INLINE_BUILD_RETRY_AFTER_S = 5;
const INLINE_BUILD_WAIT_MS = Math.min((DRAIN_IDLE_TIMEOUT_S - 15) * 1000, 70_000);

// Guest env is a KEY=VALUE array. NUL is rejected rather than truncated because
// execve's environ is NUL-terminated: a value containing one would silently
// deliver a PREFIX of what the caller asked for, which is the kind of bug that
// is found months later in a credential that "sometimes" doesn't work.
const GUEST_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The guest said `ok:false`. Turn its error string into the right status.
 *
 *  The mapping is by MESSAGE because the wire has no error codes — the strings
 *  come from hosts/invm-agent/cmd/invm-agent/procmgr.go and are matched on a
 *  distinctive fragment, so a reworded message degrades to the generic default
 *  (a 502) instead of being mapped to something wrong. The one case that must
 *  never be a 500 is `unknown op:`: nothing is broken there, the request reached
 *  a healthy guest that predates the verb, and answering 500 would page an
 *  operator for a template that just needs rebuilding.
 *
 *  `fallback` lets proc_start report a failed fork as the client error it
 *  usually is (`no such file or directory`) instead of a bad-gateway. */
function procError(
  c: any,
  r: { ok?: boolean; error?: string; written?: number },
  fallback: { status: 400 | 502; code: string } = { status: 502, code: 'guest_error' },
): Response {
  const msg = (r.error ?? 'the guest agent rejected the request').trim();
  // stdin to a process that has exited: its end of the pipe is closed, so the
  // guest's write fails with EPIPE (`write |1: broken pipe`). Before this
  // mapping it fell through to the 502 below, and Cloudflare replaces an
  // origin 502 with a plain-text "error code: 502", so the caller lost both
  // the reason and the code (Dev, 2026-11-19). A stdin write the process is
  // not reading times out in the guest: also the process's state, not a
  // broken gateway. `written` says how much got in before either.
  const written = typeof r.written === 'number' ? { written: r.written } : {};
  if (msg.includes('broken pipe')) {
    return err(c, 409, 'process_not_running',
      `the process has exited, so nothing reads its stdin any more (${msg})`, written);
  }
  if (msg.includes('stdin write timed out')) return err(c, 409, 'stdin_not_read', msg, written);
  if (isUnknownOpError(r)) {
    return err(c, 409, 'managed_procs_unsupported',
      "this sandbox's in-VM agent predates managed processes, so /processes is not available on it — "
      + 'rebuild the template (or upgrade the agent in this guest) to use it. /exec is unaffected.',
      { agent_error: msg });
  }
  if (msg.includes('unknown handle'))        return err(c, 404, 'process_not_found', 'no such process in this sandbox — it may have been garbage-collected after the retention window, or started before the last VM stop');
  if (msg.includes('process not running'))   return err(c, 409, 'process_not_running', msg);
  if (msg.includes('registry full'))         return err(c, 409, 'process_limit_reached', `${msg} — kill or wait out a running process first`);
  if (msg.includes('not a pty'))             return err(c, 409, 'not_a_pty', 'this process was not started with pty:true, so it has no window size to resize');
  if (msg.includes('stdin closed'))          return err(c, 409, 'stdin_closed', msg);
  if (msg.includes('cwd not a directory') || msg.includes('empty cmd')
      || msg.includes('invalid signal') || msg.includes('invalid size')
      || msg.includes('must be base64')) {
    return err(c, 400, 'bad_request', msg);
  }
  return err(c, fallback.status, fallback.code, msg);
}

/** The RPC never got an answer. Distinguished from procError above because the
 *  two mean opposite things to a caller: procError is "the guest considered your
 *  request and refused it", this is "we do not know whether the guest saw it".
 *  A timeout in particular must not read as a failure to start — a proc_start
 *  that timed out on the reply may have forked anyway, and GET /processes is how
 *  the caller finds out. */
function guestTransportError(c: any, e: any): Response {
  const msg = String(e?.message ?? e);
  if (/timeout|timed out|deadline|abort/i.test(msg)) {
    return err(c, 504, 'guest_timeout',
      `the in-VM agent did not answer in time — the operation may still have taken effect; list the sandbox's processes to check (${msg})`);
  }
  return err(c, 502, 'guest_unreachable', `could not reach the in-VM agent: ${msg}`);
}

// Per-IP spawn rate-limit knobs — the typical attack is one abusive script
// burning a stolen token. Defaults are operator-loose: 5 spawns/s sustained,
// 20-burst.
// PT_SPAWN_RATE_PER_S=0 disables ONLY this per-IP bucket; the per-org bucket
// (limits.spawn_org_rate_per_s, live config) keeps working, and vice versa.
// That is on purpose: behind a NAT where every client shares one source IP an
// operator zeroes the IP bucket and the org bucket is the only one still doing
// useful work.
//
// READ PER CALL, and through rateLimit.ts's own helpers rather than a local
// parseFloat, because that module states the rule these two knobs were the sole
// exception to: "Env knobs are read PER CALL, never cached at module load. Every
// number here is an incident dial: an operator who has to restart the CP to
// loosen a limiter that is mis-tuned during a flood has no escape hatch at all."
// These were `const … = parseFloat(process.env… )` at module load, so the one
// limiter most likely to be mis-tuned during a spawn flood was the one that
// needed a restart — and restarting a control plane mid-flood is the thing an
// operator is least able to afford. The org axis beside them was already live
// config, which made the asymmetry invisible.
//
// The helpers also fix a second, quieter thing: a garbage value used to become
// NaN, and `rateAllow(key, NaN, NaN)` refuses or admits according to arithmetic
// nobody intended. envFloat/envInt fall back to the default instead.
const spawnRatePerS = () => envFloat('PT_SPAWN_RATE_PER_S', 5);
const spawnBurst    = () => envInt('PT_SPAWN_BURST', 20);

// Per-sandbox flood guard on the guest-RPC endpoints (/exec, /run-code and the
// /processes family): each is a vsock RPC through the host-agent shared with
// co-tenants. PT_SBX_RPC_RATE / PT_SBX_RPC_BURST, default 50/s sustained, 100
// burst — the busiest prod sandbox peaked at 54 stdin writes in one second over
// a week (2026-10-17), inside the burst. Per-sandbox (not per-org) so fan-out
// isn't penalised; admin-exempt. Since process I/O left the org mutation budget
// (writeLimit.ts) this is the limiter that actually answers a per-sandbox flood.
const sbxRpcRatePerS = () => envFloat('PT_SBX_RPC_RATE', 50);
const sbxRpcBurst = () => envInt('PT_SBX_RPC_BURST', 100);
export function execFlood(id: string, auth: AuthCtx): boolean {
  if (auth.role === 'admin') return false;
  const rate = sbxRpcRatePerS();
  if (rate <= 0) return false;
  return !rateAllow(`exec:${id}`, rate, sbxRpcBurst());
}

// The same guard for the guest file READ routes (GET /files/stat, list, find,
// grep and every poll of /files/watch). Each is a guest RPC through the shared
// host-agent like /exec, and they used to skip every limiter. Same knobs
// (PT_SBX_RPC_RATE / PT_SBX_RPC_BURST: 50/s, burst 100), its OWN bucket
// (`sbxfile:<id>`): a process's stdin traffic must not starve the file browser,
// which lists once per navigation, nor a list storm a terminal's stdin.
export function sbxFileReadFlood(id: string, auth: AuthCtx): boolean {
  if (auth.role === 'admin') return false;
  const rate = sbxRpcRatePerS();
  if (rate <= 0) return false;
  return !rateAllow(`sbxfile:${id}`, rate, sbxRpcBurst());
}

// The one refusal body every execFlood site answers with: a code SDKs can switch
// on and the limit that refused (the /processes and /exec sites used to answer a
// bare {error}, which a client could not tell from any other 429).
function sbxRpcRefusal(c: any, what: string): Response {
  c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
  return c.json({ error: `${what} rate limit exceeded for this sandbox`, code: 'rate_limited', bucket: 'sandbox_rpc',
    limit_per_s: sbxRpcRatePerS(), burst: sbxRpcBurst() }, 429);
}

// One slot of the per-sandbox cap on long-held calls (sandboxHolds.ts): the
// release function, or the 429 to return unchanged. Call it only after
// ownership is proven, so a caller can neither spend nor probe the slots of a
// sandbox it cannot see. Braked like every other refusal decided from memory.
async function holdOr429(c: any, sandboxId: string, kind: SandboxHoldKind, auth: AuthCtx, deadlineMs?: number): Promise<(() => void) | Response> {
  const h = acquireSandboxHold(sandboxId, kind, auth, deadlineMs);
  if (h.ok) return h.release;
  await brakeShed('ratelimit');
  c.header('Retry-After', String(spreadRetryAfterSeconds(SANDBOX_HOLDS_RETRY_AFTER_S)));
  return c.json(sandboxHoldRefusalBody(h), 429);
}

// An SSE body run under a hold: released when the body returns or throws, and
// as soon as the client cancels the response (onAbort), not one poll later.
// streamSSE calls this synchronously, so onAbort is armed before any await.
function sseUnderHold(release: () => void, body: (stream: SSEStreamingApi) => Promise<void>) {
  return async (stream: SSEStreamingApi) => {
    stream.onAbort(release);
    try { await body(stream); } finally { release(); }
  };
}

// Spawn admission for every endpoint that creates a brand-new billed VM.
// Two axes: per-IP (PT_SPAWN_RATE_PER_S, module-load env, unchanged) and
// per-ORG (limits.spawn_org_*, live config). The org axis exists because the
// IP axis is trivially defeated by rotating source IPs with one valid token;
// the org identity cannot be rotated. Neither replaces the transactional
// in-flight cap below (orgLimits().inflight): that bounds concurrent VMs,
// this bounds request rate.
// role 'host' is excluded on purpose: auth.ts gives every host/bootstrap
// credential the SHARED admin orgId, so an org bucket would couple the fleet.
// Admins keep their existing full bypass.
async function spawnThrottled(c: any, auth: AuthCtx): Promise<Response | null> {
  if (auth.role !== 'org') return null;
  // The org's own limits (limits.org_overrides, then its tier) over the platform
  // defaults. An org with its own per-IP limits gets its own IP bucket.
  const lim = orgSpawnLimits(
    auth.orgId,
    cfgNumber(K.SPAWN_ORG_RATE_PER_S), cfgNumber(K.SPAWN_ORG_BURST),
    spawnRatePerS(), spawnBurst(),
  );
  const ip = rateIpKey(clientIp(c.req.raw.headers));
  const r = spawnAdmit(
    auth.orgId, spawnIpKey(ip, auth.orgId, lim.ipOwnBucket),
    lim.orgRatePerS, lim.orgBurst, lim.ipRatePerS, lim.ipBurst,
  );
  if (r.ok) return null;
  const auditKey = r.key;
  if (shouldAuditThrottle(auditKey)) {
    // Audit-logged so the admin UI can build a leaderboard. Sampled to one row
    // per bucket key per 10s, so treat it as an occurrence signal, not a count.
    fireForget('audit.spawn_rate_limit', writeAudit(c, 'sandbox.create.rate_limited', {
      resourceType: 'sandbox',
      status: 'denied',
      metadata: { bucket: r.bucket, limit_per_s: r.limitPerS, burst: r.burst },
    }));
  }
  // Braked, like every other refusal decided from memory. Both buckets are
  // in-process token buckets, so without this the answer costs a Map lookup and
  // the refusal rate is set by how fast this process can refuse. Nothing is
  // held: the decision happens before the spawn transaction, before the spawn
  // admission slot and before any pooled connection is taken.
  //
  // The header is SPREAD UPWARD from the bucket's own answer, never replaced by
  // it: spreadRetryAfterSeconds(r.retryAfterS) returns at least what the bucket
  // computed, so a caller that honours it is genuinely admitted when it returns.
  // `retry_after_seconds` in the body keeps the bucket's exact figure, because
  // that is the limiter's statement about itself and SDKs read it as one.
  await brakeShed('ratelimit');
  return c.json(
    {
      error: `${r.bucket === 'org' ? 'org' : 'per-IP'} spawn rate limit exceeded`,
      code: 'rate_limited',
      bucket: r.bucket,
      limit_per_s: r.limitPerS,
      burst: r.burst,
      retry_after_seconds: r.retryAfterS,
    },
    429,
    { 'retry-after': String(spreadRetryAfterSeconds(r.retryAfterS)) },
  );
}

/**
 * Would the `secrets:` set of a create actually arm, on this policy, with these
 * placeholders?
 *
 * The same derivation the push will run, on the same rows, in memory — so a
 * header collision or an over-cap merge is a refusal on the create instead of a
 * policy `egresspolicy.Parse` rejects wholesale (which fails every subsequent
 * start of the sandbox, not just the credential).
 *
 * ONE definition, because the create path has to ask this question TWICE and the
 * two answers must be the same answer: once cheaply, before a template is built
 * or capacity is reserved, and again inside the binding transaction on secret
 * rows it holds FOR UPDATE. Two hand-written copies of a check that must agree
 * is how they stop agreeing.
 *
 * `placeholders` is passed in rather than minted here for the same reason: the
 * set that is VALIDATED has to be byte-identical to the set that is INSERTED,
 * and the derive's first-come header claim is decided by binding-id order, so
 * the synthetic ids ascend in the order the rows are written.
 *
 * Throws SecretInputError(409) or PolicyCapError — never returns a verdict a
 * caller could forget to read.
 */
function assertAttachSetPlaceable(
  policy: NetworkPolicy | null,
  resolved: readonly ResolvedAttach[],
  placeholders: readonly string[],
): void {
  if (resolved.length === 0) return;
  const bindings = resolved.map((r, i) => ({
    id: `sb_${String(i).padStart(26, '0')}`, secretId: r.secret.id,
    placeholder: placeholders[i], headerName: r.header,
  }));
  const secrets = resolved.map((r) => ({ id: r.secret.id, allow: r.secret.allow, headers: r.secret.headers, mode: r.secret.mode }));
  const derived = { rules: deriveRules(bindings, secrets), bindings, secrets };
  withDerivedRules(policy, derived.rules, boundSecretHosts(derived));   // throws PolicyCapError
  const unplaced = unplacedBindings(derived);
  if (unplaced.length) {
    const hosts = [...new Set(unplaced.map((u) => u.host))];
    throw new SecretInputError(
      `two of the requested secrets compete for the same header on ${hosts.join(', ')} — one header on one host `
      + 'carries one credential. Give them explicit, different `header` values.',
      'header_already_bound', 409, { hosts },
    );
  }
}

// Freshness of the S3 refs for the current stop. Defined next to the other
// resume-ref predicates in migration.ts; re-exported for existing importers.

// PUT /:id/files and PUT /:id/files/atomic — one upload path, two routes.
//
// `atomic` picks the guest verb: write_file opens the destination in place
// (O_CREATE|O_TRUNC), replace_file writes a sibling temp file and renames it
// over the destination. The difference is only visible to somebody ELSE reading
// the file while the write lands — which is exactly the case on a volume
// mounted by more than one sandbox, where an in-place write is observable as a
// zero-length or half-written file and two writers to one path tear each
// other's bytes, both returning success.
//
// Why a SEPARATE ROUTE and not `?atomic=true`: an unknown query parameter is
// ignored by every control plane that predates it, so a new client asking a
// deployed-but-older CP for an atomic replace would get a plain in-place write
// and a 200 — the caller would believe it had the guarantee after the unsafe
// write had already happened, and nothing it could check afterwards would undo
// that. An older CP has no /files/atomic route at all, so it answers 404 and
// the client fails closed. Same reasoning as replace_file being its own guest
// verb rather than a flag on write_file: the request must be unrecognisable to
// anything that cannot honour it.
//
// Atomic replace stays opt-in because it swaps the inode — see
// handleReplaceFile in the guest agent (a symlink becomes a regular file, hard
// links keep the old bytes, ownership and mode are not inherited).
// A replace_file with an empty path: a current agent refuses it with
// `path required` before creating anything, an agent that predates the verb
// answers `unknown op`. Any other outcome (transport down, timeout) proves
// nothing, so it is not treated as an old agent.
async function agentLacksReplaceFile(sandboxId: string): Promise<boolean> {
  try {
    await writeFileStream(sandboxId, '', new Blob([]).stream(), 0, 0o644, 15_000, undefined, {}, { atomic: true });
    return false;
  } catch (e: any) {
    return isUnknownOpError({ ok: false, error: e?.message ?? String(e) });
  }
}

// The answer for a file op that failed without the guest saying anything
// about the path: its host did not answer (503), or a pull has the volume
// under it unmounted past the guest's wait (409 volume_busy). Both are
// retryable; neither is a 404 or a 500. A volume detached while the request
// waited for it is a 409 volume_detached, not retryable. null for anything
// else. A write takes the 503 only for a host that never took the connection:
// one cut mid-write may have reached the guest.
function fileOpRetryable(c: any, op: string, path: string, e: unknown): Response | null {
  const msg = (e as { message?: unknown } | null | undefined)?.message ?? String(e);
  const down = op === 'write' ? (isConnectionRefused(e) ? guestUnreachableResponse(e) : null) : guestUnreachableResponse(e);
  if (down) console.warn(unreachableLogLine(op, String(c.req.param('id') ?? '?'), e));
  const m: GuestFileErrorResponse | null = down
    ?? (/^volume_(?:busy|detached):/.test(String(msg)) ? guestFileErrorResponse(op, path, String(msg)) : null);
  return m ? fileErrorAnswer(c, m) : null;
}

// A mapped file-op failure. Its retry verdict also rides as Should-Retry, so a
// client can decide without parsing the body.
function fileErrorAnswer(c: any, m: GuestFileErrorResponse): Response {
  if (m.body.retry_after) c.header('Retry-After', String(m.body.retry_after));
  if (typeof m.body.retryable === 'boolean') c.header('Should-Retry', String(m.body.retryable));
  return c.json(m.body, m.status);
}

/**
 * `mode` on PUT /files: octal permission bits up to 7777 (`0755`, `755`,
 * `04755`). undefined when the caller sent none; null when what it sent is
 * not that. Before set_mode a garbage value parsed to NaN and was ignored;
 * now an explicit mode is applied, so it is refused instead (NaN would reach the
 * guest as 0 and chmod the file to 0000).
 */
export function parsePutFileMode(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw === '') return undefined;
  return /^[0-7]{1,5}$/.test(raw) && parseInt(raw, 8) <= 0o7777 ? parseInt(raw, 8) : null;
}

/**
 * The mode PUT /files reports: the bits the written file has, never the ones
 * asked for. Prod 2026-11-16 (docs verification, published clients): PUT
 * mode=0755 onto a 0644 file answered "755" and the file stayed 644; a PUT with
 * no mode onto a 0755 file answered "644" and it stayed 755, because the reply
 * echoed the request. A current agent reads the mode back from the file it
 * wrote (`file_mode`). One that predates that, which also cannot apply a mode
 * to an existing file, is asked with a stat. null when even that fails, and the
 * reply then carries no mode rather than a guess.
 */
async function writtenFileMode(sandboxId: string, path: string, ack: WriteFileAck | undefined): Promise<number | null> {
  if (typeof ack?.file_mode === 'number') return ack.file_mode;
  try {
    const st = await statFile(sandboxId, path);
    return st.ok ? (st.mode ?? 0) : null;
  } catch { return null; }
}

async function putSandboxFile(c: any, atomic: boolean): Promise<Response> {
  const sbx = await loadRunning(c);
  if (sbx instanceof Response) return sbx;
  const path = c.req.query('path');
  if (!path) return c.json({ error: 'path required' }, 400);
  // NUL byte truncates C strings — caller could bypass downstream path
  // validation by encoding %00 mid-path. Reject at the API edge.
  if (path.includes('\0')) return c.json({ error: 'path contains NUL byte' }, 400);
  if (path.split('/').includes('..')) return c.json({ error: 'path contains .. segment' }, 400);
  // Reject oversize up front on Content-Length. The cap is the global body
  // limit; the spool enforces it again
  // on the bytes actually received.
  const declaredHeader = c.req.header('content-length');
  const declaredLen = declaredHeader === undefined ? null : Number(declaredHeader);
  if (declaredLen !== null && (!Number.isSafeInteger(declaredLen) || declaredLen < 0)) {
    return c.json({ error: 'invalid Content-Length' }, 400);
  }
  if (declaredLen !== null && declaredLen > MAX_REQUEST_BODY_BYTES) {
    return c.json({ error: 'file too large', code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES }, 413);
  }
  // The host proxy has its own per-write cap (see assertWriteFitsTransport in
  // invmAgent.ts). Refuse a declared body over it before buffering a single
  // byte; an undeclared one is spooled and then caught inside writeFileStream.
  // Either way the answer is a 413 carrying the limit — not a 97 s hang and a
  // truncated file on the guest.
  if (declaredLen !== null && declaredLen > maxWriteFilePayloadBytes()) {
    return c.json({ error: 'file too large for a single write through the host proxy', code: 'payload_too_large', max_bytes: maxWriteFilePayloadBytes() }, 413);
  }
  // An explicit mode is applied to the file whether it exists or not
  // (set_mode). Without one, a new file is 0644 and an existing one keeps its
  // mode: SDK writes, which never send a mode, must not strip a script's
  // executable bit by rewriting it.
  const requestedMode = parsePutFileMode(c.req.query('mode'));
  if (requestedMode === null) {
    return err(c, 400, 'invalid_mode', 'mode must be octal permission bits, at most 7777 (for example 0755 or 644)');
  }
  const mode = requestedMode ?? 0o644;
  const signal = c.req.raw.signal;
  const writeOpts = { atomic, ...(requestedMode === undefined ? {} : { setMode: true }) };
  let spool: FileUploadSpool | undefined;
  let upload: ReadableStream<Uint8Array> | undefined;
  // A host-agent restart (every host roll) refuses new connections and cuts
  // the ones in flight: both answered 500 (prod 2026-11-05 03:51:45, nine
  // uploads in the second the fast host's agent restarted; lane: 25 of 853).
  // The write is sent again from the complete spool, so the guest's file
  // ends whole either way: a cut write is replaced by the full one. Only
  // while the host heartbeats, within the restart budget.
  const writeWhole = async (whole: FileUploadSpool): Promise<WriteFileAck | undefined> => {
    let ack: WriteFileAck | undefined;
    await retryWhileHostAgentRestarts(async () => {
      upload = await whole.openReadable();
      ack = await writeFileStream(sbx.id, path, upload, whole.size, mode, 120000, signal, {}, writeOpts);
    }, {
      what: `write_file ${sbx.id}`, hostHeartbeating: hostHeartbeating(sbx.id),
      budgetMs: RESTART_RETRY_BUDGET_MS, delayMs: RESTART_RETRY_DELAY_MS, alsoRetry: isConnectionReset,
    });
    return ack;
  };
  try {
    let ack: WriteFileAck | undefined;
    let streamed = false;
    const orgId = c.get('auth')?.orgId;
    if (wantsStreamedPut(c.req.query('stream'), atomic, declaredLen)) {
      // A scratch file the caller removes on failure (filePutStream.ts): the
      // guest writes from the spool as it grows, alongside the upload.
      const out = await spoolWhileWriting({
        body: c.req.raw.body, size: declaredLen, signal, orgId,
        onSpooled: () => filesMark(c, 'spool'),
        write: (source, sig) => writeFileStream(sbx.id, path, source, declaredLen, mode, 120000, sig, {}, writeOpts),
        rewrite: writeWhole,
      });
      spool = out.spool;
      ack = out.ack;
      streamed = out.streamed;
    } else if (wantsNewFileStream(c.req.query('stream'), atomic, declaredLen, filesPutStreamNewEnabled(orgId))) {
      // flags.files_put_stream_new (filePutStream.ts): once the body is admitted
      // and arriving, the guest stats the path; a path with no file at it is
      // written as the body arrives, anything else in the plain order.
      const out = await spoolWhileWriting({
        body: c.req.raw.body, size: declaredLen, signal, orgId,
        streamIf: async () => statSaysMissing(await statFile(sbx.id, path)),
        onSpooled: () => filesMark(c, 'spool'),
        write: (source, sig) => writeFileStream(sbx.id, path, source, declaredLen, mode, 120000, sig, {}, writeOpts),
        rewrite: writeWhole,
      });
      spool = out.spool;
      ack = out.ack;
      streamed = out.streamed;
    } else {
      // Receive the whole body into a bounded disk spool first. Only a complete,
      // length-checked spool reaches write_file: the guest truncates its
      // destination before copying, so replaying an interrupted client body
      // would corrupt an existing file.
      spool = await spoolFileUpload(c.req.raw.body, declaredLen, signal, { orgId: c.get('auth')?.orgId });
      filesMark(c, 'spool');
      ack = await writeWhole(spool);
    }
    const fileMode = await writtenFileMode(sbx.id, path, ack);
    return c.json({
      ok: true, size: spool.size, ...(fileMode === null ? {} : { mode: fileMode.toString(8) }),
      ...(atomic ? { atomic: true } : {}), ...(streamed ? { streamed: true } : {}),
    });
  } catch (e: any) {
    // A guest that predates replace_file answers `unknown op: replace_file`.
    // Nothing is broken — the request reached a healthy agent that does not
    // implement the verb — so this is a 409 the caller can act on, never a
    // 500, and never a quiet fall back to the in-place write it refused.
    if (atomic && isUnknownOpError({ ok: false, error: e?.message ?? String(e) })) {
      return err(c, 409, 'atomic_write_unsupported',
        "this sandbox's in-VM agent predates atomic replace, so PUT /files/atomic is not available on it — "
        + 'rebuild the template (or upgrade the agent in this guest) to use it. A plain write is unaffected.',
        { agent_error: (e?.message ?? String(e)).trim() });
    }
    if (e instanceof WriteTooLargeForTransport) return c.json({ error: e.message, code: e.code, max_bytes: e.maxBytes }, 413);
    if (e instanceof FileUploadTooLarge) return c.json({ error: e.message, code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES }, 413);
    if (e instanceof FileUploadLengthMismatch) return c.json({ error: e.message, code: 'content_length_mismatch' }, 400);
    if (e instanceof FileUploadSpoolExhausted) {
      c.header('retry-after', String(e.retryAfterS));
      return c.json({ error: e.message, code: e.code, retry_after_s: e.retryAfterS }, 503);
    }
    if (e instanceof FileUploadReceiveTimeout) return c.json({ error: e.message, code: 'upload_timeout' }, 408);
    if (e?.name === 'AbortError') return fileClientGone('upload aborted');
    // An old agent rejects replace_file after reading only the header and
    // closes, so a body still streaming through the host proxy dies on a
    // broken pipe before the `unknown op` reply is read. Ask the agent directly
    // with a request it answers before touching the filesystem.
    if (atomic && await agentLacksReplaceFile(sbx.id)) {
      return err(c, 409, 'atomic_write_unsupported',
        "this sandbox's in-VM agent predates atomic replace, so PUT /files/atomic is not available on it — "
        + 'rebuild the template (or upgrade the agent in this guest) to use it. A plain write is unaffected.',
        { agent_error: 'unknown op: replace_file' });
    }
    // A directory at `path`, or a regular file where a parent directory should
    // be, is the caller's mistake: 409 with the volume API's codes, not a 500.
    // A full guest disk is the caller's too: 507 disk_full (only when the guest
    // names the path, so a full host spool stays ours). Only those: this message
    // can also be the transport's (a missing vsock socket says "no such file or
    // directory" too), which stays a 500.
    const retry = fileOpRetryable(c, 'write', path, e);
    if (retry) return retry;
    const mapped = guestFileErrorResponse('write', path, e?.message ?? String(e));
    if (mapped?.body.code === 'not_a_directory' || mapped?.body.code === 'not_a_file' || mapped?.body.code === 'disk_full') return c.json(mapped.body, mapped.status);
    return c.json({ error: e?.message ?? String(e) }, 500);
  } finally {
    // A guest write that failed before draining the spool reader must not
    // leave its file handle open; cancel is a no-op on a closed stream and
    // rejects (ignored) while writeFileStream still holds the lock.
    if (upload) await upload.cancel().catch(() => {});
    await spool?.dispose();
  }
}

/** Longest token POST /:id/expose/revoke takes. A minted token is ~135 chars. */
export const REVOKE_TOKEN_MAX_CHARS = 512;

/**
 * Live token revocations an org may hold (POST /:id/expose/revoke). Every host
 * edge reloads the whole token_revocations table every 30 s, and a re-expose
 * mints a fresh token whenever asked, so revoking in a loop grew that reload
 * for every host with no bound. Prod 2026-11-15: 22 rows in all. "Live" is
 * every row whose signed expiry is less than REVOCATION_PRUNE_GRACE_S past;
 * the rest are pruned by the org's next revoke (see revokedTokenClaims).
 * PT_TOKEN_REVOCATIONS_PER_ORG_MAX; unset, non-numeric or < 1 → 1000.
 */
export function revocationsPerOrgMax(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_TOKEN_REVOCATIONS_PER_ORG_MAX);
  return env.PT_TOKEN_REVOCATIONS_PER_ORG_MAX?.trim() && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1000;
}

/**
 * How long past its signed expiry a revoked token's row is kept. Every verifier
 * (the edge's verifyPreviewToken, the CP's previewTokenSignedFor) refuses an
 * expired token whether or not it is revoked, so the row only matters while an
 * edge whose clock runs behind could still take it: an hour covers any skew.
 * Without the prune, a 1-second token revoked in its first second counted as
 * live for one second and then sat in the table for ever.
 */
export const REVOCATION_PRUNE_GRACE_S = 3600;

/**
 * The sandbox and signed expiry a STORED revocation names, or null for a row
 * that does not carry both (rows stored before the route checked signatures).
 * Not a verification: the route verified the signature before storing it.
 */
export function revokedTokenClaims(token: string): { s: string; x: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    return typeof p?.s === 'string' && typeof p?.x === 'number' && Number.isFinite(p.x) ? { s: p.s, x: p.x } : null;
  } catch { return null; }
}

/**
 * Of the stored revocations `tokens`, the org's (`ownSandboxIds`): how many are
 * live, and which are past expiry + grace and may go. Pure, for the test.
 */
export function orgRevocationLedger(
  tokens: readonly string[], ownSandboxIds: ReadonlySet<string>, nowSec: number,
): { live: number; stale: string[] } {
  let live = 0;
  const stale: string[] = [];
  for (const t of tokens) {
    const c = revokedTokenClaims(t);
    if (!c || !ownSandboxIds.has(c.s)) continue;
    if (c.x < nowSec - REVOCATION_PRUNE_GRACE_S) stale.push(t); else live++;
  }
  return { live, stale };
}

/**
 * What POST /:id/expose/revoke may do with a token whose payload names `sandboxId`:
 *   'revoke'  signed by this CP for this sandbox and unexpired: store it
 *   'expired' signed for this sandbox but past its expiry: already refused by
 *             every verifier, nothing to store
 *   'invalid' anything else (a non-canonical spelling, a bad or foreign
 *             signature, no usable expiry, or no secret to check with)
 * Both checks are the edge's own previewTokenSignedFor, so the CP stores
 * exactly the tokens the edge would otherwise serve.
 */
export async function revokeTokenVerdict(
  token: string, secret: string | null, sandboxId: string, nowSec: number = Math.floor(Date.now() / 1000),
): Promise<'revoke' | 'expired' | 'invalid'> {
  if (!secret) return 'invalid';
  if (await previewTokenSignedFor(token, secret, sandboxId, nowSec)) return 'revoke';
  // Signature, sandbox and a finite expiry, at any time: true here means the
  // only thing that failed above was the clock.
  if (await previewTokenSignedFor(token, secret, sandboxId, -Infinity)) return 'expired';
  return 'invalid';
}

type SandboxRouteVars = { auth: AuthCtx; onBehalf?: boolean; clientRequest?: boolean; rootVolumeGrant?: string; volumeGrants?: string[]; inheritedNetwork?: NetworkPolicy; sharedWrites?: boolean; runnerCreate?: RunnerCreateCtx; createsInFlight?: number; recordOwner?: RecordOwner;
  /** The app this sandbox is made to be a VM of (apps/platform.ts makeVm; no request can set it). */
  appId?: string };
/**
 * Writes the sandbox's id to the row that owns it, in the transaction that makes the sandbox (apps/platform.ts;
 * no request can set it): both exist, or neither. False = that row wants it no more, and nothing is made.
 */
export type RecordOwner = (tx: Pick<typeof db, 'select' | 'update'>, sandboxId: string) => Promise<boolean>;
// How long POST /v1/sandboxes reuses the credit-gate answer it asked for at the
// start of the request (prod 2026-10-30: the gate is one ~17 ms database round
// trip, asked twice on every inline-image create).
const CREDIT_GATE_REUSE_MS = 2_000;

// ── memory fork of a STOPPED sandbox (POST /:id/fork {"memory": true}) ─────────
//
// A stop saves the sandbox's memory image on its host (memory_saved). With
// flags.memory_clone on, a fork with {"memory": true} starts up to
// MEMORY_CLONE_MAX new sandboxes from that image on the same host (host op
// sandbox.clone with memory: true, memclone.go): their processes, memory and disk continue
// from the stop, each on its own IP and MAC, with the clone hygiene every shared
// image gets. The source stays stopped and untouched, and can start again.
// A running sandbox is refused: stop it first (its stop is what saves memory).
const MEMORY_CLONE_MAX = 8;

// The source's stop image IS the forks' memory until each fork has pinned it
// (memclone.go pinStopImage hard-links it under the snapshot fence). A start of
// the source consumes that image and a delete or an archive removes it, so one
// that reaches the host before a fork's pin leaves the fork with nothing to
// start from. The source's start claim, archive claim and delete admission hold
// while a memory fork of it is still `resuming`, in the statement each already
// runs (no extra round trip). Bounded: a fork the reaper has not moved in
// 15 minutes holds nothing.
const memoryForkPending = (id: string) => sqlExpr`EXISTS (
  SELECT 1 FROM sandboxes mf
   WHERE mf.forked_from_id = ${id} AND mf.state = 'resuming' AND mf.deleted_at IS NULL
     AND mf.metadata->>'memoryClone' = 'true' AND mf.created_at > now() - interval '15 minutes')`;
const memoryForkBusy = (c: any) => {
  c.header('Retry-After', '2');
  return err(c, 409, 'memory_fork_in_progress',
    'a memory fork of this sandbox is still starting from its stop image; retry in a few seconds');
};
// A browser's memory is one running Chromium, its own random generators included: a memory image
// restored into many guests resumes the same crypto.getRandomValues() and Math.random() in each
// (browsers/image.ts CAPTURE_HOLD, which captures the browser template before Chromium starts for
// exactly that reason). With flags.fork_stop_keeps_memory a browser's stop saves its memory, so a
// memory fork of one would hand one Chromium's state to every fork. Refused for both sources.
const browserMemoryForkRefusal = (c: any, sbx: any): Response | null =>
  typeof (sbx?.metadata as Record<string, unknown> | null | undefined)?.browser_id === 'string'
    ? err(c, 409, 'memory_fork_unsupported',
      "a browser's sandbox cannot be memory-forked: every fork would continue the same Chromium, with the same random state; create another browser instead")
    : null;
const memoryForkHolds = async (id: string) =>
  !!((await db.execute(sqlExpr`SELECT ${memoryForkPending(id)} AS held`)) as any[])[0]?.held;

// ── memory fork of a RUNNING sandbox ────────────────────────────────────────
//
// The source is stopped (the stop saves its memory), forked from that image as
// above, and started again once every fork has pinned the image (each is past
// `resuming`; the source's start is held until then, see memoryForkPending).
// The source's processes pause for that span and continue after it: its own
// start restores the same memory. The refusals that need no stop come first,
// so a refused fork never pauses the source; one refused after the stop starts
// the source again.
const LIVE_FORK_STOP_WAIT_MS = 45_000;
const LIVE_FORK_PIN_WAIT_MS = 30_000;

function lifecycleLoopback(auth: AuthCtx) {
  const loop = new Hono<any>();
  loop.use('*', async (cc, next) => { cc.set('auth', auth); await next(); });
  loop.route('/', sandboxesRoute);
  return (path: string) => loop.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}

async function forksPastResuming(ids: string[], maxMs: number): Promise<boolean> {
  const until = Date.now() + maxMs;
  while (true) {
    const [r] = await db.select({ n: sqlExpr<number>`count(*)::int` }).from(sandboxes)
      .where(and(inArray(sandboxes.id, ids), eq(sandboxes.state, 'resuming')));
    if (!r?.n) return true;
    if (Date.now() >= until) return false;
    await Bun.sleep(200);
  }
}

async function forkFromRunningMemory(c: any, auth: AuthCtx, sbx: any, body: Record<string, unknown>): Promise<Response> {
  const id = sbx.id as string;
  if (!cfgBool(K.MEMORY_CLONE)) {
    return err(c, 403, 'memory_clone_not_enabled', 'memory forks are not enabled; fork without "memory" for a disk fork');
  }
  const browser = browserMemoryForkRefusal(c, sbx);
  if (browser) return browser; // before the stop: a refused fork never pauses the browser
  const count = body.count === undefined ? 1 : body.count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MEMORY_CLONE_MAX) {
    return err(c, 400, 'invalid_count', `count must be an integer from 1 to ${MEMORY_CLONE_MAX}`);
  }
  if (await (await import('../vol/rootVolume')).isRootSandbox(id)) {
    return err(c, 409, 'memory_clone_unavailable', 'a sandbox that boots from a volume never saves memory, so there is nothing to clone');
  }
  if ('network' in inheritedNetworkMetadata(sbx)) {
    return err(c, 409, 'memory_clone_unavailable', 'a sandbox with a network policy cannot be memory-forked yet; fork it without "memory"');
  }
  const gateReason = auth.role !== 'admin' && await creditGateBlockReason(auth.orgId);
  if (gateReason === 'insufficient_credits') return c.json({ error: 'insufficient credits — add credits to fork sandboxes', code: 'insufficient_credits' }, 402);
  const blocking = await mountsBlockingMemoryClone(id);
  if (blocking.length) return err(c, 409, 'volume_busy', 'a sandbox with mounted volumes cannot be memory-forked; detach its volumes first', { mounts: blocking });

  const post = lifecycleLoopback(auth);
  const t0 = Date.now();
  const stop = await post(`/${encodeURIComponent(id)}/stop?wait_for_state=stopped&wait_timeout_ms=${LIVE_FORK_STOP_WAIT_MS}`);
  invalidateSbx(id);
  if (stop.status >= 300) return stop; // the stop's own refusal, unchanged; nothing was paused
  const restart = async () => { const r = await post(`/${encodeURIComponent(id)}/start`); invalidateSbx(id); return r; };
  const stopped = await sandboxRowById(auth, id);
  if (!stopped || stopped.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  if (stopped.state !== 'stopped') {
    return err(c, 409, 'sandbox_not_stopped', 'the stop for the memory fork did not finish in time; the sandbox is still stopping', { state: stopped.state });
  }
  if (memorySavedFromRow(stopped) !== true) {
    await restart();
    return err(c, 409, 'memory_not_saved', 'the stop saved only the disk, so there is no memory to fork; the sandbox is starting again');
  }
  const forked = await forkFromStoppedMemory(c, auth, stopped, body);
  if (forked.status !== 201) { await restart(); return forked; }
  const out: any = await forked.json();
  const pinned = await forksPastResuming(out.forks.map((f: { id: string }) => f.id), LIVE_FORK_PIN_WAIT_MS);
  let sourceState = 'stopped';
  if (pinned) {
    const st = await restart();
    const sb: any = await st.json().catch(() => ({}));
    sourceState = st.status < 300 ? (sb?.state ?? 'starting') : 'stopped';
  }
  return c.json({
    ...out, source_state: sourceState, source_paused_ms: Date.now() - t0,
    ...(sourceState === 'stopped' ? { source_note: 'the source stays stopped: start it once its forks run' } : {}),
  }, 201);
}

async function forkFromStoppedMemory(c: any, auth: AuthCtx, sbx: any, body: Record<string, unknown>): Promise<Response> {
  const id = sbx.id as string;
  if (!cfgBool(K.MEMORY_CLONE)) {
    return err(c, 403, 'memory_clone_not_enabled', 'memory forks are not enabled; fork without "memory" for a disk fork');
  }
  const browser = browserMemoryForkRefusal(c, sbx);
  if (browser) return browser;
  const count = body.count === undefined ? 1 : body.count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MEMORY_CLONE_MAX) {
    return err(c, 400, 'invalid_count', `count must be an integer from 1 to ${MEMORY_CLONE_MAX}`);
  }
  if (await (await import('../vol/rootVolume')).isRootSandbox(id)) {
    return err(c, 409, 'memory_clone_unavailable', 'a sandbox that boots from a volume never saves memory, so there is nothing to clone');
  }
  if (sbx.state !== 'stopped') {
    return err(c, 409, 'sandbox_not_stopped', 'a memory fork starts from the memory a stop saved; fork a running or a stopped sandbox', { state: sbx.state });
  }
  if (memorySavedFromRow(sbx) !== true) {
    return err(c, 409, 'memory_not_saved', "the sandbox's last stop saved only its disk; start it and stop it again to save memory");
  }
  if (!sbx.hostId) return err(c, 409, 'memory_clone_unavailable', 'the stopped sandbox has no host holding its memory image');
  if ('network' in inheritedNetworkMetadata(sbx)) {
    return err(c, 409, 'memory_clone_unavailable', 'a sandbox with a network policy cannot be memory-forked yet; fork it without "memory"');
  }
  const gateReason = auth.role !== 'admin' && await creditGateBlockReason(auth.orgId);
  if (gateReason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  if (gateReason === 'org_suspended') return suspendedResponse(c, auth.orgId);
  if (gateReason === 'insufficient_credits') return c.json({ error: 'insufficient credits — add credits to fork sandboxes', code: 'insufficient_credits' }, 402);
  const throttled = await spawnThrottled(c, auth);
  if (throttled) return throttled;
  const blocking = await mountsBlockingMemoryClone(id);
  if (blocking.length) return err(c, 409, 'volume_busy', 'a sandbox with mounted volumes cannot be memory-forked; detach its volumes first', { mounts: blocking });
  const forkParent = confinedCopyParent(sbx, confinementRoots(auth));
  const envVars = withoutPlaceholderEnv(sbx.envVars);
  const forks: Array<{ id: string; state: string }> = [];
  await regionSupply();   // lockedPoolRecheck: warm before the lock
  for (let i = 0; i < count; i++) {
    const newId = `sbx_${ulid()}`;
    // The fork restores the source's memory image: its guest RAM (scheduler.ts guestRamMb).
    const ok = await reserveCapacity(sbx.hostId, { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb, newPlacement: true });
    if (!ok) {
      if (!forks.length) return c.json({ error: 'host saturated — cannot place a memory fork', code: 'capacity' }, 503);
      break; // the ones already admitted run; the answer says how many
    }
    try {
      await writeWithVsockCid(sbx.hostId, (cid) => db.transaction(async (tx) => {
        await lockedPoolRecheck(tx, sbx);
        const [locked] = await tx.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt, hostId: sandboxes.hostId })
          .from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        if (!locked || locked.deletedAt || locked.state !== 'stopped' || locked.hostId !== sbx.hostId) {
          throw new AdmissionConflictError('sandbox_not_stopped', 'the sandbox started or moved while the fork was being admitted');
        }
        await tx.insert(sandboxes).values({
          id: newId, orgId: sbx.orgId, createdBy: auth.userId ?? null, templateId: sbx.templateId, hostId: sbx.hostId,
          region: childRegion(sbx),
          state: 'resuming', lifecycleClaimedAt: sqlExpr`NOW()`, cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, vsockCid: cid,
          burstRamMb: sbx.burstRamMb ?? null,
          forkedFromId: id,
          ...(forkParent ? { parentId: forkParent } : {}),
          language: sbx.language ?? null,
          envVars,
          lastActivityAt: new Date(),
          ...copiedLifecycle(sbx),
          metadata: { forkedFrom: id, memoryClone: true },
        });
        // sandbox.clone with memory: true (memclone.go): the clone op every lifecycle
        // registry, the stuck-transition reaper and its partial index already know.
        await enqueueHostCommand({
          hostId: sbx.hostId, sandboxId: newId, op: 'sandbox.clone',
          payload: { sandboxId: newId, sourceSandboxId: id, memory: true, vsockCid: cid, cpu: sbx.cpu, ramMb: guestRamMb(sbx), ...createEnvPayload(envVars) },
        }, tx);
        await ensureWatermark(newId, new Date(), tx);
      }));
    } catch (error: any) {
      await releaseCapacity(sbx.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
      if (error instanceof AdmissionConflictError) {
        if (!forks.length) return c.json({ error: error.message, code: error.code }, 409);
        break;
      }
      if (error instanceof PoolRefusedError) {
        if (!forks.length) return c.json(poolExceededBody(error.refusal), 429);
        break;
      }
      if (!forks.length) return c.json({ error: 'could not admit memory fork', detail: String(error?.message ?? error).slice(0, 200) }, 500);
      break;
    }
    forks.push({ id: newId, state: 'resuming' });
    await audit(auth, 'sandbox.fork', newId, c, { memory: true, forked_from: id });
    fireForget('emitCreate', emitCreate(sbx.orgId, newId, auth.userId ?? null, sbx.cpu, sbx.ramMb, sbx.diskGb));
  }
  wakeHost(sbx.hostId);
  return c.json({ forked_from: id, memory: true, requested: count, forks }, 201);
}

const RESTORE_IN_PROGRESS = 'this sandbox is already being restored from its backup';

export const sandboxesRoute = new Hono<{ Variables: SandboxRouteVars }>()

  // A caller is blocked on these: their statements stay warm whatever else is busy.
  .use('*', async (c, next) => (isLifecycleRequest(c.req.method, c.req.path) ? pinWarm(next) : next()))

  // CREATE STORMS (createStorm.ts): the org's creates under way here, this one included: its requests in flight
  // (arrival to answer, whatever path the create takes) or its arrivals in the last 2 s, the larger. The create's
  // burst vCPUs read it (config.ts sandboxBurstStormed).
  .use('/', async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const req = noteCreateRequest(c.get('auth')?.orgId);
    c.set('createsInFlight', req.storm);
    try { await next(); } finally { req.end(); }
  })

  // Capability gate. Refuses an operation the sandbox's RUNTIME never claimed —
  // /exec on a cell, which is not a shell, would otherwise run an arbitrary
  // command inside a guest whose only tenant-facing surface is HTTP. (The guest
  // does run invm-agent — every rootfs gets one — which is what lets /:id/logs
  // below read a fixed file without being /exec.) See src/runtimeGate.ts.
  //
  // ONE middleware rather than fifteen route edits, because the route that gets
  // forgotten is the one that hangs. It costs no extra database read: it goes
  // through loadSbxCached, whose entry the route then reuses.
  //
  // Inert today — every sandbox is a microVM and a microVM supports all of it —
  // so this cannot change any existing behaviour. A test asserts that.
  .use('/:id/*', async (c, next) => {
    const path = gatePathOf(c);
    // Cheap first: most requests are to ungated paths and never touch the DB.
    if (!requiredCapability(path)) return next();
    const { sbx } = await loadSbxCached(c);
    // Absent or deleted rows are the routes' own 404 to give, with their own
    // wording. This gate only speaks about runtimes.
    if (!sbx) return next();
    const refusal = runtimeRefusal(path, sbx.runtime);
    if (refusal) return c.json(refusal.body, refusal.status);
    return next();
  })

  // A browser that holds a sealed profile's state (browsers/sealedSandbox.ts): every route that
  // reads, writes or copies its sandbox's disk, or runs code in it, is refused for every key, an
  // admin key included, and recorded. The in-process dispatcher mounts this router, so the compat
  // planes meet it too. Same cached row as the gate above; a sandbox that is no browser's costs nothing.
  .use('/:id/*', async (c, next) => {
    const expose = c.req.method === 'POST' && /^\/[^/]+\/expose$/.test(gatePathOf(c));
    const what = sealedRouteFor(c.req.method, gatePathOf(c)) ?? (expose ? 'exposing a port' : null);
    if (!what) return next();
    const { sbx, id } = await loadSbxCached(c);
    // A warm-pool browser's sandbox (metadata.pool, browsers/warmPool.ts) is no caller's until a create
    // claims it: nothing reaches its guest, and nothing is exposed, before. The browsers service's own
    // guest steps go to the guest agent directly, and the claim's expose comes after the mark is gone.
    if (sbx && pooledBrowserSandbox(sbx.metadata)) {
      await discardUnreadBody(c.req.raw);
      return c.json({ error: 'sandbox not found', code: 'not_found' }, 404);
    }
    // Any browser's sandbox, sealed or not: its ports are the browsers service's to expose
    // (browsers/sealedSandbox.ts browserExposeRefusal). Its own call names the browser in service metadata.
    if (expose && sbx) {
      const refusal = await browserExposeRefusal(sbx, serviceMetadataOf(c));
      if (refusal) {
        await discardUnreadBody(c.req.raw);
        await writeAudit(c, 'sandbox.browser_expose_refused', { resourceType: 'sandbox', resourceId: id, status: 'denied', metadata: { code: refusal.body.code } });
        return c.json(refusal.body, refusal.status);
      }
    }
    if (sealedRouteFor(c.req.method, gatePathOf(c)) === null) return next();
    if (!sbx || !(await browserSandboxSealed(id, sbx.metadata, { touch: true }))) return next();
    const refusal = sealedRefusal(what);
    await discardUnreadBody(c.req.raw);
    await writeAudit(c, 'sandbox.sealed_refused', { resourceType: 'sandbox', resourceId: id, status: 'denied', metadata: { code: refusal.body.code, what } });
    return c.json(refusal.body, refusal.status);
  })

  // A `runner` body is the wrapper's (runners/apiRunner.ts): it becomes an ordinary create body, and the create below is unchanged.
  .post('/', (c) => withFencedNativeCreate(c, () => withRunnerCreate(c, async () => {
    const auth = c.get('auth');
    const fencedCreate = fencedNativeIdentity(c.req.raw);
    // Where this create's point of no return is (createCommit.ts): a database
    // failure before it answers 503 `retryable: true`, one after it does not.
    // The sandbox row is written only in the spawn transaction below, or taken
    // by a warm-pool claim: `sent` once either may have reached the database.
    const createCommit = trackCreateCommit(c as any);
    let poolClaimSent = false;
    let rootVolumeMade = false;
    const waitSince = Date.now(); // maybeWait: our own write starts here
    // One [create-timing] line per cold create; see createPhaseClock.ts.
    const timing = createPhaseClock();
    // Operator kill-switch (admin config flags.sandbox_creation_enabled).
    // When off, refuse new customer creation fleet-wide — admins still pass,
    // so warm-pool refills / recovery / testing keep working. Lets an operator
    // stop the bleeding during an incident without a deploy. Default on → no-op.
    //
    // Opt-in idempotency (`Idempotency-Key`). When the header is present the
    // kill-switch is deferred: a REPLAY must still be able to hand back a
    // sandbox that already exists during an incident, while a genuine create
    // is refused at the replay-miss below. Header absent → identical to before.
    const idemKey = c.req.header('idempotency-key')?.trim() || null;
    const createDisabled = !cfgBool(K.SANDBOX_CREATE) && auth.role !== 'admin';
    if (createDisabled && !idemKey) {
      return c.json({ error: 'sandbox creation is temporarily disabled', code: 'creation_disabled' }, 503);
    }
    if (idemKey && idemKeyInvalid(idemKey)) {
      return c.json({
        error: `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters`,
        code: 'idempotency_key_invalid',
      }, 400);
    }
    // apiKeyId ?? userId ?? 'org': keys are per-ACTOR, never org-wide. See the
    // sandboxIdempotencyKeys comment in db/schema.ts.
    const actorKey = fencedCreate ? fencedNativeActor(fencedCreate) : idemActorKey(auth);
    // Reject an oversized body before parsing it, so a single 100 MiB JSON
    // payload can never be turned into a JS object for the GC to walk. The
    // global Bun cap is the outer safety net; this is the inner one.
    //
    // 1 MiB, not the original 256 KiB. That number came with a comment saying
    // "the realistic upper bound for the entire body is well under 64 KiB",
    // which real traffic disproved: on 2026-08-07 a customer's creates were
    // refused three times in twelve seconds with 413, and those refusals also
    // tripped the user_denied alert. metadata is capped at 16 KiB, but envVars
    // and env are records of strings with no cap of their own, and passing a
    // config blob or a key bundle through them clears 256 KiB easily. A create
    // that a customer legitimately makes must not be refused at the door.
    //
    // Still bounded, and still far below anything that threatens the process.
    const SPAWN_BODY_MAX = 1024 * 1024;
    const spawnTooLarge = {
      error: 'request body too large',
      code: 'payload_too_large',
      max_bytes: SPAWN_BODY_MAX,
      // Say what to DO about it: a 413 with only a number leaves the caller
      // guessing which field to shrink.
      hint: 'metadata is capped at 16 KiB; upload bulk data with the /files API after the sandbox is running rather than passing it in env vars',
    };
    const declaredLen = parseInt(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declaredLen) && declaredLen > SPAWN_BODY_MAX) {
      return c.json(spawnTooLarge, 413);
    }
    // Rate-limit before parsing body — cheaper than zod-validating a
    // spam request. Admins (ADMIN_TOKEN bearer) skip the limit entirely
    // since their automation drives e.g. chaos-tests + warm-pool refills
    // that are intentionally bursty. Per-org caps (PT_ORG_MAX_INFLIGHT)
    // still apply to admin spawns.
    const throttled = await spawnThrottled(c, auth);
    if (throttled) return throttled;
    // The Content-Length check above sees only a declared length: a chunked
    // body carries none and was read up to the /v1 JSON cap (8 MiB,
    // jsonBodyCap.ts), or Bun's 128 MiB for an admin. Read it through the
    // capped reader at SPAWN_BODY_MAX instead, which stops counting at the cap
    // and refuses with the same 413. Seeding Hono's body cache keeps every
    // later c.req.json()/text() on this request reading the same text.
    if (Object.keys((c.req as any).bodyCache).length === 0) {
      (c.req as any).bodyCache.text = readTextCapped(c.req.raw, SPAWN_BODY_MAX);
    }
    let createJson: unknown;
    try { createJson = await c.req.json(); }
    catch (e) {
      if (e instanceof JsonBodyTooLargeError) return c.json(spawnTooLarge, 413);
      throw e;
    }
    // ttl_seconds answers its own code and bounds, before the schema's generic refusal.
    const ttlBad = createJson && typeof createJson === 'object' && !Array.isArray(createJson)
      ? ttlRefusal((createJson as Record<string, unknown>).ttl_seconds) : null;
    if (ttlBad) return c.json({ error: ttlBad, code: 'invalid_ttl', min: TTL_MIN_S, max: TTL_MAX_S }, 400);
    const raw = CreateBody.parse(createJson);
    // The caller's reserved keys are gone (stripReservedMetadata); a service's go back on.
    const serviceMeta = serviceMetadataOf(c);
    if (serviceMeta) raw.metadata = { ...raw.metadata, ...serviceMeta };
    // The winning coordinator's placement is immutable across template moves.
    if (fencedCreate && fencedCreate.ownerRegion !== 'single') raw.region = fencedCreate.ownerRegion;
    // A browser's maximum run time (browsers/lifetimeKey.ts): kept only on the browsers service's create.
    const lifetime = serviceMeta ? serviceLifetime(createJson) : null;
    // A starting browser's billing hold rides on its watermark (billingHold.ts), not its metadata.
    const billingHeld = serviceMeta?.browserBillingHeld === true;
    if (billingHeld) delete (raw.metadata as Record<string, unknown>).browserBillingHeld;
    // A placement hint (browsers/preferHosts.ts), never the sandbox's own metadata.
    if (serviceMeta?.hostFloor) delete (raw.metadata as Record<string, unknown>).hostFloor;
    // A sandbox warm-pool fill (sandboxPool.ts): platform inventory (metadata.pool, as a pooled browser's
    // sandbox) until a create claims it, keyed by its bucket.
    const poolMark = sandboxPoolMarkOf(c);
    // Either kind of warm-pool fill is speculative: it never takes a GPU host
    // (scheduler.ts excludeGpuHosts), where idle inventory would hold a GPU
    // create's RAM and vCPUs. poolPlacementOf keeps it so for a re-placement.
    const warmFill = serviceMeta?.pool === true || !!poolMark;
    if (poolMark) raw.metadata = { ...raw.metadata, pool: true, pool_key: poolMark };
    // The hard lifetime (sandboxTtl.ts): counted from the start of this create,
    // and written by the INSERT itself, so no committed sandbox ever lacks it.
    const ttlExpiresAt = raw.ttl_seconds === undefined ? null : expiresAtFor(raw.ttl_seconds, waitSince);
    if (lifetime) raw.metadata = { ...raw.metadata, [LIFETIME_KEY]: lifetime };
    // Before an inline image is built for it; again below, on the size its template gives.
    const oversize = pastSchemaMax(raw, !!raw.root_volume);
    if (oversize) return c.json(oversize, 400);
    // The same bounds as POST /:id/ssh-keys: at most 64 keys of 1..16 KiB each.
    // Create took any number of any length and wrote them all to the guest.
    {
      const refused = sshKeysRefusal(raw.ssh_keys, 'ssh_keys');
      if (refused) return err(c, 400, 'bad_request', refused);
    }
    // An image create that names no region goes where the org's other region-less creates go (its default
    // template's region) when flags.image_creates_follow_placement is on for it (imageCreateRegion.ts); else,
    // as before, to this control plane's region. Decided before any image build, from the body as sent.
    const imageHome = raw.image ? await imageCreateRegionFor(c, createJson) : null;
    const regional = await regionalCreate(c, raw.region ?? imageHome ?? undefined, !!raw.image);
    if (regional) return regional;
    // An agent profile becomes ordinary `secrets:` entries and env here, before anything reads either, so the
    // secrets path below decides everything about them (who may attach, which hosts carry them). The caller's own
    // env wins over the profile's; a secret listed both ways is refused there as a duplicate alias.
    let chatgptLogins: ChatgptDelivery[] = [];
    const { profile } = agentProfilesEnabled(auth.orgId) ? ProfileRef.parse({ profile: raw.profile }) : {};
    // What an Idempotency-Key is checked against: the create as it was sent, so editing the profile between
    // a create and its retry changes nothing.
    const asSent = profile ? { ...raw } : null;
    if (!profile) delete raw.profile;
    if (profile) {
      let expanded: Awaited<ReturnType<typeof expandProfileForCreate>>;
      try { expanded = await expandProfileForCreate(auth.orgId, profile); }
      catch (e: any) {
        if (e instanceof SecretInputError) return c.json({ error: e.message, code: e.code }, e.status);
        throw e;
      }
      const own = raw.secrets;
      if (own === undefined || own === null || Array.isArray(own)) {
        raw.secrets = [...(Array.isArray(own) ? own : []), ...expanded.secrets];
      }
      raw.envVars = { ...expanded.env, ...raw.envVars };
      chatgptLogins = expanded.chatgpt;
      raw.metadata = { ...raw.metadata, agent_profile: expanded.profile.name };
    }

    timing.mark('p_request');
    // The credit gate depends on nothing but the org, so its one database round
    // trip starts now, beside the reads below, instead of in line at each gate.
    // Only the answer is early: both gates still refuse at their own place in
    // the order (a replay first, then the inline build's gate, then p_credit).
    const createOpening = auth.role === 'org' ? await consumeSandboxCreateOpening(c.req.raw, auth.orgId, raw, actorKey) : undefined;
    // Decided once per request: every round trip this create skips for an org
    // with spawnFewerRoundTrips (config.ts flags.spawn_fewer_round_trips) is
    // keyed on this one answer, so a flip mid-request cannot mix the two paths.
    const fewerRoundTrips = auth.role !== 'admin' && spawnFewerRoundTripsEnabled(auth.orgId);
    // When the answer's query was SENT (wall ms): every reuse below is aged from
    // here. A cached answer (fewerRoundTrips) was sent before this request, and
    // says when (creditGateCachedAt), so the 2 s bound holds end to end.
    let creditGateAsked = createOpening?.creditAsked ?? Date.now();
    // The template lookups below, with refresh-ahead for such an org (templateLookup.ts).
    const lookupTpl = (key: string) => fewerRoundTrips ? lookupTemplateAhead(key, auth, true) : lookupTemplate(key, auth);
    const creditGateEarly = auth.role !== 'admin'
      ? (createOpening ? createOpening.credit()
        : fewerRoundTrips ? creditGateCachedAt(auth.orgId).then((a) => { creditGateAsked = a.askedAt; return a.reason; })
        : creditGateBlockReason(auth.orgId)) : Promise.resolve(null);
    creditGateEarly.catch(() => {}); // a refusal above the gates never reads it
    // Volumes: parsed and validated before anything is reserved. Resolving them
    // to images (and building a sub_path image) happens just before the spawn
    // transaction, once the cheap refusals below have had their say.
    const wantsVolumes = raw.volume_ids.length > 0
      || (Array.isArray(raw.volumes) ? raw.volumes.length > 0 : raw.volumes != null && Object.keys(raw.volumes).length > 0);
    let mountSpecs: MountSpec[] = [];
    // Before any volume work: a runtime without volumes (a cell) is refused
    // here, not told volumes are unavailable or have its mounts validated.
    if (wantsVolumes || (raw.root_volume != null && raw.root_volume !== false)) {
      const volRefusal = createCapabilityRefusal(raw.runtime ?? DEFAULT_RUNTIME, {
        volumes: raw.volume_ids.length > 0 ? raw.volume_ids : raw.volumes, rootVolume: raw.root_volume,
      });
      if (volRefusal) return c.json(volRefusal.body, volRefusal.status);
    }
    if (wantsVolumes) {
      if (!volumesAvailable()) return err(c, 503, 'unavailable', VOLUMES_UNAVAILABLE_MESSAGE);
      if (!orgVolumesEnabled(auth.orgId)) return err(c, 404, 'not_found', 'volumes are not enabled for this organization');
      if (raw.volume_ids.length > 0) return err(c, 400, 'bad_request', 'volume_ids is not supported; use volumes: {"/mount/path": {"volume": "name"}}');
      try { mountSpecs = parseSandboxVolumes(raw.volumes); }
      catch (e: any) {
        if (e instanceof VolConflict) return err(c, e.status, e.code, e.message, e.extra);
        return err(c, 400, 'bad_request', String(e?.message ?? e));
      }
      // The volumes a fork or clone of a root-volume sandbox just copied for
      // it (asCaller's volumeGrants): the same box's own disks, not a request
      // for someone else's data.
      const grants = c.get('volumeGrants') ?? [];
      if (mountSpecs.some((m) => m.exclusive)) {
        // The flag gates NEW exclusive mounts. A fork or clone carries the
        // copy of a box's existing work volume whatever the flag says now:
        // the copy is the same box (forkRootVolumeSandbox).
        const fresh = mountSpecs.some((m) => m.exclusive && !grants.includes(m.volume));
        if (fresh && !exclusiveMountsEnabled(auth.orgId)) return err(c, 404, 'not_found', 'exclusive mounts are not enabled for this organization');
        // A sandbox that boots from its template may mount one too. Its
        // memory resumes pair only with the head its last stop saved, and no
        // other memory image is ever paired with it (rootVolume.ts
        // exclusiveBootRefusal, the routes' exclusiveMountRefusal).
      }
      // Only the mounts no grant covers are graded: a create whose every mount
      // is a copy made for it (a runner's cache copies) needs no volumes scope.
      const graded = mountSpecs.filter((m) => !grants.includes(m.volume));
      if (graded.length && !mountScopeAllowed(auth, graded)) {
        const required = `volumes:${graded.some((m) => !m.readOnly) ? 'write' : 'read'}`;
        return c.json({ error: `mounting volumes needs the ${required} scope`, code: 'insufficient_scope', required }, 403);
      }
      // The private cap is counted by insertMountRows, once each mount's share
      // is decided: a shared volume is never a disk, whatever its spec says.
    }

    // Network policy: normalized here so an invalid one is a 400 with a human
    // message BEFORE any capacity is reserved, a template is built, or a VM is
    // scheduled. Failing late would leave a running sandbox whose policy never
    // applied — the exact "I asked for locked-down and got open" outcome.
    let netPolicy: NetworkPolicy | null = null;
    try {
      // A root-volume fork/clone sends no policy of its own and gets its
      // source's (asCaller's inheritedNetwork). It is checked below exactly
      // like a policy the caller sent.
      netPolicy = normalizeNetwork(raw) ?? c.get('inheritedNetwork') ?? null;
      // A managed-proxy browser's sandbox (only the browsers service's create carries the
      // service channel): its residential proxy carries the browser's web traffic and nothing
      // else, with no bypass (network.ts browserResidential).
      if (serviceMeta && netPolicy?.residential) netPolicy = browserResidential(netPolicy);
    } catch (e: any) {
      return c.json({ error: String(e?.message ?? e), code: e instanceof ResidentialProxyUnavailable ? e.code : 'network_policy_invalid' }, 400);
    }
    if (netPolicy?.residential && !residentialProxyEnabled()) {
      const e = new ResidentialProxyUnavailable();
      return c.json({ error: e.message, code: e.code }, 400);
    }
    // Targeting waits for residential.targeting_enabled: an older node grants the country alone.
    const targetingOff = residentialTargetingOff(netPolicy?.residential, auth.orgId);
    if (targetingOff) return c.json({ error: targetingOff.message, code: targetingOff.code }, 400);

    // ── idempotency replay lookup (opt-in, gated on the header) ──────────────
    // Deliberately placed HERE: after the body parse (we hash the parsed body,
    // so the 256 KiB cap, the spawn limiter and the malformed-JSON error shape
    // are all untouched) but BEFORE the runtime checks, the inline-image build
    // (which can block for minutes), lookupTemplate and the credit gate.
    // Anywhere later and a retry gets 402/404/502 instead of its sandbox.
    //
    // Query params are part of the fingerprint: wait_for_state /
    // wait_timeout_ms change create semantics but live outside the body.
    const requestHash = idemKey
      ? sha256hex(canonicalJson({
          b: c.get('runnerCreate')?.hashBody ?? asSent ?? raw,
          q: { s: c.req.query('wait_for_state') ?? null, t: c.req.query('wait_timeout_ms') ?? null },
        }))
      : '';
    // Returns the replay Response, or null when the key points at a corpse (a
    // purged / deleted / failed-start sandbox). Never return a corpse: a retry
    // loop would be wedged on a dead box until the 24 h TTL.
    const resolveReplay = async (sandboxId: string, stored: Record<string, unknown> | null) => {
      const [row] = await db.select({
        id: sandboxes.id, name: sandboxes.name, state: sandboxes.state,
        hostId: sandboxes.hostId, deletedAt: sandboxes.deletedAt, expiresAt: sandboxes.expiresAt,
      }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
      if (!row || row.deletedAt || TERMINAL_FAIL_STATES.has(row.state)) return null;
      const state = await maybeWait(c, row.id, row.state, raw.wait);
      // MANDATORY: /v1/sandboxes is not in the audit safety net's skip list, so
      // a mutation that returns without audit() lands an unaudited_mutation row.
      await audit(auth, 'sandbox.create.replayed', row.id, c);
      // expires_at as it is now: a PATCH since the first answer moved it.
      const lifetimeNow = row.expiresAt ? { expires_at: expiresAtJson(row.expiresAt) } : {};
      const replay = { ...(stored ?? { id: row.id, name: row.name ?? null, state, host_id: row.hostId }), ...lifetimeNow, id: row.id, state, replayed: true };
      return createWaitExpired(c, raw.wait, state)
        ? c.json({ ...replay, wait_timed_out: true }, 202, { 'Retry-After': '5' })
        : c.json(replay, 200);
    };
    // The template's read goes out beside the replay lookup below, not after
    // it: a caller that sends an Idempotency-Key paid the two in a row, and its
    // template is rarely in lookupTemplate's 5 s cache (prod 2026-11-03,
    // Kortix's creates: p_body 41 ms then p_template 41 ms). Only the read is
    // early: a replay still answers first, and the template is judged at its
    // own place (p_template). Used there only when raw.template is still the
    // name read here (a cell runtime, the default template or an image can
    // change it on the way).
    const tplEarlyKey = idemKey && typeof raw.template === 'string' && raw.template.trim() && !raw.image
      && !isDefaultTemplateRequest(raw.template) ? raw.template : null;
    // Mounted keyed name lookups already fetch the caps columns. Read that
    // row uncached for this request so the later caps gate need not ask twice.
    // Explicit ids and ordinary names retain their existing opening wave.
    const freshNamedCaps = !!(mountSpecs.length && tplEarlyKey && !tplEarlyKey.startsWith('tpl_'));
    const mountedOpening = freshNamedCaps ? await createOpening?.mounts?.(mountSpecs) : undefined;
    const tplEarly = tplEarlyKey ? (freshNamedCaps ? (mountedOpening ? createOpening!.template() : lookupFreshTemplate(tplEarlyKey, auth))
      : createOpening && createOpening.key === tplEarlyKey
        ? createOpening.template() : lookupTpl(tplEarlyKey)) : null;
    tplEarly?.catch(() => {}); // a replay or a refusal before p_template never reads it
    // For an explicit template id, BOTH read-only mount prerequisites can go
    // with the first template/key wave. Moving volume resolution alone leaves
    // the caps read as the same reply barrier. Caps stay fresh per request, not
    // in tplCache; a deprecated-id redirect uses the resolved template's later
    // read instead. Names/defaults/images keep their original lookup path.
    const resolvedVolumes: ResolvedVolumes = mountedOpening?.resolved ?? new Map();
    const requiredSpecs = mountSpecs.filter((s) => !isOptionalSpec(s));
    const mountReadId = mountSpecs.length && !raw.image && typeof raw.template === 'string'
      && raw.template.startsWith('tpl_') && !isDefaultTemplateRequest(raw.template) ? raw.template : null;
    const earlyMountCaps = mountReadId ? templateVolumeSupport(mountReadId) : null;
    earlyMountCaps?.catch(() => {});
    // Say in [create-timing] that these reads went early: a mounted create by
    // name passes every test and never gets here. No time, no phase moved.
    if (mountReadId) timing.charge('mount_wave', 0);
    let openingAffinity: { ids: string[]; read: Promise<Awaited<ReturnType<typeof volumeAffinityHosts>> | null> } | null = mountedOpening ? { ids: mountedOpening.ids, read: mountedOpening.read } : null;
    // Routing's org-scoped volume inputs do not depend on the template's ID.
    // A keyed named-template lookup can carry the same opening snapshot; caps
    // still wait for its resolved ID below (including deprecated redirects).
    // Keep builds/defaults on their ordinary path and preserve required-only
    // routing, so optional siblings never become forwarding barriers.
    if ((mountReadId || (mountSpecs.length && tplEarlyKey)) && directoryMatters()) {
      timing.charge('route_wave', 0);
      // Match routing's required-only choice. Optional siblings start at
      // prepare, not as extra response barriers on a forwarding/refusal path.
      const routingSpecs = requiredSpecs.length ? requiredSpecs : mountSpecs;
      if (!raw.root_volume && mountSpecs.every((s) => VOLUME_ID_RE.test(s.volume) && !s.ref)) {
        const ids = [...new Set(routingSpecs.map((s) => s.volume))];
        if (!mountedOpening) resolveMountVolumes(auth.orgId, routingSpecs, resolvedVolumes, ids);
        const read = openingVolumeAffinity(auth.orgId, routingSpecs, resolvedVolumes)!;
        read.catch(() => {});
        openingAffinity = { ids, read };
        // route_wave does not say this: it marks a read by name too.
        timing.charge('opening_wave', 0);
      } else {
        for (const s of routingSpecs) {
          if (resolvedVolumes.has(s.volume)) continue;
          const read = resolveVolume(auth.orgId, s.volume);
          read.catch(() => {}); resolvedVolumes.set(s.volume, read);
        }
      }
    }
    try {
    if (idemKey) {
      // Optimisation for the sequential-retry case only (it avoids taking the
      // advisory lock at all). Racy by construction: correctness lives in the
      // in-tx lookup + the unique index below.
      const hit = createOpening?.replay ? await createOpening.replay()
        : (await db.select().from(sandboxIdempotencyKeys).where(and(
          eq(sandboxIdempotencyKeys.orgId, auth.orgId),
          eq(sandboxIdempotencyKeys.actorKey, actorKey),
          eq(sandboxIdempotencyKeys.key, idemKey),
        )).limit(1))[0];
      if (hit) {
        if (hit.requestHash !== requestHash) {
          return c.json({
            error: 'this Idempotency-Key was already used with a different request body',
            code: 'idempotency_key_reused',
          }, 422);
        }
        const replay = await resolveReplay(hit.sandboxId, (hit.response as any) ?? null);
        if (replay) return replay;
        // Corpse. Do NOT delete the key here (pre-tx is racy) — the in-tx path
        // under the advisory lock deletes it and proceeds to a genuine create.
      }
    }
    // A runner create the wrapper passed as a replay was not expanded or
    // capped (runners/apiRunner.ts replayOnly): if its sandbox went between
    // the two lookups, it never becomes a create here. The retry plans afresh.
    if (c.get('runnerCreate')?.replayOnly) {
      return c.json({ error: 'the sandbox this Idempotency-Key created is gone; retry to create a new one', code: 'idempotency_replay_gone' }, 409);
    }
    // Replay missed (or pointed at a corpse) → this is a genuine create, so the
    // operator kill-switch applies after all.
    if (createDisabled) {
      return c.json({ error: 'sandbox creation is temporarily disabled', code: 'creation_disabled' }, 503);
    }
    // The residential proxy is for orgs that have paid (residentialGrants.ts
    // explains why a trial balance is not enough). After the replay, like the
    // credit gate, so a retry of a create that already succeeded gets its
    // sandbox; before the inline build, capacity and the row, so a refusal
    // costs nothing. No admin exemption: the host's grant re-check asks the same
    // question of the sandbox's org, so a box an admin made here for an org that
    // has not paid would only fail its web connections later.
    if (netPolicy?.residential && !(await residentialProxyPaidFor(auth.orgId))) {
      const e = new ResidentialProxyRequiresPayment();
      return c.json({ error: e.message, code: e.code }, 402);
    }
    // The deployment's residential spend ceiling (residentialBudget.ts): at it,
    // every grant is refused, so a new residential sandbox would only fail its
    // web connections. Same place as the payment rule, for the same reasons.
    if (netPolicy?.residential) {
      const e = await residentialBudgetRefusal();
      if (e) return c.json({ error: e.message, code: e.code }, 503);
    }
    // A TARGETED residential proxy's exit is looked up before anything is made
    // (residentialExit.ts): the sandbox's id is minted here, so the lookup asks the
    // provider for the very session the host's grant will carry. An exit outside the
    // ASN (or, with strict_target, the state or city) refuses the create. A browser's
    // sandbox is not looked up here: the browser checks its exit in its guest.
    let presetSbxId: string | null = null;
    let residentialExit: SandboxExit | null = null;
    if (netPolicy?.residential && hasTargeting(targetOf(netPolicy.residential)) && !serviceMeta?.browser_id) {
      presetSbxId = `sbx_${ulid()}`;
      const checked = await checkResidentialExit({ id: presetSbxId, orgId: auth.orgId, metadata: raw.metadata ?? null }, netPolicy.residential);
      if (checked?.refusal) {
        return c.json({ error: `residential_proxy: ${checked.refusal.message}`, code: checked.refusal.code, residential_exit: checked.exit }, 502);
      }
      residentialExit = checked?.exit ?? null;
    }

    // ── org secrets, attached in the same request that creates the box ───────
    //
    // ── WHY THIS IS VALIDATED HERE, SYNCHRONOUSLY, AND FAILS THE CREATE ──────
    // Placed with normalizeNetwork's validation and BEFORE capacity, credit,
    // template resolution and scheduling, for exactly the reason the network
    // policy is: the failure this design exists to kill is a sandbox that EXISTS
    // but cannot spend the credential it was created with. That box bills, holds
    // capacity, looks healthy, and 503s every request to the one host it was
    // created to reach — with nothing pointing back at the create. So every
    // refusal below happens before a row, a reservation or a build exists.
    //
    // ── AND WHY THE AUTHORIZATION CHECK CANNOT LIVE IN requiredScope() ───────
    // This route is graded `sandboxes:write`. `secrets:use` is the scope that
    // authorizes arming the egress proxy to write a credential onto a sandbox's
    // requests, and requiredScope() answers with ONE action and cannot see the
    // body — so adding `secrets:` to a create body would otherwise BYPASS the
    // secrets scope entirely, on a route every sandbox-writer already holds. The
    // check is therefore here, keyed on the body, and it is the same three-part
    // chain /v1/secrets applies (keyring → owner/admin → secrets:use).
    let attachSpecs: AttachSpec[] = [];
    let attachSet: ResolvedAttach[] = [];
    let attachPlaceholders: string[] = [];
    try {
      attachSpecs = parseAttachSpecs((raw as Record<string, unknown>).secrets);
    } catch (e: any) {
      if (e instanceof SecretInputError) return c.json({ error: e.message, code: e.code }, e.status);
      throw e;
    }
    if (attachSpecs.length > 0) {
      const denied = denySecretsMutation(c, auth);
      if (denied) return denied;

      const trustEnvConflicts = secretTrustEnvConflicts(raw.envVars);
      if (trustEnvConflicts.length) {
        return c.json({
          error: 'a sandbox with org secrets cannot override the host-managed TLS trust environment',
          code: 'secret_tls_env_conflict',
          conflicts: trustEnvConflicts,
        }, 409);
      }

      // Secret routing is a host-managed overlay, not a network posture. A
      // missing policy remains Platinum's ordinary default-open behavior; an
      // explicit allow-all remains allow-all; and an explicit lockdown remains
      // locked down except for the binding-derived exact destinations. The
      // composition is validated below without mutating `netPolicy`, which is
      // the tenant-owned base persisted on the sandbox row.

      try {
        // The CHEAP path, and deliberately not the decision. It runs unlocked so
        // a bad request is refused before a template is built or capacity is
        // reserved; the authoritative resolve happens inside the binding
        // transaction below, on rows held FOR UPDATE. Between the two, a
        // concurrent DELETE /v1/secrets/:id or routing PATCH can land — and a
        // billed, running sandbox bound to an erased or now-unplaceable
        // credential is precisely what attach-at-create exists to prevent.
        const opening = await createOpening?.secrets?.((raw as Record<string, unknown>).secrets);
        attachSet = opening && JSON.stringify(opening.specs) === JSON.stringify(attachSpecs)
          ? opening.rows : await resolveAttachSet(db, auth.orgId, attachSpecs);
        // Placeholders are minted NOW, before the transaction, so the set that
        // is VALIDATED is byte-identical to the set that is INSERTED. Deriving
        // the check from one set of tokens and the rows from another is how a
        // collision passes validation and then fails on the host.
        attachPlaceholders = attachSet.map(() => mintPlaceholder());
        assertAttachSetPlaceable(netPolicy, attachSet, attachPlaceholders);
        // Placeholder-mode secrets reach the guest as env vars holding their
        // placeholders, written into the same envVars every boot and exec path
        // reads (orgSecrets/placeholderEnv.ts). Merged HERE, before the env is
        // validated and copied into `body`, so the row, the create command's
        // boot env and the restore path's /etc/pt-env all carry them. A key the
        // caller also set is refused rather than silently overwritten.
        const placeholderEnv: Record<string, string> = {};
        attachSet.forEach((r, i) => { if (r.secret.mode === 'placeholder' && !r.fallbackFor) placeholderEnv[r.alias] = attachPlaceholders[i]; });
        for (const k of Object.keys(placeholderEnv)) {
          if (Object.hasOwn(raw.envVars, k)) throw new SecretInputError(placeholderEnvConflictMessage(k), 'env_name_conflict', 409);
        }
        if (Object.keys(placeholderEnv).length) raw.envVars = { ...raw.envVars, ...placeholderEnv };
      } catch (e: any) {
        if (e instanceof SecretInputError) {
          return c.json({ error: e.message, code: e.code, ...(e.detail ?? {}) }, e.status);
        }
        if (e instanceof PolicyCapError) {
          return c.json({ error: e.message, code: policyCapCode(e.cap), cap: e.cap, limit: e.limit, host: e.host ?? null }, 409);
        }
        throw e;
      }
    }

    // Runtime/base-layer contract. Validate against the registry; refuse a
    // registered-but-unimplemented runtime (fail-closed — never boot it as a
    // microVM). Default 'microvm'. Logic for other kinds is intentionally absent.
    const runtime = raw.runtime ?? DEFAULT_RUNTIME;
    if (!knownRuntime(runtime)) {
      return c.json({ error: `unknown runtime '${runtime}'`, known: Object.keys(RUNTIMES) }, 400);
    }
    if (!runtimeAvailable(runtime)) {
      return c.json({ error: `runtime '${runtime}' is registered but not yet supported`, code: 'runtime_not_implemented' }, 501);
    }
    // A CELL BELONGS TO A WORKER. Its storage is the worker's folder under the
    // org prefix (#825); without one it lands at the org ROOT and shares
    // deploy/current.json and every Durable Object with any other worker-less
    // cell in the org — the pre-#825 world, and a cell the Workers page cannot
    // even list. Malformed regardless of environment, so refused before the
    // operator gate below (found 2026-09-05: `worker` was optional).
    if (storageIsHostManaged(runtime) && typeof raw.worker !== 'string') {
      return c.json({ error: `runtime '${runtime}' needs a worker: pass "worker" — the folder its state lives in, 1-63 of [a-z0-9-]`, code: 'worker_required', runtime }, 400);
    }
    // OPERATOR GATE, default OFF, and it is what makes a deploy of this runtime
    // inert rather than live.
    //
    // `cell` is status:'available' in the registry and every host with PT_S3_*
    // advertises the `isolate` runner, so nothing else stands between a deploy
    // and a creatable cell except the absence of a template named pt-celld —
    // which is an accident, not a decision. This is the decision.
    //
    // Admins are NOT exempt: the point is that the runtime has not been
    // validated on a real host, and that is as true for an admin's sandbox as
    // for anyone's. One org can be switched on or off (cellRuntimeEnabled).
    if (storageIsHostManaged(runtime) && !cellRuntimeEnabled(auth.orgId)) {
      return c.json({
        error: `runtime '${runtime}' is not enabled in this environment`,
        code: 'runtime_not_enabled',
      }, 501);
    }
    // A cell joins its Worker's fleet and holds the gateway identity for the
    // Worker's folder: what /v1/workers guards with full access (scopes.ts
    // workerAccessAllowed). A key scoped to sandboxes cannot reach it here.
    if (storageIsHostManaged(runtime) && !workerAccessAllowed(auth)) {
      return c.json(workerScopeRefusal(auth, 'a cell'), 403);
    }
    // A Worker is a folder under the org's storage prefix; only a runtime whose
    // storage the host manages has one. Refused by name for anything else.
    const worker: string | null = typeof raw.worker === 'string' ? raw.worker : null;
    if (worker !== null && !storageIsHostManaged(runtime)) {
      return c.json({ error: `worker is only meaningful for runtimes that manage their own storage; runtime '${runtime}' does not`, code: 'worker_requires_cell', runtime }, 400);
    }
    // Before anything is created: an inline expose of celld's internal
    // listener is refused exactly as POST /:id/expose refuses it.
    const internalPort = celldInternalPortRefusal(runtime, (raw.expose ?? []).map((e) => e.port));
    if (internalPort) return c.json({ error: internalPort, code: 'celld_internal_port', runtime }, 400);
    // A runtime whose storage the HOST manages will not take storage settings
    // from the caller. Not a style rule: the runner reads its configuration
    // from the environment, so one of these entries is an instruction to ignore
    // the on-host gateway that scopes it to this org's prefix — either by
    // supplying a different credential or, worse, by moving the endpoint so the
    // request never reaches the gateway at all. See src/cellStorage.ts.
    //
    // The host-agent applies the managed values last and wins regardless. This
    // refusal exists so the caller is TOLD, rather than having their value
    // silently discarded and wondering why their bucket is empty.
    const rejectedEnv = rejectedCellEnvKeys(runtime, raw.envVars);
    if (rejectedEnv.length) {
      return c.json({
        error: `runtime '${runtime}' manages its own object storage; these envVars are not accepted: ${rejectedEnv.join(', ')}`,
        code: 'runtime_manages_storage',
        keys: rejectedEnv,
      }, 400);
    }
    // celld's timing knobs, within the bounds cellStorage.ts explains.
    const ttlRefusal = celldEnvValueRefusal(runtime, raw.envVars);
    if (ttlRefusal) return c.json({ error: ttlRefusal, code: 'celld_env_value' }, 400);
    // Refused here, in milliseconds, rather than by the guest after ~4 minutes
    // of boots that cannot succeed on any host.
    const oversizedEnv = oversizedGuestEnv(raw.envVars);
    if (oversizedEnv.length) return c.json(guestEnvTooLargeBody(oversizedEnv), 400);

    // Capabilities decided at CREATE rather than on a later route. Placed here
    // deliberately: before the inline-image build, which is real work — minutes
    // of it — that was previously done and then thrown away by the template
    // allowlist, with an error about templates rather than about the image the
    // caller asked for.
    const capRefusal = createCapabilityRefusal(runtime, { gpus: raw.gpus, image: raw.image, sshKeys: raw.ssh_keys });
    if (capRefusal) return c.json(capRefusal.body, capRefusal.status);
    if (raw.gpu_type && !raw.gpus) {
      return c.json({ error: 'gpu_type is only meaningful with gpus', code: 'bad_request' }, 400);
    }

    // A cell's runner is managed: no template means the cell runner template,
    // not the microVM default below (which cellTemplateRefusal would refuse).
    const cellTpl = defaultCellTemplate(runtime, raw.template, raw.image);
    if (cellTpl) raw.template = cellTpl;

    // Default template. No template (or the documented `pt-base` alias) means
    // "the default": a registered template of that name when this environment
    // has one, else the default image through the inline-image path below.
    // Runtimes that cannot boot an inline image keep the plain name lookup.
    // GET /v1/me's create_region (createRegion.ts) answers where this lands, for
    // the SDK's first burst: a change here changes that answer too.
    let defaultedImage = false;
    // The template came from the default request or an image spec the caller
    // sent, not from naming an org template. A `sandbox:<id>` key may boot
    // those (see the template confinement below the parent check).
    let platformTemplate = false;
    if (!raw.image && isDefaultTemplateRequest(raw.template)) {
      platformTemplate = true;
      const named = raw.template?.trim() || defaultTemplateName();
      // One org's own default (its defaultTemplate setting; none = exactly as
      // before): the same lookup, its own row first, then a global one, never
      // another org's. A name with nothing usable behind it falls through to
      // the environment's default. A bare ADMIN_TOKEN create has no org of its own.
      const orgOwn = isCrossOrgActor(auth) ? null
        : await resolveOrgDefaultTemplate(auth.orgId, orgDefaultTemplate(auth.orgId), lookupTpl);
      // The org's own template stays an org template for a sandbox-scoped key
      // (the confinement below the parent check), whoever made it the default.
      if (orgOwn?.orgId) platformTemplate = false;
      const registered = orgOwn ?? await lookupTpl(defaultTemplateName())
        ?? (named !== defaultTemplateName() ? await lookupTpl(named) : null);
      // A registered default that is still building answers as before (409
      // not ready); only a missing or dead one falls back to the image.
      if (registered && (registered.state === 'ready' || registered.state === 'building')) raw.template = registered.id;
      else if (RUNTIMES[runtime]?.capabilities.customImage) {
        raw.template = null;
        raw.image = { ...defaultImageSpec(), steps: [] };
        defaultedImage = true;
      } else raw.template = named;
    }
    // `pt-agents`, the template with the coding agents installed, resolves like
    // the default: a registered one if there is one, else its pinned image (agentRuns/image.ts).
    if (!raw.image && raw.template?.trim() === AGENTS_TEMPLATE && RUNTIMES[runtime]?.capabilities.customImage
      && agentRunsEnabled(auth.orgId, auth.role === 'admin')) {
      const registered = await lookupTpl(AGENTS_TEMPLATE);
      if (!registered || (registered.state !== 'ready' && registered.state !== 'building')) {
        raw.template = null;
        raw.image = agentsImageSpec();
      }
    }

    // Inline-image flow: build (or cache-hit) the template first, then fall
    // through to the normal sandbox-create path with the resolved template_id.
    // resolveImageSpecToTemplate hashes the spec → if `inline-<hash>` exists
    // and is ready, returns instantly; if building, waits; if missing, builds.
    if (raw.image) {
      if (raw.template) {
        return c.json({ error: 'pass either `template` or `image`, not both' }, 400);
      }
      const inlineSpec = { ...raw.image, region: raw.region };
      // spawnFewerRoundTrips: the inline template's read goes out now, beside
      // the credit gate's answer, from THE INLINE LOOKUP CACHE (api/templates.ts)
      // when it holds the row. Only the read is early: the gate below still
      // refuses first, and the build or any write waits for it.
      const inlineEarly = fewerRoundTrips ? import('./templates').then((m) => m.readInlineTemplate(inlineSpec, auth, 'cached')) : undefined;
      inlineEarly?.catch(() => {}); // a refusal by the gate never reads it
      // Credit gate BEFORE the inline-image build. resolveImageSpecToTemplate
      // runs podman on the shared build fleet, and this handler's own credit
      // gate (creditGateBlockReason, further down pre-tx) fires only AFTER the
      // build has already burned CPU — so an ENFORCED org at a $0/negative
      // balance could get a free inline build in front of the 402. Gate here
      // too, mirroring the dedicated build endpoints (api/templates.ts
      // buildCreditGate). Tombstone/suspension/over-limit are already refused by
      // the /v1 spend gate (server.ts) before this handler runs; this adds the
      // balance check it does not make. Enforcement off (default) → null → the
      // build proceeds and is metered, so default-settings callers are unchanged.
      if (auth.role !== 'admin') {
        const reason = await creditGateEarly;
        if (reason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
        if (reason === 'org_suspended') return suspendedResponse(c, auth.orgId);
        if (reason === 'insufficient_credits') {
          return c.json({ error: 'insufficient credits — add credits to create sandboxes', code: 'insufficient_credits' }, 402);
        }
      }
      const { resolveImageSpecToTemplate, InlineBuildFailedError, InlineSpecRejectedError, InlineBuildPendingError } = await import('./templates');
      // A build that misses the cache (the first default create on a new
      // install, 66 s p50 / 146 s p90) sends nothing while it runs, and Bun's
      // 60 s idleTimeout closed the connection mid-build: the caller saw a
      // dropped socket while the build went on. Hold the request open
      // for the build, and stop waiting before the held timeout does.
      const restoreIdle = suspendServerIdleTimeout(c.env, c.req.raw);
      try {
        let { templateId, cached } = await resolveImageSpecToTemplate(inlineSpec, auth,
          { waitTimeoutMs: INLINE_BUILD_WAIT_MS, read: inlineEarly });
        // A kept answer is re-checked by the by-id lookup the template is judged
        // with below (p_template, which then finds it in that lookup's cache):
        // a template gone, not ready or redirected since is read again, uncached.
        // A lookup that fails leaves the kept answer to p_template, whose own
        // lookup (a failure is never cached) then fails as it always did.
        if (cached) {
          const live = await lookupTpl(templateId).then((row) => ({ row }), () => null);
          if (live && (!live.row || live.row.id !== templateId || live.row.state !== 'ready')) {
            const { readInlineTemplate } = await import('./templates');
            ({ templateId } = await resolveImageSpecToTemplate(inlineSpec, auth,
              { waitTimeoutMs: INLINE_BUILD_WAIT_MS, read: readInlineTemplate(inlineSpec, auth, 'fresh') }));
          }
        }
        raw.template = templateId;
        platformTemplate = true;
      } catch (e) {
        const error = defaultedImage ? 'default template build failed' : 'inline-image build failed';
        // The build ran and failed: answer with its log, under a status whose
        // body reaches the caller (Cloudflare replaces a 502's body with its
        // own page). Anything else (no build host, the wait ran out) is ours.
        if (e instanceof InlineBuildFailedError) {
          const body = { error, template_id: e.templateId, build_logs: e.buildLogs };
          // 422 only for an image the caller sent: they can fix it. A build that
          // lost its host is ours and worth retrying (the SDKs retry a 503 that
          // says retryable). The platform's default image failing is ours too,
          // and would fail the same way again, so it says not to retry.
          if (!defaultedImage && !e.hostLost) return c.json({ ...body, code: 'image_build_failed' }, 422);
          return c.json({ ...body, code: 'image_build_unavailable', retryable: e.hostLost }, 503);
        }
        // The spec was refused before any build (400 floating_tag_rejected,
        // template_size_cap_exceeded): the same status and body a template
        // build route answers. The platform's default spec refused is ours.
        if (e instanceof InlineSpecRejectedError) {
          if (!defaultedImage) return c.json(e.body, e.status as any);
          return c.json({ error, code: 'image_build_unavailable', retryable: false, detail: e.body.error ?? e.message }, 503);
        }
        // The build is still running (or its row went away): nothing failed, and
        // a retry joins the build or starts it again. Say so in a status whose
        // body reaches the caller, with the pause the SDKs honour.
        if (e instanceof InlineBuildPendingError) {
          c.header('Retry-After', String(INLINE_BUILD_RETRY_AFTER_S));
          return c.json({
            error: 'the image is still building; retry the create',
            code: 'image_build_pending', retryable: true, retry_after: INLINE_BUILD_RETRY_AFTER_S,
            template_id: e.templateId, detail: e.message,
          }, 503);
        }
        return c.json({ error, detail: (e as Error).message }, 502);
      } finally {
        // Re-arms the held timeout from now, for the create that follows.
        restoreIdle(false);
      }
    }
    if (!raw.template) {
      return c.json({ error: 'one of `template`, `templateID`, or `image` is required' }, 400);
    }

    timing.mark('p_body');
    // Resolve template by name OR id (E2B SDK passes templateID, which may be either).
    // Org-scoped: by-name resolves to the CALLER's own-org row or a global one —
    // never a different org's same-named template (per-org names, #88).
    let tpl = await (tplEarly && raw.template === tplEarlyKey ? tplEarly
      : createOpening && raw.template === createOpening.key ? createOpening.template()
        : fewerRoundTrips ? lookupTemplateAhead(raw.template, auth, true) : lookupTemplate(raw.template, auth));
    if (!tpl) {
      // AUDIT IT. This 404 used to be silent: no audit row, no host event, no
      // sandbox row — so it was invisible to every dashboard and alert we have.
      // On 2026-07-27 that cost a real conclusion: asked whether anyone hits the
      // documented `pt-base` default (which exists in no org), the only evidence
      // available was "no template audit events" and "no creates with an
      // unresolvable template" — both vacuous, because a failed create writes
      // NOTHING.
      //
      // Recorded for MEASUREMENT, not paging: the action name deliberately does
      // not match the user_denied alert's patterns, because a mistyped template
      // is user error and paging on it would be noise — the same call already
      // made for auth.sign_in_failed. It makes "is anyone actually hitting the
      // documented default?" a query instead of a guess.
      fireForget('audit', audit(auth, 'sandbox.create.template_not_found', String(raw.template ?? ''), c));
      return c.json({ error: 'template not found', code: 'template_not_found', template: raw.template }, 404);
    }
    if (tpl.state !== 'ready') return c.json({ error: 'template not ready', state: tpl.state }, 409);
    // Org isolation (defense-in-depth, mainly for the by-id path): users can only
    // spawn from their own templates or globals (org_id IS NULL). Admins can spawn
    // anything. lookupTemplate already scopes by-name resolution, so a name can no
    // longer surface a foreign-org row here.
    if (auth.role !== 'admin' && tpl.orgId && tpl.orgId !== auth.orgId) {
      return c.json({ error: 'template not found', code: 'template_not_found', template: raw.template }, 404);
    }
    // A cell's RUNTIME declares a contract — a celld node, listening,
    // replicating to the bucket the host points it at — and the TEMPLATE is
    // what provides the binary that honours it. Nothing ties the two together
    // automatically, so `runtime: 'cell'` on a plain Ubuntu image would boot a
    // microVM running no celld at all, and every capability the registry
    // advertises for a cell becomes a lie the API is telling on its behalf.
    //
    // Refused here rather than left to fail later, because the later failure is
    // the quiet kind: the box boots, reports running, and answers nothing on its
    // port. See cellTemplateRefusal in src/cellStorage.ts.
    const tplRefusal = cellTemplateRefusal(runtime, tpl.name ?? raw.template);
    if (tplRefusal) {
      return c.json({ error: tplRefusal, code: 'runtime_template_mismatch', runtime }, 400);
    }
    // A live browser template's image holds a running Chromium and CDP proxy (browsers/liveImage.ts):
    // every sandbox restored from it continues their memory, so their address-space layout and their
    // user-space random state are the same in each. Only the browsers service creates from one (its
    // browser_id), whose guest decides what of that may serve; a sandbox of the caller's own from it
    // would hand it a copy to read. Admins included: the platform makes its builders elsewhere.
    if (liveBrowserTemplateRefusal(tpl, serviceMeta)) {
      return err(c, 403, 'template_reserved', 'this template is reserved for Platinum Browsers; create a browser with POST /v1/browsers');
    }
    // THE RUNNER IS PLATINUM'S. A by-name lookup ranks the org's own row first,
    // so an org template named pt-celld made every new cell of the org, in any
    // Worker, boot that image instead of celld: native code of the org's
    // choosing where the runtime promises Platinum's runner (runtimes.ts
    // tenantBoundary 'runner'), holding the Worker's storage grant and peered
    // with its other nodes. Building one needs Worker access (#3417); this
    // keeps the runner Platinum's even for a key that has it. Where the
    // platform has its own (global) runner, a cell gets that one. An
    // environment with no global runner (Dev builds its runners per org) keeps
    // the org's row.
    if (storageIsHostManaged(runtime) && tpl.orgId) {
      const managed = await lookupGlobalReadyTemplate(cellRunnerName(tpl.name ?? ''));
      if (managed) {
        const asked = String(raw.template ?? '').trim();
        if (asked && asked.toLowerCase() !== String(tpl.name ?? '').toLowerCase()) {
          return c.json({
            error: `a ${runtime} boots Platinum's managed runner (${managed.id}); this organization's template ${tpl.id} is not used for one`,
            code: 'cell_runner_managed', runtime, template: managed.id,
          }, 400);
        }
        tpl = managed;
      }
    }
    // Names this template's celld refuses to START with. Without this the cell
    // boots, celld exits on every restart, and nothing answers on :8080 — see
    // CELLD_REMOVED_ENV_KEYS. Only for a template whose celld refuses them: a
    // v0.3.0 cell still reads CELLD_VAR_X as env.X.
    // The lookup leaves the build spec out, so it is read only when a removed name
    // is actually in question.
    const removedEnv = celldRefusedEnvKeys(runtime, raw.envVars);
    const [celldSpec] = removedEnv.length
      ? await db.select({ buildSpec: templates.buildSpec }).from(templates).where(eq(templates.id, tpl.id)).limit(1)
      : [];
    const celldRefused = templateRefusesRemovedCelldEnv(celldSpec?.buildSpec) ? removedEnv : [];
    if (celldRefused.length) {
      return c.json({
        error: `celld refuses to start with ${celldRefused.map((r) => r.key).join(', ')}: ${celldRefused.map((r) => `${r.key} — ${r.instead}`).join('; ')}`,
        code: 'runtime_env_removed',
        keys: celldRefused.map((r) => r.key),
        instead: Object.fromEntries(celldRefused.map((r) => [r.key, r.instead])),
      }, 400);
    }
    // Parent resolution. The parent must be a live sandbox the CALLER can see,
    // which is what keeps a subtree inside one tenant: we match on org_id here
    // rather than trusting the id, so naming another org's sandbox is a plain
    // 404 (same shape as the template check above — never confirm existence).
    // Only the id is needed, so this is one indexed point lookup, not loadSbx.
    // Cycles need no check: a parent must already exist and parent_id is never
    // reassigned, so the graph can only ever be a forest.
    // A `sandbox:<id>` key may only create CHILDREN of the sandbox it is scoped
    // to. Without this, a scoped key could spawn free-floating sandboxes that
    // fall outside its own scope — compute it creates but can never see or
    // delete again. An explicit parent_id must match; an omitted one is filled
    // in rather than rejected, so the common call ("give me another box") does
    // the safe thing by default.
    const keyRoots = scopedSandboxIds(auth.scopes);
    if (keyRoots.length) {
      if (!raw.parent_id) {
        raw.parent_id = keyRoots[0];
      } else if (!keyRoots.includes(raw.parent_id)) {
        return c.json({
          error: `this API key is scoped to sandbox ${keyRoots.join(', ')} — a new sandbox must be its direct child`,
          code: 'sandbox_out_of_scope',
        }, 403);
      }
    }
    if (raw.parent_id) {
      const [parent] = await db.select({ id: sandboxes.id, templateId: sandboxes.templateId, orgId: sandboxes.orgId })
        .from(sandboxes)
        .where(and(
          eq(sandboxes.id, raw.parent_id),
          sqlExpr`deleted_at IS NULL`,
          auth.role === 'admin' ? sqlExpr`true` : eq(sandboxes.orgId, auth.orgId),
        ))
        .limit(1);
      if (!parent) return err(c, 404, 'parent_not_found', `parent sandbox ${raw.parent_id} not found`);
      // A `sandbox:<id>` key is handed to code inside one sandbox. Booting any
      // other private org template would open that template's baked files and
      // capture env to it. It may boot a global template, the default or an
      // image it specified, and its parent's own template; nothing else.
      if (keyRoots.length && auth.role !== 'admin' && tpl.orgId && !platformTemplate && tpl.id !== parent.templateId) {
        return c.json({
          error: `this API key is scoped to sandbox ${keyRoots.join(', ')} — a child may use a public template, an image, or its parent's template, not ${raw.template}`,
          code: 'template_out_of_scope',
        }, 403);
      }
      // A cap over the parent (its own or an ancestor's max_cost_usd) covers this child too:
      // a tree that reached its cap gets no new member.
      const capped = await childBudgetRefusal(c, auth.role === 'admin' ? parent.orgId : auth.orgId, raw.parent_id);
      if (capped) return capped;
    }
    // Mark this gen as in-use so the seed-baker keeps its warm snapshot baked
    // (use-driven resolution; see seedBaker DYNAMIC_*). Fire-and-forget — never
    // gate the spawn on it. Throttled twice: see bumpTemplateLastUsed.
    if (!fencedCreate) bumpTemplateLastUsed(tpl.id);

    // Spec defaulting: if the caller didn't send cpu/ram_mb/disk_gb, prefer
    // the WARM-POOL spec for this template name above the template's own
    // defaults. Rationale: pool VMs are built to one exact spec; if defaults
    // don't match, tryClaim never hits and every spawn cold-boots through
    // a 15-20s in-image startup — verified after a kortix-computer rebuild
    // bumped default_disk_gb to 8 (build-time ext4 sizing) while pool stays
    // at 4 (runtime), and every spawn missed the 6 warm VMs sitting full.
    // Template defaults remain authoritative for templates that don't have
    // a pool config, and any explicit caller spec always wins.
    const pool = snapshotConfigForTemplate(tpl.name, tpl.id, tpl.orgId);
    const body = {
      ...raw,
      cpu:     raw.cpu     ?? pool?.cpu   ?? tpl.defaultCpu     ?? 1,
      ram_mb:  raw.ram_mb  ?? pool?.ramMb ?? tpl.defaultRamMb   ?? 512,
      disk_gb: raw.disk_gb ?? pool?.diskGb ?? tpl.defaultDiskGb ?? 2,
    };
    // Only a create that waits for running exposes its ports (after the wait, below): such a create's
    // http exposures ride its INSERT (createExposures). One that does not wait exposes nothing, as before.
    const createWaitsForRunning = waitTargetOf(c, body.wait) === 'running';
    // Retention clamp (offload, not delete). auto_archive_days resolved in the
    // CreateBody.transform above (persistent default 7, ephemeral 7, or an
    // explicit caller value) is capped here to the org's retention max — which
    // orgLimits() has already hard-clamped to the 30d platform ceiling, so no
    // second Math.min is needed. An org can LOWER its max via
    // limits.org_overrides[orgId].maxRetentionDays; it can never raise a box
    // past 30d. 0 ("never") is left as-is — a caller can still opt a box out of
    // auto-archive; we only cap the upper bound. This lives in the handler (not
    // the transform, where auto_stop_minutes is clamped) because it needs
    // auth.orgId, which the pure schema transform can't see.
    if (body.auto_archive_days > 0) {
      const orgRetentionMax = orgLimits(auth.orgId).maxRetentionDays;
      if (body.auto_archive_days > orgRetentionMax) body.auto_archive_days = orgRetentionMax;
    }
    // GLOBAL per-sandbox floor (boot-safety) — reject a too-tiny box for everyone before
    // the template-specific minimum below. Same reasoning: a box under the floor fails to
    // boot and looks like a platform bug.
    const under = belowSpecMin(body.cpu, body.ram_mb, body.disk_gb);
    if (under) return c.json({
      error: `${under.field}=${under.value} is below the minimum (${under.min}) a sandbox may be`,
      code: 'spec_below_minimum', field: under.field, requested: under.value, minimum: under.min,
    }, 400);
    // Refuse if the requested specs are below the template's minimums — we'd
    // rather 400 with a clear message than start something that immediately
    // OOMs / fills disk and looks like a platform bug.
    if (tpl.defaultCpu && body.cpu < tpl.defaultCpu) {
      return c.json({
        error: `cpu=${body.cpu} is below the template minimum (${tpl.defaultCpu})`,
        code: 'below_template_minimum', field: 'cpu', template: tpl.name, requested: body.cpu, minimum: tpl.defaultCpu,
      }, 400);
    }
    if (tpl.defaultRamMb && body.ram_mb < tpl.defaultRamMb) {
      return c.json({
        error: `ram_mb=${body.ram_mb} is below the template minimum (${tpl.defaultRamMb})`,
        code: 'below_template_minimum', field: 'ram_mb', template: tpl.name, requested: body.ram_mb, minimum: tpl.defaultRamMb,
      }, 400);
    }
    if (tpl.defaultDiskGb && body.disk_gb < tpl.defaultDiskGb) {
      return c.json({
        error: `disk_gb=${body.disk_gb} is below the template minimum (${tpl.defaultDiskGb})`,
        code: 'below_template_minimum', field: 'disk_gb', template: tpl.name, requested: body.disk_gb, minimum: tpl.defaultDiskGb,
      }, 400);
    }
    // Per-sandbox SIZE ceiling for the org's tier (max cpu/ram/disk of ONE sandbox).
    // Admins bypass (platform operator can provision anything). Enforced on the FINAL
    // resolved spec so inheriting a big template default can't bypass it either.
    const past = pastSchemaMax(body, !!raw.root_volume);
    if (past) return c.json(past, 400);
    if (auth.role !== 'admin') {
      const over = overSpecCap(auth.orgId, body.cpu, body.ram_mb, body.disk_gb, !!raw.root_volume);
      if (over) return c.json({
        error: `${over.field}=${over.value} exceeds your plan's per-sandbox limit (${over.cap}) — request a smaller sandbox or ask the operator to raise your tier`,
        code: 'spec_over_tier_cap', field: over.field, requested: over.value, cap: over.cap,
      }, 400);
    }

    // The org's GPU access (gpu.ts). Cluster-wide capacity (gpu_total - gpu_allocated)
    // is the scheduler's, so this is an access gate, not a quota.
    if (body.gpus > 0) {
      const refused = await gpuAccessRefusal({ orgId: auth.orgId, gpus: body.gpus }, auth.role === 'admin');
      if (refused) return c.json(refused, 403);
    }

    // The org's burst RAM grant for this create (BURST RAM, below the warm-snapshot locality): not for a
    // service's create (a browser keeps its size) or a warm-pool fill, nor a GPU or non-microVM sandbox
    // (burstRamMbForCreate). 0: none.
    const ramGrantMb = serviceMeta || poolMark ? 0 : burstRamMbForCreate(auth.orgId, tpl, body.ram_mb, body.gpus, runtime);

    // Resolve effective region to a PUBLIC region (eu-west, …) so placement can
    // fall back across all the datacenters in it — a template pinned to one DC
    // no longer 503s when that DC is full (QA #6). Caller's body wins (rejected
    // if unknown); else inherit the template's region, mapped up to its public
    // region; else null = anywhere. The scheduler expands the public region to
    // its DC set.
    if (body.region && !isPublicRegion(body.region) && !isKnownDatacenter(body.region)) {
      return c.json({ error: `unknown region '${body.region}'`, valid_regions: regionKeys() }, 400);
    }
    // A volume the create mounts that lives in another region decides the
    // region: no host here can mount it. Unasked, the create goes there (the
    // forward below); asked for a different region, it is refused with where
    // the volume is rather than a not-found the caller cannot fix by retrying.
    timing.mark('p_template');
    // An optional mount (required: false) decides the region only for a create
    // whose every mount is optional: beside a required one it would move the
    // box away from that one's volume. Where it cannot go, it is held failed
    // with volume_in_other_region instead of refusing the create.
    // Whether the template's agent takes volumes: it needs only the template,
    // so it is asked now, beside the volume reads, and judged before any mount
    // is prepared (a prepare may create a subdir). It was one more round trip
    // in a row on every mounted create.
    const tplSupportRead = mountSpecs.length
      ? (freshNamedCaps && raw.template === tplEarlyKey && hasFreshTemplateObservation(tpl)
        ? Promise.resolve(volumeSupportFromCaps(tpl.guestCaps, tpl.guestCapsAt))
        : earlyMountCaps && tpl.id === mountReadId ? earlyMountCaps : templateVolumeSupport(tpl.id)) : null;
    tplSupportRead?.catch(() => {});
    // Routing can reuse its first org-scoped rows. prepareOne still refreshes
    // the head through the unchanged departing-writer snapshot below.
    let volHome = !mountSpecs.length ? null
      : requiredSpecs.length ? await mountsHomeElsewhere(auth.orgId, requiredSpecs, resolvedVolumes)
        : await mountsHomeElsewhere(auth.orgId, mountSpecs, resolvedVolumes);
    const volHomeOptional = !requiredSpecs.length;
    if (volHome && volHomeOptional) {
      const asked = normalizeToPublicRegion(body.region);
      if ((asked && asked !== volHome.entry.region) || c.req.header(PROXY_HEADER) === '1') {
        // Not forwarded: every optional mount whose volume is elsewhere is
        // held by its own prepare (throwIfElsewhere: volume_in_other_region).
        volHome = null;
      }
    }
    if (volHome) {
      const asked = normalizeToPublicRegion(body.region);
      if ((asked && asked !== volHome.entry.region) || c.req.header(PROXY_HEADER) === '1') {
        const e = volumeInOtherRegion(volHome.entry, volHome.asked);
        return err(c, e.status, e.code, e.message, e.extra);
      }
    }
    const effectiveRegion = normalizeToPublicRegion(body.region) ?? volHome?.entry.region ?? normalizeToPublicRegion((tpl as any).region) ?? null;

    // Host pool. Normalized so 'general' is the same request as no pool, and
    // the fallback is only meaningful (and only stored) alongside a pool.
    const askedPool = normalizePool(body.pool);
    if (!askedPool && body.pool_fallback) {
      return c.json({ error: 'pool_fallback is only meaningful with a pool', code: 'bad_request' }, 400);
    }
    // THE ORG'S DEFAULT POOL (orgDefaultPool, off unless granted): a create that names no pool at all goes to the
    // org's granted default pool when it has room, else the general fleet ('any': a default never refuses a create).
    // Its warm-pool fills (poolMark) follow it, so pooled sandboxes sit where its creates would. Not a browser's
    // sandbox (its own placement, browsers/preferHosts.ts), a runner's (runners.host_pool), or a cross-org actor's;
    // a caller that names 'general' keeps the general fleet.
    const defaultPool = body.pool === undefined && !serviceMeta && !c.get('runnerCreate') && !isCrossOrgActor(auth)
      ? orgDefaultPool(auth?.orgId) : null;
    const reqPool = askedPool ?? defaultPool;
    const reqPoolFallback = askedPool ? (body.pool_fallback ?? 'any') : defaultPool ? 'any' : null;
    // A runner create's pool is runners.host_pool, which every org's runner VMs may use (runners/apiRunner.ts).
    if (reqPool && !isCrossOrgActor(auth) && !orgMayUsePool(auth?.orgId, reqPool) && c.get('runnerCreate')?.pool !== reqPool) {
      return c.json({
        error: `host pool '${reqPool}' is not enabled for this organization`,
        code: 'pool_not_enabled',
        pool: reqPool,
        hint: 'dedicated host pools are enabled per organization — ask support to enable it, or omit pool to use the general fleet',
      }, 403);
    }

    // A REGION IS OPT-IN PER ORG. A new region has one host and no second
    // control plane long before it is ready for anyone's production traffic, so
    // "this control plane can place there" and "this customer should be placed
    // there" are different questions. The home region needs no grant — every
    // caller that existed before the second region must keep working untouched,
    // and that includes a create that names no region at all.
    //
    // The bare ops token is exempt through isCrossOrgActor — the single
    // definition of "may act outside one org", reused rather than re-inlined. It
    // has no org whose grants could be consulted, and the suites that prove a
    // region works run under it.
    // CHECK WHERE IT WILL LAND, NOT WHAT WAS ASKED FOR. A create that names no
    // region lands in the region of the control plane serving it, so on a
    // REGIONAL control plane an ungranted org could simply omit the field and be
    // placed there anyway — and the regional endpoint is exactly the one an
    // ungranted org would find. Resolve the landing region first.
    //
    // On a single-region deployment PT_REGION is unset, this resolves to null,
    // and the check does not run at all: nothing changes for anyone who has only
    // ever had one region.
    const landingRegion = landingRegionFor(effectiveRegion, PT_REGION);
    if (landingRegion && !isCrossOrgActor(auth) && !orgMayUseRegion(auth?.orgId, landingRegion)) {
      return c.json({
        error: `region '${landingRegion}' is not enabled for this organization`,
        code: 'region_not_enabled',
        region: landingRegion,
        hint: 'regions are enabled per organization — ask support to enable it, or omit the region to use the default',
      }, 403);
    }

    // THE REGION OWNS THE CREATE. A caller who asks for a region this control
    // plane does not serve — directly, or through a template that lives there —
    // used to get a no-capacity refusal, because resolveRegionToDatacenters
    // yields that region's datacenters and this region's `hosts` table has none
    // of them. The caller did nothing wrong; the request simply arrived at the
    // wrong control plane.
    //
    // Forward it instead. The target authenticates the same credential (api_keys
    // and bauth_session are global), applies the same grant, and answers with its
    // own api_url so the handle pins there — which is what makes one endpoint
    // work for a caller who should never have to know a region exists.
    //
    // Ordered AFTER the grant check on purpose: an org without a grant is
    // refused here rather than at the far end, so a region it cannot use never
    // sees its traffic. The loop guard is the same header the per-sandbox proxy
    // uses; a request that arrives carrying it is served locally or fails
    // legibly rather than bouncing between two control planes.
    if (!servedHere(landingRegion) && c.req.header(PROXY_HEADER) !== '1') {
      const origin = apiOriginForRegion(landingRegion);
      if (origin) return forwardCreateToRegion(c, origin, landingRegion);
    }
    if (body.gpu_type) {
      const refused = await gpuTypeRefusal(body.gpu_type, {
        region: effectiveRegion, pools: poolTiers({ pool: reqPool, poolFallback: reqPoolFallback }), pinned: tpl.hostId ?? null,
      });
      if (refused) return c.json(refused, 400);
    }

    // Can a host in that region READ this template? A host materializes only
    // from its own region's bucket, so a template built elsewhere is invisible
    // there until it has been copied (templateResidency.ts). Refuse here with
    // the fix in the message, rather than place a sandbox that dies at
    // materialize. Inert until a region declares its own bucket.
    timing.mark('p_volhome');
    const residency = await residencyFor(
      { id: tpl.id, manifestS3Key: tpl.manifestS3Key ?? null, manifestS3Bucket: tpl.manifestS3Bucket ?? null, region: tpl.region ?? null },
      effectiveRegion,
    );
    if (!residency.resident) {
      // Ask for the copy ourselves (templateResidency.ts requestResidency): a
      // client that places by region must not need an operator for every
      // template it builds. The copy runs in the background, so the answer is
      // still a 409 — `replicating` with a retry hint — and the same request
      // succeeds once the copy lands. Only a control plane that cannot copy
      // (legacy template, or it lacks one of the buckets) keeps the old answer.
      const auto = fencedCreate ? 'unavailable' : requestResidency(
        { id: tpl.id, manifestS3Key: tpl.manifestS3Key ?? null, manifestS3Bucket: tpl.manifestS3Bucket ?? null, region: tpl.region ?? null },
        residency,
      );
      const copying = auto === 'queued' || auto === 'copying' || residency.state === 'replicating';
      const state = copying ? 'replicating' : residency.state;
      if (copying) c.header('Retry-After', String(TEMPLATE_COPY_RETRY_AFTER_S));
      return c.json({
        error: copying
          ? `template ${tpl.id} is being copied to region '${residency.region}' — retry shortly`
          : state === 'failed'
            ? `template ${tpl.id} failed to copy to region '${residency.region}': ${residency.error ?? 'unknown error'}`
            : `template ${tpl.id} is not available in region '${residency.region}' yet`,
        code: 'template_not_resident',
        template: tpl.id,
        region: residency.region,
        state,
        ...(copying ? { retry_after_s: TEMPLATE_COPY_RETRY_AFTER_S } : {}),
        hint: copying
          ? 'retry the same request; the copy runs on its own'
          : state === 'failed'
            ? `retry after ${Math.round(FAILED_RETRY_MS / 1000)}s to copy again, or create in the template's home region`
            : `POST /internal/admin/templates/${tpl.id}/replicate?region=${residency.region} on that region's control plane, or create in the template's home region`,
      }, 409);
    }
    // The bucket the spawn payload names: the home bucket at home, the regional
    // copy's bucket elsewhere. Falls back to the column (possibly NULL → the
    // host's own bucket) exactly as before on a single-bucket deployment.
    const manifestBucketForPlacement = residency.bucket ?? tpl.manifestS3Bucket ?? null;

    // Everything below — cap check, warm-claim attempt, cold-boot placement +
    // INSERTs — happens inside ONE transaction with a per-org advisory lock.
    // The lock serializes concurrent same-org spawns so:
    //   - cap check + INSERT can't race past the cap (was TOCTOU before)
    //   - inflight check + INSERT same story
    //   - the host capacity claim, sandbox row, and host_commands enqueue are
    //     atomic — a crash mid-handler used to leak host capacity for ~10s
    //     until the reconciler reclaimed it.
    // Side effects (vsock writeFile, audit, webhook) run AFTER commit to keep
    // the tx short. withRetry handles 40P01 deadlocks from concurrent
    // hosts-row locking between the scheduler and other writers.
    // Prepaid-credit gate — PRE-tx deliberately. Running it inside the spawn
    // transaction poisoned the tx on a transient query error: the fail-open
    // catch returned false, but Postgres had already aborted the tx, so every
    // later statement died with 25P02 and withRetry (which only retries
    // 40001/40P01) surfaced a 500. Outside the tx the fail-open is genuinely
    // open, and the gate needs no lock — the reaper's grace window covers the
    // gate-then-debit race. Strict at <= 0 for NEW spend; admin exempt;
    timing.mark('p_residency');
    // internal orgs + allowlist scoping live inside creditGateBlockReason,
// which also refuses a soft-deleted org outright.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    // The early answer stands unless this request has run long enough (an inline
    // image build) for the balance to have moved since: then ask again.
    // With fewerRoundTrips the early answer is judged once it has arrived (its
    // send time comes with it) and is never reused past CREDIT_GATE_REUSE_MS of
    // that send; an older one asks again, through the cache, which serves
    // nothing older either.
    const gateReason = auth.role !== 'admin'
      && await (fewerRoundTrips
        ? creditGateEarly.then((r) => (Date.now() - creditGateAsked < CREDIT_GATE_REUSE_MS ? r : creditGateCached(auth.orgId)))
        : Date.now() - creditGateAsked < CREDIT_GATE_REUSE_MS ? creditGateEarly : creditGateBlockReason(auth.orgId));
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, auth.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to create sandboxes', code: 'insufficient_credits' }, 402);
    }

    timing.mark('p_credit');
    // The org's sandbox warm pool (sandboxPool.ts; limits.org_overrides[org].sandboxWarmPool, off unless
    // granted): a plain create (poolRefusal) of this control plane's own region notes its bucket and takes a
    // ready sandbox of it, answering at once. None ready, no room, or any refusal: the regular path below.
    const poolOwnRegion = PT_REGION ? normalizeToPublicRegion(landingRegionFor(null, PT_REGION)) : null;
    const poolBucketRegion = effectiveRegion ?? poolOwnRegion;
    const poolQuery = Object.keys(c.req.query()).some((k) => k !== 'wait_for_state' && k !== 'wait_timeout_ms');
    if (!poolMark && !serviceMeta && sandboxWarmPoolGranted(auth.orgId)
      && (!poolOwnRegion || poolBucketRegion === poolOwnRegion)
      && !poolRefusal(createJson as Record<string, unknown>, { idempotencyKey: !!idemKey, service: false, query: poolQuery })
      && !mountSpecs.length && !netPolicy && !attachSet.length && !askedPool && !worker && runtime === DEFAULT_RUNTIME && !body.gpus
      // A parent the handler set (a sandbox-scoped key's create is born a child of its scope root): the claim
      // writes no parent, so such a create takes the regular path, or its key could not see what it made.
      && !body.parent_id) {
      const bucket = { templateId: tpl.id, cpu: body.cpu, ramMb: body.ram_mb, diskGb: body.disk_gb, region: poolBucketRegion };
      noteDemand(auth.orgId, bucket);
      // An org with windows only has nothing pooled outside them: no claim, so no admission lock taken for nothing.
      // Only as many claims at once as the keeper last found ready (sandboxPool.ts claimSlot): the rest go on at once.
      const slot = claimMayFind(auth.orgId, bucket, Date.now()) ? claimSlot(auth.orgId, bucket) : null;
      let claimed: Awaited<ReturnType<typeof claimPooledSandbox>> = null;
      // A claim that fails may still have taken a pooled sandbox for this org (its answer lost): from the
      // moment it is sent this create may exist (createCommit). One that answers "none" took nothing.
      let claimFailed = false;
      // Given back on every way out, a throw while the claim's own inputs are read included.
      if (slot) try {
        const caps = effectiveOrgPool(auth.orgId, await createSupply());
        poolClaimSent = true; createCommit.sent = true;
        claimed = await claimPooledSandbox(auth.orgId, bucketKey(bucket), {
          name: body.name ?? null, metadata: body.metadata ?? {}, createdBy: auth.userId ?? null,
          autoStopMinutes: body.auto_stop_minutes ?? null, autoArchiveDays: body.auto_archive_days ?? null,
          autoDeleteDays: body.auto_delete_days ?? null, autoResume: body.auto_resume ?? true, expiresAt: ttlExpiresAt,
          caps,
          withRoute: execRoutePrimeEnabled(auth.orgId),
        }).catch((e) => { claimFailed = true; console.warn(`[sandbox-pool] claim for ${auth.orgId} failed: ${(e as Error).message}`); return null; });
        if (!claimed && !claimFailed) { poolClaimSent = false; createCommit.sent = rootVolumeMade; }
      } finally { slot.done(!!claimed); }
      if (claimed) {
        timing.mark('pool_claim');
        // A row cached while it was pooled would answer the caller's first exec or files 404 (pooledBrowserSandbox).
        invalidateSbx(claimed.id);
        if (claimed.route) primeClaimedExecRoute(auth, claimed.id, claimed.route);
        kickSandboxPool();
        await audit(auth, 'sandbox.create', claimed.id, c);
        fireForget('webhook.sandbox.created.pool', webhookEmitterModule().then(({ fireWebhook }) =>
          fireWebhook(auth.orgId, 'sandbox.created', {
            sandbox_id: claimed.id, host_id: claimed.hostId, template: tpl.name,
            cpu: body.cpu, ram_mb: body.ram_mb, disk_gb: body.disk_gb, via: 'pool',
          })));
        const timingLine = timing.line();
        const poolTimingLog = `[create-timing] ${claimed.id} org=${auth.orgId} host=${claimed.hostId} pool ${timingLine}`;
        console.log(poolTimingLog);
        recordCreateTiming({ sandboxId: claimed.id, orgId: auth.orgId, hostId: claimed.hostId ?? '', line: timingLine });
        const region = poolBucketRegion ?? publicRegionForDatacenter(claimed.region);
        return c.json({
          id: claimed.id, name: body.name ?? null, state: 'running', host_id: claimed.hostId, via: 'pool',
          region, api_url: apiOriginForRegion(region), pool: claimed.pool, pool_fallback: claimed.poolFallback, placed_pool: claimed.placedPool,
          ...(ttlExpiresAt ? { expires_at: expiresAtJson(ttlExpiresAt) } : {}),
        }, 201);
      }
    }
    // Booting an existing volume as the root disk: its preparation is reads
    // only (the volume, its live mounts, its head), so it starts here, beside
    // the mounts' below, instead of after them. Only when every check the
    // root_volume block makes would pass; its answer, or its refusal, is
    // still judged there, after the mounts', so the same error wins.
    // `root_volume: true` makes a volume, so it still waits for the mounts.
    const rootAuthor = auth.apiKeyId ? { kind: 'api_key' as const, id: auth.apiKeyId, userId: auth.userId ?? null } : { kind: 'user' as const, id: auth.userId ?? null, userId: auth.userId ?? null };
    const rootVol = raw.root_volume ? await import('../vol/rootVolume') : null;
    const earlyRoot = (() => {
      if (!rootVol || !rootVolumeEnabled(auth.orgId) || mountSpecs.some((m) => m.mountPath === '/')) return null;
      let opt: ReturnType<typeof rootVol.parseRootVolumeOpt>;
      try { opt = rootVol.parseRootVolumeOpt(raw.root_volume); } catch { return null; }
      if (!opt || opt === true) return null;
      if (opt.volume !== c.get('rootVolumeGrant') && !mountScopeAllowed(auth, [{ readOnly: false }])) return null;
      const prep = rootVol.prepareRootMount(auth.orgId, opt, tpl as any, body.disk_gb, rootAuthor);
      prep.catch(() => {}); // judged in the root_volume block, or dropped with a refused mount
      return prep;
    })();
    // Each mount resolved to the image it will serve. Before the transaction:
    // it may take a gateway round trip (a missing subdir, a sub_path image).
    let preparedMounts: PreparedMount[] = [];
    // Optional mounts that could not be prepared (vol/optionalMounts.ts): held,
    // never a refusal. Those without a volume get no row and are answered
    // from here (serializeUnresolvedHold).
    let heldMounts: HeldMount[] = [];
    // The mounts of the attempt that committed (writeCreateMounts may hold optional ones).
    let cm = null as CreateMounts | null;
    let mountNeeds: { minVolV: number; volFingerprint: string | null; minVolChunkV?: number; minSharedfsV?: number; preferHostIds?: string[] | null; preferYieldsAtRamLine?: boolean } = { minVolV: 0, volFingerprint: null };
    // volumeAffinityHosts started beside the mounts' preparation (below).
    let earlyAffinity: { ids: string[]; hosts: ReturnType<typeof volumeAffinityHosts> } | null = null;
    if (mountSpecs.length) {
      try {
        // A template whose in-VM agent predates volumes would boot with the
        // volume never mounted and the guest writing to its rootfs. Refuse it
        // up front when a host has already reported its caps.
        const tplSupport = await tplSupportRead!;
        if (tplSupport === false && mountSpecs.every(isOptionalSpec)) {
          // Only optional mounts: the box boots without them, each held failed.
          const why = withCode(new VolConflict(409, 'template_lacks_volume_support', `template ${tpl.name ?? tpl.id} was built before volumes were available; build a new template from any image and create the sandbox from it`), 'template_lacks_volume_support');
          heldMounts = await Promise.all(mountSpecs.map((s) => holdFor(auth.orgId, s, why, mayWriteVolumes(auth))));
        } else if (tplSupport === false) {
          return err(c, 409, 'template_lacks_volume_support',
            `template ${tpl.name ?? tpl.id} was built before volumes were available; build a new template from any image (for example \`pt template build my-template --image ubuntu:24.04 --wait\`) and create the sandbox from it; see the Templates docs`,
            { template_id: tpl.id });
        }
        timing.mark('pm_tplcaps');
        // The placement hint (volumeAffinityHosts) needs only the volumes'
        // ids. Those the request already resolved (mountsHomeElsewhere,
        // settled promises: no round trip) start it beside the mounts'
        // preparation, where it went out after it: one round trip on every
        // create with mounts. Used when the prepared mounts name the same
        // volumes; asked again otherwise (a held optional mount dropped one).
        if (!raw.root_volume && !heldMounts.length && mountSpecs.every((s) => resolvedVolumes.has(s.volume))) {
          const vols = await Promise.all(mountSpecs.map((s) => resolvedVolumes.get(s.volume)!.catch(() => null)));
          if (vols.every((v) => v)) {
            const ids = [...new Set(vols.map((v) => v!.id))];
            const complete = openingAffinity && ids.length === openingAffinity.ids.length
              && ids.every((id) => openingAffinity!.ids.includes(id));
            const hosts = complete ? openingAffinity!.read.then((got) => got ?? volumeAffinityHosts(ids.map((id) => ({ vol: { id } }))))
              : volumeAffinityHosts(ids.map((id) => ({ vol: { id } })));
            hosts.catch(() => {}); // judged below, or dropped with a refused mount
            earlyAffinity = { ids, hosts };
          }
        }
        if (!heldMounts.length) {
          const set = await prepareMountSet(auth.orgId, mountSpecs, {
            subimageWaitMs: 20_000, mayCreateSubdirs: mayWriteVolumes(auth), openBehindHead: true, charge: (phase, ms) => timing.charge(phase, ms),
            resolved: resolvedVolumes,
          });
          preparedMounts = set.prepared;
          heldMounts = set.held;
          // An app's VM (apps/platform.ts; no request can set it).
          if (c.get('sharedWrites')) for (const p of preparedMounts) if (!p.readOnly) p.needsShared = true;
          // An optional mount on another object store than the required ones
          // cannot share their host: held failed, the create goes on. A volume
          // with no store (a shared volume is served by metad, not the host's
          // store) mounts on any host, as hostMountsWith reads it.
          const fp = (p: PreparedMount | undefined) => !p ? null : (p.vol.fsType === 'sharedfs' ? null : p.vol.storageConfigFingerprint) || null;
          const anchorFp = fp(preparedMounts.find((p) => !p.optional && fp(p)) ?? preparedMounts.find((p) => fp(p)));
          const mismatch = (p: PreparedMount) => !!anchorFp && !!fp(p) && fp(p) !== anchorFp;
          for (const p of preparedMounts.filter((q) => q.optional && mismatch(q))) {
            const why = withCode(new VolConflict(409, 'conflict', `volume ${p.vol.name} lives on a different object store than the sandbox's other volumes`), 'volume_store_mismatch');
            heldMounts.push(await holdFor(auth.orgId, { mountPath: p.mountPath, volume: p.vol.id, readOnly: p.readOnly, subdir: p.subPath, required: false, ...(p.share ? { share: p.share } : {}) }, why, mayWriteVolumes(auth)));
          }
          preparedMounts = preparedMounts.filter((p) => !p.optional || !mismatch(p));
          // A shared volume on a template whose guest agent predates shared
          // volumes (its caps, as observed, lack the share cap) and cannot be
          // moved onto the host's agent: the guest answers every share mount
          // 'unknown op'. Refused up front; an optional one is held failed and
          // the create goes on.
          if (preparedMounts.some((p) => p.sharedfs) && (await templateGuestShares(tpl.guestCaps)) === false) {
            if (preparedMounts.some((p) => p.sharedfs && !p.optional)) {
              return err(c, 409, GUEST_LACKS_SHARE as any, `template ${tpl.name ?? tpl.id}: ${GUEST_LACKS_SHARE_MSG}`, { template_id: tpl.id });
            }
            const why = withCode(new VolConflict(409, GUEST_LACKS_SHARE, GUEST_LACKS_SHARE_MSG), GUEST_LACKS_SHARE);
            for (const p of preparedMounts.filter((q) => q.sharedfs)) {
              heldMounts.push(await holdFor(auth.orgId, { mountPath: p.mountPath, volume: p.vol.id, readOnly: p.readOnly, subdir: p.subPath, required: false }, why, mayWriteVolumes(auth)));
            }
            preparedMounts = preparedMounts.filter((p) => !p.sharedfs);
          }
        }
        // With a root volume the placement is worked out once, below, over
        // all of them: two passes were four round trips in a row.
        if (!raw.root_volume) {
          const ids = new Set(preparedMounts.map((p) => p.vol.id));
          const same = earlyAffinity && ids.size === earlyAffinity.ids.length && earlyAffinity.ids.every((id) => ids.has(id));
          // A dropped early read is still awaited: no query outlives the request.
          if (earlyAffinity && !same) await earlyAffinity.hosts.catch(() => null);
          const affinity = same ? await earlyAffinity!.hosts : await volumeAffinityHosts(preparedMounts);
          mountNeeds = { ...mountPlacement(preparedMounts), preferHostIds: affinity.preferHostIds, preferYieldsAtRamLine: true };
        }
      } catch (e: any) {
        await earlyAffinity?.hosts.catch(() => null); // no query outlives the request
        if (e instanceof VolConflict) return err(c, e.status, e.code, e.message, e.extra);
        if (e instanceof VolPathError) return err(c, 400, 'bad_request', e.message);
        throw e;
      }
    }
    if (raw.root_volume) {
      if (!rootVolumeEnabled(auth.orgId)) return err(c, 404, 'not_found', 'root volumes are not enabled for this organization');
      if (mountSpecs.some((m) => m.mountPath === '/')) return err(c, 400, 'bad_request', 'root_volume and a volume mounted at / cannot be combined');
      try {
        const { parseRootVolumeOpt, prepareRootMount } = rootVol!;
        const opt = parseRootVolumeOpt(raw.root_volume)!;
        // Booting an EXISTING volume as the root disk reads and rewrites every
        // byte of it from a box the caller can exec in, so it needs what a
        // read/write mount of it needs: volumes:write. It needed nothing beyond
        // the sandboxes route gate, so a key with no volumes scope at all — the
        // `sandbox:<id>` credential handed to code inside a sandbox, or a plain
        // sandboxes:write key — could boot any unheld org volume (a named
        // persistent root disk, say) and read it, while the same key mounting
        // that volume at /data was refused. `root_volume: true` makes a NEW disk
        // from the template and reads nobody's data, so it is unchanged. The
        // one by-name boot this router makes itself — a fork or clone of a
        // root-volume sandbox the caller may already act on — names the volume
        // it just forked (asCaller's rootVolumeGrant), and is not a request
        // for someone else's disk.
        if (opt !== true && opt.volume !== c.get('rootVolumeGrant') && !mountScopeAllowed(auth, [{ readOnly: false }])) {
          return c.json({ error: 'booting an existing volume as the root disk needs the volumes:write scope', code: 'insufficient_scope', required: 'volumes:write' }, 403);
        }
        // `root_volume: true` makes and commits a volume here, before the spawn transaction: from now on a
        // re-send would make another one (createCommit.ts).
        if (opt === true) { rootVolumeMade = true; createCommit.sent = true; }
        preparedMounts = [await (earlyRoot ?? prepareRootMount(auth.orgId, opt, tpl as any, body.disk_gb, rootAuthor)), ...preparedMounts];
        // Placement goes where the volume's blocks are warm, like any mount.
        mountNeeds = { ...mountPlacement(preparedMounts), preferHostIds: (await volumeAffinityHosts(preparedMounts)).preferHostIds, preferYieldsAtRamLine: true };
      } catch (e: any) {
        if (e instanceof VolConflict) return err(c, e.status, e.code, e.message, e.extra);
        throw e;
      }
    }

    // Scratch disk (scratchDisk.ts): validated before placement so a copy from
    // another sandbox (scratch_from, a fork) prefers that sandbox's host, the
    // only place its file can be copied from.
    timing.mark('p_mounts');
    // A `sandbox:<id>` key reaches only its sandbox and its children (the
    // parent_id rule above); scratch_from must not reach past that, or code in
    // a box could copy any org sandbox's scratch disk into a child and read it.
    if (raw.scratch_from && keyRoots.length && !(await inScope(String(raw.scratch_from), keyRoots))) {
      return c.json({
        error: `this API key is scoped to sandbox ${keyRoots.join(', ')} — scratch_from must be that sandbox or one of its children`,
        code: 'sandbox_out_of_scope',
      }, 403);
    }
    let scratchReq: Awaited<ReturnType<typeof parseScratchCreate>> = null;
    try { scratchReq = await parseScratchCreate(auth.orgId, raw); }
    catch (e: any) {
      if (e instanceof ScratchError) return err(c, e.status, e.code, e.message);
      throw e;
    }
    // Placement reserves the scratch disk's full size on the host, beside the
    // root disk (scheduler.ts reconcileHostCapacity sums the same).
    const placeDiskGb = body.disk_gb + (scratchReq?.sizeGb ?? 0);
    if (scratchReq?.fromHostId) {
      const fromHost = scratchReq.fromHostId;
      // The scratch disk's source host is where its bytes are, not a cache:
      // that preference does not yield (preferYieldsAtRamLine off).
      mountNeeds = { ...mountNeeds, preferHostIds: [fromHost, ...(mountNeeds.preferHostIds ?? []).filter((h) => h !== fromHost)], preferYieldsAtRamLine: false };
    }

    type SpawnOutcome =
      | { kind: 'inflight_exceeded'; inflight: number; cap: number }
      | { kind: 'pool_exceeded';     resource: PoolResource; used: number; adding: number; cap: number }
      | { kind: 'insufficient_credits' }
      | { kind: 'no_capacity'; pinnedHostId: string | null; workerHost?: boolean }
      | { kind: 'policy_unsupported'; hostId: string }
      | { kind: 'owner_gone' }
      | { kind: 'secrets_unsupported'; hostId: string }
      | { kind: 'name_taken';        name: string }
      // Idempotency-Key hit resolved INSIDE the tx (concurrent duplicate). The
      // replay body is built post-tx: it runs maybeWait, which must never poll
      // while holding the per-org advisory lock.
      | { kind: 'replay'; sandboxId: string; stored: Record<string, unknown> | null }
      | { kind: 'idem_mismatch' }
      | { kind: 'cold';   sbxId: string; placement: { hostId: string; vsockCid: number }; useRestore: boolean; placedPool: string | null;
          // The placed host's region as this transaction saw it (undefined: not read).
          hostRegion?: string | null;
          // The http exposures the sandbox's INSERT carried (createExposures), for the answer once it runs.
          exposures?: CreateExposures | null;
          // RAM its placement reserved on its host beyond what its guest has: a burst RAM create placed at M on a
          // host without its capture (BURST RAM, landedRam), given back after the commit. 0: none.
          ramReleaseMb?: number };

    let outcome!: SpawnOutcome;
    let committedAudit: (() => Promise<void>) | undefined;
    let committedMountsRead: ReturnType<typeof sandboxMounts> | undefined;
    let committedSecretsRead: ReturnType<typeof sandboxSecretsState> | undefined;

    // Slot for the inline capacity recompute the scheduler wanted but must not
    // run from inside this transaction. schedule()/scheduleOnHost() hold the
    // request-pool connection this transaction reserved AND the per-org spawn
    // advisory lock; asking the same pool for the recompute's connection there
    // consumed the entire pool (1 holder + N-1 waiters on the same lock, zero
    // completions). The recompute runs below instead, after the transaction has
    // ended, and the whole admission is retried ONCE — same zero-recovery-window
    // behaviour for a leaked allocation, without the nested checkout.
    let deferral = newCapacityReconcileDeferral();
    // Exactly one extra attempt. A second leaked-allocation recompute cannot
    // find anything the first did not, and an unbounded loop under a spawn flood
    // is its own outage.
    let reconcileRetriesLeft = 1;
    // One more admission after pooled browsers made room (browsers/service.ts evictPooledFor), below.
    let poolEvictionsLeft = fencedCreate ? 0 : 1;

    const inflightExceeded = (inflight: number, cap: number) =>
      c.json({ error: `too many starts in flight (${inflight}/${cap}) — wait a few seconds, or ask the operator to raise PT_ORG_MAX_INFLIGHT`, inflight, cap }, 429);
    const poolExceeded = (resource: PoolResource, used: number, adding: number, cap: number) => {
      const unit = poolUnit(resource);
      return c.json({
        error: `org resource pool exhausted — ${used}/${cap} ${unit} in use, this sandbox needs ${adding} more. Stop some sandboxes or ask the operator to raise your tier.`,
        code: 'pool_exceeded', resource, used, adding, cap,
      }, 429);
    };

    // Decided once per request, so the in-flight admission below and the lock
    // decision inside the transaction (and its retries) always agree.
    const skipSpawnLock = !fencedCreate && auth.role !== 'admin' && shouldSkipSpawnLock(auth.orgId);

    // THE IN-FLIGHT CAP WHEN THE SPAWN LOCK IS SKIPPED. The in-transaction count
    // below is only race-free under the per-org lock: without it, concurrent
    // creates cannot see each other's uncommitted rows and all of them pass (40
    // of 40 admitted against a cap of 20 on the load lane). So a create that
    // skips the lock is admitted HERE instead, by one short statement on its own
    // connection that counts and records the admission atomically, and the
    // transaction never serializes on it. The admission is consumed by the
    // sandbox INSERT's own commit or given back in the finally below; a crashed
    // create's admission expires. See spawnInflightGate.ts.
    let inflightAdmissionId: string | null = null;
    let inflightAdmissionConsumed = false;
    // True when the admission below actually counted this create; false (the
    // statement failed and the gate let it through) keeps the in-tx count.
    let inflightGated = false;

    // Template-locality hint: extract the on-disk dir name from the
    // template's rootfsPath (".../<dirName>/rootfs.ext4") so the scheduler
    // can prefer hosts that already have the rootfs materialized. Saves
    // both the materialize delay AND replication storage cost across the
    // fleet — popular templates stay clustered on the hosts already
    // serving them; cold templates only land where actually needed.
    const preferTemplateDir = templateDirFromRootfsPath(tpl.rootfsPath);
    // Warm-snapshot locality: a stateful template forks sub-second ONLY on
    // a host that already carries its warm snapshot — anywhere else it
    // cold-boots for seconds. While a (re)baked snapshot propagates host by
    // host, this keeps spawns landing on the warm hosts instead of playing
    // the lottery. Resource shape must match the snapshot's, same gate the
    // restore path applies below.
    //
    // Read ONCE per request: every later gate uses this value, never a fresh
    // lookup. The resolver's maps change under a running request (a derive
    // publishes a stateful template's config from its background capture), and
    // a create that admitted terminally with no config then found one inside its
    // spawn transaction committed the sandbox and answered 500 (2026-11-13).
    // A create with env or secrets from an inline-image template cold-boots (templates.ts inlineCreateMayRestore).
    const mayRestore = inlineCreateMayRestore(tpl.name, Object.keys((body as { envVars?: Record<string, unknown> }).envVars ?? {}).length, attachSet.length);
    const poolPref = mayRestore ? snapshotConfigForTemplate(tpl.name, tpl.id, tpl.orgId) : undefined;
    const statefulMatch = !!poolPref?.stateful && cfgBool(K.STATEFUL_TEMPLATES)
      // A stateful cfg is resolved by id, so its templateId is tpl.id by
      // construction; re-assert before steering placement at its snapshot so
      // locality can never point a spawn at another org's warm host.
      && poolPref.templateId === tpl.id
      && poolPref.cpu === body.cpu && poolPref.ramMb === body.ram_mb && poolPref.diskGb === body.disk_gb;
    // BURST RAM (limits.org_overrides[org].sandboxBurstRamMb, config.ts sandboxBurstRamMbFor): a granted org's
    // create of less RAM than the grant's M gets a guest of M MiB ONLY when it restores its template's stateful
    // capture taken at M (seedBaker.ts burstSnapshotFor, `-ram<M>` or `-vcpu<N>-ram<M>`). Every other create keeps
    // the RAM it asked for: a cold boot's kernel initialises all of its RAM, so a 16 GiB cold boot costs that boot
    // time (Prod 2026-12-17: a create from a snapshot of such a guest went from 330-345 to 616 ms) for RAM the
    // create never asked for. So the burst is wanted here only for a create that would restore that capture: the
    // stateful capture of its exact shape, no mounts, not skipWarmPool, and not part of a create storm
    // (sandboxBurstStormed, the burst vCPUs' gate). Then the org admission, the host reservation and placement
    // count M (placeRamMb). Placed on a host that lacks the capture, it lands at the ask after all (landedRam in
    // the spawn transaction): its row, its host command and its host booking are the ask's (the M - ask the
    // reservation held is given back after the commit). The row records a landed M in burst_ram_mb, what every
    // host allocation and org pool sum counts (scheduler.ts GUEST_RAM_SQL); its ram_mb stays body.ram_mb, what
    // the API answers and what billing reads. No grant: placeRamMb is body.ram_mb.
    const ramBurst = ramGrantMb > 0 && statefulMatch && !body.skipWarmPool && preparedMounts.length === 0 && heldMounts.length === 0
      && !sandboxBurstStormed(c.get('createsInFlight') ?? 0)
      ? (() => {
        const vcpus = burstVcpusForTemplate(auth.orgId, tpl);
        const snapshotName = burstSnapshotFor(poolPref!.snapshotName, body.cpu, vcpus, ramGrantMb);
        return snapshotName ? { snapshotName, ramMb: ramGrantMb, vcpus: vcpus > body.cpu ? vcpus : 0 } : null;
      })()
      : null;
    const placeRamMb = ramBurst?.ramMb ?? body.ram_mb;
    // Whether the capture is what this create boots from where a host has it (the spawn's useRestore below,
    // less the per-host facts): a create with mounts, skipWarmPool or GPUs cold-boots the template rootfs
    // instead, so only a restoring create counts a host holding the capture as template-local
    // (scheduler.ts templateLocalityRank).
    const preferSnapshotRestores = statefulMatch && !body.skipWarmPool && preparedMounts.length === 0
      && heldMounts.length === 0 && !body.gpus;
    const preferSnapshotName = statefulMatch
      // A burst RAM create wants the capture taken at its RAM: the hosts that have it first, then those with the
      // capture at its burst vCPUs alone, then those with the plain one: what restores it at its ask where its burst
      // RAM does not land (scheduler.ts snapshotRank). Only a ranking, as for the plain one.
      ? (ramBurst
        ? [ramBurst.snapshotName, ...(ramBurst.vcpus ? [burstSnapshotName(poolPref!.snapshotName, ramBurst.vcpus)] : []), poolPref!.snapshotName]
        : poolPref!.snapshotName)
      : null;
    // A placeholder-mode secret needs a host that resolves guest-written
    // placeholders (v3); any other the header-mode floor (v2).
    const minSecretPolicyV = requiredSecretsWireV(attachSet.map((r) => (r.secret.mode === 'placeholder' ? 'placeholder' : 'header')));
    // THE BURST-SPREAD PICK (org setting schedBurstSpread, off by default;
    // scheduler.ts reserveSpread; flags.sched_burst_spread_adaptive takes it
    // only for a create that arrived while another of its org was in flight,
    // noteCreateArrival; its end() runs in the spawn transaction's finally below). Decided once per create. While on, this
    // create's placements count in each host's depth for every later pick of
    // this process until it settles below: when its spawn transaction ends.
    const arrival = noteCreateArrival(auth.orgId);
    const burstSpread = schedBurstSpreadEnabled(auth.orgId, arrival.inBurst) ? newBurstSpread() : null;
    // PER-ORG RAM OVERCOMMIT (org setting ramOvercommit, unset = 1; scheduler.ts
    // ramOvercommitOf). Decided once per create, so the early reservation, the
    // in-transaction placement and the refusal's diagnosis judge the same line.
    const ramOvercommit = orgRamOvercommit(auth.orgId);
    // BROWSERS PREFER HOSTS (browsers.prefer_hosts, browsers/preferHosts.ts): a browser create or a
    // warm-pool fill of an org with preferred hosts ranks them first (a fill keeping its bucket's floor
    // ranks the other hosts first instead). Only a ranking: the hosts placement may take are the same,
    // so a full, cordoned, draining or unhealthy preferred host is simply not one. Not over a volume's
    // own locality, nor for a Worker's cells. Unset (the default): nothing changes.
    const browserPrefer = serviceMeta && worker === null && !mountNeeds.preferHostIds?.length
      ? await browserPreferHostIds(auth.orgId, { floor: serviceMeta.hostFloor === true, region: effectiveRegion })
        .catch((e) => { console.warn(`[browsers] prefer hosts: ${(e as Error).message}; placing without it`); return null; })
      : null;
    // SANDBOXES PREFER HOSTS (limits.org_overrides[org].sandboxPreferHosts, sandboxPreferHosts.ts): a plain create
    // of the org's sandboxPreferHostsMinCpu vCPUs or more (2 at the least: a 1 vCPU create never) ranks its listed
    // hosts first, as a browser's preference does (its own warm-pool fills too, so claims sit there). Only a ranking,
    // never a fence. Not a browser's, a runner's, a Worker cell's or a cross-org actor's (as the org default pool),
    // nor over a volume's own locality. Unset (the default): one config read, nothing changes. With the org's
    // sandboxPreferHostsLone, a LONE create of any size takes it too (!arrival.inBurst: no other create of the org in
    // flight in this process); a create in a burst is judged by the minimum alone, exactly as without that setting.
    const sandboxPrefer = !serviceMeta && !c.get('runnerCreate') && !isCrossOrgActor(auth) && worker === null && !mountNeeds.preferHostIds?.length
      && sandboxPreferApplies(auth.orgId, body.cpu, !arrival.inBurst)
      ? await sandboxPreferHostIds(auth.orgId, body.cpu, !arrival.inBurst)
        .catch((e) => { console.warn(`[sandboxes] prefer hosts: ${(e as Error).message}; placing without it`); return null; })
      : null;
    // The unpinned placement request. ONE builder for the early reservation
    // below and the in-transaction schedule(), so the two can never ask for
    // different hosts.
    const unpinnedPlacement = (defer: CapacityReconcileDeferral | undefined, roomiest: string | null) => ({
      // The guest's RAM (BURST RAM above): what the host holds for it.
      cpu: body.cpu, ramMb: placeRamMb, diskGb: placeDiskGb,
      gpus: body.gpus, gpuType: body.gpu_type ?? null, region: effectiveRegion, preferTemplateDir,
      preferTemplateId: tpl.id,
      // Only hosts that boot the guest kernel this template was built
      // with (guestKernel.ts). Null for templates from before it was
      // recorded: no constraint.
      guestKernel: tpl.guestKernel,
      preferSnapshotName, preferSnapshotRestores, minSecretPolicyV, runtime,
      ...mountNeeds,
      ...(browserPrefer ? { preferHostIds: browserPrefer } : sandboxPrefer ? { preferHostIds: sandboxPrefer } : {}),
      pool: reqPool, poolFallback: reqPoolFallback,
      deferCapacityReconcile: defer,
      burstSpread,
      ramOvercommit,
      ...(warmFill ? { excludeGpuHosts: true } : {}),
      // A Worker's first cell (a later one is pinned above) sets the host
      // every later one joins: it goes to the roomiest one, not where the
      // template already is nor where the queue is shortest (dev
      // 2026-10-20: a 93-99%-allocated host beside a 250 GB empty one).
      ...(worker !== null ? { preferTemplateDir: null, preferTemplateId: null, preferHostIds: roomiest ? [roomiest] : null } : {}),
    });
    // RESERVED BEFORE THE TRANSACTION (placement.reserve_before_spawn_tx).
    //
    // schedule() inside the spawn transaction takes the chosen host's row lock
    // with its UPDATE hosts and holds it until COMMIT, so every create placed on
    // that host waits for the one ahead of it to finish its writes and commit.
    // Prod 2026-10-28 ([create-timing], 30 min): schedule p50 519 ms / p90 3.7 s
    // on the one-host fast pool, 74-114 ms p50 elsewhere; a whole CI burst lands
    // on that one row. Run first as its own statement, the reservation is the
    // same SELECT .. FOR NO KEY UPDATE + UPDATE (so a burst still spreads: the next
    // create sees this allocation committed) but its lock ends when it returns.
    //
    // Only the unpinned path: no worker (its host comes from workerFleetHost
    // inside the transaction) and no host-pinned template. The vsock cid is
    // still drawn inside the transaction, so a collision retry re-draws it.
    // A create that does not commit gives the reservation back (below and in
    // the finally); one a crash strands is reclaimed by the reconciler, which
    // recomputes every host's allocation from its live sandboxes each cycle.
    const reserveEarly = !fencedCreate && cfgBool(K.SPAWN_RESERVE_BEFORE_TX) && worker === null && !tpl.hostId;
    // Plain required block mounts and optional share "node" requests on block
    // volumes (they run private) skip consulting the placed host. The
    // unchanged pass still owns its child scope, timeout probes, writer locks
    // and boot reads. Ownership transfers and initial holds retain
    // concrete-host external gates. No command precedes success.
    const terminalPrivateMounts = preparedMounts.length > 0 && heldMounts.length === 0
      && preparedMounts.every((p) => !p.sharedfs && (requiredPrivateMount(p) || (p.share === 'node' && p.optional))
        && !p.exclusive && p.mountPath !== '/' && p.vol.deleteWithSandbox === false);
    // Server-owned terminal gates: no external admission/reservation to release.
    // Only the existing capability-free first-attempt identity path, one pool.
    // A name is not an admission or host-identity input. Keep unnamed keyed
    // creates on the ordinary lookup path; unnamed unkeyed needs no name probe.
    let terminalGates = reserveEarly && skipSpawnLock && !!auth.apiKeyId && (!idemKey || !!body.name)
      && runtime === DEFAULT_RUNTIME && cfgBool(K.COLLAPSE_SPAWN_TX) && spawnAdmissionCap() > 0
      && requestPoolMax() >= 3 && poolTiers({ pool: reqPool, poolFallback: reqPoolFallback }).length === 1
      && !raw.parent_id && attachSet.length === 0 && !netPolicy && !scratchReq
      && ((preparedMounts.length === 0 && heldMounts.length === 0) || terminalPrivateMounts)
      && !poolPref
      // Its placement is one statement inside the transaction, chosen in SQL:
      // the burst-spread pick chooses in this process, so it takes the ordinary path.
      && !burstSpread
      // The GPU limit is counted inside the ordinary transaction (lockOrgGpus below).
      && !body.gpus;
    const terminalPool = terminalGates ? effectiveOrgPool(auth.orgId, await createSupply()) : null;
    // hosts.complete_pipelined: this org's boot completes in one round trip if its command is noted
    // (bootOrgHint.ts). A mounted create's completion carries its mounts: the ordinary path's.
    const notePipelined = !preparedMounts.length && !heldMounts.length && completePipelinedEnabled(auth.orgId);
    let early: { id: string; pool: string; facts?: ReservedHostFacts } | null | undefined;
    let earlyKept = false;
    // Set once a spawn transaction has begun; see the finally.
    let spawnTxBegan = false;
    let plainIdentityAttempt = false;
    let optimisticMounts = true;
    let optimisticMountAttempt = false;
    let keyOnlyTransaction = false;
    let gateRefusal: Response | null = null;
    let gateError: { error: unknown } | null = null;

    timing.mark('pre');
    try {
    // Both short, pre-transaction gates know their full inputs now. The first
    // host reservation can run beside the org admission, not a flight after it.
    // Join BOTH before judging a denial/error and record all acquired resources
    // first: the finally must return a late reservation or admission as well.
    // Ordinary denied requests never start a transaction; the bounded keyed
    // path below may hold only a SELECT, never a downstream write.
    // A plain keyed spawn may carry only its authoritative key SELECT while
    // these external autocommit gates run. Never hold a request connection
    // waiting on another when the spawn bound is disabled (or the pool is too
    // small). Secrets/policy/scratch/snapshot creates keep the late read wave.
    // Mounts retain their reservation requirements and locked write pass below.
    const overlapKeyGates = !!idemKey && !!auth.apiKeyId && !!body.name && reserveEarly && skipSpawnLock
      && cfgBool(K.COLLAPSE_SPAWN_TX) && spawnAdmissionCap() > 0 && requestPoolMax() >= 3
      && attachSet.length === 0 && !netPolicy && !scratchReq
      && !poolPref && !body.gpus;
    let gates: Promise<Response | null> | undefined;
    // Owned by the request, not a transaction callback: read-only backend and
    // connection retries must never acquire a second admission/reservation.
    const acquireGates = () => gates ??= (async (): Promise<Response | null> => {
      // The two halves of `reserve`, side by side, each timed to when it settled (timing.note: shown, not summed),
      // so a burst's reserve queue says which half it is: the org admission or the host reservation.
      const reserveT0 = performance.now();
      const settledAt = (name: string) => () => timing.note(name, performance.now() - reserveT0);
      // flags.create_gate_batch (gateBatch.ts): each half that queues behind two
      // of its kind in flight (per org, per host) goes out with the others queued
      // meanwhile, in one round trip. Decided once here, for both halves.
      const gateBatch = createGateBatchEnabled(auth.orgId);
      const [admission, reservation] = await Promise.allSettled([
        (async () => {
          if (!skipSpawnLock) return null;
          const pool = effectiveOrgPool(auth.orgId, await createSupply());
          settledAt('supply')();
          return admitInflight(auth.orgId, orgLimits(auth.orgId).inflight, {
            // The org's pool counts the guest's RAM (BURST RAM above).
            cpu: body.cpu, ramMb: placeRamMb, diskGb: body.disk_gb,
            maxTotalCpu: pool.maxTotalCpu, maxTotalRamMb: pool.maxTotalRamMb, maxTotalDiskGb: pool.maxTotalDiskGb,
          }, { batch: gateBatch });
        })().finally(settledAt('admit')),
        // An org with spawnFewerRoundTrips gets the reserved host's facts back
        // from the reservation itself (reservedFactsAttempt, in the transaction).
        (reserveEarly ? reserveHost({ ...unpinnedPlacement(undefined, null), ...(fewerRoundTrips ? { returnHostFacts: true } : {}), ...(gateBatch ? { gateBatch } : {}) })
          : Promise.resolve(undefined)).finally(settledAt('resv')),
      ]);
      if (reservation.status === 'fulfilled') early = reservation.value;
      const adm = admission.status === 'fulfilled' ? admission.value : null;
      if (adm?.admitted) {
        inflightAdmissionId = adm.id;
        inflightGated = adm.gated;
      }
      if (admission.status === 'rejected') throw admission.reason;
      if (adm && !adm.admitted) {
        if (adm.kind === 'pool') {
          auditPoolExceeded(auth, c, adm.resource, { resource: adm.resource, used: adm.used, adding: adm.adding, cap: adm.cap });
          return poolExceeded(adm.resource, adm.used, adm.adding, adm.cap);
        }
        return inflightExceeded(adm.inflight, adm.cap);
      }
      if (reservation.status === 'rejected') throw reservation.reason;
      if (reserveEarly) timing.mark('reserve');
      return null;
    })();
    if (!overlapKeyGates && !terminalGates) {
      const refusal = await acquireGates();
      if (refusal) return refusal;
    }
    const authoritativeKeyQuery = (tx: any) => tx.select({
      sandboxId: sandboxIdempotencyKeys.sandboxId,
      requestHash: sandboxIdempotencyKeys.requestHash,
      response: sandboxIdempotencyKeys.response,
    }).from(sandboxIdempotencyKeys).where(and(
      eq(sandboxIdempotencyKeys.orgId, auth.orgId),
      eq(sandboxIdempotencyKeys.actorKey, actorKey),
      eq(sandboxIdempotencyKeys.key, idemKey!),
    )).limit(1);
    // A throw before any downstream transaction work has started proves that
    // this optimized key-only transaction cannot have consumed the reservation.
    let firstAttempt = true;
    while (true) {
    // Reconciliation retries need a NEW reservation, including after a null
    // first result; only the first iteration reuses the joined wave above.
    if (reserveEarly && !terminalGates && !firstAttempt) {
      early = await reserveHost(unpinnedPlacement(undefined, null));
      timing.mark('reserve');
    }
    firstAttempt = false;
    // Bounded concurrency for the spawn transaction — see spawnAdmission.ts.
    // Wraps the ENTIRE transaction, not a part of it: what has to be bounded is
    // how many requests hold a pooled connection at once, and that begins at
    // BEGIN. Deliberately inside the retry loop so a deferred-recompute retry
    // re-admits rather than holding its slot across the recompute.
    //
    // A connection dropped before COMMIT was sent rolled the transaction back
    // on the server, exactly as a deadlock does: re-run it, as withRetry does
    // for 40P01. Prod 2026-11-03 18:07:30: a Kortix create lost its connection
    // (the PlanetScale idle close, ~10 an hour) inside this transaction and
    // answered 503 'database connection reset, retry' after 549 ms; 8 user
    // creates in 6 h. A drop once the body has returned may have committed
    // (only COMMIT's answer was lost), so that one still answers 503. The
    // terminal enqueue can send COMMIT before the body returns: fence retries
    // at that dispatch too, not just at callback completion.
    let spawnBodyDone = false;
    let spawnCommitDispatched = false;
    let spawnAttempts = 0;
    const spawnBody = <A extends unknown[], T>(fn: (...a: A) => Promise<T>) => async (...a: A): Promise<T> => {
      spawnBodyDone = false;
      spawnCommitDispatched = false;
      // A re-run follows only a proven rollback (alsoRetry below): nothing of the last attempt stands,
      // but a pool claim or a root volume made before this transaction does.
      createCommit.sent = poolClaimSent || rootVolumeMade;
      committedAudit = undefined;
      committedMountsRead = undefined;
      committedSecretsRead = undefined;
      const r = await fn(...a);
      spawnBodyDone = true;
      createCommit.sent = true;   // COMMIT follows: a drop from here may have kept the sandbox
      return r;
    };
    const spawnBurst = orgSpawnBurstQueue(auth.orgId);
    // slot_wait: the wait for a spawn slot (spawnAdmission.ts), so slot_begin
    // is left with the wait for a pool connection that BEGIN can go out on.
    try { await withSpawnSlot(() => { timing.mark('slot_wait'); return withRetry(async () => {
      // A classified admission SQL failure can fall back only after its entire
      // transaction has rolled back, never on a command/row/ambiguous COMMIT error.
      if (!terminalGates && terminalPool && !gates) {
        const refusal = await acquireGates();
        if (refusal) { gateRefusal = refusal; return; }
      }
      return pipelinedTransaction(db, spawnBody(async (tx: any) => {
      timing.mark('slot_begin');
      if (fencedCreate) {
        const fence = await lockRegionalCreate({
          select: tx.select.bind(tx), insert: tx.insert.bind(tx), update: tx.update.bind(tx),
        } satisfies Pick<DbTx, 'select' | 'insert' | 'update'>, fencedCreate);
        if (fence.resourceId) {
          outcome = { kind: 'replay', sandboxId: fence.resourceId, stored: null };
          return;
        }
      }
      const firstSpawnAttempt = ++spawnAttempts === 1;
      let openingKey: any[] | undefined;
      if (overlapKeyGates && !terminalGates) {
        keyOnlyTransaction = true;
        const [key] = inOrder(tx, [authoritativeKeyQuery(tx)]);
        // A gate refusal/error must win over a speculative key error, but no
        // pending query may outlive the transaction callback.
        const [gate, read] = await Promise.allSettled([acquireGates(), key]);
        if (gate.status === 'rejected') { gateError = { error: gate.reason }; throw gate.reason; }
        if (gate.value) { gateRefusal = gate.value; return; }
        if (read.status === 'rejected') throw read.reason;
        openingKey = read.value;
      }
      keyOnlyTransaction = false;
      spawnTxBegan = true;
      plainIdentityAttempt = false;
      optimisticMountAttempt = false;
      // Scoped to this transaction attempt, including retries.
      let attachedPolicy: NetworkPolicy | null | undefined;
      let tm: CreateMounts = { prepared: preparedMounts, held: heldMounts };
      cm = tm;
      // The placed host's row and the name-collision check are independent, so
      // they go out together on the transaction's connection (pipelined): one
      // round-trip latency instead of two, inside the per-org spawn lock.
      const placedReads = async (hostId: string) => {
        const reads = await Promise.allSettled([
        tx.select({
          region: hosts.region,
          // Create consumes only policy support, warm-snapshot presence and whether the
          // agent runs burst VMs (seedBaker.ts hostCanBurst). Do not transfer and parse
          // unrelated heartbeat inventories under the spawn lock. scheduler.ts
          // HOST_FACTS_RETURNING returns the same keys.
          metadata: sqlExpr`jsonb_build_object(
            'netPolicyV', ${hosts.metadata}->'netPolicyV',
            'snapshotTemplates', ${hosts.metadata}->'snapshotTemplates',
            'cpuBurstV', ${hosts.metadata}->'cpuBurstV'
          )`,
          secretPolicyV: hosts.secretPolicyV, pool: hosts.pool,
        })
          .from(hosts).where(eq(hosts.id, hostId)).limit(1),
        body.name
          ? tx.select({ id: sandboxes.id }).from(sandboxes).where(and(
              eq(sandboxes.orgId, auth.orgId),
              eq(sandboxes.name, body.name),
              sqlExpr`deleted_at IS NULL`,
            )).limit(1)
          : Promise.resolve([undefined] as Array<{ id: string } | undefined>),
        ]);
        // A name failure must not release the transaction while its host-facts
        // reply is still pending (or vice versa). Keep host-before-name errors.
        if (reads[0].status === 'rejected') throw reads[0].reason;
        if (reads[1].status === 'rejected') throw reads[1].reason;
        return [reads[0].value, reads[1].value] as const;
      };
      // An already reserved host is known before the keyed lookup. With no
      // spawn lock, CID, host facts and the optional name precheck can ride
      // behind that lookup as ordered statements. The partial unique index
      // still arbitrates concurrent names, just as on the late-read path.
      // Results belong to this attempt, never a cached host capability claim.
      let earlyPlacement: Promise<PromiseSettledResult<any>[]> | null = null;
      let earlyLockedSecrets: Promise<PromiseSettledResult<ResolvedAttach[]>> | undefined;
      let pendingSecretParents: Promise<unknown> | undefined;
      const startLockedSecrets = () => {
        if (!earlyLockedSecrets && attachSet.length && !GLOBAL_DB_IS_SEPARATE && cfgBool(K.COLLAPSE_SPAWN_TX)) {
          earlyLockedSecrets = Promise.allSettled([
            resolveAttachSet(tx, auth.orgId, attachSpecs, { forUpdate: true }),
          ]).then(([result]) => result!);
        }
      };
      let terminalPending: Promise<unknown> | undefined;
      let pendingSecretBindings: Promise<unknown> | undefined;
      try {
      if (terminalGates) {
        const pool = terminalPool!;
        const host = sqlExpr`nullif(current_setting('pt.spawn_host', true), '')`;
        const attempts = reserveHostStatements(unpinnedPlacement(deferral, null), sqlExpr`TRUE`, true);
        if (attempts.length !== 1) throw new Error('terminal create requires exactly one pool');
        const queries = inOrder(tx, [sqlExpr`SELECT sandbox_spawn_terminal_check(
          ${auth.orgId}, ${orgLimits(auth.orgId).inflight}, ${body.cpu}, ${placeRamMb}, ${body.disk_gb},
          ${pool.maxTotalCpu}, ${pool.maxTotalRamMb}, ${pool.maxTotalDiskGb})`,
          // Assert only a miss. A hit aborts before booking/writes; after confirmed
          // rollback the unchanged authoritative lookup resolves replay/mismatch
          // or deletes a corpse. Never speculate past a hit in this transaction.
          ...(idemKey ? [sqlExpr`SELECT sandbox_spawn_terminal_key_miss(${auth.orgId}, ${actorKey}, ${idemKey})`] : []),
          ...attempts[0]!.reservation.statements, sqlExpr`SELECT sandbox_spawn_terminal_host()`]);
        const first = Promise.all(queries);
        first.catch(() => {});
        terminalPending = Promise.allSettled(queries).then(() => first);
        terminalPending.catch(() => {});
        // SQL-bound host identity is evaluated by later statements on this same
        // checkout. It is never serialized into the JSON command payload.
        early = { id: host as any, pool: attempts[0]!.pool };
        inflightGated = true;
      }
      // Per-org, PER-REGION spawn serialization. Released automatically on
      // COMMIT/ROLLBACK. hashtext() collides only across unrelated orgs;
      // collisions cost one extra tx of wait — harmless.
      //
      // The region is in the key because this lock is held across ~10
      // SEQUENTIAL round trips (the idempotency lookup, the concurrent-count
      // and inflight-count queries, schedule()'s SELECT … FOR UPDATE + UPDATE
      // hosts, the host-region lookup, the INSERT). At the EU CP's 13.75 ms
      // that is ~167 ms; from a US CP on the same EU primary it is ~900 ms —
      // and with a GLOBAL key a US spawn would head-of-line-block every EU
      // spawn for the same org. Scoping it per region makes the regions
      // independent.
      //
      // KNOWN CONSEQUENCE, deliberate: the org resource-pool check inside this
      // lock counts GLOBALLY, so two regions can now admit concurrently and
      // exceed the pool by at most (regions − 1) sandboxes per burst. It
      // self-corrects on the next create, which is acceptable for a soft
      // resource pool. It would NOT be acceptable for a hard billing cap — if
      // any cap is ever made hard, it must be enforced somewhere other than
      // under a region-scoped lock.
      //
      // 'any' rather than '' for an unpinned create, so the key is readable in
      // pg_locks and cannot collide with a region literally named ''.
      //
      // A create with GPUs takes the org's GPU lock as well, every role: its limit is
      // counted below. Before the key lookup, so a concurrent duplicate waits for the
      // first one's commit and replays it, not counts its GPU and is refused.
      if (body.gpus) await lockOrgGpus(tx, auth.orgId);
      if (auth.role !== 'admin') {
        // The advisory lock SERIALIZES same-org same-region creates. For an
        // unlimited-pool org it guards nothing — the pool check below is a
        // no-op, and name/vsock-cid/host-capacity are all backstopped WITHOUT
        // it (unique indexes with post-tx 409/503; schedule()'s FOR UPDATE) —
        // which is exactly why the admin path skips it. Behind a fail-safe flag
        // (default OFF = always lock), skip it for such an org so its creates
        // stop serializing. Finite-pool orgs always keep the lock. The in-flight
        // cap is NOT backstopped by anything here, so a create that skips the
        // lock was already admitted against it before this transaction (see
        // inflightAdmissionId above) and skips the count below. Idempotency
        // resolution and the pool gate still run unchanged.
        if (!skipSpawnLock) {
          const spawnLockKey = `sbx-spawn:${auth.orgId}:${effectiveRegion ?? 'any'}`;
          await tx.execute(sqlExpr`select pg_advisory_xact_lock(hashtext(${spawnLockKey}))`);
          timing.mark('lock');
        }

        // Concurrent-duplicate resolution. The advisory lock serializes us
        // AFTER the winner committed, so the winner's key row is visible here.
        // This check must precede the cap / inflight checks: without it a
        // concurrent duplicate returns 429 (cap or inflight) or 503 (no
        // capacity) before ever reaching the key INSERT below.
        if (idemKey && !terminalGates) {
          const keyQuery = authoritativeKeyQuery(tx);
          // Dispatch the key query first, before the speculative read wave.
          // inOrder hands it to postgres-js synchronously, unlike a lazy
          // builder's .then(), so the original lookup stays first on the wire.
          let keyRead: PromiseLike<any> = openingKey ? Promise.resolve(openingKey) : keyQuery;
          if (!openingKey && early && skipSpawnLock) {
            [keyRead] = inOrder(tx, [keyQuery]);
            earlyPlacement = Promise.allSettled([placeReserved(early, tx), placedReads(early.id)]);
            startLockedSecrets();
            // Says in [create-timing] that this create took this path: a keyed
            // create can pass any test and never get here. No time, no phase moved.
            timing.charge('keyed_wave', 0);
          }
          const [k] = await keyRead;
          if (k) {
            if (k.requestHash !== requestHash) { outcome = { kind: 'idem_mismatch' }; return; }
            const [prev] = await tx.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt })
              .from(sandboxes).where(eq(sandboxes.id, k.sandboxId)).limit(1);
            if (!prev || prev.deletedAt || TERMINAL_FAIL_STATES.has(prev.state)) {
              // Corpse — drop the key under the lock and create a fresh box.
              // The key INSERT further down then succeeds cleanly.
              await tx.delete(sandboxIdempotencyKeys).where(and(
                eq(sandboxIdempotencyKeys.orgId, auth.orgId),
                eq(sandboxIdempotencyKeys.actorKey, actorKey),
                eq(sandboxIdempotencyKeys.key, idemKey),
              ));
            } else {
              outcome = { kind: 'replay', sandboxId: k.sandboxId, stored: (k.response as any) ?? null };
              return;
            }
          }
        }

        // Per-org tier caps (limits.org_overrides), default tier otherwise.
        // NO standalone sandbox-COUNT cap (removed 2026-07-24): the number of sandboxes
        // is already bounded by the aggregate resource POOL (below) ÷ the per-sandbox
        // MIN floor — an arbitrary count was redundant and could contradict the pool.
        // We still bound the CREATE burst rate (inflight) and the resource pool.
        const { inflight: inflightCap } = orgLimits(auth.orgId);
        // Both admission reads go out together on the transaction's connection
        // (postgres-js pipelines them), and are then judged in the same order as
        // before: inflight first, pool second. Same lock, same snapshot, one
        // round-trip latency instead of two — this transaction is held for the
        // whole org (the advisory lock above), so every round trip in it is
        // time no other create for that org can start.
        //
        // Per-org AGGREGATE resource pool (Daytona model): the TOTAL vCPU / RAM this org
        // may hold RUNNING at once. 0 = unlimited (enterprise/default → skipped, so Kortix
        // is never gated). Race-safe: inside the same per-org advisory lock as the count /
        // inflight gates, so SUM+INSERT is atomic.
        //
        // Without the lock (skipSpawnLock) this count would race, and the create
        // was already admitted against the cap before the transaction, so the
        // query is not sent at all. Only if that admission could not run
        // (inflightGated false, it failed open) does the old count still apply.
        const [inflightRows, pv] = await Promise.all([
          inflightGated ? Promise.resolve(null) : tx.execute(sqlExpr`
            SELECT count(*)::int AS inflight FROM sandboxes
             WHERE org_id = ${auth.orgId}
               AND deleted_at IS NULL
               AND state IN ('provisioning', 'starting')
          `) as any,
          // Admitted before the transaction with the in-flight cap (inflightGated).
          inflightGated ? Promise.resolve(null) : poolViolation(tx, auth.orgId, body.cpu, placeRamMb, body.disk_gb),
        ]);
        if (inflightRows) {
          const inflight = inflightRows[0].inflight as number;
          if (inflight >= inflightCap) { outcome = { kind: 'inflight_exceeded', inflight, cap: inflightCap }; return; }
        }
        if (pv) { outcome = { kind: 'pool_exceeded', ...pv }; return; }
        // (Prepaid-credit gate runs PRE-tx above — an in-tx copy here poisoned
        // the transaction on transient query errors; see the gate's comment.)
      } else {
        // A platform admin skips the lock and the in-flight cap, never the org
        // pool: an operator's own org can starve the region like any other.
        const pv = await poolViolation(tx, auth.orgId, body.cpu, placeRamMb, body.disk_gb);
        if (pv) { outcome = { kind: 'pool_exceeded', ...pv }; return; }
      }
      if (body.gpus) {
        const over = await orgGpuViolation(tx, auth.orgId, body.gpus);
        if (over) { outcome = { kind: 'pool_exceeded', ...over }; return; }
      }

      // Cold-boot path: schedule, INSERT.
      // A Worker's next cell goes where its live cells run, or nowhere: a cell
      // on another host cannot reach them (workerFleetHost.ts).
      let pinnedHostId: string | null = worker !== null ? await workerFleetHost(tx, auth.orgId, worker) : null;
      const workerHost = pinnedHostId !== null;

      // Template host pin: a template with host_id set is placed on that
      // host or nowhere. A legacy user-built template stores its rootfs on
      // ONE host (no cross-host replication) and fails to start elsewhere
      // with "rootfs missing". A chunked template (manifestS3Key set) has
      // host_id cleared at build-complete (api/hosts.ts), so it is free; one
      // that still carries host_id was pinned on purpose (a host-local copy)
      // and is honoured the same way.
      if (tpl.hostId) {
        if (pinnedHostId && pinnedHostId !== tpl.hostId) {
          outcome = { kind: 'no_capacity', pinnedHostId };
          return;
        }
        pinnedHostId = tpl.hostId;
      }

      const roomiest = worker !== null && !pinnedHostId ? await roomiestCellHost(tx) : null;

      // Capability-free cold creates need no host/snapshot inventory read.
      // Mount capabilities were required by reservation; mount rows and their
      // locked freshness/single-writer checks still run unchanged below.
      // The live name/CID unique indexes, not their advisory probes, arbitrate
      // concurrent owners. Only the first admitted, unlocked attempt may omit
      // that read wave: retries retain the ordinary fresh CID allocator and
      // host/name reads. The INSERT below reads region and its existing trigger
      // stamps placed_pool, so neither fact is reused from the reservation.
      // The terminal path decided every one of these inputs at admission and
      // books its host by SQL identity alone, so it always takes plain identity:
      // re-deriving them here from config or caches that moved since would leave
      // the terminal writes without their placed host.
      const plainIdentity = terminalGates || (!!early && firstSpawnAttempt && (!idemKey || overlapKeyGates)
        && skipSpawnLock && inflightGated && cfgBool(K.COLLAPSE_SPAWN_TX)
        && attachSet.length === 0 && !netPolicy && !scratchReq
        && !poolPref);
      // RESERVED FACTS (org setting spawnFewerRoundTrips). Everything that keeps
      // a create off the plain path above except its warm-snapshot config: the
      // restore decision needs the placed host's snapshot list, so these creates
      // paid a whole flight here (BEGIN + the cid probe + the host row + the name
      // probe) before any write could go out. The reservation already locked and
      // updated that row, and returned its facts (scheduler.ts
      // HOST_FACTS_RETURNING: the same columns and metadata subset placedReads
      // reads). So, with the plain path's other choices: the vsock cid is drawn
      // without a probe (sandboxes_host_vsock_cid_uniq and the retry below
      // arbitrate, and a retry takes the probed path), and a name is left to
      // sandboxes_org_name_uniq (409 name_taken after the rollback, the
      // reservation given back: plainIdentityAttempt). The writes then go out
      // with BEGIN as the transaction's first and only flight. The facts are the
      // host as of its reservation, a few ms before this transaction would have
      // read it; a snapshot evicted in between is the case the restore's cold
      // fallback (restoreColdFallback.ts) exists for, exactly as for one evicted
      // just after a read here.
      const reservedFactsAttempt = !plainIdentity && fewerRoundTrips && !!early?.facts && firstSpawnAttempt
        && (!idemKey || overlapKeyGates)
        && skipSpawnLock && inflightGated && cfgBool(K.COLLAPSE_SPAWN_TX)
        && attachSet.length === 0 && !netPolicy && !scratchReq;
      plainIdentityAttempt = plainIdentity || reservedFactsAttempt;
      let placement: Awaited<ReturnType<typeof schedule>>;
      let placed: Awaited<ReturnType<typeof placedReads>>;
      if (plainIdentity) {
        placement = { hostId: early!.id, pool: early!.pool, vsockCid: 100 + Math.floor(Math.random() * 1000000) };
        placed = [[], [undefined]];
      } else if (reservedFactsAttempt) {
        placement = { hostId: early!.id, pool: early!.pool, vsockCid: 100 + Math.floor(Math.random() * 1000000) };
        placed = [[early!.facts!], [undefined]];
      } else if (early) {
        // Reserved before this transaction, so the host is already known: its
        // vsock-cid probe rides the same pipelined round trip as the two reads.
        const placementReads = earlyPlacement ?? Promise.allSettled([placeReserved(early, tx), placedReads(early.id)]);
        startLockedSecrets();
        const reads = await placementReads;
        // Join every sibling before judging errors, in the original order.
        for (const read of reads) if (read.status === 'rejected') throw read.reason;
        placement = (reads[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof placeReserved>>>).value;
        placed = (reads[1] as PromiseFulfilledResult<Awaited<ReturnType<typeof placedReads>>>).value;
        timing.mark('schedule');
      } else {
        placement = early === null ? null
          : pinnedHostId
            ? await scheduleOnHost(pinnedHostId, {
              cpu: body.cpu, ramMb: placeRamMb, diskGb: placeDiskGb,
              gpus: body.gpus, gpuType: body.gpu_type ?? null, minSecretPolicyV, runtime,
              // A pinned host is still refused when it cannot boot the template.
              guestKernel: tpl.guestKernel,
              ...mountNeeds,
              // The pin names the host, not the pool: an unpooled create never
              // lands on a dedicated host, a strict pooled one never leaves its pool.
              pools: poolTiers({ pool: reqPool, poolFallback: reqPoolFallback }),
              excludeGpuHosts: warmFill,
              deferCapacityReconcile: deferral,
            }, tx)
          : await schedule(unpinnedPlacement(deferral, roomiest), tx);
        timing.mark('schedule');
        if (!placement) { outcome = { kind: 'no_capacity', pinnedHostId, workerHost }; return; }
        placed = await placedReads(placement.hostId);
      }
      const [[hostRow], [dupe]] = placed;
      const sbxRegion = plainIdentity
        ? sqlExpr`(SELECT region FROM ${hosts} WHERE id = ${placement.hostId})`
        : hostRow?.region ?? null;
      // BURST RAM lands only on a host that holds its capture and runs burst VMs (BURST RAM above;
      // seedBaker.ts hostHasBurstCapture), read off the placed host's row in hand: a burst RAM create has a
      // warm-snapshot config, so it never takes plain identity, and every other path read that row. On any
      // other host the create keeps the RAM it asked for: its row, its host command and the restore decision
      // below see no burst RAM (a burst vCPU capture or the plain one may still restore it), and the M - ask
      // its placement reserved is given back after the commit (ramReleaseMb). Decided per attempt: a retried
      // transaction places again.
      const landedRam = ramBurst && hostHasBurstCapture(hostRow?.metadata, ramBurst.snapshotName) ? ramBurst : null;
      const createRamMb = landedRam?.ramMb ?? body.ram_mb;
      // A reservation made in this transaction (no early one) holds its host row until the commit: its surplus goes
      // back here, in the same transaction, so no recompute can see it in between. An early reservation's goes back
      // after the commit (ramReleaseMb), where taking the host row's lock would hold up every create placing there.
      const ramSurplusMb = placeRamMb - createRamMb;
      if (ramSurplusMb > 0 && early === undefined) {
        await releaseCapacity(placement.hostId, 0, ramSurplusMb, 0, 0, tx);
      }

      // FAIL CLOSED on a host with no credential substitution layer.
      //
      // This is NOT covered by the netPolicyV check below. A secret rides an
      // ordinary v2 transform rule, so EVERY host in the fleet satisfies
      // netPolicyV >= 2 — including one whose binary predates the secrets
      // datapath entirely. Such a host applies the rule verbatim and puts the
      // literal `pt_secret_…` placeholder on the tenant's outbound request:
      // the call goes out unarmed, to a real third party, carrying a token
      // that names an internal credential. The lease path already refuses
      // (423), but refusing there means booting a box that can never work;
      // refusing here means never placing it wrong in the first place.
      if (attachSet.length && !hostCarriesSecretsAt(hostRow, minSecretPolicyV)) {
        // An early reservation is not part of this transaction: returned after it.
        if (early === undefined) await releaseCapacity(
          placement.hostId, body.cpu, placeRamMb, placeDiskGb, body.gpus, tx,
        );
        outcome = { kind: 'secrets_unsupported', hostId: placement.hostId };
        return;
      }

      // FAIL CLOSED on a host that cannot enforce the requested policy.
      //
      // A host-agent predating this feature ignores the `egress` field in a
      // create payload entirely — it does not know the key. The sandbox would
      // boot with NO policy while this control plane records, and reports, a
      // restrictive one: the worst possible failure for a security control, and
      // exactly what a real cross-host e2e hit when only one of two dev hosts
      // had been rolled. Agents advertise `metadata.netPolicyV`; anything less
      // than the version this policy needs means "do not place here".
      if (netPolicy && !hostSupportsPolicy(hostRow?.metadata, netPolicy)) {
        if (early === undefined) await releaseCapacity(
          placement.hostId, body.cpu, placeRamMb, placeDiskGb, body.gpus, tx,
        );
        outcome = { kind: 'policy_unsupported', hostId: placement.hostId };
        return;
      }
      const sbxId = presetSbxId ?? `sbx_${ulid()}`;
      const recordOwner = c.get('recordOwner');
      if (recordOwner && !await recordOwner(tx, sbxId)) {
        if (early === undefined) await releaseCapacity(placement.hostId, body.cpu, placeRamMb, placeDiskGb, body.gpus, tx);
        outcome = { kind: 'owner_gone' };
        return;
      }
      // For the host's completion of this boot (bootOrgHint.ts, hosts.complete_pipelined): noted before its
      // command is built, which notes its own id on it. Only for an org with the setting, never a mounted create.
      if (notePipelined) noteBoot(sbxId, auth.orgId);
      const terminalMountPlan = terminalGates && terminalPrivateMounts && optimisticMounts
        ? terminalCreateMountPlan(sbxId, auth.orgId, placement.hostId, preparedMounts) : null;
      optimisticMountAttempt = !!terminalMountPlan;
      let pendingTerminalMounts: Promise<void> | null = null;

      // Name uniqueness pre-check. The per-org advisory lock above (non-admins)
      // serializes same-org spawns, so this read-then-insert can't race within
      // an org. The partial unique index is the hard backstop (and covers the
      // admin path, which skips the lock) — a 23505 there is caught post-tx.
      // (the collision read itself ran alongside the host row above)
      if (body.name && dupe) { outcome = { kind: 'name_taken', name: body.name }; return; }

      // The row's metadata, kept so the enqueue below replays it without reading
      // the row back (EnqueueArgs.replayKnown).
      // ssh_keys are not stored here: the injection after boot takes them from
      // the request, and nothing reads them back from the row. Kept here they
      // also escaped the 16 KiB metadata cap, which ran before this merge.
      const appId = c.get('appId');
      const sbxMetadata = {
        ...body.metadata,
        ...(appId ? { [APP_VM_KEY]: appId } : {}),
        // Persisted so the policy can be REPLAYED byte-identically on every
        // later transition that hands the sandbox a fresh TAP (start, resume,
        // unarchive, host migration). Without this a stop→start silently
        // returns a locked-down sandbox to open egress.
        ...(netPolicy ? {
          network: {
            ...netPolicy,
            applied_at: new Date().toISOString(),
          },
        } : {}),
      };
      if (body.max_cost_usd != null) noteOrgCap(auth.orgId);
      // The http ports a create that waits for running exposes, written with the row (createExposures):
      // after the host's report the answer only signs their tokens. Null: exposePorts after the report.
      const insertExposures = createWaitsForRunning && body.expose?.length ? createExposures(sbxMetadata, body.expose) : null;
      const sandboxInsertBase = tx.insert(sandboxes).values({
        id: sbxId,
        name: body.name ?? null,
        orgId: auth.orgId,
        createdBy: auth.userId ?? null,   // per-user spend attribution; null for system/host tokens
        parentId: body.parent_id ?? null, // null = root sandbox (validated above)
        templateId: tpl.id,
        hostId: placement.hostId,
        region: sbxRegion,
        runtime,
        worker,
        // The REQUEST, kept for every later re-placement. placed_pool (where it
        // actually landed) is stamped from the host by trg_sandbox_placed_pool.
        pool: reqPool,
        poolFallback: reqPoolFallback,
        state: 'provisioning',
        cpu: body.cpu,
        ramMb: body.ram_mb,
        diskGb: body.disk_gb,
        gpus: body.gpus,
        gpuType: body.gpu_type,
        // The guest's RAM above ram_mb when its burst landed (BURST RAM above), counted by its host and the org's pool.
        ...(landedRam ? { burstRamMb: landedRam.ramMb } : {}),
        vsockCid: placement.vsockCid,
        autoStopMinutes:  body.auto_stop_minutes,
        autoArchiveDays:  body.auto_archive_days,
        autoDeleteDays:   body.auto_delete_days,
        autoResume:       body.auto_resume ?? true,
        maxCostMicros:    body.max_cost_usd == null ? null : usdToMicros(body.max_cost_usd),
        backupIntervalMin: body.backup_interval_min ?? 60,
        expiresAt:        ttlExpiresAt,
        lastActivityAt:   new Date(),
        language:         body.language ?? null,
        envVars:          body.envVars,
        // A sandbox created WITH bindings starts at epoch 1, not 0. 0 means "no
        // binding has ever existed" and is what a host reads as "nothing to
        // lease"; shipping the rows at 0 would leave the first lease cycle with
        // an epoch it already believes it holds.
        ...(attachSet.length ? { secretsEpoch: 1 } : {}),
        metadata: insertExposures ? insertExposures.metadata : sbxMetadata,
        ...(insertExposures ? { exposedPorts: insertExposures.exposedPorts } : {}),
      });
      const sandboxInsert = plainIdentity
        ? sandboxInsertBase.returning({ region: sandboxes.region, placedPool: sandboxes.placedPool, hostId: sandboxes.hostId })
        : sandboxInsertBase;
      let plainInserted: Promise<Array<{ region: string | null; placedPool: string | null; hostId: string | null }>> | null = null;
      // The billing anchor, in the SAME transaction as the sandbox row (a
      // sandbox without a watermark is invisible to billing and accrues $0
      // forever — the note that used to sit at its old position below).
      // Awaited together with the sandbox INSERT so the two travel as one
      // round trip on the transaction's connection. There is no foreign key
      // between them, so their order on the wire does not matter; if the
      // INSERT fails (name collision) that is the error that surfaces, and the
      // transaction rolls the watermark back with it. The early catch only
      // avoids an unhandled rejection.
      // Optional mount work can enter its child savepoint before replies to
      // these parent writes. Dispatch the sandbox THEN its anchor synchronously
      // before that boundary: the anchor's triggers must see its sandbox, and
      // the ORM's async execute hop must not send it after a failing child INSERT.
      const orderedMountedWrites = !attachSet.length && (preparedMounts.length > 0 || heldMounts.some((h) => h.vol));
      const orderedSecretWrites = !!earlyLockedSecrets;
      const mountedSandboxWrite = orderedMountedWrites || orderedSecretWrites ? inOrder(tx, [sandboxInsert])[0]! : null;
      const watermarkWrite = orderedMountedWrites || orderedSecretWrites
        ? inOrder(tx, [ensureWatermarkStatement(sbxId, new Date(), { held: billingHeld })])[0]!
        : ensureWatermark(sbxId, new Date(), tx, { held: billingHeld });
      mountedSandboxWrite?.catch(() => {});
      watermarkWrite.catch(() => {});
      // The in-flight admission ends in the SAME commit that makes this row
      // provisioning, so the org's in-flight count never sees both or neither.
      // Lazy, like the INSERT: it rides the same pipelined round trip.
      const admissionConsume = inflightAdmissionId ? consumeInflight(tx, auth.orgId, inflightAdmissionId) : null;
      // Plain path (no secret bindings, no mounts): the sandbox row, its billing
      // watermark, and the host_commands enqueue below are INDEPENDENT INSERTs
      // with no read-back, so they pipeline on the transaction's one connection
      // as a single round trip instead of sequential ones. Defer the await to the
      // enqueue site; every other path keeps the original order (secrets must
      // insert binding rows BEFORE the command reads effectivePolicy; mounts
      // insert rows the command reads back).
      //
      // The idempotency record goes out right behind the sandbox row it names, on
      // the same connection, on both paths. Collapsing takes a round trip out of
      // the time between that INSERT and COMMIT, which is the time a losing racer
      // waits on this row with host locks held (see the 23505 handling below).
      // Every create of Kortix's org carries a key, so half of them, the ones
      // with no mounts, paid that round trip for nothing until this went in.
      // plainIdentity already required the flag; a flip since must not drop its
      // writes onto a path that never reads the inserted row back.
      const collapseSpawnWrites = (plainIdentity || cfgBool(K.COLLAPSE_SPAWN_TX))
        && attachSet.length === 0 && preparedMounts.length === 0 && heldMounts.length === 0;
      const idemWrite = idemKey ? tx.insert(sandboxIdempotencyKeys).values({
        orgId: auth.orgId, actorKey, key: idemKey, sandboxId: sbxId, requestHash,
      }) : null;
      const spawnWrites = [sandboxInsert, watermarkWrite, admissionConsume, idemWrite];
      let lockedCreateSecrets: ResolvedAttach[] | undefined;
      let pendingSpawnWrites: Promise<unknown> | null = null;
      let pendingMountRows: Promise<unknown> | null = null;
      // When each pipelined spawn write answered, ms from their dispatch (mounted creates only).
      // They ride ahead of the mount INSERTs on one connection, so [create-wm] rows (the
      // INSERTs' reply) includes their time: this says which one the wait belongs to.
      let spawnAt: { t0: number; at: Record<string, number> } | null = null;
      if (orderedSecretWrites) {
        // Resolution rode beside placement. Dispatch parents in FK order now;
        // their replies need not precede bindings or terminal COMMIT, but an
        // original parent error must still win over an aborted child query.
        const rows = [mountedSandboxWrite!, watermarkWrite, ...inOrder(tx, [
          ...(admissionConsume ? [admissionConsume] : []), ...(idemWrite ? [idemWrite] : []),
        ])];
        const first = Promise.all(rows);
        first.catch(() => {});
        pendingSecretParents = Promise.allSettled(rows).then(() => first);
        pendingSecretParents.catch(() => {});
        const resolved = await earlyLockedSecrets!;
        if (resolved.status === 'rejected') {
          await pendingSecretParents;
          throw resolved.reason;
        }
        lockedCreateSecrets = resolved.value;
      } else if (collapseSpawnWrites) {
        // The terminal enqueue can carry COMMIT before these replies arrive.
        // Dispatch every lazy builder NOW, in FK order, so none can be sent
        // after that commit. Drain all siblings and retain the original row
        // failure priority (a racer's 23505 beats a later aborted command).
        const ordered = inOrder(tx, [sandboxInsert, ...(admissionConsume ? [admissionConsume] : []), ...(idemWrite ? [idemWrite] : [])]);
        if (plainIdentity) plainInserted = ordered[0];
        const rows = [ordered[0], watermarkWrite, ...ordered.slice(1)];
        const first = Promise.all(rows);
        first.catch(() => {});
        pendingSpawnWrites = Promise.allSettled(rows).then(() => first);
        pendingSpawnWrites.catch(() => {});
      } else if (orderedMountedWrites) {
        // Mount INSERTs must follow the sandbox (their FK) and idempotency row
        // on this connection, not wait for their replies. Lazy builders can be
        // overtaken by mount work's tx.execute, so dispatch these in wire order.
        // Sandbox and watermark were already sent above. Dispatch the lazy admission
        // DELETE exactly once with the row batch; rows must contain only
        // dispatched promises, since both joins below observe each entry.
        // Drain every reply and prefer row failure to aborted mount queries.
        const t0 = performance.now();
        const ordered = [mountedSandboxWrite!, ...inOrder(tx, [...(admissionConsume ? [admissionConsume] : []), ...(idemWrite ? [idemWrite] : [])])];
        if (plainIdentity) plainInserted = ordered[0];
        const rows = [ordered[0], watermarkWrite, ...ordered.slice(1)];
        // Timing only: settles never change, and both handlers swallow, so nothing here can
        // reject or reorder the joins below.
        const at: Record<string, number> = {};
        spawnAt = { t0, at };
        const mark = (k: string) => () => { at[k] = performance.now() - t0; };
        const names = ['sbx', ...(admissionConsume ? ['adm'] : []), ...(idemWrite ? ['idem'] : [])];
        ordered.forEach((q, i) => { void Promise.resolve(q).then(mark(names[i]!), mark(names[i]!)); });
        void Promise.resolve(watermarkWrite).then(mark('wmark'), mark('wmark'));
        // Keep Promise.all's original first-error precedence, but join every
        // sibling before letting that error escape the transaction callback.
        const first = Promise.all(rows);
        first.catch(() => {});
        pendingMountRows = Promise.allSettled(rows).then(() => first);
        pendingMountRows.catch(() => {});
      } else {
        const parents = Promise.all(spawnWrites);
        if (attachSet.length) {
          // Resolution reads existing secret rows, not the sandbox being inserted.
          // Overlap the lock read with parent writes, but drain both before any
          // bindings or boot command; a parent failure keeps its original priority.
          const resolving = resolveAttachSet(tx, auth.orgId, attachSpecs, { forUpdate: true });
          const [parentResult, secretResult] = await Promise.allSettled([parents, resolving]);
          if (parentResult.status === 'rejected') throw parentResult.reason;
          if (secretResult.status === 'rejected') throw secretResult.reason;
          lockedCreateSecrets = secretResult.value;
        } else {
          await parents;
        }
      }

      let cfg: ReturnType<typeof snapshotConfigForTemplate>;
      let useRestore = false;
      // The burst capture this create restores in place of cfg's (BURST vCPUs below), or null.
      let burst: { snapshotName: string; vcpus: number } | null = null;
      // The burst vCPUs a cold boot of this create asks for (BURST vCPUs below), or 0.
      let coldBurstN = 0;
      const createVisTimeoutS = tpl.manifestS3Key
        ? spawnVisibilityTimeoutS(tpl.totalSizeBytes)
        : undefined;
      try {
      // ── THE BINDING ROWS, BEFORE THE COMMAND ────────────────────────────────
      //
      // ORDER IS LOAD-BEARING AND FAILS SILENTLY IF IT IS WRONG. The `egress`
      // fragment spliced into the create command below is computed from
      // effectivePolicy() on `tx`, which reads THESE ROWS. Insert them after the
      // enqueue and the sandbox boots with the tenant policy only: the guest
      // comes up, starts making requests, and the credential arrives later
      // through a separate push — a raw window in which the box is running and
      // its own transform rule is not installed. Nothing errors; the requests
      // just go out unadorned until something else re-pushes.
      //
      // It cannot be left to enqueueHostCommand's replay either: withEgressReplay
      // bails when the payload already carries an explicit `egress` key, and this
      // path always sets one (the request's policy is authoritative at create).
      // So create computes the EFFECTIVE policy itself, which is why the rows
      // have to exist first.
      //
      // ── AND RE-RESOLVED, UNDER FOR UPDATE, BEFORE THEY ARE WRITTEN ──────────
      // The pre-check above ran unlocked and possibly seconds ago (a template
      // build can sit between them). DELETE /v1/secrets/:id erases the
      // ciphertext and PATCH /v1/secrets/:id rewrites allow[]/headers[] and
      // rewraps — either can commit in that window, and the binding INSERT would
      // then attach a credential that no longer exists or one whose routing no
      // longer places it. The result is a sandbox that is billed, running, and
      // cannot spend what it was created with, which is the single failure this
      // whole surface exists to make impossible.
      //
      // So the set is resolved AGAIN here, on `tx`, with the secret rows held
      // FOR UPDATE (the same lock the delete and the routing edit take), and the
      // placeability check re-runs against those rows. A refusal THROWS: that
      // rolls back the sandbox row, the watermark, the idempotency key and the
      // capacity claim together, so a create that cannot honour its `secrets:`
      // leaves nothing behind. The catch around the transaction turns it into
      // the same 404/409 the pre-check would have produced.
      timing.mark('w_rows');
      // Per-attempt only: these rows are authoritative only while the local
      // secret FOR UPDATE locks cover this transaction's binding writes.
      if (attachSet.length) {
        const locked = lockedCreateSecrets ?? await resolveAttachSet(tx, auth.orgId, attachSpecs, { forUpdate: true });
        assertAttachSetPlaceable(netPolicy, locked, attachPlaceholders);
        // The placeholder env went into the row from the UNLOCKED resolve. A
        // placeholder-mode alias defaults to the secret's name, so a rename
        // committed in between would leave the env key and the binding's
        // envName disagreeing; refuse rather than store that.
        if (locked.some((r, i) => r.secret.mode !== attachSet[i]?.secret.mode
          || (r.secret.mode === 'placeholder' && r.alias !== attachSet[i]?.alias))) {
          throw new SecretInputError('a requested secret changed while this sandbox was being created; retry the create', 'secret_changed', 409);
        }
        attachSet = locked;
        const policyBindings = [];
        for (let i = 0; i < locked.length; i++) {
          const r = locked[i];
          const binding = {
            id: `sb_${ulid()}`, sandboxId: sbxId, orgId: auth.orgId, secretId: r.secret.id,
            envName: r.alias, headerName: r.header, fallbackFor: r.fallbackFor, fallbackRank: r.fallbackRank,
            // The placeholders minted during validation, so the set that was
            // checked is byte-identical to the set that is stored.
            placeholder: attachPlaceholders[i],
          };
          policyBindings.push(binding);
        }
        const bindingWrite = tx.insert(sandboxSecretBindings).values(policyBindings);
        // Exact inserted IDs matter: deriveRules breaks header ties by ID.
        // A separate global database cannot hold these locks over our regional
        // writes; keep its existing live readback rather than carrying a snapshot.
        if (!GLOBAL_DB_IS_SEPARATE) {
          const secrets = locked.map(r => r.secret);
          const derived = { rules: deriveRules(policyBindings, secrets), bindings: policyBindings, secrets };
          attachedPolicy = withDerivedRules(netPolicy, derived.rules, boundSecretHosts(derived));
        }
        if (!GLOBAL_DB_IS_SEPARATE && cfgBool(K.COLLAPSE_SPAWN_TX)) {
          // The locked inputs above build the exact boot policy without reading
          // this INSERT's reply. Send it NOW, before any command work/COMMIT on
          // this checkout; wire order and the transaction preserve atomicity.
          // Drain on every exit, retaining a binding error over aborted siblings.
          [pendingSecretBindings] = inOrder(tx, [bindingWrite]);
          pendingSecretBindings!.catch(() => {});
        } else {
          // Regional/global topology still derives its policy from live rows.
          await bindingWrite;
        }
      }

      // The billing anchor, in the SAME transaction as the sandbox row. The
      // sampler INNER JOINs this table, so a sandbox without a watermark is
      // invisible to billing and accrues $0 forever — it does NOT fall back to
      // created_at. This used to run fire-and-forget after the commit, so any
      // blip in that window minted a permanently free sandbox that the
      // reconciler could only adopt later at now(), forfeiting everything it had
      // already run. A sandbox row and its meter are now one write.

      timing.mark('w_secrets');
      // Idempotency record: written with the sandbox row above, in the SAME
      // transaction and in the success arm ONLY. Every soft-failure outcome
      // returns before that batch, and every refusal after it throws, which
      // rolls the key back with the row: a failed create never poisons the key
      // and a retry legitimately re-attempts. withRetry re-runs roll it back
      // with the sandbox INSERT, so re-inserting on a retry is safe.

      // Choose op: if a snapshot template exists for this exact config AND
      // the placement host actually carries it, use restore_clone (~50-150ms
      // with KSM-shared memory); else cold-boot create (~1.1s). The
      // host-presence check matters because snapshot-templates are NOT
      // replicated across hosts (no shared storage today). If the warm-pool
      // builder couldn't run on the placement host yet (CPU-fail-closed,
      // or just newly added), enqueueing restore_clone there used to wedge
      // the sandbox with "snapshot-template <name> missing meta". Falling
      // back to cold-boot keeps the customer spawn working — they pay
      // ~1s extra but the sandbox boots instead of failed-start'ing.
      // Restore-clone is also skipped when the caller
      // explicitly requested skipWarmPool (snapshots are built without
      // virtio-fs, so restore_clone would inherit that limitation).
      // Resolve the pool config for this template — static OR dynamic prefix pool
      // (kortix-default-*) — so on-demand restore_clone works for kortix-default
      // too, not just the static pools. With warm spares off (spare_multiplier 0)
      // this restore path IS the spawn fast-path. Require an exact resource match:
      // the snapshot was built at cfg.cpu/ram/disk; restoring it at a different
      // shape would mismatch the guest, so fall back to cold-boot in that case.
      const poolCfg = poolPref;
      // Defense in depth against a cross-org snapshot restore. A stateful
      // snapshot (snapshotName stateful-<id>) is one template's rootfs + guest
      // RAM + baked captureEnv; restoring one whose owning template id ≠ the
      // org-scoped template we resolved (lookupTemplate) would hand this spawn
      // ANOTHER org's warm VM. The resolver is now keyed by id so this cannot
      // arise there, but the restore gate re-checks it directly: a stateful cfg
      // whose templateId isn't tpl.id is refused and the spawn cold-boots below
      // (the always-available fallback). names are only per-org unique
      // (templates_org_name_live_idx); the id is the only safe key.
      const idScoped = !poolCfg?.stateful || poolCfg.templateId === tpl.id;
      cfg = (idScoped && poolCfg && poolCfg.cpu === body.cpu && poolCfg.ramMb === body.ram_mb && poolCfg.diskGb === body.disk_gb)
        ? poolCfg : undefined;
      let hostHasSnapshot = false;
      // BURST vCPUs (limits.org_overrides[org].sandboxBurstVcpus, config.ts sandboxBurstVcpusFor): a create
      // of fewer vCPUs that restores a stateful capture restores the same template's capture taken at N
      // vCPUs (seedBaker.ts burstSnapshotName) when the placed host has it, and names N to the host
      // (cpuMax): the guest has N vCPUs, the host weighs it as body.cpu and caps it at N (host-agent
      // cpu_burst.go). The row, placement, the org's pool and billing keep body.cpu. A host without that
      // capture yet restores the plain one, as before. Off (no grant): nothing below is asked or read.
      // Only a host whose agent advertises metadata.cpuBurstV (host-agent cpu_burst.go) is sent one: an older
      // agent would drop cpuMax and run its N vCPUs in one vCPU's quota. Register drops the key, so an agent
      // rolled back below it loses it (hosts.ts).
      // A create storm (sandboxBurstStormed: this org's creates under way here, from memory) gets no burst
      // vCPUs: neither the burst capture nor a cold boot's cpuMax. Below it, as granted.
      // A browser (a platform browser template: browsers/service.ts creates through this route, so its creates
      // count in the storm too) takes the org's browserBurstVcpus, never sandboxBurstVcpus: a browser
      // template's burst capture exists on a host once any org has the browser grant, and only an org with
      // that grant restores it (seedBaker.ts burstVcpusForTemplate, browserBurstSnapshotConfigs).
      // A burst RAM create whose burst landed (BURST RAM, landedRam: its capture is on the placed host, read
      // before its row was written) restores the capture taken at its guest's RAM, and at N vCPUs too when the
      // org also has burst vCPUs: the seed baker takes one image of both (seedBaker.ts burstSnapshotConfigs,
      // `-vcpu<N>-ram<M>` or `-ram<M>`). The same capture its row and its placement were decided on.
      const burstStormed = sandboxBurstStormed(c.get('createsInFlight') ?? 0);
      const orgBurstN = burstStormed ? 0 : burstVcpusForTemplate(auth.orgId, tpl);
      const burstN = cfg ? orgBurstN : 0;
      const burstWant = landedRam ? landedRam.snapshotName : cfg ? burstSnapshotFor(cfg.snapshotName, body.cpu, burstN) : null;
      // The same grant on a cold boot (no capture matches the asked size, or a restore falls back): the host
      // boots the guest with N vCPUs, weighted as body.cpu and capped at N (host-agent cpu_burst.go
      // coldBurstFloor). A microVM without GPUs only. An agent without it ignores cpuMax and boots body.cpu
      // vCPUs, so no host capability gate is needed here.
      coldBurstN = burstStormed ? 0 : burstColdPayloadFor(auth.orgId, tpl, body.cpu, body.gpus, runtime).cpuMax ?? 0;
      let hostHasBurst = false;
      burst = null;
      if (cfg) {
        if (cfgBool(K.COLLAPSE_SPAWN_TX) && !plainIdentity) {
          // The placed host's row — including metadata.snapshotTemplates — was
          // already read above (same transaction, same snapshot). Re-SELECTing
          // the same host for one jsonb EXISTS is a redundant in-tx round trip;
          // evaluate the identical predicate against the row in hand.
          const snaps = (hostRow?.metadata as any)?.snapshotTemplates;
          hostHasSnapshot = Array.isArray(snaps) && snaps.some((s: any) => s?.name === cfg!.snapshotName);
          hostHasBurst = !!burstWant && hostHasBurstCapture(hostRow?.metadata, burstWant);
        } else {
          // The burst capture's presence rides the same read (no extra round trip). A landed burst RAM capture
          // was read off this host before the row was written: that answer stands, so the row, the host booking
          // and the restore agree.
          const presence = await tx.execute(sqlExpr`
            SELECT EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                         COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)
                       ) s
               WHERE s->>'name' = ${cfg.snapshotName}
            ) AS present${burstWant && !landedRam ? sqlExpr`, EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                         COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)
                       ) s
               WHERE s->>'name' = ${burstWant}
            ) AND CASE WHEN jsonb_typeof(metadata->'cpuBurstV') = 'number' THEN (metadata->>'cpuBurstV')::numeric >= 1 ELSE false END
              AS burst_present` : sqlExpr``}
            FROM ${hosts} WHERE id = ${placement.hostId}
          `) as any[];
          hostHasSnapshot = !!presence[0]?.present;
          hostHasBurst = !!landedRam || (!!burstWant && !!presence[0]?.burst_present);
        }
      }
      // restore_clone is faster but gated OFF by default (flags.ondemand_restore):
      // restored VMs hit a CH-v52 virtio-net RX stall that 503s the proxy/opencode.
      // When off, this stays false → the cold-boot path below (reliable, ~3.2s).
      // Stateful-capture templates are gated by a SEPARATE flag (experimental,
      // off by default) so enabling them never depends on the kortix ondemand
      // flag and vice-versa. Either way the checks below (cfg present, host
      // carries the snapshot) + cold-boot fallback are identical.
      const restoreFlag = cfg?.stateful ? cfgBool(K.STATEFUL_TEMPLATES) : cfgBool(K.ONDEMAND_RESTORE);
      // A warm fork resumes a snapshot built without the caller's volumes, so
      // any mount forces the cold path, which boots with them attached.
      // A landed burst RAM create restores its burst capture (the plain one need not be on the host): every other
      // condition here was checked before it was admitted at its RAM (BURST RAM above). Two cases still boot it
      // cold at the RAM its row and its host booking record (M), consistent but not the ask: the flag read again
      // here turned off in between, and a restore the host fails falls back to a cold boot of the same payload
      // (restoreColdFallback.ts).
      // Nor with GPUs: the snapshot was taken of a VM that had none.
      useRestore = restoreFlag && !!cfg && (hostHasSnapshot || !!landedRam) && !body.skipWarmPool && preparedMounts.length === 0 && heldMounts.length === 0 && !body.gpus;
      if (useRestore && burstWant && hostHasBurst) {
        burst = { snapshotName: burstWant, vcpus: landedRam ? landedRam.vcpus : burstN > body.cpu ? burstN : 0 };
      }
      // Divergence canary: a poolable gen (kortix-default-*) that spawns COLD
      // because it has no resolved warm config is the exact silent failure that
      // gave 25s spawns (comp's gen ≠ the baker's warm gen, 2026-06-13). The
      // last_used_at bump below makes the baker converge on this gen within a
      // tick, so this should be a ONE-TIME line per new gen — if it repeats for
      // the same gen, something is wrong. Loud on purpose.
      if (!useRestore && !body.skipWarmPool && isDynamicPoolTemplate(tpl.name)) {
        // Rate-limited to once / 5 min per gen: a healthy new gen logs ONE line
        // (then converges warm); a STUCK gen logs every 5 min — which is itself
        // the alert ("this keeps printing → bake/bump is broken") without
        // flooding the log at spawn rate.
        const last = coldGenWarnAt.get(tpl.name) ?? 0;
        if (Date.now() - last > 300_000) {
          coldGenWarnAt.set(tpl.name, Date.now());
          console.warn(`[spawn] dynamic-pool gen ${tpl.name} COLD (cfg=${!!cfg} hostHasSnapshot=${hostHasSnapshot} restoreFlag=${restoreFlag}) — expected ONCE per new gen; if this repeats every 5min the baker isn't converging`);
        }
      }
      // Cold-boot envVars: host-agent writes them as KEY=VALUE into the
      // overlay rootfs at /etc/pt-env via debugfs BEFORE CH boots. New
      // pt-init reads that file and seeds /etc/environment + its exec
      // env, so the image entrypoint + any auto-started services see env
      // on first start (Docker `-e VAR=VALUE` semantics, no boot race, no
      // 1KB cmdline ceiling). Legacy host-agent falls back to base64 on
      // cmdline — old templates' pt-init parses that path; new templates
      // prefer the file. The post-boot vsock writeFile + postClaimExec at
      // l. ~666 is a separate belt-and-braces for templates still on the
      // legacy pt-init that's about to be retired.
      //
      // Visibility timeout: a chunked template has to be pulled through the CAS
      // pipeline and then reflink-cloned, which for the big ones takes minutes.
      // The op table's flat 180 s (hostCommandPolicy.ts) then reaps the in-flight
      // command as if the host-agent had crashed, and we enqueue sandbox.delete
      // on a VM that is about to come up. The size-derived budget that replaces
      // it, and the measurements behind its rate, live with the other per-row
      // deadlines in spawnVisibilityTimeoutS — ONE definition, because the four
      // days below are what a second copy of it costs.
      //
      // IT COVERS BOTH ARMS OF THIS ENQUEUE. A `!useRestore` in this condition
      // gave restore_clone a 100% failure rate from 2026-08-09 to 2026-08-12 —
      // 31 consecutive commands, ZERO successes — while sandbox.create for the
      // SAME template ran 5/7, and the size-derived deadline ran 293/298
      // fleet-wide since 08-09. Same call site,
      // same customer spawn, same pipeline; only the cold arm was budgeted.
      //
      // The warm arm is not the cheap one: it reflinks the SNAPSHOT's 50 GiB
      // rootfs, larger than the 20 GiB CAS template the cold arm materializes.
      // node-1 logged restoreClone TOTAL of 352-512 s for clones that then
      // SUCCEEDED and reported `running` — by which point the reconciler had
      // stamped deleted_at, enqueued sandbox.delete, and the host's real
      // completion was dropped by the origCmd.finishedAt duplicate guard
      // (hosts.ts). A healthy VM, built and then destroyed. Not a slow-host bug
      // to fix on the host: the same clone cost shows up on the create path,
      // which survives it purely because it was budgeted for it.
      timing.mark('w_idem_snap');
      // Volume mount rows, placed on this host. enqueueHostCommand reads them
      // back (same transaction) into the sandbox.create payload's volMounts.
      if (preparedMounts.length || heldMounts.some((h) => h.vol)) {
        // Short lock_timeout, optional mounts isolated (vol/createMounts.ts); per attempt.
        const passAt = spawnAt ? performance.now() - spawnAt.t0 : null;
        if (terminalMountPlan) {
          pendingTerminalMounts = writeTerminalCreateMounts(tx, terminalMountPlan);
          pendingTerminalMounts.catch(() => {});
        } else tm = await writeCreateMounts(tx, sbxId, auth.orgId, placement.hostId, preparedMounts, tpl.id, heldMounts, mayWriteVolumes(auth));
        cm = tm;
        if (tm.ms) {
          timing.charge('wm_insert', tm.ms.insert); timing.charge('wm_writer', tm.ms.writer);
          // Its own line, not a phase: the clock caps charged parts at the time left, so a
          // part of wm_insert would always read 0 there. rows = the INSERTs' replies alone.
          // spawn: each spawn write's reply and the mount pass's start, ms from the writes' dispatch.
          const sp = spawnAt ? ` spawn=${Object.entries(spawnAt.at).map(([k, v]) => `${k}:${Math.round(v)}`).join(',')}`
            + `${passAt != null ? `,pass:${Math.round(passAt)}` : ''}` : '';
          console.log(`[create-wm] ${sbxId} rows=${Math.round(tm.ms.rows)} insert=${Math.round(tm.ms.insert)} writer=${Math.round(tm.ms.writer)}${sp}`);
        }
        timing.mark('w_mount_rows');
        timing.mark('w_single_writer');
      }
      } finally {
        // Also on a snapshot/read/check failure before the mount pass finishes:
        // no row query outlives its transaction callback, and the first row
        // failure remains authoritative rather than a later 25P02.
        if (pendingMountRows && !terminalMountPlan) await pendingMountRows;
      }
      if (terminalGates && terminalPrivateMounts && !terminalMountPlan) {
        // Mount SQL above used the transaction-local host expression. Its pass
        // (including optional-savepoint recovery) and every row reply are now
        // joined, so RETURNING is already in hand, without another read flight.
        // Resolve identity before building any JS payload or comparing row hosts.
        const inserted = plainInserted ? (await plainInserted)[0] : undefined;
        if (!inserted?.hostId) throw new Error('terminal mounted create has no placed host');
        placement = { ...placement, hostId: inserted.hostId };
        if (tm.bootSnapshot) tm.bootSnapshot = { ...tm.bootSnapshot, hostId: inserted.hostId };
      }
      // The scratch disk's row, on this host. enqueueHostCommand reads it back
      // (same transaction) into the boot payload's `scratch`.
      if (scratchReq) await insertScratchRow(tx, { sandboxId: sbxId, orgId: auth.orgId, createdBy: auth.userId ?? null, sizeGb: scratchReq.sizeGb, hostId: placement.hostId });
      timing.mark('w_mounts');
      // The `egress` bytes the host applies to the TAP before the VM starts.
      //
      // The EFFECTIVE policy, not the tenant's: the transform rules and domains
      // of the bindings inserted moments ago, merged in. Local locked inputs
      // avoid rereading our own rows. The separate-global fallback reads on `tx`, so it
      // sees rows this transaction has not committed yet — which is the whole
      // reason the inserts are above and not below. Without the merge the box
      // boots enforcing the tenant policy alone and the credential's own rule
      // arrives later, out of band.
      //
      // Gated on there being bindings at all: a create with no secrets must not
      // pay an extra read, and `netPolicy` alone is already byte-exact for it.
      const egressWire = attachSet.length
        ? (attachedPolicy !== undefined ? attachedPolicy : await effectivePolicy(tx, sbxId, netPolicy))
        : netPolicy;
      // Plain rows are already on the wire in FK order; the command's reads
      // still run behind them on this connection. Its INSERT can therefore
      // carry COMMIT without awaiting a separate row-reply flight first.
      // Keep the ordinary entry point for its existing failure/retry hooks.
      const dispatchingCommit = () => {
        spawnCommitDispatched = true;
        createCommit.sent = true;
        const tail = createAuditTail(c, sbxId);
        // The live response SELECT follows COMMIT, not a precommit snapshot.
        // Waiting creates still read after their wait and host mount reports.
        const projectMounts = !body.wait && !c.req.query('wait_for_state')
          && (preparedMounts.length > 0 || heldMounts.length > 0);
        const projectSecrets = attachSet.length > 0 && !GLOBAL_DB_IS_SEPARATE
          && !body.wait && !c.req.query('wait_for_state');
        const secretOffset = projectMounts ? 2 : 1;
        const replies = tx.setCommitTail(tail.token, [tail.query,
          ...(projectMounts ? [sandboxMountsQuery(tx, sbxId)] : []),
          ...(projectSecrets ? committedCreateSecretsQueries(tx, sbxId) : [])]);
        if (projectSecrets) {
          const read = replies.then((results: PromiseSettledResult<any>[]) => {
            const state = results[secretOffset], set = results[secretOffset + 1];
            if (state?.status !== 'fulfilled' || set?.status !== 'fulfilled') {
              throw new Error('committed secret projection failed');
            }
            return committedCreateSecretsState(sbxId, state.value, set.value);
          });
          committedSecretsRead = read;
          read.catch(() => {}); // unused on failed create/retry; fallback after success
        }
        committedAudit = () => tail.finish(replies);
        if (projectMounts) {
          const read = replies.then((results: PromiseSettledResult<any>[]) => {
            const reply = results[1];
            if (!reply || reply.status === 'rejected') throw reply?.reason ?? new Error('missing committed mounts reply');
            return serializeNamedMountRows(reply.value);
          });
          committedMountsRead = read;
          read.catch(() => {}); // create failure/retry may never consume it
        }
      };
      if (fencedCreate) {
        // Both pointer and immutable original outward body precede the enqueue
        // that dispatches terminal COMMIT. Never move this into its commit tail.
        const region = effectiveRegion ?? publicRegionForDatacenter(hostRow?.region ?? null);
        const response = { id: sbxId, name: body.name ?? null, state: 'provisioning', host_id: placement.hostId,
          via: useRestore ? 'restore' : 'cold-boot', region, api_url: apiOriginForRegion(region),
          pool: reqPool, pool_fallback: reqPoolFallback, placed_pool: hostRow?.pool ?? placement.pool ?? null };
        await tx.update(sandboxIdempotencyKeys).set({ response }).where(and(
          eq(sandboxIdempotencyKeys.orgId, auth.orgId), eq(sandboxIdempotencyKeys.actorKey, actorKey), eq(sandboxIdempotencyKeys.key, fencedCreate.key)));
        await recordRegionalCreate({ select: tx.select.bind(tx), insert: tx.insert.bind(tx), update: tx.update.bind(tx) } satisfies Pick<DbTx, 'select' | 'insert' | 'update'>, fencedCreate, sbxId);
      }
      const enqueueBoot = pendingSpawnWrites
        ? (args: Parameters<typeof enqueueSpawnAndCommit>[0], t: typeof tx) =>
          enqueueHostCommand(args, t, dispatchingCommit)
        : (args: Parameters<typeof enqueueSpawnAndCommit>[0], t: typeof tx) =>
          enqueueSpawnAndCommit(args, t, dispatchingCommit);
      const enqueueWrite = enqueueBoot({
        hostId: placement.hostId,
        sandboxId: sbxId,
        op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create',
        ...(createVisTimeoutS !== undefined ? { visibilityTimeoutS: createVisTimeoutS } : {}),
        payload: useRestore
          // ramMb: the guest's RAM (BURST RAM: a landed burst capture's), what the host sizes the VM's scope by.
          ? { sandboxId: sbxId, templateName: burst?.snapshotName ?? cfg!.snapshotName, cpu: body.cpu, ramMb: createRamMb, ...createEnvPayload(body.envVars),
              runtime, orgId: auth.orgId, worker: worker ?? undefined,
              ...(egressWire ? { egress: toHostPayload(sbxId, egressWire) } : {}),
              // An org with restoreFastNet: the host skips the shell MAC stamp for
              // a native agent (host-agent restoreCloneOpts). Sent only when on,
              // so every other restore's payload is what it was.
              ...(restoreFastNetEnabled(auth.orgId) ? { fastNet: true } : {}),
              // An org with restore CPU headroom: the host lets the VM's scope use this
              // many CPUs above its vCPUs until the restore's prefault is done
              // (host-agent restore_cpu_headroom.go). Sent only when on.
              ...restoreCpuHeadroomPayload(auth.orgId),
              // An org with exec priority: for the guest's first seconds, the host
              // raises its scope's cpu.weight while an RPC to it runs (host-agent
              // exec_priority.go). Sent only when on.
              ...restoreExecPriorityPayload(auth.orgId),
              // An org with holes served natively: the host's CH registers only the
              // snapshot's data with its userfaultfd, and the kernel serves the
              // holes (host-agent holes_native.go). Sent only when on.
              ...restoreHolesNativePayload(auth.orgId),
              // An org with deferred guest chores: the host starts the guest's /tmp
              // migration and baseline a second after the restore, past the first
              // command (host-agent guest_chores.go). Sent only when on.
              ...restoreDeferGuestChoresPayload(auth.orgId),
              // An org with one-trip restores: the host asks the guest once (restore_init: the
              // reseed, the move without a link bounce, the env, the identity) and verifies by the
              // guest's own ARP (host-agent restore_one_trip.go). Sent only when on.
              ...restoreOneTripPayload(auth.orgId),
              // Wake-up list refinement: up to this many restores of an image with a list
              // also record their misses into it (host-agent template_hot_refine.go). Sent only when on.
              ...templateHotRefinePayload(),
              // An org with burst vCPUs restoring its burst capture (above): the vCPUs that capture has.
              // The host caps the VM's scope at them and weighs it as cpu. Sent only then (never for a
              // capture that bursts RAM alone).
              ...(burst?.vcpus ? { cpuMax: burst.vcpus } : {}),
              // The cold-only fields of the create below, so a restore the host
              // reports broken falls back to a cold boot of this same sandbox
              // with exactly this payload (restoreColdFallback.ts). The shared
              // fields are not repeated; the host-agent ignores this key.
              [COLD_FALLBACK_KEY]: {
                // Burst vCPUs for the fallback's cold boot (coldBurstN above).
                ...(coldBurstN ? { cpuMax: coldBurstN } : {}),
                diskGb: body.disk_gb, gpus: body.gpus,
                vsockCid: placement.vsockCid, kernelPath: tpl.kernelPath, rootfsPath: tpl.rootfsPath,
                templateId: tpl.id,
                manifestS3Key: tpl.manifestS3Key ?? undefined,
                manifestS3Bucket: manifestBucketForPlacement ?? undefined,
                totalSizeBytes: tpl.totalSizeBytes ?? undefined,
              } }
          // ramMb: the guest's RAM, what its row records (BURST RAM: a landed burst's M, else the ask).
          : { sandboxId: sbxId, cpu: body.cpu, ramMb: createRamMb, diskGb: body.disk_gb, gpus: body.gpus,
              // Burst vCPUs for this cold boot (coldBurstN above): absent unless the org has the grant.
              ...(coldBurstN ? { cpuMax: coldBurstN } : {}),
              // Which backend to run, and whose prefix its storage belongs to.
              // The host mints this sandbox's gateway credential from the ORG —
              // never from anything the guest can influence — which is the same
              // split the peer allowlist uses: the CP decides identity, the host
              // enforces it, the guest is never asked. Additive on the wire; an
              // agent that predates the field ignores it and boots a microVM,
              // which is what every row is today.
              runtime, orgId: auth.orgId, worker: worker ?? undefined,
              // Applied to the TAP before the VM starts — see startVM in the
              // host-agent. A failure there fails the START rather than
              // downgrading to open egress.
              ...(egressWire ? { egress: toHostPayload(sbxId, egressWire) } : {}),
              vsockCid: placement.vsockCid, kernelPath: tpl.kernelPath, rootfsPath: tpl.rootfsPath,
              // A big env goes by reference: the poll reads it from the row
              // this transaction inserted (hostCommandEnv.ts).
              ...createEnvPayload(body.envVars),
              // Chunked-template materialization. When the template was
              // pushed to S3 as content-addressed chunks, send the manifest
              // key + expected size so host-agent fetches it on demand if
              // the rootfs file isn't already present locally. Legacy
              // templates leave these undefined and rely on the host pin.
              templateId:     tpl.id,
              manifestS3Key:  tpl.manifestS3Key ?? undefined,
              // The bucket the manifest actually lives in. Omitted for older
              // templates (column NULL), where the host falls back to its own
              // PT_S3_BUCKET — today's behaviour, unchanged. Once a second
              // region exists this is what stops a US host resolving an
              // EU-built key against the wrong bucket.
              manifestS3Bucket: manifestBucketForPlacement ?? undefined,
              totalSizeBytes: tpl.totalSizeBytes ?? undefined,
              // The size comes from the row (enqueueHostCommand); `from` only on
              // this first boot: the host copies that sandbox's file when it
              // holds it, and starts empty otherwise.
              ...(scratchReq?.from ? { scratch: { sizeGb: scratchReq.sizeGb, from: scratchReq.from } } : {}) },
        createBootSnapshot: tm.bootSnapshot,
        ...(terminalMountPlan ? { terminalMountPlan } : {}),
        replayKnown: { metadata: sbxMetadata, hasLiveSecrets: attachSet.length > 0,
          hasVolMounts: tm.prepared.length > 0, secretPolicyV: hostRow?.secretPolicyV ?? null },
        // Breaks the enqueue's wait (below, before 'writes') into its reads.
        phase: (name, ms) => timing.charge(name, ms),
      }, tx);
      timing.mark('w_policy');
      // On the collapsed plain path the sandbox INSERT + watermark were deferred
      // above; await them together with the enqueue so all three travel as one
      // pipelined round trip. Otherwise the inserts already completed and this is
      // just the enqueue. An error on any of them rejects here and rolls the
      // whole transaction back exactly as the sequential form did.
      enqueueWrite.catch(() => {}); // observed below, even on a row failure
      try {
        if (pendingSecretParents) await pendingSecretParents;
        if (pendingSecretBindings) await pendingSecretBindings;
        if (pendingSpawnWrites) { await pendingSpawnWrites; timing.mark('w_pending'); }
        if (pendingMountRows && terminalMountPlan) await pendingMountRows;
        if (pendingTerminalMounts) await pendingTerminalMounts;
      } catch (e) {
        // A failed row aborts the transaction; wait for the terminal batch's
        // failure too before its connection is released or the body is retried.
        await enqueueWrite.catch(() => {});
        throw e;
      }
      await enqueueWrite;
      timing.mark('writes');

      const inserted = plainInserted ? (await plainInserted)[0] : null;
      outcome = { kind: 'cold', sbxId, placement: terminalGates ? { ...placement, hostId: inserted!.hostId! } : placement, useRestore, placedPool: inserted?.placedPool ?? hostRow?.pool ?? placement.pool ?? null,
        hostRegion: inserted ? inserted.region : hostRow ? hostRow.region ?? null : undefined, exposures: insertExposures,
        ramReleaseMb: early === undefined ? 0 : ramSurplusMb };
      } finally {
        // Also drain a binding INSERT if snapshot/mount/policy construction
        // failed before enqueue; the original binding SQL error wins.
        const drained = await Promise.allSettled([pendingSecretParents, pendingSecretBindings, earlyPlacement, terminalPending]);
        // An early resolution may belong to a replay/refusal: drain it without
        // overriding that verdict, as for the ordinary late resolution path.
        await earlyLockedSecrets;
        // A replay, refusal or SQL error still drains speculative siblings
        // before the callback exits. Prefer the binding error, then the original
        // gate error, to downstream 25P02 failures.
        for (const result of drained) if (result.status === 'rejected') throw result.reason;
      }
    }));
    }, { alsoRetry: (e) => {
      // A server SQLSTATE plus the completed transaction rejection proves a
      // whole rollback. Never retry a lost COMMIT acknowledgement here.
      if (optimisticMountAttempt && (e?.code === 'PTA05' || e?.code === '55P03')) {
        optimisticMounts = false; early = undefined; return true;
      }
      if (terminalGates && (e?.code === 'PTA01' || e?.code === 'PTA04')) {
        terminalGates = false; early = undefined; inflightGated = false; return true;
      }
      return isVsockCidCollision(e) || (!spawnBodyDone && !spawnCommitDispatched && isTransientDbConnectionError(e));
    } }); }, { burst: spawnBurst }); } catch (e: any) {
      if (!terminalGates || e?.code !== 'PTA03') throw e;
      early = undefined;
      outcome = { kind: 'no_capacity', pinnedHostId: null };
      deferral.wanted = true;
    }
    if (gateRefusal) return gateRefusal;
    timing.mark('commit');
    // Committed with the sandbox INSERT, so the admission was deleted with it.
    // Any other outcome committed nothing that holds the slot.
    if (outcome?.kind === 'cold') inflightAdmissionConsumed = true;
    // The early reservation became the committed sandbox's allocation; any other
    // outcome committed no sandbox, so it is returned now.
    if (terminalGates) early = undefined;
    // The committed create's host command now counts in the depth key itself;
    // any other outcome committed nothing for its placements.
    settleBurstSpread(burstSpread, outcome?.kind === 'cold' ? outcome.placement.hostId : null);
    if (outcome?.kind === 'cold') earlyKept = true;
    else if (early) {
      await releaseCapacity(early.id, body.cpu, placeRamMb, placeDiskGb, body.gpus).catch(() => {});
      early = undefined;
    }
    // A burst RAM create that did not land (BURST RAM, landedRam) runs at the RAM it asked for, while its placement
    // reserved M: M - ask goes back now, off the answer's path, leaving the booking a create of the ask would have
    // made, and never below what the host's live sandboxes hold (a recompute may have run since the commit:
    // scheduler.ts releaseRamAboveLive). Lost, the recompute takes it back once the reservation's grace is over.
    if (outcome?.kind === 'cold' && outcome.ramReleaseMb) {
      fireForget('burst-ram release', releaseRamAboveLive(outcome.placement.hostId, outcome.ramReleaseMb));
    }
    // THE DEFERRED RECOMPUTE, run here and only here: the transaction has ended,
    // so the advisory lock is released and this request holds no pooled
    // connection. Retry the whole admission once — a leaked allocation dropped
    // by the recompute is exactly the case the inline retry existed to serve.
    if (outcome?.kind === 'no_capacity' && deferral.wanted && reconcileRetriesLeft > 0) {
      reconcileRetriesLeft--;
      await reconcileHostCapacity(null).catch(() => {});
      deferral = newCapacityReconcileDeferral();
      continue;
    }
    // NO ROOM, BUT POOLED BROWSERS HOLD SOME. A warm-pool browser (browsers/warmPool.ts) is platform
    // inventory, no one's until a create claims it, so a create comes first: the fewest pooled browsers
    // on one host are retired, the hosts' allocation is recomputed from the rows (their deleted_at is
    // set), and the admission runs once more. Never for a warm-pool fill itself.
    // Not for a GPU create either: no browser runs on a GPU host.
    if (outcome?.kind === 'no_capacity' && poolEvictionsLeft > 0 && !serviceMetadataOf(c)?.pool && !(body.gpus > 0)) {
      poolEvictionsLeft--;
      const pinned = outcome.pinnedHostId;
      const evicted = await import('../browsers/service')
        .then(({ evictPooledFor }) => evictPooledFor({ cpu: body.cpu, ramMb: placeRamMb, pool: askedPool, region: effectiveRegion, hostId: pinned }))
        .catch((e) => { console.warn(`[sandboxes] pooled browsers could not be evicted for a create: ${(e as Error).message}`); return 0; });
      if (evicted > 0) {
        await reconcileHostCapacity(null).catch(() => {});
        deferral = newCapacityReconcileDeferral();
        continue;
      }
    }
    break;
    }
    } catch (caught: any) {
      // A speculative key SQL error may also reject the driver's transaction
      // scope. External gates still decide first, exactly as before overlap.
      if (gateRefusal) return gateRefusal;
      const e: any = (gateError as { error: unknown } | null)?.error ?? caught;
      if (terminalGates) {
        early = undefined; // Every terminal reservation ended with this rollback.
        if (e?.code === 'PTA02') {
          const refusal = JSON.parse(e.detail);
          if (refusal.resource === 'inflight') return inflightExceeded(Number(refusal.inflight), orgLimits(auth.orgId).inflight);
          const resource = refusal.resource as 'cpu' | 'ram_mb' | 'disk_gb';
          const adding = resource === 'cpu' ? body.cpu : resource === 'ram_mb' ? placeRamMb : body.disk_gb;
          auditPoolExceeded(auth, c, resource, { resource, used: Number(refusal.used), adding, cap: Number(refusal.cap) });
          return poolExceeded(resource, Number(refusal.used), adding, Number(refusal.cap));
        }
      }
      // Spawn admission shed. This control plane is already running as many
      // spawn transactions as it can without starving the rest of its database
      // pool. 503 (not 429): nothing about the CALLER is wrong and nothing was
      // created — it is this process that is out of room, and the next attempt
      // may well land on another instance. Braked and given a spread
      // Retry-After so the refusal cannot become its own load. See
      // spawnAdmission.ts and sheddingBrake.ts.
      if (e instanceof SpawnBusyError) {
        await brakeShed();
        c.header('Retry-After', String(shedRetryAfterSeconds()));
        return c.json({ error: e.message, code: 'spawn_busy', cap: e.cap }, 503);
      }
      // The in-transaction secrets re-check refusing (see the binding INSERTs).
      // Answered with the SAME status and code the unlocked pre-check produces,
      // because to the caller they are the same refusal — the only difference is
      // that this one lost a race with a delete or a routing edit. The
      // transaction has already rolled back, so nothing was created.
      if (e instanceof SecretInputError) {
        return c.json({ error: e.message, code: e.code, ...(e.detail ?? {}) }, e.status);
      }
      if (e instanceof PolicyCapError) {
        return c.json({ error: e.message, code: policyCapCode(e.cap), cap: e.cap, limit: e.limit, host: e.host ?? null }, 409);
      }
      // Idempotency-Key race backstop. In practice this is the ADMIN path:
      // admins skip the per-org advisory lock, so two concurrent admin spawns
      // with the same key can both pass the lookups and collide on
      // sbx_idem_org_actor_key_uniq. Matched on the exact constraint name — it
      // shares no substring with 'org_name' or 'host_vsock_cid', so it can
      // neither shadow nor be shadowed by the branches below.
      // Note: the losing racer blocks on the winner's uncommitted unique tuple
      // while already holding host-row locks from schedule()/scheduleOnHost.
      // That is a new cross-transaction wait edge in a tx with a 40P01 history,
      // which is why the key INSERT sits adjacent to the sandbox INSERT (the
      // window stays minimal) and why it degrades to a retry, not a 500:
      // withRetry retries 40P01, and a 23505 on this index surfaces here.
      if (idemKey && isUniqueViolation(e) && pgConstraintName(e) === 'sbx_idem_org_actor_key_uniq') {
        const [k] = await db.select().from(sandboxIdempotencyKeys).where(and(
          eq(sandboxIdempotencyKeys.orgId, auth.orgId),
          eq(sandboxIdempotencyKeys.actorKey, actorKey),
          eq(sandboxIdempotencyKeys.key, idemKey),
        )).limit(1).catch(() => [] as any[]);
        const replay = k ? await resolveReplay(k.sandboxId, (k.response as any) ?? null) : null;
        if (replay) return replay;
        return c.json({
          error: 'this Idempotency-Key refers to a sandbox that no longer exists — retry with a new key',
          code: 'idempotency_key_stale',
        }, 409);
      }
      // Backstop for the name uniqueness race the pre-check can't cover: the
      // admin path skips the per-org advisory lock, so two concurrent admin
      // spawns with the same name can both pass the pre-check and collide on
      // the partial unique index. Surface that as a clean 409, not a 500.
      if (isUniqueViolation(e) && !!pgConstraintName(e)?.includes('org_name')) {
        // The skipped name precheck used to refuse with a normal transaction
        // return, which gave this reservation back. An INSERT uniqueness error
        // proves rollback (not an ambiguous COMMIT acknowledgement): preserve
        // that release instead of stranding capacity on duplicate-name bursts.
        if (plainIdentityAttempt && early) {
          await releaseCapacity(early.id, body.cpu, placeRamMb, placeDiskGb, body.gpus).catch(() => {});
          early = undefined;
        }
        // Identity-at-INSERT can encounter the name index before the key
        // index for an identical keyed racer. After proven rollback, the
        // winner's authoritative actor-scoped key decides replay/mismatch.
        if (plainIdentityAttempt && idemKey) {
          const [winner] = await db.select().from(sandboxIdempotencyKeys).where(and(
            eq(sandboxIdempotencyKeys.orgId, auth.orgId),
            eq(sandboxIdempotencyKeys.actorKey, actorKey),
            eq(sandboxIdempotencyKeys.key, idemKey),
          )).limit(1);
          if (winner) {
            if (winner.requestHash !== requestHash) return c.json({
              error: 'this Idempotency-Key was already used with a different request body',
              code: 'idempotency_key_reused',
            }, 422);
            const replay = await resolveReplay(winner.sandboxId, (winner.response as any) ?? null);
            if (replay) return replay;
          }
        }
        return c.json({ error: `name '${raw.name}' is already in use by another active sandbox in this org`, code: 'name_taken', name: raw.name }, 409);
      }
      // A vsock-cid collision that survived every in-tx retry means the host is
      // genuinely saturated — a capacity condition, not a server fault. 503.
      if (isVsockCidCollision(e)) {
        return c.json({ error: 'host saturated — could not allocate a vsock cid', code: 'capacity' }, 503);
      }
      // A mount refusal from inside the transaction (insertMountRows'
      // private cap, assertSingleWriter): nothing was created.
      if (e instanceof VolConflict) return volReply(c, e);
      throw e;
    } finally {
      // Every exit that did not commit a sandbox gives its in-flight slot back
      // now: a refusal from inside the transaction, a shed, an error. Awaited,
      // so the next create from this org already sees the slot free.
      if (inflightAdmissionId && !inflightAdmissionConsumed) await releaseInflight(inflightAdmissionId);
      // A throw BEFORE any spawn transaction began (a busy shed in withSpawnSlot)
      // committed nothing: return the reservation. A throw AFTER one began is
      // ambiguous -- a COMMIT the database applied can still reach us as an error
      // (CONNECTION_ENDED on the acknowledgement), and then a sandbox exists that
      // this reservation is the only allocation for. Releasing it would undercount
      // the host, which admits more than fits; keeping it overcounts until the
      // reconciler's per-cycle recompute, which is the safe direction.
      // The burst-spread notes follow the reservation: nothing committed, dropped.
      // A transaction that may have committed settles as committed now: a later
      // read counts that host command only if it exists.
      settleBurstSpread(burstSpread, !spawnTxBegan || keyOnlyTransaction ? null : lastSpreadHost(burstSpread));
      // Its spawn transaction is over, committed or not: no longer in flight for the next create's burst test.
      arrival.end();
      if (early && !earlyKept && (!spawnTxBegan || keyOnlyTransaction)) await releaseCapacity(early.id, body.cpu, placeRamMb, placeDiskGb, body.gpus).catch(() => {});
      else if (early && !earlyKept) console.warn(`[spawn] reservation on ${early.id} kept after a spawn transaction threw; the reconciler's recompute settles it`);
    }

    if (cm) [preparedMounts, heldMounts] = [cm.prepared, cm.held];
    // POST-COMMIT WAKE. The sandbox.create/restore_clone enqueue above runs INSIDE the
    // transaction, so enqueueHostCommand deliberately does not signal (the row is
    // invisible until COMMIT and the wakeup would be consumed against an empty claim —
    // see the comment there). Signal here, where the row is committed and a long-polling
    // host is guaranteed to find it.
    //
    // Measured on dev without this: sandbox.create dispatch p50 was 19,994 ms — the full
    // long-poll window — because nothing woke the host. With it, 2-48 ms.
    if (outcome?.kind === 'cold' && outcome.placement?.hostId) wakeHost(outcome.placement.hostId);
    // P4 prewarm (vol/prewarm.ts): the host pulls the mounts' blocks into its
    // cache while the box boots. Off unless flags.vol_prewarm_enabled; never
    // fails the create.
    if (outcome?.kind === 'cold' && outcome.placement?.hostId && preparedMounts.length) {
      const prewarmHost = outcome.placement.hostId, prewarmMounts = preparedMounts;
      fireForget('vol-prewarm', import('../vol/prewarm').then((m) => m.prewarmForPlacement(prewarmHost, auth.orgId, prewarmMounts)));
    }

    // ── post-tx: surface errors as HTTP, run side effects on success ──
    // Replay resolved under the advisory lock. maybeWait runs out here, never
    // inside the transaction.
    if (outcome.kind === 'replay') {
      const replay = await resolveReplay(outcome.sandboxId, outcome.stored);
      if (replay) return replay;
      // The box died between the in-tx check and now. Rare; tell the caller
      // rather than looping.
      return c.json({
        error: 'this Idempotency-Key refers to a sandbox that no longer exists — retry with a new key',
        code: 'idempotency_key_stale',
      }, 409);
    }
    if (outcome.kind === 'idem_mismatch') {
      return c.json({
        error: 'this Idempotency-Key was already used with a different request body',
        code: 'idempotency_key_reused',
      }, 422);
    }
    if (outcome.kind === 'name_taken') {
      return c.json({ error: `name '${outcome.name}' is already in use by another active sandbox in this org`, code: 'name_taken', name: outcome.name }, 409);
    }
    if (outcome.kind === 'inflight_exceeded') return inflightExceeded(outcome.inflight, outcome.cap);
    if (outcome.kind === 'pool_exceeded') {
      auditPoolExceeded(auth, c, outcome.resource, { resource: outcome.resource, used: outcome.used, adding: outcome.adding, cap: outcome.cap });
      return poolExceeded(outcome.resource, outcome.used, outcome.adding, outcome.cap);
    }
    if (outcome.kind === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to create sandboxes', code: 'insufficient_credits' }, 402);
    }
    if (outcome.kind === 'owner_gone') return c.json({ error: 'what this sandbox was for needs it no more', code: 'owner_gone' }, 409);
    if (outcome.kind === 'policy_unsupported') {
      // 503, not 400: the request is valid and will succeed once the fleet is
      // rolled. Explicit about WHY, because "no capacity" would send an operator
      // hunting for a resource problem that does not exist.
      fireForget('audit', audit(auth, 'sandbox.create.no_capacity', `network_policy_unsupported@host=${outcome.hostId}`, c));
      return c.json({
        error: 'no host available that can enforce the requested network policy — '
          + 'this sandbox was NOT created rather than started without it',
        code: 'network_policy_unsupported',
        host_id: outcome.hostId,
        region: effectiveRegion,
      }, 503);
    }
    if (outcome.kind === 'secrets_unsupported') {
      // 503 for the same reason as policy_unsupported: the request is valid and
      // succeeds once the fleet is rolled. Named separately so an operator sees
      // "roll the host agents" rather than "buy more capacity".
      fireForget('audit', audit(auth, 'sandbox.create.no_capacity', `secrets_unsupported@host=${outcome.hostId}`, c));
      return c.json({
        error: 'no host available that can carry an org secret — this sandbox was NOT '
          + 'created rather than started with a credential it could not use',
        code: 'secrets_unsupported_host',
        host_id: outcome.hostId,
        region: effectiveRegion,
      }, 503);
    }

    if (outcome.kind === 'no_capacity') {
      // A required shared-volume mount places only on a host that serves
      // shared volumes (scheduler volGate). With none live the answer is the
      // one a shared-volume create gets (api/volumes.ts), not "capacity".
      if (mountNeeds.minSharedfsV && !(await sharedfsServed(db))) {
        return err(c, 503, 'sharedfs_unavailable', 'no host serves Drives right now; retry, or mount it with "required": false',
          { retryable: true, retry_after: 30 });
      }
      // Record which ready hosts were skipped and why. "no capacity" is the
      // same answer whether the fleet is full or a healthy host is cordoned,
      // and the second case sends an operator looking for a resource problem
      // that does not exist. Best-effort; a diagnostic failure preserves the
      // 503. The per-host list goes to the audit record (the admin capacity
      // view reads it there), never to the caller: it names hosts and carries
      // their allocation counters, i.e. every tenant's aggregate usage. The
      // caller gets `resource`, the one answer derived from it.
      const excluded = await placementExclusions(effectiveRegion, db, {
        cpu: body.cpu, ramMb: placeRamMb, diskGb: placeDiskGb, gpus: body.gpus, gpuType: body.gpu_type ?? null,
        pinnedHostId: outcome.pinnedHostId,
        pool: reqPool, poolFallback: reqPoolFallback,
        vol: mountNeeds,
        ramOvercommit,
      }).catch(() => []);
      const shortfall = capacityShortfall(excluded);
      // Capture the best-effort post-refusal diagnosis before returning it.
      // Host counters can recover before an operator reads the alert; the
      // request shape alone cannot distinguish an allocation limit from a
      // health gate. Keep the existing action/resource ID for alert consumers.
      fireForget('audit', audit(auth, 'sandbox.create.no_capacity', `${body.cpu}c/${body.ram_mb}m/${body.disk_gb}g${effectiveRegion ? `@${effectiveRegion}` : ''}${outcome.pinnedHostId ? `@host=${outcome.pinnedHostId}` : ''}`, c, {
        requested: { cpu: body.cpu, ram_mb: body.ram_mb, disk_gb: body.disk_gb, gpus: body.gpus ?? 0, ...(body.gpu_type ? { gpu_type: body.gpu_type } : {}) },
        region: effectiveRegion, pinned_host: outcome.pinnedHostId, excluded_hosts: excluded,
        ...(shortfall ? { resource: shortfall } : {}),
        ...(reqPool ? { pool: reqPool, pool_fallback: reqPoolFallback } : {}),
      }));
      return c.json({
        error: outcome.workerHost ? `no capacity on the host Worker ${worker}'s cells run on: a Worker's cells must reach each other, so they share one host`
          : noCapacityMessage(shortfall, Boolean(outcome.pinnedHostId)),
        // The same code a start's capacity refusal carries: a client can tell
        // "no host has room for this size" from the org's in-flight cap (429)
        // and ask for a smaller box instead of waiting it out.
        code: 'capacity',
        // What ran out (ram, cpu, disk, gpu, volume_hosts, hosts_unavailable),
        // so a caller can count and react to it without parsing the message.
        // Absent when the post-refusal diagnosis found nothing to name.
        ...(shortfall ? { resource: shortfall } : {}),
        region: effectiveRegion, pinned_host: outcome.pinnedHostId,
        // Which pools were tried, so a strict pooled refusal reads as "the
        // pool is full", not as "the fleet is full".
        ...(reqPool ? { pool: reqPool, pool_fallback: reqPoolFallback } : {}),
        ...(mountNeeds.minVolV ? { requires_volume_host: true, ...(mountNeeds.minVolChunkV ? { requires_vol_chunk_v: mountNeeds.minVolChunkV } : {}) } : {}),
      }, 503);
    }

    // cold-boot post-tx side effects
    const { sbxId, placement, useRestore, placedPool, hostRegion, exposures: insertedExposures } = outcome;
    if (body.ssh_keys.length > 0) {
      (async () => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          // Three columns, not the row: this runs every 50 ms for up to 30 s,
          // and a full row carries env_vars and metadata, hundreds of KB on some.
          const [s] = await db.select({ state: sandboxes.state, internalIp: sandboxes.internalIp, deletedAt: sandboxes.deletedAt })
            .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
          if (s?.state === 'running' && s.internalIp) {
            const keys = body.ssh_keys.join('\n') + '\n';
            await writeFile(sbxId, '/root/.ssh/authorized_keys', new TextEncoder().encode(keys), 0o600).catch((e) =>
              console.warn(`[ssh] inject failed for ${sbxId}: ${e.message}`));
            return;
          }
          if (s?.state === 'failed-start' || s?.deletedAt) return;
          await Bun.sleep(50);
        }
        console.warn(`[ssh] timeout waiting for ${sbxId} to be ready for key inject`);
      })().catch(() => {});
    }
    // The agents' ChatGPT login files; a create that waits answers once they are there.
    const chatgptDelivered = deliverChatgptLogins(sbxId, chatgptLogins, body.envVars as Record<string, string>);
    // A non-waiting create answers from the committed rows now: its mount
    // projection (including the stale check) needs no audit result, so start
    // that read beside the audit instead of one round trip after it. Only the
    // read is early: createdMounts still handles errors and announces holds at
    // the response below. A waiting create must read AFTER its wait, so the
    // response reflects the host's mount report rather than a pre-boot view.
    const createMountsRead = committedMountsRead ?? (!body.wait && !c.req.query('wait_for_state')
      && (preparedMounts.length || heldMounts.length) ? sandboxMounts(sbxId) : undefined);
    createMountsRead?.catch(() => {}); // judged below, with the same best-effort lookup failure
    if (committedAudit) await committedAudit();
    else await audit(auth, 'sandbox.create', sbxId, c);
    // Join the full projection before the post phase and later response work:
    // no read is left racing an early return (for example an exposure error).
    // Lookup errors are still logged/serialized by createdMounts below.
    await createMountsRead?.catch(() => {});
    await committedSecretsRead?.catch(() => {});
    fireForget('emitCreate', emitCreate(auth.orgId, sbxId, auth.userId ?? null, body.cpu, body.ram_mb, body.disk_gb));
    // The metering watermark is seeded INSIDE the create transaction above, not
    // here. The reconciler's repair sweep (cycle step 3.54) remains the safety
    // net for the deploy window, where the old color still serves creates.
    // A warm-pool browser's sandbox (browsers/warmPool.ts) is no caller's until a create claims it:
    // its org gets no webhook for it.
    if (!serviceMeta?.pool && !poolMark) fireForget('webhook.sandbox.created.cold', webhookEmitterModule().then(({ fireWebhook }) =>
      fireWebhook(auth.orgId, 'sandbox.created', {
        sandbox_id: sbxId, host_id: placement.hostId, template: tpl.name,
        cpu: body.cpu, ram_mb: body.ram_mb, disk_gb: body.disk_gb,
        via: useRestore ? 'restore' : 'cold-boot',
      })));
    timing.mark('post');
    const timingLine = timing.line();
    console.log(`[create-timing] ${sbxId} org=${auth.orgId} host=${placement.hostId} ${timingLine}`);
    recordCreateTiming({ sandboxId: sbxId, orgId: auth.orgId, hostId: placement.hostId, line: timingLine });
    const createSeen: WaitSeen = {};
    const finalState = await maybeWait(c, sbxId, 'provisioning', body.wait, { since: waitSince, seen: createSeen });
    // Only the final committed event can replace the postwait read. Backstop,
    // cross-CP and payloadless wakes deliberately keep the live lookup below.
    let waitedMountsRead: ReturnType<typeof sandboxMounts> | undefined;
    if (createSeen.state === finalState && 'createMounts' in createSeen) {
      waitedMountsRead = Promise.resolve().then(() => sandboxMountsFromEvent(createSeen.createMounts));
      // Drain the bounded advisory stale lookup before any exposure early return.
      await waitedMountsRead.catch(() => {});
    }
    if (finalState === 'running') await chatgptDelivered;
    // Env delivery splits by path:
    //  - TRUE cold-boot (useRestore=false): the pre-boot overlay file carries it
    //    (host-agent writes /etc/pt-env via debugfs before CH starts; pt-init
    //    reads it and exports into its exec env, so s6 inherits it on first start).
    //    No post-boot fixup needed.
    //  - restore_clone (useRestore=true): it's a CoW restore of a snapshot whose
    //    env froze at BUILD time (only KORTIX_WARM_POOL=1) — the pre-boot overlay
    //    write never ran, so the running supervisor has NO per-session env and the
    //    daemon 503s "KORTIX_TOKEN unset". Push session env into the running guest
    //    via vsock writeFile + pt-apply-env, exactly like the warm-claim path.
    //    The snapshot's daemon resumes with the VM, so it's up by 'running'.
    if (useRestore && finalState === 'running' && Object.keys(body.envVars).length) {
      const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
      // Multiline values (e.g. the Slack initial prompt, ~2.8 KB across ~44 lines)
      // must NOT be dropped — the daemon then boots with an empty prompt, never
      // runs the first turn, and the message loads forever. Base64-encode any
      // value with a newline/NUL behind an `!b64!` marker so it stays on ONE
      // /etc/pt-env line; pt-apply-env (below) decodes the marker. Values without
      // newlines pass through verbatim.
      const encEnvValue = (v: string) =>
        /[\n\x00]/.test(v) ? `!b64!${Buffer.from(v, 'utf8').toString('base64')}` : v;
      const lines = Object.entries(body.envVars)
        .filter(([k]) => ENV_KEY_RE.test(k))
        .map(([k, v]) => `${k}=${encEnvValue(v as string)}`).join('\n') + '\n';
      // Replaced atomically (the agent's replace_file: a temp file, then rename): the host wrote
      // this file a moment ago and a restored browser's guest reads it now; a truncate-then-write
      // gave that reader a torn file, and about 1 browser in 8 ran with no fingerprint (e2e
      // 2026-12-03). A guest agent without replace_file gets the plain write, as before.
      const envBytes = new TextEncoder().encode(lines);
      await writeFileStream(sbxId, '/etc/pt-env', new Blob([envBytes]).stream(), envBytes.byteLength, 0o644, 120000, undefined, {}, { atomic: true })
        .catch((e) => {
          // Only an agent without replace_file gets the plain write; any other failure is reported, not redone.
          if (!isUnknownOpError({ ok: false, error: e?.message ?? String(e) })) throw e;   // as PUT /files does
          return writeFile(sbxId, '/etc/pt-env', envBytes, 0o644);
        })
        .catch((e) => console.warn('[restore /etc/pt-env write]', sbxId, e?.message ?? e));
      fireForget('pt-apply-env-restore',
        execInvm(sbxId, ['/sbin/pt-apply-env'], 5000)
          .catch((e) => console.warn('[restore pt-apply-env]', sbxId, e?.message ?? e))
          .then(() => undefined));
    }
    let exposed: ExposedPort[] | undefined;
    if (body.expose && body.expose.length && finalState === 'running') {
      // Exposures the INSERT carried (createExposures) are only signed now: no round trip. A region
      // this transaction did not read, or any other list, goes through exposePorts as before.
      try {
        exposed = insertedExposures && hostRegion !== undefined
          ? await createdExposures(sbxId, body.expose, insertedExposures.generations, hostRegion)
          : (await exposePorts(sbxId, body.expose)).ports;
      }
      catch (e) {
        // The sandbox exists; only its ports did not open. Say so and let the
        // caller retry POST /:id/expose rather than 500 a successful create.
        if (e instanceof TcpPortsExhausted) return err(c, 503, 'tcp_ports_exhausted', `${e.message}; sandbox ${sbxId} was created without its exposures`, { sandbox_id: sbxId });
        if (e instanceof TcpExposureLimit) return err(c, 409, 'tcp_exposure_limit', `${e.message}; sandbox ${sbxId} was created without its exposures`, { sandbox_id: sbxId });
        if (e instanceof ExposureLimit) return err(c, 409, 'exposure_limit', `${e.message}; sandbox ${sbxId} was created without its exposures`, { sandbox_id: sbxId });
        throw e;
      }
      if (exposed.some((x) => x.protocol === 'tcp')) refreshTcpIngress();
    }
    // The create response carries the sandbox's region and the API origin that
    // owns it, like every other sandbox object (withPublicRegion). SDK handles
    // pin themselves on create from exactly this field; without it a us-east
    // sandbox's handle silently talked to the apex. `effectiveRegion` is the
    // public region when the caller or template named one; otherwise the placed
    // host says where it landed.
    // For an org with spawnFewerRoundTrips, the region this create's own
    // transaction read for the host (the sandbox row was stamped with it) instead
    // of a read after COMMIT that the response waited a round trip for.
    const placedRegion = effectiveRegion ?? (fewerRoundTrips && hostRegion !== undefined ? publicRegionForDatacenter(hostRegion) : await (async () => {
      const rows = await db.execute(sqlExpr`SELECT region FROM hosts WHERE id = ${placement.hostId} LIMIT 1`) as Array<{ region: string | null }>;
      return publicRegionForDatacenter(rows[0]?.region ?? null);
    })());
    const created = {
      id: sbxId, name: body.name ?? null, state: finalState, host_id: placement.hostId, via: useRestore ? 'restore' : 'cold-boot',
      region: placedRegion, api_url: apiOriginForRegion(placedRegion),
      // Host pool: what was asked for and where it landed (pool 'fast' +
      // placed_pool 'general' = spilled to the general fleet).
      pool: reqPool, pool_fallback: reqPoolFallback, placed_pool: placedPool,
      ...(body.gpu_type ? { gpu_type: body.gpu_type } : {}),
      // Where the control plane's lookup saw a targeted residential exit (residentialExit.ts).
      ...(residentialExit ? { residential_exit: residentialExit } : {}),
      ...(ttlExpiresAt ? { expires_at: expiresAtJson(ttlExpiresAt) } : {}),
      ...(preparedMounts.length || heldMounts.length ? await createdMounts(auth.orgId, sbxId, heldMounts, waitedMountsRead ?? createMountsRead) : {}),
    };
    // Response fidelity for a later replay. Stored WITHOUT the `exposed` array:
    // preview tokens are not persisted a second time, so a replay never returns
    // URLs (re-call POST /:id/expose, which is idempotent). Fire-and-forget —
    // if it never lands, the replay reconstructs the minimal body instead.
    if (idemKey && !fencedCreate) {
      fireForget('idem.response', db.update(sandboxIdempotencyKeys).set({ response: created }).where(and(
        eq(sandboxIdempotencyKeys.orgId, auth.orgId),
        eq(sandboxIdempotencyKeys.actorKey, actorKey),
        eq(sandboxIdempotencyKeys.key, idemKey),
      )).then(() => undefined));
    }
    // The attached set, in the SAME shape GET /:id/secrets returns. Descriptors
    // only — no value, no placeholder. Read back from the committed rows rather
    // than echoed from the request, so `state` is the real answer ("arming"
    // while the box boots) instead of an optimistic one, and so a caller never
    // has to learn two shapes for the same fact. Deliberately NOT stored on the
    // idempotency record: a replay re-reads it, which is the only way it can be
    // current.
    const attached = attachSet.length
      ? await (committedSecretsRead?.catch(() => sandboxSecretsState(sbxId)) ?? sandboxSecretsState(sbxId))
      : undefined;
    const createBody = { ...created, ...(exposed ? { exposed } : {}), ...(attached ? { secrets: attached } : {}) };
    return createWaitExpired(c, body.wait, finalState)
      ? c.json({ ...createBody, wait_timed_out: true }, 202, { 'Retry-After': '5' })
      : c.json(createBody, 201);
    } finally {
      // A replay/refusal may never judge either read. Drain every sibling,
      // without letting an unused read's failure replace the original answer.
      await Promise.allSettled([createOpening?.drainSecrets?.(), tplEarly, earlyMountCaps, openingAffinity?.read, ...resolvedVolumes.values()]);
    }
  })))

  // GET /v1/sandboxes — list, scoped by org (admins see all if ?org_id= passed; otherwise own).
  //
  // Supports:
  //   ?state=running                — filter by lifecycle state
  //   ?name=web                     — sandboxes of exactly that name, case and all: at most one per region
  //   ?limit=N  (default 50, max 200)
  //   ?offset=N (default 0)
  //   ?paginated=true               — opt-in wrapped response shape:
  //                                   { rows, total, offset, limit, has_more }
  //                                   (default returns a bare array for E2B-SDK
  //                                   compatibility)
  .get('/', async (c) => {
    const listT0 = performance.now();
    const auth = c.get('auth');
    const stateFilter = c.req.query('state');
    // ?runtime=cell — the dashboard's runtime filter and the SDKs' list(). A
    // value the registry does not know is refused rather than matched against
    // nothing: an empty page for a typo looks exactly like "no cells", and that
    // is the question the caller was asking.
    const runtimeFilter = c.req.query('runtime');
    if (runtimeFilter !== undefined && !knownRuntime(runtimeFilter)) {
      return c.json({ error: `unknown runtime '${runtimeFilter}'`, known: Object.keys(RUNTIMES) }, 400);
    }
    const workerFilter = c.req.query('worker');
    // Exact, on the stored name. A blank or overlong one can name no sandbox (sbxNameSchema): refused,
    // because a caller whose variable came out empty would get the whole list for one sandbox.
    const names = c.req.queries('name') ?? [];
    const nameFilter: string | undefined = names[0];
    if (names.length > 1 || (nameFilter !== undefined && (!nameFilter.trim() || nameFilter.length > SBX_NAME_MAX))) {
      return c.json({ error: `name must be given once, with 1-${SBX_NAME_MAX} characters`, code: 'invalid_name' }, 400);
    }
    const limit  = Math.min(Math.max(Number.parseInt(c.req.query('limit')  ?? '50') || 50, 1), 200);
    const offset = Math.max(Number.parseInt(c.req.query('offset') ?? '0') || 0, 0);
    const paginated = c.req.query('paginated') === 'true';
    const peers = sandboxListPeers(c);
    const prefix = peers.length ? offset + limit : limit;
    // Bound global offset scans instead of turning a large offset into an
    // unbounded cross-region fetch. Local-only pagination retains its contract.
    if (peers.length && prefix > 10_000) return c.json({ error: 'regional listing offset exceeds 10000 rows', code: 'pagination_limit' }, 400);
    const regionalPages = peers.length ? regionalSandboxPages(c, peers, prefix, nameFilter) : Promise.resolve([]);
    // Org scoping. Default for everyone (admin or not) is the active org so
    // the dashboard's org switcher actually changes the visible list. Admins
    // can ask for cross-org explicitly via ?org_id=<id> (specific org) or
    // ?org_id=* (every org). Without one of those, they see only the active
    // org just like a regular user — otherwise switching org in the sidebar
    // is a no-op for super-admin accounts.
    // Cross-org views only for bare ADMIN_TOKEN (no session). A super-admin
    // who's logged in via the dashboard sees their active org by default;
    // running ops queries that span every org is a deliberate ADMIN_TOKEN job.
    const orgQ = c.req.query('org_id');
    const isBareAdmin = isCrossOrgActor(auth);
    const adminCrossOrg = isBareAdmin && orgQ === '*';
    const adminPickedOrg = isBareAdmin && orgQ && orgQ !== '*';
    const orgId = adminPickedOrg ? orgQ! : auth.orgId;
    // Tree filter. ?parent_id=<id> lists that sandbox's direct children;
    // ?parent_id=none lists only roots. Absent = the flat list every existing
    // client already gets — the default is deliberately unchanged, so adding
    // parents never reshapes anyone's list view.
    const parentQ = c.req.query('parent_id');
    const parentFilter = parentQ === undefined ? sqlExpr`true`
      : parentQ === 'none' || parentQ === 'null' ? sqlExpr`parent_id IS NULL`
      : eq(sandboxes.parentId, parentQ);
    // A slow list says which list it was: the request log carries no query
    // string, and prod 2026-11-05 had one org's lists at 4-30 s in bursts with
    // no way to tell which filter they used. Only the list's own parameters,
    // each reduced to a safe token.
    const slowList = () => {
      const ms = performance.now() - listT0;
      if (ms < LIST_SLOW_MS) return;
      const tok = (v: string | undefined) => (v === undefined ? '-' : /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : '?');
      console.warn(`[list-slow] org=${tok(orgId)} ${Math.round(ms)}ms state=${tok(stateFilter)} runtime=${tok(runtimeFilter)} name=${nameFilter === undefined ? '-' : 'set'} `
        + `worker=${tok(workerFilter)} parent=${tok(parentQ)} limit=${limit} offset=${offset} paginated=${paginated} peers=${peers.length}`);
    };
    // A `sandbox:<id>` key sees ONLY its own sandbox and that sandbox's
    // children — never the rest of the org's list. Applied as a WHERE clause,
    // not a post-filter, so pagination counts stay honest.
    // inArray(), NOT a raw `IN ${array}` — drizzle does not expand a JS array
    // inside a raw sql template, and that exact mistake once 500'd every create.
    const listRoots = scopedSandboxIds(auth.scopes);
    const scopeFilter = listRoots.length
      ? or(inArray(sandboxes.id, listRoots), inArray(sandboxes.parentId, listRoots))
      : sqlExpr`true`;
    const where = and(
      adminCrossOrg ? sqlExpr`true` : eq(sandboxes.orgId, orgId),
      sqlExpr`deleted_at IS NULL`,
      scopeFilter,
      parentFilter,
      stateFilter ? eq(sandboxes.state, stateFilter as any) : sqlExpr`true`,
      runtimeFilter ? eq(sandboxes.runtime, runtimeFilter) : sqlExpr`true`,
      workerFilter ? eq(sandboxes.worker, workerFilter) : sqlExpr`true`,
      nameFilter ? eq(sandboxes.name, nameFilter) : sqlExpr`true`,   // sandboxes_org_name_uniq: one row per org
      // Hide pool VMs from normal callers — they're internal. Admin sees
      // them only when explicitly asking for cross-org. So is an org's own
      // warm-pool browser (metadata.pool, browsers/warmPool.ts) until a create
      // claims it: it is no caller's yet.
      adminCrossOrg ? sqlExpr`true` : sqlExpr`org_id != ${BUILDER_ORG_ID}`,
      adminCrossOrg ? sqlExpr`true` : sqlExpr`(metadata->>'pool') IS DISTINCT FROM 'true'`,
    );
    const childPage = !adminCrossOrg && parentQ !== undefined && parentQ !== 'none' && parentQ !== 'null';
    let annotated = true;
    const readLocalPage = async (connection: Pick<typeof db, 'select' | 'execute'>) => {
      const rows = await (childPage
        ? sandboxChildPage(connection, where!, prefix, peers.length ? 0 : offset, false, annotated)
        : sandboxPage(connection, where!, prefix, peers.length ? 0 : offset, false, annotated));
      const total = paginated
        ? (await connection.execute<{ count: number }>(sqlExpr`SELECT count(*)::int AS count FROM sandboxes WHERE ${where}`))[0].count
        : 0;
      return { rows, total };
    };
    // The page and its total in ONE statement: one snapshot, so a concurrent
    // create/delete cannot make them disagree, and no transaction around them.
    // As a repeatable-read transaction of two statements it was four round
    // trips in a row (begin, page, count, commit); prod 2026-11-05, one org
    // polling this list ~1/s answered p50 218 ms. An empty first page proves
    // the total is 0 in that same snapshot (prod 2026-11-05: an org with no
    // live sandbox polling its list went 60 -> 110 ms when it paid the
    // fallback). Only a page past the end carries no row to read the total
    // from: that one keeps the transaction.
    const pageOffset = peers.length ? 0 : offset;
    const readPageWithTotal = async (): Promise<{ rows: any[]; total: number }> => {
      const opened = annotated && !childPage && pageOffset === 0 && prefix === limit
        && !isBareAdmin && auth.role === 'org'
        ? await consumeSandboxListOpening(c.req.raw, orgId, auth.scopes ?? ['*']) : undefined;
      const rows = opened?.rows ?? await (childPage
        ? sandboxChildPage(db, where!, prefix, pageOffset, true, annotated)
        : sandboxPage(db, where!, prefix, pageOffset, true, annotated)) as any[];
      if (!rows.length && pageOffset === 0) return { rows, total: 0 };
      if (!rows.length) return db.transaction(readLocalPage, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      const total = Number(rows[0].listTotal);
      for (const r of rows) delete r.listTotal;
      return { rows, total };
    };
    let page;
    try { page = paginated ? await readPageWithTotal() : await readLocalPage(db); }
    catch (e) {
      // Annotation errors must not hide the inventory or suppress healthy disks.
      // No transaction was left open here: any empty-page transaction rolled back.
      console.warn('[sandbox_list] page annotations failed; retrying plain page', (e as Error)?.message);
      annotated = false;
      page = paginated ? await readPageWithTotal() : await readLocalPage(db);
    }
    const { rows, total: localTotal } = page;
    // The source statement carries only the bounded page's annotation inputs.
    // The plain-page error fallback retains the independent legacy lookups.
    const tplIds = [...new Set((rows as any[]).map((r) => r.templateId).filter((v): v is string => !!v))];
    const base = (rows as any[]).map(withPublicRegion) as any[];
    let out: any[];
    if (annotated) {
      const hasTemplates = tplIds.length > 0;
      // Legacy helpers isolate rendering failures per annotation type across
      // the page too (e.g. a scratch expiry outside JS's Date range).
      const safe = <T>(name: string, render: () => Map<string, T>): Map<string, T> => {
        try { return render(); } catch (e) {
          console.warn(`[${name}_disk] lookup failed`, (e as Error)?.message);
          return new Map();
        }
      };
      const roots = safe('root', () => rootDisksFromRows(base.flatMap(r => r.__rootInputs.map((m: any) => ({ ...m, diskGb: r.diskGb, metadata: r.metadata })))));
      const work = safe('work', () => workDisksFromRows(base.flatMap(r => r.__workInputs)));
      const home = safe('home', () => homeDisksFromRows(base.flatMap(r => r.__homeInputs)));
      const scratch = safe('scratch', () => scratchDisksFromRows(base, base.flatMap(r => r.__scratchInputs)));
      out = base.map((r: any) => {
        const { __rootInputs, __workInputs, __homeInputs, __scratchInputs, __templateInput: t, ...row } = r;
        row.root_disk = roots.get(row.id) ?? null;
        row.work_disk = work.get(row.id) ?? null;
        row.home_disk = home.get(row.id) ?? null;
        row.scratch_disk = scratch.get(row.id) ?? null;
        if (hasTemplates) {
          row.templateName = t?.name ?? null;
          row.__tplMin = t ? { cpu: t.defaultCpu ?? 0, ramMb: t.defaultRamMb ?? 0 } : null;
        }
        return row;
      });
    } else {
      const [tpls, rooted, scratched] = await Promise.all([
        tplIds.length
          ? db.select({ id: templates.id, name: templates.name, defaultCpu: templates.defaultCpu, defaultRamMb: templates.defaultRamMb }).from(templates).where(inArray(templates.id, tplIds))
          : Promise.resolve(null),
        withRootDisks(base),
        withScratchDisks(base),
      ]);
      const tplById = new Map((tpls ?? []).map((t) => [t.id, t]));
      out = rooted.map((r: any, i: number) => {
        const row: any = { ...r, scratch_disk: scratched[i]!.scratch_disk };
        if (tpls) {
          const t = tplById.get(row.templateId);
          row.templateName = t?.name ?? null;
          // Not a response field: liveLimits below reads it and drops it.
          row.__tplMin = t ? { cpu: t.defaultCpu ?? 0, ramMb: t.defaultRamMb ?? 0 } : null;
        }
        return row;
      });
    }
    // live_resize: pure, from each row's own metadata (liveResize.ts), held to
    // what /resize would accept for it (liveLimits).
    { const { liveResizeView } = await import('../liveResize');
      for (const r of out as any[]) { r.live_resize = liveResizeView(r, Date.now(), liveLimits(r, !!r.root_disk, r.__tplMin)); delete r.__tplMin; } }

    // Multi-region organizations see one list automatically, preserving the
    // existing response shape. EU-only organizations stay local. regions=local
    // opts out; regions=all explicitly discovers every region. Never hide a
    // failed peer behind what looks like an empty regional inventory.
    if (peers.length) {
      const replies = await regionalPages;
      const merged = mergeRows(out as any[], replies, { sortKey: 'createdAt' });
      const page = merged.rows.slice(offset, offset + limit);
      if (merged.unavailable.length) c.header('x-pt-unavailable-regions', merged.unavailable.map(r => r.region).join(','));
      slowList();
      if (!paginated) return c.json(page);
      const remote = replies.reduce((n, r) => n + (r.ok ? r.total ?? 0 : 0), 0);
      return c.json({
        rows: page, total: localTotal + remote, offset, limit,
        has_more: offset + page.length < localTotal + remote,
        regions: { asked: replies.map((r) => r.region), unavailable: merged.unavailable },
      });
    }

    slowList();
    if (!paginated) return c.json(out);
    return c.json({ rows: out, total: localTotal, offset, limit, has_more: offset + rows.length < localTotal });
  })

  // GET /v1/sandboxes/:id/children — the direct children of one sandbox.
  // Same rows as ?parent_id=<id>, but it goes through loadSbx first, so asking
  // about a sandbox you don't own is a 404 rather than an empty list: an empty
  // list would let a caller probe which ids exist. Depth is one level on
  // purpose — a client that wants the whole tree walks it, and that keeps every
  // response bounded by the same page size as any other list.
  .get('/:id/children', async (c) => {
    const { sbx, auth, id } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const limit  = Math.min(Math.max(Number.parseInt(c.req.query('limit')  ?? '50') || 50, 1), 200);
    const offset = Math.max(Number.parseInt(c.req.query('offset') ?? '0') || 0, 0);
    const rows = await sandboxChildPage(db, and(
      eq(sandboxes.parentId, id),
      eq(sandboxes.orgId, sbx.orgId),
      sqlExpr`deleted_at IS NULL`,
    )!, limit, offset);
    return c.json(await withScratchDisks(await withRootDisks((rows as any[]).map(withPublicRegion) as any[])));
  })

  // GET /v1/sandboxes/:id — and, with ?include_deleted=true, a tombstoned row
  // the system destroyed that POST /:id/restore-from-backup can still bring back.
  //
  // Fixing only the POST would have left the real recovery path broken. Kortix's
  // recoverInPlace GETs the sandbox first and gives up on 404, so its restore
  // branch was dead code no matter what the POST allowed. An operator triaging
  // the 2026-08-12 tombstone hit the same wall: nothing in the API would admit
  // the row existed.
  //
  // Narrow on purpose. This is NOT a tombstone browser: the row is revealed
  // only when isRecoverableTombstone() holds — the exact predicate the POST
  // acts on — so "GET shows it" and "POST would restore it" are the same
  // statement, and an ordinary user delete stays invisible here just as it stays
  // unrestorable there. loadSbx is org-scoped, so this never crosses a tenant.
  .get('/:id', async (c) => {
    // THE HOST EDGE MAY READ WHAT IT HOSTS — the counterpart of /resume below.
    // After firing a wake it polls this route until state=running with an
    // internal_ip; a host key sees exactly the sandboxes placed on its own
    // host (the ones whose requests reach that edge) and nothing else.
    const hostAuth = c.get('auth');
    // Without env_vars (~1M GETs a day; the response carries only the names, which
    // come from the trigger-derived env_var_keys). A row the backfill did not reach
    // (archived ones: the backfill skipped them) has its names derived in the
    // database, exactly as the trigger derives env_var_keys, instead of reading
    // env_vars back to take its keys here: prod 2026-11-05, ~1.1 GETs a second of
    // such rows, 19.4 KB of env_vars each, for names a few hundred bytes long.
    // Authentication may already have read this exact org-scoped row beside
    // its gates. Never consume for machine or cross-org actors, and only here,
    // after scope and regional routing have admitted the request.
    const opening = hostAuth?.role === 'org'
      ? await consumeSandboxGetOpening(c.req.raw, hostAuth.orgId, c.req.param('id'))
      : undefined;
    const { sbx } = hostAuth?.role === 'host'
      ? { sbx: (await db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(and(eq(sandboxes.id, c.req.param('id')), eq(sandboxes.hostId, hostAuth.hostId ?? '__no_host__'))).limit(1))[0] }
      : opening ? { sbx: opening.row } : await loadSbxLite(c);
    if (sbx && sbx.envVarKeys == null) {
      const [r] = await db.select({ keys: ENV_VAR_KEYS_DERIVED, odd: ENV_VARS_IF_NOT_OBJECT }).from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1);
      // Object.keys of the value, as before, for a value that is not an object.
      sbx.envVarKeys = r?.odd != null ? Object.keys(r.odd as any) : (r?.keys ?? []);
    }
    if (sbx?.deletedAt) {
      if (c.req.query('include_deleted') !== 'true' || !isRecoverableTombstone(sbx)) {
        return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      }
      // No readiness freshen and no guest RPC: the VM this row described is
      // gone — that is the whole reason the row is recoverable rather than live.
      return c.json({ ...withPublicRegion(sbx as any), root_disk: await safeRootDisk(sbx.id), work_disk: await safeWorkDisk(sbx.id), recoverable: true });
    }
    if (!sbx) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // The edge asks whether a request may wake a VM that is down: for an app's, its app says.
    if (hostAuth?.role === 'host' && sbx.state !== 'running') {
      const byApp = await appWakeOf(sbx);
      if (byApp) sbx.autoResume = byApp !== 'refused';
    }
    // Surface templateName (same field the list endpoint adds) so SDK
    // callers don't need a second fetch to render the template column.
    // Independent lookups, ONE round-trip latency instead of several. This
    // route was six sequential database reads (150 ms on prod at 14 ms each;
    // ~550 ms from a US control plane on the Frankfurt database), and nothing
    // after the row load depends on anything else after it.
    //   - the template's name (the list endpoint adds the same field), through
    //     the 5 s by-id cache in templateNames.ts
    //   - the guest readiness probe, only while readiness is pending and the
    //     sandbox is young — otherwise this answers from a cache the host only
    //     refreshes every 30 s, which is what made a 6 s-ready sandbox report
    //     not-ready for 30 s. Single-sandbox GET only: LIST must never fan out
    //     guest RPCs.
    //   - the volume mounts, only where Volumes v1 is on for the org
    //   - root_disk: whether a box booting from a volume is saving its disk
    //     (vol/rootDisk.ts) — a disk that stopped saving must be loud here
    //   - scratch_disk: the never-saved local disk at /scratch, if any (scratchDisk.ts)
    //   - the template's floor for live_resize (running boxes only). It needs
    //     only the row above; read after the others it was a round trip of its
    //     own on every GET of a running box (cp-roundtrips get 4 -> 3), the
    //     read clients poll most (prod 2026-11-04: ~6/s, p50 64 ms).
    //   - home_disk: the writable /home mount's saves (M0), in the same wave
    const annotations = opening && sandboxGetAnnotations(sbx);
    const earlyMounts = opening && sandboxGetMounts(sbx);
    if (annotations && shouldProbeReadiness(sbx)) {
      // Same host snapshot as the admitted org-scoped row. Cross-region or
      // malformed inputs leave the normal fail-open readiness dial in charge.
      try { primeReadinessProxy(sbx.id, annotations.__readinessProxy); } catch { /* normal probe resolves/refuses */ }
    }
    // Render only after the ordinary org/deleted gates. Projection inputs have
    // the same snapshot as this row and use LIST's established renderers.
    const safeAnnotation = <T>(name: string, render: () => T): T | null => {
      try { return render(); } catch (e) {
        console.warn(`[${name}_disk] lookup failed`, (e as Error)?.message);
        return null;
      }
    };
    const [tpl, fresh, mounts, rootDisk, scratchDisk, workDisk, homeDisk, [tplMin]] = await Promise.all([
      annotations ? annotations.__templateInput?.name ?? null : sbx.templateId ? templateNameById(sbx.templateId) : Promise.resolve(null),
      freshenReadinessIfPending(sbx as any),
      orgVolumesEnabled(sbx.orgId) ? earlyMounts ? earlyMounts.then(answer => {
        if (answer.ok) return answer.mounts;
        console.warn('[volume_mounts] lookup failed', (answer.error as Error)?.message);
        return false as const;
      }) : safeSandboxMounts(sbx.id) : Promise.resolve(null),
      annotations ? safeAnnotation('root', () => rootDisksFromRows(annotations.__rootInputs.map(m => ({ ...m, diskGb: sbx.diskGb, metadata: sbx.metadata }))).get(sbx.id) ?? null) : safeRootDisk(sbx.id),
      annotations ? safeAnnotation('scratch', () => scratchDisksFromRows([sbx], annotations.__scratchInputs).get(sbx.id) ?? null) : scratchDiskFor(sbx as any),
      annotations ? safeAnnotation('work', () => workDisksFromRows(annotations.__workInputs).get(sbx.id) ?? null) : safeWorkDisk(sbx.id),
      annotations ? safeAnnotation('home', () => homeDisksFromRows(annotations.__homeInputs).get(sbx.id) ?? null) : safeHomeDisk(sbx.id),
      annotations ? (annotations.__templateInput ? [{ cpu: annotations.__templateInput.defaultCpu, ramMb: annotations.__templateInput.defaultRamMb }] : [])
        : sbx.templateId && (sbx as any).state === 'running'
          ? db.select({ cpu: templates.defaultCpu, ramMb: templates.defaultRamMb }).from(templates).where(eq(templates.id, sbx.templateId)).limit(1)
          : Promise.resolve([]),
    ]);
    if (tpl !== null) (fresh as any).templateName = tpl;
    // live_resize: what this running box can change to without a restart
    // (liveResize.ts liveResizeView), or null when that is not known.
    const { liveResizeView } = await import('../liveResize');
    const live = liveResizeView(fresh as any, Date.now(), liveLimits(fresh as any, !!rootDisk, tplMin ?? null));
    const body = { ...withPublicRegion(fresh), root_disk: rootDisk, scratch_disk: scratchDisk, work_disk: workDisk, home_disk: homeDisk, live_resize: live };
    return c.json(mounts === false ? { ...body, mounts_unavailable: true } : mounts ? { ...body, volume_mounts: mounts } : body);
  })

  /**
   * PATCH /v1/sandboxes/:id/env — change a sandbox's envVars after create.
   *
   * WHY THIS EXISTS. `envVars` was settable only at create, and nothing could
   * change it afterwards: `/start` and `/resume` take an empty body and
   * `PATCH /:id` takes only `name`. That made a sandbox's environment immutable
   * for its entire life, which is fine until one of those values is a
   * CREDENTIAL that has to be rotated.
   *
   * Reported by Kortix, 2026-09-28, with a measured failure. Their control
   * plane rotates a sandbox's API token, writes the new value into the guest at
   * runtime, and records it. The guest accepts it while it is running. Then the
   * sandbox cold-boots, host-agent rewrites /etc/pt-env from THIS column (see
   * the cold-boot envVars comment in the spawn path), pt-init seeds
   * /etc/environment from that file, and the guest comes back holding the
   * ORIGINAL create-time token. Their control plane is now signing with a token
   * the guest will never accept, and no retry can fix it: every boot re-asserts
   * the old value. Healthy sandboxes, permanently unreachable.
   *
   * WHAT THIS DOES NOT DO. It does not touch a RUNNING guest: a process reads
   * its environment once, at exec. The new value lands in /etc/pt-env on the
   * next cold boot, exactly like a create-time value, and the response says so
   * rather than implying the change is live.
   *
   * MERGE, not replace. A key set to null is removed; keys not mentioned are
   * left alone. Replacing wholesale would make a partial caller silently drop
   * every value it did not happen to know about.
   */
  .patch('/:id/env', async (c) => {
    const { sbx, auth, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // A cell boots from its env on every start, so its env IS celld's
    // configuration for the Worker: what creating the cell needs Worker access
    // for (scopes.ts workerAccessAllowed). 2026-11-18 review: a sandboxes:write
    // key could PATCH it and /stop + /start, a recreate with new config.
    if (storageIsHostManaged(sbx.runtime ?? '') && !workerAccessAllowed(auth)) {
      return c.json(workerScopeRefusal(auth, "a cell's env"), 403);
    }

    let body: { env: Record<string, string | null> };
    try {
      body = SandboxEnvPatchBody.parse(await c.req.json());
    } catch (e: any) {
      return c.json(
        { error: 'invalid body', code: 'invalid_env', detail: e?.issues?.[0]?.message ?? 'env must be an object of string or null values' },
        400,
      );
    }
    const envRefused = envPatchRefusal(body.env);
    if (envRefused) return c.json({ error: 'invalid body', code: 'invalid_env', detail: envRefused }, 400);

    // Parse the body before locking: a slow client must not pin a database row.
    // Read, validate and merge the current values under the same row lock so
    // successful concurrent patches cannot overwrite each other or evade limits.
    const updated = await db.transaction(async (tx) => {
      const [current] = await tx.select({
        envVars: sandboxes.envVars, metadata: sandboxes.metadata,
        runtime: sandboxes.runtime, templateId: sandboxes.templateId,
        state: sandboxes.state, deletedAt: sandboxes.deletedAt, orgId: sandboxes.orgId,
      }).from(sandboxes).where(and(eq(sandboxes.id, id), orgScope(auth, sandboxes))).limit(1).for('update');
      if (!current || current.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      const stored = current.envVars ?? {};
      // A key a live placeholder-mode secret binding owns holds that binding's
      // placeholder (orgSecrets/placeholderEnv.ts). Overwriting it would detach
      // the variable from the credential without detaching the binding, and
      // removing it would leave a binding nothing in the guest can use. The
      // binding is the handle for both: detach it, or bind under another alias.
      const owned = await livePlaceholderBindings(tx, id);
      const touchedOwned = owned.map((o) => o.envName).filter((k) => Object.hasOwn(body.env, k)).sort();
      if (touchedOwned.length) {
        return c.json({
          error: `${touchedOwned.join(', ')} ${touchedOwned.length === 1 ? 'is' : 'are'} delivered by an attached placeholder-mode secret; `
            + 'detach the secret (DELETE /v1/sandboxes/:id/secrets/:alias) to change or remove it',
          code: 'env_owned_by_secret',
          keys: touchedOwned,
        }, 409);
      }
      const unknownRemovals = envPatchUnknownRemovals(stored, body.env);
      if (unknownRemovals.length) {
        return c.json({
          error: 'invalid body', code: 'invalid_env',
          detail: `invalid env var key ${JSON.stringify(unknownRemovals[0].slice(0, 64))}: letters, digits and _ only, not starting with a digit`,
        }, 400);
      }
      // What this patch really removes: a null for a key the sandbox does not
      // hold changes nothing, and is not logged or audited as a removal.
      const removedKeys = Object.keys(body.env).filter((k) => body.env[k] === null && Object.hasOwn(stored, k)).sort();
      const next = mergeSandboxEnv(stored, body.env);

      // Keep the create-time gates on the complete, currently stored result.
      const trustEnvConflicts = secretTrustEnvConflicts(next);
      if (trustEnvConflicts.length) {
        return c.json({
          error: 'a sandbox with org secrets cannot override the host-managed TLS trust environment',
          code: 'secret_tls_env_conflict',
          conflicts: trustEnvConflicts,
        }, 409);
      }
      const rejectedEnv = rejectedCellEnvKeys(current.runtime ?? DEFAULT_RUNTIME, next);
      if (rejectedEnv.length) {
        return c.json({
          error: `runtime '${current.runtime ?? DEFAULT_RUNTIME}' manages its own object storage; these envVars are not accepted: ${rejectedEnv.join(', ')}`,
          code: 'runtime_manages_storage',
          keys: rejectedEnv,
        }, 409);
      }
      const ttlRefusal = celldEnvValueRefusal(current.runtime ?? DEFAULT_RUNTIME, body.env);
      if (ttlRefusal) return c.json({ error: ttlRefusal, code: 'celld_env_value' }, 400);
      const added = Object.fromEntries(Object.entries(body.env).filter((entry): entry is [string, string] => entry[1] !== null));
      let refusesRemovedEnv = false;
      if (storageIsHostManaged(current.runtime ?? DEFAULT_RUNTIME) && current.templateId) {
        const [t] = await tx.select({ buildSpec: templates.buildSpec }).from(templates).where(eq(templates.id, current.templateId)).limit(1);
        refusesRemovedEnv = templateRefusesRemovedCelldEnv(t?.buildSpec);
      }
      const celldRefused = refusesRemovedEnv ? celldRefusedEnvKeys(current.runtime ?? DEFAULT_RUNTIME, added) : [];
      if (celldRefused.length) {
        return c.json({
          error: `celld refuses to start with ${celldRefused.map((r) => r.key).join(', ')}: ${celldRefused.map((r) => `${r.key} — ${r.instead}`).join('; ')}`,
          code: 'runtime_env_removed',
          keys: celldRefused.map((r) => r.key),
          instead: Object.fromEntries(celldRefused.map((r) => [r.key, r.instead])),
        }, 409);
      }
      const nextBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
      if (nextBytes > SANDBOX_ENV_MAX_BYTES) {
        return c.json({
          error: `envVars would be ${nextBytes} bytes, over the ${SANDBOX_ENV_MAX_BYTES} byte limit`,
          code: 'env_too_large',
          bytes: nextBytes,
          limit: SANDBOX_ENV_MAX_BYTES,
        }, 413);
      }
      const oversizedEnv = oversizedGuestEnv(next);
      if (oversizedEnv.length) return c.json(guestEnvTooLargeBody(oversizedEnv), 400);

      const unset = nextEnvUnset(current.metadata, body.env);
      await tx.update(sandboxes).set({
        envVars: next,
        metadata: unset.length
          ? sqlExpr`jsonb_set(coalesce(${sandboxes.metadata}, '{}'::jsonb), '{envUnset}', ${JSON.stringify(unset)}::jsonb)`
          : sqlExpr`coalesce(${sandboxes.metadata}, '{}'::jsonb) - 'envUnset'`,
      }).where(eq(sandboxes.id, id));
      // The unlocked browser (browsers/unlocked.ts): a browser's guest starts Chromium with site isolation off from this
      // key at its next cold boot, and keeps it until the boot after a removal. Setting it marks the browser for good,
      // as a granted create does (browsers.unlocked_at, never cleared), so load-profile refuses it however the env moves
      // later (review of #4385). The browser is found by its sandbox, or by the browser_id its sandbox carries from the
      // create on (the row's sandbox_id is written only once the sandbox is up), in the sandbox's own org. Not a
      // browser's sandbox: no row, nothing changes.
      if (typeof added[UNLOCKED_ENV] === 'string') {
        const browserId = (current.metadata as { browser_id?: unknown } | null)?.browser_id;
        await tx.update(browserRows).set({ unlockedAt: new Date() }).where(and(
          isNull(browserRows.unlockedAt), eq(browserRows.orgId, current.orgId),
          typeof browserId === 'string' ? or(eq(browserRows.sandboxId, id), eq(browserRows.id, browserId)) : eq(browserRows.sandboxId, id),
        ));
      }
      return { envKeys: Object.keys(next).sort(), state: current.state, removedKeys };
    });
    if (updated instanceof Response) return updated;
    // This node's row and env caches drop now; every other control plane sees the
    // trigger's env_version bump on its next row read (at most CACHE_TTL_MS).
    invalidateSbx(id);
    const setKeys = Object.keys(body.env).filter((k) => body.env[k] !== null).sort();
    const changed = [...setKeys, ...updated.removedKeys].sort();
    const shown = changed.slice(0, ENV_PATCH_LOG_KEYS).map((k) => k.slice(0, 64)).join(',');
    console.log(`[env] sandbox ${id} envVars patched by ${auth?.orgId ?? 'unknown'}: ${shown}${changed.length > ENV_PATCH_LOG_KEYS ? ` (+${changed.length - ENV_PATCH_LOG_KEYS} more)` : ''}`);
    // Keys only, never values: this column holds credentials.
    await audit(auth, 'sandbox.env_update', id, c, { set: setKeys, removed: updated.removedKeys });

    // Never echo values back — this column holds credentials. Keys only, the
    // same shape `withPublicRegion` already exposes as `env_var_keys`.
    return c.json({
      id,
      env_var_keys: updated.envKeys,
      applies: updated.state === 'running' || updated.state === 'starting' ? 'next_exec' : 'next_start',
      detail:
        updated.state === 'running' || updated.state === 'starting'
          ? 'new commands and processes see this now, removals included; processes already running, and anything started from the guest\'s boot environment (services started at boot, terminal shells), keep the old environment until the next cold boot'
          : 'this lands when the sandbox next starts',
    });
  })

  // PATCH /v1/sandboxes/:id — update mutable sandbox fields:
  //   name         the display label. null or "" clears it (the id is shown
  //                again). 409 if another active sandbox in the org uses it.
  //   auto_resume  whether an inbound preview request may wake the sandbox
  //                while it is stopped or archived.
  //   auto_stop_minutes  the idle timer (0..AUTO_STOP_MAX_MINUTES, as the
  //                create takes it): idle this long, the reconciler stops it;
  //                0 = never stopped for idleness (spend caps still stop it).
  //                The one lifecycle timer a running sandbox's owner needs to
  //                change in place (a PTXP primary machine is kept on by its
  //                client); archive and delete timers stay create-only here.
  // A field that is absent is left alone, whatever else the body carries: only
  // an explicit `"name": null` (or "") clears the name. A body naming neither
  // field used to clear it too, so `{"metadata": …}` (a field PATCH does not
  // take) silently wiped the label (docs verification on prod, 2026-11-16).
  .patch('/:id', async (c) => {
    const { sbx, auth, id } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    let body: Record<string, unknown>;
    try {
      const raw = await c.req.json();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('body must be a JSON object');
      body = raw as Record<string, unknown>;
    } catch (e: any) {
      return c.json({ error: 'invalid body', code: 'invalid_name', detail: e?.message ?? SBX_NAME_MSG }, 400);
    }
    let autoResume: boolean | undefined;
    if ('auto_resume' in body) {
      if (typeof body.auto_resume !== 'boolean') {
        return c.json({ error: 'invalid body', code: 'invalid_auto_resume', detail: 'auto_resume must be true or false' }, 400);
      }
      autoResume = body.auto_resume;
    }
    // max_cost_usd: a positive number of dollars, or null to remove the cap (sandboxBudget.ts).
    let maxCostMicros: number | null | undefined;
    if ('max_cost_usd' in body) {
      const v = body.max_cost_usd;
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_COST_USD_MAX)) {
        return c.json({ error: 'invalid body', code: 'invalid_max_cost', detail: `max_cost_usd must be a number above 0 and at most ${MAX_COST_USD_MAX}, or null to remove the cap` }, 400);
      }
      maxCostMicros = v === null ? null : usdToMicros(v);
    }
    // auto_stop_minutes: the create's rule (an integer 0..AUTO_STOP_MAX_MINUTES; 0 = off).
    let autoStopMinutes: number | undefined;
    if ('auto_stop_minutes' in body) {
      const v = body.auto_stop_minutes;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > AUTO_STOP_MAX_MINUTES) {
        return c.json({ error: 'invalid body', code: 'invalid_auto_stop', detail: `auto_stop_minutes must be an integer from 0 (never) to ${AUTO_STOP_MAX_MINUTES}` }, 400);
      }
      autoStopMinutes = v;
    }
    // ttl_seconds: a new hard lifetime counted from now (sandboxTtl.ts expiresAtSql), 60..86400.
    let ttlSeconds: number | undefined;
    if ('ttl_seconds' in body) {
      const refused = body.ttl_seconds === undefined ? 'ttl_seconds must be an integer' : ttlRefusal(body.ttl_seconds);
      if (refused) return c.json({ error: 'invalid body', code: 'invalid_ttl', detail: refused }, 400);
      ttlSeconds = body.ttl_seconds as number;
    }
    const renames = 'name' in body;
    let newName: string | null = sbx.name ?? null;
    if (renames) {
      try {
        newName = RenameBody.parse({ name: body.name }).name; // trimmed; '' coerced to null
      } catch (e: any) {
        return c.json({ error: 'invalid body', code: 'invalid_name', detail: e?.issues?.[0]?.message ?? SBX_NAME_MSG }, 400);
      }
    }
    const nameChanges = renames && newName !== (sbx.name ?? null);
    const autoResumeChanges = autoResume !== undefined && autoResume !== sbx.autoResume;
    // Whether a visit wakes an app's VM is its app's to say (apps/sleep.ts); a no-op PATCH is not refused.
    if (autoResumeChanges && autoResume && hasAppId(sbx) && await (await import('../apps/platform')).appOfVm(sbx)) {
      return c.json({ error: "this sandbox runs an app: set the app's sleep_after_minutes instead (PATCH /v1/apps/{id})", code: 'managed_by_app' }, 409);
    }
    const maxCostChanges = maxCostMicros !== undefined && maxCostMicros !== (sbx.maxCostMicros ?? null);
    const autoStopChanges = autoStopMinutes !== undefined && autoStopMinutes !== sbx.autoStopMinutes;
    // A new lifetime always writes: it is counted from now, so it differs every time.
    const ttlChanges = ttlSeconds !== undefined;
    // Nothing to change — return the current row unchanged (idempotent PATCH).
    if (!nameChanges && !autoResumeChanges && !maxCostChanges && !autoStopChanges && !ttlChanges) return c.json({ ...withPublicRegion(sbx as any), root_disk: await safeRootDisk(id), work_disk: await safeWorkDisk(id) });
    if (nameChanges && newName) {
      const [dupe] = await db.select({ id: sandboxes.id }).from(sandboxes).where(and(
        eq(sandboxes.orgId, sbx.orgId),
        eq(sandboxes.name, newName),
        sqlExpr`deleted_at IS NULL`,
        sqlExpr`id <> ${id}`,
      )).limit(1);
      if (dupe) return c.json({ error: `name '${newName}' is already in use by another active sandbox in this org`, code: 'name_taken', name: newName }, 409);
    }
    const patch: { name?: string | null; autoResume?: boolean; maxCostMicros?: number | null; autoStopMinutes?: number } = {};
    if (nameChanges) patch.name = newName;
    if (autoResumeChanges) patch.autoResume = autoResume;
    if (maxCostChanges) patch.maxCostMicros = maxCostMicros;
    if (autoStopChanges) patch.autoStopMinutes = autoStopMinutes;
    if (maxCostChanges && maxCostMicros != null) noteOrgCap(sbx.orgId);
    // ONE statement for every field, the lifetime included: a refused rename
    // (409 above or the unique-index backstop below) changes nothing at all.
    // The lifetime is counted on the database's clock (the sweep's) and only
    // on a live row: a sandbox the sweep or its owner already deleted is a 404,
    // never a lifetime that outlives the delete.
    let lifetime: { expiresAt: Date } | Record<string, never> = {};
    try {
      const [row] = await db.update(sandboxes)
        .set({ ...patch, ...(ttlChanges ? { expiresAt: expiresAtSql(ttlSeconds!) } : {}) })
        .where(and(eq(sandboxes.id, id), isNull(sandboxes.deletedAt)))
        .returning({ expiresAt: sandboxes.expiresAt });
      if (!row) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      if (ttlChanges && row.expiresAt) lifetime = { expiresAt: row.expiresAt };
    } catch (e: any) {
      // Backstop for the rename-vs-rename / rename-vs-create race (no advisory
      // lock on this path): the partial unique index turns a collision into a
      // 23505, which we surface as a clean 409 instead of a 500.
      if (isUniqueViolation(e) && !!pgConstraintName(e)?.includes('org_name')) {
        return c.json({ error: `name '${newName}' is already in use by another active sandbox in this org`, code: 'name_taken', name: newName }, 409);
      }
      throw e;
    }
    invalidateSbx(id);
    if (nameChanges) fireForget('audit', audit(auth, 'sandbox.rename', id, c));
    if (autoResumeChanges) fireForget('audit', audit(auth, 'sandbox.auto_resume.update', id, c, { auto_resume: autoResume }));
    if (maxCostChanges) fireForget('audit', audit(auth, 'sandbox.max_cost.update', id, c, { max_cost_usd: maxCostMicros == null ? null : microsToUsd(maxCostMicros) }));
    // The action the compat planes' setLifecycleTimers writes, so one audit query finds both.
    if (autoStopChanges) fireForget('audit', audit(auth, 'sandbox.lifecycle_timers.update', id, c, { autoStopMinutes, from: sbx.autoStopMinutes }));
    if ('expiresAt' in lifetime) fireForget('audit', audit(auth, 'sandbox.ttl.update', id, c, { ttl_seconds: ttlSeconds, expires_at: lifetime.expiresAt.toISOString() }));
    return c.json({ ...withPublicRegion({ ...sbx, ...patch, ...lifetime } as any), root_disk: await safeRootDisk(id), work_disk: await safeWorkDisk(id) });
  })

  // POST /v1/sandboxes/:id/runner/finish — end a runner VM made with `runner`:
  // keep (success) or discard its caches' copies, then delete it (runners/apiRunner.ts).
  .post('/:id/runner/finish', (c) => runnerFinish(c))

  // ── browser terminal: WebSocket bridge between client and in-VM agent's PTY ──
  .get('/:id/terminal', async (c) => {
    // Accept token via Authorization header OR ?token= query (browsers can't set headers on WS).
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running' }, 409);
    if (!sbx.internalIp) return c.json({ error: 'sandbox no ip' }, 503);

    const upgrade = c.req.header('upgrade')?.toLowerCase();
    if (upgrade !== 'websocket') return c.json({ error: 'use websocket upgrade' }, 426);

    // @ts-ignore Bun-specific upgrade
    const upgraded = (c.env as any)?.upgrade?.(c.req.raw, { data: { sandboxId: id, ip: sbx.internalIp } });
    if (!upgraded) return c.json({ error: 'upgrade failed' }, 500);
    return upgraded;
  })

  .post('/:id/exec', async (c) => {
    // ONE deadline for the whole request, stamped before anything is read off
    // the wire. Every wait below — the guest RPC, the queued re-dispatch — is
    // derived from what is left of it, never from a fresh `timeout_ms + n`.
    const budget = execBudget();
    const body = ExecBody.parse(await c.req.json());
    // [exec-timing]: where a slow exec's time went (execTimingSlowMs).
    const tHandler = performance.now();
    const rowCached = sbxRowCached(c);
    let { sbx, auth, id } = await loadSbxCached(c);
    const tRow = performance.now();
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx.state !== 'running' && resumeRequested(c)) {
      const refused = await resumeForCall(c, id);
      if (refused) return refused;
      ({ sbx, auth, id } = await loadSbxCached(c));
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    // The sandbox flood guard runs after the state check, so a 409 spends no
    // token. A call about to wait for a coming-up sandbox is charged first
    // instead: a flood at a resuming sandbox is refused at once rather than
    // parking every call for up to 30 s, and the bucket bounds how many wait.
    // Its one cost: such a call that then finds the sandbox not running has
    // spent a token on its 409.
    let floodChecked = false;
    if (sbx.state !== 'running' && COMING_UP_STATES.has(sbx.state) && execWaitComingUpEnabled(auth.orgId)) {
      if (execFlood(id, auth)) { await brakeShed('ratelimit'); return sbxRpcRefusal(c, 'exec'); }
      floodChecked = true;
      const reached = await waitComingUp(id, Math.min(comingUpWaitMs(), Math.max(0, budget.remainingMs() - COMING_UP_RESERVE_MS)));
      if (reached === null) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      // The cached row still says the state the call arrived in.
      invalidateSbx(id);
      // Any other state is the one the wait read, not the one the call came in
      // with (a sandbox that went resuming -> stopped reported "resuming").
      if (reached !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: reached }, 409);
      ({ sbx, auth, id } = await loadSbxCached(c));
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
    if (!floodChecked && execFlood(id, auth)) { await brakeShed('ratelimit'); return sbxRpcRefusal(c, 'exec'); }

    // Inject sandbox.envVars in front of the user's argv. /run-code already
    // does this; /exec did not, so envVars set at create time silently
    // weren't visible to /exec callers — verified bug, surprising DX.
    // Same key validation + `env --` end-of-options sentinel as /run-code
    // (envArgv). From the version-keyed env cache, not the row: the row cache
    // carries no env_vars (see sandboxEnvCached). Keys a PATCH removed are unset
    // first: the guest's boot environment still carries them (sandboxEnvExec.ts).
    const tEnv0 = performance.now();
    const ev = await sandboxEnvCached(sbx);
    const tEnv = performance.now();
    let cmdToRun = body.cmd;
    try {
      cmdToRun = [...envArgv(ev ?? {}, envUnsetKeys(sbx.metadata, ev ?? {})), ...body.cmd];
    } catch (e) {
      if (e instanceof EnvKeyError) return c.json({ error: e.message }, 400);
      throw e;
    }

    const run: ExecRun = { sbx, auth, id, cmd: cmdToRun, requestedMs: body.timeout_ms };
    // An org with execOutputMaxMiB may get up to that much back
    // (orgExecOutputMaxBytes); every other org gets 16 MiB and none of this
    // runs. Nothing is refused before the command runs: a reply that turns out
    // large takes a stream slot when it starts, or is refused right then
    // (500 exec_output_busy, execReplyBudget.ts); small replies take none.
    const maxReplyBytes = orgExecOutputMaxBytes(sbx.orgId);
    if (maxReplyBytes > MAX_RPC_REPLY_BYTES && sbx.internalIp) { run.maxReplyBytes = maxReplyBytes; run.org = sbx.orgId; }
    // A command asked to outlast the edge's budget streams when the caller's
    // org has long commands on (off by default): 200 now, keepalive whitespace,
    // then the same JSON body (STREAMED_EXEC_MAX_MS, streamExec). Everything up
    // to here, refusals included, is answered as it always was. Without the
    // guest's address there is no direct attempt to hold the connection for,
    // so such a call stays synchronous (queued, clamped), as does every call of
    // an org without the setting.
    if (sbx.internalIp && body.timeout_ms > MAX_EXEC_TIMEOUT_MS && execLongStreamEnabled(auth.orgId)) {
      // The drain is about to end every open stream (streamHolds.ts): a new
      // one would be cut at once, so it goes to the next control plane, with
      // the drain gate's own answer (server.ts).
      if (streamsFinishing()) {
        c.header('Retry-After', '5');
        c.header('Connection', 'close');
        return c.json({ error: 'shutting down', code: 'shutting_down' }, 503);
      }
      // One slot of the cap on long-held guest calls, decided before the 200,
      // so a refusal is the same 429 those calls answer.
      const hold = await holdOr429(c, sbx.id, 'exec_stream', auth, STREAMED_EXEC_BUDGET_MS + SANDBOX_HOLD_STREAM_GRACE_MS);
      if (hold instanceof Response) return hold;
      return streamExec(c, run, hold);
    }
    const addrCached = proxyRouteCached(id);
    const tRun = performance.now();
    const outcome = await runExecUnderBudget(c, run, budget);
    const tEnd = performance.now();
    // One line per exec that waited execTimingSlowMs before its RPC, not per
    // exec (~238k a day on prod) and not per long command: the command's own
    // time is in run. mw is everything before the handler (auth, gates, the
    // region router's read, the body); run is the host address lookup (addr=miss
    // on the proxy path) plus the guest RPC.
    const reqStart = c.get('reqStart' as never) as number | undefined;
    const total = tEnd - (reqStart ?? tHandler);
    if (tRun - (reqStart ?? tHandler) >= execTimingSlowMs()) {
      const ms = (v: number) => Math.round(v);
      console.log(`[exec-timing] ${id} org=${sbx.orgId} status=${outcome.status} total=${ms(total)} mw=${ms(reqStart === undefined ? 0 : tHandler - reqStart)} `
        + `row=${ms(tRow - tHandler)}${rowCached ? '' : '+read'} wait=${ms(tEnv0 - tRow)} env=${ms(tEnv - tEnv0)} pre=${ms(tRun - tEnv)} run=${ms(tEnd - tRun)} addr=${addrCached ? 'hit' : 'miss'}`);
    }
    if (outcome.stream) return largeExecResponse(c, outcome.stream.reply, outcome.stream.extra);
    return c.json(outcome.body, outcome.status);
  })

  // ── guest logs ─────────────────────────────────────────────────────────
  //
  //   GET /:id/logs?source=<name>&tail=N
  //
  // Tails a log file the PLATFORM knows about inside the guest — the table is
  // src/sandboxLogs.ts, keyed by runtime. For a cell that is celld's own log
  // (`celld`, the file the Worker's runtime writes) and the boot supervisor's
  // (`boot`); for a microVM it is pt-app's (`app`).
  //
  // This is not /exec with a fixed command, and it is deliberately NOT gated on
  // the exec capability: a cell declares exec:false because "a cell is not a
  // shell", yet the one time a cell was `running` and answering 502 for 95
  // minutes (dev, 2026-09-05) the only explanation was in its guest log, which
  // nothing could read without stopping it and loop-mounting the rootfs on the
  // host. The caller names a source; the path, the command and the ceiling are
  // ours. Every guest runs invm-agent whatever its runtime (template-from-docker
  // injects it into every rootfs), so the transport is the vsock exec the files
  // routes already use.
  //
  // Not bumpActivity: reading a log is observation, and a dashboard polling this
  // must not keep an idle cell awake.
  .get('/:id/logs', async (c) => {
    const { sbx, auth, id } = await loadSbxCached(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // A cell's log is its Worker's console output: whatever the Worker's code
    // printed, requests and secrets included. Reading it is Worker access, as
    // /v1/workers is (scopes.ts workerAccessAllowed); a sandboxes:read key (the
    // Read-only preset) read every Worker's this way.
    if (storageIsHostManaged(sbx.runtime ?? '') && !workerAccessAllowed(auth)) {
      return c.json(workerScopeRefusal(auth, "a cell's log"), 403);
    }
    const resolved = resolveLogSource(sbx.runtime, c.req.query('source'));
    if (!resolved.ok) {
      if (resolved.reason === 'unsupported_runtime') {
        return err(c, 501, 'runtime_capability_unsupported',
          `runtime '${resolved.runtime}' has no guest log this route knows how to read`,
          { runtime: resolved.runtime, capability: 'logs', sources: [] });
      }
      return err(c, 400, 'bad_request',
        `unknown log source for runtime '${resolved.runtime}'; one of: ${resolved.sources.join(', ')}`,
        { sources: resolved.sources });
    }
    const tail = parseTailQuery(c.req.query('tail'));
    if (tail === null) return err(c, 400, 'bad_request', `tail must be an integer between 1 and ${MAX_TAIL}`);
    // A stopped sandbox's log is on its disk and nothing in the guest can read
    // it. For a cell, start is a cold boot of ~2 s and both files are opened for
    // APPEND by celld-boot.sh, so the history survives the restart.
    if (sbx.state !== 'running') {
      return err(c, 409, 'sandbox_not_running', 'sandbox not running — start it to read its guest logs', { state: sbx.state });
    }
    if (execFlood(id, auth)) { await brakeShed('ratelimit'); c.header('Retry-After', String(spreadRetryAfterSeconds(1))); return err(c, 429, 'rate_limited', 'log reads rate limit exceeded for this sandbox'); }

    const base = { source: resolved.source, path: resolved.path, sources: resolved.sources };
    if (resolved.path === APP_LOG) {
      const { readAppLog, AppLogUnreadable } = await import('../apps/appLog');
      try {
        const end = await readAppLog(sbx.id, tail, 15000);
        return c.json({ ...base, exists: !!end, lines: parseLogTail(end?.text ?? '', tail).lines, truncated: end?.truncated ?? false });
      } catch (e: any) { return e instanceof AppLogUnreadable ? err(c, 502, 'guest_command_failed', e.message) : guestTransportError(c, e); }
    }
    let r: Awaited<ReturnType<typeof execInvm>>;
    try { r = await execInvm(sbx.id, tailArgv(resolved.path, tail), 15000); }
    catch (e: any) { return guestTransportError(c, e); }
    if (r.exit_code === LOG_MISSING_EXIT) {
      return c.json({ ...base, exists: false, lines: [], truncated: false });
    }
    if (!r.ok || (r.exit_code ?? 0) !== 0) {
      return err(c, 502, 'guest_command_failed',
        `could not read ${resolved.path} in the guest (exit ${r.exit_code ?? '?'}): ${(r.stderr ?? r.error ?? '').trim().slice(0, 300)}`);
    }
    const { lines, truncated } = parseLogTail(r.stdout ?? '', tail);
    return c.json({ ...base, exists: true, lines, truncated });
  })

  // ── managed processes ──────────────────────────────────────────────────
  //
  //   POST   /:id/processes                  start one, return immediately
  //   GET    /:id/processes                  list (incl. exited-but-retained)
  //   GET    /:id/processes/:handle          one record (?wait_ms= to block)
  //   GET    /:id/processes/:handle/logs     offset-addressed read
  //   POST   /:id/processes/:handle/stdin    write, optionally close
  //   POST   /:id/processes/:handle/signal   signal the group or the child
  //   POST   /:id/processes/:handle/resize   PTY window size
  //   DELETE /:id/processes/:handle          SIGKILL; the record is retained
  //   GET    /:id/processes/:handle/stream   SSE tail
  //
  // The gap this closes: /exec is the only way to run anything, and it kills the
  // process group when the RPC returns. So `npm run dev`, a training run, or any
  // server the caller wants to keep has to be daemonized by hand (`setsid nohup
  // … &`), after which its output goes nowhere the API can reach and its exit
  // code is lost. Managed processes are owned by the guest agent's registry
  // instead of by a socket: start returns in milliseconds, the process keeps
  // running, output accumulates in a bounded ring buffer, and every read is by
  // ABSOLUTE offset — so a client that crashes, redeploys or roams networks
  // resumes exactly where it stopped instead of re-reading or losing a window.
  //
  // Wire contract: docs/internal/guest-proc-protocol.md. Every route here is a
  // thin, typed pass-through to one verb; the guest owns the semantics.
  .post('/:id/processes', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const { sbx, auth, id } = t;
    let body: z.infer<typeof ProcStartBody>;
    try { body = ProcStartBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }

    // cwd goes through the same sanitiser as the file routes: `..` is refused
    // rather than resolved. The guest is jailed to the VM either way, so this is
    // least-privilege inside the box (don't let /workspace reach /root by
    // accident), not a host-escape defence.
    let cwd: string | undefined;
    if (body.cwd !== undefined) {
      try { cwd = sanitiseGuestPath(body.cwd, '/'); }
      catch (e: any) { return err(c, 400, 'bad_request', `cwd: ${e.message}`); }
    }

    // Sandbox envVars are injected the same way /exec injects them, and for the
    // same reason: env set at create time silently not reaching a command is a
    // surprising, hard-to-debug DX bug. The difference is that proc_start takes
    // env natively, so this is a field rather than /exec's `env --` argv prefix
    // — the caller's argv is untouched and `cmd[0]` stays what they asked for.
    // Request env wins over the sandbox's, so a caller can override per process.
    const merged: Record<string, string> = { ...(await sandboxEnvCached(sbx)), ...(body.env ?? {}) };
    const env: string[] = [];
    for (const [k, v] of Object.entries(merged)) {
      if (!GUEST_ENV_KEY_RE.test(k)) return err(c, 400, 'bad_request', `invalid env var key: ${k}`);
      if (typeof v !== 'string')     return err(c, 400, 'bad_request', `invalid env var value for ${k}`);
      if (k.includes('\0') || v.includes('\0')) return err(c, 400, 'bad_request', `env var ${k} contains a NUL byte`);
      env.push(`${k}=${v}`);
    }

    // proc_start can set env but not unset it, so a key a PATCH removed is
    // dropped by running the command under `env -u` (the only case cmd[0] is not
    // the caller's own).
    const unsetKeys = envUnsetKeys(sbx.metadata, merged);
    const procCmd = unsetKeys.length ? [...envArgv({}, unsetKeys), ...body.cmd] : body.cmd;

    // Idempotency-Key (procIdempotency.ts): claimed before the guest is asked,
    // so a retry of a start whose answer was lost never starts a second process.
    const idemKey = c.req.header('idempotency-key')?.trim() || null;
    const idem = idemKey ? { key: idemKey, actor: idemActorKey(auth) } : null;
    if (idem) {
      if (idemKeyInvalid(idem.key)) {
        return err(c, 400, 'idempotency_key_invalid', `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} printable ASCII characters`);
      }
      const claim = await claimProcKey(sbx.id, idem.actor, idem.key, sha256hex(canonicalJson(body)));
      if (claim.kind === 'mismatch') {
        return err(c, 422, 'idempotency_key_reused', 'this Idempotency-Key was already used to start a different process in this sandbox');
      }
      if (claim.kind === 'pending') {
        return err(c, 409, 'idempotency_in_progress',
          'a start with this Idempotency-Key has no recorded answer yet (still starting, or its outcome was lost); no second process was started',
          { idempotency_key: idem.key });
      }
      if (claim.kind === 'replay') {
        return c.json({ handle: claim.handle, pid: claim.pid, pty: claim.pty, replayed: true, idempotency_key: idem.key }, 200);
      }
    }

    let r: Awaited<ReturnType<typeof procStart>>;
    try {
      r = await procStart(sbx.id, {
        cmd: procCmd,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(env.length ? { env } : {}),
        ...(body.pty !== undefined ? { pty: body.pty } : {}),
        ...(body.cols !== undefined ? { cols: body.cols } : {}),
        ...(body.rows !== undefined ? { rows: body.rows } : {}),
        // 0 is the guest's own "no timeout"; send it explicitly so the value in
        // the frame always matches the value the API validated.
        timeoutMs: body.timeout_ms,
      });
    } catch (e: any) {
      // A request that never left for the guest cannot have started anything: its
      // key is released, so a retry starts it. Any other failure may have started
      // the process: the claim stays, and a retry is 409, never a second start.
      if (idem && rpcRequestNotSent(e)) await releaseProcKey(sbx.id, idem.actor, idem.key).catch(() => {});
      return guestTransportError(c, e);
    }
    // A fork that failed (`no such file or directory`, exit 127) is the caller's
    // mistake, not a bad gateway — hence the 400 fallback.
    if (!r.ok) {
      if (idem) await releaseProcKey(sbx.id, idem.actor, idem.key).catch(() => {});
      return procError(c, r, { status: 400, code: 'process_start_failed' });
    }
    if (idem && r.handle) {
      const rec = { handle: r.handle, pid: r.pid ?? null, pty: body.pty === true };
      // Twice: an unrecorded start leaves the key answering 409 (safe, but no replay).
      await recordProcStart(sbx.id, idem.actor, idem.key, rec)
        .catch(() => recordProcStart(sbx.id, idem.actor, idem.key, rec))
        .catch((e: any) => console.warn(`[proc] ${sbx.id}: recording the start of key ${idem.key} failed: ${e?.message ?? e}`));
    }

    fireForget('audit', audit(auth, 'sandbox.proc_start', id, c));
    // 201: this created a server-side resource with its own URL, and every other
    // create in this file (sandbox, clone, snapshot) answers 201 too.
    return c.json({ handle: r.handle, pid: r.pid, pty: body.pty === true, ...(idem ? { replayed: false, idempotency_key: idem.key } : {}) }, 201);
  })

  // GET /:id/processes — every record the registry holds, INCLUDING exited ones
  // still inside the retention window (PT_PROC_RETAIN_SEC, default 600s). That
  // inclusion is the feature: a client that was offline when a process finished
  // still finds its exit code and its final logs here instead of learning only
  // that the process is gone.
  .get('/:id/processes', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    let r: Awaited<ReturnType<typeof procList>>;
    try { r = await procList(t.sbx.id); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    return c.json({ procs: r.procs ?? [] });
  })

  // GET /:id/processes/:handle — one record.
  //
  // ?wait_ms=N blocks server-side until the process exits or N ms elapse (the
  // route caps the wait below the 60s HTTP edge). It exists so "run this and tell me when it is
  // done" is one request instead of a client-side poll loop, which at any sane
  // interval is both slower to notice the exit AND more vsock traffic.
  //
  // The reply carries `wait_timed_out`, deliberately NOT named `timed_out`: the
  // record's own `timed_out` means the PROCESS hit its deadline and was killed,
  // while this means the WAIT gave up and the process is still running. Fusing
  // the two would let a caller conclude a healthy long build had been killed.
  .get('/:id/processes/:handle', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;

    const waitRaw = c.req.query('wait_ms');
    let waitTimedOut: boolean | undefined;
    if (waitRaw !== undefined) {
      const waitMs = Number(waitRaw);
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > PROC_HTTP_WAIT_MAX_MS) {
        return err(c, 400, 'bad_request', `wait_ms must be an integer between 0 and ${PROC_HTTP_WAIT_MAX_MS}`);
      }
      // A wait holds one outbound fetch for up to ~57 s, so it takes a slot
      // (sandboxHolds.ts); wait_ms=0 is an ordinary poll and does not. The slot
      // is held until the fetch settles, NOT released on client abort: the
      // guest RPC is not cancelled by a hang-up, and releasing early would let
      // a caller open, abandon and reopen past the cap.
      let release: (() => void) | null = null;
      if (waitMs > 0) {
        const h = await holdOr429(c, t.sbx.id, 'proc_wait', t.auth);
        if (h instanceof Response) return h;
        release = h;
      }
      let w: Awaited<ReturnType<typeof procWait>>;
      try { w = await procWait(t.sbx.id, handle, waitMs); }
      catch (e: any) { return guestTransportError(c, e); }
      finally { release?.(); }
      if (!w.ok) return procError(c, w);
      waitTimedOut = w.timed_out === true;
    }

    let r: Awaited<ReturnType<typeof procList>>;
    try { r = await procList(t.sbx.id); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    const found = (r.procs ?? []).find((p: ManagedProc) => p.handle === handle);
    if (!found) {
      return err(c, 404, 'process_not_found',
        'no such process in this sandbox — it may have been garbage-collected after the retention window, or started before the last VM stop');
    }
    return c.json(waitTimedOut === undefined ? found : { ...found, wait_timed_out: waitTimedOut });
  })

  // GET /:id/processes/:handle/logs?stdout_offset=&stderr_offset=&limit=
  //
  // Offsets are ABSOLUTE byte counts since the process started, not positions in
  // a buffer: send back the `stdout_offset`/`stderr_offset` you were given and
  // you continue at exactly the next byte. Starting from 0 replays whatever the
  // ring still holds.
  //
  // `*_dropped` is a HOLE, not a statistic. Non-zero means the ring evicted that
  // many bytes before this read reached them (the reader fell behind, or the
  // process out-wrote the 256 KiB default buffer), so the returned data begins
  // at offset + dropped and a UI that concatenates without saying so is quietly
  // showing a log that never existed. Surface it.
  //
  // Payloads are UTF-8 text by default because that is what a caller wants to
  // put on a screen. ?encoding=base64 returns the exact bytes: process output is
  // arbitrary, and text decoding replaces every invalid sequence with U+FFFD —
  // fine for a log line, silently destructive for a tarball or a UTF-16 file.
  .get('/:id/processes/:handle/logs', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;

    const num = (name: string, dflt: number, max: number): number | Response => {
      const raw = c.req.query(name);
      if (raw === undefined) return dflt;
      const v = Number(raw);
      if (!Number.isInteger(v) || v < 0 || v > max) return err(c, 400, 'bad_request', `${name} must be an integer between 0 and ${max}`);
      return v;
    };
    // Number.MAX_SAFE_INTEGER as the offset ceiling: these are lifetime byte
    // counts, so any real value fits, and the bound exists only to keep a
    // garbage query out of the RPC frame.
    const stdoutOffset = num('stdout_offset', 0, Number.MAX_SAFE_INTEGER);
    if (typeof stdoutOffset !== 'number') return stdoutOffset;
    const stderrOffset = num('stderr_offset', 0, Number.MAX_SAFE_INTEGER);
    if (typeof stderrOffset !== 'number') return stderrOffset;
    // 4 MiB is the guest's own hard cap; asking for more is clamped there, so we
    // reject above it rather than let the caller believe they got everything.
    const limit = num('limit', 65536, 4 * 1024 * 1024);
    if (typeof limit !== 'number') return limit;
    const encoding = c.req.query('encoding') ?? 'utf8';
    if (encoding !== 'utf8' && encoding !== 'base64') return err(c, 400, 'bad_request', "encoding must be 'utf8' or 'base64'");

    let r: ProcLogs;
    try { r = await procLogs(t.sbx.id, handle, { offset: stdoutOffset, stderrOffset, limit }); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    return c.json({
      handle,
      stdout: r.stdout.toString(encoding),
      stderr: r.stderr.toString(encoding),
      encoding,
      stdout_offset: r.stdout_offset,
      stderr_offset: r.stderr_offset,
      stdout_dropped: r.stdout_dropped,
      stderr_dropped: r.stderr_dropped,
      running: r.running,
      ...(r.drained !== undefined ? { drained: r.drained } : {}),
      exit_code: r.exit_code,
      ...(r.timed_out !== undefined ? { timed_out: r.timed_out } : {}),
      // Only on a signal death. The record routes already carry this; omitting
      // it here made the same process look like a plain exit(143) depending on
      // which endpoint you asked, which is exactly the ambiguity the guest
      // added the field to remove.
      ...(r.signal !== undefined ? { signal: r.signal } : {}),
    });
  })

  // POST /:id/processes/:handle/stdin  {data, encoding?, close?}
  // In PTY mode the bytes go to the PTY master, so this is also how keystrokes
  // and control characters (^C, ^D) are delivered.
  .post('/:id/processes/:handle/stdin', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;
    let body: z.infer<typeof ProcStdinBody>;
    try { body = ProcStdinBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }

    // Decode BEFORE the size check so the cap is on the bytes that actually
    // reach the pipe, not on their base64 inflation (which would let a 1 MiB
    // write through as ~750 KiB and reject a legal one at ~1.33 MiB).
    const data = Buffer.from(body.data, body.encoding === 'base64' ? 'base64' : 'utf8');
    if (data.length > PROC_STDIN_MAX_BYTES) {
      return err(c, 413, 'payload_too_large',
        `stdin write is ${data.length} bytes, over the ${PROC_STDIN_MAX_BYTES}-byte per-call limit — send it in chunks`);
    }
    if (data.length === 0 && !body.close) {
      return err(c, 400, 'bad_request', 'nothing to do: send `data`, or `close: true` to close stdin');
    }

    let r: Awaited<ReturnType<typeof procStdin>>;
    try { r = await procStdin(t.sbx.id, handle, data, body.close); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    auditProcIo(t.auth, 'sandbox.proc_stdin', t.id, handle, c);
    return c.json({ written: r.written ?? 0, closed: body.close });
  })

  // POST /:id/processes/:handle/signal  {signal, group?}
  // Numeric or by name ("SIGTERM"/"TERM"). group defaults to true IN THE GUEST
  // and is only forwarded when the caller says otherwise.
  .post('/:id/processes/:handle/signal', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;
    let body: z.infer<typeof ProcSignalBody>;
    try { body = ProcSignalBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }

    let r: Awaited<ReturnType<typeof procSignal>>;
    try { r = await procSignal(t.sbx.id, handle, body.signal, body.group); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    fireForget('audit', audit(t.auth, 'sandbox.proc_signal', t.id, c));
    return c.json({ ok: true, signal: body.signal });
  })

  // POST /:id/processes/:handle/resize  {cols, rows}  — PTY processes only.
  .post('/:id/processes/:handle/resize', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;
    let body: z.infer<typeof ProcResizeBody>;
    try { body = ProcResizeBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }

    let r: Awaited<ReturnType<typeof procResize>>;
    try { r = await procResize(t.sbx.id, handle, body.cols, body.rows); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    auditProcIo(t.auth, 'sandbox.proc_resize', t.id, handle, c);
    return c.json({ ok: true, cols: body.cols, rows: body.rows });
  })

  // DELETE /:id/processes/:handle — SIGKILL the group.
  //
  // The record is RETAINED, not deleted: the caller can still read the final
  // logs and the exit code afterwards, which is what makes this safe to call
  // when you are not sure whether the process already finished. Idempotent — a
  // second delete is still 200.
  .delete('/:id/processes/:handle', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;
    let r: Awaited<ReturnType<typeof procKill>>;
    try { r = await procKill(t.sbx.id, handle); }
    catch (e: any) { return guestTransportError(c, e); }
    if (!r.ok) return procError(c, r);
    await audit(t.auth, 'sandbox.proc_kill', t.id, c);
    return c.json({ ok: true, handle });
  })

  // GET /:id/processes/:handle/stream — Server-Sent Events tail.
  //
  // The control plane polls proc_logs on this side of the vsock and pushes what
  // it finds, so the client holds ONE connection instead of running its own
  // poll loop across the internet. Events:
  //
  //     event: stdout | stderr   data: {"type":…,"data":…,"offset":…,"dropped":…}
  //     event: exit              data: {"type":"exit","exit_code":0,…}
  //     event: error             data: {"type":"error","error":…}
  //     : keepalive              (comment, ~15s while idle)
  //
  // `offset` on each chunk is the ABSOLUTE offset of the byte AFTER it, i.e.
  // exactly the value to hand to /logs?stdout_offset= to resume — so a dropped
  // connection is recovered with a single request and no duplicated bytes.
  //
  // The poll interval starts fast and backs off: ~100ms while output is flowing
  // (a build's log feels live), sooner when the process writes faster than
  // ~640 KB/s, decaying by 1.5× to 1s when the process is quiet, so an idle
  // overnight process costs one RPC a second instead of ten (procTail.ts).
  //
  // TERMINATION is the part that has to be exactly right, because a leaked loop
  // here is an RPC every 100ms against a guest for as long as the process lives:
  //   1. the process exits AND both streams have been drained → `exit`, return;
  //   2. the client disconnects → the abort listener wakes the sleep and returns
  //      on the next check (never up to a full interval late);
  //   3. a write fails (the client vanished without a clean abort) → return;
  //   4. consecutive RPC failures → `error`, return, rather than hammering a
  //      guest that is gone;
  //   5. a hard cap (30 min default, ?max_seconds=) → `end`, return.
  // There is no path that continues the loop without passing one of those.
  .get('/:id/processes/:handle/stream', async (c) => {
    const t = await loadProcTarget(c);
    if (t instanceof Response) return t;
    const handle = procHandleOr400(c);
    if (typeof handle !== 'string') return handle;
    const encoding = c.req.query('encoding') ?? 'utf8';
    if (encoding !== 'utf8' && encoding !== 'base64') return err(c, 400, 'bad_request', "encoding must be 'utf8' or 'base64'");
    const maxSeconds = Math.max(5, Math.min(parseInt(c.req.query('max_seconds') ?? '1800') || 1800, 1800));
    const startOffset = (name: string): number => {
      const v = Number(c.req.query(name) ?? '0');
      return Number.isInteger(v) && v >= 0 ? v : 0;
    };
    let stdoutOffset = startOffset('stdout_offset');
    let stderrOffset = startOffset('stderr_offset');

    // One slot of the per-sandbox long-held cap (sandboxHolds.ts) for the whole
    // stream, first poll included. Released on each early answer below, then
    // by sseUnderHold on every way the stream ends.
    const hold = await holdOr429(c, t.sbx.id, 'proc_stream', t.auth, maxSeconds * 1000 + SANDBOX_HOLD_STREAM_GRACE_MS);
    if (hold instanceof Response) return hold;

    // The FIRST poll happens before the stream opens, so an old guest and a bad
    // handle come back as a real 409/404 with a body. Once streamSSE has
    // answered 200 the status is spent, and the only way left to report "your
    // template is too old" is an error event inside a stream the client has
    // already been told is fine.
    let first: ProcLogs;
    try { first = await procLogs(t.sbx.id, handle, { offset: stdoutOffset, stderrOffset, limit: PROC_TAIL_WINDOW }); }
    catch (e: any) { hold(); return guestTransportError(c, e); }
    if (!first.ok) { hold(); return procError(c, first); }
    const firstAt = Date.now();

    const { streamSSE } = await import('hono/streaming');
    return streamSSE(c, sseUnderHold(hold, async (stream) => {
      let seq = 0;
      let aborted = false;
      // ONE abort subscriber for the whole stream, which then wakes whatever
      // sleep is in flight. Registering a listener per nap would accumulate
      // ~1800 of them over a 30-minute stream — a slow leak in the code whose
      // entire job is not to leak.
      let wake: (() => void) | null = null;
      stream.onAbort(() => { aborted = true; wake?.(); });
      const nap = (ms: number) => new Promise<void>((resolve) => {
        const timer = setTimeout(() => { wake = null; resolve(); }, ms);
        wake = () => { clearTimeout(timer); wake = null; resolve(); };
      });
      // Returns false when the write failed, which means the client is gone by
      // a route that never fired onAbort (a killed curl, a proxy hang-up). The
      // caller must stop the loop on false.
      const emit = async (event: string, payload: Record<string, unknown>): Promise<boolean> => {
        try { await stream.writeSSE({ event, id: String(++seq), data: JSON.stringify(payload) }); return true; }
        catch { aborted = true; return false; }
      };

      const deadline = Date.now() + maxSeconds * 1000;
      let interval = PROC_TAIL_MIN_MS;
      // Empty reads in a row: a quiet stream slows down from the second one.
      let quietReads = 0;
      let failures = 0;
      let lastKeepalive = Date.now();
      let poll: ProcLogs | null = first;
      // When the previous read returned: the span the next read's bytes piled
      // up over, which is how the pace learns the process's output rate. The
      // first read covers an unknown span; it is taken as one normal interval.
      let lastReadAt = firstAt - PROC_TAIL_MIN_MS;
      let readAt = firstAt;

      while (true) {
        if (aborted || stream.aborted || stream.closed) return;
        if (Date.now() >= deadline) {
          await emit('end', { type: 'end', reason: 'max_duration', stdout_offset: stdoutOffset, stderr_offset: stderrOffset });
          return;
        }
        if (!poll) {
          // Opening the SSE response was one admission, not a lifetime pass.
          // Every subsequent guest read consumes the same per-sandbox bucket as
          // /exec and /logs. A busy stream backs off instead of multiplying
          // unmetered vsock traffic per viewer. It asks again after the poll
          // floor, not the idle ceiling: the check is a Map lookup, the bucket
          // refills a token every 20 ms, and a stream that slept a whole second
          // at 256 KB/s had already lost bytes. A throttled stream still moves
          // everything, in fewer and larger reads (the window is 1 MiB).
          if (execFlood(t.id, t.auth)) {
            await nap(PROC_TAIL_FLOOR_MS);
            continue;
          }
          bumpActivity(t.id);
          try {
            poll = await procLogs(t.sbx.id, handle, { offset: stdoutOffset, stderrOffset, limit: PROC_TAIL_WINDOW });
            readAt = Date.now();
            failures = 0;
          } catch (e: any) {
            // A single blip (agent rebinding its listener after a resume, a
            // host-agent restart) must not end a stream the caller expects to
            // survive one. Several in a row means it is not coming back.
            if (++failures >= PROC_STREAM_MAX_FAILURES) {
              await emit('error', { type: 'error', error: `lost contact with the in-VM agent: ${String(e?.message ?? e)}` });
              return;
            }
            await nap(Math.max(interval, PROC_TAIL_MIN_MS));
            continue;
          }
        }
        if (!poll.ok) {
          await emit('error', { type: 'error', error: poll.error ?? 'the guest agent rejected the read' });
          return;
        }

        let produced = 0;
        if (poll.stdout.length) {
          produced += poll.stdout.length;
          if (!await emit('stdout', {
            type: 'stdout', data: poll.stdout.toString(encoding), encoding,
            offset: poll.stdout_offset,
            ...(poll.stdout_dropped ? { dropped: poll.stdout_dropped } : {}),
          })) return;
        }
        if (poll.stderr.length) {
          produced += poll.stderr.length;
          if (!await emit('stderr', {
            type: 'stderr', data: poll.stderr.toString(encoding), encoding,
            offset: poll.stderr_offset,
            ...(poll.stderr_dropped ? { dropped: poll.stderr_dropped } : {}),
          })) return;
        }
        stdoutOffset = poll.stdout_offset;
        stderrOffset = poll.stderr_offset;
        const running = poll.running;
        const drained = poll.drained;
        const exitCode = poll.exit_code;
        const procTimedOut = poll.timed_out;
        const procSignal = poll.signal;
        const outLen = poll.stdout.length;
        const errLen = poll.stderr.length;
        poll = null;

        // Exit only once the buffers are drained. Checking `running` alone would
        // cut the last chunk of a process that wrote and exited between polls —
        // which is most short processes, and precisely the output that matters.
        if (!running && (drained === true || (drained === undefined && produced === 0))) {
          await emit('exit', {
            type: 'exit', exit_code: exitCode,
            ...(procTimedOut !== undefined ? { timed_out: procTimedOut } : {}),
            // A streaming caller sees only this frame, so leaving the signal out
            // meant the one client that never polls the record routes was the
            // one client that could not tell a kill from an exit(143).
            ...(procSignal !== undefined ? { signal: procSignal } : {}),
            stdout_offset: stdoutOffset, stderr_offset: stderrOffset,
          });
          return;
        }

        quietReads = produced === 0 ? quietReads + 1 : 0;
        interval = nextTailNapMs({
          stdout: outLen, stderr: errLen, window: PROC_TAIL_WINDOW,
          sinceLastReadMs: readAt - lastReadAt, quietReads,
        });
        lastReadAt = readAt;
        if (produced === 0) {
          // Comment frame, not an event: it keeps proxies and load balancers
          // from reaping an idle connection without the client having to filter
          // synthetic messages out of its own event handler.
          if (Date.now() - lastKeepalive >= PROC_STREAM_KEEPALIVE_MS) {
            try { await stream.write(': keepalive\n\n'); } catch { return; }
            lastKeepalive = Date.now();
          }
        }
        // Cheap (throttled to one write per 10s per sandbox) and important: a
        // caller watching a 20-minute build IS present, and without this the
        // idle reaper judges the box by its last exec.
        bumpActivity(t.id);
        await nap(interval);
      }
    }));
  })

  // ── file ops (streaming via invm-agent) ──
  // GET   /v1/sandboxes/:id/files?path=/etc/hostname        → download file
  // PUT   /v1/sandboxes/:id/files?path=/tmp/x.txt           → upload file (raw body)
  //       ...&stream=true: the guest writes while the body arrives (scratch files; filePutStream.ts)
  // GET   /v1/sandboxes/:id/files/stat?path=/etc/hostname   → JSON stat
  // GET   /v1/sandboxes/:id/files/list?path=/tmp            → JSON dir listing
  // DELETE /v1/sandboxes/:id/files?path=/tmp/x&recurse=true → delete
  // POST  /v1/sandboxes/:id/files/mkdir?path=/tmp/y         → mkdir -p
  .get('/:id/files', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    if (path.includes('\0')) return c.json({ error: 'path contains NUL byte' }, 400);
    if (path.split('/').includes('..')) return c.json({ error: 'path contains .. segment' }, 400);

    // Optional ranged read: when `offset` and/or `limit` query params are present
    // we transfer only that byte window from the guest instead of the whole file
    // (P1-2: a 1 KiB page no longer pulls the entire file). ABSENT → the full-file
    // read (200).
    const offsetRaw = c.req.query('offset');
    const limitRaw = c.req.query('limit');
    let range: { offset: number; length: number } | undefined;
    if (offsetRaw !== undefined || limitRaw !== undefined) {
      const offset = Number(offsetRaw ?? '0');
      const limit = Number(limitRaw);
      if (!Number.isInteger(offset) || offset < 0) return err(c, 400, 'bad_request', 'offset must be a non-negative integer');
      if (!Number.isInteger(limit) || limit <= 0) return err(c, 400, 'bad_request', 'limit must be a positive integer');
      if (limit > MAX_RANGE_READ_BYTES) return err(c, 400, 'bad_request', `limit exceeds ${MAX_RANGE_READ_BYTES} byte cap`, { max_bytes: MAX_RANGE_READ_BYTES });
      range = { offset, length: limit };
    }

    // HEAD is answered from stat metadata. HTTP suppresses the body of an
    // automatically-handled HEAD without cancelling it, so opening a file
    // stream here would hold a transfer slot and a guest session for nothing.
    if (c.req.method === 'HEAD') {
      try {
        const stat = await statFile(sbx.id, path);
        if (!stat.ok) throw new Error(stat.error || 'stat_file failed');
        if (stat.is_dir) throw new Error(`is a directory: ${path}`);
        const size = stat.size ?? 0;
        const mode = (stat.mode ?? 0o644).toString(8);
        if (range) {
          const returned = Math.max(0, Math.min(range.length, size - range.offset));
          return new Response(null, { status: 206, headers: {
            'content-type': 'application/octet-stream', 'content-length': String(returned),
            'x-total-bytes': String(size), 'x-pt-eof': range.offset + returned >= size ? 'true' : 'false',
            'x-pt-mode': mode,
          } });
        }
        return new Response(null, { status: 200, headers: {
          'content-type': 'application/octet-stream', 'content-length': String(size), 'x-pt-mode': mode,
        } });
      } catch (e: any) {
        const retry = fileOpRetryable(c, 'read', path, e);
        if (retry) return retry;
        const msg = e?.message ?? String(e);
        if (/no such file or directory|enoent/i.test(msg)) return err(c, 404, 'path_not_found', msg);
        return c.json({ error: msg }, 404);
      }
    }

    // Streamed, not buffered: the payload is piped from the guest as the client
    // consumes it. The caller's org holds one transfer slot (and the reader its
    // window) until the response settles: fully sent, errored, or cancelled by a
    // client disconnect. Every path below releases both exactly once.
    const signal = c.req.raw.signal;
    let releaseTransfer: (() => void) | undefined;
    let releaseRead: (() => void) | undefined;
    let released = false;
    const releaseAll = () => {
      if (released) return;
      released = true;
      try { releaseRead?.(); } finally { releaseTransfer?.(); }
    };
    // flags.files_read_gzip (fileReadGzip.ts): the payload crosses the host's
    // and this process's NICs as one gzip member, passed to a client that takes
    // gzip undecoded. The answer then varies with Accept-Encoding.
    const orgId = c.get('auth')?.orgId;
    const gzipOn = filesReadGzipEnabled(orgId);
    const gzip = gzipOn && acceptsGzip(c.req.header('accept-encoding'));
    try {
      releaseTransfer = await acquireBodyTransfer(orgId, BODY_BUDGET_WAIT_MS, signal);
      // A read sends nothing the guest acts on, so a host-agent restart is
      // ridden out as for the other verbs (rpcJSONViaProxy).
      const file = await retryWhileHostAgentRestarts(() => readFileStream(sbx.id, path, 120000, undefined, range, signal, { gzip }), {
        what: `read_file ${sbx.id}`, hostHeartbeating: hostHeartbeating(sbx.id),
        budgetMs: RESTART_RETRY_BUDGET_MS, delayMs: RESTART_RETRY_DELAY_MS,
      });
      releaseRead = file.release;
      // A slow reader leaves the socket write-blocked for longer than Bun's
      // idleTimeout while still making progress; see responseStream.ts.
      const restoreIdle = suspendServerIdleTimeout(c.env, c.req.raw);
      const body = releaseOnSettle(file.body, (failed) => { try { releaseAll(); } finally { restoreIdle(failed); } });
      const mode = (file.mode ?? 0o644).toString(8);
      // An encoded body's length is not known up front: it goes chunked, and
      // the decoded length is the plain answer's (x-total-bytes, x-pt-eof).
      // x-pt-content-length states the decoded length, as the volume file reads do, so a client
      // (or a proxy that decodes for it) can check the bytes it decoded against it.
      const decodedLength = String(range ? file.returned : file.size);
      const length: Record<string, string> = file.encoding === 'gzip'
        ? { 'content-encoding': 'gzip', 'x-pt-content-length': decodedLength }
        : { 'content-length': decodedLength };
      const vary: Record<string, string> = gzipOn ? { vary: 'accept-encoding' } : {};
      if (range) {
        return new Response(body, { status: 206, headers: {
          'content-type': 'application/octet-stream',
          ...length,
          'x-total-bytes': String(file.size),
          'x-pt-eof': file.eof ? 'true' : 'false',
          'x-pt-mode': mode,
          ...vary,
        } });
      }
      return new Response(body, { status: 200, headers: {
        'content-type': 'application/octet-stream',
        ...length,
        'x-pt-mode': mode,
        ...vary,
      } });
    } catch (e: any) {
      releaseAll();
      if (e?.name === 'AbortError') return fileClientGone('download aborted');
      if (e instanceof BodyBudgetExhausted) return bodyBudgetRefused(c, e);
      // The guest found the file and it is bigger than one download returns:
      // the caller's request is too large, not the path missing (this was a
      // 404 not_found). Ranged reads take any file, a window at a time.
      if (e instanceof FileTooLargeToRead) {
        return err(c, 413, 'file_too_large',
          `${path} is ${e.size} bytes, more than the ${e.maxBytes} bytes (${e.maxBytes / (1024 * 1024)} MiB) one download returns. `
          + `Read it in windows with offset and limit (up to ${MAX_RANGE_READ_BYTES} bytes each; the SDKs' files.readRange), `
          + 'or copy it out from inside the sandbox with exec.',
          { size: e.size, max_bytes: e.maxBytes });
      }
      const retry = fileOpRetryable(c, 'read', path, e);
      if (retry) return retry;
      // A missing FILE and a missing SANDBOX both 404 — clients (the MCP) must be
      // able to tell them apart. loadRunning tags a gone box `sandbox_not_found`;
      // here we tag a genuine guest ENOENT `path_not_found`. Only the ENOENT case
      // gets the code — other guest errors (is-a-directory, oversized, vsock proxy
      // failures) keep the plain 404 they returned before.
      const msg = e?.message ?? String(e);
      if (/no such file or directory|enoent/i.test(msg)) return err(c, 404, 'path_not_found', msg);
      return c.json({ error: msg }, 404);
    }
  })
  // A refusal (gone sandbox, over the transport cap) waits for the unread body
  // to be discarded, or clients that send before they read never see it.
  .put('/:id/files', drainBeforeRefusal((c) => putSandboxFile(c, false)))
  // Atomic whole-file replace. A control plane without this route 404s, which
  // is the point: an atomic request can never be answered by a non-atomic write.
  .put('/:id/files/atomic', drainBeforeRefusal((c) => putSandboxFile(c, true)))
  .get('/:id/files/stat', async (c) => {
    const sbx = await loadRunning(c, 'file_read');
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    if (path.includes('\0')) return c.json({ error: 'path contains NUL byte' }, 400);
    if (path.split('/').includes('..')) return c.json({ error: 'path contains .. segment' }, 400);
    let r: Awaited<ReturnType<typeof statFile>>;
    try { r = await statFile(sbx.id, path); } catch (e) {
      const retry = fileOpRetryable(c, 'stat', path, e);
      if (retry) return retry;
      throw e;
    }
    if (!r.ok) return fileOpRetryable(c, 'stat', path, new Error(r.error ?? '')) ?? c.json({ error: r.error }, 404);
    // The agent's reply drops zero-valued fields (Go omitempty), so an empty
    // file came back with no `size` and SDKs read undefined/NaN (giga
    // files.deep.stat_empty_file_has_size). Absent means zero for all four.
    return c.json({ ...r, size: r.size ?? 0, mode: r.mode ?? 0, is_dir: r.is_dir ?? false, mtime: r.mtime ?? 0 });
  })
  .get('/:id/files/list', async (c) => {
    const sbx = await loadRunning(c, 'file_read');
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    let r: Awaited<ReturnType<typeof listDir>>;
    try { r = await listDir(sbx.id, path); } catch (e) {
      // The guest listed the directory and its answer is over the reply cap.
      if (isRpcReplyTooLarge(e)) return fileErrorAnswer(c, listTooLargeResponse(path, MAX_RPC_REPLY_BYTES));
      const retry = fileOpRetryable(c, 'list', path, e);
      if (retry) return retry;
      throw e;
    }
    if (!r.ok) return fileOpRetryable(c, 'list', path, new Error(r.error ?? '')) ?? c.json({ error: r.error }, 404);
    return c.json(r);
  })
  .delete('/:id/files', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path')); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    // The agent refuses exactly "/", so "//" or "/./" would reach os.RemoveAll
    // and empty the guest. Refuse every spelling of the root here.
    if (isGuestRoot(path)) return err(c, 400, 'root_delete_refused', 'refusing to delete the root directory');
    const recurse = c.req.query('recurse') === 'true';
    let r: Awaited<ReturnType<typeof deletePath>>;
    try { r = await deletePath(sbx.id, path, recurse); } catch (e) {
      const retry = fileOpRetryable(c, 'delete', path, e);
      if (retry) return retry;
      throw e;
    }
    if (!r.ok) {
      const mapped = guestDeleteErrorResponse(path, r.error);
      return fileErrorAnswer(c, mapped);
    }
    return c.json({ ok: true });
  })
  // GET /:id/files/find?path=&pattern=&max=  — find filenames matching a glob.
  // Search files under a path. Shell-wraps `find`; the
  // pattern is whatever `find -name` accepts.
  .get('/:id/files/find', async (c) => {
    const sbx = await loadRunning(c, 'file_read');
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const pattern = c.req.query('pattern') ?? '*';
    const max = Math.max(1, Math.min(parseInt(c.req.query('max') ?? '500') || 500, 5000));
    const r = await execInvmRetry(sbx.id, ['sh', '-c', `find ${shellq(path)} -name ${shellq(pattern)} 2>/dev/null | head -${max}`], 15000);
    if (!r) return c.json({ ok: false, matches: [], error: 'exec failed' }, 502);
    return c.json({ ok: r.ok, matches: (r.stdout ?? '').split('\n').filter(Boolean) });
  })

  // GET /:id/files/grep?path=&pattern=&max=  — recursive grep across files.
  // A grep-over-files variant. Returns one line per match
  // with file:line:content. `pattern` is an EXTENDED regex (grep -E / ERE) —
  // matching the /files/replace contract (sed -E) and what the MCP search tool
  // advertises to callers. busybox grep and GNU grep both accept -E.
  .get('/:id/files/grep', async (c) => {
    const sbx = await loadRunning(c, 'file_read');
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const pattern = c.req.query('pattern');
    if (!pattern) return c.json({ error: 'pattern required' }, 400);
    const max = Math.max(1, Math.min(parseInt(c.req.query('max') ?? '500') || 500, 5000));
    const r = await execInvmRetry(sbx.id, ['sh', '-c', `grep -REHn -- ${shellq(pattern)} ${shellq(path)} 2>/dev/null | head -${max}`], 30000);
    if (!r) return c.json({ ok: false, lines: [], error: 'exec failed' }, 502);
    return c.json({ ok: r.ok, lines: (r.stdout ?? '').split('\n').filter(Boolean) });
  })

  // POST /:id/files/replace  { path, find, replace, glob? }  — sed -i across files.
  // In-place find/replace across files. `find`/`replace` are passed verbatim as
  // ERE patterns to `sed -E`. `glob` (default "*") restricts which files.
  .post('/:id/files/replace', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const b = z.object({
      path: z.string(), find: z.string().min(1), replace: z.string(),
      glob: z.string().default('*'),
    }).parse(await c.req.json());
    let path: string;
    try { path = sanitiseGuestPath(b.path, '/'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const expr = sedSubstExpr(b.find, b.replace);
    const r = await execInvmRetry(sbx.id, ['sh', '-c',
      `find ${shellq(path)} -type f -name ${shellq(b.glob)} -print0 2>/dev/null | xargs -0 -r sed -i -E ${shellq(expr)} 2>&1`,
    ], 60000);
    if (!r) return c.json({ ok: false, stdout: '', stderr: '', error: 'exec failed' }, 502);
    // `ok` is sed's verdict, not the transport's: xargs exits non-zero when any
    // sed run failed (a bad expression, an unwritable file), and those files
    // were left as they were. Answering ok:true there is silent data loss.
    if (!r.ok || r.exit_code !== 0) {
      const out = (r.stdout ?? '').trim();
      return c.json({
        ok: false, stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exit_code ?? null,
        error: r.ok ? `replace failed: ${out.slice(0, 500) || `exit ${r.exit_code}`}` : (r.error || 'replace timed out'),
        code: 'replace_failed',
      }, r.ok ? 422 : 504);
    }
    return c.json({ ok: true, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  })

  // GET /:id/files/watch?path=&interval_ms=&max_seconds=  — Server-Sent Events
  // stream of file change events under `path`. Polled (no inotify in the guest
  // by default): every interval_ms we exec `find -newer <ref>` against a stamp
  // file and emit one SSE message per modified path. E2B parity (watchDir).
  .get('/:id/files/watch', async (c) => {
    const sbx = await loadRunning(c, 'file_read');
    if (sbx instanceof Response) return sbx;
    let path: string;
    try { path = sanitiseGuestPath(c.req.query('path'), '/workspace'); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const intervalMs = Math.max(500, Math.min(parseInt(c.req.query('interval_ms') ?? '1000') || 1000, 10000));
    const maxSeconds = Math.max(5, Math.min(parseInt(c.req.query('max_seconds') ?? '300') || 300, 3600));
    const ref = `/tmp/.aec-watch-${Math.random().toString(36).slice(2, 10)}`;
    const watchAuth: AuthCtx = c.get('auth');
    // One slot of the per-sandbox long-held cap (sandboxHolds.ts) for the life
    // of the watch, released by sseUnderHold on every way it ends.
    const hold = await holdOr429(c, sbx.id, 'files_watch', watchAuth, maxSeconds * 1000 + SANDBOX_HOLD_STREAM_GRACE_MS);
    if (hold instanceof Response) return hold;
    const { streamSSE } = await import('hono/streaming');
    return streamSSE(c, sseUnderHold(hold, async (stream) => {
      // Touch the baseline timestamp file so subsequent -newer compares are
      // bounded to events that happen during this watch session. Use the
      // retry helper because watch is one of the first ops a fresh sandbox
      // sees and the invm-agent can be cold on the first call.
      let id = 0;
      const initialTouch = await execInvmRetry(sbx.id, ['touch', ref], 5000);
      if (!initialTouch || initialTouch.exit_code !== 0) {
        await stream.writeSSE({ event: 'error', data: `failed to init watch ref: ${initialTouch?.error ?? 'unknown'}` });
        return;
      }
      // Tell the client the baseline ref has been touched so it can safely
      // create files knowing they'll be newer than ref. Without this the
      // caller has to guess (a 2 s sleep races cold-sandbox exec latency:
      // initialTouch returns after the test file was already created, so
      // -newer skips it). E2B SDK + watch test in p1-wave3 both wait for
      // this event.
      await stream.writeSSE({ event: 'ready', id: String(++id), data: 'ok' });
      const deadline = Date.now() + maxSeconds * 1000;
      let aborted = false;
      stream.onAbort(() => { aborted = true; });
      while (!aborted && Date.now() < deadline) {
        // Opening the stream was one admission, not a lifetime pass: every poll
        // is a guest RPC and draws on the same file-read bucket as one GET
        // /files/list (a single watch polls at most 2/s against 50/s). Refused,
        // the stream says why and ends; the client reconnects when it wants.
        if (sbxFileReadFlood(sbx.id, watchAuth)) {
          await stream.writeSSE({ event: 'error', id: String(++id), data: 'file read rate limit exceeded for this sandbox; watch ended, reconnect to resume' }).catch(() => {});
          break;
        }
        // One poll (filesWatch.ts): the next watermark is taken before the
        // scan, so a write that lands while find runs is never lost.
        // CAUTION: do NOT add an idempotency retry around this exec — each
        // attempt also rolls the watermark forward; a retry would skip change
        // events that landed between attempts. Single try.
        const r = await execInvm(sbx.id, ['sh', '-c', watchPollScript(path, ref, `${ref}.next`)],
          Math.max(intervalMs, 5000)).catch(() => null);
        if (r?.stdout) {
          for (const line of r.stdout.split('\n')) {
            if (!line.trim()) continue;
            const [tsRaw, fileType = '', ...pathParts] = line.split('|');
            const ft = fileType.toLowerCase();
            const type = ft.includes('director') ? 'dir' : ft.includes('file') ? 'file' : ft.includes('link') ? 'link' : 'other';
            await stream.writeSSE({
              event: 'change',
              id: String(++id),
              data: JSON.stringify({ ts: parseInt(tsRaw, 10), type, path: pathParts.join('|') }),
            });
          }
        }
        await stream.writeSSE({ event: 'heartbeat', id: String(++id), data: 'ok' });
        await new Promise(res => setTimeout(res, intervalMs));
      }
      // Clean up the marker
      execInvm(sbx.id, ['rm', '-f', ref, `${ref}.next`], 2000).catch(() => {});
    }));
  })

  // GET /:id/metrics — per-sandbox stats (allocated resources + live usage).
  // Live CPU/RAM/disk come from the passive heartbeat sample (liveUtil), the
  // SAME source as /:id/usage, so the two endpoints never disagree — and no
  // per-call guest exec. E2B Sandbox.getMetrics()-ish shape.
  .get('/:id/metrics', async (c) => {
    const { sbx } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // Metrics poll = user action → reset the auto-stop timer so a dashboard
    // left open on the metrics panel doesn't auto-stop an ephemeral sandbox.
    if (sbx.state === 'running') bumpActivity(sbx.id);
    const live = liveUtil(sbx);
    return c.json({
      ts: new Date().toISOString(),
      state: sbx.state,
      cpu_count: sbx.cpu,
      // The guest's memory: a burst RAM sandbox has its burst_ram_mb (scheduler.ts guestRamMb).
      mem_total_mb: guestRamMb(sbx),
      disk_total_gb: sbx.diskGb,
      gpus: sbx.gpus,
      created_at: sbx.createdAt,
      started_at: sbx.startedAt,
      last_activity_at: (sbx as any).lastActivityAt,
      age_seconds: Math.round((Date.now() - new Date(sbx.createdAt).getTime()) / 1000),
      // null until the first heartbeat sample lands (~30s after start) or when stale.
      cpu_pct:      live?.cpu_pct ?? null,
      // mem_used_mb is HOST cgroup memory.current (page cache included), so
      // compare it against mem_limit_mb — its same-domain ceiling — not against
      // mem_total_mb, which is the guest's spec RAM. See liveUtil().
      mem_used_mb:  live?.mem_used_mb ?? null,
      mem_limit_mb: live?.mem_limit_mb ?? null,
      disk_used_mb: live?.disk_used_mb ?? null,
    });
  })

  // GET /:id/events — what happened to this sandbox (failed starts, retries,
  // memory not restored, disk pressure, ...), newest first. The customer view
  // of the operator timeline: same query (sandboxTimeline.ts), but only an
  // allowlist of kinds, each as a fixed type + message + numeric detail; host
  // ids, addresses and command errors never leave. ?limit= (default 50, max
  // 200) and ?before=<event id> page backwards; next_cursor is the id to pass.
  .get('/:id/events', async (c) => {
    const { sbx } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') ?? '50') || 50, 1), SANDBOX_EVENTS_MAX);
    const before = c.req.query('before') || undefined;
    const rows = await sandboxEventRows(sbx.id, { limit: limit + 1, before, kinds: PUBLIC_EVENT_KINDS });
    const page = rows.slice(0, limit);
    const events = page.map(publicSandboxEvent).filter((e): e is NonNullable<typeof e> => e !== null);
    return c.json({ events, next_cursor: rows.length > limit ? page[page.length - 1].id : null });
  })

  // GET /:id/usage — cumulative billed usage for THIS sandbox (cpu-hours,
  // ram-gb-hours, $ cost) over an optional window. Sourced from billing_events
  // (the 60s uptime sampler) so it costs one indexed aggregate, no guest RPC.
  // Also folds in the latest in-VM disk %, already persisted on metadata.vmDisk
  // by the heartbeat, so the caller gets storage pressure for free.
  // ── schedules ────────────────────────────────────────────────────────────
  // A cron schedule starts the sandbox if it is stopped, runs `cmd` as a managed
  // process and stops the sandbox again once it exits (stop_after, when the run
  // was what started it). UTC; minute resolution. docs/sandboxes.md#schedules.
  .post('/:id/schedules', async (c) => {
    if (!cfgBool(K.SANDBOX_SCHEDULES)) return schedulesOff(c);
    const { sbx, auth, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    let body: z.infer<typeof ScheduleBody>;
    try { body = ScheduleBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }
    let next: Date | null;
    try { next = nextCronRun(parseCron(body.cron), new Date()); }
    catch (e: any) {
      if (e instanceof CronError) return err(c, 400, 'invalid_cron', e.message);
      throw e;
    }
    if (!next) return err(c, 400, 'invalid_cron', `'${body.cron}' never matches a date`);
    const row = await createSchedule({
      orgId: sbx.orgId, sandboxId: id, cron: body.cron.trim(), cmd: body.cmd, timeoutS: body.timeout_s,
      stopAfter: body.stop_after, nextRunAt: next, createdBy: auth.apiKeyId ?? auth.userId ?? null,
    });
    if (!row) return err(c, 409, 'too_many_schedules', `a sandbox has at most ${SCHEDULES_PER_SANDBOX} schedules`);
    await audit(auth, 'sandbox.schedule.create', id, c, { schedule_id: row.id, cron: row.cron });
    return c.json(publicSchedule(row), 201);
  })
  .get('/:id/schedules', async (c) => {
    if (!cfgBool(K.SANDBOX_SCHEDULES)) return schedulesOff(c);
    const { sbx, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    return c.json({ schedules: (await listSchedules(id)).map(publicSchedule) });
  })
  .delete('/:id/schedules/:scheduleId', async (c) => {
    if (!cfgBool(K.SANDBOX_SCHEDULES)) return schedulesOff(c);
    const { sbx, auth, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const scheduleId = c.req.param('scheduleId');
    if (!(await deleteSchedule(id, scheduleId))) return err(c, 404, 'schedule_not_found', 'schedule not found');
    await audit(auth, 'sandbox.schedule.delete', id, c, { schedule_id: scheduleId });
    return c.json({ id: scheduleId, deleted: true });
  })

  // ── delegated keys ───────────────────────────────────────────────────────
  // A key confined to this sandbox (scope sandbox:<id>). A caller whose own key
  // is confined to a sandbox mints only for that sandbox's direct children, so a
  // tree of agents hands each level its own, narrower key (sandboxKeys.ts).
  // docs/api-keys.md#hand-a-child-sandbox-its-own-key.
  .post('/:id/keys', async (c) => {
    { const no = refuseOAuth(c, 'minting an API key'); if (no) return no; }
    const { sbx, auth, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (auth.impersonatedBy) return err(c, 403, 'impersonated_session', 'an impersonation session cannot mint API keys');
    let body: z.infer<typeof SandboxKeyBody>;
    try { body = SandboxKeyBody.parse(await c.req.json().catch(() => ({}))); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.issues?.[0]?.message ?? 'invalid body'); }
    const r = await mintSandboxKey(auth, { id, orgId: sbx.orgId },
      { name: body.name, expiresAt: body.expires_at ? new Date(body.expires_at) : undefined });
    if (!r.ok) return c.json({ error: r.error, code: r.code, ...(r.extra ?? {}) }, r.status);
    await writeAudit(c, 'apikey.created', {
      resourceType: 'apikey', resourceId: r.key.id, sync: true, orgId: sbx.orgId,
      metadata: { name: r.key.name, scopes: r.key.scopes, sandbox_id: id, parent_key_id: r.key.parent_key_id, expiresAt: r.key.expires_at },
    });
    return c.json(r.key, 201);
  })
  .get('/:id/keys', async (c) => {
    const { sbx, id } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    return c.json({ keys: await listSandboxKeys(sbx.orgId, id) });
  })
  .delete('/:id/keys/:keyId', async (c) => {
    { const no = refuseOAuth(c, 'revoking an API key'); if (no) return no; }
    const { sbx, id } = await loadSbxLite(c);
    if (!sbx) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const keyId = c.req.param('keyId');
    if (!(await revokeSandboxKey(sbx.orgId, id, keyId))) return err(c, 404, 'api_key_not_found', 'api key not found');
    await writeAudit(c, 'apikey.revoked', { resourceType: 'apikey', resourceId: keyId, sync: true, orgId: sbx.orgId,
      metadata: { sandbox_id: id } });
    return c.json({ id: keyId, revoked: true });
  })

  .get('/:id/usage', async (c) => {
    const id = c.req.param('id');
    const { sbx, auth } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const since = c.req.query('since_ms') ? parseInt(c.req.query('since_ms')!) : undefined;
    const usage = await getSandboxUsage(auth.orgId, id, since);
    const live = liveUtil(sbx);   // gated: null unless running + sample fresh
    // uptime is recoverable from vCPU-seconds ÷ the row's vCPU count.
    const uptimeSeconds = sbx.cpu > 0 ? Math.round(usage.cpu_seconds / sbx.cpu) : 0;
    return c.json({
      sandbox_id: id,
      state: sbx.state,
      cpu: sbx.cpu, ram_mb: sbx.ramMb, disk_gb: sbx.diskGb, gpus: sbx.gpus,
      gpu_model: sbx.gpuModel ? gpuTypeOf(sbx.gpuModel) : null,
      created_at: sbx.createdAt,
      uptime_seconds: uptimeSeconds,
      uptime_hours: +(uptimeSeconds / 3600).toFixed(3),
      ...usage,
      disk_used_pct: live?.disk_used_pct ?? null,
      disk_avail_bytes: live?.disk_avail_bytes ?? null,
      // Live actual utilisation (host cgroup, ≤30s old). null when not running
      // or the sample is stale — never last-known-as-current.
      live: live ? {
        cpu_pct: live.cpu_pct,
        mem_used_bytes: live.mem_used_bytes,
        mem_used_mb: live.mem_used_mb,
        // Same-domain ceiling for the two mem_used_* fields above, which
        // otherwise ship here with no denominator at all.
        mem_limit_mb: live.mem_limit_mb,
        at: live.at,
      } : null,
    });
  })

  .post('/:id/files/mkdir', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const path = c.req.query('path');
    if (!path) return c.json({ error: 'path required' }, 400);
    if (path.includes('\0')) return c.json({ error: 'path contains NUL byte' }, 400);
    if (path.split('/').includes('..')) return c.json({ error: 'path contains .. segment' }, 400);
    const mode = parseInt(c.req.query('mode') ?? '0755', 8);
    let r: Awaited<ReturnType<typeof mkdir>>;
    try { r = await mkdir(sbx.id, path, mode); } catch (e) {
      const retry = fileOpRetryable(c, 'mkdir', path, e);
      if (retry) return retry;
      throw e;
    }
    if (!r.ok) {
      const mapped = guestFileErrorResponse('mkdir', path, r.error);
      return mapped ? fileErrorAnswer(c, mapped) : c.json({ error: r.error }, 500);
    }
    return c.json({ ok: true });
  })

  // ── SSH key management ──
  .post('/:id/ssh-keys', async (c) => {
    const sbx = await loadRunning(c);
    if (sbx instanceof Response) return sbx;
    const body = await c.req.json().catch(() => null) as { keys?: string[] } | null;
    if (!body?.keys || !Array.isArray(body.keys) || body.keys.length === 0) return c.json({ error: 'keys[] required' }, 400);
    const refused = sshKeysRefusal(body.keys);
    if (refused) return c.json({ error: refused }, 400);
    const keys = body.keys.join('\n') + '\n';
    try {
      await writeFile(sbx.id, '/root/.ssh/authorized_keys', new TextEncoder().encode(keys), 0o600);
      // An authorized_keys write grants shell into a customer box — a grant, not
      // a file op, so it audits despite living on the data-plane path. Key
      // fingerprints only: the log records WHICH key was trusted, not the key.
      await writeAudit(c, 'sandbox.ssh_keys_set', {
        resourceType: 'sandbox', resourceId: sbx.id,
        metadata: {
          count: body.keys.length,
          fingerprints: body.keys.map((k) =>
            createHash('sha256').update((k.trim().split(/\s+/)[1] ?? k).trim()).digest('base64').slice(0, 43)),
        },
      });
      return c.json({ ok: true, count: body.keys.length });
    } catch (e: any) { return c.json({ error: e.message }, 500); }
  })

  // ── archive / unarchive (cheap-tier storage for stopped sandboxes) ──
  .post('/:id/archive', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx.state !== 'stopped') return c.json({ error: 'sandbox must be stopped to archive', state: sbx.state }, 409);
    const commandId = sbx.hostId && await claimAndEnqueueSandboxArchive(db, {
      sandboxId: id, hostId: sbx.hostId, extraWhere: sqlExpr`NOT ${memoryForkPending(id)}`,
    });
    if (!commandId) {
      if (await memoryForkHolds(id)) return memoryForkBusy(c);
      return c.json({ error: 'archive already in progress or placement changed', code: 'in_progress' }, 409);
    }
    invalidateSbx(id);
    await audit(auth, 'sandbox.archive', id, c);
    // A root-volume sandbox keeps nothing on its host: archived at once.
    if (commandId === ROOT_VOLUME_ARCHIVED) return c.json({ id, state: 'archived' });
    return c.json({ id, state: 'archiving' });
  })
  // Note: unarchive is implicit on POST /:id/start when state=archived (below).

  // ── continuous backup of *running* sandboxes ──
  // Unlike archive (which freezes a stopped sandbox to cold storage), backup
  // runs while the sandbox keeps serving requests. CH pause window is tens
  // of ms; the heavy work — tar + S3 upload — happens after the resume.
  // Triggered manually here, and also automatically by the backup cron in
  // src/reconciler.ts every 60 s for sandboxes whose lastBackupAt is older
  // than backupIntervalMin.
  .post('/:id/backup', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx.state !== 'running') return c.json({ error: 'sandbox must be running to back up', state: sbx.state }, 409);
    {
      // A root-volume sandbox has no rootfs backup: its root disk is a volume
      // that commits continuously. A backup request is an explicit commit.
      const rm = await (await import('../vol/rootVolume')).sandboxRootMount(id);
      if (rm) {
        if (rm.state !== 'mounted' || !sbx.hostId) return c.json({ error: 'the root disk is not attached yet', code: 'sandbox_not_running', state: sbx.state }, 409);
        const cmdId = await enqueueHostCommand({ hostId: sbx.hostId, sandboxId: id, op: 'volume.commit', payload: { sandboxId: id, mountId: rm.id, reason: 'api' } });
        wakeHost(sbx.hostId);
        await audit(auth, 'sandbox.backup', id, c);
        return c.json({ id, backup_state: 'pending', root_volume: true, command_id: cmdId });
      }
    }
    // Prepaid-credit gate, as fork and clone have: a rootfs backup tars the
    // disk and uploads a new object to S3. Placed AFTER the root-volume branch
    // on purpose. That branch only commits early a disk that commits
    // continuously anyway, so it adds no stored bytes the box was not about to
    // add, and commits from running sandboxes are the volume write the volume
    // gate deliberately leaves open (api/volumes.ts volumeSpendGate). Gated on
    // the sandbox's org; admin exempt, like fork.
    const backupGate = auth.role !== 'admin' && await creditGateBlockReason(sbx.orgId);
    if (backupGate === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (backupGate === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (backupGate === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to back up sandboxes', code: 'insufficient_credits' }, 402);
    }
    // A cooldown on MANUAL rootfs backups: burst 3, then one per 10 minutes per
    // sandbox. The only other check is "no backup command live", so a caller
    // could start the next one the moment the last finished, and a loop over a
    // few sandboxes on one host kept that host's archive slots (4) busy with its
    // tar+uploads. The reconciler's interval backups do not come through here.
    // A request that then queues nothing (in flight, stopped) gets its token
    // back. Admins exempt, as on the snapshot bucket.
    const backupBucket = `backup:${id}`;
    if (auth.role !== 'admin') {
      const r = rateCheck(backupBucket, BACKUP_RATE_PER_S, BACKUP_BURST);
      if (!r.ok) {
        await brakeShed('ratelimit');
        return c.json({
          error: 'backup rate limit exceeded for this sandbox; the reconciler still backs it up on its interval',
          code: 'rate_limited', bucket: 'backup',
          limit_per_s: BACKUP_RATE_PER_S, burst: BACKUP_BURST, retry_after_seconds: r.retryAfterS,
        }, 429, { 'Retry-After': String(spreadRetryAfterSeconds(r.retryAfterS)) });
      }
    }
    // Atomic claim — the previous "read-then-write" was a race: two clients
    // POSTing /backup at the same time could both see backupState=null on
    // their read, both write 'pending', and both queue a hostCommand. The
    // RETURNING clause tells us whether THIS request was the one that won
    // the claim; if rows is empty, someone beat us to it.
    //
    // "Already in flight" is LIVE_BACKUP_CMDS, not backup_state. A row whose
    // completion callback was lost keeps backup_state='pending' for ever, and
    // this endpoint used to answer 409 "backup already in flight" to every
    // subsequent request — so the operator's manual escape hatch was wedged shut
    // by exactly the bug they were trying to work around. Measured on prod
    // 2026-08-13: 12 running sandboxes in that state, worst 4.81 days without a
    // backup. See LIVE_BACKUP_CMDS (hostCommandPolicy.ts).
    //
    // ONE TRANSACTION, deliberately. The reconciler's claim reads the same
    // liveness test, so 'pending' must never be observable without the command
    // that justifies it: committing the flag first and enqueuing after leaves a
    // window in which the reconciler sees a claimed-but-command-less row, treats
    // it as wedged (correctly, by its own rule) and queues a second backup of
    // the same sandbox. enqueueHostCommand stays silent inside a tx, so the
    // wake fires below, after COMMIT. (The reconciler's own claim→enqueue gap is
    // a few ms inside a leader singleton and costs at worst a duplicate backup
    // command, never a wedge — see the note there.)
    let cmdId: string | null = null;
    let notRunning = false;
    await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) {
          notRunning = true;
          return;
        }
        const claim = await tx.execute(sqlExpr`
          UPDATE ${sandboxes}
             SET backup_state = 'pending'
           WHERE id = ${id}
             AND state = 'running'
             AND NOT EXISTS (SELECT 1 FROM (${LIVE_BACKUP_CMDS}) live WHERE live.sandbox_id = ${id})
           RETURNING id
        `);
        if ((claim as any[]).length === 0) return;
        cmdId = await enqueueHostCommand({
          hostId: locked.hostId, sandboxId: id, op: 'sandbox.backup',
          payload: { sandboxId: id },
        }, tx);
    });
    if ((notRunning || !cmdId) && auth.role !== 'admin') rateRefund(backupBucket, BACKUP_BURST);
    if (notRunning) return c.json({ error: 'sandbox is no longer running', code: 'sandbox_not_running' }, 409);
    if (!cmdId) {
      return c.json({ error: 'backup already in flight', backup_state: (sbx as any).backupState ?? 'pending' }, 409);
    }
    wakeHost(sbx.hostId!);
    await audit(auth, 'sandbox.backup', id, c);
    return c.json({ id, backup_state: 'pending' });
  })

  // POST /:id/restore-from-backup — re-spawn the sandbox on a fresh host
  // from its latest backup. The control plane re-picks a host via the
  // scheduler (the original host_id is preserved as prev_host_id for the
  // panel and for unwind). Useful when the original host was lost or drained.
  //
  // Since 2026-08-12 it also reaches a row the SYSTEM tombstoned while a
  // completed backup existed — see isRecoverableTombstone(). Nothing else in
  // the API un-deletes a sandbox, and a user's own delete is NOT reachable here.
  .post('/:id/restore-from-backup', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    // AUTHORIZATION IS UNCHANGED. loadSbx applies orgScope(), so `sbx` is
    // already null for another tenant's row — tombstoned or not — and the 404
    // below fires on exactly the rows it fired on before. What is relaxed is
    // only "deleted ⇒ 404", and only for a row this org owns that the system
    // destroyed on top of a completed backup.
    const undelete = isRecoverableTombstone(sbx);
    if (!sbx || (sbx.deletedAt && !undelete)) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx && await (await import('../vol/rootVolume')).isRootSandbox(sbx.id)) {
      return err(c, 409, 'root_volume', 'restore-from-backup is not available for a sandbox whose root disk is a volume: start it instead; it boots the last saved state of its root disk on any host');
    }
    if (sbx && await (await import('../vol/rootVolume')).liveExclusiveMount(sbx.id)) {
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('restore-from-backup', 'a backup holds the volume as it was then; delete the sandbox and create a new one on the volume');
      return err(c, e.status, e.code, e.message, e.extra);
    }
    if (sbx.gpus) {
      const noAccess = await gpuAccessRefusal(sbx);
      if (noAccess) return c.json(noAccess, 403);
    }
    // Answered before a host is booked for it; the claim below decides a race.
    const [now] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    if (now?.state === 'restoring') return err(c, 409, 'restore_in_progress', RESTORE_IN_PROGRESS);
    // Prepaid-credit gate — restoring from backup boots new billable compute
    // (sixth spawn path; audit found it ungated). Same shape as /start/resume:
    // gate on the SANDBOX's org, no caller-role exemption.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = await creditGateBlockReason(sbx.orgId);
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to restore sandboxes', code: 'insufficient_credits' }, 402);
    }
    // Before a host is booked for it; the claim below counts again under the lock.
    const noGpuRoom = await orgGpuViolation(db, sbx.orgId, sbx.gpus ?? 0, id);
    if (noGpuRoom) return c.json(poolExceededBody(noGpuRoom), 429);
    const bkKey = (sbx as any).backupS3Key as string | null;
    if (!bkKey) return c.json({ error: 'no backup on this sandbox', backup_state: (sbx as any).backupState }, 409);
    // PROOF BEFORE RESURRECTION — and only on the un-delete path.
    //
    // backup_s3_key is a CLAIM the row makes about
    // an object it does not own the lifetime of: reapS3Keys (reconciler.ts)
    // deletes the object 30 days after deleted_at while the columns stay set
    // forever. Un-tombstoning on the strength of that claim alone would take a
    // row that is honestly dead, mark it alive, boot it 'restoring' at a host,
    // and only discover the 4.87 GB is gone three failed host attempts later —
    // at which point reconcileRestoringFailures re-tombstones it, and the
    // operator has learned nothing except that it "failed to restore".
    //
    // So the object is verified while the row is still a tombstone. A live
    // row's restore is deliberately NOT gated on this: it stays live either
    // way, the host-agent's own fetch is the existing (and adequate) failure
    // report, and making every restore depend on a CP→S3 round trip is a
    // behaviour change this incident does not ask for.
    if (undelete) {
      const proof = await proveBackupObject((sbx as any).backupS3Bucket ?? null, bkKey);
      // 410, not 404: the row is real and this org owns it — the BYTES are
      // gone, permanently, and no retry will change that. Said plainly so the
      // answer is "your backup was purged", never "restore failed".
      if (proof === 'missing') {
        return c.json({
          error: 'the backup object this sandbox points at no longer exists in S3 — it cannot be restored',
          code: 'backup_object_missing', s3_key: bkKey,
        }, 410);
      }
      // Could not ask (no S3 credentials, or S3 answered something other than
      // "absent"). Fail CLOSED and retryable: the row stays a tombstone, which
      // keeps it recoverable, rather than being resurrected on an unverified claim.
      if (proof === 'unverifiable') {
        return c.json({
          error: 'could not verify the backup object in S3 — refusing to un-delete this sandbox without proof it exists',
          code: 'backup_unverifiable', s3_key: bkKey,
        }, 503);
      }
    }

    // Re-pick a host. Pure scheduler call — we don't carry preference for
    // the original host because that's exactly the host we're trying to
    // route around. Snapshot-compatibility family is pinned: the backup
    // we're about to restore was a CH snapshot taken on the source CPU
    // and CH /restore enforces a bitwise-subset CPUID check.
    const [origHost] = await db.select({ family: hosts.family })
      .from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
    const family = origHost?.family || null;
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(id);
    const volNeeds = await sandboxMountPlacement(id);
    // The template first: its guest kernel bounds the hosts this can go to.
    const [tpl] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    if (!tpl) return c.json({ error: 'template missing' }, 500);
    // Stay in the sandbox's region: the backup lives in the region-local S3 CAS
    // bucket, so a cross-region host could never fetch it (silent foreign-bucket
    // 404). Single-region → sbx.region is a local DC → scheduler unaffected.
    const sched = await schedule({
      // The guest's RAM, booted at it below (scheduler.ts guestRamMb).
      cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
      gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, region: normalizeToPublicRegion(sbx.region) ?? undefined,
      // Re-place onto a host that can RUN this backend, not merely fit it.
      runtime: sbx.runtime,
      family, minSecretPolicyV, ...volNeeds,
      // Stay in the sandbox's host pool (src/hostPools.ts).
      ...poolPlacementOf(sbx),
      // The backup's rootfs carries the template's guest-kernel modules.
      guestKernel: tpl.guestKernel,
    });
    if (!sched) {
      return minSecretPolicyV
        ? c.json(SECRETS_UNSUPPORTED_BODY, 503)
        : c.json({ error: 'no capacity' }, 503);
    }

    // The OLD VM on the previous host keeps running until h2's next heartbeat
    // (≤5s) sees the row's host_id has changed and reaps via reapStaleVM.
    // In that window, /exec/files would otherwise route to the OLD internalIp
    // — caller writes data to the about-to-die VM that the new VM never sees.
    // Clear internalIp here so callers get 409 'sandbox not running' until
    // the new host-agent posts a fresh ip.
    // schedule() handed us a cid, but the probe→write gap means a concurrent
    // same-host placement can grab it first; re-roll on collision so this is a
    // transparent retry instead of a 500.
    //
    // deleted_at is cleared HERE and nowhere else: in the same single statement
    // that places the row and moves it to 'restoring', after the object was
    // proven present. Every earlier exit above (404, credit gate, no backup,
    // object missing, unverifiable, no capacity, template missing) returns with
    // the row still a tombstone — so a failed recovery leaves the sandbox
    // exactly as recoverable as it was, instead of half-resurrected.
    try {
      await writeWithVsockCid(sched.hostId, (cid) => db.transaction(async (tx) => {
        if (sbx.gpus) await lockOrgGpus(tx, sbx.orgId);
        const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        const lockedUndelete = isRecoverableTombstone(locked);
        if (!locked || locked.orgId !== sbx.orgId || (locked.deletedAt && !lockedUndelete) || lockedUndelete !== undelete) {
          throw new AdmissionConflictError('restore_state_changed', 'sandbox restore eligibility changed while the request was being admitted; retry');
        }
        // The row is the claim: the first restore holds it as 'restoring', placed on its host, and any other that
        // was admitted beside it would queue a second command and book a second host.
        if (locked.state === 'restoring') throw new AdmissionConflictError('restore_in_progress', RESTORE_IN_PROGRESS);
        if (locked.hostId !== sbx.hostId) {
          throw new AdmissionConflictError('restore_state_changed', 'the sandbox moved to another host while restore was being admitted; retry');
        }
        if ((locked as any).backupS3Key !== bkKey) {
          throw new AdmissionConflictError('restore_state_changed', 'the sandbox backup changed while restore was being admitted; retry');
        }
        const over = await orgGpuViolation(tx, locked.orgId, locked.gpus ?? 0, id);
        if (over) throw new PoolRefusedError(over);

        await tx.update(sandboxes).set({
          prevHostId: locked.hostId ?? null,
          hostId: sched.hostId,
          vsockCid: cid,
          internalIp: null,
          state: 'restoring',
          errorMessage: null,
          // The last restore's failed hosts and retry window are not this one's (reconcileRestoringFailures).
          metadata: sqlExpr`COALESCE(metadata, '{}'::jsonb) - 'restoreFailedHosts' - 'restoreFailedSince'`,
          ...(undelete ? { deletedAt: null } : {}),
        }).where(eq(sandboxes.id, id));

        // Re-open billing in the same transaction as resurrection. There is
        // never a committed live sandbox without a live billing watermark.
        if (undelete) {
          // ONE snapshot for this undelete, used for both the open_ver bump
          // and the segment close below.
          const accWrite = billingSinks().accumulators;
          const accSet = accWrite ? sqlExpr`, open_ver = open_ver + 1` : sqlExpr``;
          await tx.execute(sqlExpr`
            UPDATE sandbox_billing_watermark
               SET finalized_at = NULL, billed_through = now(),
                   storage_billed_through = now(), updated_at = now()${accSet}
             WHERE sandbox_id = ${id} AND finalized_at IS NOT NULL
          `);
          // Defence in depth, not the primary fence: a terminal flush normally
          // leaves nothing open, so this is for whatever left a segment open
          // anyway (a crash between the flush and the tombstone, a bug). The
          // open_ver bump above already fences any in-flight settlement that
          // read the old anchors; closing here stops a stray segment from
          // being extended by the FIRST settlement after resurrection, whose
          // base is the new anchor and has nothing to do with wherever that
          // segment's own started_at was.
          if (accWrite) {
            await closeOpenSegments(tx, 'reanchor', { sandboxIds: [id] });
          }
        }
        await enqueueHostCommand({
          hostId: sched.hostId, sandboxId: id, op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: id,
            s3Key: bkKey,
            vsockCid: cid,
            cpu: locked.cpu,
            ramMb: guestRamMb(locked),
            gpus: locked.gpus ?? 0,
            kernelPath: (tpl as any).kernelPath,
          },
        }, tx);
      }));
      invalidateSbx(id);   // the 2026-07-30 case — see invalidateSbx()
    } catch (e: any) {
      await releaseCapacity(sched.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
      if (e instanceof AdmissionConflictError) {
        return c.json({ error: e.message, code: e.code }, 409);
      }
      if (e instanceof PoolRefusedError) return c.json(poolExceededBody(e.refusal), 429);
      // Clearing deleted_at re-enters the partial unique index
      // sandboxes_org_name_uniq (org_id, name) WHERE deleted_at IS NULL — the
      // dead sandbox's name was FREED by its tombstone, so the org may have
      // since given it to a live box. Un-deleting then raises 23505, and
      // without this it would surface as a 500 on a recovery request. The
      // UPDATE is one statement, so it rolls back whole: the row stays a
      // tombstone and stays recoverable once the live holder is renamed.
      if (isUniqueViolation(e) && !!pgConstraintName(e)?.includes('org_name')) {
        return c.json({
          error: `name '${sbx.name}' is in use by a live sandbox — rename it, then retry the restore`,
          code: 'name_taken', name: sbx.name,
        }, 409);
      }
      throw e;
    }

    wakeHost(sched.hostId);
    await audit(auth, 'sandbox.restore_from_backup', id, c);
    // A cleared tombstone gets its OWN audit row. The restore_from_backup row
    // above is written on every call and cannot answer "which of these brought
    // a dead sandbox back"; the sandbox_deletions trigger records the re-delete
    // edge but nothing records the un-delete. This is the row an incident
    // reconstruction looks for.
    if (undelete) await audit(auth, 'sandbox.undelete', id, c);
    return c.json({ id, state: 'restoring', host_id: sched.hostId, prev_host_id: sbx.hostId,
                    ...(undelete ? { undeleted: true } : {}) });
  })

  // Boot a stopped cell again from the runner template a new cell would get,
  // keeping its id, its preview URLs and its Worker. A cell's disk is a cache,
  // so this is how a celld fix reaches a cell that already exists
  // (cellRecreate.ts).
  .post('/:id/recreate', async (c) => {
    const auth = c.get('auth');
    const waitSince = Date.now(); // maybeWait: our own write starts here
    const { sbx } = await loadSbxWithEnv(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // It boots the org's current runner with the Worker's identity: Worker
    // access, as a create of a cell is (scopes.ts workerAccessAllowed).
    if (storageIsHostManaged(sbx.runtime ?? '') && !workerAccessAllowed(auth)) {
      return c.json(workerScopeRefusal(auth, 'recreating a cell'), 403);
    }
    // It boots a cell, so it answers to the switch that lets an org run cells at
    // all, exactly as create does: an org switched off keeps what is running and
    // boots nothing new.
    if (storageIsHostManaged(sbx.runtime ?? '') && !cellRuntimeEnabled(sbx.orgId)) {
      return c.json({ error: `runtime '${sbx.runtime}' is not enabled in this environment`, code: 'runtime_not_enabled' }, 501);
    }
    // It boots billable compute: the same gate as /start and restore-from-backup,
    // on the sandbox's org.
    const gateReason = await creditGateBlockReason(sbx.orgId);
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to recreate sandboxes', code: 'insufficient_credits' }, 402);
    }
    // It boots a stopped cell, so the cell joins the org's running pool exactly
    // as a /start does (orgPool.ts, every allocating path). A stopped cell holds
    // none of it: without this, create -> stop -> recreate grew an org past any
    // limit. Asked only of a cell recreateCell would boot, so a microVM or a
    // running cell still gets its own, more specific refusal.
    if (storageIsHostManaged(sbx.runtime ?? '') && CELL_RECREATABLE_STATES.has(sbx.state)) {
      const pv = await poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.id);
      if (pv) return c.json(poolExceededBody(pv), 429);
    }
    const out = await recreateCell(sbx as CellRecreateSource);
    if (!out.ok) return c.json(out.body, out.status);
    invalidateSbx(sbx.id);
    wakeHost(out.hostId);
    await audit(auth, 'sandbox.recreate', sbx.id, c, {
      template_id: out.templateId, previous_template_id: out.previousTemplateId, host_id: out.hostId,
    });
    const finalState = await maybeWait(c, sbx.id, 'provisioning', undefined, { since: waitSince });
    return waitedLifecycleResponse(c, {
      id: sbx.id, state: finalState, host_id: out.hostId,
      template: out.templateName, template_id: out.templateId, previous_template_id: out.previousTemplateId,
    }, ['provisioning', ...START_JOINABLE_STATES]);
  })

  // ── migration (cross-host) ──
  .post('/:id/migrate', async (c) => {
    const auth = c.get('auth');
    // Admin-only (FMEA G6, 2026-06-14): migration targets a specific host_id —
    // a fleet/operator primitive, not a tenant action. Letting an org key pick
    // an arbitrary target host is an authz hole + leaks fleet topology via the
    // compat-refusal message. Tenants get seamless host moves via admin drain.
    if (auth?.role !== 'admin') return c.json({ error: 'forbidden — migration is an operator (admin) action' }, 403);
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as { target_host_id?: string; keep_stopped?: boolean } | null;
    if (!body?.target_host_id) return c.json({ error: 'target_host_id required' }, 400);
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const noGpu = gpuUnsupported(sbx, 'A migration', 'Stop and archive it: an archived sandbox starts on any host with a free GPU.');
    if (noGpu) return c.json(noGpu, 409);
    if (sbx && await (await import('../vol/rootVolume')).isRootSandbox(sbx.id)) {
      return err(c, 409, 'root_volume', 'migrate is not available for a sandbox whose root disk is a volume: stop it and start it with ?host=<target>; a start boots its root disk on any host');
    }
    if (sbx && await (await import('../vol/rootVolume')).liveExclusiveMount(sbx.id)) {
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('migrate', 'the old host would keep a writer of the volume while the new one starts; stop the sandbox first, and its start re-places it when its host cannot take it');
      return err(c, e.status, e.code, e.message, e.extra);
    }
    try {
      const r = await migrateSandbox(id, { targetHostId: body.target_host_id, keepStopped: body.keep_stopped });
      await audit(auth, 'sandbox.migrate', id, c);
      return c.json(r);
    } catch (e: any) {
      await audit(auth, 'sandbox.migrate.failed', id, c).catch(() => {});
      return c.json({ error: e.message }, 409);
    }
  })

  // POST /:id/move moved a sandbox onto a host's shared copy of its block
  // volumes. Block mounts are always private now, so there is nothing to move
  // onto; a caller that still sends it gets a 410 that says so, not a route miss.
  .post('/:id/move', (c) => err(c, 410, 'gone',
    'POST /v1/sandboxes/:id/move is retired: Disk mounts are always private, so there is no shared copy to move onto.'))

  // ── stop / start lifecycle (identity preserved) ──
  .post('/:id/stop', async (c) => {
    const auth = c.get('auth');
    const waitSince = Date.now(); // maybeWait: our own write starts here
    const id = c.req.param('id');
    // Lite: stop reads state, deletedAt, hostId and metadata.pool. The full
    // row carries env_vars (Kortix sandboxes: ~175 KB of billed PlanetScale
    // egress per stop, prod 2026-11-05).
    const { sbx } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const memory = await stopMemoryOption(c, sbx.gpus ? 'discard' : 'keep');
    if (!memory) return err(c, 400, 'invalid_memory', 'memory must be "keep" or "discard"');
    const noGpu = memory === 'keep' && gpuUnsupported(sbx, 'A stop that keeps memory', 'Stop it without "memory": its disk is kept and its next start boots from it.');
    if (noGpu) return c.json(noGpu, 409);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
    if ((sbx.metadata as any)?.pool) return c.json({ error: 'cannot stop pool VM' }, 409);

    // Claim + command are one database fact.  Keeping only the UPDATE atomic
    // left a committed `stopping` row with the previous terminal lifecycle
    // command still latest until the INSERT below landed.  The reconciler can
    // select exactly that transient shape, ping the still-live guest, and queue
    // a second stop.  In production that duplicate waited behind the first
    // stop's S3 upload, then its late failure changed an already-stopped row
    // back to running.  A statement snapshot must now see either running with
    // no new command, or stopping with its pending stop command -- never half.
    // An org granted a hot pause that also opted its /stop in (hotPauseStop, hotPause.ts) pauses in place here
    // as on /pause: its client's stop() is its pause. Only a client's own request (server.ts marks each one it
    // receives): every stop the control plane sends itself through this route in process (a live memory fork's
    // stop, a schedule's stop, an agent worker's stop, a compat route's) builds its own request, carries no mark
    // and stops in full. 0 for every other org and for a discard.
    const hotPauseS = memory === 'keep' && c.get('clientRequest') === true ? hotPauseStopSecondsFor(sbx.orgId) : 0;
    const stopCommandId = await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: sbx.hostId!, hints: { discardMemory: memory === 'discard', hotPauseS } });
    if (!stopCommandId) return c.json({ error: 'stop already in progress', code: 'in_progress' }, 409);
    invalidateSbx(id); // transaction committed before cache invalidation and host wake
    // Its report may commit in two round trips (hosts.complete_pipelined_stop, stopCompletionHint.ts).
    if (completePipelinedStopEnabled(sbx.orgId)) noteStopCommand(stopCommandId, id, sbx.orgId);
    await audit(auth, 'sandbox.stop', id, c);
    // ?wait_for_state=stopped holds the response until the host confirms
    // (same long-poll create has had; /stop and /start were the odd ones out
    // and every client ended up hand-rolling the poll).
    const seen: WaitSeen = {};
    const finalState = await maybeWait(c, id, 'stopping', undefined, { since: waitSince, seen });
    // A hot pause answers as /pause's does: nothing saved yet, the memory in the paused VM until hot_pause_until.
    const hot = hotPauseS > 0 && finalState === 'stopped' ? await hotPauseUntilOf(id) : null;
    return waitedLifecycleResponse(c, { id, state: finalState, ...(await stopMemoryFields(id, finalState, stopCommandId, seen)),
      ...(hot ? { memory_saved: null, memory_in_place: true, hot_pause_until: hot } : {}) }, ['stopping']);
  })
  // A restart that works when the guest does not answer (boxRestart.ts): the
  // disk is saved from the host (crash-consistent when the guest hung), the VM
  // killed and started again — on another host with `move`. Answers at once
  // with the record; GET /:id `.restart` follows it to done/failed, with what
  // happened to the data.
  .post('/:id/restart', async (c) => {
    const auth = c.get('auth');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if ((sbx.metadata as any)?.pool) return c.json({ error: 'cannot restart pool VM' }, 409);
    const body = await c.req.json().catch(() => ({})) as { move?: unknown };
    const move = body?.move === true || c.req.query('move') === '1';
    // Before the stop: a box that could not start again must not be stopped.
    const noAccess = await gpuAccessRefusal(sbx);
    if (noAccess) return c.json(noAccess, 403);
    const over = await orgGpuViolation(db, sbx.orgId, sbx.gpus ?? 0, sbx.id);
    if (over) return c.json(poolExceededBody(over), 429);
    try {
      const restart = await requestRestart(
        { id: sbx.id, state: sbx.state, hostId: sbx.hostId, metadata: sbx.metadata, startedAt: (sbx as any).startedAt ?? null },
        { reason: 'user', move },
      );
      invalidateSbx(sbx.id);
      await audit(auth, 'sandbox.restart', sbx.id, c);
      const [now] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sbx.id)).limit(1);
      return c.json({ id: sbx.id, state: now?.state ?? sbx.state, restart }, 202);
    } catch (e) {
      if (e instanceof RestartRefused) return c.json({ error: e.message, code: e.code, state: sbx.state }, e.status);
      throw e;
    }
  })
  .post('/:id/start', startClaimGuard(startRouteHandler = async (c) => {
    const auth = c.get('auth');
    const waitSince = Date.now(); // maybeWait: our own write starts here
    // A POST /:id/resume this handler serves (flags.resume_via_start): see servedAsResume.
    let asResume = servedAsResume.has(c);
    // One [start-timing] line per start that reaches its enqueue; see createPhaseClock.ts.
    // POST /start answered p50 ~500 ms at the CP on prod 2026-10-31 for resumes the host
    // finished in ~130-230 ms: ~240-310 ms passed before the host command was inserted
    // and ~110 ms after it finished. This says where.
    const timing = createPhaseClock();
    const middlewareMs = Math.round(performance.now() - ((c as any).get('reqStart') ?? performance.now()));
    const id = c.req.param('id');
    // The credit gate depends only on the payer org, and a caller scoped to its own
    // org can only load its own rows (sandboxRowById), so the payer is the caller.
    // Its one round trip goes out beside the row read instead of after it, as
    // create's does; the answer is still read at the gate, in its place in the
    // order. A cross-org caller, or a stale answer, asks again there.
    const opening = !isCrossOrgActor(auth)
      ? await consumeSandboxStartOpening(c.req.raw, auth.orgId, id) : undefined;
    const creditGateAsked = opening?.creditAsked ?? performance.now();
    // A missing/stale/mismatched wave falls back to the original parallel row
    // and credit reads; a reused wave keeps credit deferred to its own gate.
    const creditGateEarly = opening ? opening.credit
      : auth.orgId && !isCrossOrgActor(auth) ? (() => {
        const answer = creditGateBlockReason(auth.orgId);
        answer.catch(() => {}); // a refusal before credit never consumes it
        return () => answer;
      })() : null;
    let sbx = opening ? opening.row : await sandboxStartRowById(auth, id);
    timing.mark('load');
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // pause() then start() back to back: the pause is still `stopping`. Let the
    // stop settle (bounded), exactly as /resume does, then start what it left.
    const settled = sbx.state === 'stopping';
    if (sbx.state === 'stopping') {
      await waitForSandboxTarget(id, 'stopping', 'stopped', RESUME_SETTLE_WAIT_MS);
      invalidateSbx(id);
      sbx = await sandboxStartRowById(auth, id);
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      timing.mark('stopping_settle');
    }
    // A hot-paused box (hotPause.ts) still has its room booked on its host, and
    // the booking below would count it twice: it goes /resume's resident way,
    // which books nothing and keeps it on its host. Never a GPU's (no hot pause),
    // so /resume never hands it back here.
    //
    // flags.hot_resume_fast (per org): a client's own resume of it (or /start, which for a hot-paused box IS its
    // resume, as below) takes this handler's path instead: its claim takes the box only while it is still hot,
    // and its command goes out behind that claim, booking nothing (prepareHotResidentTerminal). Anything that
    // path does not take goes /resume's own way after all, its claim given back first. Never for the control
    // plane's own in-process starts (no client mark: server.ts), a host key, or an operator across orgs.
    const hotFast = hotPauseHeld(sbx) && c.get('clientRequest') === true && auth?.role !== 'host' && !isCrossOrgActor(auth)
      && !c.get('onBehalf') && !sbx.gpus && hotResumeFastEnabled(sbx.orgId);
    // /resume's own way for a hot-paused box, as this handler always sent it: a resume it serves runs that
    // handler on the same request; a /start goes there on the caller's behalf. A boot noted for the fast path
    // is forgotten first: the command /resume's own handler sends is not that boot.
    const servedResume = asResume;
    const hotOwnWay = async (): Promise<Response> => {
      forgetBoot(id);
      if (servedResume) return resumeTheOwnWay(c);
      const { search } = new URL(c.req.url);
      return asCaller(auth).request(`/v1/sandboxes/${id}/resume${search}`, { method: 'POST' });
    };
    if (hotPauseHeld(sbx)) {
      // A resume this handler serves (flags.resume_via_start) is that request already: its own handler, no hop.
      if (!hotFast) {
        if (asResume) return resumeTheOwnWay(c);
        const { search } = new URL(c.req.url);
        return asCaller(auth).request(`/v1/sandboxes/${id}/resume${search}`, { method: 'POST' });
      }
      // A /start of a hot-paused box is served as the resume it has always been (its answers, refusals and
      // audit row are /resume's): here, by this handler.
      if (!asResume) { servedAsResume.add(c); asResume = true; }
    }
    // A resume of an archived or GPU box goes /resume's own way (servedAsResume).
    if (asResume && (sbx.state === 'archived' || sbx.gpus)) return resumeTheOwnWay(c);
    // Would /resume start it on its host? Read with the opening (else now), judged before the claim.
    let staysHere = asResume ? resumeStaysOnItsHost(id, sbx, settled ? undefined : opening?.resumeReads, hotFast) : null;
    staysHere?.catch(() => {}); // a refusal before the claim never reads it
    if (sbx.state !== 'running') { const refused = await restrictedStartRefusal(c, sbx); if (refused) return refused; }
    if (asResume) { const refused = resumeStateRefusal(c, sbx.state); if (refused) return refused; }
    // failed-start is retryable IF the sandbox has previously run (startedAt
    // set): that's a stopped sandbox whose RESUME failed transiently — its
    // jailDir (rootfs + stop-snap) is kept on the host (stopVMKeepDisk +
    // the disk reaper's keep-set), so a retried /start can succeed. Without
    // this, one transient resume failure bricked the sandbox forever even
    // though the data was intact. Never-ran failed-starts (failed CREATE,
    // no disk) stay non-startable.
    const retryableFailedStart = sbx.state === 'failed-start' && !!sbx.startedAt;
    // A required sub_path mount with no image to boot on gets one first, bounded
    // under the request's idle timeout (SERVER_IDLE_TIMEOUT_S).
    if (sbx.state === 'stopped' || sbx.state === 'archived' || retryableFailedStart) await settleBootImages(id, undefined, sbx.bootImageMounts);
    if (sbx.state !== 'stopped' && sbx.state !== 'archived' && !retryableFailedStart) {
      // A start in flight is joined, a running box answers 200 (see joinOrRefuseStart).
      // No credit gate here on purpose: nothing new starts. A box that is NOT
      // already starting falls through to the gate below via the null return.
      const joined = await joinOrRefuseStart(c, id, waitSince);
      if (joined) return joined;
      // Nothing to join: /resume reads the row again and judges it afresh.
      if (asResume) {
        invalidateSbx(id);
        sbx = await sandboxStartRowById(auth, id);
        if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
        if (sbx.state === 'archived' || sbx.gpus) return resumeTheOwnWay(c);
        const refused = resumeStateRefusal(c, sbx.state);
        if (refused) return refused;
        staysHere = resumeStaysOnItsHost(id, sbx);
        staysHere.catch(() => {});
      }
    }
    // An org switched off Workers keeps what is running and boots nothing new
    // (create, recreate): a stopped cell stays stopped. 2026-11-18 review: only
    // create and recreate asked, so /start brought a cell back with a fresh host
    // storage identity in an org whose Workers were off.
    if (storageIsHostManaged(sbx.runtime ?? '') && !cellRuntimeEnabled(sbx.orgId)) {
      return c.json({ error: `runtime '${sbx.runtime}' is not enabled in this environment`, code: 'runtime_not_enabled',
        ...(asResume ? { state: sbx.state } : {}) }, 501);
    }
    if (sbx.gpus) {
      const noAccess = await gpuAccessRefusal(sbx);
      if (noAccess) return c.json(noAccess, 403);
    }
    // Prepaid-credit gate — /start begins new compute exactly like create does;
    // an org at $0 could otherwise restart existing boxes forever. Gate on the
    // SANDBOX's org (the payer), with NO caller-role exemption: the edge proxy
    // auto-resumes via ADMIN_TOKEN, so an admin bypass here would let any HTTP
    // hit on an exposed port undo the negative-balance reaper's stop. Internal
    // orgs / allowlist scoping still exempt inside creditGateBlockReason.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = await (creditGateEarly && sbx.orgId === auth.orgId && performance.now() - creditGateAsked < CREDIT_GATE_REUSE_MS
      ? creditGateEarly() : creditGateBlockReason(sbx.orgId));
    timing.mark('credit');
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: `insufficient credits — add credits to ${asResume ? 'resume' : 'start'} sandboxes`, code: 'insufficient_credits' }, 402);
    }
    // Its spend cap, or an ancestor's (max_cost_usd covers a tree): no round trip for a root
    // sandbox without one.
    if (sbx.maxCostMicros != null || sbx.parentId != null) {
      const capped = await budgetRefusal(c, sbx);
      if (capped) return capped;
    }
    // Serialize concurrent starts: atomically claim the transition so only one
    // caller proceeds. Without this, N concurrent /start each reserve capacity
    // AND enqueue a start command (verified: 4 concurrent → +8 cpu reserved on a
    // cpu=2 sandbox + 4 start commands). The loser sees a non-stopped/archived
    // row → 0 rows → 409. sbx.state (loaded) still drives the stopped-vs-archived
    // branch below; the winner owns the row from here.
    // prev: billable_since BEFORE the claim, which re-stamps it on the way out of 'archived'.
    const claimStatement = sqlExpr`
      WITH prev AS (SELECT billable_since FROM ${sandboxes} WHERE id = ${id})
      UPDATE ${sandboxes}
         SET state = CASE WHEN state = 'archived' THEN 'unarchiving' ELSE 'starting' END,
             lifecycle_claimed_at = NOW(), ${clockRestartSql()}
       WHERE id = ${id} AND deleted_at IS NULL AND ${notDeletingSql()}
         AND (state IN ('stopped', 'archived')
              ${asResume ? sqlExpr`` : sqlExpr`OR (state = 'failed-start' AND started_at IS NOT NULL)`})
         AND NOT ${memoryForkPending(id)}
         ${hotFast ? sqlExpr`AND ${hotResumeClaimSql()}` : sqlExpr``}
       RETURNING id, state, lifecycle_claimed_at, extract(epoch from lifecycle_claimed_at)::text AS claim_token,
                 (SELECT billable_since FROM prev) AS prev_billable_since`;
    // Archived starts retain their billing settlement before any placement read.
    // A stopped row can race an archive, so discard the batch facts when the
    // claim actually took an archived row too. Test doubles keep the old path.
    const finishStart = async (hostId: string) => {
      handOffStartClaim(c);
      invalidateSbx(id);
      timing.mark('enqueue');
      // The audit row and the wait need nothing from each other: the row goes in
      // while the host resumes, and the answer still waits for it.
      const audited = audit(auth, asResume ? 'sandbox.resume' : 'sandbox.start', id, c);
      audited.catch(() => {}); // awaited below; this only keeps an early rejection handled
      const seen: WaitSeen = {};
      const finalState = await maybeWait(c, id, 'starting', undefined, { since: waitSince, seen });
      timing.mark('wait');
      await audited;
      timing.mark('audit');
      const restore = await startRestoreFields(id, finalState, waitSince, seen);
      timing.mark('restore_fields');
      console.log(`[start-timing] ${id} org=${sbx!.orgId} host=${hostId} state=${finalState}${asResume ? ' route=resume' : ''} mw=${middlewareMs} ${timing.line()}`);
      return waitedLifecycleResponse(c, { id, state: finalState, host_id: hostId, ...restore }, START_JOINABLE_STATES);
    };
    // A box /resume's own handler would not start on its host (it would move it, or refuse in its own words)
    // goes its own way, before anything is claimed or booked here.
    if (staysHere && !(await resumeStays(staysHere))) {
      if (!hotFast) return resumeTheOwnWay(c);
      hotResumeFastCounts.notHere++;
      return hotOwnWay();
    }
    // The start's command notes its id onto this as it is built (bootOrgHint.ts, hosts.complete_pipelined):
    // its completion may then commit in one round trip. Only for an org with the setting. A hot resume's report
    // carries result.hotPause, which that path takes only for a start this path noted as one.
    if (completePipelinedEnabled(sbx.orgId)) noteBoot(id, sbx.orgId, null, Date.now(), hotFast);
    // A hot-paused box's start goes out behind its claim booking nothing (prepareHotResidentTerminal). One this
    // path cannot publish that way (a volume, a worker, its address refused, ...): /resume's own way, before
    // anything is claimed.
    const terminal = is(db, PgDatabase)
      ? await (hotFast ? prepareHotResidentTerminal(sbx) : prepareResidentTerminal(sbx)).catch(() => undefined) : undefined;
    if (hotFast && !terminal) { hotResumeFastCounts.noTerminal++; return hotOwnWay(); }
    const readyAt = Date.now();
    // A box with GPUs claims them within the org's limit, or is not claimed at all.
    const gpuClaim = sbx.gpus ? await claimWithinGpuLimit(sbx, claimStatement) : undefined;
    if (gpuClaim?.refusal) return c.json(poolExceededBody(gpuClaim.refusal), 429);
    const residentBatch = !gpuClaim && sbx.state !== 'archived' && is(db, PgDatabase)
      ? await claimResidentStart(id, claimStatement, !startAdmissionEnabled(), terminal, hotFast ? HOT_PUBLISH_LOCK_WAIT_MS : undefined) : undefined;
    const claimed = residentBatch?.claimed ?? gpuClaim?.claimed ?? await db.execute(claimStatement);
    const residentFacts = (claimed as any[])[0]?.state === 'starting' ? residentBatch?.facts : undefined;
    const residentReady = residentFacts && residentBatch?.ready;
    timing.mark('claim');
    if (!(claimed as any[]).length) {
      // Not claimed while still hot-paused (its end report gave the room back since the load, or anything else
      // took it): /resume's own handler reads the row again and decides, as it always did for this box.
      if (hotFast) { hotResumeFastCounts.notClaimed++; return hotOwnWay(); }
      // A memory fork still pinning this box's stop image holds the claim.
      if (sbx.state === 'stopped' && await memoryForkHolds(id)) return memoryForkBusy(c);
      // The browsers expiry sweep holds its delete (browsers/lifetimeKey.ts): not a start in flight.
      if (await browserDeleting(db, id)) return c.json(SANDBOX_DELETING, 409);
      // Lost the race to another /start (or the box moved): join the winner.
      return (await joinOrRefuseStart(c, id, waitSince))
        ?? (asResume ? c.json({ error: 'resume already in progress', code: 'in_progress' }, 409) : null)
        ?? c.json({ error: 'start already in progress', code: 'in_progress' }, 409);
    }
    invalidateSbx(id);   // the claim moved the row — see invalidateSbx()
    let claim: StartClaim = { state: (claimed as any[])[0].state, token: (claimed as any[])[0].claim_token };
    // A resume this handler serves, at a point where /start would go a way /resume does not (an unarchive, a
    // move off the host, a host that cannot book it): the claim goes back, then /resume's own handler runs.
    const handBack = async () => {
      await dropStartClaim(id, claim, claim.state === 'unarchiving' ? 'archived' : 'stopped');
      handOffStartClaim(c);
      return resumeTheOwnWay(c);
    };
    if (!(residentBatch?.publication?.status === 'fulfilled' && residentBatch.publication.value.length)) holdStartClaim(c, id, claim);
    if (residentBatch?.publication?.status === 'fulfilled' && residentBatch.publication.value.length) {
      if (hotFast) hotResumeFastCounts.published++;
      wakeHost(sbx.hostId!);
      return finishStart(sbx.hostId!);
    }
    // A hot resume whose start did not go out with its claim: the claim goes back, and /resume's own handler
    // decides (it books nothing for a hot box either). Nothing below may book this box.
    if (hotFast) {
      hotResumeFastCounts.notPublished++;
      await dropHotStartClaim(id, claim);
      handOffStartClaim(c);
      return hotOwnWay();
    }
    // The org pool check below reads the org's running sum, which counts this box
    // from the claim above on. Nothing between here and the check changes it
    // unless the start waits inline (an unarchive or an S3 fetch), so its round
    // trip goes out now, beside the reads; a start that waited asks again.
    // The guest's RAM: a burst RAM sandbox's comes back with its burst_ram_mb (scheduler.ts guestRamMb).
    const poolAsked = { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb };
    // The org pool applies to every role (orgPool.ts). The resident read is the same row (its ram_mb).
    const poolReady = residentReady && residentReady.cpu === poolAsked.cpu && residentReady.ramMb === sbx.ramMb
      && residentReady.diskGb === poolAsked.diskGb;
    const poolOrgId = sbx.orgId;
    const poolEarly = poolReady ? regionSupply().then(supply => poolViolationForUsage(effectiveOrgPool(poolOrgId, supply),
      { cpu: Number(residentReady.usedCpu), ramMb: Number(residentReady.usedRam), diskGb: Number(residentReady.usedDisk) },
      poolAsked.cpu, poolAsked.ramMb, poolAsked.diskGb))
      : poolViolation(db, sbx.orgId, poolAsked.cpu, poolAsked.ramMb, poolAsked.diskGb, id);
    poolEarly?.catch(() => {}); // a refusal before the check never reads it
    // Set by the two branches below that rewrite this row (an unarchive, a
    // relocation): only then is the row re-read before the enqueue. ANY new
    // branch that writes this sandbox's row before the enqueue must set it too,
    // or the enqueue is built from the row read beside the claim.
    let rowMoved = false;
    await settleArchivedTail(sbx, (claimed as any[])[0]);
    timing.mark('settle');
    // The row read at the top can be one transition behind the claim (a sweep
    // finishing an archive between that read and this UPDATE): branch on the row
    // the claim actually took. The claim wrote 'unarchiving' only for an archived box.
    //
    // These four reads are independent and read-only, so they go out together:
    // one database round trip instead of four. Prod 2026-10-30: POST /start was
    // p50 341 ms at the CP while the host resumed in ~180 ms, nearly all of it
    // sequential ~17 ms round trips to the database before the enqueue.
    // The source host's row goes out with them. Every resident start reads it
    // below (liveness, a wedged VMM), and it was the next round trip in line:
    // prod 2026-11-01, src_host p50 ~30 ms of a ~250 ms start. It is the host
    // the loaded row named, and is used only while the claimed row still names
    // it (sourceHostRow); a box moved in between reads its new host. The
    // guest-IP neighbour check that rode beside the host read rides with it.
    // A refusal that returns before its answer is read leaves nothing unhandled.
    // The columns a resident start reads from its source host, not the row.
    // hosts.metadata is ~115 KB per prod host (templatePresence), and a full
    // row read from the Frankfurt DB took several TCP round trips: src_host
    // 33-106 ms on prod 2026-11-01 for a read whose answer is a few hundred
    // bytes. The metadata keys kept are the ones the checks below read
    // (hostReportsWedged, hostMeetsVol's volChunkV, the cordon flag).
    const sourceHostQuery = (hostId: string) => db.select({
      id: hosts.id, state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, secretPolicyV: hosts.secretPolicyV,
      volV: hosts.volV, volConfigFingerprint: hosts.volConfigFingerprint, family: hosts.family,
      metadata: sqlExpr<Record<string, unknown>>`jsonb_strip_nulls(jsonb_build_object(
        'wedgedSandboxes', ${hosts.metadata}->'wedgedSandboxes',
        'volChunkV', ${hosts.metadata}->'volChunkV',
        'cordoned', ${hosts.metadata}->'cordoned',
        'cpuFeatures', ${hosts.metadata}->'cpuFeatures',
        'kernelRelease', ${hosts.metadata}->'kernelRelease'))`,
    }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
    const earlyHostId = residentFacts?.taken.hostId ?? sbx.hostId;
    const earlyIp = residentFacts?.taken.internalIp ?? sbx.internalIp;
    const ipNeighbourActive = (hostId: string, ip: string) => db.select({ n: sandboxes.id })
      .from(sandboxes)
      .where(and(
        eq(sandboxes.hostId, hostId),
        eq(sandboxes.internalIp, ip),
        ne(sandboxes.id, id),
        // A deleted row is not a neighbour: a teardown cut short can leave it in
        // 'stopping' with no VM behind it. The host still refuses a real duplicate.
        isNull(sandboxes.deletedAt),
        inArray(sandboxes.state, ['running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating']),
      )).limit(1).then((rows) => rows.length > 0);
    const earlyNeighbour = residentFacts ? Promise.resolve(residentFacts.neighbour)
      : earlyHostId && earlyIp ? ipNeighbourActive(earlyHostId, earlyIp) : null;
    earlyNeighbour?.catch(() => {});
    const [[taken], minSecretPolicyV, volNeeds, rootSandbox, earlyHost] = residentFacts ? [
      [residentFacts.taken], residentFacts.minSecretPolicyV, mountPlacementForRows(residentFacts.placementRows), residentFacts.rootSandbox,
      residentFacts.sourceHost ? [{ ...residentFacts.sourceHost, lastHeartbeat: residentFacts.sourceHost.lastHeartbeat ? new Date(residentFacts.sourceHost.lastHeartbeat) : null }] : [],
    ] as const : await Promise.all([
      db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, id)).limit(1),
      requiredSecretPolicyVForSandbox(id),
      sandboxMountPlacement(id),
      import('../vol/rootVolume').then((m) => m.isRootSandbox(id)),
      earlyHostId ? sourceHostQuery(earlyHostId) : null,
    ]);
    const sourceHostRow = async (hostId: string) => (earlyHost && hostId === earlyHostId
      ? earlyHost : await sourceHostQuery(hostId))[0];
    timing.mark('reads');
    // Auth's opening can precede a completed PATCH /env. The authoritative
    // post-claim row carries its trigger-derived version but not the env itself.
    // Refresh the value/reference decision before merging that newer version.
    if (opening && taken && taken.envVersion !== sbx.envVersion) {
      const freshEnv = await sandboxStartRowById(auth, id);
      if (freshEnv) sbx = { ...sbx, envVars: freshEnv.envVars, envByRef: freshEnv.envByRef };
    }
    if (taken) sbx = { ...sbx, ...taken, state: claim.state === 'unarchiving' ? 'archived' : (sbx.state === 'archived' ? 'stopped' : sbx.state) };

    const prepareStart = (row: typeof taken, readOnlyStart = false, ready?: NonNullable<typeof residentReady>, heldReady?: NonNullable<typeof residentReady>) => {
      const startRefsFresh = snapRefsFreshForCurrentStop(row);
      if (hasCompleteImmutableResumeRefs(row) && !startRefsFresh) {
        console.log(`[start] ${id}: withholding snap refs (generation ${row.snapRefsGeneration} uploaded before the current stop)`);
      }
      const startSnapRefs = hasCompleteImmutableResumeRefs(row) && startRefsFresh ? {
        rootfsManifestKey: row.snapRefsRootfsKey,
        rootfsSizeBytes:   row.snapRefsRootfsSize ?? 0,
        memManifestKey:    row.snapRefsMemKey,
        memSizeBytes:      row.snapRefsMemSize ?? 0,
        sidecarS3Key:      row.snapRefsSidecarKey ?? '',
        sidecarSizeBytes:  row.snapRefsSidecarSize ?? 0,
        s3Bucket:          row.snapRefsBucket ?? '',
        descriptorKey:     row.snapRefsDescriptorKey ?? '',
        descriptorETag:    row.snapRefsDescriptorEtag ?? '',
        generation:        row.snapRefsGeneration ?? '',
        captureToken:      row.snapCaptureToken ?? '',
      } : null;
      // The stored egress policy is spliced in by the enqueue — sandbox.start is
      // classified fresh-TAP (hostCommandPolicy.ts). The host rebuilds the TAP
      // from scratch here, taking the per-sandbox nft chain with it.
      //
      // ENV, because a resume is a COLD BOOT and the guest's environment is
      // built from the kernel cmdline the host writes at start. The agent's
      // pendingEnvVars is in-memory, filled by sandbox.create; a start that
      // sends none leaves a cell running with no configuration at all.
      // Measured on dev 2026-09-08: a cell created with CELLD_VAR_* answered
      // `{"backend":"cell"}` before a stop/start and `{"backend":"daemon"}`
      // after it — every resumed session came back unconfigured, with no
      // model and none of its own tools, and nothing reported an error.
      //
      // Resident no-volume starts can prepare these reads beside capacity.
      // Others keep the late preparation; final admission always fences the
      // command with its own exact claim token and the tombstone predicate.
      return prepareHostCommand({
        hostId: row.hostId!,
        sandboxId: id,
        op: 'sandbox.start',
        // runtime/orgId for the same reason sandbox.create carries them: a host
        // that never held this sandbox has no storage identity for it and no
        // marker to recover one from. Without these a cell resumed anywhere but
        // its original host boots with that host's credential and 403s on every
        // storage request. Absent on an older agent, which ignores them.
        payload: { sandboxId: id, runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker ?? undefined,
                   // A big env goes by reference: the poll reads it from the
                   // sandbox row at delivery (hostCommandEnv.ts).
                   ...startEnvPayloadOfRow(sbx),
                   // The address the memory image carries. Lets the host refuse an
                   // occupied one before it fetches the snapshot from S3.
                   ...(row.internalIp ? { ip: row.internalIp } : {}),
                   ...(startSnapRefs ? { snapRefs: startSnapRefs } : {}) },
      }, { readOnlyStart, mountedStart: !readOnlyStart && volNeeds.minVolV > 0, residentReady: ready, heldReady,
        speculativeHeldStart: readOnlyStart && volNeeds.minVolV > 0 });
    };
    let earlyStart: ReturnType<typeof prepareStart> | undefined;
    let earlyStartAsked = 0;

    // A sandbox whose root disk is a volume keeps nothing on its last host:
    // its start is a cold boot of the volume's head, placed like a create.
    if (rootSandbox && asResume) return handBack(); // /resume asks the org pool before its root-volume start
    if (rootSandbox) {
      handOffStartClaim(c); // startRootVolumeSandbox owns the claim from here
      return startRootVolumeSandbox(c, auth, sbx, { claim, minSecretPolicyV, volNeeds, waitSince, route: 'start' });
    }
    // A volume mounted exclusively: wait for the last session to let go of
    // it, or refuse, before anything is reserved, as a root-volume start does.
    if (volNeeds.minVolV > 0) {
      const refused = await exclusiveResumeRefusal(id, sbx.hostId);
      if (refused) {
        await dropStartClaim(id, claim, claim.state === 'unarchiving' ? 'archived' : 'stopped');
        return err(c, refused.status, refused.code, refused.message, refused.extra);
      }
    }

    // If the sandbox's bytes live in S3 and no live LOCAL snapshot is trustworthy,
    // queue an unarchive first; chain start after.
    //
    // KEY on archive_s3_key, NOT state==='archived'. archive_s3_key is set by the
    // archive flow and NEVER cleared (the S3 tarball is kept for re-resume / GC),
    // so a sandbox that was archived → unarchived → started → later fell into a
    // drifted state STILL carries the key. The specific drift that bit prod: an
    // archived /start unarchives, the chained start fails ('read stop-meta: no such
    // file'), the row lands in 'failed-start' with archive_s3_key still set and NO
    // usable local snap — then a retried /start (retryable failed-start) skipped this
    // branch (state !== 'archived') and did a plain local-snap start → 'no stop-meta'
    // forever. Gate on the two states where the local snap can't be trusted:
    //   - 'archived'     : archive tore down the local jaildir; bytes only in S3.
    //   - 'failed-start' : a prior unarchive/start left no usable local stop-snap.
    // A 'stopped' box with archive_s3_key set was unarchived-then-cleanly-stopped
    // (fresh local stop-snap on the original host) → do a normal local start.
    //
    // Host selection: PREFER the original host. Cross-host unarchive via S3
    // is tempting but unsafe across heterogeneous CPUs — CH's snapshot
    // captures CPUID flags, and restoring on a host with a different
    // microarchitecture fails with `CpuidCheckCompatibility`. Verified in
    // vivo (h1 ≠ h2 microarch → unarchive→start = failed-start). Fall back
    // to the scheduler if the original host is unavailable or its guest IP
    // has been reused, and there's an S3 key to restore elsewhere.
    //
    // A DISK-ONLY archive (archiveMemoryDrop.ts: its memory image was dropped)
    // takes this branch too, tarball or not. Only sandbox.unarchive can rebuild
    // a disk-only generation (the host's unarchive_disk_only.go); without a
    // tarball the box would otherwise fall through to a sandbox.start that has
    // no memory refs to send and no local jail to start. Its refs live in S3
    // like a tarball does, so it may restore elsewhere when its host cannot.
    // Freshness-gated like every refs restore (unarchiveSnapRefsPayloadFor), so
    // a failed-start that already ran past the archive never rolls back here.
    const diskOnlyArchive = (sbx.state === 'archived' || sbx.state === 'failed-start')
      && unarchiveSnapRefsPayloadFor(sbx as any)?.diskOnly === true;
    const needsUnarchive = !!sbx.archiveS3Key
      && (sbx.state === 'archived' || sbx.state === 'failed-start')
      || diskOnlyArchive;
    // The claim took a box an archive reached after the read above: /resume unarchives it its own way.
    if (needsUnarchive && asResume) return handBack();
    if (needsUnarchive) {
      rowMoved = true;
      // No host at all is a real state: hosts.id is ON DELETE SET NULL, so a box
      // archived before its host was retired has none. Prod 2026-11-07: 29 such
      // Kortix boxes from July, each start a 500 on host_commands.host_id.
      let targetHostId: string | null = sbx.hostId;
      if (sbx.archiveS3Key || diskOnlyArchive) {
        const [origHost] = sbx.hostId ? await db.select().from(hosts).where(eq(hosts.id, sbx.hostId)).limit(1) : [];
        const origAlive = origHost && origHost.state === 'ready'
          // A cordon means no NEW work: an unarchive materializes a whole rootfs
          // (node-6 hit ENOSPC on exactly this while cordoned for disk, 2026-09-17).
          && String((origHost.metadata as any)?.cordoned ?? '') !== 'true'
          && origHost.lastHeartbeat
          && (Date.now() - new Date(origHost.lastHeartbeat).getTime() < 60_000)
          && Number(origHost.secretPolicyV ?? 0) >= minSecretPolicyV
          && hostMeetsVol(origHost, volNeeds);
        const wrongGpu = !!sbx.gpuType && !hostServesGpuType(origHost?.metadata, sbx.gpuType);
        const ipConflict = isGuestIpConflict(sbx.errorMessage) || (!!sbx.hostId && !!sbx.internalIp && (await db.select({ id: sandboxes.id })
          .from(sandboxes).where(and(
            eq(sandboxes.hostId, sbx.hostId), eq(sandboxes.internalIp, sbx.internalIp),
            ne(sandboxes.id, id), sqlExpr`${sandboxes.deletedAt} IS NULL`,
            inArray(sandboxes.state, ['running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating']),
          )).limit(1)).length > 0);
        // Spill a BURST off the original host. The affinity above is right for a
        // single restore (local snap, same CPU family), but a batch archived off
        // one host all re-homes to it and serializes behind its 2-wide
        // heavyOpsGate — prod 2026-10-13: 18 unarchives on one host, ~9-min tail,
        // peers idle. When the home host already holds the spill max of in-flight
        // unarchives, fall through to the SAME scheduler path the dead-host case
        // uses (same-family, S3-capable, depth-spread, home excluded) so the
        // overflow lands on an idle peer. Only reached when the archive has an S3
        // key (enclosing if) and the home host is otherwise usable; the count
        // query is skipped by short-circuit when we are already spilling.
        const homeSpill = origAlive && !ipConflict
          && (await hostInflightUnarchiveCount(db, sbx.hostId!)) >= unarchiveHomeSpillMax();
        if (!origAlive || ipConflict || wrongGpu || homeSpill) {
          try {
            // MUST pin to the source CPU family: the archive carries a CH
            // memory snapshot (stop-snap), so unarchive→start does --restore
            // and fails CpuidCheckCompatibility on a different microarch. This
            // is what the comment above warns about — /resume already passes
            // family; /start must too, or it silently lands on an incompatible
            // host and fails-start. null family (legacy host) = no pin.
            // Restore stays in-region — the S3 archive is region-local (see
            // /restore-from-backup). No-op on a single-region fleet.
            const sched = await scheduleAvoidingGuestIp({
              cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
              gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
              region: normalizeToPublicRegion(sbx.region) ?? undefined,
              // Re-place onto a host that can RUN this backend, not merely fit it.
              runtime: sbx.runtime,
              family: origHost?.family || null,
              // ...and every CPU feature that image was taken with (cpuFeatures.ts).
              memoryImageCpuFeatures: await memoryImageCpuFeatures(sbx, origHost?.metadata),
              requiredVsockCid: sbx.vsockCid,
              minSecretPolicyV, ...volNeeds,
              excludeHostIds: sbx.hostId ? [sbx.hostId] : [], requireS3Configured: true,
              capacityReconcileExcludeSandboxId: id,
              // The archived rootfs carries the template's guest-kernel modules.
              guestKernel: (await templateLocalityFor(sbx.templateId)).guestKernel,
            }, sbx, 'unarchive');
            if (sched) targetHostId = sched.hostId;
          } catch { /* keep original host id and let it fail loudly */ }
          if (targetHostId === sbx.hostId && wrongGpu) {
            await dropStartClaim(id, claim, sbx.state as SandboxState);
            return c.json({ error: `no host has a free ${sbx.gpuType} GPU for this sandbox right now`, code: 'capacity', resource: 'gpu', state: sbx.state, retry_after: 10 },
              503, { 'Retry-After': '10' });
          }
          if (targetHostId === sbx.hostId && ipConflict) {
            // The source is known to refuse. Keep the durable archive retryable
            // instead of downloading it there and spending a failed start.
            await dropStartClaim(id, claim, sbx.state as SandboxState);
            return c.json({
              error: 'no compatible host currently has enough capacity to restore this archive without its source IP conflict',
              code: 'relocation_unavailable', state: sbx.state,
            }, 503);
          }
        }
      }
      if (!targetHostId) {
        await dropStartClaim(id, claim, sbx.state as SandboxState);
        return c.json(NO_HOST_FOR_ARCHIVE, 503);
      }
      await db.transaction(async (tx) => {
        const [locked] = await tx.select({ hostId: sandboxes.hostId, state: sandboxes.state, token: sqlExpr<string>`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text` })
          .from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        if (!locked || locked.hostId !== sbx.hostId || locked.state !== claim.state || locked.token !== claim.token) {
          throw new AdmissionConflictError('restore_state_changed', 'sandbox restore placement changed while it was being re-homed');
        }
        // A new host starts with a clean error, as every relocation's host move
        // does (startWhenRelocated, the fetch_snap hand-off, the reconciler's
        // failovers). error_message holds the OLD host's last refusal. Kept across
        // the move, the start that follows the restore read it as this host's
        // (refusedHereBefore), refused the host that had just restored the box and
        // answered 503 relocation_snapshot_unavailable. Prod 2026-11-08 00:58, a
        // Kortix box: unarchive placed it on a host that does not hold its guest
        // IP, and a refusal from before it was archived bounced it anyway.
        await tx.update(sandboxes).set({
          hostId: targetHostId, state: 'unarchiving',
          ...(targetHostId !== sbx.hostId ? { errorMessage: null } : {}),
        }).where(eq(sandboxes.id, id));
      });
      claim = { ...claim, state: 'unarchiving' };
      holdStartClaim(c, id, claim);
      invalidateSbx(id);
      const unCmd = await enqueueHostCommand({
        hostId: targetHostId, sandboxId: id, op: 'sandbox.unarchive',
        // snapRefs when they are complete (or a disk-only generation) and
        // current: the agent rebuilds the jail from the CAS and never reads the
        // tarball (unarchivePayloadFor, migration.ts). A row that fails either
        // gate carries none and falls through to the tarball. s3Key stays as
        // the fallback for rows whose refs are missing, pre-v2 or stale — and
        // for every host that has not yet rolled the reader.
        payload: unarchivePayloadFor(id, sbx as any),
      });
      handOffStartClaim(c); // queued: the unarchive and its finisher own the claim
      const cmd = await waitForCommand(unCmd, unarchiveInlineWaitMs());
      if (cmd?.status === 'failed') return c.json({ error: 'unarchive failed', commandId: unCmd }, 500);
      if (cmd?.status !== 'done') return stillUnarchiving(c, id, targetHostId, unCmd);
      if (sbx.gpus) {
        const again = await reclaimRestoredGpuBox(sbx, claim);
        if (!again) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
        if ('refusal' in again) return c.json(poolExceededBody(again.refusal), 429);
        holdStartClaim(c, id, claim = again.claim);
      }
    }

    // STOPPED BOX ON A DEAD HOST — re-place it from its S3 stop-snap.
    //
    // The branch above rescues an ARCHIVED sandbox whose host is gone, because
    // it keys on archive_s3_key. A merely STOPPED one fell through it and kept
    // targetHostId = the dead host, so /start enqueued onto a corpse and the
    // caller got `503 capacity — host saturated` forever: a message about RAM
    // for what is actually host loss. Measured on prod 2026-08-03: 238 stopped
    // sandboxes, 236 of them carrying snap_refs — i.e. the S3 material to
    // re-place them was already in hand and already in the /start payload.
    // reconciler §1.5 failover doesn't cover them either (running/starting/
    // resuming only), and /resume is an alias for /start, so there was no route
    // back for a stopped box whose host died.
    //
    // Same shape as the archived rescue, with the stop-snap instead of the
    // tarball: schedule a compatible host, have it pull the snap from S3
    // (sandbox.fetch_snap — the migration fast path, which does NOT need the
    // source host alive because it reads S3), rebind, then fall through to the
    // normal start, which now finds the stop-snap locally.
    //
    // Three guards, each load-bearing:
    //   FAMILY  — a stop-snap is a CH memory image; restoring across
    //             microarchitectures dies with CpuidCheckCompatibility. Pin to
    //             the source host's family exactly as the archived path does.
    //   FRESH   — refs older than stopped_at describe a PRIOR stop, so
    //             restoring them would resurrect pre-stop memory. Identical
    //             predicate to migration.ts.
    //   S3      — the target must actually be S3-configured, or fetch_snap
    //             cannot resolve the chunks.
    // Anything unmet: leave the box on its original host and let the normal
    // path report, rather than silently landing it somewhere it can't restore.
    //
    // The fetch is awaited INLINE (this is a synchronous /start), so it gets the
    // 45 s inline budget rather than migration's 10 min cap. A large cold pull
    // can exceed that. On timeout we deliberately do NOT rebind: the row stays
    // on its original host and the request fails as it does today — but the
    // fetch keeps running and warms the target's chunk cache, so the retry hits
    // mostly-local chunks and completes fast. Self-healing across attempts, and
    // at no point is the row pointed at a host that cannot restore it.
    // Try the resident source once per request. Retain a refusal so an anti-flap
    // decision to stay here cannot spend the caller's admission budget again;
    // an early successful booking still belongs to this request until handoff.
    let sourceReservation: Awaited<ReturnType<typeof reserveResidentStart>> | null = null;
    // Resident-start admission (startAdmission.ts, placement.start_admission_queue):
    // both reservation sites below share one result and bounded start-slot
    // queue instead of the instant measured-CPU refusal.
    const admitCtx = {
      orgId: sbx.orgId, sandboxId: id,
      waitMs: startAdmissionWaitMs(Number.parseInt(c.req.query('wait_timeout_ms') ?? '') || null),
    };
    // WEDGED VMM (wedgedSandbox.ts): the source host reports that this box's
    // previous cloud-hypervisor survived SIGKILL and still holds its IP, tap and
    // disk. A box with no S3 stop-snap cannot move: answer now, instead of
    // queueing a start behind the wedged stop until the 5-min timeout (prod
    // 2026-10-16: 38 such starts in 24 h). One that has refs is decided below.
    if (!needsUnarchive && sbx.hostId && !(sbx.snapRefsRootfsKey && sbx.snapRefsMemKey)) {
      const srcHost = await sourceHostRow(sbx.hostId);
      timing.mark('src_host');
      const d = wedgedStartDecision({
        wedged: hostReportsWedged(srcHost, id), hasRefs: false, refsFresh: false, immutableRefs: false,
        volumeMounts: volNeeds.minVolV, gpus: sbx.gpus ?? 0,
      });
      if (d.action === 'refuse') {
        await dropStartClaim(id, claim);
        console.warn(`[start] ${id}: VMM wedged on host ${sbx.hostId} and ${d.reason} — refused, not queued`);
        return c.json(wedgedRefusalBody(d.reason), 503, { 'Retry-After': String(WEDGED_RETRY_AFTER_S) });
      }
    }
    if (!needsUnarchive && sbx.hostId && sbx.snapRefsRootfsKey && sbx.snapRefsMemKey) {
      // The guest-IP neighbour check went out with the reads above, as the host
      // row did: neither depends on anything read since. A box whose host or
      // address changed in between asks again.
      const activeIpNeighbour = !sbx.internalIp ? Promise.resolve(false)
        : earlyNeighbour && sbx.hostId === earlyHostId && sbx.internalIp === earlyIp ? earlyNeighbour
        : ipNeighbourActive(sbx.hostId, sbx.internalIp);
      activeIpNeighbour.catch(() => {});
      const origHost = await sourceHostRow(sbx.hostId);
      timing.mark('src_host');
      const origAlive = origHost && origHost.state === 'ready'
        && origHost.lastHeartbeat
        && (Date.now() - new Date(origHost.lastHeartbeat).getTime() < 60_000)
        && Number(origHost.secretPolicyV ?? 0) >= minSecretPolicyV
        && hostMeetsVol(origHost, volNeeds);
      const refsFresh = snapRefsFreshForCurrentStop(sbx);
      const immutableRefs = hasCompleteImmutableResumeRefs(sbx);
      // The CPU features the memory image needs (cpuFeatures.ts). A box left on
      // a host that cannot offer them (a relocation's target that refused it
      // while its origin was down, or this host after a kernel upgrade) leaves
      // it the way a dead host's box does, rather than fail here again.
      // Bounded like a capacity relocation: a box that already started on
      // resume_flap_host_cap hosts in 10 min tries here instead of hopping again
      // (a fleet mid kernel roll must not walk it around).
      const imageCpu = await memoryImageCpuFeatures(sbx, origHost?.metadata);
      const cpuIncompatibleHere = cannotRestoreOn(imageCpu, origHost?.metadata)
        && (await resumeHostHops(db, id)) < resumeFlapHostCap();
      // A wedged VMM on the source: the box must leave, like a dead host, and
      // only through a current, generation-bound stop-snap (wedgedSandbox.ts).
      const wedgedDecision = wedgedStartDecision({
        wedged: hostReportsWedged(origHost, id), hasRefs: true, refsFresh, immutableRefs,
        volumeMounts: volNeeds.minVolV, gpus: sbx.gpus ?? 0,
      });
      if (wedgedDecision.action === 'refuse') {
        await dropStartClaim(id, claim);
        console.warn(`[start] ${id}: VMM wedged on host ${sbx.hostId} and ${wedgedDecision.reason} — refused, not queued`);
        return c.json(wedgedRefusalBody(wedgedDecision.reason), 503, { 'Retry-After': String(WEDGED_RETRY_AFTER_S) });
      }
      const wedged = wedgedDecision.action === 'relocate';

      // A LIVE host can still be unable to resume this box: another sandbox may
      // now hold the guest address baked into its memory snapshot, and the host
      // will correctly refuse to double-allocate (reclaimGuestIP, pause.go) —
      // a duplicate guest IP is the 2026-08-05 outage where DNS resolves, TCP
      // dies, and the user reads it as "no internet".
      //
      // reclaimGuestIP's own comment names the intended recovery: "a failed-start
      // naming the conflict is recoverable in one /start (the scheduler can place
      // it on another host)". It was not — the re-placement below was gated on
      // the host being DEAD, so a conflict on a HEALTHY host just failed. On
      // 2026-08-07 a tenant hit exactly that: start failed twice, and their client
      // fell back to restore_from_backup, which brings the box back COLD from a
      // filesystem backup and silently discards the guest RAM in stop-snap —
      // every process and everything in memory since their last backup.
      //
      // Detected here rather than by parsing the host's error, so the doomed
      // attempt is never made: the CP already knows both the address this box
      // must come back on and who is holding it. On another host that address is
      // free, and the S3 stop-snap restores the SAME memory image — the resume
      // stays stateful.
      // A STOPPED neighbour alone is not proof of a conflict. The host keeps a
      // SET of stopped claimants for a reused address; whichever resumes first
      // consumes the reservation, and only then must the remaining siblings move.
      // Treat active neighbours as proven occupants. Also trust the host's most
      // recent explicit refusal: /commands/complete preserves that error while
      // converting failed-start back to stopped, so a late-unarchive ownership
      // gap recovers on the next start even when the CP's rows missed the holder.
      const neighbourActive = await activeIpNeighbour;
      timing.mark('ip_neighbour');
      const refusedHereBefore = isGuestIpConflict(sbx.errorMessage);
      const ipConflict = neighbourActive || refusedHereBefore;
      // ANTI-FLAP (see /resume): a stale guest-IP refusal (refused-before, no live
      // neighbour) follows the box, so relocating walks it across the fleet and
      // kills its process on each hop. Once it has started across
      // resume_flap_host_cap distinct hosts recently, hold it on its source
      // instead of hopping again. A live neighbour or a dead source still relocate.
      if (refusedHereBefore && !neighbourActive && origAlive
          && (await resumeHostHops(db, id)) >= resumeFlapHostCap()) {
        await dropStartClaim(id, claim);
        return c.json({
          error: 'resume is flapping across hosts on a stale guest-IP reservation; held on the source to settle',
          code: 'resume_flap_guard', state: 'stopped',
        }, 503);
      }
      if (ipConflict) {
        console.warn(`[start] ${id}: guest IP ${sbx.internalIp} cannot resume on host ${sbx.hostId} `
          + `(${neighbourActive ? 'active neighbour' : 'previous host refusal'}) — `
          + `re-placing to keep the resume STATEFUL (refsFresh=${refsFresh})`);
      }
      // CAPACITY. A live, conflict-free source can still be FULL: reserveCapacity
      // refused and /start answered 503 with the box pinned to the one host that
      // cannot take it (prod 2026-10-16: 89% of /start 503s on one host at 239/240
      // vCPU allocated, ~3,400 resumes/day given up while peers sat at 60-70%).
      // Book the source FIRST, so a host with room keeps its resume local, and
      // relocate through the S3 stop-snap only when it refuses and relocation is
      // provably lossless (startCapacityRelocation.ts).
      let capacityRefused = false;
      // A private mount pins only while it may hold data its source host
      // alone has: one parked clean after the stop's final commit remounts at
      // head anywhere (privateMountsPinningSource). A shared volume's mount
      // never pins: any host with the client serves it.
      const nsm = volNeeds.minVolV ? await import('../vol/startPins') : null;
      // One statement: the node-marked rows, the private rows and the source host's
      // unflushed list (vol/startPins.ts startMountPins).
      // Pins decide whether a REFUSED source can relocate, not whether this
      // healthy resident can book its own host. Even a pinned box books here
      // later. Join the booking with the read on this narrow local path.
      // A refused booking always asks pins AGAIN afterwards: a queued booking
      // may outlive a mount report, and old zero-pin evidence must never
      // authorize moving an image whose source now holds unflushed data.
      let pins = { nodeAttachments: 0, privateMounts: 0 };
      const joinResident = nsm && origAlive && !ipConflict && !wedged && !cpuIncompatibleHere
        && !sbx.worker && refsFresh && immutableRefs;
      if (joinResident && residentReady && poolReady && !startAdmissionEnabled()
          && residentReady.hostId === sbx.hostId && residentReady.envVersion === sbx.envVersion
          && nsm && (await import('../vol/mounts')).residentHeldStartContext(id, residentReady)
          && !(await poolEarly)) {
        // Read-only post-COMMIT context; booking, held-row repoints and the
        // exact token-fenced command either all commit here or all do nothing.
        const prepared = prepareStart(taken ?? sbx, true, undefined, residentReady);
        try {
          const queued = await prepared.insertStartIfClaim(sqlExpr`
            ${startClaimHeld(claim)} AND deleted_at IS NULL
            AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token}`, {
              cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
              minSecretPolicyV, ...volNeeds,
            });
          if (queued) return finishStart(sbx.hostId);
        } catch (e: any) {
          await dropStartClaim(id, claim).catch(() => false);
          console.warn(`[start] ${id}: atomic held enqueue failed: ${e?.message ?? e}`);
          return c.json({ error: 'failed to queue sandbox start; retry later', code: 'start_enqueue_failed', state: 'stopped' }, 503);
        }
      }
      if (joinResident) {
        earlyStartAsked = Date.now();
        earlyStart = prepareStart(taken ?? sbx, true);
        const joined = await Promise.allSettled([
          nsm.startMountPins(id, sbx.hostId),
          reserveResidentStart(sbx.hostId, {
            cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
            gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, minSecretPolicyV, ...volNeeds,
          }, admitCtx),
        ]);
        // Drain both before error/return. A successful booking belongs to us
        // even when the pin query failed and must be returned before throwing.
        if (joined[0].status === 'rejected') {
          if (joined[1].status === 'fulfilled' && joined[1].value.ok) {
            await releaseCapacity(sbx.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0);
          }
          throw joined[0].reason;
        }
        if (joined[1].status === 'rejected') throw joined[1].reason;
        sourceReservation = joined[1].value;
        pins = joined[0].value;
        if (!sourceReservation.ok) pins = await nsm.startMountPins(id, sbx.hostId);
        timing.mark('reserve');
      } else if (nsm) pins = await nsm.startMountPins(id, sbx.hostId);
      const { nodeAttachments, privateMounts } = pins;
      if (nsm) timing.mark('vol_mounts');
      // Never book a wedged source: the box is leaving it regardless.
      // A cell starts where its Worker's live cells run, or waits: on any other
      // host it could reach none of them (workerFleetHost.ts). A disk rebalance
      // or a drain may have moved it away while it was stopped.
      const fleetHost = sbx.worker ? await workerFleetHost(db, sbx.orgId, sbx.worker, id) : null;
      if (sbx.worker) timing.mark('worker_fleet');
      const awayFromFleet = fleetHost !== null && fleetHost !== sbx.hostId;
      // A CPU-incompatible source must relocate even when it has room. Never
      // book it here: the atomic handoff would return before mustRelocate below,
      // and the ordinary booking would be stranded when we move to the target.
      if (!wedged && !awayFromFleet && !cpuIncompatibleHere && capacityRelocationEligible({
        enabled: startRelocateOnCapacity(), origAlive: !!origAlive, ipConflict, refsFresh, immutableRefs,
        volumeMounts: privateMounts, nodeAttachments,
        gpus: sbx.gpus ?? 0,
      })) {
        // Only read-only preparation overlaps this booking. A mount discovered
        // in its fresh replay read defers its mutating work until final admission.
        const atomicResident = !!residentReady && !residentReady.hasLiveSecrets && !residentReady.hasVolMounts
          && !volNeeds.minVolV && !sbx.worker && !startAdmissionEnabled() && !!poolReady
          && residentReady.hostId === sbx.hostId && residentReady.envVersion === sbx.envVersion
          && Date.now() - readyAt < 100;
        if (atomicResident && !(await poolEarly) && Date.now() - readyAt < 100) {
          const prepared = prepareStart(taken ?? sbx, true, residentReady!);
          try {
            const queued = await prepared.insertStartIfClaim(sqlExpr`
              ${startClaimHeld(claim)} AND deleted_at IS NULL
              AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token}`, {
                cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
                minSecretPolicyV, ...volNeeds,
              });
            if (queued) return finishStart(sbx.hostId);
            // No booking or command was taken. Capacity/policy/ownership can
            // change since the facts: retain the original relocation and late
            // token-fenced handoff instead of turning this miss into a refusal.
          } catch (e: any) {
            await dropStartClaim(id, claim).catch(() => false);
            console.warn(`[start] ${id}: atomic resident enqueue failed: ${e?.message ?? e}`);
            return c.json({ error: 'failed to queue sandbox start; retry later', code: 'start_enqueue_failed', state: 'stopped' }, 503);
          }
        }
        if (!volNeeds.minVolV) {
          earlyStartAsked = Date.now();
          earlyStart = prepareStart(taken ?? sbx, true);
        }
        sourceReservation ??= await reserveResidentStart(sbx.hostId, {
          cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
          gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, minSecretPolicyV, ...volNeeds,
        }, admitCtx);
        timing.mark('reserve');
        // The same anti-flap rule a stale IP refusal follows: a box that already
        // started on resume_flap_host_cap distinct hosts in 10 min stays put.
        if (!sourceReservation.ok && (await resumeHostHops(db, id)) < resumeFlapHostCap()) {
          capacityRefused = true;
          console.warn(`[start] ${id}: source host ${sbx.hostId} is full — re-placing from its S3 stop-snap`);
        }
      }
      const mustRelocate = !origAlive || ipConflict || capacityRefused || wedged || awayFromFleet || cpuIncompatibleHere;
      // /resume moves a box off its host its own way (an async migrate answering `migrating`).
      if (mustRelocate && asResume) {
        if (sourceReservation?.ok) await releaseCapacity(sbx.hostId!, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0);
        return handBack();
      }
      if (mustRelocate && (!refsFresh || !immutableRefs)) {
        await dropStartClaim(id, claim);
        return c.json({
          error: 'sandbox cannot start on its current host and its off-host memory snapshot is missing, stale, or not generation-bound',
          code: 'relocation_snapshot_unavailable', state: 'stopped',
        }, 503);
      }
      if (mustRelocate && fleetHost && fleetHost === sbx.hostId) {
        await dropStartClaim(id, claim);
        return c.json({ error: `this cell cannot start on the host Worker ${sbx.worker}'s cells run on right now, and on another host it could not reach them`,
          code: 'capacity', state: 'stopped', retry_after: 10 }, 503, { 'Retry-After': '10' });
      }
      if (mustRelocate) {
        rowMoved = true;
        let reservedTarget: string | null = null;
        try {
          // The stop-snap carries the guest IP; a host that already claims it
          // refuses the resume (guestIpPlacement.ts). Steer around those.
          let sched = await scheduleAvoidingGuestIp({
            cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
            gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
            region: normalizeToPublicRegion(sbx.region) ?? undefined,
            // Re-place onto a host that can RUN this backend, not merely fit it.
            runtime: sbx.runtime,
            family: origHost?.family || null,
            // ...and a host whose kernel offers every CPU feature the memory
            // image was taken with, or CH refuses the restore (cpuFeatures.ts).
            memoryImageCpuFeatures: imageCpu,
            minSecretPolicyV, ...volNeeds,
            // Without this the scheduler is free to hand back the very host we
            // are re-placing AWAY FROM, and it does: the host still has the
            // capacity and the template locality that make it the best score.
            // The box then gets a pointless S3 fetch_snap onto the host that
            // already had the snap, a log line claiming it was "re-placed"
            // (naming the same host), and a resume the host refuses again for
            // the identical reason. Verified on prod 2026-08-13 — node-4 both
            // sides of the move. /resume has carried this exclusion since the
            // same investigation; only /start was left without it.
            //
            // Always exclude the source once relocation is mandatory. A dead
            // host is already filtered by health, but the explicit exclusion
            // keeps a heartbeat race from handing it back while this request is
            // in flight. A conflicting live host is otherwise a top candidate.
            excludeHostIds: [sbx.hostId!],
            // This /start path has no rsync fallback: fetch_snap reads CAS refs
            // from S3. Filter capability before schedule() books capacity.
            requireS3Configured: true,
            ...await templateLocalityFor(sbx.templateId),
            capacityReconcileExcludeSandboxId: id,
            requiredVsockCid: sbx.vsockCid,
            ...(fleetHost ? { preferHostIds: [fleetHost] } : {}),
          }, sbx, 'start');
          // Only the Worker's host will do; anywhere else, the booking goes back.
          if (sched && fleetHost && sched.hostId !== fleetHost) {
            console.warn(`[start] ${id}: no room on ${fleetHost}, where Worker ${sbx.worker}'s cells run — not re-placed on ${sched.hostId}`);
            await releaseCapacity(sched.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
            sched = null;
          }
          if (!sched) {
            await dropStartClaim(id, claim);
            // Full here AND nowhere else fits: the same retryable answer as before.
            if (capacityRefused) {
              const refusal = sourceReservation?.refusal;
              const ra = refusal?.retryAfterS ?? 10;
              return c.json({ error: sbx.gpus
          ? `its host has no room right now for this sandbox and its ${sbx.gpus} GPU(s); it starts where its disk is`
          : 'host saturated — cannot start sandbox right now', code: 'capacity', state: 'stopped', retry_after: ra,
                ...(refusal ? { reason: refusal.reason, queued_ms: refusal.waitedMs } : {}) },
                503, { 'Retry-After': String(ra) });
            }
            return c.json({
              error: 'no compatible host currently has enough capacity to resume this sandbox',
              code: 'relocation_unavailable', state: 'stopped',
            }, 503);
          }
          reservedTarget = sched.hostId;
          const fetchCmd = await enqueueHostCommand({
            hostId: sched.hostId, sandboxId: id, op: 'sandbox.fetch_snap',
            payload: {
              sandboxId: id,
              refs: {
                rootfsManifestKey: sbx.snapRefsRootfsKey,
                rootfsSizeBytes:   sbx.snapRefsRootfsSize ?? 0,
                memManifestKey:    sbx.snapRefsMemKey,
                memSizeBytes:      sbx.snapRefsMemSize ?? 0,
                sidecarS3Key:      sbx.snapRefsSidecarKey ?? '',
				sidecarSizeBytes:  sbx.snapRefsSidecarSize ?? 0,
                s3Bucket:          sbx.snapRefsBucket ?? '',
                descriptorKey:     sbx.snapRefsDescriptorKey ?? '',
                descriptorETag:    sbx.snapRefsDescriptorEtag ?? '',
                generation:        sbx.snapRefsGeneration ?? '',
                captureToken:      sbx.snapCaptureToken ?? '',
              },
            },
          });
          handOffStartClaim(c); // queued: the fetch and startWhenRelocated own the claim
          const fetched = await waitForCommand(fetchCmd, relocationInlineWaitMs());
          if (fetched === null) {
            // Still running: keep the claim and the target booking and let
            // startWhenRelocated finish the hand-off when it lands. Giving the
            // claim back here made the next /start enqueue a NEW fetch_snap and
            // start the copy over (prod 2026-10-13: 53 s, 12 s, 4 s).
            reservedTarget = null;   // the waiter owns the booking now
            fireForget('start-after-relocation', startWhenRelocated(id, {
              fetchCmdId: fetchCmd, origHostId: sbx.hostId, targetHostId: sched.hostId, claim,
              size: { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb, gpus: sbx.gpus ?? 0 },
            }, auth));
            return c.json({
              id, state: 'starting', host_id: sbx.hostId, command_id: fetchCmd, code: 'relocating',
              message: 'copying the stateful snapshot to a replacement host — poll state or retry shortly',
            }, 202, { 'Retry-After': '10' });
          }
          if (fetched.status !== 'done') {
            await releaseCapacity(sched.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0);
            reservedTarget = null;
            await dropStartClaim(id, claim);
            return c.json({
              error: 'failed to copy the stateful snapshot to the replacement host',
              code: 'relocation_fetch_failed',
              state: 'stopped', command_id: fetchCmd,
            }, 503);
          }
          // Move the host pointer only if THIS request's claim still holds: the
          // state its claim wrote ('starting', or 'unarchiving' for an archived
          // box, which has no archive_s3_key and so relocates here) and its token.
          // The source keeps its copy until the target reports the box running,
          // and a start that fails there sends it back (relocationOrigin.ts). A
          // box that has not run since an earlier move keeps that first origin.
          const moved = await db.execute(sqlExpr`
            UPDATE ${sandboxes} SET host_id = ${sched.hostId}, error_message = NULL, relocation_origin_host_id = COALESCE(relocation_origin_host_id, ${sbx.hostId})
             WHERE id = ${id} AND host_id = ${sbx.hostId} AND deleted_at IS NULL AND state = ${claim.state}
               AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token}
            RETURNING id`) as unknown as unknown[];
          if (!moved.length) throw new Error('sandbox relocation claim changed before host handoff');
          reservedTarget = null; // the sandbox now owns schedule()'s booking
          invalidateSbx(id);
          console.warn(`[start] ${id}: re-placed on ${sched.hostId} from its S3 stop-snap `
            + `(${capacityRefused ? 'source host full' : wedged ? 'VMM wedged on source' : cpuIncompatibleHere ? 'source host lacks a CPU feature the image needs' : origAlive ? 'guest IP conflict' : 'host not ready'}) — resume stays stateful`);
        } catch (e: any) {
          if (reservedTarget) {
            await releaseCapacity(reservedTarget, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
          }
          await dropStartClaim(id, claim).catch(() => false);
          console.warn(`[start] ${id}: re-placement failed (${e?.message ?? e}); leaving on ${sbx.hostId}`);
          return c.json({
            error: 'sandbox relocation failed before start; retry later',
            code: 'relocation_failed', state: 'stopped',
          }, 503);
        }
      }
    }

    // Re-load to pick up a host_id rebind from the unarchive or relocation branch
    // above. Otherwise nothing has written this row since the read beside the
    // claim, and the tombstone re-check below still guards the claim itself.
    const [fresh] = rowMoved || !taken ? await db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(eq(sandboxes.id, id)).limit(1) : [taken];
    timing.mark('fresh');
    // Resuming re-enters the org resource pool (a stopped box had freed it). Check
    // before re-reserving host capacity. This box is already claimed 'starting' here, so
    // it IS in the running-sum — exclude it and add its size (others' total + this box).
    // On reject, roll the claim back to 'stopped' (mirrors the capacity-503 path below).
    {
      const pv = !rowMoved && fresh!.cpu === poolAsked.cpu && guestRamMb(fresh!) === poolAsked.ramMb && fresh!.diskGb === poolAsked.diskGb
        ? await poolEarly
        : await poolViolation(db, sbx.orgId, fresh!.cpu, guestRamMb(fresh!), fresh!.diskGb, id);
      timing.mark('pool');
      if (pv) {
        // A cross-host relocation has already been booked by schedule(). Same-
        // host starts have not called reserveCapacity yet. Give only the former
        // back before returning, otherwise a tenant pool refusal leaks fleet
        // capacity on the replacement host.
        if (fresh!.hostId !== sbx.hostId) {
          await releaseCapacity(fresh!.hostId!, fresh!.cpu, guestRamMb(fresh!), fresh!.diskGb, fresh!.gpus ?? 0);
        } else if (sourceReservation?.ok) {
          // ...and so does the source booking the capacity branch took early.
          await releaseCapacity(sbx.hostId!, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0);
        }
        await dropStartClaim(id, claim);
        if (asResume) return c.json(poolExceededBody(pv), 429); // /resume's own words for it
        return c.json({ error: `org resource pool exhausted — ${pv.used}/${pv.cap} ${poolUnit(pv.resource)} in use, starting this needs ${pv.adding} more. Stop some sandboxes or ask the operator to raise your tier.`, code: 'pool_exceeded', resource: pv.resource, used: pv.used, adding: pv.adding, cap: pv.cap }, 429);
      }
    }
    // Re-reserve the capacity that /stop released — fail-closed if the host is
    // now full (else the VM resumes and overcommits → host OOM). Skip when an
    // archived sandbox was rescheduled cross-host above: schedule() already
    // reserved on the new host (fresh.hostId != sbx.hostId means that happened).
    if (fresh!.hostId === sbx.hostId && !sourceReservation?.ok) {
      const res = sourceReservation ?? await reserveResidentStart(fresh!.hostId!, {
        cpu: fresh!.cpu, ramMb: guestRamMb(fresh!), diskGb: fresh!.diskGb,
        gpus: fresh!.gpus ?? 0, gpuType: fresh!.gpuType, minSecretPolicyV, ...volNeeds,
      }, admitCtx);
      timing.mark('reserve');
      // A host /resume does not book on: it resumes in place or moves the box its own way.
      if (!res.ok && asResume) return handBack();
      if (!res.ok) {
        // Roll the state claim back before 503ing. Returning with the row
        // left in 'starting' stranded the sandbox: no host command was ever
        // enqueued, and every retry hit the claim's 409 in_progress. Rolled
        // back to 'stopped' (not sbx.state) deliberately: a retryable
        // failed-start has intact disk and is startable, and an archived
        // sandbox that got here already unarchived successfully.
        await dropStartClaim(id, claim);
        // Say when to come back: without it the client retried every ~2.5 s
        // (prod 2026-10-15: 4,156 storms in 30 h, up to 881 503s on one box).
        // A refusal from the start queue (full, or its bounded wait ran out) says so.
        const ra = res.refusal?.retryAfterS ?? 10;
        // Logged: prod 2026-10-31's 118 of these in two minutes left no line
        // saying which host was full or why.
        console.warn(`[start] ${id}: host ${fresh!.hostId} has no room for ${fresh!.cpu}c/${fresh!.ramMb}MB`
          + `${res.refusal ? ` (${res.refusal.reason}, queued ${res.refusal.waitedMs} ms)` : ''} → 503 capacity, retry in ${ra} s`);
        return c.json({ error: sbx.gpus
          ? `its host has no room right now for this sandbox and its ${sbx.gpus} GPU(s); it starts where its disk is`
          : 'host saturated — cannot start sandbox right now', code: 'capacity', state: 'stopped', retry_after: ra,
          ...(res.refusal ? { reason: res.refusal.reason, queued_ms: res.refusal.waitedMs } : {}) },
          503, { 'Retry-After': String(ra) });
      }
    }
    // Carry snap_refs (CAS chunk manifests) so the host can fetch the rootfs +
    // memory snapshot from S3 when the local stop-snap dir is missing (host
    // restart lost the jaildir, a cleanup reaped it, or a cross-host land). Same
    // self-heal /resume already had; /start was the odd one out and hit
    // "read stop-meta: ENOENT" → failed-start whenever the local files were gone.
    // Admission can wait seconds. Do not carry an early policy snapshot across
    // a queued start: refresh after a long booking, as the old path did.
    const preparedStart = !rowMoved && earlyStart && Date.now() - earlyStartAsked < 100 ? earlyStart : prepareStart(fresh!);
    // RE-CHECK THE TOMBSTONE. The claim at the top of this route took
    // `deleted_at IS NULL`, but everything between there and here can WAIT:
    // sandbox.unarchive inline for up to UNARCHIVE_INLINE_WAIT_MS (45 s), and
    // sandbox.fetch_snap for the same again. A DELETE that lands inside that
    // window sets state='stopping' + deleted_at and enqueues sandbox.delete —
    // and an unconditional UPDATE here overwrites that tombstone, so the start
    // is queued BEHIND the delete against a sandbox that is being destroyed.
    //
    // Both of today's production error pages are this, and they are the only
    // two in 14 days (prod, 2026-09-02):
    //
    //   05:09:32 unarchive → 05:09:41 DELETE → 05:10:07 unarchive done,
    //   start enqueued 267 ms later → host ran the delete first →
    //     [failed_start] read stop-meta: open …/stop-snap/stop-meta.json: ENOENT
    //   06:57:47 unarchive → 06:58:02 DELETE → 06:58:23 unarchive done,
    //   start enqueued 282 ms later →
    //     [cmd_failed] guest IP 10.42.2.26 is already reserved on this host
    //
    // Which of the two errors comes out is a coin-toss on what the delete had
    // torn down by the time the start ran — the jaildir or only the address.
    // Neither is a defect worth a page: the sandbox is gone because its owner
    // asked for it to be gone. The defect is that we queued the start at all.
    //
    // Conditional on the claim states as well as the tombstone: this route owns
    // the row only while its own claim stands, and a stuck-'starting' reap or a
    // concurrent lifecycle transition means someone else owns it now. Same
    // shape as the migrate hand-off in /resume, which has always done this.
    //
    // BOTH claim states, because the atomic claim above lands the row on
    // 'unarchiving' for an archived box and 'starting' for every other one, and
    // sandbox.unarchive completes with a result and NO sandboxStateUpdate — so
    // nothing moves an unarchived row to 'starting' before this line. Matching
    // only 'starting' would refuse every archived start, which is precisely the
    // path that races a delete.
    // Keep the final hand-off explicit as insert(): the wait/claim source
    // guard recognises it, while the prepared command owns the atomic SQL.
    const handoffWhere = sqlExpr`${startClaimHeld(claim)} AND deleted_at IS NULL
      AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token}`;
    const startCommand = { insert: () => preparedStart.insertStartIfClaim(handoffWhere) };
    try {
      const queued = await startCommand.insert();
      timing.mark('owned');
      if (!queued) {
        await releaseCapacity(fresh!.hostId!, fresh!.cpu, guestRamMb(fresh!), fresh!.diskGb, fresh!.gpus ?? 0).catch(() => {});
        invalidateSbx(id);
        console.warn(`[start] ${id}: claim lost during unarchive/fetch wait (deleted or re-claimed) — not enqueueing start`);
        return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      }
      handOffStartClaim(c); // atomic claim + command committed; host owns it
    } catch (e: any) {
      // The atomic INSERT failed, so its claim refresh rolled back too. Release
      // only our original token; another lifecycle owner must remain untouched.
      await releaseCapacity(fresh!.hostId!, fresh!.cpu, guestRamMb(fresh!), fresh!.diskGb, fresh!.gpus ?? 0).catch(() => {});
      await dropStartClaim(id, claim).catch(() => false);
      console.warn(`[start] ${id}: failed to enqueue start on ${fresh!.hostId}: ${e?.message ?? e}`);
      // The boot's own refusal (an exclusive mount still held, mounts.ts
      // volMountsForCommand): said as it is, not as a failed enqueue.
      if (e instanceof VolConflict) return err(c, e.status, e.code, e.message, { ...e.extra, state: 'stopped' });
      return c.json({ error: 'failed to queue sandbox start; retry later', code: 'start_enqueue_failed', state: 'stopped' }, 503);
    }
    return finishStart(fresh!.hostId!);
  }))

  // In-place resize: change cpu / ram_mb / disk_gb of a STOPPED sandbox and
  // cold-boot it at the new size. This is deliberately a SEPARATE path from
  // /start (which --restores the stop-snap and is frozen at the old topology):
  // resize discards that snapshot and boots a fresh CH from the preserved
  // overlay, so the DISK survives but in-memory state does not (resize
  // = restart). Capacity for the new size is reserved here
  // fail-closed; the old reservation was released by /stop. disk_gb can only
  // grow (offline resize2fs never shrinks). Sandbox must be stopped — we 409
  // a running one rather than silently rebooting it under the user.
  .post('/:id/resize', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      cpu:     z.number().int().min(1).max(GPU_CPU_MAX).optional(),
      ram_mb:  z.number().int().min(128).max(GPU_RAM_MAX_MB).optional(),
      disk_gb: z.number().int().min(1).max(ROOT_DISK_SCHEMA_MAX_GB).optional(),
      // The size this sandbox's disk may grow to by itself when it is nearly
      // full (diskGrow.ts autogrowMaxGb); 0 turns that off.
      disk_autogrow_max_gb: z.number().int().min(0).max(ROOT_DISK_SCHEMA_MAX_GB).optional(),
    }).parse(await c.req.json());
    if (body.cpu == null && body.ram_mb == null && body.disk_gb == null && body.disk_autogrow_max_gb == null) {
      return err(c, 400, 'bad_request', 'provide at least one of cpu, ram_mb, disk_gb, disk_autogrow_max_gb');
    }
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // A burst RAM sandbox (sandboxes.burst_ram_mb, limits.org_overrides[org].sandboxBurstRamMb) has a guest of more
    // RAM than its ram_mb: a cpu or ram_mb change would size the VM, its host booking and its bill from the RAM it
    // asked for, under the guest it has. Refused; its disk still grows.
    if (sbx.burstRamMb && (body.cpu != null || body.ram_mb != null)) {
      return err(c, 409, 'burst_ram_resize_unsupported',
        `this sandbox was created with burst RAM (a ${sbx.burstRamMb} MB guest for ram_mb ${sbx.ramMb}): its cpu and ram_mb cannot be resized; create a sandbox of the size you need instead`,
        { burst_ram_mb: sbx.burstRamMb, ram_mb: sbx.ramMb });
    }
    // A sandbox whose root disk is a volume: its disk grows live into the
    // device it booted on (diskGrow.ts), or at its next start.
    const rootVol = await (await import('../vol/rootVolume')).isRootSandbox(id);
    if (body.cpu != null) {
      const cpuMax = overCpuSchemaMax(body.cpu, sbx.gpus ?? 0);
      if (cpuMax != null) {
        return err(c, 400, 'spec_over_tier_cap', `cpu=${body.cpu} is past the most vCPUs this sandbox can have (${cpuMax})`, { field: 'cpu', requested: body.cpu, cap: cpuMax });
      }
    }
    if (body.ram_mb != null) {
      const ramMax = overRamSchemaMax(body.ram_mb, rootVol, sbx.gpus ?? 0);
      if (ramMax != null) {
        return err(c, 400, 'spec_over_tier_cap', `ram_mb=${body.ram_mb} is past the largest memory this sandbox can have (${ramMax} MB)`, { field: 'ram_mb', requested: body.ram_mb, cap: ramMax });
      }
    }
    if (body.disk_gb != null) {
      const diskMax = overDiskSchemaMax(body.disk_gb, rootVol);
      if (diskMax != null) {
        return err(c, 400, 'spec_over_tier_cap', `disk_gb=${body.disk_gb} is past the largest disk this sandbox can have (${diskMax} GB)`, { field: 'disk_gb', requested: body.disk_gb, cap: diskMax });
      }
    }
    if (body.disk_autogrow_max_gb != null) {
      const cap = rootVol ? rootDiskCapGb(sbx.orgId) : orgSpecLimits(sbx.orgId).maxDiskGb;
      if (body.disk_autogrow_max_gb > cap) {
        return err(c, 400, 'spec_over_tier_cap', `disk_autogrow_max_gb=${body.disk_autogrow_max_gb} exceeds your plan's per-sandbox disk limit (${cap})`, { field: 'disk_autogrow_max_gb', requested: body.disk_autogrow_max_gb, cap });
      }
      await db.execute(sqlExpr`
        UPDATE ${sandboxes}
           SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('diskAutogrow', jsonb_build_object('maxGb', ${body.disk_autogrow_max_gb}::int))
         WHERE id = ${id} AND deleted_at IS NULL`);
      invalidateSbx(id);
      if (body.cpu == null && body.ram_mb == null && (body.disk_gb == null || body.disk_gb === sbx.diskGb)) {
        await audit(auth, 'sandbox.resize', `${id} disk autogrow up to ${body.disk_autogrow_max_gb}g`, c);
        return c.json({ id, state: sbx.state, cpu: sbx.cpu, ram_mb: sbx.ramMb, disk_gb: sbx.diskGb, disk_autogrow_max_gb: body.disk_autogrow_max_gb, applies_at: 'now' });
      }
    }
    // resize cold-boots from the sandbox's OWN overlay (rootfs), so it works on
    // any box whose disk is intact — not just a cleanly-stopped one. A
    // 'failed-start' box (a resume whose stop-snap was lost, or a boot that
    // crashed) is otherwise PERMANENTLY STRANDED: it can't /start (no snapshot to
    // resume) and, pre-this, couldn't /resize either. Allow it so a cold boot
    // from the intact overlay recovers the workspace instead of stranding it.
    // A RUNNING box grows its disk live (diskGrow.ts) and changes cpu/ram_mb
    // live when its VM booted with room for it (liveResize.ts); anything else
    // needs it stopped first. Decided below, after the same caps every resize
    // is held to.
    const live = sbx.state === 'running';
    const computeChange = (body.cpu != null && body.cpu !== sbx.cpu) || (body.ram_mb != null && body.ram_mb !== sbx.ramMb);
    // PT_LIVE_RESIZE off on the box's host (the default): the answer a running
    // box always got, before any cap, billing or host work (liveResize.ts
    // hostLiveResizeEnabled).
    if (live && computeChange) {
      const noGpu = gpuUnsupported(sbx, 'Changing cpu or ram_mb while it runs', 'Stop it, then resize.');
      if (noGpu) return c.json(noGpu, 409);
      const { hostLiveResizeEnabled, hostMetadataOf } = await import('../liveResize');
      if (!sbx.hostId || !hostLiveResizeEnabled(await hostMetadataOf(sbx.hostId), rootVol)) {
        return err(c, 409, 'sandbox_not_resizable', 'a running sandbox can only grow disk_gb; stop it to change cpu or ram_mb', { state: sbx.state });
      }
    }
    if (!live && sbx.state !== 'stopped' && sbx.state !== 'failed-start') {
      return err(c, 409, 'sandbox_not_resizable', `resize requires a running, stopped or failed-start sandbox (state=${sbx.state})`, { state: sbx.state });
    }
    // Credit gate. /resize is a full COLD BOOT (it claims stopped -> starting,
    // reserves capacity and enqueues sandbox.resize_boot), so leaving it ungated
    // made it a general-purpose "start my stopped box at $0" primitive: a customer
    // the negative-balance reaper had just stopped could bring every box back by
    // "resizing" it. Same posture as /start — no admin skip, because the edge
    // proxy's auto-resume holds ADMIN_TOKEN and must not be able to undo a stop.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = await creditGateBlockReason(sbx.orgId);
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return err(c, 402, 'insufficient_credits', 'insufficient credits — add credits to resize sandboxes');
    }
    if (sbx.gpus) {
      const noAccess = await gpuAccessRefusal(sbx);
      if (noAccess) return c.json(noAccess, 403);
    }
    const newCpu  = body.cpu     ?? sbx.cpu;
    const newRam  = body.ram_mb  ?? sbx.ramMb;
    const newDisk = body.disk_gb ?? sbx.diskGb;
    // The RAM the box boots with, books on its host and counts in the org's pool: newRam, or a burst RAM sandbox's
    // burst_ram_mb above it (its cpu and ram_mb cannot change, above: only its disk grows, and its burst is kept).
    const bootRam = guestRamMb({ ramMb: newRam, burstRamMb: sbx.burstRamMb });
    // A same-size request is a no-op for a stopped box, but for a failed-start
    // box it's a valid RECOVERY: cold-boot the intact overlay at the same size to
    // un-strand it. So only reject the no-op when the box is already stopped.
    if ((live || sbx.state === 'stopped') && newCpu === sbx.cpu && newRam === sbx.ramMb && newDisk === sbx.diskGb) {
      return err(c, 400, 'no_change', 'resize is a no-op — requested size equals current size');
    }
    // disk can only grow: the host grows the ext4 offline (resize2fs), which
    // can't shrink a populated fs without risking data loss.
    if (newDisk < sbx.diskGb) {
      return err(c, 400, 'disk_shrink_unsupported', `disk_gb can only grow (current ${sbx.diskGb})`, { current_disk_gb: sbx.diskGb });
    }
    // Global per-sandbox floor (same as create) — a resize can't shrink below it.
    const under = belowSpecMin(newCpu, newRam, newDisk);
    if (under) return err(c, 400, 'spec_below_minimum', `${under.field}=${under.value} is below the minimum (${under.min}) a sandbox may be`, { field: under.field, requested: under.value, minimum: under.min });
    // Floor at the template minimums (same as create — a template can declare a
    // minimum cpu/ram it needs to boot).
    const [tpl] = await db.select().from(templates).where(eq(templates.id, sbx.templateId!)).limit(1);
    if (!tpl) return err(c, 409, 'template_missing', 'sandbox template no longer exists; cannot resolve kernel for cold boot');
    if (tpl.defaultCpu && newCpu < tpl.defaultCpu) {
      return err(c, 400, 'below_template_minimum', `cpu ${newCpu} is below the template minimum (${tpl.defaultCpu})`, { minimum: tpl.defaultCpu });
    }
    if (tpl.defaultRamMb && newRam < tpl.defaultRamMb) {
      return err(c, 400, 'below_template_minimum', `ram_mb ${newRam} is below the template minimum (${tpl.defaultRamMb})`, { minimum: tpl.defaultRamMb });
    }
    // Per-sandbox SIZE ceiling for the org's tier — same cap as create, so a resize
    // can't grow a box past the tier limit (admins bypass).
    if (auth.role !== 'admin') {
      const over = overSpecCap(auth.orgId, newCpu, newRam, newDisk, rootVol);
      if (over) return err(c, 400, 'spec_over_tier_cap', `${over.field}=${over.value} exceeds your plan's per-sandbox limit (${over.cap})`, { field: over.field, requested: over.value, cap: over.cap });
      // An API runner VM is also held to its runner size limit (apiRunnerCaps), as its
      // create is (runners/apiRunners.ts apiRunnerAdmission): a resize cannot grow it past.
      const runnerMax = isApiRunner(sbx.metadata) ? apiRunnerCaps(sbx.orgId).maxVcpu : null;
      if (runnerMax !== null && newCpu > runnerMax && newCpu > sbx.cpu) {
        return err(c, 403, 'runner_size_over_cap', `a runner of ${newCpu} vCPUs is over this organization's runner limit (${runnerMax} vCPUs); ask support to raise it`, { field: 'cpu', requested: newCpu, cap: runnerMax });
      }
    }
    {
      // Growing + booting this box re-enters the org pool at its NEW size (it's stopped
      // now, so not yet counted — exclude it defensively and add the new size).
      // Every role: an admin resize can starve the region too (orgPool.ts).
      const pv = await poolViolation(db, sbx.orgId, newCpu, bootRam, newDisk, id);
      if (pv) return c.json(poolExceededBody(pv), 429);
    }
    // Live cpu/ram resize of a running box (liveResize.ts): reserve the delta,
    // resize the VM in place, settle billing at the old size. A VM that cannot
    // (booted without headroom, past its maximum, an old guest or host) gets
    // the answer it always got, plus what to do instead.
    if (live && computeChange) {
      if (newDisk !== sbx.diskGb) {
        return err(c, 400, 'one_live_change', 'change cpu/ram_mb and disk_gb of a running sandbox in separate /resize requests');
      }
      const { resizeRunningCompute } = await import('../liveResize');
      const r = await resizeRunningCompute({
        id, orgId: sbx.orgId, hostId: sbx.hostId!, cpu: sbx.cpu, ramMb: sbx.ramMb,
        diskGb: sbx.diskGb, createdBy: sbx.createdBy ?? null,
      }, newCpu, newRam);
      invalidateSbx(id);
      if (r.ok) {
        await audit(auth, 'sandbox.resize', `${id} ${sbx.cpu}c/${sbx.ramMb}m -> ${r.cpu}c/${r.ramMb}m live${r.partial ? ` (asked ${newCpu}c/${newRam}m)` : ''}`, c);
        return c.json({
          id, state: 'running', cpu: r.cpu, ram_mb: r.ramMb, disk_gb: sbx.diskGb, host_id: sbx.hostId,
          applies_at: 'now',
          requested: { cpu: newCpu, ram_mb: newRam },
          partial: r.partial,
          live: {
            max_cpu: r.maxCpu ?? null, max_ram_mb: r.maxRamMb ?? null,
            guest_cpus_online: r.guestCpusOnline ?? null, guest_mem_total_mb: r.guestMemTotalMb ?? null,
            // A shrink that stopped short of the request because the guest
            // is using the memory (it never takes memory in use).
            in_use_mb: r.inUseMb ?? null,
          },
        });
      }
      if (r.code === 'live_resize_unsupported') {
        return err(c, 409, 'sandbox_not_resizable',
          `this running sandbox cannot change cpu or ram_mb live (${r.reason}); stop it, then resize`,
          {
            state: sbx.state,
            live_resize: { supported: false, reason: r.reason },
            // What the client can do instead: stop, then /resize. A root-volume
            // box takes the new size at its next start; any other box is
            // cold-booted at it by the /resize itself.
            hint: {
              action: 'stop_then_resize',
              applies_at: rootVol ? 'next_start' : 'restart',
              steps: [`POST /v1/sandboxes/${id}/stop`, `POST /v1/sandboxes/${id}/resize`],
            },
          });
      }
      if (r.code === 'live_resize_pending') {
        return c.json({ id, state: 'running', code: r.code, message: r.message, applies_at: 'pending', requested: { cpu: newCpu, ram_mb: newRam } }, 202);
      }
      const status = r.code === 'capacity' ? 503 : r.code === 'operation_in_progress' ? 409 : 500;
      return err(c, status, r.code, r.message);
    }
    // A root-volume sandbox holds nothing on a host while stopped and every
    // start is a cold boot: cpu and ram take effect at the next start. Its
    // disk grows live while it runs (into the device it booted on), or at its
    // next start (diskGrow.ts).
    if (rootVol) {
      if (live) return await growRootDiskLive(c, auth, sbx, newDisk);
      if (newDisk !== sbx.diskGb) {
        const { growStoppedRootDisk } = await import('../diskGrow');
        if (!await growStoppedRootDisk(id, sbx.diskGb, newDisk, { cpu: newCpu, ramMb: newRam })) {
          return err(c, 409, 'operation_in_progress', 'sandbox is no longer stopped (concurrent start?)');
        }
        invalidateSbx(id);
        await audit(auth, 'sandbox.resize', `${id} ${sbx.cpu}c/${sbx.ramMb}m/${sbx.diskGb}g -> ${newCpu}c/${newRam}m/${newDisk}g at next start`, c);
        return c.json({ id, state: sbx.state, cpu: newCpu, ram_mb: newRam, disk_gb: newDisk, applies_at: 'next_start' });
      }
      const upd = await db.execute(sqlExpr`
        UPDATE ${sandboxes} SET cpu = ${newCpu}, ram_mb = ${newRam}
         WHERE id = ${id} AND state IN ('stopped','failed-start','archived') AND deleted_at IS NULL RETURNING id`);
      if (!(upd as any[]).length) return err(c, 409, 'operation_in_progress', 'sandbox is no longer stopped (concurrent start?)');
      invalidateSbx(id);
      await audit(auth, 'sandbox.resize', id, c);
      return c.json({ id, state: sbx.state, cpu: newCpu, ram_mb: newRam, disk_gb: newDisk, applies_at: 'next_start' });
    }
    if (live) {
      const { growRunningDisk, liveGrowRefusal } = await import('../diskGrow');
      const refused = liveGrowRefusal(sbx.metadata);
      if (refused) {
        return err(c, 409, 'disk_grow_unsupported', `this sandbox cannot grow its disk while running (${refused}); stop it and resize`);
      }
      const r = await growRunningDisk({
        id, orgId: sbx.orgId, hostId: sbx.hostId!, cpu: sbx.cpu, ramMb: sbx.ramMb,
        diskGb: sbx.diskGb, createdBy: sbx.createdBy ?? null,
      }, newDisk, 'api');
      invalidateSbx(id);
      if (!r.ok) return err(c, r.code === 'capacity' ? 503 : 409, r.code, r.message);
      await audit(auth, 'sandbox.resize', `${id} disk ${sbx.diskGb}g -> ${newDisk}g live`, c);
      return c.json({ id, state: 'running', cpu: sbx.cpu, ram_mb: sbx.ramMb, disk_gb: newDisk, host_id: sbx.hostId, applies_at: 'now' });
    }
    // Atomically claim stopped|failed-start → starting so a concurrent /start or
    // /resize can't both reserve capacity + boot (same race the /start claim guards).
    // The claim's token and the state it came from: a refusal below gives back
    // exactly this claim, to exactly that state (a failed-start box refused
    // capacity stays failed-start), and writes nothing if a DELETE took the row.
    const claimStatement = sqlExpr`
      WITH prev AS (SELECT state FROM ${sandboxes} WHERE id = ${id})
      UPDATE ${sandboxes} SET state = 'starting', lifecycle_claimed_at = NOW()
       WHERE id = ${id} AND state IN ('stopped','failed-start') AND deleted_at IS NULL
       RETURNING id, extract(epoch from lifecycle_claimed_at)::text AS claim_token, (SELECT state FROM prev) AS prev_state`;
    const gpuClaim = sbx.gpus ? await claimWithinGpuLimit(sbx, claimStatement) : undefined;
    if (gpuClaim?.refusal) return c.json(poolExceededBody(gpuClaim.refusal), 429);
    const claimed = gpuClaim?.claimed ?? await db.execute(claimStatement);
    if (!(claimed as any[]).length) return err(c, 409, 'operation_in_progress', 'sandbox is no longer stopped/failed-start (concurrent start/resize?)');
    const resizeClaim: StartClaim = { state: 'starting', token: (claimed as any[])[0].claim_token };
    const resizeFrom: SandboxState = (claimed as any[])[0].prev_state === 'failed-start' ? 'failed-start' : 'stopped';
    // The claim moved stopped → starting, so the cached row is stale from here
    // on. Every other branch of this handler invalidates, but they are all
    // FAILURE branches: on the path where the resize actually succeeds nothing
    // did, and /exec kept serving a 'stopped' row (and the pre-resize cpu/ram)
    // until some unrelated write happened to evict it.
    invalidateSbx(id);
    // Reserve the NEW capacity on the sandbox's host. Fail-closed: revert to
    // stopped so the user can pick a smaller size or another time.
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(id);
    const volNeeds = await sandboxMountPlacement(id);
    const ok = await reserveCapacity(sbx.hostId!, {
      cpu: newCpu, ramMb: bootRam, diskGb: newDisk,
      gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, minSecretPolicyV, ...volNeeds,
    });
    if (!ok) {
      await dropStartClaim(id, resizeClaim, resizeFrom);
      return err(c, 503, 'capacity', `host saturated — cannot resize to ${newCpu}c/${newRam}m right now`);
    }
    // Persist the new size, then enqueue the cold boot. If anything here throws
    // (DB / enqueue), we'd otherwise leak the just-reserved capacity AND leave
    // the row stuck in 'starting' at the new size with no command to run. So on
    // failure, release the new reservation and revert the row to its prior size
    // + 'stopped' so the sandbox is exactly as it was before /resize.
    try {
      // SETTLE AT THE OLD SHAPE FIRST.
      //
      // The UPDATE below rewrites cpu/ram_mb/disk_gb IN PLACE, and the meter
      // prices an interval from the row as it reads it — so up to MAX_SAMPLE_SECS
      // of storage that was accrued on the OLD disk would be priced at the new
      // one on the next sample. disk_gb can only grow (the shrink is refused
      // above), so that error only ever went one way: the customer overpaid.
      //
      // computeUntil is false and not a judgement call: /resize accepts only a
      // stopped or failed-start box and the claim above has already moved it to
      // 'starting', none of which is a compute state. This is a storage-only
      // flush, closing the old-shape storage segment at the old price.
      try {
        const flush = await finalizeInterval({
          spec: { sandboxId: id, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
                  cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
          endAt: new Date(),
          computeUntil: false,
          terminal: false,
        });
        // A deferral leaves the OLD-shape storage unsettled while the UPDATE
        // below rewrites disk_gb, so those seconds re-price at the new disk on
        // the next flush — the very over-bill this call exists to prevent, and
        // silent until now.
        if (flush.deferred) {
          noteDeferredSettlement(id, 'resize');
        } else if (flush.billed) {
          console.log(`[billing] resize flush ${id} storage=${flush.storageSecs}s at ${sbx.diskGb}g ` +
                      `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
        }
      } catch (e: any) {
        // Non-fatal: a resize that cannot be metered must still resize. The
        // watermark rolled back with the failure, so the interval stays open and
        // will be settled at the NEW disk_gb — an over-bill bounded by one
        // sample window, which is the pre-existing behaviour, not a new one.
        console.error(`[billing] resize flush FAILED for ${id} — old-shape storage will re-price: ${e?.message ?? e}`);
      }
      // Persist the new size AND stash the prior size under metadata.resize_prev.
      // If the cold boot fails, the heartbeat completion handler reads this to
      // revert the sandbox to its old size + 'stopped' (recoverable) instead of
      // stranding it in failed-start with a now-mismatched row.
      // The cold boot also gives the root filesystem a journal that can grow
      // online (host-agent rootfs_journal.go), so a live grow refused before
      // it (diskGrow.unsupported) may be tried again.
      //
      // With its boot, and only on the claim this request took. A resize held up
      // past the claim's grace finds the row given back by the reconciler: its GPUs
      // may be another box's by then, so nothing is written and nothing boots.
      const queued = await db.transaction(async (tx) => {
        const ours = await tx.execute(sqlExpr`
          UPDATE ${sandboxes}
             SET cpu = ${newCpu}, ram_mb = ${newRam}, disk_gb = ${newDisk},
                 metadata = (COALESCE(metadata, '{}'::jsonb) - 'diskGrow') || jsonb_build_object(
                   'resize_prev', jsonb_build_object('cpu', ${sbx.cpu}::int, 'ramMb', ${sbx.ramMb}::int, 'diskGb', ${sbx.diskGb}::int))
           WHERE id = ${id} AND state = 'starting' AND host_id = ${sbx.hostId} AND deleted_at IS NULL
             AND extract(epoch from lifecycle_claimed_at)::text = ${resizeClaim.token}
          RETURNING id`) as unknown as unknown[];
        if (!ours.length) return false;
        await enqueueHostCommand({
          hostId: sbx.hostId!, sandboxId: id, op: 'sandbox.resize_boot',
          payload: {
            sandboxId: id, cpu: newCpu, ramMb: bootRam, diskGb: newDisk, gpus: sbx.gpus ?? 0,
            vsockCid: sbx.vsockCid, kernelPath: tpl.kernelPath,
            // A resize's restart is a cold boot: the org's burst vCPUs for its template, as its create had (seedBaker.ts).
            ...burstColdPayloadFor(sbx.orgId, tpl, newCpu, sbx.gpus, (sbx as any).runtime),
          },
        }, tx);
        return true;
      });
      if (!queued) {
        await releaseCapacity(sbx.hostId!, newCpu, bootRam, newDisk, sbx.gpus ?? 0).catch(() => {});
        invalidateSbx(id);
        return err(c, 409, 'operation_in_progress', 'the resize took too long and its claim was given up; the sandbox keeps its size, resize it again');
      }
      wakeHost(sbx.hostId!);
    } catch (e: any) {
      await releaseCapacity(sbx.hostId!, newCpu, bootRam, newDisk, sbx.gpus ?? 0).catch(() => {});
      await transitionSandboxState(db, id, {
        from: 'starting', to: resizeFrom, claimToken: resizeClaim.token,
        set: { cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
      }).catch(() => false);
      invalidateSbx(id);
      return err(c, 500, 'resize_failed', `could not enqueue resize: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    await audit(auth, 'sandbox.resize', `${id} ${sbx.cpu}c/${sbx.ramMb}m/${sbx.diskGb}g -> ${newCpu}c/${newRam}m/${newDisk}g`, c);
    return c.json({ id, state: 'starting', cpu: newCpu, ram_mb: newRam, disk_gb: newDisk, host_id: sbx.hostId });
  })

  // ── snapshots ──
  .post('/:id/snapshot', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // A snapshot is an expensive host disk+memory operation. Cap per-sandbox so
    // a client can't spam them and starve other tenants' I/O on the shared host
    // (exec + spawn are likewise rate-limited). Per-sandbox keys keep legit
    // multi-sandbox automation unaffected — each sandbox gets its own bucket;
    // burst 5 then 1/s is far above any real snapshot cadence.
    if (auth.role !== 'admin' && !rateAllow(`snapshot:${id}`, 1, 5)) {
      return c.json({ error: 'snapshot rate limit exceeded for this sandbox; slow down', code: 'rate_limited' }, 429);
    }
    // flags.snapshot_route_fast: the reads below go out together, one round trip instead of four, and are
    // read in the same order with the same refusals (snapshotReadsAhead). An admin, or a caller acting
    // across orgs, keeps the path below as it was.
    const ahead = auth.role !== 'admin' && !isCrossOrgActor(auth) && snapshotRouteFastEnabled(auth.orgId)
      ? snapshotReadsAhead(auth, id) : null;
    // Optional secret scrub flags. Default: preserve everything (fork-faithful).
    // Pass {scrub_env: [...], clear_tmp: true, clear_ssh_keys: true} to wipe
    // before the memory image is taken — useful when publishing a snapshot as
    // a shared template. Same semantics as E2B's prepare-snapshot
    // hook; see SECURITY.md §"Fork & snapshot secret behaviour".
    const body = await c.req.json().catch(() => ({})) as {
      scrub_env?: string[]; clear_tmp?: boolean; clear_ssh_keys?: boolean;
    };
    const { sbx } = ahead ? { sbx: await ahead.sbx } : await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const noGpu = gpuUnsupported(sbx, 'A snapshot', 'Stop it, or back it up with POST /backup: both keep its disk.');
    if (noGpu) return c.json(noGpu, 409);
    // Prepaid-credit gate, as fork and clone have. A user snapshot bills its
    // bytes by the hour until it is deleted (snapshotMetering.ts), and the
    // sandbox it is taken from is a RUNNING one: an org at $0 inside the
    // reaper's grace window could otherwise keep adding stored bytes, billed
    // long after the reaper stops its boxes, for that whole hour. Gated on the
    // sandbox's org, which the snapshot bills; admin exempt, like fork.
    const snapGate = auth.role !== 'admin' && await (ahead && sbx.orgId === auth.orgId ? ahead.credit : creditGateBlockReason(sbx.orgId));
    if (snapGate === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (snapGate === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (snapGate === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to snapshot sandboxes', code: 'insufficient_credits' }, 402);
    }
    if (sbx && await (ahead ? ahead.rootVolume : (await import('../vol/rootVolume')).isRootSandbox(sbx.id))) {
      return err(c, 409, 'root_volume', 'a memory snapshot is not available for a sandbox whose root disk is a volume: fork it (POST /fork) or fork its root volume');
    }
    if (sbx && await (ahead ? ahead.exclusiveMount : (await import('../vol/rootVolume')).liveExclusiveMount(sbx.id))) {
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('a memory snapshot', 'its restore would bring back the volume as it was then; fork or tag the volume instead');
      return err(c, e.status, e.code, e.message, e.extra);
    }
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);

    // flags.snapshot_warm_capture: the host captures a warm image of this snapshot's disk at the RAM a create from
    // it will boot at (host-agent snapshot_warm.go warmCaptureRam), because the image restores at that RAM only. For a
    // burst RAM sandbox that is the RAM it asked for, not the burst RAM its guest has and its snapshot records
    // (diskCopyRam: prod us-east 2026-12-24, images of a 1 GiB ask under a 16 GiB burst would be captured at
    // 16384 MiB for creates that boot at 1024). Read only for a burst RAM sandbox, and only with the flag on: every
    // other snapshot command is what it was.
    const copyRamMb = cfgBool(K.SNAPSHOT_WARM_CAPTURE) && sbx.hostId
      ? (await diskCopyRam(sbx, sbx.hostId)).payload.ramMb : undefined;

    const snapId = `snap_${ulid()}`;
    // Decided once, here: both inserts of the row (below and hosts.ts) read it,
    // the other from the command payload, so a setting flipped mid-snapshot
    // cannot give one snapshot two answers (snapshotsDurable.ts). Only on a host
    // whose agent keeps durable snapshots: an older one would delete the dir. The
    // host read runs only for an org with the setting.
    const capturedDurable = durableSnapshotsEnabled(sbx.orgId) && !!sbx.hostId
      && await hostKeepsDurableSnapshots(db, sbx.hostId);
    let capture: { cmdId: string; hostId: string };
    let expecting: string | null = null;
    try {
      capture = await db.transaction(async (tx) => {
        // flags.snapshot_route_fast: the count goes out with the lock, on this transaction's connection and
        // BEHIND it (inOrder puts them on the wire in this order; Promise.all over a lazy builder and a started
        // tx.execute did not), so the server runs it only once the lock is held and it sees a capture another
        // request committed while this one waited. The sandbox's org never changes: the row read above names it.
        const [[locked], counted] = ahead
          ? await Promise.all(inOrder(tx, [
              tx.select({ deletedAt: sandboxes.deletedAt, state: sandboxes.state, hostId: sandboxes.hostId, orgId: sandboxes.orgId })
                .from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update'),
              userSnapshotCountQuery(id, sbx.orgId),
            ])).then(([lockRows, countRows]) => [lockRows as Array<{ deletedAt: Date | null; state: string; hostId: string | null; orgId: string }>, userSnapshotCounts(countRows)] as const)
          : [await tx.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update'), null];
        if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) {
          throw new AdmissionConflictError('sandbox_not_running', 'sandbox is no longer running');
        }
        // How many a sandbox and an org may hold (snapshotLimits.ts). Counted
        // under the row lock, so concurrent POSTs on this sandbox see each
        // other's queued captures. Admin exempt, like the rate limit above.
        if (auth.role !== 'admin') {
          const over = snapshotLimitRefusal(counted ?? await countUserSnapshots(tx, id, locked.orgId));
          if (over) throw new SnapshotLimitError(over);
        }
        const cmdId = await enqueueHostCommand({
          hostId: locked.hostId,
          sandboxId: id,
          op: 'sandbox.snapshot',
          payload: {
            sandboxId: id, snapshotId: snapId,
            // Marks a user snapshot for the snapshot storage meter. The fork
            // path enqueues the same op without it, so the completion handler
            // (hosts.ts), which also inserts the row, can tell the two apart.
            snapshotKind: 'user',
            durable: capturedDurable ? true : undefined,
            copyRamMb,
            scrubEnv: body.scrub_env && body.scrub_env.length ? body.scrub_env : undefined,
            clearTmp: body.clear_tmp === true ? true : undefined,
            clearSshKeys: body.clear_ssh_keys === true ? true : undefined,
          },
        }, tx);
        // flags.snapshot_route_fast: before the command can be seen, so no completion can come first.
        if (ahead) expectSnapshotRecord(expecting = cmdId);
        return { cmdId, hostId: locked.hostId };
      });
    } catch (error) {
      if (expecting) takeSnapshotRecorded(expecting);
      if (error instanceof AdmissionConflictError) return c.json({ error: error.message, code: error.code }, 409);
      if (error instanceof SnapshotLimitError) return c.json(error.body, 409);
      throw error;
    }
    wakeHost(capture.hostId);
    const cmdId = capture.cmdId;
    // hosts.complete_pipelined_snapshot: its report may commit in one round trip (snapshotCaptureHint.ts).
    if (completePipelinedSnapshotEnabled(sbx.orgId)) noteSnapshotCapture(cmdId, { sandboxId: id, snapshotId: snapId, hostId: capture.hostId, orgId: sbx.orgId, kind: 'user', durable: capturedDurable });

    // Synchronous-ish: poll for completion. Kortix 8 GiB snapshots clock
    // 80-90 s in practice (memory dump + reflink + manifest hash); we
    // wait up to 180 s before returning a "still in progress" code.
    // The hosts.ts complete handler INSERTs the snapshots row on its own
    // (`ON CONFLICT DO NOTHING`), so if we time out here the snapshot
    // still gets recorded — caller polls /v1/sandboxes/:id/snapshots
    // and finds it under the snap_id we returned.
    // flags.snapshot_route_fast: a completion in this process says when it committed the row with the done.
    let cmd: Awaited<ReturnType<typeof waitForCommand>>;
    let recordedHere = false;
    try {
      cmd = await waitForCommand(cmdId, 180_000);
    } finally {
      if (ahead) recordedHere = takeSnapshotRecorded(cmdId);
    }
    if (cmd?.status === 'done' && recordedHere) {
      // The row went in with the done that woke this wait (hosts.ts, either path): nothing to insert, and
      // snapshot.created fired from there. The audit row's INSERT starts as the answer leaves and is not
      // waited for, as /expose and PATCH /:id write theirs: a crash between the 200 and that INSERT loses it.
      const r = (cmd.result ?? {}) as any;
      fireForget('audit', audit(auth, 'sandbox.snapshot', id, c));
      return c.json({ id: snapId, sandbox_id: id, size_bytes: r.sizeBytes ?? 0, took_ms: r.tookMs ?? 0, signed: !!String(r.manifestHash ?? '') });
    }
    if (cmd?.status === 'done') {
      const r = (cmd.result ?? {}) as any;
      const { sign: sigSign } = await import('../snapshotSig');
      const { snapshotMeterFields } = await import('../snapshotMetering');
      const manifestHash = String(r.manifestHash ?? '');
      const sizeBytes = r.sizeBytes ?? 0;
      const envelope = manifestHash
        ? sigSign({
            v: 1, sandbox_id: id, snapshot_id: snapId,
            manifest_hash: manifestHash, size_bytes: sizeBytes,
            ts: Math.floor(Date.now() / 1000),
          })
        : null;
      // Upsert so we don't fight the hosts.ts complete handler if it
      // wrote first (race-safe in either order). It almost always did: it
      // writes the row in the commit that makes the command done, which is
      // what woke this wait. Whichever insert gets the row back fires
      // snapshot.created, so the snapshot fires once (snapshotWebhooks.ts).
      const inserted = await db.insert(snapshots).values({
        id: snapId,
        sandboxId: id,
        manifestKey: r.path ?? `local://${id}/${snapId}`,
        manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
        sizeBytes,
        ...snapshotMeterFields(r, true),
        ...snapshotPlacementFields(capture.hostId, capturedDurable),
      }).onConflictDoNothing().returning({ id: snapshots.id });
      if (inserted.length) {
        import('../snapshotWebhooks').then(({ fireSnapshotCreated }) =>
          fireSnapshotCreated({ snapshotId: snapId, sandboxId: id, sizeBytes, via: 'api', durable: capturedDurable })).catch(() => {});
      }
      if (ahead) fireForget('audit', audit(auth, 'sandbox.snapshot', id, c));
      else await audit(auth, 'sandbox.snapshot', id, c);
      return c.json({ id: snapId, sandbox_id: id, size_bytes: sizeBytes, took_ms: r.tookMs ?? 0, signed: !!envelope });
    }
    if (cmd?.status === 'failed') {
      const refused = snapshotRefusal(cmd.errorMessage);
      if (refused) {
        if (refused.status === 503) c.header('Retry-After', '5');
        return c.json({ error: refused.error, code: refused.code, detail: cmd.errorMessage }, refused.status);
      }
      return c.json({ error: 'snapshot failed', detail: cmd.errorMessage }, 500);
    }
    // Async fallback — caller polls /v1/sandboxes/:id/snapshots for the row.
    return c.json({
      id: snapId, sandbox_id: id, state: 'in_progress',
      detail: 'snapshot still running on host; poll GET /v1/sandboxes/:id/snapshots',
    }, 202);
  })

  .get('/:id/snapshots', async (c) => {
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const rows = await db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt));
    const auth = c.get('auth');
    return c.json(rows.map((r) => publicSnapshot(auth, r)));
  })

  // DELETE /v1/sandboxes/:id/snapshots/:snapId — free a snapshot's row + on-disk blob.
  // Without this, snapshots accumulated (~256MB each for a 256MB VM) on host disk
  // forever; the dashboard had no way to clean them up.
  .delete('/:id/snapshots/:snapId', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const snapId = c.req.param('snapId');
    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, id),
      orgScope(auth, sandboxes),
    )).limit(1);
    if (!sbx) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const [snap] = await db.select().from(snapshots).where(and(
      eq(snapshots.id, snapId),
      eq(snapshots.sandboxId, id),
    )).limit(1);
    if (!snap) return c.json({ error: 'snapshot not found' }, 404);
    return deleteSnapshotRow(c, auth, sbx, snap);
  })

  .post('/:id/restore', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ snapshot_id: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx && await (await import('../vol/rootVolume')).isRootSandbox(sbx.id)) {
      return err(c, 409, 'root_volume', 'restore from a memory snapshot is not available for a sandbox whose root disk is a volume: restore its root volume to an earlier commit (POST /v1/volumes/:v/restore) while it is stopped');
    }
    if (sbx && await (await import('../vol/rootVolume')).liveExclusiveMount(sbx.id)) {
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('restore from a memory snapshot', 'the snapshot holds the volume as it was then; delete the sandbox and create a new one on the volume');
      return err(c, e.status, e.code, e.message, e.extra);
    }
    const noGpu = gpuUnsupported(sbx, 'Restoring a snapshot', 'Use POST /restore-from-backup for an earlier state of its disk.');
    if (noGpu) return c.json(noGpu, 409);
    // Prepaid-credit gate — /restore boots the VM from a snapshot even when
    // stopped (seventh spawn path; audit found it ungated — a broke org could
    // restart what the reaper stopped). Same shape as /start/resume: gate on
    // the SANDBOX's org, no caller-role exemption.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = await creditGateBlockReason(sbx.orgId);
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to restore sandboxes', code: 'insufficient_credits' }, 402);
    }

    // Find target snapshot: latest if not specified
    let snapId = body.snapshot_id;
    if (!snapId) {
      const [latest] = await db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt)).limit(1);
      if (!latest) return c.json({ error: 'no snapshot to restore' }, 404);
      snapId = latest.id;
    }
    // Verify the snapshot's signature before booting attacker-controlled state.
    // Stored as a JSON envelope { alg, kid, sig, payload_v, manifest_hash } —
    // 'unsigned-v1' is the legacy placeholder for snapshots taken before the
    // signing wire was deployed. Policy gate via PT_SIG_REQUIRED.
    // Scope by sandboxId too: snapshots carry no orgId, so ownership is derived
    // from the parent sandbox. Without this, a caller could pass another
    // sandbox's (or org's) snapshot_id and have it resolved here — cross-tenant
    // state restore, gated downstream only by a coincidental host path/signature.
    const [snapRow] = await db.select().from(snapshots).where(and(eq(snapshots.id, snapId), eq(snapshots.sandboxId, id))).limit(1);
    // The snapshots row is inserted ONLY when sandbox.snapshot completes
    // (either by the /snapshot endpoint's done-branch or by the hosts.ts
    // complete handler, whichever wins). If the row is absent the snapshot
    // is either still being written by the host or it failed — either way
    // restoring would read a half-written memory image and ALSO collide
    // with the snapshotVM mutex on the source. Refuse cleanly.
    if (!snapRow) {
      return c.json({
        error: 'snapshot not ready',
        detail: 'snapshot is still being created on the host (or the create failed). Poll GET /v1/sandboxes/:id/snapshots until the row appears.',
        snapshot_id: snapId,
      }, 409);
    }
    {
      const sig = String((snapRow as any).manifestSignature ?? '');
      const { verify: sigVerify, isRequired } = await import('../snapshotSig');
      const required = isRequired();
      if (sig === 'unsigned-v1') {
        if (required) return c.json({ error: 'snapshot is unsigned and PT_SIG_REQUIRED=1', snapshot_id: snapId }, 409);
        console.warn(`[restore] snapshot ${snapId} has no signature (PT_SIG_REQUIRED=0); booting anyway`);
      } else {
        try {
          const env = JSON.parse(sig) as any;
          // Reconstruct the canonical signed payload from envelope.{ts,
          // manifest_hash} + the row's sandbox_id/snapshot_id/size — these
          // are the fields sign() hashed. Drift in any of them flips the
          // verify to false, which is the whole point.
          const v = sigVerify({
            v: 1, sandbox_id: id, snapshot_id: snapId,
            manifest_hash: env.manifest_hash, size_bytes: snapRow.sizeBytes ?? 0,
            ts: env.ts,
          }, env);
          if (!v.ok) {
            if (required) return c.json({ error: 'snapshot signature invalid', detail: v.reason, snapshot_id: snapId }, 409);
            console.warn(`[restore] snapshot ${snapId} signature invalid (${v.reason}); booting anyway`);
          }
        } catch (e: any) {
          if (required) return c.json({ error: 'snapshot signature unparseable', detail: e.message }, 409);
          console.warn(`[restore] snapshot ${snapId} signature unparseable: ${e.message}`);
        }
      }
    }

    const [tpl] = await db.select().from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    if (!tpl) return c.json({ error: 'template missing' }, 500);

    let restoreHostId: string;
    try {
      restoreHostId = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) {
          throw new AdmissionConflictError('sandbox_not_running', 'sandbox is no longer running');
        }
        await tx.update(sandboxes).set({ state: 'resuming', lifecycleClaimedAt: sqlExpr`NOW()` }).where(eq(sandboxes.id, id));
        await enqueueHostCommand({
          hostId: locked.hostId,
          sandboxId: id,
          op: 'sandbox.restore',
          payload: { sandboxId: id, snapshotId: snapId, vsockCid: locked.vsockCid, kernelPath: tpl.kernelPath, rootfsPath: tpl.rootfsPath },
        }, tx);
        return locked.hostId;
      });
    } catch (error) {
      if (error instanceof AdmissionConflictError) return c.json({ error: error.message, code: error.code, snapshot_id: snapId }, 409);
      throw error;
    }
    invalidateSbx(id);
    wakeHost(restoreHostId);
    await audit(auth, 'sandbox.restore', id, c);
    return c.json({ id, snapshot_id: snapId, state: 'resuming' });
  })

  .post('/:id/clone', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const rawBody = await c.req.json().catch(() => ({}));
    const body = z.object({ snapshot_id: z.string().optional() }).parse(rawBody);
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const noGpu = await gpuCopyRefusal(c, auth, sbx, 'A clone');
    if (noGpu) return noGpu;
    // spawnFewerRoundTrips: the reads below go out together (copyReadsAhead).
    // Same gate as create: an admin acting on another org's sandbox follows the base path.
    const ahead = auth.role !== 'admin' && spawnFewerRoundTripsEnabled(auth.orgId)
      ? copyReadsAhead(auth, id, sbx, { snapshot: { id: body.snapshot_id ?? null }, template: true }) : null;
    // Prepaid-credit gate — a clone is a brand-new billed VM.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = auth.role !== 'admin' && await (ahead ? ahead.credit! : creditGateBlockReason(auth.orgId));
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, auth.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to clone sandboxes', code: 'insufficient_credits' }, 402);
    }
    // Same spawn budget as POST / — a clone mints a new billed VM.
    const throttledClone = await spawnThrottled(c, auth);
    if (throttledClone) return throttledClone;
    // A clone is a new sandbox in the org's pool, for every role and both clone
    // kinds (orgPool.ts): without this a clone loop grew an org past any limit.
    {
      const pv = await (ahead ? ahead.pool : poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb));
      if (pv) return c.json(poolExceededBody(pv), 429);
    }
    if (await (ahead ? ahead.root : (await import('../vol/rootVolume')).isRootSandbox(id))) {
      const opts = parseRootForkBody(c, rawBody);
      if (opts instanceof Response) return opts;
      return forkRootVolumeSandbox(c, auth, sbx, 'clone', opts);
    }
    // A memory clone cannot carry block volumes (vol/mounts.ts explains why).
    // Checked first, as fork does: the refusal holds whatever snapshot exists.
    const blocking = await (ahead ? ahead.blocking : mountsBlockingMemoryClone(id));
    if (blocking.some((m) => m.exclusive)) {
      // One that cannot be detached either: it is the volume's one writer.
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('a clone', 'a copy would be a second writer of the volume; fork the volume (POST /v1/volumes/:v/fork) and mount the copy in a new sandbox', { mounts: blocking });
      return err(c, e.status, e.code, e.message, e.extra);
    }
    if (blocking.length) {
      return err(c, 409, 'volume_busy', 'a sandbox with mounted volumes cannot be cloned from memory; detach its volumes first', { mounts: blocking });
    }
    let snapId = body.snapshot_id;
    if (!snapId) {
      const [latest] = await (ahead ? ahead.snapshot! : db.select().from(snapshots).where(eq(snapshots.sandboxId, id)).orderBy(desc(snapshots.createdAt)).limit(1));
      if (!latest) return c.json({ error: 'no snapshot to clone from' }, 404);
      snapId = latest.id;
    } else {
      // A caller-supplied snapshot_id must belong to THIS sandbox (snapshots
      // have no orgId — ownership is via the parent sandbox). Reject foreign ids.
      const [own] = await (ahead ? ahead.snapshot! : db.select().from(snapshots)
        .where(and(eq(snapshots.id, snapId), eq(snapshots.sandboxId, id))).limit(1));
      if (!own) return c.json({ error: 'snapshot not found for this sandbox' }, 404);
    }

    const made = await restoreSnapshotAsNewSandbox(c, auth, sbx, snapId, sbx.hostId!, { clonedFrom: id, snapshotId: snapId }, { ahead });
    if (!made.ok) return made.res;
    const newId = made.id;
    return c.json({
      id: newId, cloned_from: id, snapshot_id: snapId, state: 'resuming',
    }, 201);
  })

  // POST /v1/sandboxes/from-snapshot { snapshot_id } — a new sandbox from one of
  // the org's user snapshots, on the host that holds it. Also after the
  // snapshot's sandbox is deleted, when the snapshot is durable
  // (snapshotsDurable.ts). The same admission as a clone: credit gate, spawn
  // budget, the org's pool. ?wait_for_state=running waits like a create.
  .post('/from-snapshot', async (c) => {
    const auth = c.get('auth');
    // One [restore-timing] line per create from a snapshot that reaches its host; see createPhaseClock.ts. The
    // host's own part (its clone, the cold boot of the snapshot's disk, the guest's answer) is `audit` + `wait`,
    // less the completion's commit (the audit row is written while the host boots); the rest is this control
    // plane's.
    const timing = createPhaseClock();
    const middlewareMs = Math.round(performance.now() - ((c as any).get('reqStart') ?? performance.now()));
    const parsed = z.object({ snapshot_id: z.string().min(1).max(64) }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return err(c, 400, 'bad_request', 'snapshot_id is required');
    const snapId = parsed.data.snapshot_id;
    const found = await loadOrgSnapshot(auth, snapId);
    timing.mark('snap');
    if (!found || found.snap.kind !== 'user') return err(c, 404, 'snapshot_not_found', 'snapshot not found');
    const { snap, sbx } = found;
    // The checks below read independent rows: sent together, one round trip instead of five before the restore
    // is dispatched (prod 2026-12-07: 282 ms of an 831 ms restore went by before the host had the command). They
    // are still answered in the same order, so the first refusal is the same one as before.
    const hostId = snap.hostId ?? sbx.hostId;
    // The source's template too (restoreSnapshotAsNewSandbox's `ahead`): read beside them, not after the
    // host's capacity is reserved. A refusal below leaves it unread.
    // A native promise (as copyReadsAhead's): a drizzle query runs again on every then.
    const tplAhead = Promise.resolve(copySourceTemplateRow(sbx.templateId));
    tplAhead.catch(() => {});
    const [sealed, gateReason, pv, rootVol, hostRows] = await Promise.all([
      browserSandboxSealed(sbx.id, sbx.metadata),
      auth.role !== 'admin' ? creditGateBlockReason(auth.orgId) : Promise.resolve(false as const),
      poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb),
      import('../vol/rootVolume').then((m) => m.isRootSandbox(sbx.id)),
      hostId ? db.select({ state: hosts.state }).from(hosts).where(eq(hosts.id, hostId)).limit(1) : Promise.resolve([]),
    ]);
    timing.mark('reads');
    // A snapshot of a browser's sandbox that holds a sealed profile's state copies that state
    // (browsers/sealedSandbox.ts): refused for every key, as a template from it is (api/templates.ts).
    // Its sandbox's row, read above: a sandbox that is no browser's costs nothing here.
    if (sealed) {
      const refusal = sealedRefusal('starting a sandbox from its snapshot');
      await writeAudit(c, 'sandbox.sealed_refused', { resourceType: 'sandbox', resourceId: sbx.id, status: 'denied', metadata: { code: refusal.body.code, what: 'from-snapshot', snapshot_id: snapId } });
      return c.json(refusal.body, refusal.status);
    }
    if (sbx.deletedAt && !snap.durable) {
      return err(c, 410, 'snapshot_gone', 'the snapshot was removed with its sandbox; an organization with durable snapshots keeps them after the sandbox is deleted');
    }
    if (gateReason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    if (gateReason === 'org_suspended') return suspendedResponse(c, auth.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to create sandboxes', code: 'insufficient_credits' }, 402);
    }
    // After the credit gate, as before: a refused create spends no spawn token.
    const throttled = await spawnThrottled(c, auth);
    timing.mark('throttle');
    if (throttled) return throttled;
    if (pv) return c.json(poolExceededBody(pv), 429);
    if (rootVol) {
      return err(c, 409, 'root_volume', 'a sandbox whose root disk is a volume has no disk snapshots to start from: fork its root volume (POST /v1/volumes/:v/fork) instead');
    }
    const [host] = hostRows;
    // The host's disk is the snapshot's only copy: a host that is gone took it.
    if (!hostId || !host || host.state === 'gone') {
      return err(c, 410, 'snapshot_gone', 'the host that held this snapshot is gone, and the snapshot with it; delete it to stop its storage bill');
    }
    if (host.state !== 'ready') {
      return err(c, 503, 'snapshot_host_unavailable', 'the host that holds this snapshot is not available right now; retry later', { retryable: true });
    }
    // Unlike clone, no volume_busy refusal: a user snapshot is a disk image only,
    // and a sandbox booted from it carries none of the source's mounts.
    const made = await restoreSnapshotAsNewSandbox(c, auth, sbx, snapId, hostId, { fromSnapshot: snapId, snapshotOf: sbx.id }, { requireSnapshot: true, ahead: { template: tplAhead, pipelined: auth.role !== 'admin' && spawnFewerRoundTripsEnabled(auth.orgId) }, timing });
    if (!made.ok) return made.res;
    const state = await maybeWait(c, made.id, 'resuming');
    timing.mark('wait');
    console.log(`[restore-timing] ${made.id} org=${sbx.orgId} host=${hostId} snapshot=${snapId} state=${state} mw=${middlewareMs} ${timing.line()}`);
    return c.json({ id: made.id, snapshot_id: snapId, snapshot_of: sbx.id, state }, 201);
  })

  // GET /v1/sandboxes/snapshots/:snapId — one of the org's snapshots by id,
  // also a durable one whose sandbox is gone.
  .get('/snapshots/:snapId', async (c) => {
    const auth = c.get('auth');
    const found = await loadOrgSnapshot(auth, c.req.param('snapId'));
    if (!found || (found.sbx.deletedAt && !found.snap.durable)) return err(c, 404, 'snapshot_not_found', 'snapshot not found');
    return c.json({ ...publicSnapshot(auth, found.snap), sandbox_deleted: !!found.sbx.deletedAt });
  })

  // DELETE /v1/sandboxes/snapshots/:snapId — delete a snapshot by its id alone,
  // also a durable one whose sandbox is gone.
  .delete('/snapshots/:snapId', async (c) => {
    const auth = c.get('auth');
    const found = await loadOrgSnapshot(auth, c.req.param('snapId'));
    // As GET: a snapshot that went with its sandbox is not found here.
    if (!found || (found.sbx.deletedAt && !found.snap.durable)) return err(c, 404, 'snapshot_not_found', 'snapshot not found');
    return deleteSnapshotRow(c, auth, found.sbx, found.snap);
  })

  // POST /:id/fork — one-shot snapshot+clone: snapshot the running sandbox, immediately
  // start a new sandbox restored from that snapshot. Cube lists "event-level snapshot
  // rollback" as "coming soon"; we ship it now. Returns when the new sandbox row exists
  // (state=resuming). Caller polls /:newId until state=running.
  .post('/:id/fork', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const { sbx } = await loadSbxWithEnv(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const noGpu = await gpuCopyRefusal(c, auth, sbx, 'A fork');
    if (noGpu) return noGpu;
    // spawnFewerRoundTrips: the reads before the snapshot go out together
    // (copyReadsAhead), unless the body asks for a memory fork, which reads
    // none of them; the template is read after the snapshot wait, as before.
    // The body is read here only for that question: Hono keeps it for the read below.
    const ahead = auth.role !== 'admin' && spawnFewerRoundTripsEnabled(auth.orgId)
      && ((await c.req.json().catch(() => ({}))) as Record<string, unknown> | null)?.memory !== true
      ? copyReadsAhead(auth, id, sbx, {}) : null;
    // A fork is a new sandbox in the org's pool, for every role and both fork
    // kinds (orgPool.ts). Checked first, so a refusal costs no snapshot.
    {
      const pv = await (ahead ? ahead.pool : poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb));
      if (pv) return c.json(poolExceededBody(pv), 429);
    }
    // {"memory": true}: new sandboxes from the memory a stop saved (forkFromStoppedMemory).
    const forkBody = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    if (forkBody && typeof forkBody === 'object' && forkBody.memory === true) {
      return sbx.state === 'running' ? forkFromRunningMemory(c, auth, sbx, forkBody) : forkFromStoppedMemory(c, auth, sbx, forkBody);
    }
    if (await (ahead ? ahead.root : (await import('../vol/rootVolume')).isRootSandbox(id))) {
      const gate = auth.role !== 'admin' && await (ahead ? ahead.credit! : creditGateBlockReason(auth.orgId));
      if (gate === 'insufficient_credits') return c.json({ error: 'insufficient credits — add credits to fork sandboxes', code: 'insufficient_credits' }, 402);
      if (gate === 'org_suspended') return suspendedResponse(c, auth.orgId);
      if (gate === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
      const opts = parseRootForkBody(c, await c.req.json().catch(() => ({})));
      if (opts instanceof Response) return opts;
      return forkRootVolumeSandbox(c, auth, sbx, 'fork', opts);
    }
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
    // Prepaid-credit gate — a fork spawns a second billed VM from the snapshot.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    const gateReason = auth.role !== 'admin' && await (ahead ? ahead.credit! : creditGateBlockReason(auth.orgId));
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, auth.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to fork sandboxes', code: 'insufficient_credits' }, 402);
    }
    // A fork takes a snapshot, so it draws on the same per-sandbox snapshot
    // bucket as POST /:id/snapshot (burst 5, then 1/s). Without it a fork loop
    // was bounded only by the org-wide spawn budget.
    if (auth.role !== 'admin' && !rateAllow(`snapshot:${id}`, 1, 5)) {
      return c.json({ error: 'snapshot rate limit exceeded for this sandbox; slow down', code: 'rate_limited' }, 429);
    }
    // Same spawn budget as POST /, and checked BEFORE the snapshot enqueue:
    // this path blocks for up to 180s per call, so it is the most expensive
    // request in the group and must not be reachable unthrottled.
    const throttledFork = await spawnThrottled(c, auth);
    if (throttledFork) return throttledFork;
    // A memory clone cannot carry block volumes (vol/mounts.ts explains why).
    // Checked before the snapshot so a refusal costs nothing.
    const blockingFork = await (ahead ? ahead.blocking : mountsBlockingMemoryClone(id));
    if (blockingFork.some((m) => m.exclusive)) {
      const e = (await import('../vol/rootVolume')).exclusiveMountRefusal('a fork', 'a copy would be a second writer of the volume; fork the volume (POST /v1/volumes/:v/fork) and mount the copy in a new sandbox', { mounts: blockingFork });
      return err(c, e.status, e.code, e.message, e.extra);
    }
    if (blockingFork.length) {
      return err(c, 409, 'volume_busy', 'a sandbox with mounted volumes cannot be forked; detach its volumes first', { mounts: blockingFork });
    }

    // 1. snapshot
    const snapId = `snap_${ulid()}`;
    let forkCapture: { cmdId: string; hostId: string };
    try {
      forkCapture = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
        if (!locked || locked.deletedAt || locked.state !== 'running' || !locked.hostId) {
          throw new AdmissionConflictError('sandbox_not_running', 'sandbox is no longer running');
        }
        // A fork's snapshot (kind NULL) is not a user snapshot, so the user cap
        // does not see it. The all-kinds cap does (snapshotLimits.ts), counted
        // under the row lock like the user cap, so concurrent forks of this
        // sandbox see each other's queued captures. Admin exempt, as there.
        if (auth.role !== 'admin') {
          const over = allSnapshotLimitRefusal(await countAllSnapshots(tx, id, locked.orgId));
          if (over) throw new SnapshotLimitError(over);
        }
        const cmdId = await enqueueHostCommand({
          hostId: locked.hostId, sandboxId: id, op: 'sandbox.snapshot',
          payload: { sandboxId: id, snapshotId: snapId },
        }, tx);
        return { cmdId, hostId: locked.hostId };
      });
    } catch (error) {
      if (error instanceof AdmissionConflictError) return c.json({ error: error.message, code: error.code }, 409);
      if (error instanceof SnapshotLimitError) return c.json(error.body, 409);
      throw error;
    }
    wakeHost(forkCapture.hostId);
    const snapCmdId = forkCapture.cmdId;
    // Same 180 s ceiling as /:id/snapshot — 8 GiB kortix dumps clock 70-90 s
    // in practice; the previous 60 s ceiling was timing out forks even when
    // the snapshot eventually succeeded on the host.
    const snapCmd = await waitForCommand(snapCmdId, 180_000, 25);
    if (!snapCmd) return c.json({ error: 'fork snapshot timed out' }, 504);
    if (snapCmd.status === 'failed') return c.json({ error: 'fork snapshot failed', detail: snapCmd.errorMessage }, 500);
    const snapResult: any = snapCmd.result ?? {};
    // Sign the fork's source-snapshot manifest too — the resulting clone
    // boots from this snapshot, so the same supply-chain protection applies.
    const { sign: sigSign2 } = await import('../snapshotSig');
    const fmh = String(snapResult.manifestHash ?? '');
    const fenv = fmh ? sigSign2({
      v: 1, sandbox_id: id, snapshot_id: snapId,
      manifest_hash: fmh, size_bytes: snapResult.sizeBytes ?? 0,
      ts: Math.floor(Date.now() / 1000),
    }) : null;
    // hosts.ts complete handler also inserts on sandbox.snapshot done — race
    // either way is safe with onConflictDoNothing. Without this, fork hits
    // "duplicate key value violates snapshots_pkey" when the host-agent's
    // complete RPC lands first. Whichever insert gets the row back fires
    // snapshot.created (via 'fork'), so it fires once (snapshotWebhooks.ts).
    // spawnFewerRoundTrips: the source re-check and the template below go out
    // with this INSERT; each is still judged at its own place.
    const afterWait = ahead ? {
      stillThere: Promise.resolve(db.select({ deletedAt: sandboxes.deletedAt, state: sandboxes.state })
        .from(sandboxes).where(eq(sandboxes.id, id)).limit(1)),
      template: Promise.resolve(copySourceTemplateRow(sbx.templateId)),
    } : null;
    afterWait?.template.catch(() => {});
    afterWait?.stillThere.catch(() => {});
    const forkSnapInserted = await db.insert(snapshots).values({
      id: snapId, sandboxId: id,
      manifestKey: snapResult.path ?? `local://${id}/${snapId}`,
      manifestSignature: fenv ? JSON.stringify(fenv) : 'unsigned-v1',
      sizeBytes: snapResult.sizeBytes ?? 0,
      uniqueBytes: snapResult.sizeBytes ?? 0,
    }).onConflictDoNothing().returning({ id: snapshots.id });
    if (forkSnapInserted.length) {
      const sizeBytes = snapResult.sizeBytes ?? 0;
      import('../snapshotWebhooks').then(({ fireSnapshotCreated }) =>
        fireSnapshotCreated({ snapshotId: snapId, sandboxId: id, sizeBytes, via: 'fork' })).catch(() => {});
    }

    // THE SOURCE MUST STILL EXIST. The transaction above verified
    // `!locked.deletedAt` and then this route WAITED up to 180 s for the
    // snapshot — a window four times the one that produced the two failed_start
    // pages on 2026-09-02, and the sandbox.clone below names `sourceSandboxId:
    // id` and reads that box's jaildir on the host.
    //
    // A DELETE inside the wait tears the jaildir down, and the clone then fails
    // the way #604's own test file records it:
    //
    //   host-command sandbox.restore_clone failed: open …: no such file
    //
    // The host already defends itself — sandbox.delete defers while another
    // command is executing on that sandbox — but the CP should not admit the
    // collision in the first place, and the deferral does not help a delete that
    // has ALREADY completed during the wait. Checked before reserveCapacity so
    // the refusal books nothing it would have to give back.
    const [stillThere] = await (afterWait ? afterWait.stillThere : db.select({ deletedAt: sandboxes.deletedAt, state: sandboxes.state })
      .from(sandboxes).where(eq(sandboxes.id, id)).limit(1));
    if (!stillThere || stillThere.deletedAt) {
      console.warn(`[fork] ${id}: source deleted during the snapshot wait — not cloning from it`);
      return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }

    // 2. clone into a new sandbox (same shape, same host for now).
    const newId = `sbx_${ulid()}`;
    // Born a child of the caller's scope root when the caller is a
    // `sandbox:<id>` key — see the clone route above.
    const forkParent = confinedCopyParent(sbx, confinementRoots(auth));
    // A fork of a burst RAM source boots at the RAM the source asked for where its host can (diskCopyRam): `src`
    // is the source as every RAM sum of the fork counts it.
    const { src, payload: ramPayload } = await diskCopyRam(sbx, sbx.hostId!);
    // Reserve capacity fail-closed before placing the fork. Snapshot above is
    // already taken; a 503 here leaves the user a usable snapshot to clone later
    // rather than overcommitting the host into OOM.
    const ok = await reserveCapacity(sbx.hostId!, {
      cpu: sbx.cpu,
      ramMb: guestRamMb(src),
      diskGb: sbx.diskGb,
      newPlacement: true,
    });
    // NOT retryable, and said so. The snapshot is taken; a retry of POST /fork
    // would take another one, and the SDKs retry a 503 by default: on Dev
    // (2026-12-04) a client's fork retries stacked 64 snapshots on one source in
    // ~90 s. The retry that costs nothing is a clone of snapshot_id.
    if (!ok) return c.json({ error: 'host saturated — cannot place fork', code: 'capacity', snapshot_id: snapId,
      retryable: false, hint: 'the snapshot is kept: clone snapshot_id instead of retrying the fork' }, 503);
    const [tpl3] = await (afterWait ? afterWait.template : copySourceTemplateRow(sbx.templateId));
    if (!tpl3) {
      await releaseCapacity(sbx.hostId!, sbx.cpu, guestRamMb(src), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
      return c.json({ error: 'template missing', snapshot_id: snapId }, 500);
    }
    await regionSupply();   // lockedPoolRecheck: warm before the lock
    // The child row, ONE definition for both insert transactions below.
    const forkRow = (cid: number) => ({
      id: newId, orgId: sbx.orgId, createdBy: auth.userId ?? null, templateId: sbx.templateId, hostId: sbx.hostId,
      region: childRegion(sbx),
      state: 'resuming', lifecycleClaimedAt: sqlExpr`NOW()`, cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb, vsockCid: cid,
      // Its guest's RAM above ram_mb (diskCopyRam).
      burstRamMb: src.burstRamMb ?? null,
      forkedFromId: id,
      ...(forkParent ? { parentId: forkParent } : {}),
      language: sbx.language ?? null,
      // Bindings are per sandbox and a fork gets none, so a placeholder-mode
      // secret's variable would be a dead token here (orgSecrets/placeholderEnv.ts).
      envVars: withoutPlaceholderEnv((sbx as any).envVars),
      lastActivityAt: new Date(),
      ...copiedLifecycle(sbx),
      metadata: { forkedFrom: id, snapshotId: snapId, ...inheritedNetworkMetadata(sbx) } as Record<string, unknown>,
    });
    const forkPayload = (cid: number) => ({ sourceSandboxId: id, sandboxId: newId, snapshotId: snapId, vsockCid: cid,
      kernelPath: tpl3.kernelPath, rootfsPath: tpl3.rootfsPath, ...ramPayload });
    try {
      // spawnFewerRoundTrips: the same transaction in two flights (copyInsertPipelined).
      // The pool re-check is still the first thing it does, under the spawn lock.
      if (ahead) await copyInsertPipelined(src, forkRow, forkPayload);
      else await writeWithVsockCid(sbx.hostId!, (cid) => db.transaction(async (tx) => {
        // The early check above ran before a wait of up to 180 s.
        await lockedPoolRecheck(tx, src);
        await tx.insert(sandboxes).values(forkRow(cid));
        await enqueueHostCommand({
          hostId: sbx.hostId!, sandboxId: newId, op: 'sandbox.clone',
          payload: forkPayload(cid),
        }, tx);
        // Same commit as the child row — see the clone route above for why the
        // post-commit call was a $0-billing window rather than a tidiness point.
        await ensureWatermark(newId, new Date(), tx);
      }));
    } catch (error: any) {
      await releaseCapacity(sbx.hostId!, sbx.cpu, guestRamMb(src), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
      // The snapshot stays, as on the capacity 503 above: clone it later.
      if (error instanceof PoolRefusedError) return c.json({ ...poolExceededBody(error.refusal), snapshot_id: snapId,
        retryable: false, hint: 'the snapshot is kept: clone snapshot_id instead of retrying the fork' }, 429);
      return c.json({ error: 'could not admit fork', detail: String(error?.message ?? error).slice(0, 200), snapshot_id: snapId }, 500);
    }
    wakeHost(sbx.hostId!);
    await audit(auth, 'sandbox.fork', newId, c);
    fireForget('emitCreate', emitCreate(sbx.orgId, newId, auth.userId ?? null, sbx.cpu, sbx.ramMb, sbx.diskGb));
    return c.json({ id: newId, forked_from: id, snapshot_id: snapId, state: 'resuming',
                    snapshot_size_bytes: snapResult.sizeBytes ?? 0, snapshot_took_ms: snapResult.tookMs ?? 0 }, 201);
  })

  // POST /:id/run-code — code-interpreter convenience. Pipes source to `python3 -c`
  // (or `node -e`, or `bash -c`) via exec. Returns { stdout, stderr, exit_code, duration_ms }.
  // Match for Cube's pre-baked code-interpreter template — works on any template that has
  // the interpreter installed (pt-base ships python3/bash; node optional).
  .post('/:id/run-code', async (c) => {
    // Same single deadline as /exec: this route also holds the HTTP request
    // open for the whole command, so it lives inside the same edge budget.
    const { remainingMs, deadlineAt } = execBudget();
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({
      code: z.string().min(1).max(1024 * 1024), // up to 1 MiB inline
      // `lang` is optional — if omitted, we use whatever the sandbox was
      // created with. Default fallback is python.
      // `language` is accepted as an alias: it's the name most callers guess
      // first, and an unknown key silently fell through to python — a bash
      // payload then "ran" through python3 -c with a confusing SyntaxError.
      lang: z.enum(['python', 'bash', 'node', 'sh']).optional(),
      language: z.enum(['python', 'bash', 'node', 'sh']).optional(),
      timeout_ms: z.number().int().min(100).max(EXEC_TIMEOUT_FIELD_MAX_MS).default(30000),
      // A named Python interpreter that keeps its state between calls (codeContext.ts).
      context: z.string().regex(CODE_CONTEXT_RE, 'context: 1-64 of a-z, 0-9, _ and -, starting with a letter or digit').optional(),
      // Start the context's interpreter fresh before this cell.
      reset: z.boolean().optional(),
    }).parse(await c.req.json());
    let { sbx } = await loadSbxWithEnv(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    if (sbx.state !== 'running' && resumeRequested(c)) {
      const refused = await resumeForCall(c, id);
      if (refused) return refused;
      ({ sbx } = await loadSbxWithEnv(c));
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
    if (!sbx.internalIp) return c.json({ error: 'no internal ip' }, 409);
    if (execFlood(id, auth)) { await brakeShed('ratelimit'); return sbxRpcRefusal(c, 'exec'); }

    const lang = body.lang ?? body.language ?? (sbx as any).language ?? 'python';
    if (body.context !== undefined || body.reset) {
      if (body.context === undefined) return err(c, 400, 'bad_request', 'reset needs a context');
      if (lang !== 'python') return err(c, 400, 'context_requires_python', 'a code context runs Python: drop `context`, or run with lang python');
      if (Buffer.byteLength(body.code, 'utf8') > CONTEXT_CODE_MAX) {
        return err(c, 413, 'code_too_large', `a cell sent to a context is at most ${CONTEXT_CODE_MAX} bytes; write larger code to a file and import it`);
      }
      const { timeoutMs, clamped } = clampExecTimeout(body.timeout_ms, remainingMs());
      const t0 = Date.now();
      const out = await runInCodeContext(sbx, body.context, body.code, timeoutMs, deadlineAt, !!body.reset);
      db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${id}`).catch(() => {});
      fireForget('audit', audit(auth, 'sandbox.run_code', id, c));
      return c.json({ ...out.body, duration_ms: Date.now() - t0, lang, context: body.context, ...clampEcho(clamped, timeoutMs) },
                    out.status as any);
    }
    // Inject sandbox.envVars via `env K=V ...` regardless of language so we
    // don't depend on the guest's shell sourcing /etc/environment.
    //
    // Inputs land as argv (no shell), so classic K='; rm -rf /' injection
    // does NOT apply. Two narrower issues we still defend against:
    //   1. env(1) treats leading `-` on `K=V` args as flags (e.g. `--null`,
    //      `-i`). Use the GNU `--` end-of-options sentinel so any user value
    //      is treated as positional.
    //   2. A key containing `=`, whitespace, or starting with a digit would
    //      be silently dropped or misparsed by env. Validate on insert
    //      semantics here too — reject the whole call rather than guess.
    // Both live in envArgv, which also unsets the keys a PATCH removed.
    const ev = ((sbx as any).envVars ?? {}) as Record<string, string>;
    let envArgs: string[];
    try { envArgs = envArgv(ev, envUnsetKeys(sbx.metadata, ev)); }
    catch (e) {
      if (e instanceof EnvKeyError) return c.json({ error: e.message }, 400);
      throw e;
    }
    const cmd = lang === 'python' ? [...envArgs, 'python3', '-c', body.code]
              : lang === 'node'   ? [...envArgs, 'node', '-e', body.code]
              :                     [...envArgs, 'bash', '-c', body.code];
    // Taken out of what is left of the budget, after the lookup and the guards
    // above — and the retry inside execInvmRetry is bounded by the same
    // deadline, so a failed first attempt cannot buy a second full allowance.
    const { timeoutMs, clamped } = clampExecTimeout(body.timeout_ms, remainingMs());
    const t0 = Date.now();
    let result: Awaited<ReturnType<typeof execInvmRetry>>;
    try { result = await execInvmRetry(sbx.id, cmd, timeoutMs, deadlineAt); }
    catch (e) {
      if (!isRpcReplyTooLarge(e)) throw e;
      return c.json({ ...execOutputTooLarge(), duration_ms: Date.now() - t0, lang, ...clampEcho(clamped, timeoutMs) }, 413);
    }
    if (!result) {
      const duration_ms = Date.now() - t0;
      return c.json({
        stdout: '', stderr: '', exit_code: -1, duration_ms, lang,
        error: 'exec failed',
        ...clampEcho(clamped, timeoutMs),
      }, 502);
    }
    const duration_ms = Date.now() - t0;
    // Bump last_activity_at — feeds the autostop reaper. Our autostop
    // ignores background traffic; we count any user-driven exec / run-code.
    db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${id}`).catch(() => {});
    fireForget('audit', audit(auth, 'sandbox.run_code', id, c));
    const exit_code = result.exit_code ?? (result.ok ? 0 : 1);
    // 127 with no output is how a missing interpreter looks from here (the
    // guest could not exec it, so nothing ran to print anything). Confirm it
    // with one cheap probe — a script can exit 127 too — and say so, instead
    // of handing back an empty stderr to guess from.
    const interp = lang === 'python' ? 'python3' : lang === 'node' ? 'node' : 'bash';
    if (exit_code === 127 && !result.stdout && !String(result.stderr ?? '').trim()) {
      const probe = await execInvmRetry(sbx.id, ['sh', '-c', `command -v ${interp}`], 5000, deadlineAt).catch(() => null);
      if (probe && (probe.exit_code ?? (probe.ok ? 0 : 1)) !== 0) {
        const msg = `${interp} is not installed in this sandbox's template`;
        return c.json({
          stdout: '', stderr: msg, exit_code, duration_ms, lang,
          error: msg, code: 'interpreter_not_found',
          ...clampEcho(clamped, timeoutMs),
        });
      }
    }
    return c.json({
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exit_code,
      duration_ms,
      lang,
      ...clampEcho(clamped, timeoutMs),
    });
  })

  // POST /:id/pause — alias for /stop. E2B SDK calls this; matches Cube's naming.
  .post('/:id/pause', async (c) => {
    const auth = c.get('auth');
    const waitSince = Date.now(); // maybeWait: our own write starts here
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const memory = await stopMemoryOption(c, sbx.gpus ? 'discard' : 'keep');
    if (!memory) return err(c, 400, 'invalid_memory', 'memory must be "keep" or "discard"');
    const noGpu = memory === 'keep' && gpuUnsupported(sbx, 'A stop that keeps memory', 'Stop it without "memory": its disk is kept and its next start boots from it.');
    if (noGpu) return c.json(noGpu, 409);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running', state: sbx.state }, 409);
    if ((sbx.metadata as any)?.pool) return c.json({ error: 'cannot pause pool VM' }, 409);
    // Same claim+enqueue invariant as /stop above.  /pause is an alias that
    // emits the identical host operation, so leaving it split would preserve
    // the same reconciler race through a second public route.
    // A granted org's pause keeps the VM paused in place for its window
    // (hotPause.ts, limits.org_overrides[org].hotPause): 0 for every other org.
    const hotPauseS = memory === 'keep' ? hotPauseSecondsFor(sbx.orgId) : 0;
    const pauseCommandId = await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: sbx.hostId!, hints: { discardMemory: memory === 'discard', hotPauseS } });
    if (!pauseCommandId) return c.json({ error: 'pause already in progress', code: 'in_progress' }, 409);
    invalidateSbx(id);
    if (completePipelinedStopEnabled(sbx.orgId)) noteStopCommand(pauseCommandId, id, sbx.orgId); // as /stop
    await audit(auth, 'sandbox.pause', id, c);
    // Same opt-in hold as /stop: ?wait_for_state=stopped (or =paused) returns
    // once the host confirms. A paused sandbox IS a stopped one.
    const seen: WaitSeen = {};
    const finalState = await maybeWait(c, id, 'stopping', undefined, { since: waitSince, seen });
    // A hot pause says what is true: nothing is saved yet (memory_saved null), the memory is in the paused VM
    // until hot_pause_until, and a resume before then runs it again without a restore. GET shows memory_saved
    // once the stop that ends the pause has run.
    const hot = hotPauseS > 0 && finalState === 'stopped' ? await hotPauseUntilOf(id) : null;
    return waitedLifecycleResponse(c, { id, state: finalState, ...(await stopMemoryFields(id, finalState, pauseCommandId, seen)),
      ...(hot ? { memory_saved: null, memory_in_place: true, hot_pause_until: hot } : {}) }, ['stopping']);
  })

  // POST /:id/resume — alias for /start. E2B SDK calls this.
  .post('/:id/resume', startClaimGuard(resumeRouteHandler = async (c) => {
    const auth = c.get('auth');
    // flags.resume_via_start: served by /start's handler (servedAsResume), never for a host key (the edge's
    // auto-resume, an app's wake), an operator acting across orgs, a request made on a caller's behalf, or one
    // /start's handler handed back.
    if (auth && auth.role !== 'host' && !isCrossOrgActor(auth) && !c.get('onBehalf') && !resumeOwnWay.has(c) && resumeViaStartEnabled(auth?.orgId)) {
      servedAsResume.add(c);
      return startRouteHandler(c);
    }
    const waitSince = Date.now(); // maybeWait: our own write starts here
    const id = c.req.param('id');
    // THE HOST EDGE MAY WAKE WHAT IT HOSTS. A host key is confined to
    // /internal/hosts/<itself>/… everywhere else (hostConfinement.ts); here it
    // may resume exactly the sandboxes placed on its own host — the ones the
    // edge on that host receives requests for, and the ones that key already
    // controls outright. Any other sandbox is not found, as for a stranger.
    const loadResumeTarget = async () => auth?.role === 'host'
      ? (await db.select().from(sandboxes).where(and(eq(sandboxes.id, id), eq(sandboxes.hostId, auth.hostId ?? '__no_host__'))).limit(1))[0]
      : (await loadSbxWithEnv(c)).sbx;
    let sbx = await loadResumeTarget();
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // pause() then resume() back to back: the pause is still `stopping`. That
    // used to 409 "not paused", so a caller had to know to poll in between.
    // Let the stop settle (bounded), then resume what it left behind.
    if (sbx.state === 'stopping') {
      await waitForSandboxTarget(id, 'stopping', 'stopped', RESUME_SETTLE_WAIT_MS);
      invalidateSbx(id);
      sbx = await loadResumeTarget();
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    // A host key reaches this route only from the edge's auto-resume: an
    // inbound preview request found the sandbox stopped. The owner turned that
    // off, so the edge may not wake it. 403 is one of the statuses the edge
    // treats as a definitive refusal (apps/edge/src/autoResume.ts REFUSED), so
    // it answers the request at once instead of polling for a start that will
    // never come. The owner's own /start and /resume are unaffected.
    // For an app's VM its app says so, whatever auto_resume is (apps/sleep.ts): here,
    // in the claim below and where the start is published.
    // Not answered (its home region is away), the edge is told to ask again: 429 it does not poll on.
    const askAgain = (e?: any) => {
      if (e) console.warn(`[resume] ${id}: its app could not be asked: ${e?.message ?? e}`);
      c.header('retry-after', '10');
      return c.json({ error: 'the sandbox could not be woken just now; try again shortly', code: 'wake_failed' }, 429);
    };
    let wake: Awaited<ReturnType<typeof appWakeOf>> = null;
    if (auth?.role === 'host') try { wake = await appWakeOf(sbx); } catch (e) { return askAgain(e); }
    const byApp = wake === 'refused' ? null : wake;
    const notWoken = () => c.json({ error: 'auto-resume is disabled for this sandbox; start it with POST /start', code: 'auto_resume_disabled', state: sbx!.state }, 403);
    if (auth?.role === 'host' && (wake === 'refused' || (sbx.autoResume === false && !byApp))) return notWoken();
    if (sbx.state !== 'running') { const refused = await restrictedStartRefusal(c, sbx); if (refused) return refused; }
    // A competing resume can observe the winner's claim during loadSbx, before
    // reaching our own UPDATE. Report the same typed conflict in both windows.
    // A resume (= start) already in flight is joined, a running box answers 200:
    // the same contract as /start, see joinOrRefuseStart.
    if (sbx.state === 'running' || START_JOINABLE_STATES.includes(sbx.state)) {
      const joined = await joinOrRefuseStart(c, id, waitSince);
      if (joined) return joined;
      // Nothing to join: the start we saw gave its claim back, so the row we
      // hold is out of date. Judged by it, a stopped box reads as "not paused".
      invalidateSbx(id);
      sbx = await loadResumeTarget();
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    if (sbx.state === 'migrating') {
      return c.json({ error: 'resume already in progress', code: 'in_progress', state: sbx.state }, 409);
    }
    if (sbx.state !== 'stopped' && sbx.state !== 'archived') {
      const error = sbx.state === 'stopping'
        ? 'sandbox is still pausing; retry shortly'
        : 'sandbox not paused/stopped/archived';
      return c.json({ error, code: sbx.state === 'stopping' ? 'in_progress' : 'sandbox_not_paused', state: sbx.state }, 409);
    }
    // As /start: a stopped cell of an org switched off Workers stays stopped. The
    // edge's auto-resume gets 403, one of its REFUSED statuses, so it answers the
    // preview request at once instead of polling for a start that never comes.
    if (storageIsHostManaged(sbx.runtime ?? '') && !cellRuntimeEnabled(sbx.orgId)) {
      return c.json({ error: `runtime '${sbx.runtime}' is not enabled in this environment`, code: 'runtime_not_enabled', state: sbx.state },
        auth?.role === 'host' ? 403 : 501);
    }
    if (sbx.gpus) {
      const noAccess = await gpuAccessRefusal(sbx);
      if (noAccess) return c.json(noAccess, 403);
    }
    // Prepaid-credit gate — /resume starts compute exactly like /start. Gated
    // on the SANDBOX's org with no caller-role exemption: the edge proxy's
    // auto-resume authenticates with ADMIN_TOKEN, and an admin bypass would
    // let any inbound preview-URL request restart what the negative-balance
    // reaper stopped (verified: apps/edge/src/server.ts wakeIfNeeded → this
    // route). The 402 leaves the box stopped; the edge logs and gives up.
    // A deleted organization must not be told it is short of credits: that
    // implies paying would fix it. One query, two distinct answers.
    // The gate lets a start through when it cannot read the credit. Not for an
    // app: anyone on the internet can ask for that one, again and again. 429 is
    // a refusal the edge holds for 10 s and then asks about again. And read where
    // credit is written: a region's copy may still show what was spent.
    const gate = byApp ? await (await import('../billingGate')).creditGateAnswer(sbx.orgId, dbGlobal) : { reason: await creditGateBlockReason(sbx.orgId), looked: true };
    if (!gate.looked) {
      c.header('retry-after', '10');
      return c.json({ error: "the organization's credit could not be checked; try again shortly", code: 'credit_check_unavailable' }, 429);
    }
    const gateReason = gate.reason;
    if (gateReason === 'org_deleted') {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    if (gateReason === 'org_suspended') return suspendedResponse(c, sbx.orgId);
    if (gateReason === 'insufficient_credits') {
      return c.json({ error: 'insufficient credits — add credits to resume sandboxes', code: 'insufficient_credits' }, 402);
    }
    // The hard usage limit and the member cap, asked about the SANDBOX for the
    // edge's auto-resume. server.ts's spend gate asks both about the CALLER, and
    // a host key's org is the platform admin org, so an inbound preview request
    // restarted what the owner's hard limit stopped, and billed the uptime to a
    // creator past their personal cap (sandboxes.resume-spendlimit.int.test.ts).
    // The owner's own /resume already meets both checks there; operators stay
    // exempt, as there. 402 is one of the edge's REFUSED statuses: it answers
    // the request at once and does not poll.
    if (auth?.role === 'host') {
      if (isOverLimit(sbx.orgId)) {
        return c.json({ error: "usage limit reached for this sandbox's organization", code: 'usage_limit_exceeded' }, 402);
      }
      if (sbx.createdBy && isUserOverLimit(sbx.orgId, sbx.createdBy)) {
        return c.json({ error: "the sandbox creator's personal spend cap for this period is reached", code: 'user_usage_limit_exceeded' }, 402);
      }
    }
    // Its spend cap, or an ancestor's (max_cost_usd covers a tree), for every caller: the
    // edge's auto-resume included, so a preview request cannot restart what the budget reaper
    // stopped. 402 is one of the edge's REFUSED statuses.
    if (sbx.maxCostMicros != null || sbx.parentId != null) {
      const capped = await budgetRefusal(c, sbx);
      if (capped) return capped;
    }
    // A GPU has to be booked, and this route books nothing on the box's own host
    // (a cpu or RAM overshoot is tolerated there; a second owner of a GPU is not).
    // Every refusal above is settled, so it goes on as the /start it is.
    if (sbx.gpus) {
      const caller = auth?.role === 'host' ? { ...auth, role: 'org', orgId: sbx.orgId, hostId: undefined } as AuthCtx : auth;
      const { search } = new URL(c.req.url);
      return asCaller(caller).request(`/v1/sandboxes/${id}/start${search}`, { method: 'POST' });
    }
    // Atomic claim — serialize concurrent resumes (same race as /start: each
    // would reserve capacity + enqueue a start). Loser 409s; winner owns the row.
    // Every refusal below gives back exactly this claim (dropStartClaim, by its
    // token): a DELETE or a reaper that moved the row in between keeps it.
    // A visit's leave to wake it is a condition of the claim: the owner may have
    // taken it back since it was read, above, and been told so.
    const leave = byApp ? byApp.claim() : auth?.role === 'host' ? sqlExpr`${sandboxes.autoResume}` : sqlExpr`true`;
    const resumeClaim = await db.execute(sqlExpr`
      WITH prev AS (SELECT billable_since FROM ${sandboxes} WHERE id = ${id})
      UPDATE ${sandboxes}
         SET state = CASE WHEN state = 'archived' THEN 'unarchiving' ELSE 'starting' END,
             lifecycle_claimed_at = NOW(), ${clockRestartSql()}${byApp ? sqlExpr` || ${(await import('../apps/sleep')).VISIT_CLAIM}` : sqlExpr``}
       WHERE id = ${id} AND state IN ('stopped', 'archived') AND deleted_at IS NULL AND ${notDeletingSql()} AND ${leave}
       RETURNING id, state, lifecycle_claimed_at, extract(epoch from lifecycle_claimed_at)::text AS claim_token,
                 (SELECT billable_since FROM prev) AS prev_billable_since,
                 -- Whether the box is hot-paused, read by the claim itself (hotPause.ts): a host end report that
                 -- landed after the load above has given its room back, and a resume that still skipped the room
                 -- check would overcommit the host. Once claimed, a later report gives nothing back.
                 hot_paused_until`);
    if (!(resumeClaim as any[]).length) {
      // The browsers expiry sweep holds its delete (browsers/lifetimeKey.ts): not a resume in flight.
      if (await browserDeleting(db, id)) return c.json(SANDBOX_DELETING, 409);
      // Still down and nobody starting it: a visit's leave was taken back. Or, with
      // auto_resume on, another start won the claim and was then refused: ask again.
      const takenBack = async () => {
        if (auth?.role !== 'host') return false;
        const now = await loadResumeTarget();
        return !!now && ['stopped', 'archived'].includes(now.state) && (!!byApp || now.autoResume === false);
      };
      return (await joinOrRefuseStart(c, id, waitSince))
        ?? (await takenBack() ? notWoken() : null)
        ?? c.json({ error: 'resume already in progress', code: 'in_progress' }, 409);
    }
    const claim: StartClaim = { state: (resumeClaim as any[])[0].state, token: (resumeClaim as any[])[0].claim_token };
    const hotAtClaim = hotPauseHeld({ state: 'stopped', hotPausedUntil: (resumeClaim as any[])[0].hot_paused_until ?? null });
    invalidateSbx(id);   // the claim moved the row — see invalidateSbx()
    // Whatever fails from here on, a visit's claim is given back and the edge told to ask again.
    if (byApp) holdStartClaim(c, id, claim, askAgain);
    await settleArchivedTail(sbx, (resumeClaim as any[])[0]);
    // The org pool, as on /start, for every caller including the edge's
    // auto-resume (orgPool.ts). Checked AFTER the claim, as /start does: the
    // claimed row is in the org's running sum, so concurrent resumes of an
    // org's boxes see each other. Checked before it, concurrent resumes of
    // different stopped boxes all read the same sum and all passed, so an org
    // at its pool could resume any number of boxes at once. This box is
    // excluded from the sum and its size added.
    // A refusal gives the claim back where it came from (after the archived
    // tail was settled, as the other archived refusals below do). 429 is one of
    // the edge's REFUSED statuses (apps/edge/src/autoResume.ts): it answers the
    // visitor at once instead of polling a box that will not come up.
    {
      const pv = await poolViolation(db, sbx.orgId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, id);
      if (pv) {
        await dropStartClaim(id, claim, claim.state === 'unarchiving' ? 'archived' : 'stopped');
        return c.json(poolExceededBody(pv), 429);
      }
    }
    const minSecretPolicyV = await requiredSecretPolicyVForSandbox(id);
    const volNeeds = await sandboxMountPlacement(id);
    if (await (await import('../vol/rootVolume')).isRootSandbox(id)) {
      return startRootVolumeSandbox(c, auth, sbx, { claim, minSecretPolicyV, volNeeds, waitSince, route: 'resume' });
    }
    // A volume mounted exclusively: as on /start.
    if (volNeeds.minVolV > 0) {
      const refused = await exclusiveResumeRefusal(id, sbx.hostId);
      if (refused) {
        await dropStartClaim(id, claim, claim.state === 'unarchiving' ? 'archived' : 'stopped');
        return err(c, refused.status, refused.code, refused.message, refused.extra);
      }
    }
    if (sbx.state === 'archived') {
      // Same cross-host logic as /start above — re-pick a host via the
      // scheduler when the archive lives in S3, fall back to the original
      // when it's local-only. A disk-only generation (archiveMemoryDrop.ts)
      // lives in S3 too, tarball or not.
      let targetHostId: string | null = sbx.hostId; // none: see /start
      if (sbx.archiveS3Key || unarchiveSnapRefsPayloadFor(sbx as any)?.diskOnly === true) {
        try {
          // Same family pin as the /resume auto-migrate below — an archived
          // sandbox's snap was taken on the source CPU and only restores on
          // a compatible target. Read the source host's family up front
          // (one row, already-cached via the load above wouldn't be — just
          // fetch it explicitly).
          const [srcHostForFamily] = sbx.hostId
            ? await db.select({ family: hosts.family, metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, sbx.hostId)).limit(1)
            : [];
          const family = srcHostForFamily?.family || null;
          // Restore stays in-region — the S3 archive is region-local. No-op on
          // a single-region fleet.
          const sched = await schedule({
            cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
            gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
            region: normalizeToPublicRegion(sbx.region) ?? undefined,
            // Re-place onto a host that can RUN this backend, not merely fit it.
            runtime: sbx.runtime,
            family, minSecretPolicyV, ...volNeeds,
            // ...and every CPU feature that image was taken with (cpuFeatures.ts).
            memoryImageCpuFeatures: await memoryImageCpuFeatures(sbx, srcHostForFamily?.metadata),
            requiredVsockCid: sbx.vsockCid,
            ...poolPlacementOf(sbx),
            // The archived rootfs carries the template's guest-kernel modules.
            guestKernel: (await templateLocalityFor(sbx.templateId)).guestKernel,
          });
          if (sched) targetHostId = sched.hostId;
        } catch {}
      }
      if (!targetHostId) {
        await dropStartClaim(id, claim, 'archived');
        return c.json(NO_HOST_FOR_ARCHIVE, 503);
      }
      if (minSecretPolicyV) {
        const [targetHost] = await db.select({ secretPolicyV: hosts.secretPolicyV })
          .from(hosts).where(eq(hosts.id, targetHostId)).limit(1);
        if (Number(targetHost?.secretPolicyV ?? 0) < minSecretPolicyV) {
          await dropStartClaim(id, claim, 'archived');
          return c.json(SECRETS_UNSUPPORTED_BODY, 503);
        }
      }
      // An archived image may be restored on a replacement host. Move the
      // host pointer only if the unarchive claim still holds.
      if (targetHostId !== sbx.hostId) {
        await db.transaction(async (tx) => {
          const [locked] = await tx.select({ hostId: sandboxes.hostId, state: sandboxes.state })
            .from(sandboxes).where(eq(sandboxes.id, id)).limit(1).for('update');
          if (!locked || locked.hostId !== sbx.hostId || locked.state !== 'unarchiving') {
            throw new AdmissionConflictError('restore_state_changed', 'sandbox restore placement changed while it was being re-homed');
          }
          // A clean error on the new host: the old host's refusal is not this one's (see /start).
          await tx.update(sandboxes).set({ hostId: targetHostId, errorMessage: null }).where(eq(sandboxes.id, id));
        });
      }
      // The refs as of the claim, not as of the load at the top: the archive
      // memory drop (archiveMemoryDrop.ts) rewrites them only while the row is
      // 'archived', and the claim above moved it to 'unarchiving'. A payload
      // built from the earlier read could name a memory image dropped in
      // between. One primary-key read, on the rare path (16 unarchives against
      // 4,913 archives on prod in the week to 2026-11-05).
      const [atClaim] = await db.select({
        archiveS3Key: sandboxes.archiveS3Key, cpu: sandboxes.cpu, ramMb: sandboxes.ramMb, vsockCid: sandboxes.vsockCid,
        snapRefsRootfsKey: sandboxes.snapRefsRootfsKey, snapRefsRootfsSize: sandboxes.snapRefsRootfsSize,
        snapRefsMemKey: sandboxes.snapRefsMemKey, snapRefsMemSize: sandboxes.snapRefsMemSize,
        snapRefsSidecarKey: sandboxes.snapRefsSidecarKey, snapRefsSidecarSize: sandboxes.snapRefsSidecarSize,
        snapRefsBucket: sandboxes.snapRefsBucket, snapRefsDescriptorKey: sandboxes.snapRefsDescriptorKey,
        snapRefsDescriptorEtag: sandboxes.snapRefsDescriptorEtag, snapRefsGeneration: sandboxes.snapRefsGeneration,
        snapRefsMemDroppedGen: sandboxes.snapRefsMemDroppedGen, snapRefsUploadedAt: sandboxes.snapRefsUploadedAt,
        stoppedAt: sandboxes.stoppedAt, snapRefsCaptureToken: sandboxes.snapRefsCaptureToken,
        snapCaptureToken: sandboxes.snapCaptureToken,
      }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
      handOffStartClaim(c); // the restore's from here
      const unCmd = await enqueueHostCommand({
        hostId: targetHostId, sandboxId: id, op: 'sandbox.unarchive',
        // snapRefs when they are complete (or a disk-only generation) and
        // current: the agent rebuilds the jail from the CAS and never reads the
        // tarball (unarchivePayloadFor, migration.ts). A row that fails either
        // gate carries none and falls through to the tarball. s3Key stays as
        // the fallback for rows whose refs are missing, pre-v2 or stale — and
        // for every host that has not yet rolled the reader.
        payload: unarchivePayloadFor(id, (atClaim ?? sbx) as any),
      });
      const cmd = await waitForCommand(unCmd, unarchiveInlineWaitMs());
      if (cmd?.status === 'failed') return c.json({ error: 'unarchive failed' }, 500);
      if (cmd?.status !== 'done') return stillUnarchiving(c, id, targetHostId, unCmd);
    } else {
      // stopped — if source host can't take the start (lost or out of
      // capacity), kick off async migrate+start on an alternate host and
      // return early. rsync of a multi-GB rootfs takes minutes, so we can't
      // hold the HTTP response open for it; the dashboard / edge-proxy
      // auto-resume both observe `state` so 'migrating' → 'starting' →
      // 'running' is visible without polling /resume again.
      const [srcHost] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
      // FAIL OPEN on a missing cpu_used_pct, matching hostHealthGate. A single
      // heartbeat without the field used to read as 100 → >= refuse → the box was
      // force-migrated off its own warm source host, losing the in-memory stop-snap
      // (prod 2026-10-13). Unknown load must NOT evict a healthy source.
      const cpuPct = (srcHost?.metadata as any)?.cpu_used_pct;
      // A host can be perfectly healthy and still be unable to resume THIS box:
      // another sandbox now holds the guest address baked into its memory
      // snapshot, and the host will correctly refuse to double-allocate
      // (reclaimGuestIP, pause.go) — a duplicate guest IP is the 2026-08-05
      // outage where DNS resolves, TCP dies, and it reads as "no internet".
      //
      // 2026-08-07: start failed twice against a healthy host for exactly this,
      // and the tenant's client fell back to restore_from_backup — which brings
      // the box back COLD from a filesystem backup and silently discards the
      // guest RAM in stop-snap. On another host the address is free and the S3
      // stop-snap restores the SAME memory image, so the resume stays stateful.
      //
      // A stopped reservation is multi-owner by design: several snapshots may
      // name the same recycled address, and any one of them may resume while no
      // VM is live. Only an active neighbour proves the address is occupied.
      // The second proof is the host's own latest refusal, preserved in
      // error_message when /commands/complete converts failed-start → stopped.
      const activeIpNeighbour = !!sbx.internalIp && !!sbx.hostId
        && (await db.select({ id: sandboxes.id }).from(sandboxes).where(and(
             eq(sandboxes.hostId, sbx.hostId),
             eq(sandboxes.internalIp, sbx.internalIp),
             ne(sandboxes.id, id),
             // Deleted rows are not neighbours (see /start); the host still refuses a real duplicate.
             isNull(sandboxes.deletedAt),
             inArray(sandboxes.state, ['running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating']),
           )).limit(1)).length > 0;
      const refusedHereBefore = isGuestIpConflict(sbx.errorMessage);
      const ipConflict = activeIpNeighbour || refusedHereBefore;
      const sourceUnavailable = !srcHost || srcHost.state !== 'ready'
        || Date.now() - srcHost.lastHeartbeat.getTime() > 30_000;
      // ANTI-FLAP. refusedHereBefore (the source's own last guest-IP refusal)
      // normally re-homes the box. But when no live neighbour actually holds the
      // IP, that refusal is a stale/leaked host-agent reservation that FOLLOWS the
      // box: relocating only kills its process on one more host and leaks the
      // reservation there too, so it walks the whole fleet (prod 2026-10-13, boxes
      // 30+ hops across all 5 hosts). Once it has started across resume_flap_host_cap
      // distinct hosts recently, hold it on the source to settle (the agent releases
      // the stale reservation) rather than hop again. A live neighbour or a dead
      // source still relocate — those are real reasons to move.
      if (refusedHereBefore && !activeIpNeighbour && !sourceUnavailable
          && (await resumeHostHops(db, id)) >= resumeFlapHostCap()) {
        await dropStartClaim(id, claim);
        return c.json({
          error: 'resume is flapping across hosts on a stale guest-IP reservation; held on the source to settle',
          code: 'resume_flap_guard', state: 'stopped',
        }, 503);
      }
      const refsFresh = snapRefsFreshForCurrentStop(sbx);
      const hasOffHostSnapshot = refsFresh && hasCompleteImmutableResumeRefs(sbx);
      if (sourceUnavailable && !hasOffHostSnapshot) {
        await dropStartClaim(id, claim);
        return c.json({
          error: 'source host is unavailable and the latest stateful snapshot is not present off-host',
          code: 'relocation_snapshot_unavailable', state: 'stopped',
        }, 503);
      }
      // The CPU features the memory image needs from its restore host
      // (cpuFeatures.ts): the same family is not enough across kernels, and a
      // host that cannot offer them is no place to resume it either.
      const srcCpuFeatures = await memoryImageCpuFeatures(sbx, srcHost?.metadata);
      // Bounded by the same host-hop cap as /start's (resume_flap_host_cap).
      const cpuIncompatibleHere = cannotRestoreOn(srcCpuFeatures, srcHost?.metadata)
        && (await resumeHostHops(db, id)) < resumeFlapHostCap();
      // A hot-paused box (hotPause.ts) is still on its host, paused, with its
      // room there still booked: neither that room nor the host's CPU load is a
      // reason to move it. Its memory is nowhere else yet. As the claim read it,
      // never the earlier load: see hotAtClaim.
      const hotHere = hotAtClaim;
      const cantStartHere = ipConflict || sourceUnavailable
        || cpuIncompatibleHere
        // The admission rule reserveCapacity() applies to a resident /start, not
        // the raw totals: a host filled past its raw line under an alloc ratio > 1
        // can still take its own box back, and must not push it across hosts.
        // At the guest's RAM: a burst RAM sandbox resumes its image at its burst_ram_mb (scheduler.ts guestRamMb),
        // and this resident path books nothing more before the start is queued.
        || (!hotHere && !residentStartFits(srcHost, { cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb }))
        || (!hotHere && cpuPct != null && Number(cpuPct) >= hostCpuRefusePct())
        // CP can't reach this host's data plane → resuming here is a black hole
        // (exec/files would fail). Force a migrate to a reachable host instead.
        || srcHost.proxyReachable === false
        || Number(srcHost.secretPolicyV ?? 0) < minSecretPolicyV
        || !hostMeetsVol(srcHost, volNeeds);
      if (cantStartHere) {
        // Pin the auto-migrate target to the source's snapshot-compatibility
        // family. Without this, /resume on a saturated source could re-home
        // a stopped sandbox onto a host whose CPU can't restore the snap
        // and the user would wait two minutes for an S3 fetch that ends in
        // a CH /restore failure. Empty source-family (legacy host pre-
        // taxonomy) → null, which the scheduler treats as no pin.
        const family = srcHost?.family || null;

        // Phase 2 replica-aware scheduling: before falling into the
        // generic same-family scheduler, ask if any family peer already
        // holds a warm cache of THIS sandbox's current snap_version.
        // If so, that peer wins outright — restoring from local disk
        // hits the same 154 ms host-side path as a same-host /resume
        // (vs the cold-cache cross-host path's ~190 s disk-bound fetch
        // measured 2026-05-28). Filter by capacity + freshness inline so
        // we never pick a saturated or lost replica.
        //
        // This picker HAND-ROLLS its health predicates instead of embedding
        // hostHealthGate(), and the divergence is older than the memory gate:
        // it has never checked disk-full, load1 or cordoned. That is a
        // PRE-EXISTING gap, not something this branch introduced, and closing it
        // means changing which hosts a cross-host resume will accept — a
        // separate change with its own blast radius. What is NOT acceptable is
        // shipping a memory refuse that this path can route straight around, so
        // the memory clause is added below and the remaining three omissions are
        // pinned by a source guard in hostHealthGate.test.ts. Anyone widening or
        // narrowing this set has to edit that guard and say why.
        let sched: { hostId: string; vsockCid: number } | null = null;
        if (family) {
          const replicas = await db.execute(sqlExpr`
            SELECT r.host_id AS "hostId"
              FROM sandbox_replicas r
              JOIN ${hosts} h ON h.id = r.host_id
             WHERE r.sandbox_id   = ${id}
               AND r.snap_version = (SELECT snap_version FROM ${sandboxes} WHERE id = ${id})
               AND h.state        = 'ready'
               AND h.family       = ${family}
               AND ${cpuFeaturesGate(srcCpuFeatures, sqlExpr`h.metadata`)}
               -- Host pool fence (src/hostPools.ts), the same tiers schedule()
               -- would try: an unpooled box never resumes onto a dedicated host.
               AND h.pool = ANY(ARRAY[${sqlExpr.join(poolTiers(poolPlacementOf(sbx)).map((t) => sqlExpr`${t}`), sqlExpr`, `)}]::text[])
               AND h.id           <> ${srcHost?.id ?? ''}
               AND extract(epoch from now() - h.last_heartbeat) < 30
               AND (h.cpu_total      - h.cpu_allocated)      >= ${sbx.cpu}
               AND (h.ram_total_mb   - h.ram_allocated_mb)   >= ${guestRamMb(sbx)}
               AND (h.disk_total_gb  - h.disk_allocated_gb)  >= ${sbx.diskGb}
               AND COALESCE((h.metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
               -- FAIL-OPEN (0), matching hostHealthGate and deliberately NOT the
               -- fail-CLOSED 100 the cpu clause above uses. Fail-closed here
               -- would make every replica ineligible until the whole fleet has
               -- rolled, silently turning off replica-aware resume — the ~190 s
               -- cold-fetch path would quietly become the only one.
               AND COALESCE((h.metadata->>'mem_used_pct')::float, 0) < ${hostRamRefusePct()}
               AND COALESCE(h.proxy_reachable, true)
               AND ${sourceUnavailable
                 ? sqlExpr`COALESCE(h.metadata->>'s3Configured', 'false') = 'true'`
                 : sqlExpr`true`}
             ORDER BY h.cpu_allocated ASC, r.warmed_at DESC
             LIMIT 1
          `) as Array<{ hostId: string }>;
          if (replicas.length > 0) {
            // Allocate capacity on the replica host so the scheduler's
            // pool view stays consistent — same accounting the generic
            // schedule() path performs.
            const placement = await scheduleOnHost(replicas[0].hostId, {
              cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
              gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType, minSecretPolicyV, ...volNeeds,
              // A warm replica is still a NAMED host that has to be able to run
              // this backend. The replica was chosen for its warm rootfs, which
              // says nothing about which runners the host advertises.
              runtime: sbx.runtime,
              requiredVsockCid: sbx.vsockCid,
              // Warm bytes do not change which guest kernel the rootfs boots on.
              guestKernel: (await templateLocalityFor(sbx.templateId)).guestKernel,
            });
            if (placement) {
              sched = placement;
              console.log(`[resume] ${id}: replica-warm hit on host=${placement.hostId} family=${family}`);
            }
          }
        }
        if (!sched) {
          // Same rule as /start: the carried guest IP must be free on the target.
          sched = await scheduleAvoidingGuestIp({
            cpu: sbx.cpu, ramMb: guestRamMb(sbx), diskGb: sbx.diskGb,
            gpus: sbx.gpus ?? 0, gpuType: sbx.gpuType,
            region: normalizeToPublicRegion(sbx.region) ?? undefined,
            // Re-place onto a host that can RUN this backend, not merely fit it.
            runtime: sbx.runtime,
            family, minSecretPolicyV, ...volNeeds,
            // Same rule as /start: every CPU feature the image was taken with.
            memoryImageCpuFeatures: srcCpuFeatures,
            // When the source is only unusable FOR THIS BOX — its guest address
            // is held by a live neighbour — the host is otherwise healthy and
            // the scheduler will happily pick it again. The migrate branch below
            // requires a DIFFERENT host, so re-picking the source silently falls
            // through to a resume that is guaranteed to hit the same conflict.
            // The other cantStartHere reasons (dead, out of capacity,
            // unreachable) already make the source unschedulable on their own.
            excludeHostIds: [sbx.hostId!],
            // A dead source cannot provide the rsync fallback used by
            // migrateSandbox. In that case only an S3-capable target is valid.
            requireS3Configured: sourceUnavailable,
            ...await templateLocalityFor(sbx.templateId),
            capacityReconcileExcludeSandboxId: id,
            requiredVsockCid: sbx.vsockCid,
          }, sbx, 'resume');
        }
        if (sched && sched.hostId !== sbx.hostId) {
          const target = sched.hostId;
          // schedule()/scheduleOnHost() did not merely PICK the target, they
          // already booked this sandbox's cpu/ram/disk on its host row. That
          // booking is only backed by anything if the box actually ends up
          // running there, so every exit below that leaves it on the source has
          // to give the capacity back. Without that, each refused cross-host
          // resume shaves the target's schedulable capacity, and a box that can
          // never move (incompatible snapshot, no S3 refs, unhealthy target)
          // walks a healthy host down to "no capacity" one retry at a time. The
          // reconciler's capacity recompute heals the drift on its next cycle,
          // but only for hosts inside this CP's region scope and only after the
          // target has already been refusing placements for up to a cycle.
          const unbookTarget = () =>
            releaseCapacity(target, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
          // NEVER 200 A MOVE THAT CANNOT HAPPEN. Between hosts the only transport
          // is the box's CURRENT stop-snapshot in S3 (crossHostTransferRefusal: no
          // host-to-host rsync on this fleet). A box stopped or paused moments ago
          // has not finished uploading it (~30 s for a small box), and this branch
          // used to answer 200 'migrating' regardless: migrateSandbox waited its
          // 30 s, refused, and rolled the box back to 'stopped' while the caller
          // believed it was coming up (Dev 2026-10-16: pause, then resume on a full
          // source, 1 run in 4 of lifecycle.pause_resume). Give an upload that is
          // plausibly in flight a bounded chance to land; otherwise refuse now with
          // a retryable 503 and leave the box exactly where it was.
          let moveRow = sbx;
          const [tgtAddr] = await db.select({ publicIp: hosts.publicIp, internalIp: hosts.internalIp })
            .from(hosts).where(eq(hosts.id, target)).limit(1);
          // migrateSandbox's own same-box test: equal internal IPs count only when both are set.
          const sameBox = !!srcHost && !!tgtAddr && (srcHost.publicIp === tgtAddr.publicIp
            || (!!srcHost.internalIp && !!tgtAddr.internalIp && srcHost.internalIp === tgtAddr.internalIp));
          const transferRefusal = () => crossHostTransferRefusal({
            sameBox,
            haveRootfsKey: !!moveRow.snapRefsRootfsKey,
            haveMemKey: !!moveRow.snapRefsMemKey,
            refsFresh: snapRefsFreshForCurrentStop(moveRow),
            sandboxId: id,
          });
          let refusal = transferRefusal();
          const uploadPlausible = !!(srcHost?.metadata as any)?.s3Configured && !!moveRow.stoppedAt
            && Date.now() - new Date(moveRow.stoppedAt).getTime() < RESUME_SNAPSHOT_UPLOAD_RECENT_MS;
          if (refusal && uploadPlausible) {
            const deadline = Date.now() + RESUME_SNAPSHOT_WAIT_MS;
            while (refusal && Date.now() < deadline) {
              await Bun.sleep(250);
              const [r] = await db.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
              if (!r || r.deletedAt) break;
              moveRow = r;
              refusal = transferRefusal();
            }
          }
          if (refusal) {
            await unbookTarget();
            await dropStartClaim(id, claim);
            c.header('Retry-After', String(spreadRetryAfterSeconds(RESUME_SNAPSHOT_RETRY_AFTER_S)));
            return c.json({
              error: 'this sandbox\'s host cannot take it back right now, and its latest snapshot is not '
                + 'off-host yet (it uploads within about a minute of a stop); retry shortly',
              code: 'relocation_snapshot_pending', state: 'stopped',
            }, 503);
          }
          // The upload may have landed during the wait: the start below names the
          // refs as they are NOW, not as the claim read them.
          const moveHasOffHostSnapshot = snapRefsFreshForCurrentStop(moveRow) && hasCompleteImmutableResumeRefs(moveRow);
          (async () => {
            // Hand the resume claim over to migrateSandbox instead of pre-setting
            // 'migrating' here. migrateSandbox accepts a row in 'running' or
            // 'stopped' ONLY and makes the 'migrating' transition itself, in one
            // conditional UPDATE — so pre-setting the state made the very next
            // call throw "sandbox in migrating, can't migrate" and no cross-host
            // resume could ever complete. Exclusivity is not what the pre-set was
            // providing: the atomic claim at the top of this route is what makes
            // a second /resume 409, and migrateSandbox's own claim is what makes
            // a second migration of the same box refuse. This UPDATE releases
            // only a claim we still hold — if the row moved on under us (a
            // stuck-'starting' reap, a delete) we are not its owner any more and
            // must not migrate on top of whoever is.
            if (!await dropStartClaim(id, claim)) {
              console.warn(`[resume] ${id}: resume claim lost before migrate, releasing capacity on ${target}`);
              await unbookTarget();
              return;
            }
            invalidateSbx(id);
            try {
              // The start below follows: the source keeps its copy until the
              // target runs the box (relocationOrigin.ts).
              await migrateSandbox(id, { targetHostId: target, keepStopped: true, keepSourceUntilRunning: true });
              // The move gave the claim up. A visit takes a new one, under the same
              // leave and as open to a Stop as the first, before it publishes the start.
              let visit: SQL | null = null;
              if (byApp) {
                const [again] = await db.execute(sqlExpr`
                  UPDATE ${sandboxes} SET state = 'starting', lifecycle_claimed_at = NOW(), metadata = metadata || ${(await import('../apps/sleep')).VISIT_CLAIM}
                   WHERE id = ${id} AND state = 'stopped' AND deleted_at IS NULL AND ${byApp.claim()}
                  RETURNING extract(epoch from lifecycle_claimed_at)::text AS token`) as unknown as Array<{ token: string }>;
                const stands = !!again && await byApp.stands();
                if (again && !stands) await dropStartClaim(id, { state: 'starting', token: again.token });
                visit = stands ? sqlExpr`state = 'starting' AND extract(epoch from lifecycle_claimed_at)::text = ${again!.token} AND ${byApp.claim()}` : sqlExpr`false`;
              }
              // 'starting' and the start commit together, and only onto a live
              // row: a DELETE after the migrate returned must not be answered by
              // booting the box on the target (migration.ts, the same race).
              const queued = await db.transaction(async (tx) => {
                const r = await tx.update(sandboxes).set({ state: 'starting', lifecycleClaimedAt: sqlExpr`NOW()` })
                  .where(and(eq(sandboxes.id, id), sqlExpr`deleted_at IS NULL`, ...(visit ? [visit] : []))).returning({ id: sandboxes.id });
                if (!r.length) return false;
                // No egress payload spread here: `sandbox.start` is classified
                // fresh-TAP, so enqueueHostCommand replays the policy itself. The
                // branch this merged with still spread it by hand, which is now
                // the one way to get a policy that is one read out of date.
                // Same fields as the in-place start above — this is the
                // CROSS-HOST arm, which is precisely where they matter.
                // Refs only when they are complete and describe the current stop
                // (moveHasOffHostSnapshot); otherwise the migrated local capture is
                // the only copy the target may resume.
                await enqueueHostCommand({ hostId: target, sandboxId: id, op: 'sandbox.start',
                  payload: { sandboxId: id, runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker ?? undefined,
                    ...(moveHasOffHostSnapshot ? { snapRefs: {
                      rootfsManifestKey: moveRow.snapRefsRootfsKey, rootfsSizeBytes: moveRow.snapRefsRootfsSize ?? 0,
                      memManifestKey: moveRow.snapRefsMemKey, memSizeBytes: moveRow.snapRefsMemSize ?? 0,
                      sidecarS3Key: moveRow.snapRefsSidecarKey ?? '', sidecarSizeBytes: moveRow.snapRefsSidecarSize ?? 0,
                      s3Bucket: moveRow.snapRefsBucket ?? '', descriptorKey: moveRow.snapRefsDescriptorKey ?? '',
                      descriptorETag: moveRow.snapRefsDescriptorEtag ?? '', generation: moveRow.snapRefsGeneration ?? '',
                      captureToken: moveRow.snapCaptureToken ?? '',
                    } } : {}) } }, tx);
                return true;
              });
              invalidateSbx(id);
              if (!queued) {
                console.warn(`[resume] ${id}: deleted${byApp ? ', or its app no longer to be woken,' : ''} after the migrate, start not queued; releasing capacity on ${target}`);
                await unbookTarget();
                return;
              }
              wakeHost(target);
            } catch (e: any) {
              console.warn(`[resume] async migrate+start ${id}: ${e?.message ?? e}`);
              // migrateSandbox's rollback is non-destructive — the box is back on
              // (or never left) the source, stopped and startable there — so the
              // target is holding a reservation for a VM it will never run.
              // Never over a tombstone: a delete mid-migrate owns the row.
              await db.update(sandboxes).set({ state: 'stopped' })
                .where(and(eq(sandboxes.id, id), sqlExpr`deleted_at IS NULL`)).catch(() => {});
              invalidateSbx(id);
              await unbookTarget();
            }
          })();
          await audit(auth, 'sandbox.resume', id, c);
          return c.json({ id, state: 'migrating', host_id: target });
        }
        if (minSecretPolicyV && Number(srcHost?.secretPolicyV ?? 0) < minSecretPolicyV) {
          await dropStartClaim(id, claim);
          return c.json(SECRETS_UNSUPPORTED_BODY, 503);
        }
        // cantStartHere was proven above. Falling through would reserve and
        // enqueue on the dead/saturated/refusing source—the exact retry loop
        // this path exists to avoid. Leave the snapshot untouched and make the
        // lack of a compatible target explicitly retryable.
        if (sched?.hostId === sbx.hostId) {
          await releaseCapacity(sched.hostId, sbx.cpu, guestRamMb(sbx), sbx.diskGb, sbx.gpus ?? 0).catch(() => {});
        }
        await dropStartClaim(id, claim);
        return c.json({
          error: 'no compatible host currently has enough capacity to resume this sandbox',
          code: 'relocation_unavailable', state: 'stopped',
        }, 503);
      }
    }
    const [fresh] = await db.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    if (minSecretPolicyV) {
      const [freshHost] = await db.select({ secretPolicyV: hosts.secretPolicyV })
        .from(hosts).where(eq(hosts.id, fresh!.hostId!)).limit(1);
      if (Number(freshHost?.secretPolicyV ?? 0) < minSecretPolicyV) {
        // An unarchive that landed leaves the bytes local: 'stopped' either way.
        await dropStartClaim(id, claim);
        return c.json(SECRETS_UNSUPPORTED_BODY, 503);
      }
    }
    // Same tombstone re-check as /start, for the same reason: this route also
    // waits inline on sandbox.unarchive (UNARCHIVE_INLINE_WAIT_MS), and a
    // DELETE landing inside that window must not have its tombstone overwritten
    // by an unconditional 'starting'. See the long note at the /start claim.
    //
    // Nothing to unbook here: on this path the box stays on its source host and
    // no capacity was reserved by this request — the only bookings /resume makes
    // are schedule()'s for a cross-host move, and that branch returns above.
    //
    // 'unarchiving' is accepted for the same reason as in /start: the claim above
    // lands an archived box there and the unarchive completion never moves it.
    //
    // A visit's start is published only while its app still lets it, and in one
    // transaction with its command: a Stop finds the claim, or the start.
    if (byApp && !(await byApp.stands())) {
      await dropStartClaim(id, claim);
      return notWoken();
    }
    const publish = (ex: typeof db) => ex.execute(sqlExpr`
      UPDATE ${sandboxes}
         SET state = 'starting', lifecycle_claimed_at = NOW()
       WHERE id = ${id} AND ${startClaimHeld(claim)} AND deleted_at IS NULL
         AND extract(epoch from lifecycle_claimed_at)::text = ${claim.token} AND ${byApp ? byApp.claim() : sqlExpr`true`}
       RETURNING id`);
    const stillOurs = byApp ? null : await publish(db);
    if (stillOurs && !(stillOurs as any[]).length) {
      invalidateSbx(id);
      console.warn(`[resume] ${id}: claim lost during unarchive wait (deleted or re-claimed) — not enqueueing start`);
      return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    }
    invalidateSbx(id);
    // Carry snap_refs into the start command. Lets the host-agent
    // fetch the rootfs + memory snapshot from S3 if the local
    // stop-snap dir is missing (e.g. after a host restart that lost
    // the jaildir, or after a cleanup script). Without this the host
    // would hit "read stop-meta: ENOENT" and fail-start.
    const resumeRefsFresh = snapRefsFreshForCurrentStop(fresh!);
    if (hasCompleteImmutableResumeRefs(fresh!) && !resumeRefsFresh) {
      console.log(`[resume] ${id}: withholding snap refs (generation ${fresh!.snapRefsGeneration} uploaded before the current stop)`);
    }
    const snapRefs = hasCompleteImmutableResumeRefs(fresh!) && resumeRefsFresh ? {
      rootfsManifestKey: fresh!.snapRefsRootfsKey,
      rootfsSizeBytes:   fresh!.snapRefsRootfsSize ?? 0,
      memManifestKey:    fresh!.snapRefsMemKey,
      memSizeBytes:      fresh!.snapRefsMemSize ?? 0,
      sidecarS3Key:      fresh!.snapRefsSidecarKey ?? '',
	  sidecarSizeBytes:  fresh!.snapRefsSidecarSize ?? 0,
      s3Bucket:          fresh!.snapRefsBucket ?? '',
      descriptorKey:     fresh!.snapRefsDescriptorKey ?? '',
      descriptorETag:    fresh!.snapRefsDescriptorEtag ?? '',
      generation:        fresh!.snapRefsGeneration ?? '',
      captureToken:      fresh!.snapCaptureToken ?? '',
    } : null;
    // Egress policy replay: spliced in by enqueueHostCommand (fresh-TAP op).
    const start = {
      hostId: fresh!.hostId!, sandboxId: id, op: 'sandbox.start' as const,
      // The same identity and env as every other start: this resume may land
      // on a host that has never held the sandbox, a cell's credential is
      // derived per host, and without its worker a woken cell roots celld at
      // the org root — another fleet (dev, 2026-10-20). A resume is a boot.
      payload: { sandboxId: id, runtime: fresh!.runtime, orgId: fresh!.orgId, worker: fresh!.worker ?? undefined,
                 envVars: fresh!.envVars ?? {},
                 ...(snapRefs ? { snapRefs } : {}) },
    };
    if (!byApp) await enqueueHostCommand(start);
    else {
      const published = await db.transaction(async (tx) => {
        if (!(await publish(tx as unknown as typeof db) as any[]).length) return false;
        await enqueueHostCommand(start, tx);
        return true;
      });
      invalidateSbx(id);
      if (!published) { await dropStartClaim(id, claim); return notWoken(); }
      handOffStartClaim(c);
      wakeHost(fresh!.hostId!);
    }
    await audit(auth, 'sandbox.resume', id, c);
    const seen: WaitSeen = {};
    const finalState = await maybeWait(c, id, 'starting', undefined, { since: waitSince, seen });
    return waitedLifecycleResponse(c, { id, state: finalState, host_id: fresh!.hostId, ...(await startRestoreFields(id, finalState, waitSince, seen)) }, START_JOINABLE_STATES);
  }))

  // POST /:id/egress-policy — per-sandbox outbound network policy. Translates to
  // nftables rules matched on the sandbox's source IP (host-agent egress.go).
  // Same threat coverage as CubeVS's eBPF egress filter.
  //
  // The mode names describe the LIST's role, NOT the default verdict:
  //   - "allow" mode → listed CIDRs are dropped, default = accept. The list is
  //     a deny-list within an otherwise open egress (default-allow).
  //   - "deny"  mode → listed CIDRs are accepted, default = drop. The list is
  //     an allow-list within an otherwise closed egress (default-deny).
  //
  // Body shape:
  //   { "mode": "allow", "cidrs": ["169.254.169.254/32", "10.0.0.0/8"] }
  //       → block IMDS + RFC1918, allow everything else
  //   { "mode": "deny",  "cidrs": ["1.1.1.1/32", "8.8.8.8/32"] }
  //       → only those two CIDRs reachable, block everything else
  //   { "mode": "allow", "cidrs": ["0.0.0.0/0"] }  → kill all egress (drop 0/0)
  //   { "mode": "deny",  "cidrs": [] }             → kill all egress (default-deny, no exceptions)
  //
  // BEWARE: `{mode:"deny", cidrs:["0.0.0.0/0"]}` does NOT kill egress — it
  // ACCEPTS 0/0 (which matches every packet) and never reaches the default.
  // Use one of the two correct kill-all forms above.
  .post('/:id/egress-policy', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // CIDRs are strictly validated + canonicalized (see ./egressCidr) BEFORE they
    // reach the host-agent, which feeds each to `nft ... ip daddr <cidr>` as root:
    // this blocks nft-arg injection, rejects malformed entries (which would flush
    // then half-rebuild the chain and silently re-open a locked-down sandbox), and
    // refuses entries that target the sandbox /16 (neighbors are isolated).
    const body = z.object({
      mode: z.enum(['allow', 'deny']),
      cidrs: egressCidrList,
    }).parse(await c.req.json());
    const cidrs = Array.from(new Set(body.cidrs)); // dedupe canonicalized entries
    // Translated into the same canonical policy the /network surface uses, so
    // there is ONE enforcement path, one persisted shape and one replay — not a
    // second legacy pipeline quietly diverging from the first.
    const res = await applyNetworkPolicy(c, id, policyFromLegacy(body.mode, cidrs));
    if (!res.ok) return res.response;
    await audit(auth, 'sandbox.egress_policy', id, c);
    // The original surface's answer stays byte-for-byte what it always was
    // (callers compare it whole). Whether a stored policy is pending is on
    // GET /:id/network.
    return c.json({ ok: true, mode: body.mode, cidrs });
  })

  // GET /:id/network — read back the policy IN FORCE, in E2B's vocabulary.
  //
  // "In force" includes the transform rules derived from this sandbox's live
  // org-secret bindings, because those are genuinely applied to the datapath and
  // a read-back that omitted them would report a policy the sandbox is not
  // running. They are reflected but not WRITABLE: POST below replaces only the
  // tenant's own fields (see applyNetworkPolicy), and the header values here are
  // placeholders — bearer capabilities for this sandbox, never the credential.
  .get('/:id/network', async (c) => {
    const id = c.req.param('id');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const p = storedPolicy(sbx);
    const appliedAt = (sbx.metadata as any)?.network?.applied_at;
    // Pending: stored while the sandbox was not running (applied_at is an
    // explicit null), not yet carried by a boot the host confirmed.
    const pending = !!p && appliedAt === null;
    try {
      // `p` is passed as `owned` so the read-back can separate what the tenant
      // wrote from what the bindings added — see toPublicView.
      const effective = await effectivePolicy(db, id, p);
      return c.json({ ...toPublicView(effective ?? policyFromLegacy('allow', []), appliedAt, p), pending });
    } catch (e: any) {
      // Unreachable through the API — bind and POST both refuse an over-cap
      // merge — so this is a hand-edited row, and a read is the wrong place to
      // 500 over it. Report the tenant's policy and say what is wrong with the
      // rest rather than inventing a rule set.
      if (e instanceof PolicyCapError) {
        return c.json({
          ...toPublicView(p ?? policyFromLegacy('allow', []), appliedAt, p),
          pending,
          warning: `${e.message}; secret transform rules are not being applied`,
        });
      }
      throw e;
    }
  })

  // GET /:id/network/blocked — the egress this sandbox's policy denied, read
  // from the host's in-memory buffer (api/network.ts blockedView). Same auth
  // and org scope as GET /:id/network. Only a running sandbox has a host
  // holding the buffer; any other state answers `live: false` with no host
  // call, and a host that predates the op answers `host_unsupported`.
  .get('/:id/network/blocked', async (c) => {
    const id = c.req.param('id');
    // The lite row: state and host_id are all this reads, and env_vars has a
    // frozen full-row budget (dbEgress.guard.test.ts).
    const { sbx } = await loadSbxLite(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    const empty = { sandbox_id: id, live: false, state: sbx.state, capacity: BLOCKED_CAPACITY, evicted: 0, firewall_recording: false, entries: [] };
    if (sbx.state !== 'running' || !sbx.hostId) return c.json({ ...empty, reason: 'sandbox_not_running' });
    const cmdId = await enqueueHostCommand({
      hostId: sbx.hostId, sandboxId: id, op: 'sandbox.egress_blocked', payload: { sandboxId: id },
    });
    const cmd = await waitForCommand(cmdId, BLOCKED_READ_WAIT_MS, 25);
    if (!cmd) return c.json({ error: 'the host did not answer in time', code: 'blocked_read_timeout' }, 504);
    if (cmd.status === 'failed') {
      if (/^unknown op:/.test(String(cmd.errorMessage ?? ''))) return c.json({ ...empty, reason: 'host_unsupported' });
      return c.json({ error: 'the host could not read the blocked connections', code: 'blocked_read_failed' }, 502);
    }
    return c.json({ sandbox_id: id, live: true, state: 'running', ...blockedView(cmd.result) });
  })

  // POST /:id/network — E2B's updateNetwork. REPLACE semantics, not merge: the
  // body is the complete new policy, and `{}` clears every rule. Merging would
  // make "lock this down" depend on what was there before, which is the wrong
  // default for a security control.
  //
  // "The body is the complete new policy" is scoped to the fields the TENANT
  // owns (v/allow/deny/domains/allowDns/rules/proxy). The transform rules that
  // carry an org secret's placeholder are not among them: they are derived from
  // sandbox_secret_bindings on every push and are neither read from nor written
  // to this body. So an edit here cannot clear them, and cannot set them either.
  //
  //   { "allow_internet_access": false }
  //   { "deny_out": ["0.0.0.0/0"], "allow_out": ["api.example.com"] }
  //   { "deny_out": ["8.8.8.8"] }
  //   { "rules": { "api.example.com": [{ "transform": { "headers": {"X-H":"v"} } }] } }
  .post('/:id/network', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => ({}));
    // Accept both the wrapped form ({network:{...}}, matching create) and the
    // bare form the SDKs send ({allowOut, denyOut, rules}). Only a `network` key
    // means wrapped: a bare body may also carry allow_internet_access (our own
    // 400 tells callers to add it beside allow_out), and normalizeNetwork reads
    // that key inside `network` too, so wrapping keeps the lists with it.
    const wrapped = raw && typeof raw === 'object' && 'network' in raw;
    let policy: NetworkPolicy | null;
    try {
      // An empty body is a valid instruction ("clear everything"), so it
      // normalizes to the open policy rather than being treated as "no change".
      policy = normalizeNetwork(wrapped ? raw : { network: raw ?? {} }) ?? policyFromLegacy('allow', []);
    } catch (e: any) {
      return c.json({ error: String(e?.message ?? e), code: e instanceof ResidentialProxyUnavailable ? e.code : 'network_policy_invalid' }, 400);
    }
    if (policy.residential && !residentialProxyEnabled()) {
      const e = new ResidentialProxyUnavailable();
      return c.json({ error: e.message, code: e.code }, 400);
    }
    // A browser's sandbox (metadata.browser_id, which only the browsers service sets) keeps
    // the browser's residential shape whatever the request says of it (network.ts
    // browserNetworkUpdate). browser_id never changes, so the unlocked read is enough.
    const lite = await loadSbxLite(c);
    if (lite.sbx && !lite.sbx.deletedAt && typeof (lite.sbx.metadata as any)?.browser_id === 'string') {
      let upd: ReturnType<typeof browserNetworkUpdate>;
      const direct = policy.residential ? await (await import('../browsers/auto')).autoDirectFor((lite.sbx.metadata as any).browser_id) : [];
      try { upd = browserNetworkUpdate(policy, storedPolicy(lite.sbx), direct); }
      catch (e: any) { return c.json({ error: String(e?.message ?? e), code: 'network_policy_invalid' }, 400); }
      if ('refused' in upd) return c.json({ error: upd.refused, code: 'browser_managed_proxy' }, 409);
      policy = upd.policy;
    }
    // Same paid-org rule as create, asked of the SANDBOX's org: that is the org
    // the host's grant re-check asks about. A missing or deleted row falls
    // through to applyNetworkPolicy's own 404.
    let residentialExit: SandboxExit | null = null;
    if (policy.residential) {
      const { sbx } = lite;
      // Targeting is the sandbox's org's to have (residential.targeting_enabled or its override).
      const targetingOff = residentialTargetingOff(policy.residential, sbx?.orgId ?? auth.orgId);
      if (targetingOff) return c.json({ error: targetingOff.message, code: targetingOff.code }, 400);
      if (sbx && !sbx.deletedAt && !(await residentialProxyPaidFor(sbx.orgId))) {
        const e = new ResidentialProxyRequiresPayment();
        return c.json({ error: e.message, code: e.code }, 402);
      }
      const e = await residentialBudgetRefusal();
      if (e) return c.json({ error: e.message, code: e.code }, 503);
      // A targeted exit is looked up through this sandbox's own session before the policy is
      // applied (residentialExit.ts), and refused like a create's.
      if (sbx && !sbx.deletedAt) {
        const checked = await checkResidentialExit({ id: sbx.id, orgId: sbx.orgId, metadata: sbx.metadata }, policy.residential);
        if (checked?.refusal) {
          return c.json({ error: `residential_proxy: ${checked.refusal.message}`, code: checked.refusal.code, residential_exit: checked.exit }, 502);
        }
        residentialExit = checked?.exit ?? null;
      }
    }
    const res = await applyNetworkPolicy(c, id, policy);
    if (!res.ok) return res.response;
    await audit(auth, 'sandbox.network', id, c);
    // Answered with the policy that was actually APPLIED — the tenant's fields
    // plus the derived binding rules and domains — not just the half the request
    // supplied. `policy` (what was STORED) rides along as `owned`, so a client
    // that re-POSTs the response's `owned` block sends back exactly what it just
    // set instead of freezing the derived half into its own policy.
    // A stored-only apply (stopped / archived / failed-start) answers the same
    // view with `applied_at: null, pending: true`: the next boot applies it.
    return c.json({
      ok: true, ...toPublicView(res.wire, res.pending ? null : new Date().toISOString(), res.owned),
      pending: res.pending,
      ...(res.warning ? { warning: res.warning } : {}),
      ...(residentialExit ? { residential_exit: residentialExit } : {}),
    });
  })

  .post('/:id/expose', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = exposeReqSchema.parse(await c.req.json());

    // The handler reads state and deletedAt, and exposePorts reads the row
    // itself, so this is the narrow by-id read (id, state, internal_ip,
    // deleted_at) under the same org scope as loadSbx. The full row carried
    // env_vars (prod: ~24 KB average) on every re-expose, which clients send
    // every ~5 s; the lite row after it was still 2.7 KB of columns nothing here
    // reads, at ~9.8 exposes a second (prod 2026-11-05: ~26 KB/s of billed
    // database egress).
    const sbx = await sandboxRunningRowById(auth, id);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // A sealed browser's sandbox (browsers/sealedSandbox.ts) publishes its own CDP port, privately,
    // and nothing else (Chromium's own DevTools port would hand out its cookies). After the org-scoped read.
    // The browser's own port, privately, is never asked about (the browsers service re-exposes it).
    const sealed = sealedExposeRefusal(body);
    if (sealed && await browserSandboxSealed(id, undefined, { touch: true })) {
      await writeAudit(c, 'sandbox.sealed_refused', { resourceType: 'sandbox', resourceId: id, status: 'denied', metadata: { code: sealed.body.code, what: 'expose' } });
      return c.json(sealed.body, sealed.status);
    }
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', code: 'sandbox_not_running' }, 409);
    // celld's internal listener on a cell is never published. The runtime is
    // read only for those two ports, so the narrow row every re-expose reads
    // (~10/s on prod, pinned by expose.egress.int.test.ts) stays as it is.
    if (CELLD_INTERNAL_PORTS.has(body.port)) {
      const [rt] = await db.select({ runtime: sandboxes.runtime }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
      const internalPort = celldInternalPortRefusal(rt?.runtime, [body.port]);
      if (internalPort) return err(c, 400, 'celld_internal_port', internalPort);
    }

    let out: ExposedPort;
    let unchanged: boolean;
    try { ({ ports: [out], unchanged } = await exposePorts(id, [body])); }
    catch (e) {
      if (e instanceof TcpPortsExhausted) return err(c, 503, 'tcp_ports_exhausted', e.message);
      if (e instanceof TcpExposureLimit) return err(c, 409, 'tcp_exposure_limit', e.message);
      if (e instanceof ExposureLimit) return err(c, 409, 'exposure_limit', e.message);
      throw e;
    }
    // A real change is recorded, but not waited for: /exec does the same.
    //
    // A re-expose that changed nothing is not recorded. Clients re-expose every
    // ~5 s: on prod 2026-11-02 those no-ops were 84% of all audit rows (16,749 of
    // ~20k in 20 min), and per-org retention (limits.audit_max_rows) trimmed the
    // busiest org's whole audit log to its last hour, real events included. The
    // grant itself (the first expose, a public flip, a new generation after a
    // revoke) still takes the locked path and is recorded. Marked audited so
    // the safety net never turns the skip into an unaudited_mutation row (#1712).
    if (unchanged) {
      c.set('audited' as any, true);
      // A re-expose that changed nothing gives its org expose token back, so a client's
      // periodic re-expose sweep cannot starve that org's real exposes (writeLimit.ts).
      if (c.get('orgExposeCharged' as any) && auth.orgId) orgExposeRefund(auth.orgId, id);
    } else fireForget('audit', audit(auth, 'sandbox.expose', id, c));
    if (out.protocol === 'tcp') refreshTcpIngress();
    // A private http port's URL on the sandbox's own host, when its org holds direct routing and the
    // host serves it (directUrl.ts). The org is known: one without the grant costs no read.
    if (out.protocol === 'http' && !out.public && out.token) {
      const direct = (await import('../directUrl').then(({ directTwinFor }) => directTwinFor(id, auth.orgId ?? undefined)).catch(() => null))?.(out.url) ?? null;
      if (direct) out = { ...out, url_direct: direct };
    }
    return c.json({ ...out, sandbox_id: id });
  })

  // Revoke a previously-exposed port. Removes the port from exposed_ports + removes
  // any HMAC token config. Rotates the edge-proxy HMAC secret for the org if requested
  // (?rotate=true) — that invalidates ALL outstanding tokens for that org.
  .delete('/:id/expose/:port', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const port = parsePortParam(c.req.param('port'));
    if (port === null) return err(c, 400, 'bad_request', 'port must be an integer between 1 and 65535');
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // `exposed_ports` is computed in SQL for the same reason `metadata` below
    // is: writing back the array this handler loaded is a read-modify-write,
    // and a concurrent expose landing between the two either resurrects the
    // port being revoked or drops an unrelated one. The column is jsonb, not a
    // Postgres array, so the removal is a jsonb_agg rebuild rather than
    // array_remove. `::int` cast for the same PARSE-time reason spelled out
    // below. `remaining` comes back via RETURNING so the response reports the
    // row as it actually committed, not as this handler imagined it.
    // Bump the generation BEFORE deleting so a future re-expose carries the
    // incremented value forward — that's how we make leaked tokens 401 even
    // after the user re-exposes the same port. Stash it in a sibling
    // structure so the metadata.exposures lookup-by-port still finds it.
    //
    // Computed in SQL against the row as it is NOW, and merged with `||` instead
    // of writing back the whole `metadata` object this handler loaded. A
    // read-modify-write here reverts anything else committed to the row in the
    // meantime — POST /:id/network's `network` key most of all, since that one
    // holds the row open for a ~15s host round trip — and a revocation that
    // loses its own bump is a leaked preview-URL token that starts working
    // again. GREATEST keeps the counter monotonic, so two concurrent revokes of
    // the same port cannot lower it either.
    //
    // EVERY occurrence of the port key carries an explicit ::text cast.
    // jsonb_build_object is variadic "any" and `#-` / `#>>` take text[], so an
    // uncast bind parameter leaves Postgres nothing to infer from and the
    // statement dies at PARSE time with "could not determine data type of
    // parameter $n" — i.e. every revocation 500s. A test that inspects the
    // rendered SQL cannot see that; only executing it can.
    const key = String(port);
    const [revoked] = await db.update(sandboxes).set({
      exposedPorts: sqlExpr`(
        SELECT coalesce(jsonb_agg(e), '[]'::jsonb)
        FROM jsonb_array_elements(coalesce(${sandboxes.exposedPorts}, '[]'::jsonb)) e
        WHERE e <> to_jsonb(${port}::int)
      )`,
      metadata: sqlExpr`
        (coalesce(${sandboxes.metadata}, '{}'::jsonb) #- ARRAY['exposures', ${key}::text])
        || jsonb_build_object(
             'revoked_generations',
             coalesce(${sandboxes.metadata} -> 'revoked_generations', '{}'::jsonb)
               || jsonb_build_object(${key}::text, greatest(
                    coalesce((${sandboxes.metadata} #>> ARRAY['revoked_generations', ${key}::text])::int, 0),
                    coalesce((${sandboxes.metadata} #>> ARRAY['exposures', ${key}::text, 'generation'])::int, 0) + 1
                  ))
           )`,
    }).where(eq(sandboxes.id, id)).returning({ exposedPorts: sandboxes.exposedPorts });
    // Committed: no token of the old generation may pass a route cached before this.
    forgetRoute(id);
    await audit(auth, 'sandbox.unexpose', id, c);
    refreshTcpIngress();
    return c.json({ ok: true, id, port, remaining: revoked?.exposedPorts ?? [] });
  })

  // POST /:id/expose/revoke  { token }
  // Mark a specific HMAC token as revoked without tearing down the whole port
  // exposure. Useful when a token leaks but other clients are still using
  // their own valid tokens against the same port. Edge proxy checks the
  // token_revocations table on every request and 404s revoked ones.
  //
  // Only a token this CP signed for this sandbox, and that has not expired, is
  // stored. Every host edge reloads the whole table every 30 s, so an unsigned
  // string (any >=8 chars whose payload named the sandbox used to be accepted,
  // with no length cap) was a write that grew the fleet's reload for good. A
  // real token is ~135 chars (prod: 21 rows, all 135). An org holds at most
  // revocationsPerOrgMax() live rows, and its rows an hour past their token's
  // expiry are pruned on its next revoke (REVOCATION_PRUNE_GRACE_S).
  .post('/:id/expose/revoke', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = z.object({ token: z.string().min(8).max(REVOKE_TOKEN_MAX_CHARS), reason: z.string().max(200).optional() }).parse(await c.req.json());
    const { sbx } = await loadSbx(c);
    if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
    // The token's payload includes the sandbox id — verify the caller is
    // authorised to revoke a token bound to this sandbox.
    try {
      const parts = body.token.split('.');
      if (parts.length !== 2) return c.json({ error: 'malformed token' }, 400);
      const payload = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/').padEnd(parts[0].length + (4 - parts[0].length % 4) % 4, '=')));
      if (payload.s !== id) return c.json({ error: 'token does not belong to sandbox' }, 403);
    } catch { return c.json({ error: 'malformed token' }, 400); }
    // The payload names this sandbox; now prove the CP minted it. An expired
    // token that is otherwise genuine is already refused by every verifier, so
    // it answers ok without a row (nothing left to revoke).
    const verdict = await revokeTokenVerdict(body.token, previewTokenSecret(), id);
    if (verdict === 'invalid') return err(c, 400, 'invalid_token', 'invalid token');
    if (verdict === 'expired') {
      await audit(auth, 'sandbox.revoke_token', id, c, { expired: true });
      return c.json({ ok: true });
    }
    const { tokenRevocations } = await import('../db/schema');
    // At most revocationsPerOrgMax() live rows per org, counted under a per-org
    // advisory lock so concurrent revokes see each other. token_revocations is a
    // GLOBAL table and sandboxes a regional one, so the rows are read here (the
    // regional copy; the same database outside a regional control plane) and
    // attributed to the org by the sandbox their token names. Rows past expiry +
    // grace go in the same step (inGlobalHalf), so short-lived tokens cannot pile
    // up uncounted. A token already stored is answered as before.
    const nowSec = Math.floor(Date.now() / 1000);
    const cap = revocationsPerOrgMax();
    let atCap: number | null = null;
    await db.transaction(async (tx) => {
      await tx.execute(sqlExpr`select pg_advisory_xact_lock(hashtext(${`token-revoke:${sbx.orgId}`}))`);
      const stored = (await tx.select({ token: tokenRevocations.token }).from(tokenRevocations))
        .map((r) => r.token).filter((t): t is string => typeof t === 'string');
      const named = [...new Set(stored.map((t) => revokedTokenClaims(t)?.s).filter((s): s is string => !!s))];
      const own = new Set<string>();
      for (let i = 0; i < named.length; i += 1000) {
        const rows = await tx.select({ id: sandboxes.id }).from(sandboxes)
          .where(and(eq(sandboxes.orgId, sbx.orgId), inArray(sandboxes.id, named.slice(i, i + 1000))));
        for (const r of rows) own.add(r.id);
      }
      const { live, stale } = orgRevocationLedger(stored, own, nowSec);
      const already = stored.includes(body.token);
      if (!already && live >= cap) atCap = live;
      await inGlobalHalf(tx, async (g) => {
        if (stale.length) await g.delete(tokenRevocations).where(inArray(tokenRevocations.token, stale));
        if (atCap === null) {
          await g.insert(tokenRevocations)
            .values({ token: body.token, reason: body.reason ?? null })
            .onConflictDoNothing();
        }
      });
    });
    if (atCap !== null) {
      return err(c, 409, 'revocation_limit',
        `this organization already holds ${atCap} live token revocations, the most it may keep (${cap}); `
        + 'a revocation is dropped an hour after its token expires. To cut off every token of a port at once, '
        + 'unexpose it (DELETE /v1/sandboxes/:id/expose/:port).', { limit: cap, used: atCap });
    }
    // Push the revocation to every edge proxy via NOTIFY — no more
    // 5-second polling loop on each host. The payload is the token itself
    // so the edge can add it to its in-memory set immediately without
    // waiting on the follow-up refresh. Fire-and-forget; if NOTIFY fails
    // the 5-min safety-net poll on the edge catches up eventually.
    db.execute(sqlExpr`SELECT pg_notify('pt_token_revoked', ${body.token})`).catch(() => {});
    // And a socket this process already opened with it ends now, not when it closes.
    closeRevokedPreviewToken(id, body.token);
    await audit(auth, 'sandbox.revoke_token', id, c);
    return c.json({ ok: true });
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // Admission remains AFTER every auth/scope/routing gate. Its fresh read
    // travels with the terminal writes, not during authentication. A local
    // transaction fence makes every write a no-op when admission refuses.
    const scopeRoots = scopedSandboxIds(auth.scopes);
    // The expiry sweep's delete (sandboxTtl.ts) names the expires_at it saw.
    // Only the in-process dispatcher can set it: an HTTP request's env is the
    // Bun server. With it, the row is locked as it is read (FOR UPDATE) and the
    // delete is admitted only while expires_at is still that value and past: a
    // PATCH that extended the lifetime after the sweep looked either committed
    // first (refused here, 409 sandbox_expiry_changed) or waits for this
    // transaction and then finds the sandbox deleted (404).
    const expiryGuard = (c.env as { __deleteIfExpiresAt?: unknown } | undefined)?.__deleteIfExpiresAt;
    const expectExpiresAt = typeof expiryGuard === 'string' ? expiryGuard : null;
    // Set deleted_at NOW (not just state='stopping'). If the host-agent's
    // 'deleted' completion is lost, a stopping + deleted_at-null row would be
    // matched by reconcileStuckTransitions on its stale prior start/stop cmd,
    // pinged dead, and resurrected to 'stopped' — a deleted sandbox reappearing
    // as a startable, billable row. deleted_at IS NULL guards every reconciler
    // query, so this makes the delete final; capacity still releases via the
    // completion or the 10s deleted_at-aware capacity recompute.
    // Capture the PRE-transition facts in the SAME statement that moves the row.
    // This ordering is load-bearing: the flush used to run AFTER this UPDATE and
    // re-read state itself, so it always saw 'stopping' (a compute state) and
    // billed to now() — charging a box that had been stopped for weeks at full
    // running rates. The CTE snapshots state/stopped_at as they were, and the
    // flush is told those facts rather than re-deriving them.
    //
    // ── AND THE SECRET BINDINGS GO WITH IT, IN THE SAME TRANSACTION ──────────
    // A binding is "this sandbox may spend this secret". A deleted sandbox may
    // spend nothing, so leaving the rows live is not merely untidy: they are the
    // set every other query treats as reality. `liveBindingSandboxIds` (the
    // epoch fan-out for a rotation, a routing edit or a secret delete) hands back
    // dead ids and bumps epochs nobody will ever read; the inventory on
    // GET /v1/secrets/:id lists a credential as attached to a box that no longer
    // exists; and the (sandbox, env_name) uniqueness index keeps the alias
    // claimed forever. The schema comment on sandbox_secret_bindings already
    // asserts a "revoke-on-delete path" carries this integrity — this is that
    // path, which did not exist.
    //
    // The epoch bump rides along for the same reason every other revoke bumps
    // it: revoke and epoch in one transaction is the invariant that stops a host
    // serving a credential the control plane has withdrawn. The lease side
    // already refuses a deleted sandbox, so this is belt-and-braces rather than
    // the security boundary — which is why the delete is not failed if it were
    // to be the only thing to go wrong (it cannot: it is the same transaction).
    //
    // Revoke and tombstone share one statement: the epoch expression consumes
    // the revoke CTE's RETURNING rows, so no separate live-binding read is
    // needed. No live bindings means no epoch bump; many mean exactly one.
    // The modifying CTE runs to completion even when EXISTS needs just one row.
    // Both writes roll back with the command if admission fails. The row write
    // stays the final state statement of the transaction and the invalidateSbx
    // that has to follow it stays adjacent to it — the 2026-07-30 stale-cache
    // path is pinned by a source lint (sandboxes.cache-invalidation.test.ts)
    // precisely because that adjacency is what nobody remembers to preserve.
    const admission = sqlExpr`
          WITH target AS MATERIALIZED (
            SELECT jsonb_build_object(
              'id', id, 'orgId', org_id, 'createdBy', created_by,
              'state', state, 'deletedAt', deleted_at, 'stoppedAt', stopped_at,
              'metadata', metadata, 'cpu', cpu, 'ramMb', ram_mb, 'diskGb', disk_gb,
              'hostId', host_id) AS row, deleted_at,
              ${expectExpiresAt === null ? sqlExpr`true`
                : sqlExpr`(expires_at = ${expectExpiresAt}::timestamptz AND expires_at <= now())`} AS expiry_due
              FROM sandboxes WHERE id = ${id} AND ${isCrossOrgActor(auth) ? sqlExpr`true` : sqlExpr`org_id = ${auth.orgId}`}
              ${expectExpiresAt === null ? sqlExpr`` : sqlExpr`FOR UPDATE`}
          ), children AS MATERIALIZED (
            SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) AS ids
              FROM sandboxes WHERE parent_id = ${id} AND deleted_at IS NULL
          ), memory_forks AS MATERIALIZED (
            SELECT ${memoryForkPending(id)} AS held
          )
          SELECT (SELECT row FROM target) AS sandbox, (SELECT ids FROM children) AS children,
            (SELECT held FROM memory_forks) AS memory_fork_held,
            (SELECT expiry_due FROM target) AS expiry_due,
            set_config('pt.delete_admitted', CASE
              WHEN EXISTS (SELECT 1 FROM target WHERE deleted_at IS NULL AND expiry_due)
               AND NOT ${scopeRoots.includes(id)} AND jsonb_array_length((SELECT ids FROM children)) = 0
               AND NOT (SELECT held FROM memory_forks)
              THEN ${id} ELSE '' END, true) AS admitted
        `;
    let billingPreparation: ReturnType<typeof prepareDeleteInterval> | undefined;
    const billingAttempts: ReturnType<typeof prepareDeleteInterval>[] = [];
    // Resolve replay protection without holding DELETE's connection. The SQL
    // tail resolves enforcement's org scope at settlement, on its own checkout.
    const terminalOptions = auth.orgId && !isCrossOrgActor(auth) ? await deleteTailOptions() : null;
    // flags.delete_settle_after_answer (per org): answer once the tombstone, its command and its audit
    // row are durable, and let the accumulator settlement behind the COMMIT finish after the answer
    // (deleteSettlement.ts). Only the one-batch settlement path; every other delete is as before. The
    // audit row then goes first behind the COMMIT (deleteTailAuditFirst), and the transaction answers
    // at its acknowledged COMMIT (answerAtCommit) while the checkout stays the tail's until it drains.
    const settleLater = terminalOptions !== null && deleteSettleAfterAnswerEnabled(auth.orgId);
    let terminalDone: Promise<boolean> | undefined;
    let terminalAudit: (() => Promise<void>) | undefined;
    try {
      const [prev] = await pipelinedTransaction(db, async (tx) => {
        const auditTail = terminalOptions ? deleteAuditTail(c, id) : null;
        const terminal = auditTail ? deleteTerminalTail(id, auth.orgId, auditTail.token, terminalOptions!) : null;
        const tombstone = sqlExpr`
          WITH revoked AS (
            UPDATE ${sandboxSecretBindings}
               SET revoked_at = now()
             WHERE sandbox_id = ${id} AND revoked_at IS NULL
               AND current_setting('pt.delete_admitted', true) = ${id}
            RETURNING id
          ), prev AS (
            SELECT state, stopped_at, billable_since, created_by, cpu, ram_mb, disk_gb, metadata FROM ${sandboxes} WHERE id = ${id}
          )
          UPDATE ${sandboxes}
             -- DESTROY(user-delete-sandbox): the owner asked for this one.
             -- A row with no host goes straight to 'deleted': see below.
             -- set_config notes, for the command below, that this row holds no capacity any more. It reads
             -- the state in the SET, so it is the row this UPDATE locked and not an earlier snapshot of it.
             -- A hot-paused box whose hold still counts (hot_paused_until, hotPause.ts HOT_PAUSE_HOLD_MAX_S) still
             -- holds its room: its delete gives it back (and its completion drops the hold).
             SET state = CASE WHEN host_id IS NULL THEN 'deleted'
                              WHEN set_config('pt.delete_capacity_freed', CASE WHEN state IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
                                AND (hot_paused_until IS NULL OR hot_paused_until <= NOW() - make_interval(secs => ${HOT_PAUSE_HOLD_MAX_S})) THEN id ELSE '' END, true) IS NOT NULL
                              THEN 'stopping' END, deleted_at = now(),
                 secrets_epoch = secrets_epoch + CASE WHEN EXISTS (SELECT 1 FROM revoked) THEN 1 ELSE 0 END
           WHERE id = ${id} AND current_setting('pt.delete_admitted', true) = ${id}
          RETURNING (SELECT state      FROM prev) AS prev_state,
                    (SELECT stopped_at FROM prev) AS prev_stopped_at,
                    (SELECT billable_since FROM prev) AS prev_billable_since,
                    deleted_at,
                    host_id${terminal ? sqlExpr`, ${terminal.previous(sqlExpr`(SELECT jsonb_build_object(
                      'state',state,'stoppedAt',trunc(extract(epoch FROM stopped_at)*1000)::bigint,
                      'billableSince',billable_since,'createdBy',created_by,
                      'cpu',cpu,'ramMb',ram_mb,'diskGb',disk_gb,'metadata',metadata) FROM prev)`)} AS terminal_previous` : sqlExpr``}
        `;
        // Keep the tombstone and command as separate ordered statements, so the
        // command reads live mounts and the authoritative host only AFTER the
        // tombstone. Hostless rows insert no command. Both carry one COMMIT, and
        // any failure rolls the whole admission back before returning its facts.
        // Do not await a second checkout while holding DELETE's connection.
        // A backend retry cancels its earlier speculative owner before replacing it.
        if (billingPreparation) void billingPreparation.cancel();
        billingPreparation = !terminal && auth.orgId && !isCrossOrgActor(auth) ? prepareDeleteInterval(id, auth.orgId) : undefined;
        if (terminal && auditTail && settleLater) ({ settled: terminalDone, audit: terminalAudit } = deleteTailAuditFirst(tx, auditTail, terminal));
        else if (terminal && auditTail) {
          const replies = tx.setCommitTail(auditTail.token, [...terminal.queries, auditTail.query]);
          terminalDone = replies.then(r => terminal.finish(r.slice(0, terminal.queries.length)));
          // Audit is independently autocommitted AFTER the financial COMMIT,
          // including after a failed financial transaction's ROLLBACK.
          terminalAudit = () => auditTail.finish(replies.then(r => r.slice(terminal.queries.length)));
        }
        if (billingPreparation) billingAttempts.push(billingPreparation);
        return enqueueDeleteWithTombstone({
          billingFacts: !!billingPreparation,
          ...(terminal ? { terminalCapture: terminal.capture } : {}),
          destroys: 'user-delete-sandbox',
          sandboxId: id,
          op: 'sandbox.delete',
          payload: { sandboxId: id },
          admission,
        }, tx, tombstone);
      }, { answerAtCommit: settleLater });
      const sbx = prev?.sandbox;
      const children: string[] = prev?.children ?? [];
      if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
      // Exact historical precedence: absence, scope root, then live children.
      if (scopeRoots.includes(id)) return c.json({
        error: 'this API key is scoped to this sandbox and cannot delete it',
        code: 'cannot_delete_scope_root',
        detail: 'a sandbox-scoped key may delete its children, never the sandbox it is scoped to',
      }, 403);
      if (children.length) return c.json({
        error: 'sandbox has children', code: 'sandbox_has_children',
        detail: `${children.length} live child sandbox(es) must be deleted first`, children,
      }, 409);
      if (prev?.memory_fork_held) return memoryForkBusy(c);
      if (expectExpiresAt !== null && prev?.expiry_due !== true) return err(c, 409, 'sandbox_expiry_changed',
        'the sandbox lifetime changed after the expiry sweep read it; nothing was deleted');
      // Wake only after the terminal batch made tombstone and command durable.
      const hostId: string | null = prev?.host_id ?? null;
      if (hostId) wakeHost(hostId);
      invalidateSbx(id);   // the 2026-07-30 case — see invalidateSbx()
      // A browser's open CDP sockets close now (browsers/cdpClose.ts): judged
      // again against the deleted route, which grants nothing. Its guest is
      // going away, and they would hang with every command timing out.
      if (isBrowserSandbox(sbx.metadata)) forgetRoute(id);
      // The audit row and the terminal flush below need nothing from each other: the row goes in
      // beside the flush, and the answer still waits for it (as /start does). One round trip fewer.
      const audited = terminalAudit ? terminalAudit() : audit(auth, 'sandbox.delete', id, c);
      audited.catch(() => {}); // awaited below; this only keeps an early rejection handled
      // Terminal flush: bills the outstanding interval and stamps the watermark
      // finalized, so no later sampler cycle can bill this sandbox again. Compute
      // ends at the delete; a box that was not running bills no compute at all.
      const wasCompute = isComputeState(prev?.prev_state ?? sbx.state);
      // A STOPPED or ARCHIVED box held its disk until the delete, and the sampler
      // settles it only every cycle (or every ARCHIVED_SETTLE_SECS), so ending at
      // stopped_at would forfeit everything since the last settlement. An archived
      // one is billed at the archived price.
      const wasArchived = (prev?.prev_state ?? sbx.state) === 'archived';
      const heldDisk = wasArchived || (prev?.prev_state ?? sbx.state) === 'stopped';
      const endAt = wasCompute
        ? (terminalDone && prev?.deleted_at ? new Date(prev.deleted_at) : new Date())
        : heldDisk && prev?.deleted_at ? new Date(prev.deleted_at)
        : (prev?.prev_stopped_at ? new Date(prev.prev_stopped_at) : (sbx.stoppedAt ? new Date(sbx.stoppedAt) : null));
      // AWAITED, and its outcome is read. Fire-and-forget threw the result away,
      // which is how a metered-but-never-charged interval went unnoticed: the
      // debit now commits inside the same transaction as the claim, so "billed"
      // and "charged" cannot diverge. A failure leaves the watermark OPEN (the
      // transaction rolls back whole) and the reconciler's close-out sweep bills
      // the residual on a later cycle — so it is logged, not swallowed, and the
      // delete itself still succeeds. With delete_settle_after_answer the same work,
      // read the same way, runs after the answer instead (deleteSettlement.ts).
      const settle = async (): Promise<void> => {
        try {
          // Pool VMs are the platform's own pre-warmed sandboxes, owned by the builder
          // org. The sampler and the reconciler's close-out both skip them, so the
          // delete flush has to as well or deleting one books up to MAX_SAMPLE_SECS
          // against our own internal org. Nobody real is billed either way; this just
          // keeps the internal ledger free of noise. The watermark is still CLOSED, so
          // no later cycle can pick the sandbox up.
          const isPoolVm = String((sbx.metadata as any)?.pool ?? '') === 'true'
            || sbx.orgId === BUILDER_ORG_ID;
          const finish = (args: Parameters<typeof finalizeInterval>[0]) => billingPreparation
            ? billingPreparation.finish(args, prev?.billing_alive ?? []) : finalizeInterval(args);
          // Unsupported generation/missing watermark/failed tail retries through
          // the original awaited finalizer. Its CAS makes an ambiguous tail safe.
          const settledInTail = terminalDone ? await terminalDone : false;
          const flush = settledInTail ? { billed: false, deferred: false, computeSecs: 0, storageSecs: 0, micros: 0, debitedMicros: 0 } : await finish({
            spec: { sandboxId: id, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
                    cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
            // A non-running box with no stopped_at has no honest interval end; bill
            // nothing rather than inventing now() (that was the original over-bill).
            // A pool VM gets the same treatment: close the meter, bill nothing.
            endAt: isPoolVm ? new Date(0) : (endAt ?? new Date(0)),
            computeUntil: isPoolVm ? false : wasCompute,
            terminal: true,
            ...(wasArchived && !isPoolVm ? { fromArchived: {
              since: prev?.prev_billable_since ? new Date(prev.prev_billable_since) : null } } : {}),
            shipLater: true,   // the response is 'stopping' either way; keep the home-database round trip off it
          });
          // A deferral does not stamp finalized_at either, so the watermark is left
          // OPEN on a tombstoned sandbox: the reconciler close-out is the only thing
          // that can still bill it, and only for RESIDUAL_BILL_MAX_AGE_HOURS. Loud
          // and counted, because a silent one reads exactly like "nothing owed".
          if (flush.deferred) {
            noteDeferredSettlement(id, 'delete');
          } else if (flush.billed) {
            console.log(`[billing] delete flush ${id} compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                        `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
          }
        } catch (e: any) {
          console.error(`[billing] delete flush FAILED for ${id} — residual left open for the reconciler: ${e?.message ?? e}`);
        }
      };
      if (settleLater && terminalDone && settleAfterAnswerRoom()) {
        // Durable before the answer: the tombstone with its command (one COMMIT) and the audit
        // row (first behind that COMMIT). The settlement queued behind them finishes after the
        // answer; its interval ends at deleted_at whenever it runs. Tracked (and so counted
        // against the bound) before the await, so concurrent DELETEs cannot overshoot it.
        settleAfterAnswer(settle());
        await audited;
      } else {
        await settle();
        await audited;
      }
      // A warm-pool browser's sandbox (metadata.pool, browsers/warmPool.ts) was never its org's to see:
      // its retirement tells the org nothing, as its create did not.
      const pooled = (sbx.metadata as Record<string, unknown> | null)?.pool === true;
      if (!pooled) webhookEmitterModule().then(({ fireWebhook }) => fireWebhook(sbx.orgId, 'sandbox.deleted', {
        sandbox_id: id, host_id: sbx.hostId,
      })).catch(() => {});
      // Its snapshots end with it (the host removes them; the meter stops at
      // deleted_at): snapshot.removed, reason sandbox_deleted, for each. Reads
      // them only when the org listens for it (snapshotWebhooks.ts).
      if (!pooled) import('../snapshotWebhooks').then(({ fireSandboxSnapshotsRemoved }) =>
        fireSandboxSnapshotsRemoved(sbx.orgId, id)).catch(() => {});
      return c.json({ id, state: hostId ? 'stopping' : 'deleted' });
    } finally {
      // Every refusal, failed/ambiguous COMMIT, audit error or successful flush
      // releases/drains the speculative owner. Never leak a billing lock.
      await Promise.all(billingAttempts.map(p => p.cancel()));
    }
  })

  // Sweep failed-start rows in ONE org. Surfaced as a "Clear failed" button in
  // the dashboard so users can clean stuck pool overflow without clicking
  // through 50 individual delete confirmations.
  //
  // Scoped to auth.orgId for EVERY caller including admins. An admin who really
  // wants the whole fleet passes all_orgs=true and says so in the audit record;
  // before that, admin-ness silently turned this into a cross-tenant delete and
  // one click destroyed 10 sandboxes across 4 orgs. Restorable rows are kept
  // regardless of scope — see sweepFailedSandboxes().
  .post('/sweep-failed', async (c) => {
    const auth = c.get('auth');
    const q = c.req.query('all_orgs');
    const wantsAllOrgs = q === '1' || q === 'true';
    if (wantsAllOrgs && auth.role !== 'admin') {
      return err(c, 403, 'forbidden', 'all_orgs sweep requires an admin credential');
    }
    const { swept, kept } = await sweepFailedSandboxes({
      orgId: auth.orgId ?? null,
      allOrgs: wantsAllOrgs,
    });
    // Record the SCOPE, not just the count: "count=10" gave no way to tell a
    // one-org cleanup from a fleet-wide one when reading the trail afterwards.
    await audit(auth, 'sandbox.sweep_failed',
      `count=${swept.length} scope=${wantsAllOrgs ? 'all_orgs' : auth.orgId ?? 'none'} kept=${kept.length}`, c);
    return c.json({ ok: true, swept: swept.length, ids: swept, kept });
  })

  // GET/PUT /:id/secrets and DELETE /:id/secrets/:alias. Defined in
  // ./sandboxSecrets.ts rather than inline, because those handlers must re-run
  // the whole `secrets:*` authorization chain for themselves — requiredScope()
  // grades everything under this router as `sandboxes:*` and two of this
  // router's four mounts run no scope gate at all — and keeping that chain next
  // to the routes it protects is the only way it stays reviewable. Mounted at
  // '/' so the paths are relative to /v1/sandboxes exactly like every route
  // above.
  .route('/', sandboxSecretsRoute)

  // GET /:id/agent and POST /:id/agent/upgrade. Defined in ./sandboxAgent.ts for
  // the same reason the secrets routes are defined elsewhere: they are OPERATOR
  // routes living inside a tenant router, so they re-run their own admin check
  // in the handler — two of this router's four mounts run no scope gate at all,
  // and requiredScope() grades this whole subtree as `sandboxes:*`, which a
  // `sandbox:<id>` key (the credential inside the box) satisfies. Mounted at '/'
  // so the paths stay relative to /v1/sandboxes like every route above.
  .route('/', sandboxAgentRoute);

// ── POST /:id/exec: one routine, two ways to answer ─────────────────────────
//
// Defined after the route chain (function declarations are hoisted), next to
// the other helpers the handlers share.

/**
 * What one /exec decided: the status the synchronous route answers with, and
 * its body. A streamed call has sent its 200 before this exists, so it writes
 * the body alone (streamedExecOutcome).
 */
type ExecOutcome = {
  status: 200 | 404 | 409 | 413 | 500 | 502 | 503 | 504; body: Record<string, unknown>;
  /**
   * A reply over 16 MiB (run.maxReplyBytes), passed through as it arrives:
   * each path writes it spliced into its answer with `extra`
   * (execLargeReply.ts). `body` is empty then.
   */
  stream?: { reply: StreamedExecReply; extra: Record<string, unknown> };
};

/** The sandbox and command one /exec runs, once the route's guards have passed. */
type ExecRun = {
  sbx: { id: string; hostId: string | null; vsockCid: number | null; internalIp: string | null };
  auth: AuthCtx;
  id: string;
  cmd: string[];
  requestedMs: number;
  /** Set only for an org allowed a reply over 16 MiB (orgExecOutputMaxBytes); absent, the run is what it always was. */
  maxReplyBytes?: number;
  /** That org: its large replies take its stream slots (execReplyBudget.ts). */
  org?: string;
};



/**
 * What only a streamed call changes in the shared routine; the synchronous path
 * passes none, so its run is exactly what it was.
 */
type StreamedExecOpts = {
  /** Every deadline handed out and whether it moved, for an answer the routine does not give (exec_interrupted). */
  onDeadline: (timeoutMs: number, clamped: boolean) => void;
  /** A lost dial later than this after dispatch may have run the command: answer exec_transport, never re-queue. */
  requeueWithinMs: number;
  /** The queued row's visibility timeout for its command deadline. */
  queuedVisibilityS: (queuedTimeoutMs: number) => number;
};

/**
 * POST /:id/exec's direct-then-queued run under ONE budget (#336,
 * src/exec.timeoutcap.test.ts). The synchronous path passes the edge's
 * (EXEC_REQUEST_BUDGET_MS, stamped when the request was accepted); a streamed
 * call passes its own (STREAMED_EXEC_BUDGET_MS, stamped when its stream starts).
 * Every stage below spends what is LEFT of that one budget, whichever it is.
 *
 * Returns the outcome; throws only on a fault (the database), which the caller's
 * error boundary answers.
 */
async function runExecUnderBudget(c: any, run: ExecRun, budget: ExecBudget, streamed?: StreamedExecOpts): Promise<ExecOutcome> {
  const { sbx, auth, id, cmd, requestedMs } = run;
  const { remainingMs } = budget;

  // Accept whatever deadline the caller asked for and bring it inside what is
  // left of the budget, rather than refusing it. Past the budget the command
  // is stopped by the guest and answered with the product's own timeout
  // result; without the clamp the edge would answer instead, with an HTML
  // page. The lookup and the guards before this have already been paid for, so
  // this is what the command can actually be given.
  const { timeoutMs, clamped } = clampExecTimeout(requestedMs, remainingMs());
  streamed?.onDeadline(timeoutMs, clamped);

  // Direct vsock to in-VM agent — skip the host_commands queue. p50 ~5-30ms vs 500ms queued.
  if (sbx.internalIp) {
    // Bump activity BEFORE the call so a long-running exec (heavy CUDA
    // init, ML inference) is treated as "user is here" by the phantom
    // reaper even while invm-agent is too busy to answer pingInvm. Without
    // this, a 90-s torch.cuda.init() returning slowly leads to no activity
    // bump until completion, and the reaper kills the live sandbox mid-call.
    bumpActivity(id);   // throttled; covers the reaper's 90s window
    const dispatchedAt = streamed ? Date.now() : 0;
    const large = run.maxReplyBytes !== undefined && run.maxReplyBytes > MAX_RPC_REPLY_BYTES;
    try {
      if (large) {
        const r = await execInvmLargeReply(sbx.id, cmd, timeoutMs, run.maxReplyBytes!, run.org ?? '');
        fireForget('audit', audit(auth, 'sandbox.exec', id, c));
        if (isStreamedExecReply(r)) return { status: 200, body: {}, stream: { reply: r, extra: clampEcho(clamped, timeoutMs) } };
        return { status: 200, body: { result: r, error: r.ok ? undefined : r.error, ...clampEcho(clamped, timeoutMs) } };
      }
      const result = await execInvm(sbx.id, cmd, timeoutMs);
      fireForget('audit', audit(auth, 'sandbox.exec', id, c));
      return { status: 200, body: { result, error: result.ok ? undefined : result.error, ...clampEcho(clamped, timeoutMs) } };
    } catch (e: any) {
      // A large reply with no stream slot when it started (the org's, this
      // process's, the host's): the command ran and its output was not kept.
      // Refused at once, never waited for, never re-queued.
      if (e instanceof ExecOutputBusy) return { status: EXEC_REPLY_CUT_STATUS, body: execOutputBusyBody(e, clampEcho(clamped, timeoutMs)) };
      // The guest answered and its reply was cut off on the way: the command
      // ran. Never re-queued (it would run twice).
      if (e instanceof ExecReplyCut) {
        return { status: EXEC_REPLY_CUT_STATUS, body: execRanNotReturnedBody(
          `${e.message}. Sending the call again runs the command again.`, e.code, clampEcho(clamped, timeoutMs)) };
      }
      // The guest answered, with something that is not an exec reply (an org's
      // own guest can send anything): refused unparsed, never re-queued.
      if (e instanceof ExecReplyInvalid) {
        return { status: EXEC_REPLY_CUT_STATUS, body: execRanNotReturnedBody(
          `the command ran, but ${e.message}; it was not returned. Sending the call again runs the command again.`, e.code, clampEcho(clamped, timeoutMs)) };
      }
      // The command ran; its output is over the reply cap. Typed 413, never
      // the 504 below (it did not time out) and never the queue (it would
      // run the command a second time). An org with its own cap is told the
      // cap that refused it (an older host or guest holds it to 16 MiB).
      if (isRpcReplyTooLarge(e)) return { status: 413, body: { ...execOutputTooLarge(large ? e?.maxBytes : undefined), ...clampEcho(clamped, timeoutMs) } };
      // The command ran and its reply was cut after the host began answering
      // (isExecReplyCut). It read as a lost dial (ECONNRESET) and went to the
      // queue below, which ran the command a second time and answered 200 from
      // that second run.
      if (isExecReplyCut(e)) {
        console.warn(`[exec] ${id}: reply cut after the host answered (${execLogText(e)}); exec_reply_cut, not re-sent`);
        return { status: EXEC_REPLY_CUT_STATUS, body: { ...execReplyCut(), ...clampEcho(clamped, timeoutMs) } };
      }
      // The request reached the guest and no reply came back (isExecOutcomeUnknown):
      // the host's "vsock read header: … connection reset" read as a lost dial too.
      if (isExecOutcomeUnknown(e)) {
        console.warn(`[exec] ${id}: lost after the command reached the sandbox, before any reply (${execLogText(e)}); exec_transport, not re-sent`);
        return { status: EXEC_TRANSPORT_STATUS, body: {
          ...execTransport('exec lost its connection to the sandbox after the command was sent and before it answered; '
            + 'the command may have run or may still be running, so it was not sent again'),
          ...clampEcho(clamped, timeoutMs),
        } };
      }
      // Fall through to the queued path ONLY on a real vsock failure (CH
      // crash, agent restart) — i.e. one where the request provably never
      // reached the guest. A TIMEOUT is the opposite: the command WAS
      // delivered and may still be running, so re-dispatching it through the
      // queue executes the payload a SECOND time. Measured in prod
      // 2026-07-31: one `POST /exec` carrying `setsid nohup cargo test &`
      // ran twice, 32s apart (the 30s guest deadline + 2s RPC slack), and
      // took 67s to return a failure it already knew about at 33s. Every
      // `op='sandbox.exec'` row in host_commands is one of these re-runs,
      // which is why they are 100% failures.
      if (!isRetryableExecFailure(e)) {
        return { status: 504, body: {
          error: `exec timed out after ${timeoutMs}ms (the command may still be running in the sandbox)`,
          code: 'exec_timeout',
          ...clampEcho(clamped, timeoutMs),
        } };
      }
      // A streamed command's connection can drop long after it started (see
      // STREAMED_REQUEUE_WINDOW_MS): past the window it may have run, so it
      // is not sent again.
      const lostAfterMs = streamed ? Date.now() - dispatchedAt : 0;
      if (streamed && lostAfterMs > streamed.requeueWithinMs) {
        return { status: EXEC_TRANSPORT_STATUS, body: {
          ...execTransport(`exec lost its connection to the sandbox ${Math.round(lostAfterMs / 1000)}s after the command was sent; `
            + 'the command may still be running in the sandbox, so it was not sent again'),
          ...clampEcho(clamped, timeoutMs),
        } };
      }
      // Transport failed, so the queue is about to be tried. Re-run the two
      // front-door guards on an UNCACHED row first. The fallback is for a VM
      // that is still alive (invm-agent's listener rebinding after a
      // pause/resume, a host-agent restart); it must not fire for one that is
      // gone because the sandbox's own lifecycle moved underneath this call.
      // Prod 2026-09-19, sbx_01M2XADCCGB1EZAH73G4Y4M7F8: DELETE enqueues
      // sandbox.delete before its transaction commits deleted_at, an exec
      // landed in that window on a legitimately fresh 'running' row (NOT the
      // 2026-07-30 stale-cache case), the host answered "guest vsock …
      // unreachable after 5s: no such file or directory" because the jaildir
      // was already torn down — and this route then queued a SECOND exec
      // against a row that had carried deleted_at for 4s. Another 5s dial of
      // the same missing socket, a host_commands row doomed by construction,
      // and a cmd_failed page for a sandbox that was deleted on request. The
      // caller waited 10s for an answer we had at 5s. loadSbx, not
      // loadSbxCached: a cached hit here would be the very row that let us in.
      // The narrow by-id read (id, state, internal_ip, deleted_at) under the
      // same org scope: the guards read only state and deletedAt, and the
      // full row carries env_vars (Kortix sandboxes: ~175 KB, billed
      // PlanetScale egress on every fallback).
      const fresh = await sandboxRunningRowById(auth, id);
      if (!fresh || fresh.deletedAt) return { status: 404, body: { error: 'sandbox not found', code: 'sandbox_not_found' } };
      if (fresh.state !== 'running') return { status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: fresh.state } };
      console.warn(`[exec] ${id}: direct call failed before the host answered (${execLogText(e)}); re-sent through the host command queue`);
    }
  }

  // Fallback: command-queue path (original v1 behavior).
  //
  // It shares the SAME budget. Whatever the vsock attempt above spent is
  // gone, and what remains has to cover the host-agent's dispatch, the
  // command itself and the response — so the deadline handed to the host is
  // taken out of the remainder, not restated from the caller's `timeout_ms`.
  // Re-dispatching a clamped 85s command and then waiting a fresh 85s + 5s
  // for it is how this path still handed the caller an edge error page with
  // no error code: the clamp bounded the command, nothing bounded the request.
  //
  // The floor is checked against the BUDGET, not the command: a 500 ms
  // command with 80 s left is exactly what this path is for. Only a request
  // too close to its deadline to wait for anything is refused here.
  const queueBudgetMs = remainingMs() - QUEUED_DISPATCH_SLACK_MS - EXEC_RESPONSE_RESERVE_MS;
  if (queueBudgetMs < MIN_QUEUED_EXEC_MS) {
    // Too little left to be worth a second execution of the payload nobody
    // will be waiting for. Answer with the shape a timed-out exec has always
    // had, while the answer is still ours to give.
    return { status: 504, body: {
      error: `exec exhausted its ${budget.totalMs}ms request budget before the host command queue could run it`,
      code: 'exec_timeout',
      ...clampEcho(clamped, timeoutMs),
    } };
  }
  const queuedTimeoutMs = Math.min(timeoutMs, queueBudgetMs);
  const queuedClamped = queuedTimeoutMs < requestedMs;
  streamed?.onDeadline(queuedTimeoutMs, queuedClamped);
  const cmdId = await enqueueHostCommand({
    hostId: sbx.hostId!,
    sandboxId: id,
    op: 'sandbox.exec',
    payload: { sandboxId: id, vsockCid: sbx.vsockCid, cmd, timeoutMs: queuedTimeoutMs },
    ...(streamed ? { visibilityTimeoutS: streamed.queuedVisibilityS(queuedTimeoutMs) } : {}),
  });
  // The insert above is awaited and takes real time (a slow or contended
  // pool), so the wait is sized from what is left NOW, not from the reading
  // taken before it: whatever the enqueue cost comes out of the wait, and
  // the wait still ends by the deadline minus the response reserve.
  const queuedWaitMs = Math.max(0, Math.min(
    queuedTimeoutMs + QUEUED_DISPATCH_SLACK_MS,
    remainingMs() - EXEC_RESPONSE_RESERVE_MS,
  ));
  const done = await waitForCommand(cmdId, queuedWaitMs, 25);
  if (!done) return { status: 504, body: { error: 'exec timed out (host agent not responding)' } };
  await audit(auth, 'sandbox.exec', id, c);
  // The command ran and printed more than one answer carries, as in the direct path above. The host's word for it
  // (vsockclient.go guestExec), or the refusal of a host or guest from before it.
  if ((done.result as any)?.output_too_large === true || /^response too large: \d+$/.test(done.errorMessage ?? '')) {
    return { status: 413, body: { ...execOutputTooLarge(), ...clampEcho(queuedClamped, queuedTimeoutMs) } };
  }
  return { status: 200, body: { result: done.result, error: done.errorMessage, ...clampEcho(queuedClamped, queuedTimeoutMs) } };
}

const EXEC_KEEPALIVE_BYTE = new Uint8Array([0x20]);

/** The final body of a stream the drain ended (streamHolds.ts finishStreams). */
const EXEC_INTERRUPTED_ERROR = 'the control plane restarted while the command ran; it may still be running in the sandbox';

/**
 * POST /:id/exec for a `timeout_ms` over MAX_EXEC_TIMEOUT_MS (see
 * STREAMED_EXEC_MAX_MS). Answers 200 at once, then writes:
 *
 *   - one space straight away, so the status and headers leave now. That also
 *     carries them through the proxy's `encode`: a first write this small is
 *     never compressed, so the response passes through it as written;
 *   - one space every keepalive, each also bumping the sandbox's activity (the
 *     phantom reaper's window is 90 s, and the run may last 290 s);
 *   - exactly one JSON body: the one the synchronous path would have sent, from
 *     the same routine under a STREAMED_EXEC_BUDGET_MS budget, or, when the
 *     control plane's drain ends the stream first, exec_interrupted.
 *
 * The caller holds the sandbox hold (`releaseHold`, kind exec_stream) taken
 * before the 200; it is released when the run settles, since the guest RPC is
 * held until then. The stream is registered with the drain (holdStream) for as
 * long as the connection is open. Bun's idle timeout on the connection is held
 * and restored. A client that goes away stops the writes, not the command: as
 * for a dropped synchronous call, the command runs to its deadline and is
 * audited.
 */
function streamExec(c: any, run: ExecRun, releaseHold: () => void): Response {
  // auditSafetyNet (audit.ts) runs when this handler returns, long before the
  // outcome is known. The call writes its own row once it is.
  c.set('audited', true);
  const restoreIdle = suspendServerIdleTimeout(c.env, c.req.raw);
  const deadline = { timeoutMs: 0, clamped: false };
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let tick: ReturnType<typeof setInterval> | undefined;
  let open = true;
  let answered = false;
  let releaseStreamHold: () => void = () => {};
  // A reply over 16 MiB being passed through (answerStream): its pipe from the
  // host, cancelled (the host and the guest stop) if the connection ends first.
  let pipe: ReplyPipe | null = null;
  // The connection's end: the keepalive stops, the idle timeout goes back, and
  // the drain stops waiting for it.
  const end = (failed: boolean) => {
    if (!open) return;
    open = false;
    clearInterval(tick);
    pipe?.cancel(new Error('the exec stream ended'));
    pipe = null;
    restoreIdle(failed);
    releaseStreamHold();
  };
  const write = (bytes: Uint8Array) => {
    if (!open || !ctrl) return;
    try { ctrl.enqueue(bytes); } catch { open = false; }
  };
  // The one JSON body this stream ends with; whichever comes first wins.
  const answer = (out: Record<string, unknown>) => {
    if (answered) return;
    answered = true;
    let json: string;
    try { json = JSON.stringify(out); } catch { json = JSON.stringify({ error: 'the exec result could not be encoded', code: 'internal' }); }
    write(new TextEncoder().encode(json));
    if (open && ctrl) { try { ctrl.close(); } catch { /* the client went away */ } }
    end(false);
  };
  // A passed-through reply goes out a piece at a time, one more each time the
  // client has taken the last (pull), so a slow client slows the host and the
  // guest instead of filling a buffer. An enqueue can call pull, and so this,
  // before it returns: a call made from inside one does nothing.
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (pipe && open && ctrl && (ctrl.desiredSize ?? 0) > 0) {
        const piece = await pipe.next();
        if (!open) return;
        if (!piece) {
          pipe = null;
          try { ctrl.close(); } catch { /* the client went away */ }
          end(false);
          return;
        }
        write(piece);
      }
    } catch (e) {
      // Cut or turned invalid after the 200: the response is aborted.
      cut(e instanceof Error ? e.message : String(e));
    } finally { pumping = false; }
  };
  // A passed-through reply cannot be ended with a well-formed body halfway
  // through a string, so it is cut: the stream errors and the connection ends,
  // and the client sees a failed transfer, never JSON that looks whole.
  const cut = (why: string) => {
    try { ctrl?.error(new Error(why)); } catch { /* already over */ }
    end(true);
  };
  // The answer for a reply over 16 MiB (execLargeReply.ts): the same JSON the
  // synchronous path sends, after the keepalive spaces already written.
  const answerStream = (st: NonNullable<ExecOutcome['stream']>) => {
    // Answered already (the drain), or the client is gone: the reply is stopped at its source.
    if (answered || !open) { st.reply.body.cancel(new Error('nobody reads it')).catch(() => {}); return; }
    answered = true;
    // No keepalive from here on: a space between two pieces of a string would change it.
    clearInterval(tick);
    pipe = new ReplyPipe(st.reply, st.extra, () => cut('the client read the exec reply below the minimum rate'));
    void pump();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      write(EXEC_KEEPALIVE_BYTE);
      tick = setInterval(() => {
        try { bumpActivity(run.id); } catch { /* never at the cost of the keepalive */ }
        write(EXEC_KEEPALIVE_BYTE);
      }, streamedExecKeepaliveMs());
      // A deploy's drain asks for the answer now: the command may still be
      // running, and the caller is told so, typed, before the process exits.
      releaseStreamHold = holdStream(() => {
        // A large reply still going out is cut rather than left to hold the drain.
        if (answered) { if (pipe) cut('the control plane restarted while the exec reply was being sent'); return; }
        auditStreamedExecFailure(c, run.id, 'exec_interrupted');
        answer({ error: EXEC_INTERRUPTED_ERROR, code: 'exec_interrupted', ...clampEcho(deadline.clamped, deadline.timeoutMs) });
      });
      // Not awaited: start() returns at once, so the stream is readable while
      // the command runs, and each write above goes out as it is made.
      const opts: StreamedExecOpts = {
        onDeadline: (timeoutMs, clamped) => { deadline.timeoutMs = timeoutMs; deadline.clamped = clamped; },
        requeueWithinMs: STREAMED_REQUEUE_WINDOW_MS,
        queuedVisibilityS: streamedQueuedVisibilityS,
      };
      void streamedExecOutcome(c, run, opts)
        .catch((): StreamedOutcome => ({ status: 500, body: { error: 'internal error', code: 'internal' } }))
        .then(({ status, body, stream }) => {
          // The drain answered first: the caller has its answer, and a reply is stopped at its source.
          if (answered) { stream?.reply.body.cancel(new Error('answered already')).catch(() => {}); return; }
          if (stream) { answerStream(stream); return; }
          if (status === 200) { answer(body); return; }
          // Its status is overtaken by the stream's 200, so the body keeps its
          // `code`: the one the route set, or the status-derived one
          // ensureErrorCode (apiError.ts) adds to a synchronous answer that had none.
          const code = typeof body.code === 'string' ? body.code : deriveErrorCode(status);
          // A 409 is a refusal that changed nothing; auditSafetyNet records none for it either.
          if (status !== 409) auditStreamedExecFailure(c, run.id, code);
          answer({ ...body, code });
        })
        .finally(releaseHold);
    },
    pull() { void pump(); },
    cancel() { end(true); },
  });
  return new Response(stream, { status: 200, headers: {
    'content-type': 'application/json',
    // no-transform: an intermediary that compresses holds what it compresses,
    // and a keepalive held in a compressor keeps nothing alive downstream.
    'cache-control': 'no-store, no-transform',
    'x-pt-exec-streamed': '1',
  } });
}

/**
 * The row the synchronous path gets from the safety net for a failed call,
 * under this route's own action.
 */
function auditStreamedExecFailure(c: any, id: string, code: string): void {
  fireForget('audit', writeAudit(c, 'sandbox.exec', {
    resourceType: 'sandbox', resourceId: id, status: 'error', metadata: { code, streamed: true }, sync: false,
  }));
}

/**
 * A streamed exec's outcome: the routine's, under the streamed budget, or, on a
 * fault, what apiOnError (the boundary a synchronous call would have reached)
 * answers. Never rejects.
 */
type StreamedOutcome = { status: number; body: Record<string, unknown>; stream?: ExecOutcome['stream'] };

async function streamedExecOutcome(c: any, run: ExecRun, opts: StreamedExecOpts): Promise<StreamedOutcome> {
  try {
    return await runExecUnderBudget(c, run, execBudget(Date.now(), STREAMED_EXEC_BUDGET_MS), opts);
  } catch (e) {
    let status = 500;
    let body: Record<string, unknown> = { error: 'internal error', code: 'internal' };
    try {
      // The handler's context has already answered: a header set on it would
      // re-wrap the response whose body is being sent. So the boundary gets the
      // request and the auth, and builds its answer on a context of its own.
      const own = {
        req: c.req,
        get: (k: string) => c.get(k),
        header: () => {},
        json: (o: unknown, s?: number) => new Response(JSON.stringify(o), { status: s ?? 200 }),
      };
      const res = await apiOnError(e, own);
      const parsed = await res.json();
      status = res.status;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch { /* keep the generic body */ }
    return { status, body };
  }
}

// Thin shim over the central helper so ~28 call-sites keep their shape.
// Hot-path events (exec/run_code/rename — the ones already fireForget'd
// today) ride the lossy 2s buffer so they don't pay a per-request INSERT;
// everything else commits before the response, as it did pre-helper.
const BUFFERED_ACTIONS = new Set([
  'sandbox.exec', 'sandbox.run_code', 'sandbox.rename', 'sandbox.create.no_capacity',
  // An org at its pool cap retries at its own rate (a CI fleet: thousands an hour).
  'sandbox.create.pool_exceeded',
  // Managed-process I/O arrives at keystroke rate (an interactive PTY sends one
  // stdin write per key, and a terminal resize fires on every drag frame), so
  // these ride the lossy buffer for the same reason exec does: a synchronous
  // INSERT per keypress would make the endpoint's latency the audit log's
  // problem. proc_start / proc_signal / proc_kill stay SYNC — they are the ones
  // an operator asks "who started this / who killed it" about.
  'sandbox.proc_stdin', 'sandbox.proc_resize',
]);
// sandbox.create.pool_exceeded, folded per org. An org at its pool cap whose client keeps retrying
// wrote one audit row per refusal: prod 2026-11-04, one CI fleet 8,705 rows an hour against 344
// creates, a write each, and the org's audit retention spent on them. Now the first refusal in a
// 10 s window is written as before; the ones after it in that window become ONE trailing row,
// written when the window ends, with metadata.suppressed = how many others it stands for. Every refusal is
// still on the log within ~10 s, and the capacity planner sums 1 + suppressed (capacitySampler.ts).
// A folded refusal still marks the request audited, or the safety net writes an unaudited_mutation.
const POOL_EXCEEDED_FOLD_MS = 10_000;
type PoolFold = { n: number; row: AuditRow; timer: ReturnType<typeof setTimeout> };
const poolExceededFolds = new Map<string, PoolFold>();
function flushPoolExceededFold(key: string): void {
  const f = poolExceededFolds.get(key);
  if (!f) return;
  poolExceededFolds.delete(key);
  clearTimeout(f.timer);
  // The row is one of the n folded refusals; suppressed counts the others (planner sums 1 + suppressed).
  fireForget('audit', auditRaw({ ...f.row, metadata: { ...(f.row.metadata ?? {}), suppressed: f.n - 1 } }));
}
/** Test-only: write every pending fold now. */
export function __flushPoolExceededFoldsForTests(): void { for (const k of [...poolExceededFolds.keys()]) flushPoolExceededFold(k); }
function auditPoolExceeded(auth: AuthCtx, c: any, resource: string, metadata: Record<string, unknown>): void {
  // GPU refusals fold on their own: the capacity plan counts the others only.
  const key = `poolex:${auth.orgId ?? ''}${resource === 'gpus' ? ':gpus' : ''}`;
  if (shouldAuditThrottle(key)) {
    fireForget('audit', audit(auth, 'sandbox.create.pool_exceeded', resource, c, metadata));
    return;
  }
  c.set('audited' as any, true);
  const actor = ctxActor(c);
  const row: AuditRow = {
    orgId: auth.orgId ?? null, apiKeyId: actor.apiKeyId ?? null, action: 'sandbox.create.pool_exceeded',
    resourceType: 'sandbox', resourceId: resource, metadata, ip: actor.ip, actorUserId: actor.actorUserId,
    actorType: actor.actorType, status: 'denied', source: actor.source,
  };
  const f = poolExceededFolds.get(key);
  if (f) { f.n += 1; f.row = row; return; }
  const timer = setTimeout(() => flushPoolExceededFold(key), POOL_EXCEEDED_FOLD_MS);
  (timer as any).unref?.();
  poolExceededFolds.set(key, { n: 1, row, timer });
}

async function audit(_auth: AuthCtx, action: string, resourceId: string, c: any, metadata?: Record<string, unknown>) {
  const failed = action.endsWith('.failed') || action.endsWith('.no_capacity');
  // An org at its own pool cap is the limit working, not a platform fault: a
  // denial the admin Capacity page counts, never a page.
  const denied = action.endsWith('.pool_exceeded');
  await writeAudit(c, action, {
    resourceType: 'sandbox', resourceId,
    status: failed ? 'error' : denied ? 'denied' : 'ok',
    metadata,
    sync: !BUFFERED_ACTIONS.has(action),
  });
}
