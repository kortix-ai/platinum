// Platinum control plane — Bun + Hono entry.

import { configuredPublicAppOrigin, discoveryApiUrl, publicApiUrlForHost } from './publicUrl';
import { trackCreatesFromTheStart } from './createCommit';
import { capabilityLost } from './capabilityLoss';
import { ensureVsockCaFile } from './vsockCa';
import { assertSupportedBunRuntime } from './bunRuntime';
import { bodyBudgetStats } from './bodyBudget';
import { proxyAdmissionStats, proxyWebSocketStats, staticStreamStats } from './proxyAdmission';
import { releaseSocketHold, sandboxHoldStats, SANDBOX_HOLD_KINDS, upgradeUnderHold } from './sandboxHolds';
import { drainRequestsAndStreams } from './streamHolds';
import { bindServerRequest, responseStreamDiagnostics, setServerRequestTimeout, suspendServerIdleTimeout } from './responseStream';
import { canonicalSandboxRequest } from './sandboxIdPath';
import { Hono } from 'hono';
import type { Server } from 'bun';
import { authBodyLimit } from './auth/bodyLimit';
import { jsonBodyCap } from './jsonBodyCap';
import { isAdminCrossSiteRead, isForeignSocket, isPreviewCsrf } from './auth/previewCsrf';
import { PLANTED_SESSION_HEADER, logPlantedSessionCookies, plantedSessionCookies, plantedSessionExpiry, type PlantedSessionCookies } from './auth/plantedSessionCookie';
import { db, dbControl, sql, preflightDB, sqlControl, stallOverflowMetricsLines, startPoolFloor, startPoolMonitor } from './db/client';
import { applyWarmCap, seedWarmFromSnapshot, warmSnapshotPath, writeWarmSnapshot, WARM_SNAPSHOT_EVERY_MS } from './db/warmOnOpen';
import { egressMetricsLines, startEgressReporter } from './db/egressMeter';
import { conflictCopyMetricsLines } from './vol/commits';
import { s3FallbackMetricsLines } from './s3';
import { bootstrapTokenRegion, denyUnlessBootstrapped, readBootstrapToken } from './hostBootstrapAuth';
import { installRegionBlock } from './installRegion';
import { controlPlaneFilesBlock } from './installControlPlaneFiles';
import { generateOpenApi } from './openapi/generate';
import { authenticate, authenticateRequest, type AuthCtx, classifyBootstrapToken } from './auth';
import { pathToResource, regionListAllowed, REGION_PLACED_RESOURCES, requiredScope, scopeAllows, suspiciousScopePath, terminalScopeAllowed } from './scopes';
import { scopedSandboxIds, inScope, sandboxIdFromPath } from './sandboxScope';
import { scopedVolumeIds, volumeOutOfScope } from './volumeScope';
import { drainWaiters, wakeLocal } from './commandWake';
import { installPeerWake } from './peerWake';
import { installBootHintDbWake, installHostDbWake, installSandboxEventsDbWake, onDbWake, publishDbWake, startDbWake, stopDbWake } from './dbWake';
import { installAccessChangeWake } from './apps/accessChange';
import { shellClosed, shellCutOff, shellOpened, shellUsed } from './apps/shell';
import { hostConfinementDenial } from './hostConfinement';
import { cacheConfinementDenial } from './cacheConfinement';
import { preAuthGate, rateLimitCounters } from './rateLimit';
import { signInAttemptGate, socialSignInAttemptGate, verifyEmailSendGate } from './verifyEmailGate';
import { AuthOverloadedError, authSemaphoreCounters, withAuthSlot } from './authSemaphore';
import { spawnAdmissionCounters } from './spawnAdmission';
import { brakeShed, shedRetryAfterSeconds, spreadRetryAfterSeconds, shedBrakeCounters } from './sheddingBrake';
import { memoryShedEngaged, isShedableWrite, countMemoryShed, memoryAdmissionCounters } from './memoryAdmission';
import { orgMutationCounters } from './orgMutationLimit';
import { orgWriteDecision, orgProcIoCounters, orgExposeDenied, orgS3WriteCounters } from './writeLimit';
import { dashboardCors } from './dashboardOrigins';
import { auth as betterAuth, reconcileAdminEmails } from './auth/index';
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from '@better-auth/oauth-provider';
import {
  OAUTH_EXCLUDED_SCOPE_RESOURCES,
  oauthAgentAuthMetadata,
  oauthConsentRequest,
  protectedResourceMetadata,
  renderOAuthConsentHtml,
  renderOAuthLoginHtml,
} from './oauth';
import { authRoute } from './api/auth';
import { oidcRoute } from './oidc/routes';
import { prefetchFilesRow, sandboxesRoute } from './api/sandboxes';
import { filesTimingStart, filesTimingValue } from './filesTiming';
import { volumesRoute, sandboxVolumesRoute } from './api/volumes';
import { cachesRoute } from './api/caches';
import { startVolumeS3LifecycleLoop, volumeS3Front } from './api/volumeS3';
import { startVolApiStatsFlush, volApiTotals } from './vol/volApiStats';
import { configureMetadataEvidence } from './vol/sharedfsEvidence';
import { internalAuth } from './internalRequest';
import { startVolumeLoops, stopBlockSweep } from './vol/gc';
import { browserRegionRouter, prefetchSandboxRegion, sandboxRegionRouter, volumeRegionRouter } from './crossRegionProxy';
import { PROXY_HEADER } from './crossRegionProxy';
import { RECORDING_FILE_PATH, readRecordingToken, recordingResponse } from './browsers/recordings';
import { startRecordingKeeper } from './browsers/recordingCollect';
import { terminalPreflight } from './terminalPreflight';
import { OVERFLOW_CLOSE_CODE, TerminalUpstream } from './terminalUpstream';
import { releaseResidencyCopies } from './templateResidency';
import { mergeSiblingRegions } from './regionFanout';
import { hostsRoute } from './api/hosts';
import { templatesRoute } from './api/templates';
import { adminRoute, startAdminWarmers } from './api/admin';
import { promotionsAdminRoute } from './api/promotionsAdmin';
import { deployRoute } from './api/deploy';
import { cardLinksAdminRoute, cardLinksPublicRoute } from './api/cardLinksAdmin';
import { referralsRoute, referralsPublicRoute } from './api/referrals';
import { referralsAdminRoute } from './api/referralsAdmin';
import { accrueAfterCash, startReferralSweep } from './referrals';
import { setAfterCashMoved } from './referralHook';
import { tierAdminRoute } from './api/tierAdmin';
import { PTXP_ADMIN_PATH, ptxpAdminRoute } from './api/ptxpAdmin';
import { PTXP_LINK_PATH, ptxpAgentLinkCheck, ptxpAgentLinkRoute } from './api/ptxpAgentLink';
import { paymentsAdminRoute } from './api/paymentsAdmin';
import { usageInvoicesAdminRoute } from './api/usageInvoicesAdmin';
import { createRegionalCreateClosureRoute } from './regionalCreateClosure';
import { startUsageStatementLoops } from './usageInvoices';
import { makeAdminGate, adminAllowlistEnabled, adminIpAllowed, adminIpAllowedFor, adminIpGate } from './adminGate';
import { providersRoute } from './api/providers';
import { adminImagePrebuildRoute } from './api/adminImagePrebuild';
import { secretsRoute } from './api/secrets';
import { agentProfilesRoute } from './api/agentProfiles';
import { chatgptLoginRoute } from './api/chatgptLogin';
import { startChatgptLoginLoops } from './agentProfiles/chatgpt/service';
import { agentRunsRoute } from './api/agentRuns';
import { inferenceRoute, refreshBoxModels } from './api/inference';
import { startPromotionExpiry } from './promotionExpiry';
import { adminInferenceRoute } from './api/adminInference';
import { assertKeyringValid, keyringAbsent } from './orgSecrets/crypto';
import { APP_WEBHOOK_PATH } from './apps/github';
import { appsRoute, handleGitPush, handleGithubAppWebhook, handleGithubCallback } from './api/apps';
import { appProjectsRoute } from './api/appProjects';
import { runHook } from './api/appDeployHook';
import { appAlertsRoute } from './api/observe/alerts';
import { appLogTargetsRoute } from './api/appLogTargets';
import { agentsRoute, sessionsRoute, agentWorkerRoute } from './api/agents';
import { browsersRoute, browsersGate } from './api/browsers';
import { browserLiveRoute } from './api/browserLive';
import { cdpMessage, earlyCdpReads, idleEndHold, liveUpgrade, retireLiveRelay, screenRefusal, tagCdpSocket } from './browsers/liveRelay';
import { webBotAuthRoute } from './browsers/webBotAuth';
import { otlpRoute } from './api/otlp';
import { captchaGuestRoute, captchaMetricsLines, startCaptchaLoops } from './browsers/captcha';
import { runnersRoute } from './api/runners';
import { runnerCachesRoute, runnerLiveRoute } from './api/runnerCaches';
import { startCacheSweep as startRunnerCacheSweep } from './runners/apiCaches';
import { startSandboxExpirySweep } from './sandboxTtl';
import { startRunnerGuard } from './runners/abuse';
import { startAppsWorker } from './apps/worker';
import { startAppsMonitor } from './apps/monitor';
import { startCommitStatuses } from './apps/commitStatus';
import { startPreviews } from './apps/previewPass';
import { startAppsAlerts } from './apps/alerts';
import { startLogFeed } from './apps/logFeed';
import { startLogTargets } from './apps/logTargets';
import { startAppLogTrim } from './apps/logTrim';
import { drainBrowserFinishes, startBrowserOrphanReaper, startBrowserStaleStartSweep, startBrowserTemplateKeeper } from './browsers/service';
import { drainDeleteSettlements } from './deleteSettlement';
import { startBrowserWarmPool } from './browsers/warmPool';
import { startSandboxWarmPool } from './sandboxPool';
import { startBrowserTemplateCopies } from './browsers/regionCopies';
import { startRunnerController } from './runners/controller';
import { daytonaCompatRoute } from './compat/daytona/router';
import { daytonaToolboxRoute } from './compat/daytona/toolbox';
import { daytonaConfig } from './compat/daytona/config';
import { compatBrowserPrefixes, mountBrowserCompat } from './compat/browsers/mount';
import { authenticateCompat } from './compat/core/auth';
import { e2bControlPlane } from './compat/e2b/controlPlane';
import { handleEnvdRequest } from './compat/e2b/envd';
import { e2bDomainConfigured, matchE2bApiHost, matchE2bServiceHost, matchEnvdHost } from './compat/e2b/host';
import { webhooksRoute } from './api/webhooks';
import { startBrowserExpirySweep } from './browsers/expiry';
import { startCompatIdleSweep } from './compat/browsers/idleEnd';
import { cpPrivateIpv4s } from './cpPrivateIps';
import { clusterRoute } from './api/cluster';
import { startVolumeSourceRunLoop } from './vol/source/service';
import { startDenseRecipeGate } from './vol/denseRecipes';
import { cacheNodesAdminRoute, cacheNodesInternalRoute } from './api/cacheNodes';
import { billingRoute } from './api/billing';
import { auditRoute } from './api/audit';
import { contactRoute } from './api/contact';
import { auditSafetyNet, flushAudit, stopAuditFlush } from './audit';
import { chunkReportsDrained } from './vol/chunks';
import { automationIngress, automationRoute } from './automationPolicy';
import { userAgentCollector, userAgentMetricsLines } from './userAgentTelemetry';
import { flushRequestCounts } from './telemetry/requests';
import { drainRequestUsage, startRequestMeter, requestMeterDiagnostics, requestMeterStreamCapacity } from './requestMeter';
import { startUsageExport, startBacklogSampler, drainUsageExport, usageExportDiagnostics } from './openmeter/runtime';
import { stripeWebhookHandler } from './api/stripeWebhook';
import { runnersWebhookHandler } from './api/runnersWebhook';
import { testsUploadHandler } from './runners/tests/upload';
import { readiness as runnersReadiness } from './runners/ops/status';
import { renderRunnerMetrics } from './runners/ops/metrics';
import { startRunnerMaintenance } from './runners/maintenance';
import { startSeedBaker, startSnapshotResolveFollower, stopSnapshotResolveFollower } from './seedBaker';
import { startReconciler, transitionSettlementLosses } from './reconciler';
import { startBillingSampler, startSpendLimitRefresher } from './billing';
import { compactReadFrom } from './usageSource';
import { billingCycleGauges } from './billingCycleGauges';
import { joinInFlight, runMetricsQueries, metricsQueryDurationLines } from './metricsQueries';
import { isOverLimit, spendGateDiagnostics, spendSweepStats, SPEND_SWEEP_BUDGET_MS } from './spendLimits';
import { spendReducingWrite } from './spendGatePolicy';
import { isOrgTombstoned } from './orgTombstone';
import { getOrgSuspension } from './orgSuspension';
import { gatedMethod, tombstoneAllows, suspensionAllows } from './writeGatePolicy';
import { isUserOverLimit, userSpendGateDiagnostics } from './userSpendLimits';
import { STREAMED_BODY_MAX_BYTES, SERVER_IDLE_TIMEOUT_S } from './limits';
import { cappedChunkedBody, declaredBodyRefusal } from './requestBodyCap';
import { getStatus, renderStatusHtml, startStatusSampler, stopStatusSampler, statusWarm, warmStatusCaches } from './status';
import { globalLeader, regionLeader, releaseLeadership } from './leader';
import { startDbWaitSampler, stopDbWaitSampler } from './dbWaitRuntime';
import { isHomeRegion, PT_REGION } from './cpRegion';
import { startCapacityPlanner } from './capacitySampler';
import { startAdminRollups } from './adminRollups';
import { startStorageReclaimLoop } from './storageReclaim';
import { startOrgErasureLoop } from './orgErasure';
import { startTelemetrySelfTest } from './telemetry/store';
import { startTelemetryClient, stopTelemetryClient } from './telemetry/client';
import { startArchiveMemoryDropLoop } from './archiveMemoryDrop';
import { startInferenceWarmer } from './inferenceWarm';
import { AGENT_PROFILES, completeCrossProcessEnabled, loadConfig, startConfigRefresh, cfgBool, cfgNumber, cfgString, orgMayUseRegion, K, syncBillingPolicyRows, promoteMeteringIfReady, inferenceEnabled, runnersOn, browserFastCdpConnectEnabled, agentsEnabled, agentsOnAnywhere, appsEnabled } from './config';
import { startAuthInvalidationPoller, startAuthInvalidationRetention } from './authInvalidation';
import { isCrossOrgActor } from './api/_helpers';
import { guardBillingEnforcement, assertLedgerDedupIndex, ledgerGuardReport, ledgerDedupReady } from './billingGuard';
import { startBoundarySentinel, sentinelReport } from './billingCutover';
import { joinMetricsText } from './metricsText';
import { reliabilityMetricsLines, operationMetrics } from './reliabilityMetrics';
import { readBillingHealth } from './billingHealth';
import { billingSamplerCounters } from './billingSamplerCounters';
import { ensureErrorCode } from './apiError';
import { startHostReachabilityProbe } from './hostHealth';
import { startMemoryWatch, registerInFlightProbe, memorySnapshot, previousPeak, peakPersistenceFailed, readHeap } from './memoryWatch';
import { startCacheNodeStaleWatch } from './cacheNodeStaleWatch';
import { startResidentialRefill } from './residentialRefill';
import { startResidentialHealthProbe } from './residentialHealth';
import { startCellPairingWatch } from './cellPairingWatch';
import { orgRuntimes, workersGate } from './runtimeAccess';
import { apiOriginForRegion, listRegions } from './regions';
import { createRegionsFor } from './createRegion';
import { imageCreateCallerOf } from './imageCreateRegion';
import { regionHealthLines } from './regionHealth';
import { init as initSnapshotSig, publicKeyJwk } from './snapshotSig';
import { startWebhookRetention, startWebhookRetryLoop } from './webhookEmitter';
import { startSettlementShipper } from './billingSettlementShip';
import { startAuditOutboxShipper } from './auditOutboxShip';
import { startCasChunkGc, runCasChunkGc, liveManifestKeysForHost, localGcHostId, readSweepReport } from './casGC';
import { initObservability, captureException, flushSentry } from './observability';
import { apiOnError } from './apiOnError';
import { handleMcpHttp } from './mcpHttp';
import { oauthSocialProviders, readOAuthLoginQuery, startOAuthSocialSignIn } from './oauthSocial';
import { hostAgentCarriesSourceVersion } from './hostInstallArtifact';
import {
  matchProxyHost, proxySandboxRequest, sandboxDomainConfigured, sandboxProxyMeteringDiagnostics,
  resolveSandboxWebSocketUpgrade, openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream, drainSandboxProxy,
  prepareSandboxProxyUpstream, abandonSandboxProxyUpstream,
  touchActivity, customSiteRefusal,
} from './sandboxProxy';
import { edgeLegMetricLines } from './edgeTls';
import { sharedfsTlsMetricLines } from './vol/sharedfsTls';
import { PREVIEW_WS_SERVE_LIMITS } from '../../edge/src/guestWebSocket';
import { edgeListenPort, edgeAuthority } from './edgePort';
import { appsTlsAsk, edgeTlsAsk, tlsAsk } from './tlsAsk';
import { cachedProbe } from './probeCache';
import { buildInfo, healthHandler } from './health';
import { globalDbHealth } from './db/global';
import { workersRoute } from './api/workers';
import { handleWorkerStorage, WORKER_STORAGE_PATH, workerStorageServeOptions } from './api/workerStorage';
import { startTcpIngress, stopTcpIngress } from './tcpIngress';
import { fleetModulesBundle, resolveFleetGuestKernel } from './guestKernelVersion';
import { hostDeployKeyStage } from './hostDeployKey';
import { scopeServe } from './db/backgroundStatements';
import { InternalReqStats, quietInternalRequest } from './internalReqStats';
import { REQ_ERR_KEY, reqErrLine, type ReqErr } from './reqErrLog';

type Variables = { auth: AuthCtx };

// Streamed file responses are only bounded on Bun >= 1.4.2 (bunRuntime.ts).
// Refuse to serve below the floor rather than stream unbounded.
assertSupportedBunRuntime();
const app = new Hono<{ Variables: Variables }>();
// Request log — one structured line per NON-CHATTY request.
//
// A full logger was removed here because at 600+ req/sec it was pure write
// amplification, and the reasoning was sound: /metrics plus audit_events were
// supposed to cover visibility and traceability. In practice they don't. During
// the 2026-08-05 latency investigation we could not answer the most basic
// question — what does Kortix actually CALL, how often, and how slow is it —
// because audit_events records only mutations and the journal records nothing.
// That was the single biggest blind spot of the whole investigation.
//
// So this brings back the log while keeping the reason it was removed:
//   - the pure-liveness and long-poll routes are SKIPPED. They are the bulk of
//     traffic and are already observable via the heartbeat age metric and the
//     host_commands table, so they buy nothing here.
//   - no headers, no bodies, and NO QUERY STRING. Credentials genuinely travel
//     in the query on some routes (hostBootstrapAuth reads ?token=, apps reads
//     ?code=), so logging it would leak them into the journal.
//
// Registered outermost, BEFORE the graceful-shutdown gate below, deliberately:
// that makes the drain-time 503s visible. Those were invisible during the
// 2026-07-27 drain incident, which is how two real user creates were lost
// without a trace. c.get('auth') is read AFTER next(), so the later auth
// middleware has already populated it.
const REQLOG_SKIP = /^\/(health|metrics|telemetry\/user-agent)$|^\/internal\/hosts\/[^/]+\/(heartbeat|commands\/poll)$/;
// Fast, successful host and cache-node calls are summed per route, one line a
// minute (internalReqStats.ts); a failure or a slow one keeps its own line.
const internalReq = new InternalReqStats();
const INTERNAL_REQ_FLUSH_S = 60;
setInterval(() => { for (const l of internalReq.flush(INTERNAL_REQ_FLUSH_S)) console.log(l); }, INTERNAL_REQ_FLUSH_S * 1000).unref?.();
// The answer to a request ingress found a planted session cookie on
// (auth/plantedSessionCookie.ts) expires every copy it could have come from.
// Outermost, so a refusal from any later middleware carries it too.
app.use('*', operationMetrics);
app.use('*', plantedSessionExpiry(() => process.env.PT_COOKIE_DOMAIN || undefined));
app.use('*', async (c: any, next: any) => {
  const started = performance.now();
  // Request arrival, for the inference hot-path phase timings (api/inference.ts).
  c.set('reqStart', started);
  // A request a client sent this server. One the control plane sends a route in process (a loopback app) is a new
  // request that never passes here, and one it re-enters this app with (app.fetch of an internalRequest(): the
  // volume S3 front, browser compat, the volume lifecycle loop) carries the internal credential: neither is a
  // client's. A route that serves a client differently from the control plane reads this (api/sandboxes.ts
  // /stop's hot pause, hotPauseStop).
  c.set('clientRequest', internalAuth(c.req.raw) === undefined);
  // A sandbox files request that asked (x-pt-timing: 1) is told where its time went (filesTiming.ts).
  filesTimingStart(c, started);
  try {
    await next();
    const timing = filesTimingValue(c);
    if (timing && c.res) { try { c.res.headers.set('server-timing', timing); } catch { /* immutable headers: no timing */ } }
  } finally {
    const raw = c.req.path as string;
    if (!REQLOG_SKIP.test(raw)) {
      const ms = Math.round(performance.now() - started);
      const auth = c.get('auth') as { orgId?: string | null; hostId?: string | null; role?: string | null } | undefined;
      // Identify the CALLER, never the credential.
      const who = auth?.hostId ? `host:${auth.hostId}` : auth?.orgId ? `org:${auth.orgId}` : (auth?.role ?? 'anon');
      // The path is ATTACKER-CONTROLLED and reaches here BEFORE auth: a 401 on a
      // 400-character URL logged all 400 characters, and journald is configured
      // ForwardToSyslog=yes so every line is written twice. Unbounded free
      // amplification against the disk that also holds the CP. Truncate it —
      // no real route is anywhere near this long, and a truncated path still
      // identifies the endpoint.
      // CONTROL CHARACTERS, then length. Neither alone is enough.
      //
      // Hono returns c.req.path PERCENT-DECODED, so %0a arrives as a real
      // newline, and journald splits stdout on newlines. This middleware runs
      // BEFORE auth, so an unauthenticated request could write a SECOND, clean,
      // entirely forged record into the CP access log. Proven on prod 2026-08-06:
      //
      //   curl '.../v1/ZZPROBE%0a%5breq%5d%20POST%20/v1/sandboxes%20201%2042ms%20org:<victim>'
      //   -> 401, and the journal gains a standalone line crediting ANOTHER ORG
      //      with a sandbox creation, indistinguishable from a real entry.
      //
      // %1b survived too, so a terminal reading the journal could be driven with
      // ANSI. This is the log an operator greps during an incident; a forgeable
      // one is worse than none.
      //
      // Scrub runs FIRST so a flood of control bytes cannot smuggle length past
      // the cap. U+FFFD rather than deletion, so tampering stays VISIBLE.
      // The method is attacker-controlled too - an arbitrary token off the wire.
      const scrub = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, '\uFFFD');
      const clean = scrub(raw);
      const path = clean.length > 120 ? clean.slice(0, 120) + '…' : clean;
      const method = scrub(String(c.req.method)).slice(0, 12);
      if (quietInternalRequest(clean, c.res?.status ?? 0, ms)) internalReq.note(method, clean, ms);
      else console.log(`[req] ${method} ${path} ${c.res?.status ?? 0} ${ms}ms ${who}`);
      // A failed mutation's error code on its own line, from the body ensureErrorCode already parsed (reqErrLog.ts).
      const errLine = reqErrLine(method, path, c.res?.status ?? 0, who, c.get(REQ_ERR_KEY) as ReqErr | undefined);
      if (errLine) console.log(errLine);
    }
  }
});

// Graceful-shutdown gate. Registered FIRST so it short-circuits before any
// other middleware (auth, body parse, route) fires. The actual SIGTERM
// handler + the gracefulShutdown() function live at the bottom of this file
// next to server creation.
let shuttingDown = false;
// While draining we keep SERVING (see the gate below); this is the point past
// which we can no longer promise to finish work, so requests are refused.
// Infinity until SIGTERM, so the comparison is a no-op in normal operation.
let drainDeadline = Infinity;
let inFlight = 0;
/** High-water mark, so the ceiling below can be tightened from evidence. */
let inFlightPeak = 0;

/**
 * Admission control: refuse work we are already too far behind to do.
 *
 * This is the CURE for the eight OOM kills of 2026-08-07/08, of which the
 * cgroup ceiling is only the containment. When the database stalls, every
 * request, timer and reconciler tick parks waiting for a connection and NOTHING
 * bounded that queue — the process grew to ~15.8 GB of a 16 GB node and the
 * kernel's global OOM killer took the whole box, sshd included.
 *
 * A request waiting on a connection is not free: it holds its parsed body,
 * headers and closure graph. Measured on prod the CP costs ~0.7 MB per request,
 * so an unbounded queue converts a slow database directly into node death.
 *
 * Set high on purpose. Normal operation is single-digit in-flight (the drain on
 * 2026-08-08 logged inFlight=1), and a legitimate burst is tens. 1000 is far
 * above anything healthy and still bounds the queue to well under a gigabyte,
 * so this can only fire in genuine pathology — never on a busy afternoon. The
 * peak is logged so it can be tightened against real numbers rather than my
 * estimate; guessing a threshold from a fresh-boot measurement is exactly how
 * the memory watch got miscalibrated.
 *
 * Sheds rather than queues: 503 with
 * Retry-After is a client's cue to back off, whereas a queued request that
 * eventually times out costs the memory anyway and returns nothing.
 */
const MAX_INFLIGHT = 1000;
// Open WebSockets (terminals, preview tunnels, file-watch). Tracked so graceful
// shutdown can close them cleanly (1012 Service Restart) → clients reconnect,
// instead of seeing an abrupt RST when the process exits.
const liveWS = new Set<any>();
app.use('*', async (c: any, next: any) => {
  // /health stays available so an external LB / Caddy sees the dying CP
  // as still-OK while existing connections drain — without this, the LB
  // tears down existing connections too and we 502 in-flight requests
  // we were about to drain cleanly.
  const path = (() => { try { return new URL(c.req.url).pathname; } catch { return c.req.path ?? '/'; } })();
  // Host HEARTBEATS must keep being served while we drain, or the drain makes the
  // whole FLEET look dead and the next CP refuses to place anything.
  //
  // The scheduler requires last_heartbeat < 30 s (scheduler.ts). A drain runs up to
  // 30 s, and during it every host poll/heartbeat got 503 shutting_down — hosts hold
  // keep-alive connections, so they stay pinned to the dying instance instead of
  // being re-balanced onto the new color by SO_REUSEPORT. 29 s of rejected
  // heartbeats (2026-07-27 14:12:05→14:12:34, 60 rejections across both prod hosts)
  // pushed last_heartbeat past 30 s, so POST /v1/sandboxes found zero eligible hosts
  // and returned `no capacity` — with both hosts idle at 12-15% CPU. Two real user
  // creates failed at 14:12:36 and 14:12:37, in the gap between the old instance
  // exiting and the new one taking over.
  //
  // Serving it is safe: the handler only stamps liveness + capacity counters, it
  // starts nothing and owns no lease. Refusing it is what costs us. /health is
  // exempt for the same shape of reason (the LB must see us as alive while
  // draining).
  const drainExempt = path === '/health' || /^\/internal\/hosts\/[^/]+\/heartbeat$/.test(path);
  if (shuttingDown && !drainExempt) {
    // A draining CP that can still serve MUST still serve.
    //
    // The 503 here was unconditional, and it is why sandboxes fail to start
    // during a deploy. Caddy proxies to 127.0.0.1:3000 over KEEP-ALIVE, so its
    // connections are pinned to whichever colour accepted them — SO_REUSEPORT
    // balances new connections, never established ones. For the whole drain,
    // every request on a pinned connection reached the dying colour and got
    // 503 shutting_down, and Caddy does not retry a 503, so it went to the
    // user. The 2026-07-27 fix exempted heartbeats for exactly this reason but
    // left POST /v1/sandboxes and /start on the failing path.
    //
    // This process is alive and fully functional right up to exit — the only
    // thing it must not do is accept work it cannot finish before the deadline.
    // So: serve normally, and set `Connection: close` so the client uses this
    // connection once more and then reconnects, landing on the new colour via
    // SO_REUSEPORT. That drains the keep-alive pool by attrition instead of by
    // failing a request on every socket.
    //
    // Only past the drain deadline do we refuse, because then we genuinely
    // cannot promise to finish. server.stop() has already closed the listener
    // by this point, so nothing NEW can arrive here anyway.
    if (Date.now() >= drainDeadline) {
      c.header('Retry-After', '5');
      c.header('Connection', 'close');
      return c.json({ error: 'shutting down', code: 'shutting_down' }, 503);
    }
    c.header('Connection', 'close');
  }
  // Admission control — see MAX_INFLIGHT. Deliberately AFTER the drain gate (a
  // draining CP is finishing work, not taking more) and BEFORE the counter is
  // incremented, so a shed request never occupies a slot it was refused.
  //
  // Heartbeats keep their exemption here too: shedding them would make the
  // fleet read as dead and turn a slow database into `no capacity` on top of
  // it — the 2026-07-27 failure, arriving by a different road.
  //
  // Braked for the same reason as the auth-lane shed in app.onError below: this
  // is the other instant refusal, and an instant refusal sets its own arrival
  // rate. The brake runs BEFORE the counter is incremented, so a braked request
  // still occupies no admission slot — it is already refused; the brake only
  // decides how quickly the caller is told.
  if (inFlight >= MAX_INFLIGHT && !drainExempt) {
    await brakeShed();
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({ error: 'server overloaded, retry shortly', code: 'overloaded' }, 503);
  }
  // Memory-admission valve — the OTHER dimension of admission control, and the
  // one MAX_INFLIGHT (a COUNT gate) structurally cannot cover. The 2026-09-18
  // heap snapshot proved the OOM-risk bytes are INCOMING request bodies buffered
  // in Socket._readableState (Bun has no server-side body backpressure), and the
  // 2026-08 data proved the growth is driven by allocation CHURN, not by the
  // in-flight count — so a memory climb can outrun the armed handover with
  // inFlight still in single digits. When the cgroup itself is over the engage
  // fraction (memoryAdmission.ts), shed customer WRITES (the body flood) so the
  // swap can land before the kill. Braked for the same reason as the gate above
  // (a wire-speed refusal sets its own arrival rate and was itself the growth),
  // and Connection: close so the flood's keep-alive sockets are torn down and
  // their buffered bodies freed instead of reused for the next write. Reads,
  // /health and /internal fleet control are never shed (isShedableWrite). AFTER
  // MAX_INFLIGHT and BEFORE the counter, so a shed request occupies no slot.
  if (memoryShedEngaged() && isShedableWrite(c.req.method, path)) {
    countMemoryShed();
    await brakeShed();
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    c.header('Connection', 'close');
    return c.json({ error: 'server memory-saturated, retry shortly', code: 'overloaded' }, 503);
  }
  inFlight++;
  if (inFlight > inFlightPeak) inFlightPeak = inFlight;
  try { await next(); } finally { inFlight--; }
});

// The volume S3 API (api/volumeS3.ts): each volume a bucket, on a host named
// s3.<domain> or under /v1/s3 on this one. Ahead of every route, because on
// its own host every path is a bucket; it answers in S3's XML, so ahead of
// ensureErrorCode's JSON envelope too. SigV4 is its authentication.
app.use('*', volumeS3Front((req) => app.fetch(req)));

// Error-contract guarantee. Registered before auth/routes so it wraps every
// handler: any 4xx/5xx JSON {error} response that escaped without a `code`
// gets a stable status-derived one injected here. This is the STRUCTURAL fix
// for the contract drifting (242 hand-written error sites, code on ~15) — the
// envelope can no longer depend on each author remembering. Explicit semantic
// codes (err()/ErrorCodes) pass through untouched. See src/apiError.ts.
app.use('*', ensureErrorCode);

// Global JSON error envelope. Without this, an uncaught throw inside a handler
// surfaces as Hono's default 'Internal Server Error' plain text — clients
// expecting JSON parse-fail and the user has no clue what went wrong. Now we
// always return {error, code} and log the full stack to journalctl. ZodError
// gets a 400 with the validation issues.
// Unknown routes return the SAME JSON envelope as every other error — without
// this, Hono's default 404 is plain text "404 Not Found", so a client that
// fat-fingers a path gets a parse error instead of {error, code}.
app.notFound((c: any) => {
  // Mark route-miss 404s so the audit safety net can tell them apart from a
  // matched handler that returns 404 (a cross-tenant probe worth auditing).
  c.set('route_miss', true);
  return c.json({ error: 'no such route', code: 'not_found' }, 404);
});

app.onError(apiOnError);
app.route('/', automationRoute);

// Installer for new sandbox hosts. The operator runs
//   curl -fsSL -H "Authorization: Bearer <BOOTSTRAP_TOKEN>" https://api.<dom>/install.sh \
//     | sudo bash -s -- <BOOTSTRAP_TOKEN> [API_URL]
// on a fresh Ubuntu 24.04 bare-metal box and the box joins the cluster.
// NOT public: the generated script embeds the fleet S3 credentials, the shared
// vsock-rpc token and (when configured) the cluster migration SSH private key,
// so it is gated on the same bootstrap token as the bundle download.
// Script is generated server-side so the hard-coded URLs match this CP.
// Source version stamp. Computed once at process start. Sources, in order:
//   1. PT_SOURCE_VERSION env var (set by the deploy script if you want
//      explicit version tags like "v0.2.0")
//   2. git rev-parse HEAD on the repo root (when CP is deployed from a
//      git checkout)
//   3. fallback: process start ISO time, which at least tracks "when did
//      this CP boot" so drift between hosts is visible
//
// Surfaced in:
//   - GET /install/source.tar.gz response header `X-Platinum-Version`
//   - the tarball itself at /VERSION (text file with one line)
//   - install.sh writes /etc/platinum/install-version on the new host
//   - host-agent heartbeat reports installedVersion → stored in
//     hosts.metadata.installedVersion → rendered in the topology view
//
// Full semver-release flow (signed tags, immutable artifact storage) is
// a separate piece of work — this is the minimum stamp so we can ANSWER
// "what version is each host running?" without guesswork.
const SOURCE_VERSION = (() => {
  if (process.env.PT_SOURCE_VERSION) return process.env.PT_SOURCE_VERSION;
  try {
    const p = require('node:path');
    const repoRoot = p.resolve(process.cwd(), '..', '..');
    const result = Bun.spawnSync(['git', 'rev-parse', '--short=12', 'HEAD'], { cwd: repoRoot });
    const sha = result.stdout.toString().trim();
    if (sha && /^[0-9a-f]{7,}$/.test(sha)) return 'git:' + sha;
  } catch { /* fall through */ }
  return 'boot:' + new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
})();
console.log(`[control-plane] source-version = ${SOURCE_VERSION}`);
// The browser warm pool keys its pooled browsers on the release (browsers/warmPool.ts poolClass).
process.env.PT_SOURCE_VERSION ??= SOURCE_VERSION;

// Error tracking. Uses SOURCE_VERSION as the release so an error spike ties
// back to the deploy that caused it. No-op until PT_SENTRY_DSN is set.
initObservability({ release: SOURCE_VERSION });
configureMetadataEvidence(() => cfgBool(K.SHAREDFS_METADATA_EVIDENCE));

// Write a stable VERSION file once at boot. The tarball endpoint includes
// it as ./VERSION via tar's filename arg + --transform. Written to /tmp so
// the live source tree on the CP stays untouched.
const VERSION_FILE_PATH = (() => {
  const p = require('node:path');
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'pt-version-'));
  const file = p.join(dir, 'VERSION');
  fs.writeFileSync(file, SOURCE_VERSION + '\n' + new Date().toISOString() + '\n');
  return file;
})();

// Snapshot the complete host bundle once per CP process. `/opt/platinum` is a
// shared mutable deploy path: while blue/green swaps, the old listener stays
// alive as rsync installs the next tree. Building a tarball per request could
// therefore label new files with the old process's SOURCE_VERSION. A boot-time
// immutable snapshot makes one listener serve exactly one artifact forever.
const INSTALL_BUNDLE_SNAPSHOT = (() => {
  const p = require('node:path');
  const fs = require('node:fs');
  const os = require('node:os');
  const repoRoot = p.resolve(process.cwd(), '..', '..');
  const distDir = p.join(repoRoot, 'dist');
  const hostAgentBin = p.join(distDir, 'host-agent');
  const invmAgentBin = p.join(distDir, 'invm-agent');
  let root = '';
  try {
    if (!fs.existsSync(hostAgentBin) || !fs.existsSync(invmAgentBin)) {
      throw new Error('dist/{host-agent,invm-agent} missing');
    }
    if (!hostAgentCarriesSourceVersion(hostAgentBin, SOURCE_VERSION)) {
      throw new Error('host-agent source version does not match control plane');
    }
    root = fs.mkdtempSync(p.join(os.tmpdir(), 'pt-install-bundle-'));
    const binStage = p.join(root, 'bin');
    fs.mkdirSync(binStage, { recursive: true });
    fs.copyFileSync(hostAgentBin, p.join(binStage, 'host-agent'));
    fs.copyFileSync(invmAgentBin, p.join(binStage, 'invm-agent'));
    fs.chmodSync(p.join(binStage, 'host-agent'), 0o755);
    fs.chmodSync(p.join(binStage, 'invm-agent'), 0o755);
    // pt-volfs (the volume helper) and pt-ka (the guest RX keepalive that
    // template builds bake in). Optional so a CP whose dist/ predates them
    // still serves an installer; a host without pt-volfs takes no volumes, and
    // one without pt-sharedfs (the Drive client) takes no Drives.
    for (const extra of ['pt-volfs', 'pt-ka', 'pt-sharedfs']) {
      const src = p.join(distDir, extra);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, p.join(binStage, extra));
        fs.chmodSync(p.join(binStage, extra), 0o755);
      } else {
        console.warn(`[install-bundle] dist/${extra} missing — installed hosts go without it`);
      }
    }
    const vmlinuxBin = p.join(distDir, 'vmlinux');
    if (fs.existsSync(vmlinuxBin)) {
      fs.copyFileSync(vmlinuxBin, p.join(binStage, 'vmlinux'));
      fs.chmodSync(p.join(binStage, 'vmlinux'), 0o644);
      // The fleet guest kernel's module set (the durable bundle get-vmlinux.sh
      // writes beside the vmlinux, _kernel/modules-<kver>.tar.zst). Without it a
      // host whose apt archive lacks that exact kernel cannot stage the modules,
      // and the self-test keeps it in 'verifying'. Only beside a vmlinux: modules
      // alone pin nothing. Only the bundle for dist/vmlinux's OWN kernel version:
      // any other modules-*.tar.zst left in dist/ (an older fleet kernel) would be
      // shipped to hosts that can never boot it, and the installer would put it
      // over that host's local bundle of the same name.
      const fleetMods = fleetModulesBundle(distDir);
      if (fleetMods) {
        fs.copyFileSync(p.join(distDir, fleetMods.file), p.join(binStage, fleetMods.file));
        fs.chmodSync(p.join(binStage, fleetMods.file), 0o644);
      } else {
        console.warn('[install-bundle] dist/vmlinux ships without a matching dist/modules-<kver>.tar.zst — hosts must source its modules themselves');
      }
    }
    const bundlePath = p.join(root, 'source.tar.gz');
    const proc = Bun.spawnSync([
      'tar', '-czf', bundlePath,
      '-C', p.dirname(VERSION_FILE_PATH), './VERSION',
      '-C', root, './bin',
      // The edge proxy (:80) runs on every sandbox host. It used to be missing
      // from this bundle, so a one-command host came up schedulable with a dead
      // :80 (prod node-4, 2026-08-03) until a deploy-hosts.sh roll rsync'd it.
      // Sources + lockfile only; the host installs deps with its own Bun.
      '-C', repoRoot, './infra',
      './apps/edge/package.json', './apps/edge/bun.lock', './apps/edge/tsconfig.json', './apps/edge/src',
    ]);
    if (proc.exitCode !== 0) throw new Error(`tar exited ${proc.exitCode}`);
    fs.rmSync(binStage, { recursive: true, force: true });
    const size = fs.statSync(bundlePath).size;
    process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
    return { path: bundlePath, size, error: '' };
  } catch (error: any) {
    if (root) { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
    const reason = error?.message ?? String(error);
    console.error(`[control-plane] host install bundle unavailable: ${reason}`);
    return { path: '', size: 0, error: reason };
  }
})();

// Host install bundle: pre-built host-agent + invm-agent binaries + just
// the infra/ scripts a sandbox host actually needs. A sandbox host doesn't
// need the rest of the repo (apps/, packages/, research/...), and doesn't
// need a Go toolchain — we ship the binaries pre-compiled.
//
// Authenticated by a one-time bootstrap token. The token is consumed
// later by /internal/hosts/register; this endpoint is a side-effect-free
// download gate.
//
// Bundle layout:
//   ./VERSION                   one-line text version stamp
//   ./bin/host-agent            statically-linked, linux/amd64
//   ./bin/invm-agent            statically-linked, linux/amd64
//   ./bin/pt-volfs, ./bin/pt-ka  volume helper + guest keepalive (when the CP has them)
//   ./bin/pt-sharedfs           the Drive client (when the CP has it)
//   ./infra/                    bootstrap scripts (01-, 02-, 03-, ch/)
//   ./infra/systemd/            platinum-*.service unit templates
//   ./infra/scripts/            template-from-docker.sh + helpers
//   ./apps/edge/                edge proxy sources + bun.lock (deps installed on the host)
//
// Total bundle size: ~12 MB (vs ~1.5 MB-broken or ~150 MB if we shipped
// the whole repo with apps/). Install on a fresh host: ~15 s of bootstrap
// + ~0 s for binaries (already built).
app.get('/install/source.tar.gz', async (c) => {
  // Shared with /install.sh — see hostBootstrapAuth.ts. Side-effect free:
  // the token is consumed by /internal/hosts/register, not by the download.
  const denied = await denyUnlessBootstrapped(c);
  if (denied) return c.text(denied, 403);
  const expected = c.req.header('x-platinum-expected-version') ?? '';
  if (expected !== SOURCE_VERSION) {
    return new Response('install bundle version mismatch', {
      status: 409,
      headers: { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-platinum-version': SOURCE_VERSION },
    });
  }
  if (!INSTALL_BUNDLE_SNAPSHOT.path) {
    return c.text('install bundle not ready for this control-plane release', 503);
  }
  return new Response(Bun.file(INSTALL_BUNDLE_SNAPSHOT.path) as any, {
    headers: {
      'content-type': 'application/gzip',
      'cache-control': 'no-store',
      'content-disposition': 'attachment; filename="platinum-host-bundle.tar.gz"',
      'x-platinum-version': SOURCE_VERSION,
      'content-length': String(INSTALL_BUNDLE_SNAPSHOT.size),
    },
  });
});

// Cache-node installer, served UNAUTHENTICATED and byte-verbatim — unlike
// /install.sh above, this script embeds no secret (no S3 keys, no vsock
// token): the enrollment ctok is pasted separately, at a hidden prompt, and
// travels only over stdin (see the install_command cacheNodes.ts's mint
// route builds). Gating this download would force that token into curl argv
// to authenticate it — recreating the exact leak class /install.sh's
// bootstrap-token gate exists to avoid. ZERO template interpolation and ZERO
// process.env reads here on purpose: this handler must stay a pure byte-for-
// byte file serve, or it stops being provably secret-free.
app.get('/install-cache-node.sh', async (c) => {
  const path = await import('node:path');
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const scriptPath = path.join(repoRoot, 'infra', 'scripts', 'install-cache-node.sh');
  const file = Bun.file(scriptPath);
  if (!(await file.exists())) {
    return c.text('cache-node installer not available on this control plane', 503);
  }
  return new Response(file, { headers: { 'content-type': 'text/x-shellscript' } });
});

// /boot space preflight, embedded verbatim into /install.sh (see the stage that
// runs it). It has to run BEFORE the installer's first apt-get, which is before
// the host bundle (and the infra/ copy of this script) is downloaded, so the CP
// inlines it. Read once per process, like the bundle snapshot. Missing file ⇒ the
// stage degrades to a logged skip, i.e. exactly today's behaviour.
const BOOT_SPACE_PREFLIGHT_SH: string = (() => {
  const p = require('node:path');
  const fs = require('node:fs');
  try {
    const sh: string = fs.readFileSync(p.resolve(process.cwd(), '..', '..', 'infra', 'scripts', 'boot-space-preflight.sh'), 'utf8');
    return sh.endsWith('\n') ? sh : sh + '\n'; // the heredoc terminator must start its own line
  } catch (error: any) {
    console.error(`[control-plane] infra/scripts/boot-space-preflight.sh unavailable — /install.sh skips the /boot preflight: ${error?.message ?? error}`);
    return '';
  }
})();

// Detect the CP's own public IP once (cached) — the host firewalls :18048 to it
// so only the CP can reach the vsock-rpc surface. Prefer the externally-visible
// address (ipify = the source IP the host sees the CP dial from); fall back to the
// box's default-route src. Stable per process → cache.
let _cpPublicIp: string | undefined;
async function cpPublicIp(): Promise<string> {
  if (_cpPublicIp !== undefined) return _cpPublicIp;
  let ip = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(4000) })
    .then((r) => r.text()).then((s) => s.trim()).catch(() => '');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    try {
      const p = Bun.spawn(['ip', '-4', 'route', 'get', '1.1.1.1'], { stdout: 'pipe', stderr: 'ignore' });
      ip = ((await new Response(p.stdout).text()).match(/\bsrc\s+(\d+\.\d+\.\d+\.\d+)/)?.[1]) ?? '';
    } catch { ip = ''; }
  }
  if (ip) _cpPublicIp = ip; // only memoize a real address — a transient '' must not latch for the process lifetime
  return ip;
}

/**
 * The fleet's guest kernel for stage 4b of /install.sh (resolveFleetGuestKernel in
 * guestKernelVersion.ts): the kernel the global templates were built on, else this
 * control plane's ready hosts' (the host running this installer is not ready). A
 * failed read reports knownHosts -1 and the installer stops instead of guessing,
 * because the guess it used to make (the host's own pinned kernel) is the one the
 * gate refuses.
 */
async function fleetGuestKernelForInstall(): Promise<{ kver: string | null; knownHosts: number }> {
  const { sql: sqlExpr } = await import('drizzle-orm');
  const { regionScope } = await import('./regionSql');
  const { dbGlobal } = await import('./db/global');
  const r = await resolveFleetGuestKernel({
    hosts: () => db.execute(sqlExpr`
      SELECT guest_kernel, count(*)::int AS n FROM hosts
       WHERE state = 'ready' AND ${regionScope(sqlExpr`region`)}
       GROUP BY guest_kernel`),
    templates: () => dbGlobal.execute(sqlExpr`
      SELECT guest_kernel, count(*)::int AS n FROM templates
       WHERE state = 'ready'
       GROUP BY guest_kernel`),
    unreported: () => cfgString(K.UNREPORTED_GUEST_KERNEL),
  });
  if (r.knownHosts < 0) console.warn("[install.sh] could not read the fleet's guest kernel: the installer will stop at stage 4b unless the bundle carries a vmlinux");
  return r;
}

app.get('/install.sh', async (c) => {
  // AUTH FIRST — before any process.env secret is read and before cpPublicIp()
  // does its outbound fetch. This script embeds the fleet S3 access/secret pair,
  // the shared vsock-rpc token and (when set) the cluster migration SSH private
  // key; it is an authenticated artifact, not a public one.
  const denied = await denyUnlessBootstrapped(c);
  if (denied) return c.text(denied, 403);
  const apiUrl = publicApiUrlForHost(c.req.header('host'));
  // The values are inserted into an unquoted shell heredoc below. Backslash
  // the three expansion metacharacters so a credential can never become shell
  // syntax while still arriving byte-for-byte in the EnvironmentFile.
  const heredocLiteral = (value: string) => value
    .replaceAll('\\', '\\\\')
    .replaceAll('$', '\\$')
    .replaceAll('`', '\\`');
  // Split-box vsock-rpc :18048 wiring — injected ONLY when the CP runs the proxy
  // (has PT_VSOCK_PROXY_TOKEN). Single-box installs skip it entirely. Built here as
  // flat strings so the heredoc body stays one template (no nested escaping).
  const vsockToken = process.env.PT_VSOCK_PROXY_TOKEN ?? '';
  // PT_CP_ADVERTISE_IP: the address hosts must allow :18048 from, when it is NOT
  // the CP's public egress IP — a CP reachable only on a private network or a
  // tailnet dials hosts from that address, so an ipify-derived allow rule drops
  // every probe ("[host-health] CP->…:18048 probe failed", test rig 2026-10-14).
  // Unset = today's auto-detect. Set but not an IPv4 = treated as undeterminable
  // (no silent fallback to ipify: the operator said the public IP is wrong).
  const cpAdvertiseIp = (process.env.PT_CP_ADVERTISE_IP ?? '').trim();
  const cpIp = vsockToken ? (cpAdvertiseIp || await cpPublicIp()) : '';
  // Wire :18048 only with BOTH the proxy token AND a real CP IP for the firewall. A
  // blank cpIp must NOT emit PT_CP_IP='' — that would hard-abort the whole install
  // at the vsock stage (set -e + the script's required-var check). Degrade instead
  // to "installs + registers, unschedulable until vsock is wired".
  const vsockEnabled = !!vsockToken && /^\d+\.\d+\.\d+\.\d+$/.test(cpIp);
  // The CP's own private addresses: a host with an internal_ip is probed on it, from
  // one of these (cpPrivateIps.ts). Validated IPv4s only, so safe inside the quotes.
  const cpPrivateIps = vsockToken ? cpPrivateIpv4s().filter((ip) => ip !== cpIp).join(' ') : '';
  // The edge proxy's port (PT_EDGE_PORT, default 80): the port this control plane
  // dials for previews, so the host's edge listens there. Not 80 only when :80 is
  // taken on the host (the Compose control plane's Caddy on the same machine); then
  // setup-vsock-rpc.sh also firewalls it to the control plane, like :18048. At 80
  // the script below is byte-for-byte what it was.
  const edgePort = edgeListenPort();
  // What stage 4b stages when this control plane has no dist/vmlinux to bundle.
  const fleetKernel = await fleetGuestKernelForInstall();
  if (vsockToken && !vsockEnabled) {
    // A host that installs, registers, heartbeats and is then NEVER scheduled is
    // indistinguishable from a healthy idle host on every dashboard we have. The
    // only evidence was this line, in the installer's output, on the CP.
    capabilityLost('host.vsock.unwired',
      (cpAdvertiseIp
        ? 'PT_VSOCK_PROXY_TOKEN is set but PT_CP_ADVERTISE_IP is not an IPv4 address, so :18048 wiring was skipped. '
        : 'PT_VSOCK_PROXY_TOKEN is set but the CP public IP could not be determined, so :18048 wiring was skipped. ')
      + 'Any host installed from this script will register and heartbeat but stay UNSCHEDULABLE — the scheduler '
      + 'gates on the vsock control channel — so the fleet silently loses that capacity.',
      { cpIp: cpIp || '(undetermined)' });
  }
  const vsockStage = vsockEnabled ? `# vsock-rpc :18048 — the CP↔host control channel the scheduler gates on. The CP
# probes every host here; no :18048 → registers-but-unschedulable. Shared
# setup-vsock-rpc.sh makes the cert, firewalls the port to the CP, and POSTs the
# cert to the CP for LIVE auto-trust (no manual PEM append, no CP restart). Guarded
# with || so a vsock hiccup never aborts the install — the host still reboots +
# registers (worst case: unschedulable until a re-run).
stage "5c/10 vsock-rpc :18048 (cert + firewall + CP auto-trust)"
PT_VSOCK_RPC_TOKEN='${vsockToken}' PT_CP_IP='${cpIp}' PT_CP_PRIVATE_IPS='${cpPrivateIps}'${edgePort === 80 ? '' : ` PT_EDGE_PORT='${edgePort}'`} PT_API_URL="\$API_URL" \\
  HOST_ID="\$HOST_ID" PT_BOOTSTRAP_TOKEN="\$TOKEN" PUBLIC_IP="\$(detect_public_ip)" \\
  PT_INTERNAL_IP="\${PT_HOST_IP:-\${PT_INTERNAL_IP:-}}" \\
  bash infra/scripts/setup-vsock-rpc.sh \\
  || echo "[install] WARN vsock-rpc setup failed — host registers but stays unschedulable until :18048 is wired"
` : '';
  const vsockEnv = vsockEnabled ? `PT_VSOCK_RPC_LISTEN=:18048
PT_VSOCK_RPC_TLS_CERT=/etc/platinum/tls/host-vsock.crt
PT_VSOCK_RPC_TLS_KEY=/etc/platinum/tls/host-vsock.key
PT_VSOCK_RPC_TOKEN=${vsockToken}
` : '';
  // Host↔host migration SSH key (base64 private key) — the whole-fleet rsync
  // identity for cold-migration / drain. The one-command installer is a SEPARATE
  // path from infra/scripts/host-install.sh (which already provisions this from
  // PT_MIGRATE_SSH_KEY_B64), so wire the SAME key through the CP env into THIS
  // heredoc too, else a `curl install.sh|bash` host installs fine but can never be
  // drained — migration rsync dies `Permission denied (publickey)` and the host
  // wedges in 'draining' (2026-07-22). No-op when unset (single-box fleets never
  // migrate). The value is an operator secret; the CP reads it from its own env.
  // TODO(operator): set PT_MIGRATE_SSH_KEY_B64 in /etc/platinum.env on the CP
  // (base64 of the shared cluster migration private key) so one-command hosts get
  // the migration identity. Leave unset to disable (single-host / no drain).
  // Edge proxy (:80) — the CP already holds everything the edge needs: the
  // HMAC secret it signs hints with, and the database the edge resolves
  // sandbox → internal_ip from. PT_EDGE_DATABASE_URL lets the edge ride the
  // transaction pooler while the CP keeps its own connection; it falls back to
  // DATABASE_URL. Both secrets are read AFTER the bootstrap gate above.
  const edgeHmac = process.env.EDGE_HMAC_SECRET ?? '';
  // The hint secret lets the host edge trust the CP gateway's signed route
  // hint and skip its own database lookup. It was not written to
  // edge-proxy.env by this installer (host-install.sh writes it), so a host
  // whose edge could not reach the database answered every preview with
  // 404 no-such-sandbox — the first US node, where the CP's DATABASE_URL was
  // a loopback address the host could not follow.
  const edgeHint = process.env.EDGE_HINT_SECRET ?? '';
  // Who may reach a host's :80 (apps/edge/src/peerGate.ts): this lane's CP
  // addresses, public as a host sees them. Set, a new host starts gated. Unset,
  // its edge serves any peer, and a request sent straight to the host skips the
  // CP's metering and admission. That is how node-7 and the fast host ran until
  // 2026-11-06. deploy-hosts' fleet profile gate refuses such a Production host.
  const edgeTrustedPeers = process.env.EDGE_TRUSTED_PEERS ?? '';
  const edgeDbUrl = process.env.PT_EDGE_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
  const edgeEnabled = !!edgeHmac && !!edgeDbUrl;
  if (!edgeEnabled) {
    // Same failure class as the vsock one: a host that registers with no :80
    // looks healthy on every dashboard and 502s every preview placed on it.
    capabilityLost('host.edge.unwired',
      'EDGE_HMAC_SECRET or DATABASE_URL is missing on the control plane, so the one-command installer '
      + 'ships no edge proxy. Any host installed from this script will register with a dead :80 — every '
      + 'preview URL and exposed port placed on it fails until deploy-hosts.sh rolls it.',
      { edgeHmac: edgeHmac ? 'set' : 'missing', edgeDbUrl: edgeDbUrl ? 'set' : 'missing' });
  }
  const onFailureUrl = process.env.PT_ONFAILURE_URL ?? '';
  const edgeStage = edgeEnabled ? `# ── Edge proxy (:80) — REQUIRED for preview URLs and exposed ports ────────────
# The CP's host-health probe cordons a ready host whose :80 does not answer, and
# until then every preview placed here 502s. This path used to ship NO edge at
# all (prod node-4, 2026-08-03: schedulable with a dead :80 until the next roll).
# Mirrors host-install.sh step 6 and the deploy-hosts.sh roll: Bun baseline,
# lockfile-pinned deps as the unprivileged 'platinum' user, the env the CP
# already holds (EDGE_HMAC_SECRET MUST equal the CP's or every signed hint is
# rejected), then a loopback gate that FAILS THE INSTALL before the host-agent
# unit is ever enabled — a broken edge must never reach 'ready'.
stage "6c/10 edge-proxy (Bun) on :${edgePort}"
id platinum >/dev/null 2>&1 || useradd --system --shell /bin/bash --home /var/platinum --create-home platinum
bash infra/scripts/install-host-bun.sh
install -d -o platinum -g platinum "$INSTALL_DIR/apps/edge/node_modules"
chown -R platinum:platinum "$INSTALL_DIR/apps/edge"
sudo -u platinum /usr/local/bin/bun install --cwd "$INSTALL_DIR/apps/edge" --frozen-lockfile --production
umask 077
cat > /etc/platinum/edge-proxy.env <<EOF
DATABASE_URL=${heredocLiteral(edgeDbUrl)}
EDGE_HMAC_SECRET=${heredocLiteral(edgeHmac)}
${edgeHint ? `EDGE_HINT_SECRET=${heredocLiteral(edgeHint)}\n` : ''}${edgeTrustedPeers ? `EDGE_TRUSTED_PEERS=${heredocLiteral(edgeTrustedPeers)}\nEDGE_PEER_GATE=enforce\n` : ''}EDGE_PORT=${edgePort}
${onFailureUrl ? `PT_ONFAILURE_URL=${heredocLiteral(onFailureUrl)}\n` : ''}EOF
chmod 0600 /etc/platinum/edge-proxy.env
umask 022
# CONTROL_PLANE_URL + ADMIN_TOKEN from host.env — without them the edge cannot
# wake a stopped sandbox. Right now that bearer is the bootstrap token; the
# platinum-edge-env-sync unit re-renders it from the per-host key the agent
# adopts on its first register (post-reboot) and restarts the edge.
bash infra/scripts/render-edge-env.sh /etc/platinum/host.env /etc/platinum/edge-proxy.env
# With the edge's units, the direct listener's (apps/edge/src/directListener.ts), its
# OnFailure alert, its watchdog and the fleet addresses' timer, as host-install.sh
# installs them. Installed only: the listener runs once an operator turns direct
# routing on for this host.
install -m 0644 \\
  infra/systemd/platinum-edge-proxy.service \\
  infra/systemd/platinum-edge-proxy-alert.service \\
  infra/systemd/platinum-edge-env-sync.service \\
  infra/systemd/platinum-edge-watchdog.service \\
  infra/systemd/platinum-edge-watchdog.timer \\
  infra/systemd/platinum-edge-direct.service \\
  infra/systemd/platinum-edge-direct-alert.service \\
  infra/systemd/platinum-edge-direct-watchdog.service \\
  infra/systemd/platinum-edge-direct-watchdog.timer \\
  infra/systemd/platinum-direct-fleet.service \\
  infra/systemd/platinum-direct-fleet.timer \\
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable platinum-edge-proxy platinum-edge-env-sync
systemctl restart platinum-edge-proxy
for _i in \$(seq 1 30); do
  systemctl is-active --quiet platinum-edge-proxy && ss -ltn | grep -qE ':${edgePort}[[:space:]]' && break
  sleep 1
done
if ! systemctl is-active --quiet platinum-edge-proxy || ! ss -ltn | grep -qE ':${edgePort}[[:space:]]'; then
  systemctl status platinum-edge-proxy --no-pager --full || true
  echo "[install] FATAL: edge-proxy is not active and listening on :${edgePort} — refusing to enable the host-agent (a registered host with a dead :${edgePort} 502s every preview)" >&2
  exit 15
fi
echo "[install] edge-proxy active on :${edgePort} (loopback HTTP \$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 http://${edgeAuthority('127.0.0.1', edgePort)}/ || echo 000))"
# Edge watchdog (infra/scripts/edge-watchdog.sh, #3249): restarts an edge that
# stops answering routed requests. Armed only once the edge is up.
systemctl enable --now platinum-edge-watchdog.timer \\
  || echo "[install] WARN platinum-edge-watchdog.timer not enabled: a hung edge on this host will not be restarted"
# The direct listener's watchdog idles while the listener is off. The fleet addresses'
# timer is WantedBy= the listener, so enabling it only links it there: it runs where
# the listener runs. Neither enables the listener.
systemctl enable --now platinum-edge-direct-watchdog.timer \\
  || echo "[install] WARN platinum-edge-direct-watchdog.timer not enabled: a hung or failed direct listener on this host will not be restarted"
systemctl enable platinum-direct-fleet.timer \\
  || echo "[install] WARN platinum-direct-fleet.timer not linked under the direct listener"

` : '';
  const deployKeyStage = hostDeployKeyStage(process.env.PT_HOST_DEPLOY_PUBKEY);
  const migrateKeyB64 = process.env.PT_MIGRATE_SSH_KEY_B64 ?? '';
  const migrateStage = migrateKeyB64 ? `# ── Host↔host migration SSH key (cold-migration / drain over rsync) ───────────
# ONE shared cluster keypair is the whole-fleet migration identity. The private
# half (below, base64) is root's OUTBOUND rsync id; its public half goes in root
# authorized_keys behind a CONFINED forced command (apply-migrate-rsync-guard.sh,
# the one source of truth) that permits ONLY the \`rsync --version\` probe and a
# receiver-side \`rsync --server … . <dir under the data root>\`. restrict blocks
# pty/forwarding; the guard stops the old "first token is rsync → exec it"
# behaviour from accepting \`rsync --server … . /etc\` (arbitrary root read/write
# on a peer over the shared key). Mirrors infra/scripts/host-install.sh's block.
stage "6b/10 host↔host migration SSH key (root rsync identity + confined rsync-only authorized_keys)"
install -d -m 0700 -o root -g root /root/.ssh
MIG_KEY=\$(printf %s '${migrateKeyB64}' | base64 -d 2>/dev/null || true)
if [ -n "\$MIG_KEY" ]; then
  umask 077
  printf '%s\\n' "\$MIG_KEY" > /root/.ssh/id_ed25519
  chmod 0600 /root/.ssh/id_ed25519; chown root:root /root/.ssh/id_ed25519
  MIG_PUB=\$(ssh-keygen -y -f /root/.ssh/id_ed25519 2>/dev/null | awk '{print \$1" "\$2}')
  if [ -n "\$MIG_PUB" ]; then
    bash "$INSTALL_DIR/infra/scripts/apply-migrate-rsync-guard.sh" "\$MIG_PUB" \\
      && echo "[install] migration key installed (id_ed25519 + confined rsync-only authorized_keys entry)" \\
      || echo "[install] WARN migration key written but the rsync guard failed to install — inbound migration rsync may be refused"
  else
    echo "[install] WARN could not derive public key from migration key — inbound migration rsync will fail"
  fi
  umask 022
fi

` : '';
  const installerSourceVersionB64 = Buffer.from(SOURCE_VERSION, 'utf8').toString('base64');
  // The region the bootstrap token was minted for: the installer's fallback
  // when the operator passes none (installRegion.ts).
  const tokenRegion = await bootstrapTokenRegion(readBootstrapToken(c));
  // The closing line of the installer: the console when this install has one
  // (PT_PUBLIC_APP_ORIGIN), otherwise the admin hosts API. Validated because it
  // is written into a shell echo.
  const appOrigin = configuredPublicAppOrigin()?.trim().replace(/\/+$/, '');
  const watchTarget = appOrigin && /^https?:\/\/[A-Za-z0-9.:\[\]-]+$/.test(appOrigin)
    ? `${appOrigin}/admin`
    : `curl -H 'Authorization: Bearer <ADMIN_TOKEN>' $API_URL/v1/admin/hosts`;
  const body = `#!/usr/bin/env bash
# Platinum host installer. Idempotent. Tested on Ubuntu 24.04 + 26.04 bare metal.
# Usage:  curl -fsSL -H "Authorization: Bearer <BOOTSTRAP_TOKEN>" ${apiUrl}/install.sh \\
#           | sudo bash -s -- <BOOTSTRAP_TOKEN> [API_URL] [REGION] [ZONE] [HOST_IP] [--gpu]
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }
# Keep a copy of everything this script prints: it ends in a reboot, which takes
# the terminal (and any stage output an operator did not save) with it.
# Root-only: a failing stage can print a token or key it was handed.
PT_INSTALL_LOG="\${PT_INSTALL_LOG:-/var/log/platinum-install.log}"
( umask 077; : >> "\$PT_INSTALL_LOG" )
exec > >(tee -a "\$PT_INSTALL_LOG") 2>&1
echo "[install] \$(date -u +%Y-%m-%dT%H:%M:%SZ) start — full log: \$PT_INSTALL_LOG"

# --gpu (anywhere in the args, or PT_GPU_PREP=1): also bind this host's GPUs to
# vfio-pci for the reboot below (infra/scripts/prep-gpu-vfio.sh). Taken out of the
# args first, so the positional ones keep their places.
PT_GPU_PREP="\${PT_GPU_PREP:-0}"
PT_ARGS=()
for PT_ARG in "\$@"; do
  if [ "\$PT_ARG" = --gpu ]; then PT_GPU_PREP=1; else PT_ARGS+=("\$PT_ARG"); fi
done
set -- \${PT_ARGS[@]+"\${PT_ARGS[@]}"}

TOKEN="\${1:?bootstrap token required — mint one from /v1/admin/hosts/bootstrap-tokens}"
API_URL="\${2:-${apiUrl}}"
EXPECTED_SOURCE_VERSION="\$(printf %s '${installerSourceVersionB64}' | base64 -d)"
# Region/zone via positional args — sudo strips env vars by default, so
# \`PT_REGION=foo sudo bash ...\` silently drops the region. Passing
# them after API_URL is sudo-safe. Env vars still work if set INSIDE the
# remote shell (e.g. sudo with env_keep configured). With neither, the region
# the bootstrap token was minted for; with none at all, the install refuses.
${installRegionBlock(tokenRegion)}
INSTALL_DIR="\${PT_INSTALL_DIR:-/opt/platinum}"
# HOST_IP (5th arg, or PT_HOST_IP): the address the CP reaches THIS host on, when
# auto-detect (the public egress IP from ipify) is wrong — e.g. hosts enrolled
# over a tailnet or private network. Used instead of auto-detect for
# registration, the :18048 cert SAN, and host.env (PUBLIC_IP + PT_INTERNAL_IP,
# which the CP prefers for :18048). Unset = auto-detect (below).
PT_HOST_IP="\${5:-\${PT_HOST_IP:-}}"
if [ -n "\$PT_HOST_IP" ] && ! [[ "\$PT_HOST_IP" =~ ^[0-9]{1,3}(\\.[0-9]{1,3}){3}\$ ]]; then
  echo "[install] HOST_IP / PT_HOST_IP must be an IPv4 address (got: \$PT_HOST_IP)"; exit 4
fi
# A CP on a private address can only be let through this host's firewall from that
# address, so it reaches the host on the private network too: use the address this
# host has on the route to it. The public egress IP would register a host that is
# ready and never gets a sandbox.
PT_HOST_IP_FROM="explicit; public-IP auto-detect off"
is_private_ipv4() {
  [[ "\$1" =~ ^(10|192\\.168|172\\.(1[6-9]|2[0-9]|3[01])|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\\. ]]
}
if [ -z "\$PT_HOST_IP" ] && [ -z "\${PT_INTERNAL_IP:-}" ] && is_private_ipv4 '${vsockEnabled ? cpIp : ''}'; then
  PT_ROUTE_IP="\$(ip -4 -o route get '${vsockEnabled ? cpIp : ''}' 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p')"
  if is_private_ipv4 "\$PT_ROUTE_IP"; then
    PT_HOST_IP="\$PT_ROUTE_IP"
    PT_HOST_IP_FROM="this host's address on the control plane's private network; a fifth argument overrides it"
  fi
fi

echo "[install] Platinum host installer"
echo "[install]   API_URL  = $API_URL"
echo "[install]   target   = $INSTALL_DIR"
[ -z "\$PT_HOST_IP" ] || echo "[install]   host IP  = \$PT_HOST_IP (\$PT_HOST_IP_FROM)"
[ "\$PT_GPU_PREP" != 1 ] || echo "[install]   GPU prep = on (GPUs bound to vfio-pci at the reboot)"

# Pre-flight
${controlPlaneFilesBlock}
[ -e /dev/kvm ] || { echo "[install] /dev/kvm not present — enable virtualisation in BIOS"; exit 2; }
command -v apt-get >/dev/null || { echo "[install] needs apt (Ubuntu/Debian)"; exit 3; }

# ── Immediate announce ───────────────────────────────────────────────────
# Phone home to the CP BEFORE doing any heavy install work so the operator
# sees the host appear in the dashboard the moment they paste curl|bash.
# Without this the host is invisible for ~5-8 min while apt + GRUB + kernel
# headers churn — and operators (rightly) think nothing's happening.
#
# announce() is idempotent: re-calling with a new stage just refreshes
# metadata.installStage so the dashboard shows progress. The bootstrap
# token isn't consumed here; that happens later when host-agent registers
# post-reboot. Designed to never block the install — connect/operation
# both 5 s, and we tolerate failure (|| true) since the post-reboot
# register will eventually create the row anyway.
detect_hostname() { hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || echo unknown; }
detect_public_ip() {
  if [ -n "\$PT_HOST_IP" ]; then echo "\$PT_HOST_IP"; return 0; fi
  curl -fsSL --max-time 5 https://api.ipify.org 2>/dev/null \\
    || curl -fsSL --max-time 5 https://ifconfig.me 2>/dev/null \\
    || echo ""
}
detect_cpu_total()  { nproc 2>/dev/null || echo 1; }
detect_ram_total_mb() { awk '/MemTotal:/{print int(\$2/1024)}' /proc/meminfo 2>/dev/null || echo 0; }
detect_disk_total_gb() {
  df -BG --output=size / 2>/dev/null | tail -1 | tr -d 'G '  || echo 0
}

# Pre-allocate the host id so the same row gets updated on every
# announce + on the post-reboot register. Lives under /etc/platinum/
# alongside install-version + host.env (host-agent loadHostID also reads
# from /var/lib/platinum/host-id by default; we point HOST_ID_FILE there
# via /etc/platinum/host.env later).
#
# ID format: host_<26 base32 chars from urandom>. Pure shell — don't bet
# the install on python3 being present (it is on stock Ubuntu, but the
# whole install pipeline shouldn't depend on it). Crockford base32
# alphabet (no I/L/O/U) for case-safe parsing later.
mkdir -p /etc/platinum
HOST_ID_FILE=/etc/platinum/host-id
if [ ! -s "\$HOST_ID_FILE" ]; then
  # \`tr ... | head -c 26\` triggers SIGPIPE on tr (head closes after 26 bytes),
  # which with \`set -o pipefail\` makes the whole pipeline fail → set -e then
  # kills the script. Disable pipefail inside the subshell so SIGPIPE is
  # harmless. /dev/urandom is bottomless so 64 bytes of input gives plenty
  # of room for tr to filter down to 26 base32 chars.
  RAND=\$( set +o pipefail; LC_ALL=C tr -dc '0123456789ABCDEFGHJKMNPQRSTVWXYZ' < /dev/urandom | head -c 26 )
  printf 'host_%s\\n' "\$RAND" > "\$HOST_ID_FILE"
fi
HOST_ID=\$(cat "\$HOST_ID_FILE")

# internalIp only when HOST_IP was given: an empty one would be stored as '' on
# the first insert, and the CP's :18048 probe treats a non-NULL internal_ip as
# the address to dial.
HOST_IP_JSON=""
if [ -n "\$PT_HOST_IP" ]; then HOST_IP_JSON='"internalIp":"'"\$PT_HOST_IP"'",'; fi
announce() {
  local stage="\${1:-starting}"
  curl -fsS --max-time 5 -o /dev/null \\
    -H "Authorization: Bearer \$TOKEN" -H "Content-Type: application/json" \\
    -X POST "\$API_URL/internal/hosts/register" \\
    -d "\$(cat <<JSON
{
  "id":"\$HOST_ID",
  "phase":"installing",
  "installStage":"\$stage",
  "region":"\$PT_REGION",
  "zone":"\$PT_ZONE",
  "publicIp":"\$(detect_public_ip)",\$HOST_IP_JSON
  "cpuTotal":\$(detect_cpu_total),
  "ramTotalMb":\$(detect_ram_total_mb),
  "diskTotalGb":\$(detect_disk_total_gb),
  "agentVersion":"installing",
  "metadata":{"hostname":"\$(detect_hostname)"}
}
JSON
)" || true
}

# Background pinger: refreshes installStage + last_heartbeat every 20s so
# the reconciler doesn't mark the host as 'lost' during a long install
# (5-8 min on a fresh Ubuntu 26.04 with apt + kernel-headers download).
# Killed on EXIT (any path out of the script).
PT_INSTALL_STAGE_FILE=/run/platinum-install-stage
echo "init" > "\$PT_INSTALL_STAGE_FILE"
announce "0/10 announcing"
echo "[install] announced as \$HOST_ID — visible in dashboard now"
(
  while true; do
    sleep 20
    STAGE=\$(cat "\$PT_INSTALL_STAGE_FILE" 2>/dev/null || echo "?")
    announce "\$STAGE"
  done
) &
ANNOUNCE_PID=\$!
trap 'kill \$ANNOUNCE_PID 2>/dev/null || true' EXIT

stage()  { echo "\$1" > "\$PT_INSTALL_STAGE_FILE"; echo "[install] stage \$1"; }

# /boot space preflight — BEFORE the first apt-get. A full /boot makes that
# apt-get finish a pending initramfs configure, mkinitramfs hits ENOSPC, and the
# installer dies here on a bare dpkg error (test rig, 2026-10-14: 469 MB /boot,
# four kernels). The script removes only kernels that are neither running, nor
# the GRUB default, nor the fleet pin, logs every package, runs
# "dpkg --configure -a", and otherwise stops with an actionable message. On a
# healthy /boot it changes nothing. Same file as infra/scripts/boot-space-preflight.sh
# (inlined: the bundle isn't downloaded yet); 01-bootstrap.sh re-runs it.
stage "0b/10 /boot space preflight"
${BOOT_SPACE_PREFLIGHT_SH ? `PT_BOOT_PREFLIGHT_SH=\$(mktemp)
cat > "\$PT_BOOT_PREFLIGHT_SH" <<'PT_BOOT_PREFLIGHT_EOF'
${BOOT_SPACE_PREFLIGHT_SH}PT_BOOT_PREFLIGHT_EOF
bash "\$PT_BOOT_PREFLIGHT_SH" </dev/null
rm -f "\$PT_BOOT_PREFLIGHT_SH"
` : `echo "[install] WARN this control plane has no infra/scripts/boot-space-preflight.sh — skipping the /boot preflight"
`}
# Pre-built host bundle: binaries + infra scripts only. No source code, no
# Go toolchain needed on this host. Authenticated by the bootstrap token in an
# Authorization header — NOT ?token=, which Cloudflare/Caddy access logs retain
# and which stays usable for the rest of the install (it is spent by /register
# post-reboot, not by this download). The endpoint still accepts ?token= for
# cloud-init callers that cannot set headers.
stage "1/10 apt + bundle download"
apt-get update -qq
apt-get install -y -q curl tar gzip
mkdir -p "$INSTALL_DIR"
echo "[install] fetching host bundle from $API_URL/install/source.tar.gz"
BUNDLE_READY=0
for BUNDLE_ATTEMPT in 1 2 3 4 5 6 7 8 9 10 11 12; do
  BUNDLE_FILE=\$(mktemp)
  BUNDLE_HEADERS=\$(mktemp)
  BUNDLE_AGENT=\$(mktemp)
  if curl --fail --show-error --silent --location \\
      --connect-timeout 10 --max-time 300 \\
      -D "$BUNDLE_HEADERS" -o "$BUNDLE_FILE" \\
      -H "Authorization: Bearer $TOKEN" \\
      -H "X-Platinum-Expected-Version: $EXPECTED_SOURCE_VERSION" \\
      "$API_URL/install/source.tar.gz"; then
    RESPONSE_VERSION=\$(awk 'BEGIN { IGNORECASE=1 } /^x-platinum-version:/ { sub(/\r$/, ""); sub(/^[^:]*:[[:space:]]*/, ""); v=$0 } END { print v }' "$BUNDLE_HEADERS")
    ARCHIVE_VERSION=\$(tar -xOf "$BUNDLE_FILE" ./VERSION 2>/dev/null | sed -n '1p' || true)
    tar -xOf "$BUNDLE_FILE" ./bin/host-agent > "$BUNDLE_AGENT" 2>/dev/null || true
    AGENT_VERSION=\$(LC_ALL=C grep -aoE 'git:[0-9a-f]{12}(-dirty)?' "$BUNDLE_AGENT" 2>/dev/null | sort -u || true)
    if [ -s "$BUNDLE_AGENT" ] \\
        && [ "$RESPONSE_VERSION" = "$EXPECTED_SOURCE_VERSION" ] \\
        && [ "$ARCHIVE_VERSION" = "$EXPECTED_SOURCE_VERSION" ] \\
        && [ "$AGENT_VERSION" = "$EXPECTED_SOURCE_VERSION" ]; then
      BUNDLE_READY=1
    fi
  fi
  rm -f "$BUNDLE_HEADERS" "$BUNDLE_AGENT"
  [ "$BUNDLE_READY" = 1 ] && break
  rm -f "$BUNDLE_FILE"
  echo "[install] bundle attempt $BUNDLE_ATTEMPT did not match $EXPECTED_SOURCE_VERSION; retrying another control-plane listener"
  sleep 2
done
if [ "$BUNDLE_READY" != 1 ]; then
  echo "[install] FATAL: no control-plane listener served one exact $EXPECTED_SOURCE_VERSION host artifact" >&2
  exit 1
fi
# A GPU host runs each VM's hypervisor in a uid range of its own (stage 6), and the
# agent kills what else runs in it. The check runs from a temporary directory, before
# $INSTALL_DIR is replaced, so a refused re-install leaves the host as it was.
if [ "\$PT_GPU_PREP" = 1 ]; then
  stage "1b/10 hypervisor uid range"
  gpu_uid_range() {  # \$1=where the bundle's infra/ is
    sh "\$1/infra/scripts/ensure-ch-uid-range.sh" --exclusive && return
    echo "[install] FATAL: --gpu needs the uid range above to itself. Free it (or install without --gpu) and run this again; host.env and the GPU drivers were not touched." >&2
    return 1
  }
  PT_CHECK_DIR=\$(mktemp -d)
  if ! { tar xzf "$BUNDLE_FILE" -C "$PT_CHECK_DIR" ./infra/scripts/ensure-ch-uid-range.sh && gpu_uid_range "$PT_CHECK_DIR"; }; then
    rm -rf "$PT_CHECK_DIR" "$BUNDLE_FILE"
    exit 1
  fi
  rm -rf "$PT_CHECK_DIR"
fi
# Replace, don't overlay: files a previous install left behind (a script or unit
# since removed, a bin/vmlinux this bundle no longer ships) would otherwise be
# picked up by the steps below. Only the paths the bundle ships; host.env, data
# and edge node_modules live elsewhere or are kept.
case "$INSTALL_DIR" in /|"") echo "[install] FATAL: refusing to install into '$INSTALL_DIR'" >&2; exit 1 ;; esac
rm -rf "$INSTALL_DIR/bin" "$INSTALL_DIR/infra" "$INSTALL_DIR/VERSION" "$INSTALL_DIR/apps/edge/src" \\
  "$INSTALL_DIR/apps/edge/package.json" "$INSTALL_DIR/apps/edge/bun.lock" "$INSTALL_DIR/apps/edge/tsconfig.json"
tar xzf "$BUNDLE_FILE" -C "$INSTALL_DIR"
rm -f "$BUNDLE_FILE"
echo "[install] extracted bundle to $INSTALL_DIR (\$(du -sh $INSTALL_DIR | cut -f1))"

# Record installed version (from ./VERSION shipped inside the tarball) so
# operators + the topology dashboard can detect drift between hosts.
mkdir -p /etc/platinum
cp "$INSTALL_DIR/VERSION" /etc/platinum/install-version
echo "[install] version: \$(sed -n '1p' /etc/platinum/install-version)"

# pt-volfs, outside the XFS mount: the agent probes it at startup and a host without it reports no
# volume support, so the CP never places a sandbox with a volume here.
if [ -s "$INSTALL_DIR/bin/pt-volfs" ]; then
  install -m 0755 "$INSTALL_DIR/bin/pt-volfs" /usr/local/bin/pt-volfs
  echo "[install] pt-volfs installed at /usr/local/bin/pt-volfs"
else
  echo "[install] WARNING: bundle has no pt-volfs; this host will not take sandboxes with volumes"
fi
# pt-sharedfs: the Drive client. Renamed into place, never written over: on a
# re-install the running agent hashes this file to move its clients to a new one.
if [ -s "$INSTALL_DIR/bin/pt-sharedfs" ]; then
  install -m 0755 "$INSTALL_DIR/bin/pt-sharedfs" /usr/local/bin/.pt-sharedfs.new
  mv -f /usr/local/bin/.pt-sharedfs.new /usr/local/bin/pt-sharedfs
  echo "[install] pt-sharedfs installed at /usr/local/bin/pt-sharedfs"
else
  echo "[install] WARNING: bundle has no pt-sharedfs; this host will not serve Drives"
fi

cd "$INSTALL_DIR"

# Phase 1: base packages, XFS, KSM, sysctls, GRUB hardening.
# PT_HOST_ROLE=sandbox skips Postgres + Bun installation — this script
# only ever runs on sandbox hosts; the CP is provisioned separately and
# would set PT_HOST_ROLE=cp (or unset, which defaults to "all").
stage "2/10 bootstrap (apt + sysctls + XFS + GRUB)"
PT_HOST_ROLE=sandbox bash infra/01-bootstrap.sh
# GPU hosts: bind the GPUs to vfio-pci at the reboot this install ends with.
# Fails the install on a host with no GPU rather than enroll it without one.
if [ "\$PT_GPU_PREP" = 1 ]; then
  gpu_uid_range "$INSTALL_DIR" # again: bootstrap took minutes, and what follows relies on it
  stage "2b/10 GPU passthrough prep (vfio-pci)"
  bash infra/scripts/prep-gpu-vfio.sh
fi

# invm-agent MUST land AFTER 01-bootstrap.sh because that's the script that
# creates /var/platinum/data.xfs + mounts it over /var/platinum/data. If we drop the
# binary into /var/platinum/data/builds/ BEFORE the mount, the file lands on the
# parent filesystem; the subsequent XFS mount shadows it; host-agent's
# self-test on the first boot fails with "invm-agent missing at
# /var/platinum/data/builds/invm-agent" and the host stays in 'verifying'
# forever. Burned a full e2e install verification on this exact ordering.
mkdir -p /var/platinum/data/builds
install -m 0755 "$INSTALL_DIR/bin/invm-agent" /var/platinum/data/builds/invm-agent
echo "[install] invm-agent installed at /var/platinum/data/builds/invm-agent (inside XFS mount)"
# pt-ka: baked into templates built on this host; without it a restored guest
# falls back to a slower in-guest keepalive. Same XFS-mount ordering as above.
if [ -s "$INSTALL_DIR/bin/pt-ka" ]; then
  install -m 0755 "$INSTALL_DIR/bin/pt-ka" /var/platinum/data/builds/pt-ka
  echo "[install] pt-ka installed at /var/platinum/data/builds/pt-ka"
fi
# Phase 2: bridge + NAT + persistent systemd unit
stage "3/10 network (bridge + NAT)"
bash infra/03-network.sh
# Phase 3: Cloud Hypervisor + virtiofsd
stage "4/10 cloud-hypervisor + virtiofsd"
bash infra/ch/install.sh
# Phase 3b: guest kernel. Without /var/platinum/data/templates/_kernel/vmlinux on
# disk, the first sandbox spawn fails-start with "template kernel missing".
# Prefer the vmlinux shipped INSIDE the bundle (we baked the same 6.8.0-88
# Ubuntu kernel every fleet host runs, so module-version matches across
# all hosts). A control plane without dist/vmlinux names the fleet's kernel
# instead (FLEET_GUEST_KVER: what most of its ready hosts report), and this
# host stages that version or the install stops. FLEET_HOSTS counts the hosts it
# knows (ready; -1: unreadable). Never this host's own kernel,
# except on the first host of a new deployment: a guest kernel off the fleet's
# leaves the host ready and refused every template by the guest-kernel gate.
# Bundle path is the canonical one.
FLEET_GUEST_KVER='${fleetKernel.kver ?? ''}'
FLEET_HOSTS=${fleetKernel.knownHosts}
stage "4b/10 guest kernel (vmlinux)"
mkdir -p /var/platinum/data/templates/_kernel
if [ -s "$INSTALL_DIR/bin/vmlinux" ]; then
  # The control plane's vmlinux IS the fleet guest kernel. get-vmlinux.sh does
  # the swap (PT_GUEST_KERNEL_FILE + the PINNED kver), not this installer: it is
  # the one place that refuses to replace a guest kernel while VMs run or the
  # host-agent can start one (override PT_GUEST_KERNEL_RESTAGE=1), keeps the old
  # file as vmlinux.stale-<kver>-<time>, and renames the new one in atomically.
  # Pinned, it can never swap in this host's own kernel instead. Not fatal here:
  # the host-agent self-test is the gate that keeps a host without a complete
  # module set out of 'ready'.
  . "$INSTALL_DIR/infra/scripts/kernel-lib.sh"
  FLEET_KVER=\$(pt_guest_kver "$INSTALL_DIR/bin/vmlinux" || true)
  K=/var/platinum/data/templates/_kernel
  if [ -n "$FLEET_KVER" ]; then
    # Its module bundle, where get-vmlinux.sh restores from. Only the bundle for
    # FLEET_KVER, and only if it is a module tree. A host's own differing bundle
    # of that name is kept aside, never overwritten in place.
    MB="$INSTALL_DIR/bin/modules-$FLEET_KVER.tar.zst"
    # grep -c, not -q: -q exits on the first match, tar dies of SIGPIPE (141) and
    # pipefail turns a real module tree into a false negative.
    if [ -s "$MB" ] && tar -tf "$MB" 2>/dev/null | grep -Ec '(^|/)modules\\.dep$' >/dev/null; then
      if [ -f "$K/modules-$FLEET_KVER.tar.zst" ] && ! cmp -s "$MB" "$K/modules-$FLEET_KVER.tar.zst"; then
        mv "$K/modules-$FLEET_KVER.tar.zst" "$K/modules-$FLEET_KVER.tar.zst.prev-\$(date -u +%Y%m%dT%H%M%SZ)"
        echo "[install] kept this host's previous modules-$FLEET_KVER.tar.zst aside (.prev-<time>)"
      fi
      [ -f "$K/modules-$FLEET_KVER.tar.zst" ] || install -m 0644 "$MB" "$K/modules-$FLEET_KVER.tar.zst"
    elif [ -e "$MB" ]; then
      echo "[install] WARNING: bundled modules-$FLEET_KVER.tar.zst is not a module tree (no modules.dep) — ignored"
    fi
    echo "[install] fleet guest kernel from bundle: $FLEET_KVER (\$(file -b "$INSTALL_DIR/bin/vmlinux" | head -c 80))"
    PT_GUEST_KVER="$FLEET_KVER" PT_GUEST_KERNEL_FILE="$INSTALL_DIR/bin/vmlinux" \\
      bash infra/scripts/get-vmlinux.sh "$K/vmlinux" \\
      || echo "[install] WARNING: could not stage the fleet guest kernel $FLEET_KVER with its modules (VMs running / host-agent active — drain, then re-run with PT_GUEST_KERNEL_RESTAGE=1 — or ship dist/modules-$FLEET_KVER.tar.zst on the control plane); the host-agent self-test will hold this host in 'verifying'"
  else
    echo "[install] WARNING: cannot read the bundled vmlinux's kernel version — not staging it; the host-agent self-test will report the guest kernel"
  fi
else
  # This control plane has no dist/vmlinux (infra/deploy-bundle.sh ships one), so
  # the bundle carries none. Stage the FLEET's guest kernel, never this host's own:
  # a guest kernel off the fleet's makes the scheduler's guest-kernel gate refuse
  # this host every template (node-7, 2026-11-04: staged 6.8.0-146, ready and never
  # placed on; prod 2026-12-09: this branch staged the pinned HOST kernel 6.8.0-151
  # on a fleet that runs 6.8.0-88). get-vmlinux.sh sources the pinned version from
  # /boot or the Ubuntu archive and fails when it can do neither.
  K=/var/platinum/data/templates/_kernel
  if [ -n "\${FLEET_GUEST_KVER:-}" ]; then
    FLEET_KVER="\$FLEET_GUEST_KVER"
    echo "[install] vmlinux missing from bundle: staging the fleet guest kernel \$FLEET_KVER (what this control plane's hosts and templates run)"
    PT_GUEST_KVER="\$FLEET_KVER" bash infra/scripts/get-vmlinux.sh "\$K/vmlinux" || {
      echo "[install] FATAL: could not stage the fleet guest kernel \$FLEET_KVER, and this control plane ships no dist/vmlinux. get-vmlinux.sh says why above: the kernel or its modules are not in /boot or the Ubuntu archive (put the fleet's vmlinux and modules-\$FLEET_KVER.tar.zst in the control plane's dist/, infra/deploy-bundle.sh), or VMs or the host-agent are running on a re-run (drain the host, then re-run with PT_GUEST_KERNEL_RESTAGE=1). This host's own kernel is not staged instead: the guest-kernel gate would refuse it every template." >&2
      exit 16
    }
  elif [ "\${FLEET_HOSTS:-}" = 0 ]; then
    # The first host of a new deployment: no host and no template names a kernel, so
    # the one this host stages becomes the fleet's. Its PINNED kernel (pin-host-kernel.sh
    # set GRUB_DEFAULT), not uname -r: this install still runs the image's newer kernel
    # until the reboot below.
    PINNED_KVER=\$(sed -n 's/^GRUB_DEFAULT=".*with Linux \\(.*\\)"\$/\\1/p' /etc/default/grub 2>/dev/null || true)
    echo "[install] vmlinux missing from bundle and no host or template yet (the first host of this deployment): staging this host's kernel \${PINNED_KVER:-\$(uname -r)} as the fleet guest kernel"
    if [ -n "\$PINNED_KVER" ] && [ -e "/boot/vmlinuz-\$PINNED_KVER" ]; then
      PT_GUEST_KVER="\$PINNED_KVER" bash infra/scripts/get-vmlinux.sh "\$K/vmlinux"
    else
      bash infra/scripts/get-vmlinux.sh "\$K/vmlinux"
    fi
    # What was staged, for host.env's PT_GUEST_KVER (the agent names it in every
    # guest-kernel remediation; empty, get-vmlinux.sh would re-stage unpinned).
    . "\$INSTALL_DIR/infra/scripts/kernel-lib.sh"
    FLEET_KVER=\$(pt_guest_kver "\$K/vmlinux" || true)
  else
    echo "[install] FATAL: this control plane ships no dist/vmlinux and cannot name its fleet's guest kernel (\${FLEET_HOSTS:-unknown} hosts, -1 meaning its hosts or templates could not be read; none reports a kernel, no template records one, and placement.unreported_guest_kernel is unset). Put the fleet's vmlinux and its modules-<kver>.tar.zst in the control plane's dist/ (infra/deploy-bundle.sh), or set placement.unreported_guest_kernel, and re-run. This host's own kernel is not staged instead: the guest-kernel gate would refuse it every template." >&2
    exit 16
  fi
fi
# Phase 4: hardening verify in LENIENT mode (GRUB cmdline takes effect only
# after the reboot at the end of this script). The post-reboot service
# will rerun in strict mode and refuse to start host-agent if hardening
# didn't take. Skip the CP-only Postgres check on sandbox hosts.
# Explicit \`bash\` invocations sidestep the requirement that each
# infra/*.sh shipped in the tarball have its +x bit preserved — files
# routinely lose it via git/rsync/tar permission quirks.
stage "5/10 hardening verify (lenient)"
PT_VERIFY_LENIENT=1 PT_VERIFY_ROLE=sandbox bash infra/02-verify.sh || true
# GPU hosts: the image the host-agent clears GPU memory with between tenants. On
# this host, because it holds NVIDIA's driver, and after the guest kernel, which
# the driver must match. The agent offers no GPU without it, so no image, no host.
if [ "\$PT_GPU_PREP" = 1 ]; then
  stage "5b/10 GPU memory scrub image (takes some minutes)"
  bash infra/gpu-scrub/build-image.sh
fi
# After that image, which this agent alone runs: on a host that is installed again
# the unit restarts whatever is here (Restart=always), and one that could not have
# the image keeps the agent it had.
install -m 0755 "$INSTALL_DIR/bin/host-agent" /usr/local/bin/host-agent
echo "[install] host-agent installed at /usr/local/bin/host-agent"

${vsockStage}# Per-host env. The bootstrap token doubles as the long-lived ADMIN_TOKEN
# the host-agent uses to call the CP — rotate it via /v1/admin/hosts later
# if you want stricter separation. Path matches what platinum-host-agent.service
# reads from (EnvironmentFile=-/etc/platinum/host.env). HOST_ID points at
# the pre-allocated id from the announce step so the post-reboot register
# updates the same row (state='installing' → state='verifying') instead
# of creating a duplicate.
stage "6/10 writing /etc/platinum/host.env"
mkdir -p /etc/platinum
chmod 0750 /etc/platinum
umask 077
cat > /etc/platinum/host.env <<EOF
CONTROL_PLANE_URL=$API_URL
ADMIN_TOKEN=$TOKEN
HOST_ID=$HOST_ID
HOST_ID_FILE=/etc/platinum/host-id
# Region/zone. The host-agent REFUSES TO START without both (it will not guess:
# they set hosts.region/zone and the snapshot-compat family, and a wrong value
# silently mis-places workloads). The installer parses them off the positional
# args above into PT_REGION/PT_ZONE; this is where they have to land. Omitting
# them is not a soft default — it is a boot loop that never registers, and the
# host is invisible to the operator because the failure happens post-reboot.
REGION=$PT_REGION
ZONE=$PT_ZONE
# Anti-spoof ENFORCE from the first boot. secretsCapability() is an AND of the
# credential path and antispoofEnforcing(); l2Mode() parses an UNSET value as
# 'audit', so a host installed without this line advertised no org-secret
# datapath and every /secrets/lease on it answered 503 — prod node-5/6,
# 2026-09-16, promoted by hand with promote-host-secret-carrier.sh. A fresh host
# has no guests to grandfather, which is exactly why host-install.sh writes it
# and why the audit default is wrong here (see OPS.md 6b).
PT_L2_ISOLATION=enforce
# The fleet guest kernel this host was installed with (dist/vmlinux's version,
# stage 4b). The host-agent names it in every guest-kernel remediation, so an
# operator re-stages the FLEET kernel — unpinned, get-vmlinux.sh would stage
# this host's own kernel instead. Without a bundled vmlinux: the fleet kernel the
# control plane named, or the first host's own pinned kernel.
PT_GUEST_KVER=\${FLEET_KVER:-}
${[
  // S3 credentials propagated FROM THE CP at install-time. Without these
  // the host-agent's cas materializer is off and the host can't fetch
  // chunked templates from S3 — i.e. cannot host ANY sandbox built on a
  // different host. Verified bug on the first waw-3 install: scheduler
  // placed warm-pool sandboxes on the new host, every one failed-start
  // with "template kernel missing on this host" because there was no
  // way to pull the rootfs across regions.
  // Copied with its scheme: the host agent accepts host[:port] or
  // http(s)://host[:port] (internal/s3 splitEndpoint), and an explicit scheme
  // decides TLS there. Stripping it turned an http:// store (a bundled
  // S3-compatible service on a private network) into an https:// one the host
  // could never reach. A bare host is unchanged.
  ['PT_S3_ENDPOINT',   process.env.PT_S3_ENDPOINT?.trim().replace(/\/+$/, '')],
  ['PT_S3_REGION',     process.env.PT_S3_REGION],
  ['PT_S3_BUCKET',     process.env.PT_S3_BUCKET],
  ['PT_S3_ACCESS_KEY', process.env.PT_S3_ACCESS_KEY],
  ['PT_S3_SECRET_KEY', process.env.PT_S3_SECRET_KEY],
  ['PT_S3_PREFIX',     process.env.PT_S3_PREFIX],
  // Where this host's Drive clients reach the metadata service (host:7600, a
  // comma list). Unset, the host reports no Drive support and gets none.
  ['PT_SHAREDFS_METAD', process.env.PT_SHAREDFS_METAD?.trim()],
  // Observability, forwarded from the CP so a whole fleet inherits one config
  // (host-install.sh does the same). Without PT_SENTRY_ENV every prod host
  // reported errors as env=dev until 2026-09-16, because only the manual
  // installer wrote it and a roll never re-renders host.env.
  ['PT_SENTRY_DSN',           process.env.PT_SENTRY_DSN],
  ['PT_SENTRY_ENV',           process.env.PT_SENTRY_ENV],
  ['PT_ONFAILURE_URL',        process.env.PT_ONFAILURE_URL],
  ['PT_HEARTBEAT_URL',        process.env.PT_HEARTBEAT_URL],
  ['PT_HEARTBEAT_INTERVAL_S', process.env.PT_HEARTBEAT_INTERVAL_S],
].filter(([_, v]) => v).map(([k, v]) => `${k}=${heredocLiteral(String(v))}`).join('\n')}
${vsockEnv}EOF
# Explicit HOST_IP: pin it so the post-reboot host-agent registers with it instead
# of auto-detecting (PUBLIC_IP), and the CP dials :18048 on it (PT_INTERNAL_IP).
if [ -n "\$PT_HOST_IP" ]; then
  printf 'PUBLIC_IP=%s\\nPT_INTERNAL_IP=%s\\n' "\$PT_HOST_IP" "\$PT_HOST_IP" >> /etc/platinum/host.env
# An operator-exported PT_INTERNAL_IP (a private network next to the public IP)
# is already in the :18048 cert SAN; without it here the host registers with no
# internal_ip and the CP rejects that cert (node-7, 2026-11-04).
elif [ -n "\${PT_INTERNAL_IP:-}" ]; then
  printf 'PT_INTERNAL_IP=%s\\n' "\$PT_INTERNAL_IP" >> /etc/platinum/host.env
fi
# The fleet profile: the host.env flags every fleet host runs with (Cloud
# Hypervisor as an unprivileged user, per-VM network/disk limits, the guest boot
# trims). host-install.sh's fleet_default is the one list, and the roll's gate
# checks it. Without it a host installed here ran CH as root with no per-VM
# limits until someone added the flags by hand. PT_FLEET_PROFILE=0 opts out.
FLEET_ENV=\$(bash infra/scripts/fleet-profile-env.sh) || FLEET_ENV=""
# PT_CH_UID names a user 01-bootstrap.sh creates; the agent refuses to start if
# it is missing, so drop the flag rather than leave a host that never boots.
if grep -q '^PT_CH_UID=' <<<"\$FLEET_ENV" && ! id platinum-vmm >/dev/null 2>&1; then
  echo "[install] WARNING: no platinum-vmm user, so Cloud Hypervisor keeps running as root"
  FLEET_ENV=\$(printf '%s\\n' "\$FLEET_ENV" | grep -v '^PT_CH_UID=')
fi
[ -z "\$FLEET_ENV" ] || printf '%s\\n' "\$FLEET_ENV" >> /etc/platinum/host.env
# A GPU host runs each Cloud Hypervisor as a uid of its own (ch_pervm_uid.go): the
# agent offers no GPU without it.
[ "\$PT_GPU_PREP" != 1 ] || echo PT_CH_UID_PER_VM=1 >> /etc/platinum/host.env
chmod 0600 /etc/platinum/host.env
umask 022

${migrateStage}${edgeStage}${deployKeyStage}# Install the shipped unit. No drop-in override needed — the unit already
# points at /etc/platinum/host.env.
stage "7/10 systemd unit + enable"
# pt-vms.slice / pt-builds.slice: the agent puts each VM and build in these. It
# only probes for them, and without them VMs run with no memory or CPU limits.
install -m 0644 \
  infra/systemd/pt-vms.slice \
  infra/systemd/pt-builds.slice \
  infra/systemd/platinum-host-agent.service \
  infra/systemd/platinum-host-agent-alert.service \
  /etc/systemd/system/
systemctl daemon-reload
# Enable (so it auto-starts on the post-reboot boot) but don't start now —
# GRUB hardening only applies after reboot, and we don't want to register
# the host until SMT-off / lockdown=integrity have actually landed.
systemctl enable platinum-host-agent

stage "8/10 install complete, awaiting reboot"
announce "8/10 install complete, awaiting reboot"
# Final announce flushes the stage; the background pinger trap will be
# fired by EXIT before we hand off to systemctl reboot below.

# Final step: reboot to apply GRUB cmdline (SMT off, lockdown=integrity,
# IOMMU, mitigations). The host-agent starts automatically on the next
# boot and registers itself with the control plane.
#
# Opt out with PT_INSTALL_REBOOT=0 if you want to inspect first — but the
# host won't be safe to spawn sandboxes on until you reboot it yourself.
if [ "\${PT_INSTALL_REBOOT:-1}" = "1" ]; then
  echo ""
  echo "═══════════════════════════════════════════════════════════════════════"
  echo " ✅ Bundle installed, GRUB updated. Rebooting in 8 s to apply hardening."
  echo "    After reboot, platinum-host-agent will start automatically and"
  echo "    register with $API_URL."
  echo "    Watch:  ${watchTarget}"
  echo "═══════════════════════════════════════════════════════════════════════"
  sleep 8
  systemctl reboot
else
  echo ""
  echo "[install] PT_INSTALL_REBOOT=0 — skipping auto-reboot."
  echo "[install] Reboot manually:    sudo systemctl reboot"
  echo "[install] After reboot:       systemctl status platinum-host-agent"
fi
`;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/x-shellscript; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
});

// /health is exempt from the pre-auth gate (it is what you need DURING an
// incident), so its cost is bounded here instead: the `select 1` is memoized for
// 500ms. Unmemoized it takes a pool connection per hit, which makes an exempt
// endpoint a free way to drain the pool. 500ms keeps it a live liveness signal.
// Single-flight too (probeCache.ts): while the probe is pending, every hit waits
// on it rather than starting its own, which a stalled database used to invite.
const HEALTH_TTL_MS = 500;
const healthProbe = cachedProbe(HEALTH_TTL_MS, async (): Promise<{ ok: boolean; err: string }> => {
  try {
    await sql`select 1`;
    return { ok: true, err: '' };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
});
// Caddy's on-demand TLS asks here before issuing a certificate for a preview
// hostname (infra/caddy/install-sbx-edge.sh). Caddy asks from loopback; the
// answer is a 200/403 with nothing in it, and a caller from anywhere else is
// held to a per-IP rate (429). See src/tlsAsk.ts.
app.get('/internal/tls-ask', tlsAsk);
// The same for an app's custom domain, and for either kind (Caddy has one global
// ask: infra/caddy/install-custom-domains.sh). Answered only to a TLS edge on this machine.
app.get('/internal/apps/tls-ask', appsTlsAsk);
app.get('/internal/edge/tls-ask', edgeTlsAsk);

app.get('/health', healthHandler(healthProbe, buildInfo(SOURCE_VERSION), () => ({ global_db: globalDbHealth() })));

// /health proves the DB answers a SELECT. It does NOT prove the DB accepts
// WRITES, and those are not the same failure: a node in recovery (or one with
// `default_transaction_read_only = on`) serves reads perfectly while every
// UPDATE fails with `cannot execute UPDATE in a read-only transaction`. That is
// exactly what happened on 2026-07-27 — host heartbeats, command poll/complete
// and expose all 500'd for the whole window while /health reported `ok`.
//
// Kept as a SEPARATE endpoint on purpose: /health gates deploy rollouts (see
// .github/workflows/{smoke,quality,nightly}.yml), and folding a write-capability
// assertion into it would turn a database-side incident into a blocked deploy.
// This one is for monitors and for the on-call runbook (OPS.md).
//
// The probe is two reads, not a scratch write — `pg_is_in_recovery()` plus the
// session's `transaction_read_only` tell us the same thing with no side effects
// and no table to maintain.
const HEALTH_DEEP_TTL_MS = 2000;
// Cached and single-flight like /health (probeCache.ts).
const deepProbe = cachedProbe(HEALTH_DEEP_TTL_MS, async (): Promise<{ body: any; code: 200 | 503 }> => {
  try {
    const [r] = await sql`
      SELECT pg_is_in_recovery() AS in_recovery,
             current_setting('transaction_read_only') AS read_only`;
    const inRecovery = r.in_recovery === true;
    const readOnly = String(r.read_only) === 'on';
    const writable = !inRecovery && !readOnly;
    return {
      code: writable ? 200 : 503,
      body: {
        status: writable ? 'ok' : 'degraded',
        db: { writable, in_recovery: inRecovery, transaction_read_only: readOnly },
        ...(writable ? {} : {
          reason: inRecovery
            ? 'connected node is a standby in recovery — writes will be refused'
            : 'default_transaction_read_only is on — writes will be refused',
        }),
        ts: new Date().toISOString(),
      },
    };
  } catch (e) {
    return { code: 503, body: { status: 'error', error: String(e) } };
  }
});
app.get('/health/deep', async (c) => {
  const probe = await deepProbe();
  return c.json(probe.body, probe.code);
});

// Public status page — no auth. /status renders HTML (server-side, survives
// degraded conditions); /status.json is the machine-readable feed. Both are
// computed from live fleet signals (see status.ts), cached 15s.
app.get('/status', async (c) => {
  try {
    return c.html(renderStatusHtml(await getStatus()));
  } catch (e: any) {
    // The status page failing is itself an API-degraded signal — say so plainly.
    return c.html(`<!doctype html><meta charset=utf-8><title>Platinum · Status</title><body style="background:#09090b;color:#f87171;font:14px ui-monospace,monospace;padding:48px"><b>Status unavailable</b> — the control plane could not compute status (${String(e?.message ?? e).slice(0, 200)}). The API is degraded.</body>`, 503);
  }
});
app.get('/status.json', async (c) => {
  try { return c.json(await getStatus()); }
  catch (e: any) { return c.json({ overall: 'major_outage', error: String(e?.message ?? e) }, 503); }
});

// Snapshot-signing public key — clients/auditors can fetch the active kid +
// JWK and any retired keys still trusted for verify. Letting third parties
// independently verify a snapshot's signature is the whole point of having
// asymmetric signing instead of an HMAC.
app.get('/.well-known/aec-snapshot-key.json', (c) => {
  try { return c.json(publicKeyJwk()); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 500); }
});

// Root aliases for the provider metadata. Better Auth owns the canonical
// metadata and endpoint list; this wrapper only adds the Auth.md agent_auth
// extension to RFC 8414 output. Keeping the provider as the source prevents
// discovery from drifting away from executable routes.
const oauthServerMetadata = oauthProviderAuthServerMetadata(betterAuth);
const openIdMetadata = oauthProviderOpenIdConfigMetadata(betterAuth);
app.get('/.well-known/oauth-authorization-server', async (c) => {
  const upstream = await oauthServerMetadata(c.req.raw);
  if (!upstream.ok) return upstream;
  const body = await upstream.json() as Record<string, unknown>;
  return c.json({ ...body, ...oauthAgentAuthMetadata() }, 200, {
    'cache-control': 'public, max-age=300',
    'access-control-allow-origin': '*',
  });
});
app.get('/.well-known/openid-configuration', async (c) => {
  const upstream = await openIdMetadata(c.req.raw);
  if (!upstream.ok) return upstream;
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
});

// Minimal same-origin login and consent screens for the OAuth authorization
// code flow. They forward Better Auth's signed oauth_query unchanged; the
// provider verifies its signature before it creates a session or consent.
function oauthForwardRequest(req: Request, path: string, body: unknown): Request {
  const headers = new Headers(req.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  headers.set('accept', 'text/html,application/xhtml+xml');
  return new Request(new URL(path, req.url).toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

app.get('/oauth/login', (c) => {
  // A social sign-in that failed comes back here with Better Auth's `error=`
  // appended (oauthSocial.ts: errorCallbackURL), shown and dropped.
  const { oauthQuery, failed } = readOAuthLoginQuery(new URL(c.req.url));
  if (!oauthQuery.includes('sig=')) return c.html(renderOAuthLoginHtml('', 'Invalid or expired authorization request.'), 400);
  return c.html(renderOAuthLoginHtml(oauthQuery, failed ? 'That sign-in did not complete. Try again.' : undefined, oauthSocialProviders()), 200, {
    'cache-control': 'no-store',
  });
});
// Both POSTs hand their form to Better Auth in-process, past the /api/auth/*
// mount: the same 1 MiB body cap, and the same session lane, apply here.
app.use('/oauth/*', authBodyLimit);
app.post('/oauth/login', async (c) => {
  const form = await c.req.parseBody();
  const oauthQuery = String(form.oauth_query ?? '');
  if (!oauthQuery.includes('sig=')) return c.html(renderOAuthLoginHtml('', 'Invalid or expired authorization request.'), 400);
  const email = String(form.email ?? '');
  // The sign-in throttle (verifyEmailGate.ts): this path never reaches it.
  const retryAfterS = await signInAttemptGate(email, c.req.raw.headers);
  if (retryAfterS != null) {
    return c.html(renderOAuthLoginHtml(oauthQuery, 'Too many sign-in attempts. Try again shortly.', oauthSocialProviders()), 429, {
      'cache-control': 'no-store', 'retry-after': String(retryAfterS),
    });
  }
  const response = await withAuthSlot('session', () => betterAuth.handler(oauthForwardRequest(c.req.raw, '/api/auth/sign-in/email', {
    email,
    password: String(form.password ?? ''),
    oauth_query: oauthQuery,
  })));
  if (response.status >= 400) {
    return c.html(renderOAuthLoginHtml(oauthQuery, 'Email or password is incorrect.', oauthSocialProviders()), response.status as any, {
      'cache-control': 'no-store',
    });
  }
  return response;
});

// "Continue with Google": starts the provider's sign-in carrying the signed
// oauth_query; Better Auth resumes the authorization at the provider's callback
// and lands on the consent page (oauthSocial.ts).
app.post('/oauth/social', async (c) => {
  const form = await c.req.parseBody();
  const oauthQuery = String(form.oauth_query ?? '');
  // Better Auth is called in-process, past the social sign-in gate in front of
  // /api/auth/*; each start writes a state row, so it draws on the same bucket.
  const retryAfterS = await socialSignInAttemptGate(c.req.raw.headers);
  if (retryAfterS != null) {
    return c.html(renderOAuthLoginHtml(oauthQuery.includes('sig=') ? oauthQuery : '', 'Too many sign-in attempts. Try again shortly.', oauthSocialProviders()), 429, {
      'cache-control': 'no-store', 'retry-after': String(retryAfterS),
    });
  }
  const started = await withAuthSlot('session', () => startOAuthSocialSignIn(
    c.req.raw,
    { provider: String(form.provider ?? ''), oauthQuery },
    (request) => betterAuth.handler(request),
  ));
  if (started.ok) return started.response;
  return c.html(renderOAuthLoginHtml(oauthQuery.includes('sig=') ? oauthQuery : '', started.error, oauthSocialProviders()), started.status, {
    'cache-control': 'no-store',
  });
});

app.get('/oauth/consent', async (c) => {
  const params = new URL(c.req.url).searchParams;
  // The page shows the exact host the code is sent to (oauth.ts:
  // describeOAuthRedirect), read from the provider-signed redirect_uri.
  const request = oauthConsentRequest(params);
  if (!request) {
    return c.html(renderOAuthConsentHtml({
      clientId: params.get('client_id') ?? '', clientName: 'Unknown client', oauthQuery: '', scopes: [],
      error: 'Invalid or expired authorization request.',
    }), 400);
  }
  try {
    const client = await (betterAuth.api as any).getOAuthClientPublic({
      headers: c.req.raw.headers,
      query: { client_id: request.clientId },
    });
    return c.html(renderOAuthConsentHtml({
      ...request,
      clientName: client?.client_name ?? client?.name ?? request.clientId,
    }), 200, { 'cache-control': 'no-store' });
  } catch {
    return c.html(renderOAuthConsentHtml({
      ...request, clientName: request.clientId, scopes: [],
      error: 'Sign in again to review this authorization request.',
    }), 401, { 'cache-control': 'no-store' });
  }
});
app.post('/oauth/consent', async (c) => {
  const form = await c.req.parseBody();
  const oauthQuery = String(form.oauth_query ?? '');
  if (!oauthQuery.includes('sig=')) return c.json({ error: 'invalid oauth query', code: 'bad_request' }, 400);
  return withAuthSlot('session', () => betterAuth.handler(oauthForwardRequest(c.req.raw, '/api/auth/oauth2/consent', {
    accept: String(form.accept ?? '') === 'true',
    oauth_query: oauthQuery,
  })));
});

// RFC 9728 protected-resource discovery for OAuth resource JWTs and the
// backwards-compatible scoped API-key bearer path.
//
// Two documents: the API's at the root, and the MCP endpoint's at the
// path-inserted URI (RFC 9728 §3.1) that MCP clients try first when a 401 names
// no resource_metadata. Each document's `resource` must be the URL its client
// derived, so the /mcp one names `<api>/mcp`; both audiences are accepted
// (oauth.ts: oauthResourceAudiences).
app.get('/.well-known/oauth-protected-resource', (c) => c.json(
  protectedResourceMetadata(discoveryApiUrl(), discoveryApiUrl()), 200, { 'cache-control': 'public, max-age=3600' }));
app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(
  protectedResourceMetadata(`${discoveryApiUrl()}/mcp`, discoveryApiUrl()), 200, { 'cache-control': 'public, max-age=3600' }));

// Current experimental MCP Server Card plus the earlier scanner-compatible
// serverInfo/transport/capabilities keys. The v1 schema is intentionally open;
// name/version/remotes are canonical and point at the real /mcp transport.
app.get('/.well-known/mcp/server-card.json', (c) => c.json({
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: 'dev.platinum/sandboxes',
  title: 'Platinum Sandboxes',
  version: '0.3.0',
  description: 'Run code and manage files in hardware-isolated microVM sandboxes.',
  remotes: [{
    type: 'streamable-http',
    url: `${discoveryApiUrl()}/mcp`,
    supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'],
    // The header is optional: without it the client signs in with OAuth from
    // the endpoint's 401 challenge. Its variable stays required, so a client
    // that sends the header never sends it empty over its OAuth token.
    headers: [{
      name: 'Authorization',
      value: 'Bearer {api_key}',
      isRequired: false,
      description: 'Optional. A scoped Platinum API key for clients that cannot sign in with OAuth.',
      variables: { api_key: {
        description: 'A scoped Platinum API key created in the dashboard.',
        format: 'string', isRequired: true, isSecret: true,
      } },
    }],
  }],
  repository: {
    source: 'github',
    url: 'https://github.com/kortix-ai/platinum',
    subfolder: 'packages/mcp',
  },
  websiteUrl: 'https://platinum.dev/docs/agents',
  serverInfo: { name: 'platinum', version: '0.3.0' },
  transport: { type: 'streamable-http', endpoint: `${discoveryApiUrl()}/mcp` },
  capabilities: { tools: {} },
}, 200, { 'cache-control': 'public, max-age=3600' }));

// CORS for browser fetches from the dashboard (web.<your-domain> by default)
// → api.<your-domain>. EXPLICIT allowlist via PT_DASHBOARD_ORIGINS — never
// trust the cookie domain alone, because *.sbx.<your-domain> is a sandbox
// preview URL serving untrusted user code. Without an explicit allowlist, a
// malicious sandbox could `fetch('https://api.<your-domain>/v1/sandboxes',
// {credentials:'include'})` from a victim's browser tab and exfiltrate the
// response (the session cookie would auto-attach because Domain matches).
//
// Origins listed here are matched verbatim (scheme + host + optional :port).
// The sandbox-proxy (`/v1/sbx/*` host) is intentionally never in this list.
// The list itself lives in dashboardOrigins.ts so the pre-auth gate — which
// answers before Hono ever runs — can put the same headers on its 429.
app.use('*', dashboardCors(matchProxyHost));

// Auth middleware for /v1/* and /internal/*. Accepts session cookie OR API key
// OR ADMIN_TOKEN. The /v1/auth/* endpoints are reachable without auth so the
// browser can sign up / log in.
const PUBLIC_AUTH_PATHS = new Set([
  '/v1/auth/signup', '/v1/auth/login',
  '/v1/auth/password-reset/request', '/v1/auth/password-reset/confirm',
  '/v1/auth/config',
  // Dev-only invite-email HTML preview (auth.ts self-guards on PT_PRODUCTION,
  // returning 404 in prod so the template markup can't be scraped).
  '/v1/auth/invite-email-preview',
  // A CI job's OIDC token for a short-lived key: the token is the credential,
  // verified in the handler (oidc/routes.ts).
  '/v1/auth/oidc/exchange',
  // What Deploy to Platinum starts for a public repository, shown before
  // sign-in (api/deploy.ts): reads GitHub, changes nothing, throttled per IP.
  '/v1/deploy/plan',
]);
// Public GETs that vary by :id. Kept public so the login screen can render an
// invite banner ("You were invited to <org> — sign in as <email>") BEFORE the
// visitor authenticates. Returns only fields the recipient already knows.
const PUBLIC_AUTH_PATTERNS: RegExp[] = [
  /^\/v1\/auth\/orgs\/invites\/[A-Za-z0-9_-]+\/preview$/,
  // A printed promo code's claim page (promotions.ts publicPromotionPreview).
  /^\/v1\/auth\/promotions\/[A-Za-z0-9_-]{1,64}\/preview$/,
];
const authMiddleware = async (c: any, next: any) => {
  const path = new URL(c.req.url).pathname;
  if (PUBLIC_AUTH_PATHS.has(path)) return next();
  if (PUBLIC_AUTH_PATTERNS.some((re) => re.test(path))) return next();
  // A sandbox preview is same-site with this API, so the visitor's session
  // cookie rides along on its requests (auth/previewCsrf.ts). Refused before
  // any credential is even read.
  if (isPreviewCsrf(c.req.method, c.req.raw.headers)) {
    return c.json({ error: 'a sandbox preview cannot make changes with your session', code: 'sandbox_origin_forbidden' }, 403);
  }
  if (isAdminCrossSiteRead(c.req.method, path, c.req.raw.headers)) {
    return c.json({ error: 'the admin plane answers your session only from the admin panel', code: 'cross_site_forbidden' }, 403);
  }
  const authHeader = c.req.header('authorization');
  // A request this control plane sent itself (internalRequest.ts) carries
  // its identity on the Request; every other request presents a credential.
  const auth = internalAuth(c.req.raw) ?? await authenticateRequest(authHeader, c.req.header('cookie'), c.req.raw);
  if (!auth) {
    c.header('WWW-Authenticate', `Bearer resource_metadata="${discoveryApiUrl()}/.well-known/oauth-protected-resource"`);
    // A refused HOST BOOTSTRAP token says why. The install flow hands out a
    // single-use token; when it is spent or expired the agent crash-loops on a
    // bare `unauthorized` and reprints it on every restart, with nothing telling
    // the operator to mint a new one. The actionable message that exists
    // (bootstrapClaimDenied's 409) is in the /register handler, which a token
    // that cannot authenticate never reaches.
    //
    // The bearer is extracted with the SAME rule authenticateRequest uses —
    // exact `Bearer ` prefix, case-sensitive. A looser parser here would have
    // described tokens the real authenticator never looked at.
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined;
    if (bearer?.startsWith('htok_')) {
      const why = await classifyBootstrapToken(bearer).catch(() => null);
      if (why) {
        console.warn(`[host-auth] bootstrap token refused (${why.reason}) from ${path}`);
        return c.json({ error: why.hint, code: `bootstrap_token_${why.reason}` }, 401);
      }
    }
    return c.json({ error: 'unauthorized' }, 401);
  }
  // Host-credential confinement. A `host:*` key / `htok_` bootstrap token is a
  // machine credential on hardware that runs untrusted guests; it may reach
  // ONLY the host-agent's own endpoints. Enforced here, at the single point
  // where an AuthCtx enters the Hono chain, so it covers /v1/* and /internal/*
  // alike and cannot be forgotten by a new route.
  const denial = hostConfinementDenial(auth, c.req.method, path);
  if (denial) {
    console.warn(`[host-confinement] ${denial}`);
    return c.json({ error: 'forbidden', code: 'host_credential_confined' }, 403);
  }
  const cacheDenial = cacheConfinementDenial(auth, c.req.method, path);
  if (cacheDenial) {
    console.warn(`[cache-confinement] ${cacheDenial}`);
    return c.json({ error: 'forbidden', code: 'cache_credential_confined' }, 403);
  }
  // PT_ADMIN_IP_ALLOWLIST holds every admin-role request, not only
  // /internal/admin/* (adminGate.ts adminIpAllowed); unset, nothing changes.
  if (auth.role === 'admin' && !adminIpAllowed(c)) return c.text('forbidden', 403);
  c.set('auth', auth);
  await next();
};
// ── Better Auth mount ──────────────────────────────────────────────────
// Self-hosted Better Auth handles its own routes at /api/auth/*. Mounted
// BEFORE the authMiddleware so its routes (sign-in, sign-up, OAuth callbacks,
// session lookup) reach the library directly without going through our
// legacy authenticate(). The library reads/writes its own httpOnly cookie
// `pt.session_token` (cookiePrefix='aec'); legacy `pt_session` cookie
// stays valid for old tabs but the dashboard will cut over fully.
// Wrapped in the 'session' auth lane: the sign-in path runs scrypt and never
// goes through authenticateRequest, so it would otherwise be the one auth-class
// endpoint with no concurrency backstop at all. Overload throws and app.onError
// turns it into 503.
// Soft-delete gate for the better-auth organization plugin. /api/auth/* is
// mounted outside /v1, so the write gate there does not cover it, and the
// plugin exposes real membership mutations: invite-member, remove-member and
// update-member-role all worked on a tombstoned org (remove-member actually
// removed a member). Gating the whole mutating surface centrally rather than
// hook-by-hook, so a plugin upgrade that adds a verb is covered by default.
//
// Escape hatches mirror the /v1 allowlist: creating a replacement org, making
// one active, and leaving the dead org.
const BA_ORG_WRITE_ALLOW = new Set(['create', 'set-active', 'leave']);
// Before every /api/auth handler and middleware: no auth code reads an
// over-cap body (auth/bodyLimit.ts).
app.use('/api/auth/*', authBodyLimit);
app.use('/api/auth/organization/*', async (c: any, next: any) => {
  const m = c.req.method;
  // An invitation's id is its accept code, so the list of an org's invitations
  // is for its owners and admins only (as GET /v1/auth/orgs/invites): to any
  // member it handed out the code of a pending admin invite.
  if ((m === 'GET' || m === 'HEAD') && new URL(c.req.url).pathname.endsWith('/organization/list-invitations')) {
    try {
      const a = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
      const orgId = c.req.query('organizationId') || a?.orgId;
      if (a?.userId && orgId) {
        const rows = (await sql`SELECT role FROM bauth_member WHERE organization_id = ${orgId} AND user_id = ${a.userId} LIMIT 1`) as any[];
        const roles = String(rows[0]?.role ?? '').split(',').map((r) => r.trim());
        if (rows[0] && !roles.includes('owner') && !roles.includes('admin')) {
          return c.json({ error: 'owner/admin only', code: 'forbidden' }, 403);
        }
      }
    } catch { /* better-auth answers for itself */ }
    return next();
  }
  if (m === 'GET' || m === 'HEAD') return next();
  const seg = new URL(c.req.url).pathname.split('/').filter(Boolean).pop() ?? '';
  if (BA_ORG_WRITE_ALLOW.has(seg)) return next();
  const candidates = new Set<string>();
  // The body may name an org other than the caller's active one. Read it from a
  // CLONE so the untouched original stream still reaches better-auth.
  try {
    const b: any = await c.req.raw.clone().json();
    if (typeof b?.organizationId === 'string') candidates.add(b.organizationId);
    // accept-invitation names an INVITATION, not an org, and the accepter's
    // active org is a different tenant — so without this the target org is
    // never considered and an invite into a deleted org stays acceptable.
    if (typeof b?.invitationId === 'string') {
      const rows = (await sql`SELECT organization_id FROM bauth_invitation WHERE id = ${b.invitationId} LIMIT 1`) as any[];
      if (rows[0]?.organization_id) candidates.add(String(rows[0].organization_id));
    }
  } catch { /* no/!json body — fall back to the session's active org */ }
  try {
    const a = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
    if (a?.orgId) candidates.add(a.orgId);
  } catch { /* unauthenticated — better-auth will answer for itself */ }
  for (const id of candidates) {
    if (await isOrgTombstoned(id)) {
      return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
    }
    // Suspension is resolved over the SAME candidate set, which is what makes
    // the invitation case work: /api/auth/organization/* is mounted outside the
    // /v1 middleware, and accept-invitation names an invitation rather than an
    // org, so without the lookup above a pending invite would still walk a new
    // member into a frozen tenant.
    const susp = await getOrgSuspension(id);
    if (susp) {
      return c.json({
        error: `this organization is suspended: ${susp.reason}`,
        code: 'organization_suspended',
        reason: susp.reason,
        expiresAt: susp.expiresAt.toISOString(),
      }, 403);
    }
  }
  return next();
});
// better-auth's admin routes (set-role, set-user-password, impersonate-user,
// ban-user …) check the admin role themselves; the address check is ours.
app.use('/api/auth/admin/*', adminIpGate());
app.all('/api/auth/*', async (c: any) => withAuthSlot('session', () => betterAuth.handler(c.req.raw)));

// Remote MCP transport — authenticated with the same scoped bearer API keys as
// REST. It intentionally lives outside /v1/* middleware because the transport
// authenticates before initialization. Its tools then call the normal /v1
// routes, where scope, spend, audit, and tenant gates are enforced.
app.all('/mcp', (c: any) => handleMcpHttp(c.req.raw));

// Stripe webhook — PUBLIC, registered BEFORE the /v1/* authMiddleware so it
// bypasses auth (Stripe authenticates via its signature, verified inside the
// handler against the raw body). Must come before the app.use below.
// The JSON a /v1 handler parses is capped (jsonBodyCap.ts), for tenants and
// for the public routes below alike. Before every /v1 route, so none parses
// past it; raw-body routes never call c.req.json() and are untouched.
app.use('/v1/*', jsonBodyCap());
app.post('/v1/billing/webhook/stripe', stripeWebhookHandler);
// Runner GitHub App webhook — PUBLIC like Stripe's: GitHub signs the raw body
// (X-Hub-Signature-256), verified in the handler. 503 until
// runners.github_app_webhook_secret is set.
app.post('/v1/runners/webhook/github', runnersWebhookHandler);
// Test reports from runner VMs — PUBLIC like the webhook: the VM's own upload
// token (runners/tests/token.ts) is the credential, checked in the handler.
app.post('/v1/runners/tests/upload', testsUploadHandler);
// Runners readiness for load balancers and monitors — PUBLIC, states only
// (runners/ops/status.ts). 503 when this instance cannot serve Runners.
app.get('/v1/runners/readyz', async (c) => {
  if (!runnersOn()) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  const r = await runnersReadiness();
  return c.json(r, r.ok ? 200 : 503, { 'cache-control': 'no-store' });
});

// EXPERIMENTAL apps git push-to-deploy — PUBLIC, registered BEFORE the /v1/*
// authMiddleware (same pattern as Stripe). GitHub authenticates via the
// X-Hub-Signature-256 HMAC over the raw body, verified in the handler; 404s
// when flags.apps_enabled is off. Remove this line with the apps feature.
app.post('/v1/apps/:id/git-push', handleGitPush);
// An app's deploy hook, PUBLIC like the push above: the secret in its address is the credential, checked in the handler.
app.post('/v1/apps/:id/deploy-hook/run', runHook);
// GitHub App install redirect target — PUBLIC (GitHub calls it after a user
// installs the App; the org is carried in a signed state param, verified in the
// handler). 404s when apps / the App are unconfigured.
app.get('/v1/apps/github/callback', handleGithubCallback);
// The GitHub App's own webhook, PUBLIC like the two above: signed with
// github.webhook_secret, 503 until that is set.
app.post(APP_WEBHOOK_PATH, handleGithubAppWebhook);

// Web Bot Auth — PUBLIC, registered BEFORE the /v1/* authMiddleware: the key
// directories verifiers fetch (the platform's at
// /.well-known/http-message-signatures-directory, 404 while PT_WEB_BOT_AUTH_KEYS
// is unset; an org's own at /v1/web-bot-auth/directories/<wbd_id>), and the sign
// call a browser's in-guest signer makes with its own per-browser token, checked
// in the handler (browsers/webBotAuth.ts).
app.route('/', webBotAuthRoute);
// CAPTCHA solving — the routes a browser's in-guest agent calls with its own per-browser token
// (browsers/captcha.ts GUEST_PREFIX), checked by the route's own middleware: PUBLIC, before the
// /v1/* authMiddleware, like the Web Bot Auth sign call.
app.route('/', captchaGuestRoute);
// Traces of apps — what the OpenTelemetry SDK in an app's VM sends (api/otlp.ts), with the VM's own key,
// checked in the handler: PUBLIC, before the /v1/* authMiddleware, like the routes above. 404 without a store.
app.route('/', otlpRoute);

// Marketing contact form — PUBLIC (visitors aren't signed in), registered
// BEFORE the /v1/* authMiddleware like the other unauthenticated intake
// endpoints above. Abuse-bounded by its own per-IP token bucket in the route.
app.route('/v1/contact', contactRoute);

// QR card links (platinum.dev/cm/<id>) — PUBLIC, registered BEFORE the /v1/*
// authMiddleware like the contact form: the web server reads a card signed out
// and records each open. Per-IP token buckets in the route; the scan record
// has its own per-card-per-minute cap in the DB write (api/cardLinksAdmin.ts).
app.route('/v1/public/card-links', cardLinksPublicRoute);

// Referral link landings (POST /v1/referrals/hit) — PUBLIC, registered BEFORE the
// /v1/* authMiddleware like the contact form: the visitor is signed out. Per-IP
// token bucket in the route; the record is a count per code per day, nothing
// about the visitor (api/referrals.ts).
app.route('/v1/referrals', referralsPublicRoute);

// PTXP agent links — the check is PUBLIC (the web gate holds only the link,
// verified by its HMAC and the org's PTXP flag), so it sits before the /v1/*
// authMiddleware. Minting a link is authenticated (mounted below).
app.post(`${PTXP_LINK_PATH}/check`, ptxpAgentLinkCheck);

// Worker storage — an S3 endpoint over one worker's folder, so stock `celld
// deploy` (and `celld r2`, `celld cell list`) work against Platinum. PUBLIC in
// the sense the Stripe webhook is: registered BEFORE the bearer middleware,
// because the caller is celld and authenticates with SigV4 against a
// credential minted by POST /v1/workers/:name/storage-credentials. See
// src/workerStorage.ts.
app.all(`${WORKER_STORAGE_PATH}/*`, (c: any) => handleWorkerStorage(c.req.raw));

// Browser session recordings' MP4s — PUBLIC in the sense a live link is: the URL's token
// (GET /v1/browsers/:id/recordings/:rid mints it, expiring) is the credential, so a <video>
// element plays it without a header. A recording is read where it was recorded: a token naming
// another region is answered by that region (browsers/recordings.ts).
app.get(`${RECORDING_FILE_PATH}/:file`, async (c: any) => {
  const m = /^(brec_[0-9A-Z]{26})\.mp4$/.exec(c.req.param('file'));
  if (!m) return c.json({ error: 'no such recording', code: 'not_found' }, 404);
  const token = c.req.query('t');
  const claims = token ? readRecordingToken(token) : null;
  if (claims?.g && claims.g !== PT_REGION && c.req.header(PROXY_HEADER) !== '1') {
    const { forwardToRegion } = await import('./crossRegionProxy');
    return forwardToRegion(c, apiOriginForRegion(claims.g));
  }
  return recordingResponse(m[1], token, c.req.header('range'), c.req.query('download') === '1');
});

// POST /v1/sandboxes and POST /v1/browsers track their point of no return from here, before
// authentication: a database failure in auth or an admission gate, before the create made
// anything, answers 503 retryable (createCommit.ts).
app.use('/v1/*', trackCreatesFromTheStart);
app.use('/v1/*', authMiddleware);

// Audit safety net — must sit BETWEEN authMiddleware (needs c.get('auth'))
// and the spend gate (so the gate's 402 denials are captured as status
// 'denied'). Any mutating /v1/* request that finishes without an audit()
// call gets a generic `unaudited_mutation` row — new endpoints can't
// silently skip auditing. See src/audit.ts for the skip rules.
app.use('/v1/*', auditSafetyNet);

// Spend-limit gate. When an org is over its hard usage limit, refuse
// spend-INCREASING requests (POST/PUT/PATCH) with 402. Deliberately NOT a
// blanket block of all methods: GET/HEAD/DELETE stay open so
// the team can still observe usage and DELETE sandboxes to shed cost, and the
// whole /v1/billing/* surface stays open so they can raise the limit or buy
// credits. /v1/auth/* stays open for session/org operations. Writes that only
// lower spend (stop/pause/archive, see spendReducingWrite) stay open too, so a
// capped org can stop paying without deleting its work. Admins exempt.
// isOverLimit() is fail-OPEN (unknown org → not blocked), so a cold cache or an
// org with no limit set is never trapped.
// /v1/referrals/ too: a payout request spends nothing, and a credits payout is
// how a capped org's owner can bring it back under its limit.
const SPEND_GATE_OPEN_PREFIXES = ['/v1/billing/', '/v1/auth/', '/v1/referrals/'];
const VOL_UPLOAD_BLOCK_RE = /^\/v1\/volumes\/[^/]+\/files\/upload\/[^/]+\/blocks\/[0-9a-f]{64}$/;
// The only writes a soft-deleted org may still make: create a replacement org,
// and switch out of the dead one. Without these the member is stuck inside a
// tenant that refuses everything, with no way to move on.
//
// The /v1/orgs aliases are listed too. They 308 to the canonical paths (see the
// redirect registrations further down), but this middleware runs BEFORE any
// route, so listing only the canonical spelling meant the documented alias —
// the one an SDK or a script is most likely to reach for — 410'd and stranded
// exactly the member this allowlist exists to rescue.
// Both allowlists live in writeGatePolicy.ts so they can be asserted without
// booting the control plane. See that module for why each entry is there.
app.use('/v1/*', async (c: any, next: any) => {
  const method = gatedMethod(c.req.method, c.req.path);
  const auth = c.get('auth') as AuthCtx | undefined;
  // sandboxRegionRouter's host-region read starts now, beside the org gates
  // below, instead of after them (one sequential DB round trip fewer per
  // /v1/sandboxes/:id/* request on a multi-region control plane).
  if (auth) prefetchSandboxRegion(c.req.raw);
  // Per-org mutation ceiling. The only layer here that constrains an
  // AUTHENTICATED flood (a leaked key, a runaway agent loop) — the org id is not
  // rotatable the way a forwarded IP is. Admins exempt, matching the spawn
  // bucket's precedent. DELETE is included: it mutates and it costs host work.
  //
  // BRAKED, and this is the lane that made the brake worth generalising. With
  // the 503 shed braked and the create pool unwedged, this limiter still
  // produced 99.2% of all refusals under the paired overload — 148,245 of them
  // in 60 s, at up to 2,636 rps, p50 3 ms, every one carrying a constant
  // `Retry-After: 1` that every well-behaved client honours in the same
  // millisecond. Nothing is held while the brake runs: the decision is a token
  // bucket in memory, and no pool connection, transaction or middleware slot
  // has been taken yet. See orgMutationLimit.ts and sheddingBrake.ts.
  // A volume upload's block PUTs are exempt: they are the bytes of one upload
  // the plan already admitted (each is hash-checked against it), and a 1 GB
  // upload is a thousand of them, which the ceiling would cap at 20 MiB/s.
  //
  // Process I/O on a sandbox the caller owns (stdin, resize, signal) draws from its
  // OWN org budget, not this one: 99.3% of prod's refusals over a week were stdin
  // keystrokes competing with creates for the same 20 tokens. See writeLimit.ts.
  //
  // Expose / unexpose draw from their own org bucket too (same rate as this one):
  // a batch of sessions exposing ports in the same second was starving that org's
  // stops. See writeLimit.ts.
  //
  // Inference requests are exempt too: each is a priced, metered model call
  // behind the spend gate, and one agent fleet sends far more than 20/s.
  // A request the volume S3 API sends for one S3 call (internalRequest.ts)
  // is exempt too: the S3 call was charged once, as it arrived (api/volumeS3.ts).
  if (auth && auth.role !== 'admin' && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
    && !(method === 'PUT' && VOL_UPLOAD_BLOCK_RE.test(c.req.path))
    && !internalAuth(c.req.raw)
    && !c.req.path.startsWith('/v1/inference/')) {
    const d = orgWriteDecision(auth.orgId, method, c.req.path);
    // An expose that finds it changed nothing may hand this token back
    // (orgExposeRefund); only a request that was actually charged may.
    if (d.ok && d.class === 'expose') c.set('orgExposeCharged' as any, true);
    if (!d.ok) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(d.retryAfterS)));
      return c.json(d.class === 'proc_io' ? {
        error: `too many process I/O requests for this org (${d.ratePerS}/s sustained) — retry shortly`,
        code: 'rate_limited',
        bucket: 'org_proc_io',
      } : d.class === 'expose' ? {
        error: `too many expose requests for this org (${d.ratePerS}/s sustained) — retry shortly`,
        code: 'rate_limited',
        bucket: 'org_expose',
      } : {
        error: `too many write requests for this org (${d.ratePerS}/s sustained) — retry shortly`,
        code: 'rate_limited',
        bucket: 'org_mutation',
      }, 429);
    }
  }
  // Suspension is evaluated for DELETE too, which is the one place it must NOT
  // copy the tombstone's shape. A deleted tenant is winding down, so letting it
  // shed resources is a kindness. A SUSPENDED tenant is coming back, and the
  // whole promise of the freeze — nothing archived, nothing deleted, unsuspend
  // restores it intact — is only true if the tenant cannot delete either. It is
  // also what the in-product banner already claims ("no new sandboxes or
  // changes"), and a freeze that a suspended-for-abuse org can answer by
  // deleting its sandboxes, keys and members is not a freeze.
  //
  // Runs before the GET/HEAD/DELETE early-return below, so the two gates
  // deliberately diverge here rather than sharing one predicate.
  // The tombstone lookup below needs nothing from the suspension lookup, and a
  // write that takes both took them one after the other: each caches "no" for
  // only 3 s, so a client calling less often than that paid two ~17 ms round
  // trips to the database before its handler ran ([start-timing] mw p50 33 ms
  // on prod 2026-11-01, 1-7 ms on Dev, whose DB is local). They go out together
  // now; the verdicts are read in the same order (403 suspended, then 410).
  // A refusal above the tombstone check leaves its answer unread, never unhandled.
  //
  // flags.files_fast_path: a files request's row and host address reads start
  // here too, beside these two. After the write limiter above, which holds no
  // database connection: a refused write never reads.
  if (auth) prefetchFilesRow(c);
  let tombstoneEarly: Promise<boolean> | null = null;
  if (method !== 'GET' && method !== 'HEAD' && auth && auth.role !== 'admin') {
    const p = new URL(c.req.url).pathname;
    if (method !== 'DELETE' && !tombstoneAllows(p)) {
      tombstoneEarly = isOrgTombstoned(auth.orgId);
      tombstoneEarly.catch(() => {});
    }
    if (!suspensionAllows(p)) {
      const susp = await getOrgSuspension(auth.orgId);
      if (susp) {
        return c.json({
          error: `this organization is suspended: ${susp.reason}`,
          code: 'organization_suspended',
          reason: susp.reason,
          expiresAt: susp.expiresAt.toISOString(),
        }, 403);
      }
    }
  }
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE') return next();
  if (!auth || auth.role === 'admin') return next();
  const path = new URL(c.req.url).pathname;
  // Soft-deleted org: refuse writes. Checked BEFORE the spend gate's open
  // prefixes, because /v1/auth/* is exactly where the interesting writes are —
  // a tombstoned org could otherwise still mint API keys and invite members,
  // which is to say deletion revoked nothing. Reads (GET/HEAD) and DELETE stay
  // open above so the tenant can still export and shed resources, /v1/billing
  // reads still settle, and the two escape hatches below let them move on.
  if (!tombstoneAllows(path) && await (tombstoneEarly ?? isOrgTombstoned(auth.orgId))) {
    return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  }
  // (Suspension was already resolved above, before the DELETE early-return.)
  if (SPEND_GATE_OPEN_PREFIXES.some((p) => path.startsWith(p))) return next();
  if (spendReducingWrite(method, path)) return next();
  if (isOverLimit(auth.orgId)) {
    return c.json({
      error: 'usage limit reached — raise it under Billing → Limits or wait for the period to reset',
      code: 'usage_limit_exceeded',
    }, 402);
  }
  // Per-user cap: only when we know which user is acting (sessions + user-minted
  // API keys). System tokens (ADMIN_TOKEN/host/bootstrap) have no userId and are
  // never per-user-capped. Fail-OPEN, same as the org gate.
  if (auth.userId && isUserOverLimit(auth.orgId, auth.userId)) {
    return c.json({
      error: 'your personal spend cap for this period is reached — ask an org owner/admin to raise it',
      code: 'user_usage_limit_exceeded',
    }, 402);
  }
  return next();
});

// API-key scope gate. Only user-minted pt_live_ keys carry a scope set (see
// scopes.ts); this enforces it on the resource route groups (sandboxes /
// templates / volumes / apps). Sessions, ADMIN_TOKEN and host keys are unscoped
// (auth.scopes undefined) and bypass; a '*' scope bypasses too — so every legacy
// key (default ['*']) is unaffected and there is NO regression. A scoped key may
// still read its own identity (GET /v1/auth/me), but account-level routes
// (billing/org/admin/audit/key-management) require full access.
app.use('/v1/*', async (c: any, next: any) => {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth || auth.role === 'admin' || !Array.isArray(auth.scopes)) return next();
  // A host key's scopes are the literal ['host:*'], which no /v1 resource maps
  // to. Its allowlist is hostConfinement (above): a /v1 route that reached
  // this point with a host credential is one confinement admitted — today only
  // the host edge's auto-resume — so the resource-scope check does not apply.
  // Measured on dev 2026-09-05: with the route allowlisted, the edge's wake
  // was still 403'd here and every request to a stopped sandbox ended 404.
  if (auth.role === 'host') return next();
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  // '*' is full access and fast-paths here, so every legacy key (default
  // ['*']) and cookie session is unaffected. ONE exception: an OAuth-issued
  // '*' is full account access the user consented to EXCEPT for the resources
  // OAuth refuses to grant at all (OAUTH_EXCLUDED_SCOPE_RESOURCES: secrets,
  // inference). Those fall through to the per-resource grading below — where
  // scopeAllows is handed the exclusion list and denies the '*'. An anonymous,
  // dynamically registered OAuth client that phished consent to a bare '*'
  // must not thereby obtain secrets:use (irreversible credential disclosure)
  // or inference spend. Non-OAuth '*' and account-level routes (resource null)
  // still fast-path, so there is no behaviour change for them.
  if (auth.scopes.includes('*')) {
    const starRes = auth.oauth ? pathToResource(path) : null;
    if (!(starRes && (OAUTH_EXCLUDED_SCOPE_RESOURCES as readonly string[]).includes(starRes))) return next();
  }
  // Refuse a path this gate and Hono's router could read differently, BEFORE
  // grading it. The two read different strings (raw pathname here, percent-
  // decoded `getPath` there), so `/v1/sandboxes/sbx_A/%73ecrets` reaches the
  // `/secrets` handler while every per-route override below misses. See
  // suspiciousScopePath() in scopes.ts for the full reasoning and why this
  // rejects rather than decodes. Scoped keys only: unscoped credentials
  // returned above and make no path→scope decision, so there is nothing to
  // split for them and no behaviour change for sessions or legacy '*' keys.
  if (suspiciousScopePath(path)) {
    return c.json({
      error: 'request path must not contain percent-encoding or dot segments',
      code: 'bad_request',
    }, 400);
  }
  if (method === 'GET' && (path === '/v1/auth/me' || path === '/v1/auth/whoami')) return next();
  const { resource, action } = requiredScope(method, path);
  // Only an OAuth '*' reaches here on an excluded resource (carved out of the
  // fast-path above); the exclusion list makes scopeAllows deny it.
  const starExcept = auth.oauth ? OAUTH_EXCLUDED_SCOPE_RESOURCES : undefined;
  // The region list is for any key that can place something in a region
  // (scopes.ts regionListAllowed), not for '*' alone.
  if ((method === 'GET' || method === 'HEAD') && path === '/v1/regions') {
    if (regionListAllowed(auth.scopes, starExcept)) return next();
    return c.json({
      error: `listing regions needs read on one of ${REGION_PLACED_RESOURCES.join(', ')} — this API key's scopes are [${auth.scopes.join(', ')}]`,
      code: 'insufficient_scope',
      required: 'sandboxes:read',
    }, 403);
  }
  if (resource && scopeAllows(auth.scopes, resource, action, starExcept)) {
    // Object-level confinement for `sandbox:<id>` keys. scopeAllows above only
    // answered "may this key touch the sandboxes route group"; this answers "may
    // it touch THIS sandbox", which needs the row. Anything addressing a
    // specific sandbox must be the scoped sandbox or one of its children.
    // Collection routes (list, create) carry no id and are confined inside
    // sandboxes.ts instead — list is filtered to the subtree, create is forced
    // to parent inside it.
    const roots = scopedSandboxIds(auth.scopes);
    if (roots.length) {
      const target = sandboxIdFromPath(path);
      if (target && !(await inScope(target, roots))) {
        return c.json({
          error: `this API key is scoped to sandbox ${roots.join(', ')} and its children`,
          code: 'sandbox_out_of_scope',
        }, 403);
      }
    }
    // Object-level confinement for `volume:<id>` keys (volumeScope.ts): the
    // same split, and the only check between such a key and another volume.
    // S3 calls reach it too: they are /v1/volumes requests sent as the key.
    const volIds = resource === 'volumes' ? scopedVolumeIds(auth.scopes) : [];
    if (volIds.length) {
      const why = await volumeOutOfScope(c.req.raw, auth.orgId, method, path, volIds);
      if (why) return c.json({ error: why, code: 'volume_out_of_scope' }, 403);
    }
    return next();
  }
  return c.json({
    error: resource
      ? `this API key is not authorized for ${resource}:${action} — its scopes are [${auth.scopes.join(', ')}]`
      : `this API key is scoped to specific resources and cannot access ${path}`,
    code: 'insufficient_scope',
    required: resource ? `${resource}:${action}` : '*',
  }, 403);
});

app.use('/internal/*', authMiddleware);
// /internal/* must additionally be an operator or a positively confined
// machine role. Host and cache credentials have disjoint allow-lists enforced
// in authMiddleware above, before this coarse admission gate.
// Any authed org user reaching here is a finding from the security audit:
// the routes (admin panel data + host-agent commands) trust the caller to
// only ever be an operator. Forgery → cluster takeover.
app.use('/internal/*', async (c: any, next: any) => {
  const auth = c.get('auth') as AuthCtx;
  // 'host' is admitted here so the agent can drain its command queue, but it
  // reaches only the handful of paths hostConfinement allows (checked in
  // authMiddleware, above) and each of those re-pins it to its own host id via
  // hostSelfGuard. Real admin surfaces under /internal/admin/* stay 'admin'-only
  // because confinement never lets a host credential get this far for them.
  if (auth?.role !== 'admin' && auth?.role !== 'host' && auth?.role !== 'cache') {
    return c.json({ error: 'admin or confined machine credential required' }, 403);
  }
  await next();
});

// IP allowlist + audit hit log for /internal/admin/*. Belt-and-braces on
// top of the role check above: even if an admin session cookie leaks,
// the attacker still has to be on an allowlisted network to use it.
// Set PT_ADMIN_IP_ALLOWLIST="ip1,ip2,cidr/24,..." to activate.
// Empty/unset = no IP gate (current behaviour preserved). The host-agent's
// own /internal/hosts/* + /internal/admin/* doesn't sit behind /internal/admin —
// it lives at /internal/hosts. So narrow this gate to /internal/admin/* only
// to keep host-agent calls from the sandbox hosts working.
app.use('/internal/admin/*', makeAdminGate({ logHits: true }));
if (adminAllowlistEnabled()) {
  console.log('[admin-gate] IP allowlist active for every admin-role request and /api/auth/admin/* (PT_ADMIN_IP_ALLOWLIST set)');
} else {
  console.log('[admin-gate] IP allowlist NOT set (PT_ADMIN_IP_ALLOWLIST empty) — relying on role check only');
}

app.route('/v1/auth/oidc', oidcRoute);  // OIDC trusts + token exchange (oidc/routes.ts)
app.route('/v1/auth', authRoute);
// Discoverability aliases — top-level nouns (/v1/orgs, /v1/api-keys) 308 to
// the canonical /v1/auth/orgs and /v1/auth/api-keys so SDK callers and
// scripts that try the obvious path land on the right thing instead of 404.
// 308 preserves method + body, so a future POST /v1/orgs (create org) is
// also forwarded correctly.
app.all('/v1/orgs', (c: any) => c.redirect('/v1/auth/orgs', 308));
app.all('/v1/orgs/*', (c: any) => c.redirect(c.req.path.replace('/v1/orgs', '/v1/auth/orgs'), 308));
app.all('/v1/api-keys', (c: any) => c.redirect('/v1/auth/api-keys', 308));
app.all('/v1/api-keys/*', (c: any) => c.redirect(c.req.path.replace('/v1/api-keys', '/v1/auth/api-keys'), 308));
// Cross-region routing, in FRONT of the sandbox routes: a request for a
// sandbox another region owns is forwarded before any handler dials a host it
// may not reach. See sandboxRegionRouter in crossRegionProxy.ts.
app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
// Volume mounts of a sandbox live in api/volumes.ts; registered first so the
// /:id/volumes* paths never reach the sandbox catch-alls.
app.route('/v1/sandboxes', sandboxVolumesRoute);
// EXPERIMENTAL agent runs (api/agentRuns.ts): 404 unless Platinum Agents and agent profiles are on for the caller.
app.route('/v1/sandboxes', agentRunsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
// A volume another region holds, addressed by its id, is forwarded there when the
// org follows placement (flags.volumes_follow_placement; volumeRegionRouter in
// crossRegionProxy.ts). `/:id/*` matches the bare id too (GET, PATCH, DELETE).
// After authMiddleware and the scope gate, as the sandbox and browser routers are.
app.use('/v1/volumes/:id/*', volumeRegionRouter);
app.route('/v1/volumes', volumesRoute);
// Volume caches (api/caches.ts): granted per org (limits.org_overrides[org].cacheMaxGiB);
// every route 404s for any other org before a handler or query runs.
app.route('/v1/caches', cachesRoute);
// Git-repo template builds are the apps build primitive (from-git powers apps'
// git source; nothing else uses it). Gate that single route on the org having Apps,
// as every /v1/apps handler is, so it 404s (invisible) for everyone else. The rest of /v1/templates stays open. MUST precede the route.
app.use('/v1/templates/from-git', (c: any, next: any) => appsEnabled(c.get('auth')?.orgId) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/v1/templates', templatesRoute);
// Workers belong to the `cell` runtime, granted per org (runtimeAccess.ts).
app.use('/v1/workers', workersGate);
app.use('/v1/workers/*', workersGate);
app.route('/v1/workers', workersRoute);
// Org secrets — a TOP-LEVEL namespace on purpose, never a subtree of
// /v1/sandboxes. sandboxesRoute is mounted by four dispatch planes and two of
// them (the apps rollout loopback and the apps route loopback) run no scope
// gate at all, so bind/unbind living under it would be reachable with no
// `secrets:use` check. requiredScope() (scopes.ts) already grades
// /v1/secrets/bindings as `use` on this exact path. No feature flag: the
// router 503s as a whole until a keyring (PT_SECRETS_ACTIVE_KID +
// PT_SECRETS_KEY_<KID>) is configured, which is a louder and more debuggable
// "off" than a 404 for a credential surface.
// Ahead of secretsRoute, so `profiles` is never read as a secret id.
app.route('/v1/secrets/profiles', chatgptLoginRoute);
app.route('/v1/secrets/profiles', agentProfilesRoute);
app.route('/v1/secrets', secretsRoute);
app.route('/v1/deploy', deployRoute);
// EXPERIMENTAL on-demand apps (flags.apps_enabled). When the master flag is OFF
// the whole namespace 404s BEFORE any apps handler/service/DB query runs —
// feature invisible, not fingerprintable. Sits after authMiddleware +
// auditSafetyNet, so apps inherit auth/audit/billing for free. Delete these two
// lines + the import + the apps/ module + api/apps.ts + the migration to remove.
app.use('/v1/apps', (c: any, next: any) => cfgBool(K.APPS_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/apps/*', (c: any, next: any) => cfgBool(K.APPS_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
// Ahead of appsRoute, so `projects` is never read as an app's id.
app.route('/v1/apps/projects', appProjectsRoute);

// Before the apps: there `log-targets` would be read as the id of one.
app.route('/v1/apps/log-targets', appLogTargetsRoute);
app.route('/v1/apps', appsRoute);
app.route('/v1/apps', appAlertsRoute);
// EXPERIMENTAL Platinum Agents (flags.agents_enabled, api/agents.ts). Off for
// the caller (globally, or limits.org_overrides[org].agents = false): both
// namespaces 404 before any agents handler, service or query runs.
const agentsGate = (c: any, next: any) => { const a = c.get('auth') as AuthCtx; return agentsEnabled(a.orgId, a.role === 'admin') ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404); };
app.use('/v1/agents', agentsGate);
app.use('/v1/agents/*', agentsGate);
app.route('/v1/agents', agentsRoute);
app.use('/v1/sessions', agentsGate);
app.use('/v1/sessions/*', agentsGate);
app.route('/v1/sessions', sessionsRoute);
// What a session's worker calls (agents/service.ts), authenticated by the
// session's own worker token, not a user credential, so it sits outside /v1/*.
// The flag gate runs first; the route checks the token and the org's switch.
// The worker channel exists while Managed PI is on for anyone; each request is then held to its session's org (agentsEnabled).
app.use('/agent-worker/*', (c: any, next: any) => agentsOnAnywhere() ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/agent-worker/*', jsonBodyCap(() => 40 * 1024 * 1024));
app.route('/agent-worker/v1', agentWorkerRoute);
// Platinum Browsers: 404 before any handler when off for the caller (browsersGate).
app.use('/v1/browsers', browsersGate);
app.use('/v1/browsers/*', browsersGate);
// A browser another region holds is forwarded there, as a sandbox is (crossRegionProxy.ts).
app.use('/v1/browsers/:id/*', browserRegionRouter);
app.route('/v1/browsers', browsersRoute);
// Live links and the handoff (browsers/live.ts), behind the same gate.
app.route('/v1/browsers', browserLiveRoute);
// Runners: GitHub Actions jobs on sandboxes. runners.enabled off: every route
// 404s. On: all but the label catalog answer 503 until the runner GitHub App
// is configured.
// Named runner caches (runners/apiCaches.ts): ahead of /v1/runners, whose routes need the GitHub App.
app.route('/v1/runners/caches', runnerCachesRoute);
// The org's live runner counts (api/runnerCaches.ts): also what another region's runner create asks.
app.route('/v1/runners/live', runnerLiveRoute);
app.route('/v1/runners', runnersRoute);
// Inference: the global flag or the org's `inference` override (config.ts inferenceEnabled).
const inferenceGate = (c: any, next: any) => inferenceEnabled((c.get('auth') as AuthCtx).orgId) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
app.use('/v1/inference', inferenceGate);
app.use('/v1/inference/*', inferenceGate);
app.route('/v1/inference', inferenceRoute);
app.route('/v1/webhooks', webhooksRoute);
app.route('/v1/billing', billingRoute);  // prepaid credits + Stripe checkout + usage roll-up
app.route('/v1/referrals', referralsRoute); // the Referrals screen and payout requests (session only)
app.route('/v1/admin', clusterRoute);   // super-admin only — host fleet management
app.route('/v1/admin', cacheNodesAdminRoute); // super-admin only — cache fleet enrollment/lifecycle
app.route('/v1/audit', auditRoute);     // org-facing audit log (owner/admin)

// SDK compatibility endpoints carry their own header-aware authentication and
// deliberately sit outside /v1/* middleware. Their internal dispatcher still
// applies scopes, spend limits, and audit safeguards before native operations.
//
// Soft-delete gate for the whole compat surface. These planes route around the
// /v1 middleware, and only the handful of native handlers with their own inline
// creditGate check were refusing a deleted tenant — so auto-stop, exec, file
// writes, expose and the rest stayed open on an org that answers 410 on every
// equivalent native call. Placing it at the mounts (rather than in the internal
// dispatcher) covers the routes that write directly instead of dispatching.
// Resolution is the shared compat resolver, so behaviour matches each vendor's
// header handling; an unauthenticated request falls through to the router's own
// 401 rather than being told anything about the org.
const compatTombstoneGate = (vendor: 'e2b' | 'daytona') => async (c: any, next: any) => {
  const m = c.req.method;
  if (m === 'GET' || m === 'HEAD' || m === 'DELETE') return next();
  let auth: AuthCtx | null = null;
  try { auth = await authenticateCompat(c.req.raw, vendor); } catch { return next(); }
  if (auth && auth.role !== 'admin' && await isOrgTombstoned(auth.orgId)) {
    return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  }
  // Suspension rides along for the same reason the tombstone does: this plane
  // routes around the /v1 middleware entirely, so a freeze that only lived there
  // would be a freeze any tenant could step around by switching SDKs.
  if (auth && auth.role !== 'admin') {
    const susp = await getOrgSuspension(auth.orgId);
    if (susp) {
      return c.json({
        error: `this organization is suspended: ${susp.reason}`,
        code: 'organization_suspended',
        reason: susp.reason,
        expiresAt: susp.expiresAt.toISOString(),
      }, 403);
    }
  }
  return next();
};
app.use('/api/e2b',   (c: any, next: any) => cfgBool(K.COMPAT_E2B_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/e2b/*', (c: any, next: any) => cfgBool(K.COMPAT_E2B_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.all('/api/e2b/envd/:id/*', (c: any) => {
  const shortId = c.req.param('id');
  return handleEnvdRequest(c.req.raw, shortId, `/api/e2b/envd/${shortId}`);
});
app.use('/api/e2b/*', compatTombstoneGate('e2b'));
// The /v1 JSON cap for the compat planes' JSON routes: they are mounted
// outside /v1/*, so their c.req.json() parsed up to Bun's 128 MiB request cap.
// (Their uploads and envd RPC messages are bounded in compat/core/uploadBody.ts.)
for (const p of ['/api/e2b/*', '/api/daytona/*', '/sandbox/*', '/toolbox/*']) app.use(p, jsonBodyCap());
app.route('/api/e2b', e2bControlPlane);

app.use('/api/daytona/sandbox',   (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/sandbox/*', (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/toolbox/*', (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/*', compatTombstoneGate('daytona'));
// The SDKs read GET <base>/config before getMetrics(); see compat/daytona/config.ts.
app.get('/api/daytona/config', (c: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED)
  ? daytonaConfig(c) : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/api/daytona/sandbox', daytonaCompatRoute);
app.route('/api/daytona/toolbox', daytonaToolboxRoute);

// Root aliases preserve the exact paths used when an SDK is configured with
// the control-plane origin rather than the explicit /api/daytona base path.
app.use('/sandbox',    (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/sandbox/*',  (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/toolbox/*',  (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/sandbox/*', compatTombstoneGate('daytona'));
app.use('/toolbox/*', compatTombstoneGate('daytona'));
app.route('/sandbox', daytonaCompatRoute);
app.route('/toolbox', daytonaToolboxRoute);

// Cloud-browser SDK compatibility (compat/browsers): the Browserbase and Steel APIs at
// /compat/<vendor>/v1/ paths, each behind flags.compat_<vendor>_enabled. Every vendor call becomes
// /v1/browsers requests sent through this app in-process (internalRequest.ts), so the /v1
// middleware (scopes, suspension, soft-delete, spend gates, regions, audit) applies unchanged.
mountBrowserCompat(app, (req) => app.fetch(req));

// Identity probe — UI uses this to know what the current token is allowed
// to do (admin vs org), pick which buttons to render, etc. It also says where
// this caller's creates that name no region land (create_region,
// browser_create_region, image_create_region; createRegion.ts), so the SDK can
// send a first burst of them straight to that region's API host. Each is left
// out when not known.
app.get('/v1/me', async (c) => {
  const auth = c.get('auth');
  const regions = await createRegionsFor(auth, {}, imageCreateCallerOf(c));
  return c.json({ orgId: auth.orgId, role: auth.role, userId: auth.userId, orgRole: auth.orgRole, ...regions });
});

// Region list — drives the region dropdown on spawn/template UIs. Returns
// PUBLIC regions (eu-west, …) with ready-host counts AGGREGATED across the
// datacenters they pool (+ the DC breakdown for transparency), so users pick a
// public region, never a raw datacenter code. Only regions with ≥1 ready host
// are returned (can't pick one the scheduler can't serve). Auth like /v1.
app.get('/v1/regions', async (c) => {
  const { sql: sqlExpr } = await import('drizzle-orm');
  const { cpuAllocRatio, hostCpuRefusePct } = await import('./scheduler');
  const ratio = cpuAllocRatio();
  const refuse = hostCpuRefusePct();
  // We compute an AVAILABLE-host count per DC purely to decide, server-side,
  // whether a public region is selectable at all — a host that would pass
  // placement for a minimal (1 vCPU / 512 MB) sandbox right now: ready,
  // CP-reachable, fresh heartbeat, under the cpu-refuse saturation gate, and not
  // capacity-full. Mirrors the scheduler's cand WHERE so the picker never offers
  // a region we'd then 503 on. This count (and the raw datacenter codes) NEVER
  // leave the server: the client response below exposes only { region, label,
  // gpuAvailable } — how many hosts we run, and in which datacenters, is not the
  // customer's business. Operators see real numbers via /internal/admin/*.
  const r = await db.execute(sqlExpr`
    SELECT region AS dc,
           COUNT(*) FILTER (
             WHERE state = 'ready'
               AND COALESCE(proxy_reachable, true)
               AND extract(epoch from now() - last_heartbeat) < 30
               AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${refuse}
               AND (cpu_total * ${ratio}::float8 - cpu_allocated) >= 1
               AND (ram_total_mb - ram_allocated_mb) >= 512
           )::int AS hosts,
           COUNT(*) FILTER (WHERE state = 'ready')::int AS ready_hosts,
           COALESCE(SUM(gpu_total)     FILTER (WHERE state='ready' AND COALESCE(proxy_reachable,true)), 0)::int AS gpu_total,
           COALESCE(SUM(gpu_allocated) FILTER (WHERE state='ready' AND COALESCE(proxy_reachable,true)), 0)::int AS gpu_allocated
      FROM hosts
     WHERE region IS NOT NULL
     GROUP BY region
  `);
  const byDc = new Map((r as any[]).map((x) => [x.dc, x]));
  const out = listRegions().flatMap((reg) => {
    // Sum the region's DCs only to gate selectability + advertise GPU as a
    // boolean. We intentionally return NO host/DC counts and NO raw DC codes.
    let available = 0, gpuTotal = 0;
    for (const dc of reg.datacenters) {
      const x = byDc.get(dc);
      available += x?.hosts ?? 0;
      gpuTotal  += x?.gpu_total ?? 0;
    }
    if (available <= 0) return []; // no placeable host right now → hide the region
    return [{ region: reg.key, label: reg.label, gpuAvailable: gpuTotal > 0 }];
  });
  // `hosts` is a REGIONAL table, so the loop above can only see THIS region's
  // capacity and hides every other region as "no placeable host". A caller on
  // us-east was offered us-east and nothing else, and a caller on EU the
  // reverse — the picker showed whichever control plane the client happened to
  // reach, which is precisely the abstraction a caller should never see. Ask
  // the siblings for their own answer and merge.
  //
  // Unlike the list endpoints this is NOT opt-in: a region picker that is
  // silently half the fleet is wrong by default, not on request. A sibling that
  // does not answer is simply absent — the same thing the caller saw before,
  // never an error on a cheap endpoint.
  // A REGION THIS ORG HAS NOT BEEN GRANTED IS NOT OFFERED. The loop above says
  // what this control plane could place; the grant says what this caller should
  // be placed on. The home region needs no grant, so every caller that existed
  // before the second region sees exactly what it saw before.
  //
  // This is the same list the create path enforces (orgMayUseRegion), so the
  // picker cannot offer something the next call refuses — a picker that lies is
  // worse than one that is short.
  const rauth = c.get('auth');
  const merged = await mergeSiblingRegions(c, out);
  const visible = isCrossOrgActor(rauth)
    ? merged
    : merged.filter((r: any) => orgMayUseRegion(rauth?.orgId, r.region));
  // api_url: the API host that serves each region, the same origin a sandbox
  // row carries (apiOriginForRegion). The SDKs read it to send a create naming
  // a region, and every later call about a resource there, straight to that
  // host instead of through this one. Computed here for every row, a sibling's
  // included, so one control plane's map answers and a sibling that predates
  // the field cannot leave a row without it.
  return c.json(visible.map((r: any) => ({ ...r, api_url: apiOriginForRegion(r.region) })));
});

// Cluster GPU capacity summary — used by the dashboard to show users what's
// available before they pick gpus>0, and what each model costs. One row per GPU host; requires auth like the rest of /v1.
app.get('/v1/gpu/capacity', async (c) => {
  const { sql: sqlExpr } = await import('drizzle-orm');
  const { LISTS_GPUS_SQL } = await import('./scheduler');
  const { gpuCapacityModels, gpusFree } = await import('./gpuPricing');
  const rows = await db.execute(sqlExpr`
    SELECT gpu_total, gpu_allocated, metadata->'gpus' AS gpus
      FROM hosts
     WHERE state = 'ready' AND ${LISTS_GPUS_SQL} -- the hosts a GPU create can be placed on (scheduler.ts gpuRoom)
  `);
  const hosts = rows as unknown as Array<{ gpus: unknown; gpu_total: number; gpu_allocated: number }>;
  const gpuTotal = hosts.reduce((n, h) => n + h.gpu_total, 0);
  const gpuAllocated = hosts.reduce((n, h) => n + h.gpu_allocated, 0);
  // GPU *units* free/total is a legit sizing signal; the host COUNT is fleet
  // topology and is deliberately not returned to clients.
  return c.json({ gpuTotal, gpuAllocated, gpuFree: gpusFree(hosts), models: gpuCapacityModels(hosts) });
});

// Fleet-wide capacity for ALL resources, not just GPU. Used by the spawn-modal
// so users see "12 GiB free RAM of 256 GiB · 28 CPU free of 240" before they
// pick a shape. Returns BOTH the ticket-aware free pool (cpu_total uses the
// overcommit multiplier) AND the max-per-sandbox cap on each host — that cap
// is what scheduler.refusePlacement compares to, so a user who knows the
// largest single-host slot can size accordingly.
// Registered sandbox runtimes (base layer — see src/runtimes.ts). Lets SDKs/UI
// discover which execution backends exist and which are bootable today.
// A runtime the caller's org cannot create is not listed.
app.get('/v1/runtimes', (c) => c.json({ runtimes: orgRuntimes((c.get('auth') as AuthCtx | undefined)?.orgId) }));


app.get('/v1/capacity', async (c) => {
  // Aggregate free/total + max-single-host slot are legit sizing signals; the
  // host COUNT is topology we don't hand to customers (operators read it from
  // /internal/admin/capacity.json). See publicCapacity.ts for what each number
  // means — they are the scheduler's own admission predicates.
  const { publicCapacity } = await import('./publicCapacity');
  return c.json(await publicCapacity());
});

// (GET /v1/billing/usage moved into the /v1/billing router — see src/api/billing.ts)

// Prometheus exposition format. Gated on the ADMIN_TOKEN: it exposes per-host
// public IPs + fleet/billing intel, yet CP :3000 has NO host firewall and is ALSO
// reachable via Caddy :443 (api.platinum.dev/metrics) — so the "behind a private
// net" assumption never held (verified: both vectors returned 200 unauthenticated).
// A network ACL on :3000 can't cover the Caddy vector; gating in-app does, on every
// path. /health + /status stay public (status page). A scraper passes the admin
// token; there's no external monitor today, so this breaks nothing.
app.get('/metrics', async (c) => {
  const who = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
  if (who?.role !== 'admin') return c.text('# /metrics requires the admin token\n', 401);
  const {
    hosts: hostsT,
    sandboxes: sbxT,
    hostCommands: hcT,
  } = await import('./db/schema');
  const { sql: sqlExpr } = await import('drizzle-orm');
  const one = async (q: any) => (((await db.execute(q)) as any[])[0] ?? {}) as Record<string, any>;
  // EVERY DATABASE READ OF THE SCRAPE, CONCURRENTLY AND ONCE (metricsQueries.ts).
  //
  // These ran one after another, so a scrape cost the SUM of their latencies and
  // every concurrent scraper paid it again. Now each is a named task, at most
  // METRICS_QUERY_LIMIT in flight, and a scrape arriving while a read is running
  // joins that read. Nothing outlives the read: the next scrape reads afresh.
  // Each task's duration is published as platinum_metrics_query_seconds.
  //
  // The two reads that cost ~9 s each on prod -- the last hour's usage µ$ and the
  // oldest unsettled storage watermark -- are not here at all: the uptime
  // sampler computes them once per cycle (billingCycleGauges.ts).
  //
  // A fleet or per-host read that throws fails the scrape, as it did when they
  // were serial; the region, volume, runner, guard and health reads never throw.
  const reads = await joinInFlight('metrics', () => runMetricsQueries({
    hosts_healthy: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${hostsT} WHERE last_heartbeat > NOW() - INTERVAL '60 seconds') AS hosts_healthy`),
    hosts_total: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${hostsT}) AS hosts_total`),
    sandboxes_running: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'running' AND deleted_at IS NULL) AS sandboxes_running`),
    sandboxes_stopped: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'stopped' AND deleted_at IS NULL) AS sandboxes_stopped`),
    sandboxes_archived: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'archived' AND deleted_at IS NULL) AS sandboxes_archived`),
    sandboxes_failed: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'failed-start' AND deleted_at IS NULL) AS sandboxes_failed`),
    // Cells, separately. aec_sandboxes counts every runtime together, so a
    // fleet could go from zero cells to hundreds without a single series
    // moving — there is nothing to build a dashboard on.
    cells_running: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${sbxT}
        WHERE runtime = 'cell' AND state = 'running' AND deleted_at IS NULL) AS cells_running`),
    // The durability one. An org with exactly ONE running cell on a host has
    // no peer, so its durable writes ride the BUCKET (~90 ms, surviving only
    // object storage) instead of the fleet (~4 ms, surviving a lost microVM).
    // Same predicate as peerGroups.ts, which drops these groups, and as
    // cellPairingWatch.ts, which alerts on them: the alert says WHEN, this
    // says HOW MANY, and a dashboard needs the second.
    cells_unpaired: () => one(sqlExpr`SELECT
      (SELECT COALESCE(count(*)::int, 0) FROM (
         SELECT 1 FROM ${sbxT}
          WHERE runtime = 'cell' AND state = 'running' AND deleted_at IS NULL
            AND host_id IS NOT NULL AND org_id IS NOT NULL
            -- The SAME ten-minute grace cellPairingWatch applies. Without it
            -- the gauge counts a cell whose partner is still provisioning, so
            -- it spikes on every pair creation and disagrees with the alert
            -- about the same fleet at the same instant. Verified against a
            -- seeded database: a 2-minute-old lone cell made this read 3 while
            -- the alert reported 2.
            AND started_at IS NOT NULL
            AND started_at < NOW() - INTERVAL '10 minutes'
          GROUP BY host_id, org_id, worker HAVING count(*) = 1
       ) unpaired) AS cells_unpaired`),
    commands_pending: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'pending') AS commands_pending`),
    commands_in_progress: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'in_progress') AS commands_in_progress`),
    commands_failed: () => one(sqlExpr`SELECT
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'failed') AS commands_failed`),
    commands_oldest_in_progress: () => one(sqlExpr`SELECT
      (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int, 0)
         FROM ${hcT} WHERE status = 'in_progress') AS commands_oldest_in_progress_age_s`),
    // ledgerGuardReport() serves a CACHE. Nothing refreshes it on its own — the
    // probe is driven by ledgerDedupReady, which only the Stripe money path
    // calls, so on a quiet control plane the gauge would report the state at
    // boot for ever and an index that stopped enforcing at 03:00 would still
    // read healthy. Driving the predicate here re-probes on its own 60s TTL: at
    // most one catalogue query per minute regardless of scrape interval. The
    // report is read below, after this has settled.
    ledger_guard: () => ledgerDedupReady().catch(() => {}),
    // The lag/size query reads catalogue estimates (reltuples) rather than
    // counting rows: a count(*) over billing_events is a full scan of the
    // largest table in the database, on a scrape interval. It lives in
    // billingHealth.ts behind a 30s cache; see that module for what it no
    // longer computes and why.
    billing_health: () => readBillingHealth(db),
    region_health: () => regionHealthLines(),
    // Volumes v1: unflushed mounts, merge backlog and parked jobs, commit.json
    // lag, and the GC passes' age. A failing query drops the block, never the scrape.
    volumes: () => import('./vol/gc').then((m) => m.volumeMetricsLines()).catch((e: any) => {
      console.warn(`[metrics] volume gauges: ${e?.message ?? e}`);
      return [] as string[];
    }),
    // Per-host live CPU% + load1 + capacity ratios. One line per host gives the
    // operator the only signal that distinguishes "sold a lot of tickets" from
    // "passengers are actually flying" — without it the scheduler-refusal at
    // PT_HOST_CPU_REFUSE_PCT is invisible until you check the DB.
    hosts_detail: async () => (await db.execute(sqlExpr`
      SELECT id, public_ip, state, cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb,
             COALESCE((metadata->>'cpu_used_pct')::float, -1) AS cpu_used_pct,
             COALESCE((metadata->>'mem_used_pct')::float, -1) AS mem_used_pct,
             COALESCE((metadata->>'load1')::float, -1)        AS load1,
             extract(epoch from now() - last_heartbeat)::int  AS hb_age_s
        FROM ${hostsT}
       WHERE state <> 'lost'
    `)) as any[],
    // Runners (runners/ops/metrics.ts): its own registry; a failed read leaves the rest of the scrape whole.
    runners: () => renderRunnerMetrics().catch((e) => `# runners metrics unavailable: ${String(e?.message ?? e).replace(/\n/g, ' ').slice(0, 200)}\n`),
  }));
  const m: Record<string, any> = Object.assign({},
    reads.hosts_healthy, reads.hosts_total,
    reads.sandboxes_running, reads.sandboxes_stopped, reads.sandboxes_archived, reads.sandboxes_failed,
    reads.cells_running, reads.cells_unpaired,
    reads.commands_pending, reads.commands_in_progress, reads.commands_failed, reads.commands_oldest_in_progress);
  // Computed by the uptime sampler, not by this scrape. null in a process that
  // does not run the sampler: the two sample lines are then omitted.
  const cycle = billingCycleGauges();
  // ── billing health ────────────────────────────────────────────────────────
  // Bounded cardinality by construction: fleet totals, never a series per
  // organization. Everything here answers a question an operator currently has
  // no way to ask — how far behind settlement is, how much work is buffered in
  // process memory that a crash would lose, whether the replay guard is
  // enforcing, and whether the accounting still adds up.
  //
  // The lag/size query reads catalogue estimates (reltuples) rather than
  // counting rows: a count(*) over billing_events is a full scan of the largest
  // table in the database, on a scrape interval. It lives in billingHealth.ts
  // behind a 30s cache so the monitoring cost stops scaling with the scrape
  // rate; see that module for what it no longer computes and why.
  const meter = requestMeterDiagnostics();
  const proxyMeter = sandboxProxyMeteringDiagnostics();
  const runtimeMemory = readHeap();
  const responseStreams = responseStreamDiagnostics();
  const bodyTransfers = bodyBudgetStats();
  const proxyResponses = proxyAdmissionStats();
  const proxyWebSockets = proxyWebSocketStats();
  const staticStreams = staticStreamStats();
  const holds = sandboxHoldStats();
  const orgGate = spendGateDiagnostics();
  const userGate = userSpendGateDiagnostics();
  // Read after ledger_guard above has driven the probe.
  const guard = ledgerGuardReport();
  const bhm = reads.billing_health;
  const sampler = billingSamplerCounters();
  const volApi = volApiTotals();
  // A SNAPSHOT of the leader's last sentinel scan — no queries on the scrape
  // path. The three checks behind it are bounded but they are still three
  // statements against the accounting tables, and running them per scrape would
  // put the monitoring cost back on an interval nobody here chooses.
  const sentinel = sentinelReport();
  // A SNAPSHOT of this process's shadow-export state. No queries on the scrape
  // path: the backlog is sampled on its own interval by the sampler that every
  // process runs, and reconciliation reports what its last sweep found.
  const ux = usageExportDiagnostics();
  const rsum = sentinel.summary;

  const regionLines = reads.region_health;
  const volLines = reads.volumes;
  const perHost = reads.hosts_detail;
  const hostLines: string[] = [
    `# HELP aec_host_cpu_used_pct Live host CPU utilisation % from /proc/stat (host-agent heartbeat). -1 = no recent sample.`,
    `# TYPE aec_host_cpu_used_pct gauge`,
  ];
  // The MEASURED memory number the placement gate refuses on. Exported because
  // the first refusal this gate causes has to be explainable from outside the
  // DB: without it an operator sees an unplaceable host, a fresh heartbeat and
  // no reason anywhere. -1 = the agent on that host predates the field, which is
  // NOT the same as 0 and must not be graphed as an empty host.
  const memLines: string[] = [
    `# HELP aec_host_mem_used_pct Live host memory pressure %, (1 - MemAvailable/MemTotal)*100 from the host-agent heartbeat — reclaimable page cache is NOT counted as used. Placement is refused above overcommit.host_ram_refuse_pct. -1 = no recent sample.`,
    `# TYPE aec_host_mem_used_pct gauge`,
  ];
  const allocLines: string[] = [
    `# HELP aec_host_cpu_alloc_ratio Declared vCPU / advertised vCPU (ticket utilization, 0-1)`,
    `# TYPE aec_host_cpu_alloc_ratio gauge`,
  ];
  const loadLines: string[] = [
    `# HELP aec_host_load1 1-minute load average from host-agent heartbeat. -1 = unknown.`,
    `# TYPE aec_host_load1 gauge`,
  ];
  const hbLines: string[] = [
    `# HELP aec_host_heartbeat_age_s Seconds since the host-agent's last heartbeat`,
    `# TYPE aec_host_heartbeat_age_s gauge`,
  ];
  for (const r of perHost as any[]) {
    const lbl = `{host_id="${r.id}",ip="${r.public_ip}"}`;
    hostLines.push(`aec_host_cpu_used_pct${lbl} ${r.cpu_used_pct}`);
    memLines.push(`aec_host_mem_used_pct${lbl} ${r.mem_used_pct}`);
    const ratio = r.cpu_total > 0 ? (r.cpu_allocated / r.cpu_total).toFixed(3) : '0';
    allocLines.push(`aec_host_cpu_alloc_ratio${lbl} ${ratio}`);
    loadLines.push(`aec_host_load1${lbl} ${r.load1}`);
    hbLines.push(`aec_host_heartbeat_age_s${lbl} ${r.hb_age_s ?? -1}`);
  }
  const gateBatches = {
    admit: (await import('./spawnInflightGate')).admitBatchCounters(),
    reserve: (await import('./scheduler')).reservationBatchCounters(),
    // flags.sandbox_pool_batch_claim (sandboxPool.ts claimBatch): the warm pool's claims, same families.
    pool_claim: (await import('./sandboxPool')).claimBatchCounters(),
  };
  // flags.create_reserve_setwise (scheduler.ts reservationSetwise): the reservation batches applied as one statement.
  const reserveSetwise = (await import('./scheduler')).reservationSetwiseCounters();
  const capacityFolds = (await import('./scheduler')).capacityFoldStats;
  // flags.delete_pool_share (deletePoolShare.ts): deletes holding a slot, waiting for one, and those that waited.
  const dps = await import('./deletePoolShare');
  const lines = [
    `# HELP aec_hosts_healthy Number of hosts heartbeating in the last 60s`,
    `# TYPE aec_hosts_healthy gauge`,
    `aec_hosts_healthy ${m.hosts_healthy ?? 0}`,
    `# HELP aec_hosts_total Number of hosts ever registered`,
    `# TYPE aec_hosts_total gauge`,
    `aec_hosts_total ${m.hosts_total ?? 0}`,
    `# HELP aec_sandboxes Sandbox count by state`,
    `# TYPE aec_sandboxes gauge`,
    `aec_sandboxes{state="running"} ${m.sandboxes_running ?? 0}`,
    `aec_sandboxes{state="stopped"} ${m.sandboxes_stopped ?? 0}`,
    `aec_sandboxes{state="archived"} ${m.sandboxes_archived ?? 0}`,
    `aec_sandboxes{state="failed-start"} ${m.sandboxes_failed ?? 0}`,
    `# HELP aec_cells_running Running sandboxes on the cell runtime`,
    `# TYPE aec_cells_running gauge`,
    `aec_cells_running ${m.cells_running ?? 0}`,
    `# HELP aec_cells_unpaired Running cells with no peer on their host — their durable writes ride the bucket (~90ms) instead of the fleet (~4ms), surviving object storage only`,
    `# TYPE aec_cells_unpaired gauge`,
    `aec_cells_unpaired ${m.cells_unpaired ?? 0}`,
    `# HELP aec_commands Host commands by status`,
    `# TYPE aec_commands gauge`,
    `aec_commands{status="pending"} ${m.commands_pending ?? 0}`,
    `aec_commands{status="in_progress"} ${m.commands_in_progress ?? 0}`,
    `aec_commands{status="failed"} ${m.commands_failed ?? 0}`,
    `# HELP aec_commands_oldest_in_progress_age_s Seconds since the oldest in_progress command's created_at. Climbs when host-agents wedge or restore hangs.`,
    `# TYPE aec_commands_oldest_in_progress_age_s gauge`,
    `aec_commands_oldest_in_progress_age_s ${m.commands_oldest_in_progress_age_s ?? 0}`,
    `# HELP aec_billing_micros_last_hour Total billed micros across all orgs in the last hour, as of the uptime sampler's last cycle. Only the process running the sampler (the region leader) reports it: 0 there until its first cycle after boot, absent on every other process.`,
    `# TYPE aec_billing_micros_last_hour counter`,
    ...(cycle ? [`aec_billing_micros_last_hour ${cycle.microsLastHour}`] : []),
    // ── volume S3 API and shared volume file API (vol/volApiStats.ts) ──────
    `# HELP platinum_vol_s3_answers_total Volume S3 API answers this process has sent. alert-cron's vol_s3_5xx_rate reads the same counts per minute from region_state.`,
    `# TYPE platinum_vol_s3_answers_total counter`,
    `platinum_vol_s3_answers_total ${volApi.s3}`,
    `# HELP platinum_vol_s3_errors_total Volume S3 API answers that were 5xx, a 503 SlowDown throttle and a 501 excluded.`,
    `# TYPE platinum_vol_s3_errors_total counter`,
    `platinum_vol_s3_errors_total ${volApi.s3err}`,
    `# HELP platinum_vol_sharedfs_calls_total Calls from this process to the shared volume file API, by outcome (unreachable: no answer or timed out; failed: the service answered a failure; busy: volume_busy).`,
    `# TYPE platinum_vol_sharedfs_calls_total counter`,
    `platinum_vol_sharedfs_calls_total{outcome="ok"} ${volApi.sfsOk}`,
    `platinum_vol_sharedfs_calls_total{outcome="unreachable"} ${volApi.sfsUnreachable}`,
    `platinum_vol_sharedfs_calls_total{outcome="failed"} ${volApi.sfsFailed}`,
    `platinum_vol_sharedfs_calls_total{outcome="busy"} ${volApi.sfsBusy}`,
    // ── billing settlement, admission and accounting health ────────────────
    `# HELP platinum_billing_oldest_unsettled_compute_s Age of the oldest unsettled compute watermark on a live sandbox with a billable cpu/ram shape. MAX_SAMPLE_SECS caps what ONE cycle bills, but the watermark now advances only to the instant billed, so a backlog drains at ~15x wall-clock instead of being forgiven. A climb is deferred revenue and a settlement-latency problem; only platinum_billing_forgiven_secs_total is revenue actually written off.`,
    `# TYPE platinum_billing_oldest_unsettled_compute_s gauge`,
    `platinum_billing_oldest_unsettled_compute_s ${Number(bhm.oldest_unsettled_compute_s ?? 0)}`,
    `# HELP platinum_billing_oldest_unsettled_storage_s Age of the oldest unsettled STORAGE watermark, including sandboxes in 'stopped' — whose rootfs still accrues while the compute gauge above cannot see them at all. Read by the uptime sampler each cycle and aged by wall-clock since. Only the process running the sampler (the region leader) reports it: 0 there until its first cycle after boot, absent on every other process.`,
    `# TYPE platinum_billing_oldest_unsettled_storage_s gauge`,
    ...(cycle ? [`platinum_billing_oldest_unsettled_storage_s ${cycle.oldestUnsettledStorageS}`] : []),
    `# HELP platinum_billing_sample_cycles_total Uptime-sampler cycles this process has completed. Denominator for the batch-stop rate below.`,
    `# TYPE platinum_billing_sample_cycles_total counter`,
    `platinum_billing_sample_cycles_total ${sampler.cycles}`,
    `# HELP platinum_billing_sample_batch_stops_total Cycles that exhausted the per-cycle batch budget with candidates still unread. The unread tail is settled on a later cycle, so this is settlement latency rather than lost revenue — but it means the fleet has outgrown one cycle's scan.`,
    `# TYPE platinum_billing_sample_batch_stops_total counter`,
    `platinum_billing_sample_batch_stops_total ${sampler.batchStops}`,
    `# HELP platinum_billing_capped_intervals_total Intervals clamped to MAX_SAMPLE_SECS. Deferred (the watermark advances only to the instant billed), not destroyed.`,
    `# TYPE platinum_billing_capped_intervals_total counter`,
    `platinum_billing_capped_intervals_total ${sampler.cappedIntervals}`,
    `# HELP platinum_billing_forgiven_secs_total Metered seconds DELIBERATELY written off because a sandbox was further behind than billing.max_arrears_secs. The only place this system destroys billable time. Any increase is a money decision and should be read alongside platinum_billing_forgiven_sandboxes_total.`,
    `# TYPE platinum_billing_forgiven_secs_total counter`,
    `platinum_billing_forgiven_secs_total ${sampler.forgivenSecs}`,
    `# HELP platinum_billing_forgiven_sandboxes_total Sandboxes that carried such a write-off.`,
    `# TYPE platinum_billing_forgiven_sandboxes_total counter`,
    `platinum_billing_forgiven_sandboxes_total ${sampler.forgivenSandboxes}`,
    `# HELP platinum_request_meter_backlog Requests captured in PROCESS MEMORY and not yet settled. An abrupt termination loses exactly this (see #933), so it is the size of the accepted data-loss window, not a queue depth.`,
    `# TYPE platinum_request_meter_backlog gauge`,
    `platinum_request_meter_backlog{state="active"} ${meter.active}`,
    `platinum_request_meter_backlog{state="pending"} ${meter.pending}`,
    `platinum_request_meter_backlog{state="reserved"} ${meter.reserved}`,
    `# HELP platinum_request_meter_streams Hourly request streams held in memory, and how many are in backoff.`,
    `# TYPE platinum_request_meter_streams gauge`,
    `platinum_request_meter_streams{state="total"} ${meter.streams}`,
    `platinum_request_meter_streams{state="failing"} ${meter.failingStreams}`,
    // Saturation is only legitimate while idle == 0. Refusing admissions with
    // total at its cap AND idle above zero means reclamation has stopped, which
    // is an outage (503s on the sandbox proxy) rather than backpressure.
    `platinum_request_meter_streams{state="idle"} ${meter.idle}`,
    `platinum_request_meter_streams{state="capacity"} ${requestMeterStreamCapacity}`,
    `# HELP platinum_request_meter_reclaimed_total Idle, fully settled streams dropped to admit new ones. A rising rate at the cap is reclamation working; a flat one at the cap is not.`,
    `# TYPE platinum_request_meter_reclaimed_total counter`,
    `platinum_request_meter_reclaimed_total ${meter.reclaimed}`,
    `# HELP platinum_request_meter_oldest_ms Age of the oldest unsettled capture in memory.`,
    `# TYPE platinum_request_meter_oldest_ms gauge`,
    `platinum_request_meter_oldest_ms ${meter.oldestMs}`,
    `# HELP platinum_request_meter_admissions_total Settlement attempts, and requests refused because the in-memory backlog hit its cap.`,
    `# TYPE platinum_request_meter_admissions_total counter`,
    `platinum_request_meter_admissions_total{outcome="attempted"} ${meter.attempts}`,
    `platinum_request_meter_admissions_total{outcome="rejected"} ${meter.rejected}`,
    `# HELP platinum_request_meter_legacy_edge_responses_total Unmarked or invalid edge replies skipped during compatibility rollout.`,
    `# TYPE platinum_request_meter_legacy_edge_responses_total counter`,
    `platinum_request_meter_legacy_edge_responses_total ${proxyMeter.ambiguousLegacyEdgeResponses}`,
    // The CP's leg to each host edge: in clear or TLS, and TLS failures (edgeTls.ts, flags.edge_tls).
    ...edgeLegMetricLines(),
    ...sharedfsTlsMetricLines(),
    // ── shadow usage export ───────────────────────────────────────────────
    // Every series here is a fleet total or a fixed-value label. Organization,
    // user, sandbox, period and event id never appear: a per-tenant label set
    // is unbounded cardinality and publishes the customer list into whatever
    // scrapes this. The identifiers an operator needs to act on a mismatch are
    // in the reconcile log line and behind the admin token, not in a gauge.
    //
    // ALERT ON, in rough order of how much they mean:
    //   platinum_usage_export_sampler_age_s > 3x the sample interval, or -1,
    //     ON A PROCESS WHERE platinum_usage_export_enabled{gate="capture"} IS 1.
    //     The sampler only probes while capture is on, so -1 with capture off
    //     is the correct idle state and not an alert. With capture on it means
    //     the backlog ceiling is not being enforced in THIS process, and the
    //     outbox can grow without bound in the table the settlement transaction
    //     writes to.
    //   platinum_usage_export_reconcile_age_s > 3x the sweep interval, or -1
    //     with the flag on: nothing is proving the export is correct, and a
    //     silent drop looks exactly like a healthy fleet.
    //   platinum_usage_export_reconcile_periods{status="mismatch"} > 0:
    //     the aggregator disagrees with committed native usage.
    //   platinum_usage_export_oldest_pending_s climbing past the sweep's
    //     settlement delay: delivery is falling behind, and periods will start
    //     reporting `pending` rather than a verdict.
    //   platinum_usage_export_rows{state="quarantined"} > 0: a human has to
    //     resolve a payload the aggregator will never accept.
    //   platinum_usage_export_drained == 0 for consecutive scrapes: ticks are
    //     hitting their drain budget, i.e. the backlog is growing.
    `# HELP platinum_usage_export_rows Shadow usage rows this process last measured, by state. pending is bounded by the probe's ceiling, so it is a floor once platinum_usage_export_probe_capped is 1.`,
    `# TYPE platinum_usage_export_rows gauge`,
    `platinum_usage_export_rows{state="pending"} ${ux.pending}`,
    `platinum_usage_export_rows{state="quarantined"} ${ux.quarantined}`,
    `# HELP platinum_usage_export_probe_capped 1 when the bounded backlog probe stopped at its limit, so the pending gauge is a floor rather than a count.`,
    `# TYPE platinum_usage_export_probe_capped gauge`,
    `platinum_usage_export_probe_capped ${ux.pendingCapped ? 1 : 0}`,
    `# HELP platinum_usage_export_oldest_pending_s Age of the oldest undelivered shadow usage row.`,
    `# TYPE platinum_usage_export_oldest_pending_s gauge`,
    `platinum_usage_export_oldest_pending_s ${ux.oldestPendingSec}`,
    `# HELP platinum_usage_export_ceiling Configured undelivered-row ceiling, and whether this process is currently shedding capture because of it.`,
    `# TYPE platinum_usage_export_ceiling gauge`,
    `platinum_usage_export_ceiling ${ux.ceiling}`,
    `# HELP platinum_usage_export_shedding 1 when THIS process is skipping capture at the backlog ceiling and recording coverage gaps instead.`,
    `# TYPE platinum_usage_export_shedding gauge`,
    `platinum_usage_export_shedding ${ux.shedding ? 1 : 0}`,
    `# HELP platinum_usage_export_sampler_age_s Seconds since THIS process sampled the backlog. -1 means it never has, which is the state in which the ceiling is not enforced here.`,
    `# TYPE platinum_usage_export_sampler_age_s gauge`,
    `platinum_usage_export_sampler_age_s ${ux.backlogSampleAgeSec}`,
    `# HELP platinum_usage_export_sampler_ms Duration of the last bounded backlog probe.`,
    `# TYPE platinum_usage_export_sampler_ms gauge`,
    `platinum_usage_export_sampler_ms ${ux.backlogSampleMs}`,
    `# HELP platinum_usage_export_running Whether the per-process sampler and the leader-only exporter are running in THIS process. exporter=0 is expected on a follower; sampler=0 anywhere is a defect.`,
    `# TYPE platinum_usage_export_running gauge`,
    `platinum_usage_export_running{part="sampler"} ${ux.samplerRunning ? 1 : 0}`,
    `platinum_usage_export_running{part="exporter"} ${ux.exporterRunning ? 1 : 0}`,
    `# HELP platinum_usage_export_enabled The three shadow gates, as this process reads them.`,
    `# TYPE platinum_usage_export_enabled gauge`,
    `platinum_usage_export_enabled{gate="capture"} ${ux.captureEnabled ? 1 : 0}`,
    `platinum_usage_export_enabled{gate="delivery"} ${ux.deliveryEnabled ? 1 : 0}`,
    `platinum_usage_export_enabled{gate="reconcile"} ${ux.reconcile.enabled ? 1 : 0}`,
    `# HELP platinum_usage_export_delivery_total Shadow rows by delivery outcome since this process started.`,
    `# TYPE platinum_usage_export_delivery_total counter`,
    `platinum_usage_export_delivery_total{outcome="delivered"} ${ux.delivered}`,
    `platinum_usage_export_delivery_total{outcome="quarantined"} ${ux.quarantinedTotal}`,
    `# HELP platinum_usage_export_http_requests_total Requests issued to the aggregator, including the extra ones a batch split costs.`,
    `# TYPE platinum_usage_export_http_requests_total counter`,
    `platinum_usage_export_http_requests_total ${ux.httpRequests}`,
    `# HELP platinum_usage_export_splits_total Batches bisected after a 413 or a definitive rejection. A climbing count means oversized or poison events are costing real aggregator traffic.`,
    `# TYPE platinum_usage_export_splits_total counter`,
    `platinum_usage_export_splits_total ${ux.splits}`,
    `# HELP platinum_usage_export_drained 1 when the last tick stopped because the queue was empty, 0 when it stopped on its drain budget. Sustained 0 means delivery is not keeping up.`,
    `# TYPE platinum_usage_export_drained gauge`,
    `platinum_usage_export_drained ${ux.drained ? 1 : 0}`,
    `# HELP platinum_usage_export_tick_errors_total Delivery ticks that threw.`,
    `# TYPE platinum_usage_export_tick_errors_total counter`,
    `platinum_usage_export_tick_errors_total ${ux.tickErrors}`,
    `# HELP platinum_usage_export_reconcile_periods Result of the last reconciliation sweep, by verdict. gap = the period was never fully observed; pending = captured or delivered but not yet comparable.`,
    `# TYPE platinum_usage_export_reconcile_periods gauge`,
    `platinum_usage_export_reconcile_periods{status="match"} ${ux.reconcile.totals.match}`,
    `platinum_usage_export_reconcile_periods{status="mismatch"} ${ux.reconcile.totals.mismatch}`,
    `platinum_usage_export_reconcile_periods{status="gap"} ${ux.reconcile.totals.gap}`,
    `platinum_usage_export_reconcile_periods{status="pending"} ${ux.reconcile.totals.pending}`,
    `# HELP platinum_usage_export_reconcile_coverage Organizations compared over organizations with usage in the swept window, 0-1. Below 1 means a ceiling truncated the sweep and the verdicts above cover a subset.`,
    `# TYPE platinum_usage_export_reconcile_coverage gauge`,
    `platinum_usage_export_reconcile_coverage ${ux.reconcile.coverage}`,
    `# HELP platinum_usage_export_reconcile_age_s Seconds since the last SUCCESSFUL reconciliation sweep. -1 means there has never been one — with the flag on, that is the alert.`,
    `# TYPE platinum_usage_export_reconcile_age_s gauge`,
    `platinum_usage_export_reconcile_age_s ${ux.reconcile.lastSuccessAgeSec}`,
    `# HELP platinum_usage_export_reconcile_missing_events Delivered rows in mismatching periods the aggregator cannot account for. A COUNT: the ids are in the log line and the admin surface, never in a label.`,
    `# TYPE platinum_usage_export_reconcile_missing_events gauge`,
    `platinum_usage_export_reconcile_missing_events ${ux.reconcile.missingEvents}`,
    `# HELP platinum_usage_export_reconcile_runs_total Reconciliation sweeps attempted and failed.`,
    `# TYPE platinum_usage_export_reconcile_runs_total counter`,
    `platinum_usage_export_reconcile_runs_total{outcome="attempted"} ${ux.reconcile.runs}`,
    `platinum_usage_export_reconcile_runs_total{outcome="failed"} ${ux.reconcile.failures}`,
    `# HELP platinum_usage_export_retention_total Delivered rows folded into the durable rollup and removed. Pending, delivering and quarantined rows are never pruned.`,
    `# TYPE platinum_usage_export_retention_total counter`,
    `platinum_usage_export_retention_total{outcome="pruned"} ${ux.pruned}`,
    `platinum_usage_export_retention_total{outcome="errors"} ${ux.pruneErrors}`,
    `platinum_usage_export_retention_total{outcome="budget_exhausted"} ${ux.pruneBudgetHits}`,
    `# HELP platinum_usage_export_retention_lag_s Seconds of delivered history sitting BEHIND the retention cutoff that nothing has removed. 0 = retention is keeping up. Climbing = the outbox is growing faster than it is pruned, which is the failure that is otherwise silent until the table is the incident.`,
    `# TYPE platinum_usage_export_retention_lag_s gauge`,
    `platinum_usage_export_retention_lag_s ${ux.retentionLagSec}`,
    `# HELP platinum_usage_export_oldest_delivered_age_s Age of the oldest delivered row in the outbox. Reported whether or not retention is enabled -- with retention off (the shipped default) this is the age of a table nothing prunes, and the only gauge that shows it growing without bound.`,
    `# TYPE platinum_usage_export_oldest_delivered_age_s gauge`,
    `platinum_usage_export_oldest_delivered_age_s ${ux.oldestDeliveredAgeSec}`,
    `# HELP platinum_usage_export_retention_enabled 1 when a retention window is in force, 0 when every delivered row is kept for ever.`,
    `# TYPE platinum_usage_export_retention_enabled gauge`,
    `platinum_usage_export_retention_enabled ${ux.retentionEnabled ? 1 : 0}`,
    `# HELP platinum_usage_export_retention_drained 1 when the last retention run finished its eligible history, 0 when it stopped on its budget with work remaining.`,
    `# TYPE platinum_usage_export_retention_drained gauge`,
    `platinum_usage_export_retention_drained ${ux.pruneDrained ? 1 : 0}`,
    `# HELP platinum_usage_export_retention_probe_age_s Age of this process's retention lag probe. -1 = never taken, which means the two gauges above are not being refreshed.`,
    `# TYPE platinum_usage_export_retention_probe_age_s gauge`,
    `platinum_usage_export_retention_probe_age_s ${ux.retentionProbeAgeSec}`,
    `# HELP platinum_spend_gate_entries Cached spend-limit verdicts, how many are blocking, and how many are too old or from another period to serve.`,
    `# TYPE platinum_spend_gate_entries gauge`,
    `platinum_spend_gate_entries{scope="org",state="cached"} ${orgGate.entries}`,
    `platinum_spend_gate_entries{scope="org",state="blocking"} ${orgGate.blocked}`,
    `platinum_spend_gate_entries{scope="org",state="stale"} ${orgGate.stale}`,
    `platinum_spend_gate_entries{scope="user",state="cached"} ${userGate.entries}`,
    `platinum_spend_gate_entries{scope="user",state="blocking"} ${userGate.blocked}`,
    `platinum_spend_gate_entries{scope="user",state="stale"} ${userGate.stale}`,
    `# HELP platinum_spend_gate_failopen_total Gate reads that fell open because the cached verdict was stale or belonged to another period. A climbing count means the evaluator is not running.`,
    `# TYPE platinum_spend_gate_failopen_total counter`,
    `platinum_spend_gate_failopen_total{scope="org",reason="age"} ${orgGate.staleOpenedByAge}`,
    `platinum_spend_gate_failopen_total{scope="org",reason="period"} ${orgGate.staleOpenedByPeriod}`,
    `platinum_spend_gate_failopen_total{scope="user",reason="age"} ${userGate.staleOpenedByAge}`,
    `platinum_spend_gate_failopen_total{scope="user",reason="period"} ${userGate.staleOpenedByPeriod}`,
    // WHY the gate is about to go stale, not just that it has. Each organization
    // in the sweep costs one month-to-date aggregate over its own
    // billing_events rows, so the sweep gets slower every day of the month and
    // resets on the 1st — measured ~0.59 µs/row (1k rows 0.9 ms, 611k rows
    // 359 ms). Watch the total against platinum_spend_sweep_budget_ms: when it
    // crosses, verdicts start ageing out and the gate fails OPEN, which is
    // enforcement silently stopping. The structural fix is fewer rows (the
    // compact usage segments behind billing.compact_read_from), not a faster
    // query — the rows genuinely have to be summed.
    `# HELP platinum_spend_sweep_ms Wall time of the last spend-limit sweep. Grows with month-to-date rows.`,
    `# TYPE platinum_spend_sweep_ms gauge`,
    `platinum_spend_sweep_ms ${spendSweepStats()?.totalMs ?? -1}`,
    `# HELP platinum_spend_sweep_orgs Organizations evaluated in the last sweep.`,
    `# TYPE platinum_spend_sweep_orgs gauge`,
    `platinum_spend_sweep_orgs ${spendSweepStats()?.orgs ?? -1}`,
    `# HELP platinum_spend_sweep_org_ms Per-organization cost in the last sweep, by quantile.`,
    `# TYPE platinum_spend_sweep_org_ms gauge`,
    `platinum_spend_sweep_org_ms{q="median"} ${spendSweepStats()?.medianMs ?? -1}`,
    `platinum_spend_sweep_org_ms{q="p95"} ${spendSweepStats()?.p95Ms ?? -1}`,
    `platinum_spend_sweep_org_ms{q="max"} ${spendSweepStats()?.slowestOrgMs ?? -1}`,
    `# HELP platinum_spend_sweep_budget_ms Sweep duration at which cp.spendlimits.sweep_slow is raised, derived from the gate's max verdict age.`,
    `# TYPE platinum_spend_sweep_budget_ms gauge`,
    `platinum_spend_sweep_budget_ms ${SPEND_SWEEP_BUDGET_MS}`,
    `# HELP platinum_billing_ledger_guard 1 when every uniqueness key the money path claims through is enforcing. 0 means grants and debits are NOT idempotent. -1 means the guard has not been probed yet.`,
    `# TYPE platinum_billing_ledger_guard gauge`,
    `platinum_billing_ledger_guard ${guard === null ? -1 : guard.ok ? 1 : 0}`,
    `# HELP platinum_billing_ledger_guard_breached Uniqueness keys that are absent or not enforcing, by failure mode.`,
    `# TYPE platinum_billing_ledger_guard_breached gauge`,
    `platinum_billing_ledger_guard_breached{severity="silent"} ${guard?.breached.length ?? 0}`,
    `platinum_billing_ledger_guard_breached{severity="degraded"} ${guard?.degraded.length ?? 0}`,
    `# HELP platinum_billing_table_rows_estimated Planner row estimates for the billing tables. Estimates, not counts: a count(*) over billing_events is a full scan of the largest table in the database.`,
    `# TYPE platinum_billing_table_rows_estimated gauge`,
    `platinum_billing_table_rows_estimated{table="billing_events"} ${Number(bhm.billing_events_rows_est ?? 0)}`,
    `platinum_billing_table_rows_estimated{table="billing_request_watermarks"} ${Number(bhm.request_receipt_rows_est ?? 0)}`,
    `platinum_billing_table_rows_estimated{table="credit_ledger"} ${Number(bhm.credit_ledger_rows_est ?? 0)}`,
    `platinum_billing_table_rows_estimated{table="billing_usage_segments"} ${Number(bhm.usage_segment_rows_est ?? 0)}`,
    `platinum_billing_table_rows_estimated{table="sandbox_billing_watermark"} ${Number(bhm.watermark_rows_est ?? 0)}`,
    `# HELP platinum_billing_table_bytes Total relation size (heap plus indexes plus TOAST) of the billing tables. None of them is reaped today.`,
    `# TYPE platinum_billing_table_bytes gauge`,
    `platinum_billing_table_bytes{table="billing_events"} ${Number(bhm.billing_events_bytes ?? 0)}`,
    `platinum_billing_table_bytes{table="billing_request_watermarks"} ${Number(bhm.request_receipt_bytes ?? 0)}`,
    `platinum_billing_table_bytes{table="credit_ledger"} ${Number(bhm.credit_ledger_bytes ?? 0)}`,
    `platinum_billing_table_bytes{table="billing_usage_segments"} ${Number(bhm.usage_segment_bytes ?? 0)}`,
    `platinum_billing_table_bytes{table="sandbox_billing_watermark"} ${Number(bhm.watermark_bytes ?? 0)}`,
    // ── the compact-read boundary, and what watches it ────────────────────
    //
    // Read from CONFIG, not from the sentinel, so every process answers it:
    // whether the cutover has happened is a fact about the fleet, and a
    // follower that reported 0 here would make "is the boundary set" depend on
    // which process the scraper hit.
    `# HELP platinum_billing_cutover_boundary_set 1 once billing.compact_read_from is set, i.e. once readers count segments above the boundary instead of raw rows. 0 before the cutover.`,
    `# TYPE platinum_billing_cutover_boundary_set gauge`,
    `platinum_billing_cutover_boundary_set ${compactReadFrom() ? 1 : 0}`,
    // Everything below comes from the leader's sentinel loop as a SNAPSHOT.
    // -1 is "this process has not scanned", never "clean": the loop is
    // leader-only, so on a follower — or on a leader in the first seconds after
    // an election — a confident 0 would be a claim nobody measured. Same
    // convention as platinum_billing_ledger_guard above. Alert on max() across
    // the fleet and -1 can never mask a real finding.
    `# HELP platinum_billing_cutover_sentinel_age_s Seconds since the post-cutover sentinel last completed a scan. -1 when this process has never scanned (follower, or no boundary set). A climbing value means the watcher itself is dead.`,
    `# TYPE platinum_billing_cutover_sentinel_age_s gauge`,
    `platinum_billing_cutover_sentinel_age_s ${sentinel.at === 0 ? -1 : Math.round((Date.now() - sentinel.at) / 1000)}`,
    `# HELP platinum_billing_cutover_uncovered_rows Metered uptime rows ABOVE the boundary with no segment covering them, over the last 30 minutes. Nonzero means a control plane without the segment writer is still settling: that usage is counted by NEITHER representation while the wallet is still debited for it. -1 = not scanned.`,
    `# TYPE platinum_billing_cutover_uncovered_rows gauge`,
    `platinum_billing_cutover_uncovered_rows ${sentinel.at === 0 ? -1 : sentinel.uncoveredRows}`,
    `# HELP platinum_billing_cutover_straddling_segments Segments spanning the boundary that absorbed more than one settlement, so the seconds below it are counted as raw rows AND inside the segment. Zero is the only acceptable value. -1 = not scanned.`,
    `# TYPE platinum_billing_cutover_straddling_segments gauge`,
    `platinum_billing_cutover_straddling_segments ${sentinel.at === 0 ? -1 : sentinel.straddling}`,
    // The one gauge above that is not an inference. The two before it read what a
    // writer LEFT BEHIND, so neither can see a build in 'accumulators' mode with
    // no segment writer: it writes no raw row and no segment, so there is nothing
    // to count. This counts settlements the database itself refused, which is the
    // writer caught in the act.
    `# HELP platinum_billing_writer_fence_hits Settlements REFUSED by the database fence in the last 30 minutes, i.e. a control plane advancing the billing watermark without writing a segment while the compact-read boundary is set. The intervals are retained (the watermark stays open and the next compatible settlement bills them), but nothing that process meters is being recorded — find it and drain it. -1 = not scanned.`,
    `# TYPE platinum_billing_writer_fence_hits gauge`,
    `platinum_billing_writer_fence_hits ${sentinel.at === 0 ? -1 : sentinel.writerFenceHits}`,
    `# HELP platinum_billing_segment_invariant_breaches Segment rows breaching a writer invariant every reader's apportionment rests on (duplicate open, misaligned close, billed over span, non-uniform). -1 = not scanned.`,
    // Transitions whose residual nobody settled. Climbing means either the
    // ledger dedup index is missing (deferred) or the settlement threw (failed);
    // both leave seconds owed that the next start makes unrecoverable.
    `# HELP platinum_billing_transition_settlement_losses Lifecycle transitions whose billing was deferred or failed`,
    `# TYPE platinum_billing_transition_settlement_losses counter`,
    `platinum_billing_transition_settlement_losses{kind="deferred"} ${transitionSettlementLosses().deferred}`,
    `platinum_billing_transition_settlement_losses{kind="failed"} ${transitionSettlementLosses().failed}`,
    `# TYPE platinum_billing_segment_invariant_breaches gauge`,
    `platinum_billing_segment_invariant_breaches ${sentinel.at === 0 ? -1 : sentinel.invariantBreaches}`,
    // Fixed label set, eight series, never a series per organization — the same
    // rule the reconcile summary itself is built around.
    `# HELP platinum_billing_reconcile_findings Reconciliation findings by check, from the sentinel's slower summary pass. -1 = no summary has completed on this process.`,
    `# TYPE platinum_billing_reconcile_findings gauge`,
    `platinum_billing_reconcile_findings{check="wallet_unbacked"} ${rsum ? rsum.walletsUnbacked : -1}`,
    `platinum_billing_reconcile_findings{check="wallet_mismatch"} ${rsum ? rsum.walletsMismatched : -1}`,
    `platinum_billing_reconcile_findings{check="accrual_ledger_mismatch"} ${rsum ? rsum.accrualLedgerMismatches : -1}`,
    `platinum_billing_reconcile_findings{check="accrual_over_debited"} ${rsum ? rsum.accrualOverDebited : -1}`,
    `platinum_billing_reconcile_findings{check="segment_drift"} ${rsum ? rsum.segmentDrift : -1}`,
    `platinum_billing_reconcile_findings{check="segment_invariant"} ${rsum ? rsum.segmentInvariantBreaches : -1}`,
    `# HELP platinum_billing_reconcile_checked Rows compared by the reconcile summary, by check. Coverage for the findings above: a zero finding count over zero checked rows is not a clean bill of health.`,
    `# TYPE platinum_billing_reconcile_checked gauge`,
    `platinum_billing_reconcile_checked{check="wallets"} ${rsum ? rsum.walletsChecked : -1}`,
    `platinum_billing_reconcile_checked{check="accrual_periods"} ${rsum ? rsum.accrualPeriodsChecked : -1}`,
    `platinum_billing_reconcile_checked{check="segment_periods"} ${rsum ? rsum.segmentPeriodsChecked : -1}`,
    `# HELP platinum_billing_wallet_drift_abs_micros Absolute micro-dollars of drift between wallet balances and the signed sum of their own ledgers. -1 = no summary has completed on this process.`,
    `# TYPE platinum_billing_wallet_drift_abs_micros gauge`,
    `platinum_billing_wallet_drift_abs_micros ${rsum ? rsum.walletDriftAbsMicros : -1}`,
    // Admission-control counters. These are what an operator reads before
    // flipping PT_PREAUTH_MODE from log to enforce: a non-zero reason="internal"
    // or a large reason="preauth_default" means the defaults are wrong.
    `# HELP platinum_ratelimit_denied_total Requests denied (or, in log mode, that WOULD be denied) by admission control, by reason`,
    `# TYPE platinum_ratelimit_denied_total counter`,
    ...Object.entries(rateLimitCounters()).map(([reason, n]) => `platinum_ratelimit_denied_total{reason="${reason}"} ${n}`),
    ...Object.entries(authSemaphoreCounters()).map(([lane, n]) => `platinum_ratelimit_denied_total{reason="authsem_${lane}"} ${n}`),
    `platinum_ratelimit_denied_total{reason="spawn_tx_cap"} ${spawnAdmissionCounters().shed}`,
    // Spawn-transaction admission. `cap` is derived from the REAL pool size, so
    // it is the number to read when asking whether this control plane is
    // refusing creates because of its own pool rather than because of capacity.
    // A peak parked at the cap with a rising shed count is the signal to raise
    // PT_DB_POOL_MAX (and re-check the server's connection budget), not to raise
    // PT_SPAWN_TX_MAX — the cap exists to stay below the pool.
    `# HELP platinum_spawn_tx_concurrency Sandbox-spawn transactions holding a pooled connection right now.`,
    `# TYPE platinum_spawn_tx_concurrency gauge`,
    `platinum_spawn_tx_concurrency ${spawnAdmissionCounters().inFlight}`,
    `# HELP platinum_spawn_tx_cap Maximum concurrent spawn transactions, derived as (request pool - reserve).`,
    `# TYPE platinum_spawn_tx_cap gauge`,
    `platinum_spawn_tx_cap ${spawnAdmissionCounters().cap}`,
    `# HELP platinum_spawn_tx_waiting Spawn requests waiting for an admission slot.`,
    `# TYPE platinum_spawn_tx_waiting gauge`,
    `platinum_spawn_tx_waiting ${spawnAdmissionCounters().waiting}`,
    // flags.create_gate_batch (gateBatch.ts): items/batches is how many creates one
    // round trip carried; 1 = nothing batched (each create alone, as with it off).
    `# HELP platinum_create_gate_batches_total Batches the create gates sent (flags.create_gate_batch; gate="pool_claim": flags.sandbox_pool_batch_claim), by gate.`,
    `# TYPE platinum_create_gate_batches_total counter`,
    `platinum_create_gate_batches_total{gate="admit"} ${gateBatches.admit.batches}`,
    `platinum_create_gate_batches_total{gate="reserve"} ${gateBatches.reserve.batches}`,
    `platinum_create_gate_batches_total{gate="pool_claim"} ${gateBatches.pool_claim.batches}`,
    `# HELP platinum_create_gate_batched_total Gates those batches carried, one per create, by gate.`,
    `# TYPE platinum_create_gate_batched_total counter`,
    `platinum_create_gate_batched_total{gate="admit"} ${gateBatches.admit.items}`,
    `platinum_create_gate_batched_total{gate="reserve"} ${gateBatches.reserve.items}`,
    `platinum_create_gate_batched_total{gate="pool_claim"} ${gateBatches.pool_claim.items}`,
    // Labelled with this process (as its per-instance health listener names it): /metrics answers from one
    // control-plane process, and a reader comparing two reads (verify/giga/checks_create_reserve_setwise.py)
    // compares only reads of one process.
    `# HELP platinum_create_reserve_setwise_batches_total Reservation batches applied as one statement (flags.create_reserve_setwise), by process.`,
    `# TYPE platinum_create_reserve_setwise_batches_total counter`,
    `platinum_create_reserve_setwise_batches_total{instance="${HEALTH_INSTANCE_ID}"} ${reserveSetwise.batches}`,
    `# HELP platinum_create_reserve_setwise_batched_total Reservations those set-wise batches carried, by process.`,
    `# TYPE platinum_create_reserve_setwise_batched_total counter`,
    `platinum_create_reserve_setwise_batched_total{instance="${HEALTH_INSTANCE_ID}"} ${reserveSetwise.items}`,
    `# HELP platinum_delete_pool_share The slots of flags.delete_pool_share in this process, per kind (delete: a DELETE's transaction; report: its host's report): held, waiting, and the cap of each (a quarter of the request pool).`,
    `# TYPE platinum_delete_pool_share gauge`,
    ...(['delete', 'report'] as const).flatMap((k) => { const n = dps.deletePoolShareNow(k); return [
      `platinum_delete_pool_share{instance="${HEALTH_INSTANCE_ID}",slot="${k}",kind="held"} ${n.held}`,
      `platinum_delete_pool_share{instance="${HEALTH_INSTANCE_ID}",slot="${k}",kind="waiting"} ${n.waiting}`,
      `platinum_delete_pool_share{instance="${HEALTH_INSTANCE_ID}",slot="${k}",kind="cap"} ${n.cap}`]; }),
    `# HELP platinum_delete_pool_share_waits_total Those that waited for a slot, per kind.`,
    `# TYPE platinum_delete_pool_share_waits_total counter`,
    ...(['delete', 'report'] as const).map((k) => `platinum_delete_pool_share_waits_total{instance="${HEALTH_INSTANCE_ID}",slot="${k}"} ${dps.deletePoolShareStats[k].waited}`),
    `# HELP platinum_delete_pool_share_timeouts_total Those that waited past the pool's connect deadline and answered 503, per kind.`,
    `# TYPE platinum_delete_pool_share_timeouts_total counter`,
    ...(['delete', 'report'] as const).map((k) => `platinum_delete_pool_share_timeouts_total{instance="${HEALTH_INSTANCE_ID}",slot="${k}"} ${dps.deletePoolShareStats[k].timedOut}`),
    `# HELP platinum_delete_pool_share_wait_ms_total Milliseconds those that waited for a slot waited, in all, per kind.`,
    `# TYPE platinum_delete_pool_share_wait_ms_total counter`,
    ...(['delete', 'report'] as const).map((k) => `platinum_delete_pool_share_wait_ms_total{instance="${HEALTH_INSTANCE_ID}",slot="${k}"} ${Math.round(dps.deletePoolShareStats[k].waitedMs)}`),
    `# HELP platinum_capacity_giveback_folds_total Folds of delete reports' given-back room into their host's counters, one statement per host per batch (hosts.capacity_giveback_setwise), by process.`,
    `# TYPE platinum_capacity_giveback_folds_total counter`,
    `platinum_capacity_giveback_folds_total{instance="${HEALTH_INSTANCE_ID}"} ${capacityFolds.folds}`,
    `# HELP platinum_capacity_giveback_folded_total Given-back rows those folds took, one per delete report, by process.`,
    `# TYPE platinum_capacity_giveback_folded_total counter`,
    `platinum_capacity_giveback_folded_total{instance="${HEALTH_INSTANCE_ID}"} ${capacityFolds.rows}`,
    `# HELP platinum_capacity_giveback_fold_failures_total Folds that failed (their rows stay for the next fold or capacity recompute), by process.`,
    `# TYPE platinum_capacity_giveback_fold_failures_total counter`,
    `platinum_capacity_giveback_fold_failures_total{instance="${HEALTH_INSTANCE_ID}"} ${capacityFolds.failed}`,
    `# HELP platinum_create_gate_batch_failures_total Batch transactions that failed (each gate then ran alone, or answered as a lost one), by gate.`,
    `# TYPE platinum_create_gate_batch_failures_total counter`,
    `platinum_create_gate_batch_failures_total{gate="admit"} ${gateBatches.admit.failures}`,
    `platinum_create_gate_batch_failures_total{gate="reserve"} ${gateBatches.reserve.failures}`,
    `platinum_create_gate_batch_failures_total{gate="pool_claim"} ${gateBatches.pool_claim.failures}`,
    `# HELP platinum_create_gate_batch_stalls_total Batches still unanswered after 3 s, which then stopped holding their org's or host's in-flight slot, by gate.`,
    `# TYPE platinum_create_gate_batch_stalls_total counter`,
    `platinum_create_gate_batch_stalls_total{gate="admit"} ${gateBatches.admit.stalls}`,
    `platinum_create_gate_batch_stalls_total{gate="reserve"} ${gateBatches.reserve.stalls}`,
    `platinum_create_gate_batch_stalls_total{gate="pool_claim"} ${gateBatches.pool_claim.stalls}`,
    // The refusal brake. `unbraked` climbing means the delayed set hit its bound
    // and refusals are being answered at full speed again — the condition under
    // which the shed was measured to amplify into an OOM.
    //
    // The totals cover EVERY braked refusal, not only the 503 shed: the brake
    // took a lane when the per-org mutation 429 was measured producing 99.2% of
    // refusals with the shed already braked. Read the {lane=...} series to tell
    // an overloaded process (lane="shed") from a limiter refusing one tenant
    // (lane="ratelimit") — an alert on the totals alone cannot.
    `# HELP platinum_shed_braked_total Refusals held on the brake before being answered (all lanes).`,
    `# TYPE platinum_shed_braked_total counter`,
    `platinum_shed_braked_total ${shedBrakeCounters().braked}`,
    `# HELP platinum_shed_unbraked_total Refusals answered immediately because the brake was full or disabled (all lanes).`,
    `# TYPE platinum_shed_unbraked_total counter`,
    `platinum_shed_unbraked_total ${shedBrakeCounters().unbraked}`,
    `# HELP platinum_refusal_braked_total Refusals held on the brake, by lane.`,
    `# TYPE platinum_refusal_braked_total counter`,
    ...Object.entries(shedBrakeCounters().brakedByLane).map(([lane, n]) => `platinum_refusal_braked_total{lane="${lane}"} ${n}`),
    `# HELP platinum_refusal_unbraked_total Refusals answered at full speed because the brake was full or disabled, by lane.`,
    `# TYPE platinum_refusal_unbraked_total counter`,
    ...Object.entries(shedBrakeCounters().unbrakedByLane).map(([lane, n]) => `platinum_refusal_unbraked_total{lane="${lane}"} ${n}`),
    `# HELP platinum_shed_delayed Refusals waiting on the brake right now.`,
    `# TYPE platinum_shed_delayed gauge`,
    `platinum_shed_delayed ${shedBrakeCounters().delayed}`,
    `# HELP platinum_shed_delayed_peak High-water mark of the delayed set. At or above platinum_shed_max_delayed means the brake degraded to answering immediately.`,
    `# TYPE platinum_shed_delayed_peak gauge`,
    `platinum_shed_delayed_peak ${shedBrakeCounters().peakDelayed}`,
    `# HELP platinum_shed_max_delayed Bound on the delayed set (PT_SHED_MAX_DELAYED).`,
    `# TYPE platinum_shed_max_delayed gauge`,
    `platinum_shed_max_delayed ${shedBrakeCounters().maxDelayed}`,
    // THE PER-ORG MUTATION CEILING, AS ACTUALLY ENFORCED BY THIS PROCESS.
    //
    // This is the answer to "did my PT_ORG_MUT_RATE change take effect?", and it
    // has to come from the process. `systemctl show -p Environment` reports the
    // unit's Environment= directives and nothing about EnvironmentFile=, whose
    // values override them — so a drop-in can be present, correct and visible in
    // systemctl while the process runs the old number. Read this gauge instead.
    `# HELP platinum_org_mut_rate_per_s Per-org sustained write rate this process is enforcing right now (0 = disabled).`,
    `# TYPE platinum_org_mut_rate_per_s gauge`,
    `platinum_org_mut_rate_per_s ${orgMutationCounters().ratePerS}`,
    `# HELP platinum_org_mut_burst Per-org write burst this process is enforcing right now.`,
    `# TYPE platinum_org_mut_burst gauge`,
    `platinum_org_mut_burst ${orgMutationCounters().burst}`,
    `platinum_ratelimit_denied_total{reason="org_mutation"} ${orgMutationCounters().denied}`,
    `# HELP platinum_org_s3_write_rate_per_s Per-org sustained S3 object write rate (volume S3 API) this process is enforcing right now, before per-org overrides (0 = disabled).`,
    `# TYPE platinum_org_s3_write_rate_per_s gauge`,
    `platinum_org_s3_write_rate_per_s ${orgS3WriteCounters().ratePerS}`,
    `# HELP platinum_org_s3_write_burst Per-org S3 object write burst this process is enforcing right now, before per-org overrides.`,
    `# TYPE platinum_org_s3_write_burst gauge`,
    `platinum_org_s3_write_burst ${orgS3WriteCounters().burst}`,
    `platinum_ratelimit_denied_total{reason="org_s3_write"} ${orgS3WriteCounters().denied}`,
    `# HELP platinum_org_proc_io_rate_per_s Per-org sustained process I/O rate (stdin/resize/signal) this process is enforcing right now (0 = disabled).`,
    `# TYPE platinum_org_proc_io_rate_per_s gauge`,
    `platinum_org_proc_io_rate_per_s ${orgProcIoCounters().ratePerS}`,
    `# HELP platinum_org_proc_io_burst Per-org process I/O burst this process is enforcing right now.`,
    `# TYPE platinum_org_proc_io_burst gauge`,
    `platinum_org_proc_io_burst ${orgProcIoCounters().burst}`,
    `platinum_ratelimit_denied_total{reason="org_proc_io"} ${orgProcIoCounters().denied}`,
    `platinum_ratelimit_denied_total{reason="org_expose"} ${orgExposeDenied()}`,
    // THIS PROCESS'S OWN MEMORY, with the peak beside the instantaneous value.
    // An instantaneous rss is a fair answer to "what is it now" and a false
    // answer to "what has this process done" — `rss=0.17 GB level=ok` was
    // logged sixteen seconds before an OOM kill at 6.3 GB. `sample_age_s` is
    // part of the answer too: a gauge from a sampler that has not run recently
    // must say so rather than read healthy.
    `# HELP platinum_cp_memory_bytes This control plane's cgroup memory.current at the last sample.`,
    `# TYPE platinum_cp_memory_bytes gauge`,
    `platinum_cp_memory_bytes ${memorySnapshot().usedBytes}`,
    `# HELP platinum_cp_process_rss_bytes Resident set reported by process.memoryUsage, distinct from cgroup memory.current.`,
    `# TYPE platinum_cp_process_rss_bytes gauge`,
    `platinum_cp_process_rss_bytes ${runtimeMemory.rss}`,
    `# HELP platinum_cp_process_external_bytes Native memory attached to JavaScript objects.`,
    `# TYPE platinum_cp_process_external_bytes gauge`,
    `platinum_cp_process_external_bytes ${runtimeMemory.external}`,
    `# HELP platinum_cp_response_transports Streamed response bodies that have not yet closed, errored or been cancelled.`,
    `# TYPE platinum_cp_response_transports gauge`,
    `platinum_cp_response_transports{state="active"} ${responseStreams.active}`,
    `# HELP platinum_cp_body_transfers Streamed file transfer slots: active and waiting now, refused since boot.`,
    `# TYPE platinum_cp_body_transfers gauge`,
    `platinum_cp_body_transfers{state="active"} ${bodyTransfers.activeTransfers}`,
    `platinum_cp_body_transfers{state="waiting"} ${bodyTransfers.transferWaiters}`,
    `platinum_cp_body_transfers{state="refused"} ${bodyTransfers.transfersRefused}`,
    `# HELP platinum_cp_body_transfers_refused_org_cap_total Transfers refused because their organization was at its per-org cap.`,
    `# TYPE platinum_cp_body_transfers_refused_org_cap_total counter`,
    `platinum_cp_body_transfers_refused_org_cap_total ${bodyTransfers.transfersRefusedOrgCap}`,
    `# HELP platinum_cp_body_transfers_busiest_org Active plus waiting transfers of the busiest organization (no org label, by design).`,
    `# TYPE platinum_cp_body_transfers_busiest_org gauge`,
    `platinum_cp_body_transfers_busiest_org ${bodyTransfers.perOrg[0] ? bodyTransfers.perOrg[0].active + bodyTransfers.perOrg[0].waiting : 0}`,
    `# HELP platinum_cp_proxy_responses Proxied sandbox responses: admitted and not yet settled now, refused since boot.`,
    `# TYPE platinum_cp_proxy_responses gauge`,
    `platinum_cp_proxy_responses{state="active"} ${proxyResponses.active}`,
    `platinum_cp_proxy_responses{state="refused"} ${proxyResponses.refused}`,
    `# HELP platinum_cp_proxy_responses_refused_sandbox_cap_total Proxied responses refused because their sandbox was at its per-sandbox cap.`,
    `# TYPE platinum_cp_proxy_responses_refused_sandbox_cap_total counter`,
    `platinum_cp_proxy_responses_refused_sandbox_cap_total ${proxyResponses.refusedSandboxCap}`,
    `# HELP platinum_cp_proxy_responses_busiest_sandbox Active proxied responses of the busiest sandbox (no sandbox label, by design).`,
    `# TYPE platinum_cp_proxy_responses_busiest_sandbox gauge`,
    `platinum_cp_proxy_responses_busiest_sandbox ${proxyResponses.busiestSandbox}`,
    `# HELP platinum_cp_proxy_responses_refused_ip_cap_total Proxied responses refused because their client address was at its per-address cap (PT_PROXY_MAX_PER_IP).`,
    `# TYPE platinum_cp_proxy_responses_refused_ip_cap_total counter`,
    `platinum_cp_proxy_responses_refused_ip_cap_total ${proxyResponses.refusedIpCap}`,
    `# HELP platinum_cp_proxy_responses_busiest_client Active proxied responses of the busiest client address (no address label, by design).`,
    `# TYPE platinum_cp_proxy_responses_busiest_client gauge`,
    `platinum_cp_proxy_responses_busiest_client ${proxyResponses.busiestClient}`,
    `# HELP platinum_cp_static_streams Streamed files of static sites: open now, refused since boot (proxyAdmission.ts).`,
    `# TYPE platinum_cp_static_streams gauge`,
    `platinum_cp_static_streams{state="active"} ${staticStreams.active}`,
    `platinum_cp_static_streams{state="refused"} ${staticStreams.refused}`,
    `# HELP platinum_cp_proxy_websockets Preview WebSockets: open now, refused since boot (proxyAdmission.ts).`,
    `# TYPE platinum_cp_proxy_websockets gauge`,
    `platinum_cp_proxy_websockets{state="active"} ${proxyWebSockets.active}`,
    `platinum_cp_proxy_websockets{state="refused"} ${proxyWebSockets.refused}`,
    `# HELP platinum_cp_proxy_websockets_refused_sandbox_cap_total Preview WebSockets refused because their sandbox was at its cap (PT_PROXY_WS_MAX_PER_SANDBOX).`,
    `# TYPE platinum_cp_proxy_websockets_refused_sandbox_cap_total counter`,
    `platinum_cp_proxy_websockets_refused_sandbox_cap_total ${proxyWebSockets.refusedSandboxCap}`,
    `# HELP platinum_cp_proxy_websockets_refused_ip_cap_total Preview WebSockets refused because their client address was at its cap (PT_PROXY_WS_MAX_PER_IP).`,
    `# TYPE platinum_cp_proxy_websockets_refused_ip_cap_total counter`,
    `platinum_cp_proxy_websockets_refused_ip_cap_total ${proxyWebSockets.refusedIpCap}`,
    `# HELP platinum_cp_proxy_websockets_busiest_sandbox Open preview WebSockets of the busiest sandbox (no sandbox label, by design).`,
    `# TYPE platinum_cp_proxy_websockets_busiest_sandbox gauge`,
    `platinum_cp_proxy_websockets_busiest_sandbox ${proxyWebSockets.busiestSandbox}`,
    `# HELP platinum_cp_proxy_websockets_busiest_client Open preview WebSockets of the busiest client address (no address label, by design).`,
    `# TYPE platinum_cp_proxy_websockets_busiest_client gauge`,
    `platinum_cp_proxy_websockets_busiest_client ${proxyWebSockets.busiestClient}`,
    `# HELP platinum_cp_sandbox_holds Long-held guest calls open now (process waits, process streams, file watches, terminals, streamed execs); see sandboxHolds.ts.`,
    `# TYPE platinum_cp_sandbox_holds gauge`,
    ...SANDBOX_HOLD_KINDS.map((k) => `platinum_cp_sandbox_holds{kind="${k}"} ${holds.active[k]}`),
    `# HELP platinum_cp_sandbox_holds_busiest_sandbox Long-held calls open on the busiest sandbox (no sandbox label, by design).`,
    `# TYPE platinum_cp_sandbox_holds_busiest_sandbox gauge`,
    `platinum_cp_sandbox_holds_busiest_sandbox ${holds.busiestSandbox}`,
    `# HELP platinum_cp_sandbox_holds_busiest_org Long-held calls open for the busiest organization (no org label, by design).`,
    `# TYPE platinum_cp_sandbox_holds_busiest_org gauge`,
    `platinum_cp_sandbox_holds_busiest_org ${holds.busiestOrg}`,
    `# HELP platinum_cp_sandbox_holds_refused_total Long-held calls refused 429 at a cap since boot.`,
    `# TYPE platinum_cp_sandbox_holds_refused_total counter`,
    `platinum_cp_sandbox_holds_refused_total{scope="sandbox"} ${holds.refusedSandboxCap}`,
    `platinum_cp_sandbox_holds_refused_total{scope="org"} ${holds.refusedOrgCap}`,
    `# HELP platinum_cp_sandbox_holds_expired_total Stream slots released by their deadline instead of their own exit; nonzero means a missed release path.`,
    `# TYPE platinum_cp_sandbox_holds_expired_total counter`,
    `platinum_cp_sandbox_holds_expired_total ${holds.expired}`,
    `# HELP platinum_cp_memory_peak_bytes High-water mark of this process's cgroup memory since boot. Never falls.`,
    `# TYPE platinum_cp_memory_peak_bytes gauge`,
    `platinum_cp_memory_peak_bytes ${memorySnapshot().peakBytes}`,
    `# HELP platinum_cp_memory_max_rate_bytes_per_s Fastest one-sample climb observed; the number a 30 s sampler could not see.`,
    `# TYPE platinum_cp_memory_max_rate_bytes_per_s gauge`,
    `platinum_cp_memory_max_rate_bytes_per_s ${memorySnapshot().fastestBytesPerS}`,
    `# HELP platinum_cp_memory_excursions_total Samples whose climb rate exceeded the excursion threshold.`,
    `# TYPE platinum_cp_memory_excursions_total counter`,
    `platinum_cp_memory_excursions_total ${memorySnapshot().excursions}`,
    `# HELP platinum_cp_memory_admission_engaged 1 while the memory-admission valve is shedding customer writes to survive a cliff, 0 otherwise. Sustained 1 means the request flood exceeds what the handover can drain — shape it at the edge.`,
    `# TYPE platinum_cp_memory_admission_engaged gauge`,
    `platinum_cp_memory_admission_engaged ${memoryAdmissionCounters().engaged ? 1 : 0}`,
    `# HELP platinum_cp_memory_admission_sheds_total Customer writes (POST/PUT/PATCH /v1/*) refused by the memory-admission valve since boot. /health and /internal are never counted here because they are never shed.`,
    `# TYPE platinum_cp_memory_admission_sheds_total counter`,
    `platinum_cp_memory_admission_sheds_total ${memoryAdmissionCounters().sheds}`,
    `# HELP platinum_cp_memory_admission_episodes_total Distinct engage→release episodes of the valve since boot. Many short episodes = a flood the handover keeps only just losing to.`,
    `# TYPE platinum_cp_memory_admission_episodes_total counter`,
    `platinum_cp_memory_admission_episodes_total ${memoryAdmissionCounters().engagements}`,
    `# HELP platinum_cp_memory_sample_age_s Age of the newest memory sample; -1 = the self-watch has never sampled.`,
    `# TYPE platinum_cp_memory_sample_age_s gauge`,
    `platinum_cp_memory_sample_age_s ${memorySnapshot().ageMs < 0 ? -1 : (memorySnapshot().ageMs / 1000).toFixed(1)}`,
    // THE PREDECESSOR'S PEAK. The series above are in-process, so an OOM kill
    // zeroes them and the restart looks like a healthy cold start. This one is
    // read from the state directory at boot, and is the only number that
    // survives the event it describes — `systemctl show -p MemoryPeak` reports
    // the successor's cgroup after a restart, which is how a kill at 2 GB was
    // first triaged as a peak of 245 MB. -1 = no record (first boot, no state
    // directory, or unreadable).
    `# HELP platinum_cp_memory_previous_peak_bytes High-water mark of the PREVIOUS instance of this unit; -1 = unknown.`,
    `# TYPE platinum_cp_memory_previous_peak_bytes gauge`,
    `platinum_cp_memory_previous_peak_bytes ${previousPeak()?.peakBytes ?? -1}`,
    `# HELP platinum_cp_memory_previous_excursions Excursions recorded by the PREVIOUS instance; -1 = unknown.`,
    `# TYPE platinum_cp_memory_previous_excursions gauge`,
    `platinum_cp_memory_previous_excursions ${previousPeak()?.excursions ?? -1}`,
    `# HELP platinum_cp_memory_peak_persist_failed 1 = the high-water mark cannot be written, so the next restart will lose it.`,
    `# TYPE platinum_cp_memory_peak_persist_failed gauge`,
    `platinum_cp_memory_peak_persist_failed ${peakPersistenceFailed() ? 1 : 0}`,
    ...regionLines,
    ...volLines,
    // The CAPTCHA solver's balance and refusals (browsers/captcha.ts).
    ...captchaMetricsLines(),
    ...conflictCopyMetricsLines(),
    // Reads served by a bucket move's old store (s3.ts read fallback); absent unless PT_S3_FALLBACK_* is set.
    ...s3FallbackMetricsLines(),
    // Database egress this process has received, per pool (db/egressMeter.ts).
    ...egressMetricsLines(),
    // The acquire deadline's refusals and the stall overflow (db/acquireDeadline.ts, db.stall_overflow).
    ...stallOverflowMetricsLines(),
    ...reliabilityMetricsLines(),
    ...userAgentMetricsLines(),
    ...metricsQueryDurationLines(),
    ...hostLines,
    ...memLines,
    ...allocLines,
    ...loadLines,
    ...hbLines,
    ``,
  ];
  const runnerText = reads.runners;
  // Calls of volume operations that left the public reference (vol/publicApi.ts), by operation.
  const deprecatedVolumeCalls = (await import('./vol/publicApi')).deprecatedVolumeCallMetrics();
  // Each section on lines of its own (metricsText.ts): the runners' text never runs into a sample.
  return c.text(joinMetricsText(lines.join('\n'), deprecatedVolumeCalls, runnerText), 200, { 'content-type': 'text/plain; version=0.0.4' });
});
// CAS chunk-GC support: the global set of manifests whose chunks are still
// LIVE — active templates (ready/building, not the __deleted rebuild leftovers)
// + every non-deleted sandbox's stop-snap (rootfs + memory) which a resume
// could re-read. A host-agent GC fetches these from S3, unions their chunk
// SHAs, and sweeps any local cas-chunk not in the set (see host-agent gc.go).
// Behind the /internal/* admin gate; host keys (scope host:*) qualify. Returns
// {bucket:null} for template manifests (host uses its default bucket).
// Live-manifest set for chunk GC. Consumed by BOTH sweeps, which need
// different subsets — hence pinLocal:
//
//   S3 sweep (casGC.ts)   — S3 *is* the backing store, so a wrongly-deleted
//                           chunk is PERMANENT loss. It must protect every
//                           manifest here and ignores pinLocal entirely.
//   host sweep (gc.go)    — /var/platinum/data/cas-chunks is a CACHE in front
//                           of S3 (materialize.go: "correctness comes from
//                           S3"; fetchChunk falls back to S3 on a local miss).
//                           It only needs to pin what a host can actually
//                           serve from disk.
//
// An ARCHIVED sandbox has no local presence by definition — archiving chunks
// its files, uploads them, and deletes the VM dir. But cacheLocal() also
// leaves every uploaded chunk in the local store, and pinning it here kept it
// there forever: archiving freed a VM dir and deposited the same bytes into
// cas-chunks, so net local reclaim was ~zero. Marking archived rows
// pinLocal:false lets the host sweep drop that dead cache; the S3 copy (still
// protected above) is re-fetched if the sandbox is ever restored.
//
// Deliberately EXACTLY state='archived' — 'archiving' is mid-upload and stays
// pinned. Absent/true pinLocal means pin, so an old host-agent that ignores
// the field keeps the old conservative behaviour. The response still lists
// every manifest for backward compatibility; pinLocal is false for snapshots
// the authenticated requesting host neither owns nor holds as a current replica.
app.post('/internal/gc/chunk-manifests', async (c) => {
  // liveManifestKeys() is already region-scoped to THIS control plane's
  // datacenters (casGC.ts), which is what a host in this region needs: its
  // local sweep is fail-closed, so handing it a manifest it cannot fetch —
  // another region's template key, resolved against its own regional bucket —
  // would abort that host's sweep every cycle and it would never reclaim disk
  // again. Inert in a single-region fleet.
  // Host identity comes only from the authenticated key binding populated by
  // authMiddleware. Never accept it from a header/body/query parameter. If the
  // credential is an admin, bootstrap token, or legacy unbound host key,
  // localGcHostId returns null and liveManifestKeys retains the previous
  // conservative all-non-archived pin set.
  const hostId = localGcHostId(c.get('auth') as AuthCtx | undefined);
  return c.json({ manifests: await liveManifestKeysForHost(hostId) });
});
// Manual trigger for the S3 CAS chunk sweep (the global counterpart to the
// host-agent local cas-gc). dryRun=1 classifies orphans without deleting — run
// this FIRST to eyeball the numbers, then drop dryRun for a real reclaim. The
// daily leader-gated loop (casGC.ts) does the same with dryRun=false. Behind the
// /internal/* admin gate.
app.post('/internal/gc/cas-sweep', async (c) => {
  const dryRun = ['1', 'true', 'yes'].includes((c.req.query('dryRun') ?? '').toLowerCase());
  const res = await runCasChunkGc({ dryRun });
  return c.json(res, res.ran ? 200 : 409);
});
// The latest sweep report (casSweepAutopilot.ts): one primary-key read, and null
// before the first run. Behind the /internal/* admin gate.
app.get('/internal/gc/cas-sweep/report', async (c) => c.json(await readSweepReport()));
// Manual trigger for the SUPERSEDED-template retention sweep. dryRun=1 lists
// exactly what the sweep WOULD deprecate without touching a row — the intended
// first call, because limits.template_retention_days ships at 0 (OFF) and an
// operator should see the set before enabling it fleet-wide. Returns {reaped:0,
// rows:[]} while the key is 0, dry run or not. Behind the /internal/* admin gate.
app.post('/internal/gc/template-retention', async (c) => {
  const dryRun = ['1', 'true', 'yes'].includes((c.req.query('dryRun') ?? '').toLowerCase());
  const { reapSupersededTemplates } = await import('./reconciler');
  const res = await reapSupersededTemplates({ dryRun });
  return c.json({ dry_run: dryRun, retention_days: cfgNumber(K.TEMPLATE_RETENTION_DAYS), ...res });
});
// A peer control plane enqueued a command for a host that long-polls HERE and is
// asking us to release that host's open poll (peerWake.ts). wakeLocal, never
// wakeHost: this process owns the host, so there is nobody further to hand it to,
// and going through the hook again would let two control planes nudge each other
// forever. Idempotent and harmless when nobody is waiting — the row is already
// durable and the host's next poll finds it — so a stale or duplicate nudge costs
// nothing. Admin credential only: the host and cache confinement allow-lists do
// not include this path.
app.post('/internal/wake/:hostId', async (c) => {
  const auth = c.get('auth') as AuthCtx;
  if (auth?.role !== 'admin') return c.json({ error: 'admin credential required' }, 403);
  return c.json({ woken: wakeLocal(c.req.param('hostId')) });
});
app.route('/internal/regional-creates', createRegionalCreateClosureRoute());
app.route('/internal/hosts', hostsRoute);
app.route('/internal/cache-nodes', cacheNodesInternalRoute);
app.route('/internal/admin', adminRoute);
app.route('/internal/admin', providersRoute);
// POST /internal/admin/orgs/:orgId/images/prebuild: an org's inline image template, built ahead of its first create (adminImagePrebuild.ts).
app.route('/internal/admin', adminImagePrebuildRoute);
app.route('/internal/admin', adminInferenceRoute);
app.route('/internal/admin/promotions', promotionsAdminRoute);
app.route('/internal/admin/card-links', cardLinksAdminRoute);
app.route('/internal/admin/referral-payouts', referralsAdminRoute);
app.route('/internal/admin/tiers', tierAdminRoute);
app.route(PTXP_ADMIN_PATH, ptxpAdminRoute);
app.route(PTXP_LINK_PATH, ptxpAgentLinkRoute);
// Payments + operator-issued refunds. Mounted at the same prefix as adminRoute
// (Hono falls through to the next router when the first does not match), so the
// org-scoped levers here read as /internal/admin/orgs/:id/… alongside the
// credit adjustment adminRoute already owns.
app.route('/internal/admin', paymentsAdminRoute);
// Monthly usage statements: dry run, raise one by hand, record a region's share.
app.route('/internal/admin', usageInvoicesAdminRoute);

// The browser-facing UI (landing, /dashboard, /_admin, /docs, /llms.txt) lives
// on platinum.dev — Vercel, served from apps/web (Next.js). The control plane
// serves the API + raw artifacts (openapi.json, /docs/*.md, og image) only.

// Root → API manifest. (UI is on platinum.dev / Vercel, not the API host.) Developers and agents that curl the
// API host read this first: until 2026-11-16 it claimed a "14 ms warm-start" no page publishes (the 14 ms figures
// in this codebase are the database round trip; the site says 400 ms) and sent `docs` to the private GitHub repo,
// a 404 for everyone outside the org. src/apiRootManifest.test.ts.
app.get('/', (c) => c.json({
  name: 'Platinum',
  description: 'Hardware-isolated sandboxes for AI agents — one microVM per sandbox.',
  version: '0.1',
  // This is the per-process manifest used by the CP deployment and host-roll
  // gates. It is deliberately non-secret and avoids treating a branch name or
  // an environment-file value as proof of what this listener is serving.
  sourceVersion: SOURCE_VERSION,
  routes: {
    health: '/health', openapi: '/openapi.json',
    automation: '/automation.md',
    metrics: '/metrics', sandboxes: '/v1/sandboxes', dashboard: 'https://platinum.dev/dashboard',
  },
  docs: 'https://platinum.dev/docs',
}));

// OpenAPI 3.1 spec — AUTO-GENERATED (100%, no hand-authoring) from the live Hono
// route table. Written to apps/api/openapi.json at DEPLOY (the boot writer below)
// and served as that static file — NOT computed per request. Falls back to a live
// gen only if the file isn't present yet (first request before the boot write). Users can
// generate clients with openapi-generator, Postman, etc.
const OPENAPI_PATH = import.meta.dir + '/../openapi.json';
// The boot writer below creates this exact document before a normal control
// plane can answer requests. Keep it in memory as well as on disk: on a cold
// Bun process, handing a just-written Bun.file straight back to the first HTTP
// request has produced a short response even though the handler returned 200.
// The file remains the deploy artifact/fallback; the in-memory copy makes the
// first client see the complete, already-generated byte sequence.
let bootOpenApiJSON: string | null = null;
// Feature-flagged namespaces are OMITTED from the spec (+ generated SDKs) when
// their flag is off — a disabled feature is invisible, not merely 404.
const hiddenApiPrefixes = (): string[] => [
  // Apps: granted per org at runtime (appsEnabled), so the public spec never names
  // it. from-git is its build primitive, behind the same grant.
  '/v1/apps', '/v1/templates/from-git',
  ...(cfgBool(K.BROWSERS_ENABLED) ? [] : ['/v1/browsers']),
  ...(cfgBool(K.RUNNERS_ENABLED) ? [] : ['/v1/runners']),
  // Workers: per org at runtime (cellRuntimeEnabled), so the spec hides the
  // namespace unless the runtime is on for everyone.
  ...(cfgBool(K.CELL_RUNTIME) ? [] : ['/v1/workers']),
  // PTXP-only operations (flags.ptxp_enabled; per org at runtime, where they
  // answer 404): out of the public spec, the docs and the SDKs unless PTXP is
  // on for everyone.
  ...(cfgBool(K.PTXP) ? [] : ['/v1/sandboxes/{id}/layout']),
  // Agent profiles (api/agentProfiles.ts): per org at runtime, so out of the
  // public spec unless they are on for everyone.
  ...(cfgBool(AGENT_PROFILES) ? [] : ['/v1/secrets/profiles']),
  // The PTXP internal-beta switch (api/ptxpAdmin.ts): an operator surface that
  // names PTXP, so never in the public spec, whatever the flag says.
  PTXP_ADMIN_PATH,
  // PTXP agent links (api/ptxpAgentLink.ts): private beta, never in the public spec.
  '/v1/ptxp',
  // Audio inference (api/inference.ts): private models only, granted per org,
  // so never in the public spec, the docs or the SDKs.
  '/v1/inference/audio',
  // Volume caches (api/caches.ts): experimental, granted per org
  // (limits.org_overrides[org].cacheMaxGiB), so never in the public spec yet.
  '/v1/caches',
  // Managed PI (agents/, api/agents.ts): experimental, granted per org
  // (limits.org_overrides[org].agents), so never in the public spec, the docs
  // or the SDKs yet; /agent-worker is the session sandboxes' machine channel.
  '/v1/agents',
  '/v1/sessions',
  // Agent runs (api/agentRuns.ts): behind the same grant plus flags.agent_profiles.
  '/v1/sandboxes/{id}/agent-runs',
  '/agent-worker',
  // marketing contact-form intake — a website implementation detail, not a
  // platform API; keep it out of the spec + generated SDKs permanently.
  '/v1/contact',
  // Cloud-browser vendor surfaces (compat/browsers): each vendor's own API reference describes
  // them, so they are never in Platinum's spec or SDKs.
  ...compatBrowserPrefixes(),
];
app.get('/openapi.json', async (c) => {
  if (bootOpenApiJSON !== null) {
    return new Response(bootOpenApiJSON, { headers: { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' } });
  }
  const f = Bun.file(OPENAPI_PATH);
  if (await f.exists()) return new Response(await f.text(), { headers: { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' } });
  return c.json(generateOpenApi(app, hiddenApiPrefixes()), 200, { 'cache-control': 'public, max-age=60' });
});

// /docs/<slug>.md → raw markdown from the repo's docs/ dir. ONLY the guides
// published in docs/meta.json are served — internal planning/ops notes
// (FEATURES.md, POSITIONING.md, prod-*-runbook.md, …) live in the same dir but
// must never be reachable raw, so we allowlist from meta.json (the same set the
// docs site publishes) rather than serving whatever exists on disk.
let _publicDocs: Set<string> | null = null;
async function publicDocSlugs(): Promise<Set<string>> {
  if (_publicDocs) return _publicDocs;
  for (const base of ['../../docs/', './docs/']) {
    const f = Bun.file(`${base}meta.json`);
    if (await f.exists()) {
      try {
        const meta = await f.json();
        const pages: string[] = (meta.pages ?? []).filter(
          (p: unknown): p is string => typeof p === 'string' && !p.startsWith('---') && p !== 'api',
        );
        _publicDocs = new Set(pages.map((p) => `${p}.md`));
        return _publicDocs;
      } catch { /* fall through to empty (deny-all) on malformed meta */ }
    }
  }
  return new Set();
}
app.get('/docs/:slug{[a-zA-Z0-9_-]+\\.md}', async (c) => {
  const slug = c.req.param('slug');
  const allowed = await publicDocSlugs();
  if (!allowed.has(slug)) return c.notFound();   // internal docs are never served raw
  for (const base of ['../../docs/', './docs/']) {
    const file = Bun.file(`${base}${slug}`);
    if (await file.exists()) {
      return new Response(file, { headers: {
        'content-type':  'text/markdown; charset=utf-8',
        'cache-control': 'public, max-age=60',
      }});
    }
  }
  return c.notFound();
});

// WebSocket bridge for /v1/sandboxes/:id/terminal — connects to in-VM agent on :18047,
// sends {"op":"pty"} handshake then pipes raw bytes both ways.
const port = parseInt(process.env.PORT ?? '3000');

// FAA boot gate: prove Postgres is reachable BEFORE binding the port. A DB that's
// unreachable or misconfigured (e.g. the pooler rejecting a startup parameter)
// crashes the CP loud here — never a silently-degraded follower bound to :3000
// with dead singletons. import.meta.main so importing this module (tests) never
// triggers the exit. See db/client.ts preflightDB().
if (import.meta.main) {
  await preflightDB();
  // Only the serving process: a script's idle pools say nothing about requests (db/client.ts).
  startPoolMonitor();
  // The floor too: a script that loads node.env must not hold the API's PT_DB_POOL_MIN connections (db/client.ts).
  startPoolFloor();
}
// Bootstrap platform admins from PT_ADMIN_EMAILS (idempotent, config-driven —
// replaces manual `UPDATE bauth_user SET role='admin'` on fresh clusters).
if (import.meta.main) await reconcileAdminEmails();

// Org-secret keyring: validated ONCE, here, for the same reason preflightDB is.
//
// Every other consumer of the keyring reaches it through keyringConfigured(),
// whose contract is to answer a boolean and swallow the diagnostic. So without
// a boot check, one typo in one PT_SECRETS_KEY_* — 63 hex chars, a path pasted
// where a key goes, two kids sharing bytes (which silently defeats rotation) —
// does not fail anything at start. It fails LATER, as /v1/secrets/* and every
// host lease answering 503, with the sentence naming the actual mistake
// constructed and discarded on every request. That is a config error presenting
// as an outage, and it is exactly the shape of failure a boot gate exists for.
//
// ABSENT is not BROKEN. A control plane with no org-secret keyring is a
// supported configuration (the feature is simply off), so it logs and carries
// on. Anything that mentions the feature at all — including a half-applied
// config — must be correct or the process refuses to start.
if (import.meta.main) {
  if (keyringAbsent()) {
    // A whole customer-facing feature off, announced only to stdout. A tenant
    // calling /v1/secrets/* gets a refusal they cannot explain, and a sandbox
    // that expects a sealed lease simply never receives its credential — which
    // presents as the application misbehaving, not as our configuration.
    capabilityLost('secrets.keyring.absent',
      'PT_SECRETS_ACTIVE_KID is unset, so /v1/secrets/* and sealed host leases are DISABLED. '
      + 'Tenants using org secrets will see refusals, and sandboxes expecting a sealed credential '
      + 'will run without one.');
  } else {
    try {
      assertKeyringValid();
      console.log(`[secrets] org-secret keyring ok — active kid ${process.env.PT_SECRETS_ACTIVE_KID}`);
    } catch (e: any) {
      console.error(
        `[secrets] CRITICAL: the org-secret keyring is configured but invalid — refusing to start.\n${e?.message ?? e}`,
      );
      process.exit(1);
    }
  }
}

console.log(`[control-plane] listening on :${port}`);

initSnapshotSig();
// Runtime config + feature flags (src/config.ts). We AWAIT the initial load
// (was fire-and-forget) so the billing-enforcement guard below sees the true
// DB-backed flag value. Subsequent refreshes on the ticker keep every instance
// in sync.
if (import.meta.main) await loadConfig();
startConfigRefresh();
// Warm on open (db/warmOnOpen.ts): the request pool starts cold and follows
// app_config on the config refresh beat, so limits.db_warm_on_open=0 stops it
// without a deploy, and a process that never runs this never warms.
//
// Seeded first from the registry the previous process left behind
// (warmOnOpen.ts, THE REGISTRY ACROSS A RESTART): without it a freshly swapped
// process opens its whole pool with nothing to warm, and every deploy paid
// 10-15 minutes of cold creates and starts. Written back every minute.
const warmPath = import.meta.main ? warmSnapshotPath() : null;
if (warmPath) {
  const s = await seedWarmFromSnapshot(warmPath).catch(() => null);
  console.log(s
    ? `[db.warm] seeded ${s.seeded} statement(s) from ${warmPath} (written ${Math.round(s.ageMs / 1000)} s ago)`
    : `[db.warm] no usable registry at ${warmPath}; starting empty`);
  setInterval(() => {
    writeWarmSnapshot(warmPath).catch((e) => console.warn(`[db.warm] registry write failed: ${e?.message ?? e}`));
  }, WARM_SNAPSHOT_EVERY_MS).unref();
}
applyWarmCap(cfgNumber(K.DB_WARM_ON_OPEN));
setInterval(() => applyWarmCap(cfgNumber(K.DB_WARM_ON_OPEN)), 20_000).unref();
// [db.egress] (db/egressMeter.ts): the control plane opts in to the window
// lines (stderr), the budget alert and the exit report. The budget is
// app_config, read at each window close, so limits.db_egress_budget_mbps
// changes it without a deploy. Not when a test imports this module.
if (import.meta.main) startEgressReporter(() => cfgNumber(K.DB_EGRESS_BUDGET_MBPS));
if (import.meta.main) startDenseRecipeGate();
// A key revoked or a member removed on ANOTHER control-plane process (the other
// blue-green colour, the other region) leaves this process's auth cache within
// about a second rather than at its 30 s TTL. Runs on every process, leader or
// not: every process has its own cache. authInvalidation.ts.
if (import.meta.main) startAuthInvalidationPoller();
startRequestMeter();
// Keeps a warm TLS connection to each inference upstream (inferenceWarm.ts).
if (import.meta.main) startInferenceWarmer();
// Fills the GPU box's model list so the first GET /v1/inference/models has it.
if (import.meta.main) void refreshBoxModels();
// THE SHADOW BACKLOG SAMPLER, DELIBERATELY OUTSIDE THE LEADER BLOCK.
//
// It feeds the ceiling that decides whether shadow capture adds a statement to
// the native settlement transaction, and that decision is made from module
// memory in whichever process is settling. Started under the leader it fed only
// the leader: every follower, both halves of a blue-green swap, and any process
// that has just lost the lease enforced no ceiling at all. This is the one part
// of the integration that must run everywhere, and it issues one bounded index
// probe per interval.
startBacklogSampler(db);
// Boot log of the enforcement posture + the ledger dedup-key check. See
// src/billingGuard.ts.
if (import.meta.main) { guardBillingEnforcement(); void assertLedgerDedupIndex(); }
// Bring the rows billing.mode projects (volume prices, storage/volume metering)
// to this build's policy. Writes nothing when they already match.
if (import.meta.main) void syncBillingPolicyRows();
// Singleton background workers — run on the elected leader only, so a second CP
// (HA pair, or a deploy overlap) can't double-reap / double-bill / double-spawn.
// Split across two lease scopes (see leader.ts):
//   GLOBAL — exactly-once fleet-wide (double-run = double-delete chunks / double-bill).
//   REGION — per-region; reach hosts over the region-LOCAL network.
// In a single-region deploy regionLeader === globalLeader, so all seven run on the
// one elected CP exactly as before.
globalLeader.runAsLeader(() => {
  // Global tables only (db/ownership.ts): webhook deliveries live in the home
  // database, so their retry loop runs where they are writable.
  startWebhookRetryLoop();
});
// auth_invalidations is global and append-only; the home-region leader prunes it.
startAuthInvalidationRetention(() => globalLeader.isLeader());
// webhook_deliveries is global too: the same leader deletes its old history.
startWebhookRetention(() => globalLeader.isLeader());
// The referral program: every cash ledger write (purchase, top-up, refund,
// chargeback) accrues its referrer's earning right after it commits
// (referralHook.ts), and the home-region leader's sweep releases held earnings
// and accrues anything a write missed. referral_* tables are global.
setAfterCashMoved(accrueAfterCash);
startReferralSweep(() => globalLeader.isLeader());
// Monthly usage statements (usageInvoices.ts). Each region's leader records its
// own share of last month's usage in the global table; the home region's global
// leader raises the statement once the shares add up to the global period total.
startUsageStatementLoops(() => regionLeader.isLeader(), () => globalLeader.isLeader());
// The post-cutover sentinel. Leader-only, same 60s cadence as the sampler, and
// it issues NO queries at all until billing.compact_read_from is set.
//
// It exists because the cutover pre-flight is honest about a failure it cannot
// prevent: fleet readiness is evidence, not proof — it can only see control
// planes that actually settled inside the readiness window, so one that is up,
// old and IDLE passes every check and then starts settling after the boundary
// is stamped. Its raw rows land above the boundary with no segment, no reader
// counts them, and the wallet is debited anyway. Nothing watched for that;
// uncoveredMeteredRows and verifyCutover both ran only when a human typed the
// command. See startBoundarySentinel.
//
// Started OUTSIDE runAsLeader's callback with the predicate injected, the way
// startSpendLimitRefresher is: the callback fires once on election, and this
// loop has to keep its own leadership check so a lost lease stops the scans
// rather than leaving two processes asking the same question.
startBoundarySentinel(() => globalLeader.isLeader());
startDbWaitSampler(() => regionLeader.isLeader());
// Metering that resumed into 'dual' (segment writers not seen recently) moves
// on to 'accumulators' as soon as the readiness gate accepts it. Leader-only;
// a no-op without a read of the database unless the mode is 'dual'.
setInterval(() => { if (globalLeader.isLeader()) void promoteMeteringIfReady(); }, 5 * 60_000).unref();
// The storage-reclaim loop: the only caller of the archive-tarball and
// archived-backup reapers (archiveTarballReap.ts, storageReclaim.ts). Region-scoped like the
// reconciler, with its own leadership check per pass for the same reason as
// startBoundarySentinel. Each reaper's flag still gates it.
startStorageReclaimLoop(() => regionLeader.isLeader());
// The DPA's 90-day erasure of archived orgs (orgErasure.ts): region leader, its
// own leadership check per pass, storage.org_erasure OFF by default.
startOrgErasureLoop(() => regionLeader.isLeader());
// Volume S3 API and shared volume file API counters (vol/volApiStats.ts):
// every process writes its last minutes to region_state once a minute, for
// alert-cron's vol_s3_* and vol_sharedfs_* alerts. One bounded row.
startVolApiStatsFlush(sql, `${process.env.HOSTNAME ?? 'cp'}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
// The telemetry store proves that it keeps orgs apart, now and every 10 minutes, or nobody reads it
// (telemetry/store.ts). Every process, for its own reads. Nothing without a store.
startTelemetrySelfTest();
// ... and what it is given to store goes to the process beside it (telemetry/client.ts). Nothing without a store.
startTelemetryClient();
// The archive memory drop (archiveMemoryDrop.ts): old archives stop pinning
// their guest-RAM image in S3. Region leader, own leadership check per pass,
// flags.archive_drop_memory OFF by default and dry run by default under it.
startArchiveMemoryDropLoop(() => regionLeader.isLeader());
// EXPERIMENTAL apps: the deploy queue's backstop (a deploy started on any control
// plane is driven there; what a dead one held is picked up here), the live apps'
// health, what GitHub shows of a deploy, the previews of pull requests, and the alerts. Region leader: app_deployments is regional.
startAppsWorker(() => regionLeader.isLeader());
startAppsMonitor(() => regionLeader.isLeader());
startCommitStatuses(() => regionLeader.isLeader());
startPreviews(() => regionLeader.isLeader());
startAppsAlerts(() => regionLeader.isLeader());
// Which VMs' logs the telemetry process beside it reads (apps/logFeed.ts). Nothing without a store.
startLogFeed(() => regionLeader.isLeader());
// Where the lines go beside the store, if their owner named a place (apps/logTargets.ts). Every control plane tells the process on its own box.
startLogTargets(() => regionLeader.isLeader());
// What an app prints does not stay on its VM's disk for ever (apps/logTrim.ts).
startAppLogTrim(() => regionLeader.isLeader());
startBrowserOrphanReaper(() => regionLeader.isLeader());
startBrowserStaleStartSweep(() => regionLeader.isLeader());
// Each granted org's browser warm pool, in this region (browsers/warmPool.ts; browsers.warm_pool_size 0 = off).
startBrowserWarmPool(() => regionLeader.isLeader());
// Each granted org's sandbox warm pool, in this region (sandboxPool.ts; limits.org_overrides[org].sandboxWarmPool).
startSandboxWarmPool(() => regionLeader.isLeader());
// Session recordings: the leader reads every running recorded browser's chunks out, settles open
// recordings of browsers that stopped, and erases recordings past their retention (regional).
startRecordingKeeper(() => regionLeader.isLeader());
// Every browser kind's current template (browsers/service.ts): built at boot and checked every
// 10 minutes while Browsers are on, so no create waits for a build. The home region's leader
// only: the template catalogue is global, and a build stamps its host's region on the row,
// which every create that names no region inherits.
startBrowserTemplateKeeper(() => isHomeRegion() && regionLeader.isLeader());
// Each region keeps its own copy of the current browser templates (browsers/regionCopies.ts).
startBrowserTemplateCopies(() => regionLeader.isLeader());
// Runners' abuse guard (runners/abuse.ts): stops runner VMs past their org's
// job time limit and flags mining-like ones. Region leader: the runner tables
// are regional.
startRunnerGuard(() => regionLeader.isLeader());
// Runners (runners/controller.ts): a runner VM per queued GitHub Actions job,
// removed once its job is done. Region leader: the runner tables are regional.
// Its own leadership check per pass and per spawn step; a webhook landing on a
// follower costs at most one pass of delay (the job row is the truth).
startRunnerController(() => regionLeader.isLeader());
// Runners' background work (runners/maintenance.ts): runs whose completion
// never came, repository ids, installation reconcile, test retention. Region leader.
startRunnerMaintenance(() => regionLeader.isLeader());
// The capacity plan: this region's allocation per org every 5 minutes, and the
// hosts it must own against the limits its orgs hold (capacitySampler.ts).
startCapacityPlanner(() => regionLeader.isLeader());
// The admin panel's analytics read hourly rollups this region's leader keeps
// current every 5 minutes, instead of raw rows per page load (adminRollups.ts).
startAdminRollups(() => regionLeader.isLeader());
// Browsers past their max_duration_minutes are paused, or deleted when they asked
// (browsers/expiry.ts). Region leader: browsers and sandboxes are regional.
startBrowserExpirySweep(() => regionLeader.isLeader());
// Kernel and Anchor sessions left idle past the timeout their create asked for END (released, then
// deleted) instead of pausing, as those vendors end them (compat/browsers/idleEnd.ts). Region leader.
startCompatIdleSweep(() => regionLeader.isLeader());
// Every API process beats the compat held-socket registry from boot (compat/browsers/heldActivity.ts):
// the idle sweep ends nothing while any live process's beat is stale.
idleEndHold.start();
// Sandboxes past their ttl_seconds are deleted (sandboxTtl.ts), and the named
// caches of runner VMs that are gone are promoted or discarded
// (runners/apiCaches.ts). Region leader: sandboxes and runner tables are regional.
startSandboxExpirySweep(() => regionLeader.isLeader());
startRunnerCacheSweep(() => regionLeader.isLeader());
// Every process keeps its own top-orgs answer warm (admin.ts startAdminWarmers).
startAdminWarmers();
// Connected buckets' sync runs (vol/source/service.ts): each starts in the
// process that queued it; the region leader picks up runs left queued and
// those whose process died mid-way (their lease lapsed).
startVolumeSourceRunLoop(() => regionLeader.isLeader());
// Volume S3 lifecycle rules (api/volumeS3.ts sweepS3Lifecycle): the region
// leader expires what a bucket's rules say has expired, bounded per run.
startVolumeS3LifecycleLoop(() => regionLeader.isLeader(), (req) => app.fetch(req));
// Every process that is not the region leader keeps the warm-snapshot configs a create restores
// from (flags.snapshot_resolve_followers, off by default): the baker below fills them on the
// leader only, so a create served anywhere else cold-booted (seedBaker.ts). Started outside
// runAsLeader with the predicate injected; it stops for good once this process bakes.
startSnapshotResolveFollower(() => regionLeader.isLeader());
regionLeader.runAsLeader(() => {
  startSeedBaker();
  startReconciler();
  // Ends this region's control-plane backends stuck mid-statement or idle in a
  // transaction (db/zombieBackends.ts, the 2026-10-31 hosts-lock incident).
  void import('./db/zombieBackends').then(({ startZombieBackendReaper }) => startZombieBackendReaper(dbControl));
  startHostReachabilityProbe();
  // Watch the other regions' CPs from outside: a region's own alerting runs on
  // its CP and cannot report that CP's absence (peerRegionWatch.ts, us-east 2026-11-19).
  void import('./peerRegionWatch').then(({ startPeerRegionWatch }) => startPeerRegionWatch());
  // Metering is regional: the sampler reads this region's sandboxes and
  // hosts, the status sampler this region's components, CAS GC this region's
  // bucket, the usage exporter this region's outbox. Each region runs its own;
  // the money side they produce reaches the global database through the
  // settlement outbox (billingSettlementShip), whose shipper runs here too.
  startBillingSampler();
  startStatusSampler();
  startCasChunkGc();
  // Shadow usage delivery. Leader-gated because two exporters delivering the
  // same rows is wasted work, not because correctness depends on it: claims
  // are lease-based and acknowledgements are conditional, so the brief overlap
  // a blue-green swap creates is already safe.
  startUsageExport(db, `${process.env.HOSTNAME ?? 'cp'}:${process.pid}`);
  startSettlementShipper();
  // Same shape, for audit: rows this region committed locally before answering
  // are carried to the global audit_events (audit.ts, auditOutboxShip.ts).
  startAuditOutboxShipper();
  // This region's direct-routing DNS (directCert.ts): records of hosts that are gone are deleted,
  // records on an old address moved. A no-op without the direct domain's DNS configuration.
  void import('./directCert').then(({ startDirectDnsReconciler }) => startDirectDnsReconciler(() => regionLeader.isLeader()));
});
// Memory self-watch. Deliberately NOT a leader singleton: every colour has its
// own cgroup and its own way to die, and the eight OOM kills of 2026-08-07/08
// hit whichever process happened to be serving. A leader-only watch would have
// been blind on exactly the process that was killed.
// Report queue depth on the same line as the memory sample — the growth and
// its cause belong in one place (see MAX_INFLIGHT).
registerInFlightProbe(() => ({ now: inFlight, peak: inFlightPeak }));
startMemoryWatch();
// NOT a leader singleton: every process that serves a create enqueues commands,
// so every process must be able to nudge the region that owns the host. A no-op
// when PT_REGION is unset.
installPeerWake();
// Cross-process wakes within the region (dbWake.ts): a host's held poll on the
// other process, and a webhook a follower recorded. Every process, leader or
// not; a no-op behind a transaction pooler with no PT_DB_LISTEN_URL.
if (import.meta.main) {
  installHostDbWake(); installSandboxEventsDbWake(() => cfgBool(K.SANDBOX_EVENTS_DB_WAKE)); installAccessChangeWake({ onDbWake, publishDbWake });
  // hosts.complete_cross_process: a boot of an org with the setting, handed to the other processes (bootOrgHint.ts).
  installBootHintDbWake((orgId) => cfgBool(K.SANDBOX_EVENTS_DB_WAKE) && completeCrossProcessEnabled(orgId));
  startDbWake();
}
// The vsock trust bundle must exist before the first host publishes its cert
// (vsockCa.ts) — a fresh control plane without it left every host unschedulable.
ensureVsockCaFile();
// NOT a leader singleton, deliberately. The spend-limit gate is read from an
// in-process cache, so every process that serves requests has to maintain its
// own copy or it fails open on limits the leader is enforcing. This pass writes
// nothing and sends nothing — the emails and dedup state stay with the sampler
// above. See startSpendLimitRefresher.
//
// It runs on the leader too. Skipping it on the GLOBAL leader assumed that
// process's sampler refreshes the cache, but the sampler runs on the REGION
// leader, elected separately, and only sweeps limits in the home region while
// metering is on. Whenever those differed, the process skipping the refresh
// served every request from an empty cache, which never blocks. One duplicate
// sweep per minute on the process that does both is the price of never
// depending on that.
startSpendLimitRefresher(() => false, dbControl);
// Leader-only: a cache node that stopped heartbeating breaks nothing (hosts
// fall through to object storage) and therefore tells nobody, which is how a
// node stays down for days. See cacheNodeStaleWatch.ts.
startCacheNodeStaleWatch(() => globalLeader.isLeader());
// Leader-only: keeps the residential proxy sub-user of this deployment topped up
// from the provider account pool, and pages when it cannot. See residentialRefill.ts.
startResidentialRefill(() => globalLeader.isLeader());
// Every node: probes each residential provider once a minute while two or more
// are configured, so this node's grants skip one that fails. See residentialHealth.ts.
startResidentialHealthProbe();
// Every node: settles the CAPTCHA solves nobody follows any more (billed once, or failed free),
// and reads the solver's balance every 10 minutes (an alert below the threshold). See browsers/captcha.ts.
startCaptchaLoops();
// Promotion credit with a lifetime (billing_promotions.credit_ttl_seconds): take
// back what is left unspent once it expires. Global tables, so the global leader.
startPromotionExpiry(() => globalLeader.isLeader());
// ChatGPT sign-ins behind agent profiles: the one place their tokens are refreshed (agentProfiles/chatgpt/).
startChatgptLoginLoops(() => globalLeader.isLeader(), () => regionLeader.isLeader());
// Volume GC, retention and reapers: region-local data, one CP per region.
startVolumeLoops(() => regionLeader.isLeader());
// A cell with no peer is on BUCKET acks — ~90 ms per durable write, surviving
// only the bucket — and nothing else says so: the sandbox is running, its
// health check passes, and requests are served. See cellPairingWatch.ts.
startCellPairingWatch(() => globalLeader.isLeader());
// Raw TCP exposures (tcpIngress.ts): every CP node binds its region's ports.
startTcpIngress();

// scopeServe: every request and WebSocket event runs inside requestScope, so the
// request pool can tell the statements a background loop sends on it apart
// (db/backgroundStatements.ts, [db.background.slow]).
const server = Bun.serve(scopeServe({
  port,
  // SO_REUSEPORT: lets a new CP instance bind this same port alongside the old
  // one during a blue-green deploy, so the port is never left unserved (proven:
  // zero refused requests across the handoff). Harmless with a single instance.
  reusePort: true,
  // Default is 10 s — that was killing the panel's audit / billing requests while
  // they waited on a Postgres connection during reconciler churn. 60 s gives the
  // pool room to recover under a hot panel.
  // The sandbox preview proxy does not use this value: it holds the timer at
  // PROXY_RESPONSE_HEAD_TIMEOUT_S while it waits for a response head, then
  // bounds an open body itself (ProxyIdleControl, PROXY_UPSTREAM_IDLE_MS).
  // Before 2026-11-16 this was its effective deadline, and a preview whose app
  // took longer than the host edge's 35 s to answer came back as a 502.
  // Third: fileUploadSpool.ts keeps its receive idle limit below this so a
  // stalled upload gets its 408 before Bun closes the socket, and file
  // downloads suspend it per request (responseStream.ts).
  idleTimeout: SERVER_IDLE_TIMEOUT_S,
  // Hard cap on request body size: the largest body a streamed volume file PUT
  // takes (PT_MAX_STREAMED_BODY_BYTES). Every other request is held to
  // MAX_REQUEST_BODY_BYTES (PT_MAX_REQUEST_BODY_BYTES, 128 MiB) at ingress
  // below (requestBodyCap.ts), with a 413 that names the limit where Bun's own
  // refusal had no body.
  maxRequestBodySize: STREAMED_BODY_MAX_BYTES,
  fetch: automationIngress<Server<any>>(userAgentCollector.observe, async (req, srv) => {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      // Malformed request-target — internet scanners and HTTP CONNECT proxy
      // probes hit the public :443 with an authority-form target (e.g.
      // "1.1.1.1:443") or a bare "/", which new URL() can't parse and would
      // THROW here, spamming Sentry with ERR_INVALID_URL ("… cannot be parsed
      // as a URL"). No legitimate client reaches this — Bun hands real requests
      // an absolute URL — so reject junk cleanly instead of erroring.
      return new Response('bad request', { status: 400 });
    }
    // A session cookie name carried twice means a page on a sibling host (a
    // sandbox preview) planted one (auth/plantedSessionCookie.ts): the request
    // is signed out. Stripped from the ORIGINAL request, in place, so the
    // WebSocket branches below that authenticate `req` itself (srv.upgrade
    // needs it) see the same cookies as Hono does.
    let planted: PlantedSessionCookies | null = null;
    try {
      planted = plantedSessionCookies(req.headers.get('cookie'));
      if (planted) {
        if (planted.stripped) req.headers.set('cookie', planted.stripped);
        else req.headers.delete('cookie');
        logPlantedSessionCookies(planted.names, url.pathname, req.headers.get('host') ?? '', req.headers.get('origin'), req.headers.get('referer'));
      }
    } catch (e: any) {
      console.warn(`[auth] planted-cookie check error: ${e?.message ?? e}`);
    }
    // Stamp the *real* TCP peer IP on the request and strip any client-supplied
    // value of the same header. clientIp() trusts this header inside handlers.
    const peerIP = srv.requestIP(req)?.address ?? '';
    const headers = new Headers(req.headers);
    headers.delete('x-pt-peer-ip');
    if (peerIP) headers.set('x-pt-peer-ip', peerIP);
    // Set by the front proxy's site for customers' hostnames, the only way one of
    // them reaches us (infra/caddy/install-custom-domains.sh). With it the request
    // is a custom domain's or nobody's, never the API's; without it nothing here
    // looks at the Host any differently than before custom domains existed. So a
    // client that sends it itself, past a front proxy that does not strip it, only
    // turns its own request into a 404: it can take nothing from anyone else.
    const customSite = headers.has('x-pt-custom-site');
    headers.delete('x-pt-custom-site');
    headers.delete(PLANTED_SESSION_HEADER);
    if (planted) headers.set(PLANTED_SESSION_HEADER, planted.names.join(','));
    // The request-body cap for every route but a volume file PUT (Bun's own cap is the larger one).
    const overCap = declaredBodyRefusal(req, url.pathname);
    if (overCap) return overCap;
    const capped = cappedChunkedBody(req, url.pathname);
    let reqWithPeer = capped ? new Request(req, { headers, body: capped, duplex: 'half' } as RequestInit) : new Request(req, { headers });
    // Per-request server controls (srv.timeout) need the original; see responseStream.ts.
    bindServerRequest(reqWithPeer, req);

    // Admission control. This is the ONLY choke point that also covers the
    // pre-Hono short-circuits below (e2b hosts, sandbox preview, terminal
    // upgrade); no Hono middleware can see them.
    //
    // Wrapped in try/catch and never allowed to break ingress: it runs on 100%
    // of traffic ahead of Hono's onError, so a bug here would 429 or 500
    // everything, including host-agent traffic, which is the exact outage it
    // exists to prevent. Defaults to log-only mode (PT_PREAUTH_MODE).

    // isPreviewHost is hoisted so the verification-email gate below reuses the
    // SAME decision rather than re-deriving it from the matchers (the two must
    // never disagree). It stays false if the block throws, which can only
    // over-apply a single-path throttle to preview traffic, never under-apply.
    let isPreviewHost = false;
    try {
      const incomingHost = req.headers.get('host') ?? '';
      // Preview / e2b service hosts carry TENANT APPLICATION traffic (a single
      // SPA page load is 100+ subresources) and never reach auth.ts. Computed
      // with the same matchers the routing below uses, so the gate and the
      // router can never disagree about what a preview host is.
      isPreviewHost = Boolean(
        // A visitor's request to a customer's site: it never reaches the API (below), so the API's rates are not its.
        matchProxyHost(incomingHost) || customSite ||
        (e2bDomainConfigured() && cfgBool(K.COMPAT_E2B_ENABLED) &&
          (!!matchEnvdHost(incomingHost) || matchE2bApiHost(incomingHost) || !!matchE2bServiceHost(incomingHost))));
      const limited = preAuthGate(reqWithPeer, req.method, url, isPreviewHost);
      // Braked HERE rather than inside the gate, so preAuthGate stays what its
      // docblock promises: pure, synchronous, no awaits, running on 100% of
      // ingress. The brake belongs to the response, not to the decision — the
      // gate has already decided, nothing is held, and this is the only ingress
      // path a denied request can leave by. Same argument as every other lane:
      // this refusal costs a Map lookup and would otherwise set its own arrival
      // rate. Retry-After is left exactly as deniedResponse() set it.
      if (limited) { await brakeShed('ratelimit'); return limited; }
    } catch (e: any) {
      console.warn(`[preauth] gate error (fail-open): ${e?.message ?? e}`);
    }

    // Verification-email throttle. Sits HERE, next to the pre-auth gate, rather
    // than in a Hono middleware on the /api/auth mount, for the same reason
    // that gate does: this is the only choke point that also covers the
    // pre-Hono short-circuits below, so there is no host or upgrade path that
    // can route around it. Unlike preAuthGate it always enforces, and it reads
    // the body (from a clone) to key on the target address, hence its own
    // await and its own fail-open catch. See verifyEmailGate.ts.
    try {
      const denied = await verifyEmailSendGate(reqWithPeer, req.method, url, isPreviewHost);
      if (denied) return denied;
    } catch (e: any) {
      console.warn(`[verifygate] gate error (fail-open): ${e?.message ?? e}`);
    }

    // Custom domains for apps (apps/domains.ts), by the customers' site alone: a
    // verified hostname goes on to the preview gateway below, over HTTP and
    // WebSocket; any other name that is no guest's is answered here.
    const host = req.headers.get('host') ?? '';
    const guest = matchProxyHost(host) || (e2bDomainConfigured() && cfgBool(K.COMPAT_E2B_ENABLED) && (matchEnvdHost(host) || matchE2bServiceHost(host)));
    const custom = customSite && !guest;
    if (custom) {
      const refusal = await customSiteRefusal(host, reqWithPeer.headers);
      if (refusal) return refusal;
    }

    // e2b-compatibility host routing (flags.compat_e2b_enabled + PT_E2B_DOMAIN).
    // Runs BEFORE the sandbox-preview gateway because the envd control host
    // `<49983>-<id>.<domain>` must NOT fall into proxySandboxRequest — it is
    // translated to vsock RPC at the CP, not proxied into the VM. A user's own
    // service port (`3000-<id>.<domain>`, the URL `sandbox.getHost(port)`
    // returns) IS proxied into the VM: the matchE2bServiceHost branch below
    // re-hosts it onto the existing sandbox-preview gateway by rewriting the
    // Host to `<port>-<id>.<PT_SBX_DOMAIN>` and handing it to the very same
    // proxySandboxRequest / resolveSandboxWebSocketUpgrade path the native
    // preview URLs use. getHost() URLs only ever serve ports the sandbox exposed
    // public; the exposed-port + HMAC gate stays enforced downstream at the host
    // edge, unchanged by this rewrite.
    if (e2bDomainConfigured() && cfgBool(K.COMPAT_E2B_ENABLED)) {
      const incomingHost = req.headers.get('host') ?? '';
      const envd = matchEnvdHost(incomingHost);
      if (envd) return handleEnvdRequest(reqWithPeer, envd.shortId);
      if (matchE2bApiHost(incomingHost)) return e2bControlPlane.fetch(reqWithPeer, srv);
      const svc = matchE2bServiceHost(incomingHost);
      if (svc) {
        // The e2b service URL rides the SAME preview gateway as native
        // <port>-<id>.<PT_SBX_DOMAIN> URLs. That gateway is only reachable when
        // PT_SBX_DOMAIN is configured — without it there is no proxy path to
        // hand off to, so fail loud rather than fall through to the API.
        const sbxDomain = sandboxDomainConfigured();
        if (!sbxDomain) {
          return new Response('preview domain not configured for e2b service URLs', { status: 503 });
        }
        const mappedHost = `${svc.port}-${svc.shortId}.${sbxDomain}`;
        const mappedHeaders = new Headers(reqWithPeer.headers);
        mappedHeaders.set('host', mappedHost);
        // proxySandboxRequest / resolveSandboxWebSocketUpgrade re-parse the Host
        // header themselves (sandboxProxy.ts) so rewriting it is sufficient — no
        // need to touch the URL or sandboxProxy.ts. x-pt-peer-ip is carried over.
        const mappedReq = new Request(reqWithPeer, { headers: mappedHeaders });
        // Mirror the preview block's split EXACTLY:
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          // srv.upgrade() needs the ORIGINAL Request — reconstructed ones lose
          // Bun's internal socket reference (verified elsewhere: passing a
          // rebuilt Request returns false, passing req works). Header parsing
          // inside resolveSandboxWebSocketUpgrade uses mappedReq so it sees the
          // rewritten Host (and the stamped x-pt-peer-ip).
          // A browser's display stream opens for a live link only, which this route never takes.
          const screen = screenRefusal(mappedReq);
          if (screen) return screen;
          const r = await resolveSandboxWebSocketUpgrade(mappedReq);
          if (r.kind === 'response') return r.response;
          const no = await tagCdpSocket(r.data); if (no) { r.data.release?.(); return no; }
          // The edge leg first, so the 101 names the guest's subprotocol and an
          // edge refusal is its own status (sandboxProxy.ts prepareSandboxProxyUpstream).
          const up = await prepareSandboxProxyUpstream(r.data, req.signal);
          if (!up.ok) { r.data.release?.(); return up.response; }
          // Bun's type for `data` is too narrow vs runtime — same `as any` cast
          // the preview/terminal upgrades use. Runtime accepts arbitrary object.
          const ok = srv.upgrade(req, { data: r.data as any, ...(up.protocol ? { headers: { 'Sec-WebSocket-Protocol': up.protocol } } : {}) });
          if (!ok) { abandonSandboxProxyUpstream(r.data, req.signal); r.data.release?.(); }
          return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
        }
        // Pass the ORIGINAL req.signal: reconstructed Requests lose Bun internals
        // (see the notes above), and the signal is what bounds the upstream forward.
        return proxySandboxRequest(mappedReq, req.signal, () => suspendServerIdleTimeout(srv, req), (seconds) => setServerRequestTimeout(srv, req, seconds));
      }
    }

    // Sandbox preview-URL gateway. When PT_SBX_DOMAIN is set and the Host
    // header matches `<port>-<shortid>.<PT_SBX_DOMAIN>`, fan out to the
    // sandbox host that currently owns the sandbox (lookup via Postgres).
    // Falls through to the regular API on a non-matching Host. App URLs have a
    // domain of their own (appDomain.ts), so either setting alone turns this on.
    {
      const incomingHost = req.headers.get('host') ?? '';
      if (custom || matchProxyHost(incomingHost)) {
        // WebSocket upgrade — must be done from the Bun.serve fetch handler
        // (only `srv.upgrade()` has the raw connection). HTTP path
        // (proxySandboxRequest) opens a fresh TCP socket to the host edge
        // and can't carry a WS upgrade through. So branch here: ws → call
        // resolveSandboxWebSocketUpgrade and use srv.upgrade; everything
        // else continues through the existing HTTP proxy.
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          // srv.upgrade() needs the ORIGINAL Request — reconstructed ones lose
          // Bun's internal socket reference (verified: passing reqWithPeer
          // returns false, passing req works). Same pattern as the terminal
          // upgrade below. Header parsing inside resolveSandboxWebSocketUpgrade
          // can still use reqWithPeer to see the stamped x-pt-peer-ip.
          // A live link's token is checked first and swapped for one of ours (browsers/liveRelay.ts);
          // a browser's display stream opens for a live link only.
          const live = await liveUpgrade(reqWithPeer);
          if (live instanceof Response) return live;
          // flags.browser_fast_cdp_connect: a CDP URL's revocation and handoff reads start now, beside the route
          // read, instead of one after another (browsers/liveRelay.ts earlyCdpReads); judged where they were.
          const early = !live && browserFastCdpConnectEnabled() ? await earlyCdpReads(reqWithPeer) : undefined;
          const r = await resolveSandboxWebSocketUpgrade(live?.req ?? reqWithPeer, early);
          if (r.kind === 'response') return r.response;
          const no = await tagCdpSocket(r.data, live?.link, live ?? {}); if (no) { r.data.release?.(); return no; }
          // The edge leg first, so the 101 names the guest's subprotocol and an
          // edge refusal is its own status (sandboxProxy.ts prepareSandboxProxyUpstream).
          const up = await prepareSandboxProxyUpstream(r.data, req.signal);
          if (!up.ok) { r.data.release?.(); return up.response; }
          // Bun's type for `data` is too narrow vs runtime — same `as any` cast
          // the terminal upgrade below uses. Runtime accepts arbitrary object.
          const ok = srv.upgrade(req, { data: r.data as any, ...(up.protocol ? { headers: { 'Sec-WebSocket-Protocol': up.protocol } } : {}) });
          if (!ok) { abandonSandboxProxyUpstream(r.data, req.signal); r.data.release?.(); }
          return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
        }
        // Pass the ORIGINAL req.signal: reconstructed Requests lose Bun internals
        // (see the notes above), and the signal is what bounds the upstream forward.
        return proxySandboxRequest(reqWithPeer, req.signal, () => suspendServerIdleTimeout(srv, req), (seconds) => setServerRequestTimeout(srv, req, seconds));
      }
    }

    // A compat surface's short id (lowercase ULID, no `sbx_`) names the same
    // sandbox on /v1. Canonicalized here so the terminal upgrade below and every
    // Hono route, cache key and scope check see the stored id (sandboxIdPath.ts).
    const canonical = canonicalSandboxRequest(reqWithPeer);
    if (canonical) {
      url = new URL(canonical.url);
      bindServerRequest(canonical, req);
      reqWithPeer = canonical;
    }

    // WS upgrades for terminal — Hono passthrough doesn't handle upgrade cleanly.
    if (url.pathname.endsWith('/terminal') && url.pathname.startsWith('/v1/sandboxes/')) {
      const sandboxId = url.pathname.split('/')[3];
      // Three credential paths: cookie session (browser), Authorization header
      // (SDK / programmatic), or ?token= query (legacy compat for clients that
      // can't set headers on a WS upgrade — kept for the in-dashboard xterm
      // which now sends the cookie via credentials:'include').
      // This branch short-circuits BEFORE app.fetch(), so app.onError never
      // runs here: map an auth-concurrency shed to 503 explicitly. Without this
      // an overload would surface as an unhandled rejection, not a retryable
      // status, and the dashboard terminal would look permanently broken.
      let auth: AuthCtx | null;
      // The session opens a terminal from the dashboard's own pages only
      // (auth/previewCsrf.ts): a WebSocket is outside CORS and this branch runs
      // before authMiddleware. On any other page the cookie is not read, so a
      // key there, in the header or in `?token=`, stands on its own and a junk
      // one opens nothing.
      const foreign = isForeignSocket(req.headers);
      let asked: Request = req;
      if (foreign) {
        const headers = new Headers(req.headers);
        headers.delete('cookie');
        asked = new Request(req.url, { headers });
        bindServerRequest(asked, req);
      }
      const token = url.searchParams.get('token');
      try {
        auth = (await authenticateRequest(
          asked.headers.get('authorization') ?? undefined,
          asked.headers.get('cookie') ?? undefined,
          asked,
        )) ?? (token ? await authenticate(token) : null);
      } catch (e: any) {
        if (e instanceof AuthOverloadedError || e?.name === 'AuthOverloadedError') {
          return new Response('overloaded', { status: 503, headers: { 'retry-after': '1' } });
        }
        throw e;
      }
      if (!auth && foreign) return new Response("forbidden: your session opens a terminal from the dashboard's own pages only", { status: 403 });
      if (!auth) return new Response('unauthorized', { status: 401 });
      // Host confinement. This branch short-circuits BEFORE app.fetch(), so the
      // authMiddleware check never runs here — enforce it explicitly. A host
      // credential has no business opening an interactive PTY: /terminal is not
      // on its allowlist, and without this a stolen host key would get a root
      // shell in a sandbox (terminalScopeAllowed's "unscoped ⇒ allow" branch is
      // only closed because host keys now carry a literal ['host:*']).
      if (hostConfinementDenial(auth, 'GET', url.pathname)) {
        return new Response('forbidden: host credentials cannot open a terminal', { status: 403 });
      }
      // PT_ADMIN_IP_ALLOWLIST: an admin opens any tenant's root shell here, and
      // this branch never reaches authMiddleware's check (adminGate.ts).
      if (auth.role === 'admin' && !adminIpAllowedFor(reqWithPeer.headers, url.pathname)) {
        return new Response('forbidden', { status: 403 });
      }
      // Scope guard — this branch short-circuits BEFORE app.fetch(), so Hono's
      // /v1/* scope middleware never runs for the terminal route. Enforce it
      // here: an interactive PTY is a write-class capability. Unscoped creds
      // (sessions / ADMIN_TOKEN / host keys), admin role, and '*' bypass; a
      // scoped org key must carry sandboxes:write, else a sandboxes:read key
      // would be handed a shell.
      if (!terminalScopeAllowed(auth)) {
        return new Response('insufficient_scope: terminal requires sandboxes:write', { status: 403 });
      }
      // Object-level confinement, for the same short-circuit reason as above: a
      // `sandbox:<id>` key passes the scope check (it IS a sandboxes:write-class
      // credential), so without this it would be handed a root PTY on ANY
      // sandbox in the org. A shell is the most powerful thing this API grants —
      // it must be confined to the scoped sandbox and its children.
      {
        const termRoots = scopedSandboxIds(auth.scopes);
        if (termRoots.length && !(await inScope(sandboxId, termRoots))) {
          return new Response('forbidden: this API key is scoped to another sandbox', { status: 403 });
        }
      }
      // Ownership, runtime, state and the Upgrade header are all refused HERE,
      // with an HTTP status, rather than as a close frame after the 101 — see
      // terminalPreflight.ts. websocket.open re-reads the row and repeats the
      // ownership and runtime checks for whatever changed in between.
      {
        const { sandboxes } = await import('./db/schema');
        const { eq } = await import('drizzle-orm');
        const [row] = await db.select({
          orgId: sandboxes.orgId, state: sandboxes.state, runtime: sandboxes.runtime, deletedAt: sandboxes.deletedAt,
          metadata: sandboxes.metadata,
        }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
        const refused = terminalPreflight(sandboxId, row, auth, req.headers.get('upgrade'));
        if (refused) return refused;
        // A sealed browser's sandbox gets no shell (browsers/sealedSandbox.ts); only browsers' sandboxes
        // are asked, once ownership is proven above, and an unsealed one is recorded as touched.
        const { browserSandboxSealed, pooledBrowserSandbox } = await import('./browsers/sealedSandbox');
        // A warm-pool browser's sandbox (browsers/warmPool.ts) is no caller's until claimed: not found.
        if (pooledBrowserSandbox(row?.metadata)) return new Response('sandbox not found', { status: 404 });
        if (await browserSandboxSealed(sandboxId, row!.metadata, { touch: true })) {
          const sealedRefused = terminalPreflight(sandboxId, { ...row!, sealed: true }, auth, req.headers.get('upgrade'));
          if (sealedRefused) return sealedRefused;
        }
      }
      // The per-sandbox cap on long-held calls (sandboxHolds.ts). No Hono
      // limiter sees this branch, and each open costs two sandbox reads, a TLS
      // dial and a guest `bash -l`, so the cap is taken HERE, after ownership is
      // proven and before the 101: a refusal is an HTTP 429 with a body, not a
      // socket that opens and dies. The slot rides on ws.data and is released
      // in websocket.close, which Bun runs for every upgraded socket.
      const ok = await upgradeUnderHold(sandboxId, 'terminal', auth, (releaseHold) =>
        srv.upgrade(req, { data: { sandboxId, authRole: auth.role, authOrgId: auth.orgId, releaseHold } as any }));
      if (ok instanceof Response) return ok;
      // The Upgrade header was checked above, so a refused upgrade is a malformed
      // handshake (no Sec-WebSocket-Key, wrong version): the caller's, not ours.
      return ok ? (undefined as any) : new Response(JSON.stringify({ error: 'invalid websocket handshake', code: 'bad_request' }),
        { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return app.fetch(reqWithPeer, srv);
  }),
  websocket: {
    // One config for every socket this server upgrades: the preview relay's
    // client message size (Bun's 16 MiB) and send buffer, made explicit
    // (guestWebSocket.ts says why).
    ...PREVIEW_WS_SERVE_LIMITS,
    async open(ws) {
      liveWS.add(ws);
      // Sandbox-proxy WS tunnel (preview URLs): delegate the whole flow to
      // sandboxProxy.ts. Returning early avoids touching the terminal state
      // machine below.
      if ((ws.data as any)?.kind === 'sandbox-proxy') {
        openSandboxProxyUpstream(ws as any);
        return;
      }
      // KEEPALIVE. Bun.serve's idleTimeout (60 s, above) applies to WebSockets, and
      // an interactive terminal is legitimately silent for minutes: a TUI like Claude
      // Code sitting at its prompt sends nothing and receives nothing. The socket was
      // therefore being closed mid-session; the client reconnected, and the fresh
      // `bash -l` printed its prompt + the echoed init line into an xterm that was
      // still showing tmux's ALTERNATE screen — so a shell prompt appeared painted
      // through the middle of the running TUI, and only a manual refresh (clean
      // attach + full redraw) cleared it. Reported 2026-07-27.
      //
      // A ping is the right keepalive: it resets the idle timer without putting a
      // single byte into the PTY (anything sent as data would be typed into the
      // user's shell). Browsers cannot send pings from JS, so this has to be the
      // server's job. Interval is well under the timeout so one dropped ping is
      // harmless. Cleared in close() — see the paired clearInterval there.
      (ws.data as any).keepAlive = setInterval(() => {
        try { ws.ping(); } catch { /* socket already going away */ }
      }, 25_000);
      const { sandboxId, authRole, authOrgId } = (ws.data as any);
      // Keystrokes that arrive before the tunnel to the guest PTY is up are
      // queued, not dropped: terminalUpstream.ts says why a plain buffer flushed
      // after the connect was not enough. Created before the first await, because
      // message() can run while open() is still awaiting.
      (ws.data as any).upstream = new TerminalUpstream();
      shellOpened(ws);
      try {
        const { db } = await import('./db/client');
        const { sandboxes } = await import('./db/schema');
        const { eq } = await import('drizzle-orm');
        const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
        if (!sbx) { ws.close(1011, 'no sandbox'); return; }
        // Org-scope enforcement — non-admin tokens can only terminal into
        // their own org's sandboxes.
        if (authRole !== 'admin' && sbx.orgId !== authOrgId) {
          ws.close(1008, 'forbidden'); return;
        }
        // CAPABILITY GATE, for the same short-circuit reason as the auth, host
        // confinement and scope checks above: the upgrade is handled before
        // app.fetch(), so the runtimeGate middleware in api/sandboxes.ts never
        // sees it.
        //
        // Without this a runtime that declares `pty: false` still gets a root
        // PTY. Measured on a dev cell: /exec, /files, /snapshots, /fork,
        // and /resize all answered 501
        // runtime_capability_unsupported, and this WebSocket handed over
        //   root@aec-sandbox:/# echo PTYPROOF_$((6*7))
        //   PTYPROOF_42
        // A shell is the most powerful thing this API grants; a runtime that
        // says it has no terminal must not be the exception that gives one.
        //
        // Fails OPEN on an unknown runtime, exactly as runtimeRefusal() does —
        // a row written by a newer control plane must not lose its terminal.
        const { runtimeCapabilities } = await import('./runtimes');
        const caps = runtimeCapabilities(sbx.runtime ?? 'microvm');
        if (caps && !caps.pty) {
          ws.close(1008, `runtime '${sbx.runtime}' does not support an interactive terminal`);
          return;
        }
        // The CP can't reach the in-VM agent directly — it lives on AF_VSOCK
        // inside Cloud Hypervisor on a sandbox host. So we tunnel through the
        // host-agent's vsock-rpc proxy, using a custom HTTP Upgrade ("aec-pty")
        // that hijacks the TCP connection into raw bidi after a 101 response.
        const { vsockProxyHostFor, vsockProxyTLSOpts, VSOCK_PROXY_PORT_EXPORT: VSOCK_PROXY_PORT, VSOCK_PROXY_TOKEN_EXPORT: VSOCK_PROXY_TOKEN }
          = await import('./invmAgent');
        const proxyHost = await vsockProxyHostFor(sbx.id);
        if (!proxyHost) { ws.close(1011, 'no host'); return; }
        const tls = await vsockProxyTLSOpts();
        const wsRef = ws;
        // Open TLS to host-agent and write the upgrade request manually.
        const sock = await Bun.connect({
          hostname: proxyHost,
          port: VSOCK_PROXY_PORT,
          tls: tls as any,
          socket: {
            data(_s, data) {
              // Box→client output keeps the idle clock fresh — a command
              // streaming output (e.g. a long build the user is watching) is
              // not idle. Throttled 30s; only flows while the WS/tab is open.
              touchActivity(sandboxId);
              shellUsed(wsRef.data);
              try {
                const st = (ws.data as any) || {};
                if (!st.upgradedSeen) {
                  // Strip HTTP response headers up to the \r\n\r\n delimiter,
                  // then forward everything after as raw bytes.
                  const buf = st.headerBuf
                    ? new Uint8Array(st.headerBuf.length + data.length)
                    : data;
                  if (st.headerBuf) {
                    buf.set(st.headerBuf, 0);
                    buf.set(data, st.headerBuf.length);
                  }
                  // Find \r\n\r\n
                  let end = -1;
                  for (let i = 3; i < buf.length; i++) {
                    if (buf[i-3] === 0x0D && buf[i-2] === 0x0A && buf[i-1] === 0x0D && buf[i] === 0x0A) { end = i + 1; break; }
                  }
                  if (end < 0) { st.headerBuf = buf; (ws.data as any) = st; return; }
                  const head = new TextDecoder().decode(buf.subarray(0, end));
                  if (!head.startsWith('HTTP/1.1 101')) {
                    try { wsRef.close(1011, 'upgrade refused: ' + head.split('\r\n')[0]); } catch {}
                    return;
                  }
                  st.upgradedSeen = true;
                  st.headerBuf = null;
                  st.ackBuf = new Uint8Array(0);   // accumulator for the framed ack
                  st.ackStripped = false;
                  (ws.data as any) = st;
                  // Forward leftover bytes from the same TCP segment through
                  // the ack-strip path below.
                  if (end < buf.length) data = Buffer.from(buf.subarray(end));
                  else return;
                }
                // The in-VM agent emits ONE length-prefixed JSON frame as
                // RPC ack before switching the socket to raw PTY mode:
                //   [u32 BE length][{"ok":true,"exit_code":0}]
                // Forwarding it makes the user's xterm show that JSON before
                // the shell prompt. Swallow exactly those length+body bytes
                // and start passthrough on the byte after.
                if (!st.ackStripped) {
                  const merged = new Uint8Array(st.ackBuf.length + data.length);
                  merged.set(st.ackBuf, 0); merged.set(data, st.ackBuf.length);
                  if (merged.length < 4) { st.ackBuf = merged; return; }
                  const len = ((merged[0] << 24) | (merged[1] << 16) | (merged[2] << 8) | merged[3]) >>> 0;
                  // Sanity bound — anything wildly larger means we're not
                  // actually looking at a length prefix; bail to passthrough.
                  if (len > 64 * 1024) {
                    st.ackStripped = true; st.ackBuf = null;
                    (ws.data as any) = st;
                    st.upstream?.markReady();
                    try { wsRef.send(merged); } catch {}
                    return;
                  }
                  if (merged.length < 4 + len) { st.ackBuf = merged; return; }
                  st.ackStripped = true; st.ackBuf = null;
                  (ws.data as any) = st;
                  st.upstream?.markReady();
                  const tail = merged.subarray(4 + len);
                  if (tail.length) try { wsRef.send(tail); } catch {}
                  return;
                }
                wsRef.send(data);
              } catch {}
            },
            // A shell of an app says first why its VM went, if it did (apps/shell.ts).
            async close() { if (!await shellCutOff(wsRef)) try { wsRef.close(1000, 'remote closed'); } catch {} },
            drain() { (wsRef.data as any)?.upstream?.drain(); },
            error(_s, err) { try { wsRef.close(1011, String(err)); } catch {} },
            open(s) {
              const req =
                `GET /v1/vsock-rpc-pty/${encodeURIComponent(sandboxId)} HTTP/1.1\r\n` +
                `Host: ${proxyHost}:${VSOCK_PROXY_PORT}\r\n` +
                `Authorization: Bearer ${VSOCK_PROXY_TOKEN}\r\n` +
                `Upgrade: aec-pty\r\n` +
                `Connection: Upgrade\r\n` +
                `\r\n`;
              // `open` runs after the TLS handshake, so this is the first moment a
              // write is not discarded. The request leads; keystrokes follow once
              // the PTY is attached.
              const up = (wsRef.data as any)?.upstream as TerminalUpstream | undefined;
              up?.attach((b) => s.write(b));
              up?.sendControl(new TextEncoder().encode(req));
            },
          },
        });
        (ws.data as any).sock = sock;
        // The client went while this was connecting: close() has run, found no
        // socket to end, and will not run again. Left open, the guest's shell
        // would stay, with its slot already given back.
        if (ws.readyState !== WebSocket.OPEN) sock.end();
      } catch (e) {
        try { ws.close(1011, String(e)); } catch {}
      }
    },
    message(ws, message) {
      // A live link's command, or an agent's while a person has control (browsers/liveRelay.ts).
      if (cdpMessage(ws as any, message)) return;
      if ((ws.data as any)?.kind === 'sandbox-proxy') {
        // Also keeps the idle clock, unless the upgrade was plumbing (sandboxProxy.ts).
        forwardSandboxProxyMessage(ws as any, message);
        return;
      }
      // Terminal keystrokes keep the idle clock fresh so an interactive
      // session isn't auto-stopped under the user. Throttled 30s.
      touchActivity((ws.data as any).sandboxId);
      shellUsed(ws.data);
      const bytes = typeof message === 'string'
        ? new TextEncoder().encode(message)
        : (message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message as any));
      const up = (ws.data as any).upstream as TerminalUpstream | undefined;
      if (up && !up.push(bytes)) {
        try {
          ws.close(OVERFLOW_CLOSE_CODE, up.isReady
            ? 'terminal input backlog full: the guest is not reading'
            : 'too much input before the terminal was ready');
        } catch {}
      }
    },
    // The browser drained what Bun.serve was holding for it: a preview tunnel
    // resumes reading its edge leg, which it paused when the browser fell
    // behind (sandboxProxy.ts). Terminals keep their own flow control.
    drain(ws) {
      if ((ws.data as any)?.kind === 'sandbox-proxy') drainSandboxProxy(ws as any);
    },
    close(ws, code, reason) {
      liveWS.delete(ws);
      // The terminal's long-held slot (upgradeUnderHold). Idempotent, and a
      // no-op on every other kind of socket.
      releaseSocketHold(ws.data);
      shellClosed(ws.data);
      // Paired with the keepalive interval started in open(). Must run for EVERY
      // kind (including the early-return sandbox-proxy path) — a surviving timer
      // pins its ws forever and leaks one interval per closed connection.
      const ka = (ws.data as any)?.keepAlive;
      if (ka) { clearInterval(ka); (ws.data as any).keepAlive = null; }
      if ((ws.data as any)?.kind === 'sandbox-proxy') {
        closeSandboxProxyUpstream(ws as any, code, reason);
        return;
      }
      (ws.data as any)?.upstream?.close();
      try { (ws.data as any).sock?.end(); } catch {}
    },
  },
}));

// Worker storage on its own listener, for bodies past the cap above (see
// workerStorageServeOptions). The DNS-only PT_WORKER_STORAGE_URL site proxies here.
const workerStoragePort = parseInt(process.env.PT_WORKER_STORAGE_PORT ?? '0') || 0;
const workerStorageServer = workerStoragePort ? Bun.serve({ port: workerStoragePort, ...workerStorageServeOptions(app) }) : null;

// Generate + write the OpenAPI spec once at boot (i.e. on every deploy), so
// GET /openapi.json serves a static, always-fresh file instead of computing it
// per request. All routes are registered by this point.
if (import.meta.main) {
  try {
    const { writeFileSync } = await import('node:fs');
    bootOpenApiJSON = JSON.stringify(generateOpenApi(app, hiddenApiPrefixes()), null, 2);
    writeFileSync(OPENAPI_PATH, bootOpenApiJSON);
    console.log('[openapi] generated', OPENAPI_PATH);
  } catch (e: any) { console.warn('[openapi] write failed:', e?.message ?? e); }
}

// Per-instance private health port for blue-green deploys. The main port is
// shared across the blue and green instances via SO_REUSEPORT, so a probe to it
// hits a random instance — useless for gating a specific color. When
// PT_HEALTH_PORT is set, expose a health check bound to THIS instance only
// (localhost) that also reports its source version, so the deploy can confirm
// the NEW color is serving + DB-reachable before draining the old one.
const healthPort = parseInt(process.env.PT_HEALTH_PORT ?? '0');

/**
 * Identity of THIS process, echoed by the health listener and checked back.
 *
 * "Per-instance" is the entire purpose of this listener — it exists because a
 * probe to the shared :3000 hits a random colour and so cannot gate a specific
 * one. A per-instance listener that is not per-instance is worse than none: it
 * reports on a process the prober did not ask about, and it does so silently.
 */
const HEALTH_INSTANCE_ID = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Refuse to start rather than answer for somebody else.
 *
 * TWO WAYS THIS LISTENER STOPS BEING PER-INSTANCE, and both were reachable.
 *
 *   SAME PORT AS THE API. The main listener sets SO_REUSEPORT so the blue and
 *   green colours can share it. Point PT_HEALTH_PORT at a port another instance
 *   is serving the API on and the two co-bind, and the kernel then hands each
 *   new connection to one of them at random: roughly half of all requests to
 *   EVERY route come back `{"status":"ok"}` in about a millisecond. A half-dead
 *   deployment looks perfectly healthy to a prober and to half of real traffic.
 *
 *   SAME PORT AS ANOTHER INSTANCE'S HEALTH LISTENER. Same outcome, and the
 *   blue-green gate is the thing it fools: cp-swap.sh polls until it sees
 *   status:ok with the wanted version, so it only has to be answered by the
 *   RIGHT instance once out of thirty tries to declare the wrong one healthy.
 *
 * So: this listener never sets reusePort, it refuses a port the API is on, and
 * after binding it asks itself who answered. If the reply is not this process,
 * the port is shared and the instance exits rather than serve a lie. Under
 * systemd Restart=always that is a visible crash-loop, and cp-swap.sh's gate
 * fails and keeps the old colour — both of which are what a misconfiguration
 * should look like.
 */
// The public status page's 10-minute sections, loaded before the first request
// (the health port reports `status_warm`, and cp-swap waits for it).
void warmStatusCaches();

if (healthPort > 0) {
  if (healthPort === port) {
    console.error(
      `[control-plane] FATAL: PT_HEALTH_PORT=${healthPort} is the same as the API port. The API ` +
      `listener sets SO_REUSEPORT, so the two would co-bind and roughly half of all requests to ` +
      `every route would be answered by the health handler. Give each colour its own health port.`,
    );
    process.exit(1);
  }
  try {
    Bun.serve({
      port: healthPort,
      hostname: '127.0.0.1',
      // EXPLICIT, not merely the default. The whole value of this listener is
      // that exactly one process answers on it; inheriting that from a default
      // is how it would be lost to an unrelated change.
      reusePort: false,
      async fetch() {
        const version = {
          version: SOURCE_VERSION,
          sourceVersion: SOURCE_VERSION,
          // Echoed so a prober — cp-swap.sh, or this process itself below — can
          // tell WHICH instance answered, not merely that something did.
          instanceId: HEALTH_INSTANCE_ID,
          pid: process.pid,
        };
        try { await sql`select 1`; }
        catch { return Response.json({ status: 'db_unreachable', ...version }, { status: 503 }); }
        return Response.json({ status: shuttingDown ? 'draining' : 'ok', ...version, status_warm: statusWarm() });
      },
    });
  } catch (e: any) {
    // EADDRINUSE here is the GOOD case — the kernel refused the collision for
    // us. Say what it means rather than leaving an opaque stack in the journal.
    console.error(
      `[control-plane] FATAL: could not bind the per-instance health port 127.0.0.1:${healthPort} ` +
      `(${e?.message ?? e}). Another process already owns it. Each control-plane colour needs its ` +
      `own PT_HEALTH_PORT; a shared one makes the blue-green gate report on the wrong instance.`,
    );
    process.exit(1);
  }
  console.log(`[control-plane] per-instance health on 127.0.0.1:${healthPort} (instance ${HEALTH_INSTANCE_ID})`);
  // WHO ANSWERED? A successful bind does not prove exclusivity — SO_REUSEPORT
  // set by the OTHER socket is enough to make two binds succeed on some paths,
  // and that is the case that produces no error at all. Ask, and refuse if the
  // answer is somebody else.
  void (async () => {
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${healthPort}/`, {
          signal: AbortSignal.timeout(2_000),
        });
        const body = await r.json() as { instanceId?: string; pid?: number };
        if (body?.instanceId === HEALTH_INSTANCE_ID) return;    // ours, exclusively
        console.error(
          `[control-plane] FATAL: the per-instance health port ${healthPort} is SHARED — a probe of ` +
          `our own health port was answered by instance ${body?.instanceId ?? '<unknown>'} ` +
          `(pid ${body?.pid ?? '?'}), not by this process (${HEALTH_INSTANCE_ID}, pid ${process.pid}). ` +
          `Requests to this port are being split between processes at random, so it cannot gate a ` +
          `deploy and cannot be trusted by a monitor. Give each colour its own PT_HEALTH_PORT.`,
        );
        process.exit(1);
      } catch {
        // A transient failure on our own loopback is not evidence of a
        // collision. Retry a few times; only a reply from somebody ELSE is
        // grounds to refuse.
        await Bun.sleep(200);
      }
    }
    console.warn(
      `[control-plane] could not verify exclusive ownership of health port ${healthPort} — ` +
      'the listener is bound but a self-probe never answered.',
    );
  })();
}

// Graceful shutdown. Without this a `systemctl restart platinum-control-plane`
// SIGKILLs every in-flight request after the systemd grace period; clients see
// 502s for ops the host-agent actually completed (snapshot/restore/backup all
// hit this). Sequence on SIGTERM / SIGINT:
//   1. Flip the `shuttingDown` flag (set up top of file). Subsequent requests
//      short-circuit to 503 + Retry-After: 5 via the gate middleware.
//      /health keeps returning 200 so the external LB sees us as healthy and
//      doesn't yank existing connections too aggressively.
//   2. server.stop() — Bun stops accepting new connections, lets in-flight
//      drain. Cheap; returns a Promise we don't have to await.
//   3. Poll the inFlight counter until it hits 0 or DRAIN_TIMEOUT_MS elapses.
//   4. Close the Postgres pool, exit(0).
const DRAIN_TIMEOUT_MS = parseInt(process.env.PT_DRAIN_TIMEOUT_MS ?? '30000');
async function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  // STOP LISTENING FIRST, before anything else can observe `shuttingDown`.
  //
  // Ordering is load-bearing: while the listener is still bound, the kernel
  // keeps handing this dying colour a share of every NEW connection via
  // SO_REUSEPORT. Flipping the drain flag before closing it meant we accepted
  // fresh connections purely to fail them. Closing first makes the new colour
  // the only acceptor, so the only traffic left here is what is already on an
  // established keep-alive socket — which the gate above now serves rather
  // than rejecting.
  try { (server as any).stop?.(); } catch {}
  try { workerStorageServer?.stop(); } catch {}
  // Same for raw TCP exposures: the new colour already holds every port.
  try { stopTcpIngress(); } catch {}
  // A status sample taken from here on would read this process's own teardown as an outage (status.ts).
  stopStatusSampler();
  stopDbWaitSampler();
  // No follower resolve pass from here on: the pools close at the end of the drain.
  stopSnapshotResolveFollower('shutdown');
  shuttingDown = true;
  drainDeadline = Date.now() + DRAIN_TIMEOUT_MS;
  // The block sweep stops at its next progress check, alongside the drain:
  // it saves what it finished and lets its lease go, so the next control
  // plane resumes it at once instead of after the lease and an hour's retry.
  const sweepStopped = stopBlockSweep().catch(() => false);
  // Release held-open command polls immediately, or the swap sits behind up to
  // MAX_POLL_WAIT_MS of long-polling requests per host. Agents fall back to their own
  // poll interval for the few seconds the drain takes.
  drainWaiters();
  void stopDbWake();
  console.log(`[control-plane] ${signal} received — draining (inFlight=${inFlight}, liveWS=${liveWS.size}, deadline=${DRAIN_TIMEOUT_MS}ms)`);
  // The browser relay stops reading handoffs for good: from here it holds every
  // agent CDP connection it still has, and its ack row says idle (1 s at most,
  // awaited after the drain), so a handoff started during the swap does not wait
  // out this process's row (browsers/liveRelay.ts). Before the sockets close.
  const liveRetired = retireLiveRelay(1_000);
  // Close live WebSockets with 1012 (Service Restart) so clients reconnect.
  // Under reusePort blue-green overlap they land on the already-live new
  // instance, so a terminal/preview session blips for <1s instead of being
  // abruptly reset and waiting on a cold start.
  for (const ws of liveWS) { try { ws.close(1012, 'server restarting'); } catch {} }
  // (the listener was already closed at the top of this function — ordering note there)
  const deadline = drainDeadline;
  // A streamed response (a long /exec) is no longer in flight once its handler
  // returned the 200, yet its body is still open: the drain waits for those
  // too, and asks them to finish with a typed answer just before the deadline
  // (streamHolds.ts), instead of exiting under them.
  const left = await drainRequestsAndStreams(deadline, () => inFlight);
  if (left.inFlight > 0 || left.streams > 0) {
    console.warn(`[control-plane] drain timed out with inFlight=${left.inFlight} streams=${left.streams} — forcing exit`);
  } else {
    console.log(`[control-plane] drain complete`);
  }
  // A browser create answered before its exit check (browsers.answer_at_restore) finishes the check
  // after its response: wait for those too, within the same deadline, or the browser is left
  // starting (reapStrandedStarts cleans it up later).
  try {
    const left = await drainBrowserFinishes(Math.max(0, deadline - Date.now()));
    if (left) console.warn(`[control-plane] ${left} browser exit check(s) still running at exit`);
  } catch {}
  // A sandbox DELETE answered before its billing settlement (flags.delete_settle_after_answer)
  // finishes it after its response: wait for those too, within the same deadline and before the
  // pools close. One cut off leaves its interval to the reconciler's close-out, as a failed one does.
  try {
    const left = await drainDeleteSettlements(Math.max(0, deadline - Date.now()));
    if (left) console.warn(`[control-plane] ${left} delete settlement(s) still running at exit`);
  } catch {}
  // Bounded (it never throws, and gives up 1 s after it started): a dead
  // database leaves the row to go stale, as after a crash.
  await liveRetired;
  // Flush the audit buffer AFTER the drain (in-flight requests keep enqueueing
  // rows until they finish) and BEFORE the pool closes. Without this, every
  // blue-green swap drops up to ~2s / 100 rows of audit tail.
  try { stopAuditFlush(); await flushAudit(); } catch {}
  // Chunk reports the hosts were told are taken; what does not drain in time
  // costs later writers its dedup (vol/chunkReportQueue.ts).
  try { await chunkReportsDrained(5_000); } catch {}
  // Stop admission/timer, join any current flush and drain before pools close.
  // Report counts only: DB errors can contain raw header parameters.
  const userAgentTail = await userAgentCollector.drain();
  if (userAgentTail.retainedEntries || userAgentTail.errors || userAgentTail.dropped) {
    console.warn('[user-agent] best-effort shutdown', userAgentTail);
  }
  // A template copy this process owns is handed back fenced with its cooldown
  // already elapsed, so the next request after the deploy resumes it at once
  // instead of waiting out STALE_REPLICATING_MS (us-east 2026-10-02: 17 min).
  try { await releaseResidencyCopies(); } catch {}
  // Stop metering admission, join any running flush, and drain with a hard deadline.
  // Remaining memory is explicitly reported; SIGKILL/outages are not crash-durable.
  await drainRequestUsage(5_000);
  // The last visits to apps are counted, and then nothing offers telemetry any more. What waits goes to the process beside
  // this one, or is marked as lost, as is what the flush did not get to in its second: 3 s at most for both, and nothing
  // without a store.
  const telemetryUntil = Date.now() + 3_000;
  await Promise.race([flushRequestCounts().catch(() => {}), Bun.sleep(1_000)]);
  await stopTelemetryClient(telemetryUntil - Date.now());
  // Shadow delivery drains after native settlement, never before: an abandoned
  // export lease is reclaimed by the next worker, but unsettled usage is money.
  try { await drainUsageExport(5_000); } catch {}
  // Flush buffered error events before the pool/process goes away, same reason
  // as the audit flush above — don't drop the tail on a blue-green swap.
  try { await flushSentry(); } catch {}
  await sweepStopped;
  // Hand off leadership before closing the pool so a standby CP takes over the
  // singleton loops in ~one renew tick instead of waiting out the lease TTL.
  try { await releaseLeadership(); } catch {}
  // This process's held-socket beat goes with it (compat/browsers/heldActivity.ts): left to age, it
  // would hold every compat idle end in the region until it expired.
  try { await idleEndHold.drop(); } catch {}
  // Close BOTH pools. sqlControl was missed, so every blue-green swap orphaned
  // up to PT_DB_POOL_CONTROL_MAX connections — measured on prod 2026-08-05: a
  // dead CP still held 10 idle server connections five minutes after exiting.
  // On a PlanetScale PS-10 (25 total, 22 non-superuser) two deploys close
  // together are then enough to exhaust the server, and exhaustion is not a
  // clean error: PgBouncer loses its own auth connection and starts serving the
  // READ-ONLY REPLICA, so every write fails with SQLSTATE 25006 while
  // pg_is_in_recovery() still reports primary and /health stays green.
  //
  // Closed in parallel with one deadline: they are independent pools and a slow
  // request pool must not eat the control pool's budget. Best-effort, as before —
  // a pool that will not close must never stop the process exiting, or the swap
  // hangs and BOTH colours hold connections.
  try {
    await Promise.allSettled([
      sql.end({ timeout: 5 }),
      sqlControl.end({ timeout: 5 }),
    ]);
  } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// Defense-in-depth: any unhandled promise rejection or uncaught exception
// should be logged with a stack, NOT take the whole CP down. A stray
// ECONNREFUSED inside the sandbox-proxy crashed the process at 21:57:01
// (every Cloudflare request 502'd for 3 s while systemd restarted us).
// Bun's default is variable across versions — pin the safe behavior here.
// We still want crashes for genuinely fatal problems (db pool exhausted in
// startup, OOM); those raise via different paths and aren't masked.
process.on('unhandledRejection', (reason) => {
  const msg = (reason as any)?.stack ?? (reason as any)?.message ?? String(reason);
  console.error('[control-plane] unhandledRejection — keeping process alive:', msg);
  try { captureException(reason, { source: 'unhandledRejection' }); } catch {}
});
process.on('uncaughtException', (err) => {
  console.error('[control-plane] uncaughtException — keeping process alive:', err?.stack ?? err);
  try { captureException(err, { source: 'uncaughtException' }); } catch {}
});

export default server;
