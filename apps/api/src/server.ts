// Platinum control plane — Bun + Hono entry.

import { capabilityLost } from './capabilityLoss';
import { ensureVsockCaFile } from './vsockCa';
import { assertSupportedBunRuntime } from './bunRuntime';
import { bodyBudgetStats } from './bodyBudget';
import { proxyAdmissionStats } from './proxyAdmission';
import { bindServerRequest, responseStreamDiagnostics, suspendServerIdleTimeout } from './responseStream';
import { Hono } from 'hono';
import { db, dbControl, sql, preflightDB, sqlControl } from './db/client';
import { denyUnlessBootstrapped } from './hostBootstrapAuth';
import { generateOpenApi } from './openapi/generate';
import { authenticate, authenticateRequest, type AuthCtx, classifyBootstrapToken } from './auth';
import { requiredScope, scopeAllows, suspiciousScopePath, terminalScopeAllowed } from './scopes';
import { scopedSandboxIds, inScope, sandboxIdFromPath } from './sandboxScope';
import { drainWaiters, wakeLocal } from './commandWake';
import { installPeerWake } from './peerWake';
import { hostConfinementDenial } from './hostConfinement';
import { cacheConfinementDenial } from './cacheConfinement';
import { storageConfinementDenial } from './storageConfinement';
import { preAuthGate, rateLimitCounters } from './rateLimit';
import { verifyEmailSendGate } from './verifyEmailGate';
import { AuthOverloadedError, AuthUnavailableError, authSemaphoreCounters, withAuthSlot } from './authSemaphore';
import { spawnAdmissionCounters } from './spawnAdmission';
import { brakeShed, shedRetryAfterSeconds, spreadRetryAfterSeconds, shedBrakeCounters } from './sheddingBrake';
import { memoryShedEngaged, isShedableWrite, countMemoryShed, memoryAdmissionCounters } from './memoryAdmission';
import { orgMutationCheck, orgMutationCounters } from './orgMutationLimit';
import { isDashboardOrigin } from './dashboardOrigins';
import { auth as betterAuth, reconcileAdminEmails } from './auth/index';
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from '@better-auth/oauth-provider';
import {
  OAUTH_RESOURCE_SCOPES,
  oauthAgentAuthMetadata,
  renderOAuthConsentHtml,
  renderOAuthLoginHtml,
} from './oauth';
import { authRoute } from './api/auth';
import { sandboxesRoute } from './api/sandboxes';
import { decideProxy, forwardToRegion, isProxyableRequest, PROXY_HEADER } from './crossRegionProxy';
import { mergeSiblingRegions } from './regionFanout';
import { hostsRoute, JuicefsHeartbeatMetrics } from './api/hosts';
import { templatesRoute } from './api/templates';
import { adminRoute } from './api/admin';
import { promotionsAdminRoute } from './api/promotionsAdmin';
import { tierAdminRoute } from './api/tierAdmin';
import { paymentsAdminRoute } from './api/paymentsAdmin';
import { makeAdminGate, adminAllowlistEnabled } from './adminGate';
import { juicefsRecoveryAdminRoute } from './api/juicefsRecoveryAdmin';
import { juicefsRecoveryResolveRoute } from './api/juicefsRecoveryResolve';
import { startJuicefsParkedVolumeNotices } from './juicefsParkedRecovery';
import { providersRoute } from './api/providers';
import { volumesRoute, juicefsVolumeOperationsRoute } from './api/volumes';
import { juicefsGitWorkspacesRoute } from './api/juicefsGitWorkspaces';
import { volumesApiErrorEnvelope, volumesApiRoute } from './api/volumesApi/volumes';
import { sharedVolumeWriteGatewayMetricSnapshot } from './sharedVolumeWriteGateway';
import { secretsRoute } from './api/secrets';
import { assertKeyringValid, keyringAbsent } from './orgSecrets/crypto';
import { appsRoute, handleGitPush, handleGithubCallback } from './api/apps';
import { daytonaCompatRoute } from './compat/daytona/router';
import { daytonaToolboxRoute } from './compat/daytona/toolbox';
import { authenticateCompat } from './compat/core/auth';
import { e2bControlPlane } from './compat/e2b/controlPlane';
import { handleEnvdRequest } from './compat/e2b/envd';
import { e2bDomainConfigured, matchE2bApiHost, matchE2bServiceHost, matchEnvdHost } from './compat/e2b/host';
import { webhooksRoute } from './api/webhooks';
import { clusterRoute } from './api/cluster';
import { cacheNodesAdminRoute, cacheNodesInternalRoute } from './api/cacheNodes';
import { storageNodesAdminRoute, storageNodesInternalRoute } from './api/storageNodes';
import { billingRoute } from './api/billing';
import { auditRoute } from './api/audit';
import { contactRoute } from './api/contact';
import { auditSafetyNet, flushAudit, stopAuditFlush } from './audit';
import { drainRequestUsage, startRequestMeter, requestMeterDiagnostics, requestMeterStreamCapacity } from './requestMeter';
import { startUsageExport, startBacklogSampler, drainUsageExport, usageExportDiagnostics } from './openmeter/runtime';
import { stripeWebhookHandler } from './api/stripeWebhook';
import { startSeedBaker } from './seedBaker';
import { startReconciler, transitionSettlementLosses } from './reconciler';
import { startBillingSampler, startSpendLimitRefresher } from './billing';
import { usageWindow, compactReadFrom } from './usageSource';
import { isOverLimit, spendGateDiagnostics, spendSweepStats, SPEND_SWEEP_BUDGET_MS } from './spendLimits';
import { isOrgTombstoned, invalidateOrgTombstone } from './orgTombstone';
import { getOrgSuspension } from './orgSuspension';
import { tombstoneAllows, suspensionAllows } from './writeGatePolicy';
import { isUserOverLimit, userSpendGateDiagnostics } from './userSpendLimits';
import { MAX_REQUEST_BODY_BYTES, SERVER_IDLE_TIMEOUT_S } from './limits';
import { getStatus, renderStatusHtml, startStatusSampler } from './status';
import { globalLeader, regionLeader, releaseLeadership } from './leader';
import { loadConfig, startConfigRefresh, cfgBool, cfgNumber, orgMayUseRegion, K } from './config';
import { isCrossOrgActor } from './api/_helpers';
import { guardBillingEnforcement, assertLedgerDedupIndex, ledgerGuardReport, ledgerDedupReady } from './billingGuard';
import { startBoundarySentinel, sentinelReport } from './billingCutover';
import { readBillingHealth } from './billingHealth';
import { billingSamplerCounters } from './billingSamplerCounters';
import { ensureErrorCode } from './apiError';
import { startHostReachabilityProbe } from './hostHealth';
import { startMemoryWatch, registerInFlightProbe, memorySnapshot, previousPeak, peakPersistenceFailed, readHeap } from './memoryWatch';
import { startCacheNodeStaleWatch } from './cacheNodeStaleWatch';
import { startStorageNodeStaleWatch } from './storageNodeStaleWatch';
import { startJuicefsMetaBackupWatch } from './juicefsMetaBackupFreshness';
import { startCellPairingWatch } from './cellPairingWatch';
import { listRuntimes } from './runtimes';
import { listRegions } from './regions';
import { regionHealthLines } from './regionHealth';
import { init as initSnapshotSig, publicKeyJwk } from './snapshotSig';
import { startWebhookRetryLoop } from './webhookEmitter';
import { startSettlementShipper } from './billingSettlementShip';
import { startAuditOutboxShipper } from './auditOutboxShip';
import { startCasChunkGc, runCasChunkGc, liveManifestKeys, localGcHostId } from './casGC';
import { initObservability, captureException, flushSentry } from './observability';
import { isReadOnlyDbError, isDatabaseUnavailableError } from './dbErrors';
import { handleMcpHttp } from './mcpHttp';
import { hostAgentCarriesSourceVersion } from './hostInstallArtifact';
import { sharedVolumeS3Cfg } from './sharedVolumeStorage';
import {
  matchSandboxHost, matchProxyHost, proxySandboxRequest, sandboxDomainConfigured, sandboxProxyMeteringDiagnostics,
  resolveSandboxWebSocketUpgrade, openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream,
  touchActivity,
} from './sandboxProxy';
import { tlsAsk } from './tlsAsk';
import { workersRoute } from './api/workers';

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
const REQLOG_SKIP = /^\/(health|metrics)$|^\/internal\/hosts\/[^/]+\/(heartbeat|commands\/poll)$/;
app.use('*', async (c: any, next: any) => {
  const started = performance.now();
  try {
    await next();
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
      console.log(`[req] ${method} ${path} ${c.res?.status ?? 0} ${ms}ms ${who}`);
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
 * Sheds rather than queues, the same choice policyApplyGate.ts makes: 503 with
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

// ASYNC. The overload branch below awaits the shed brake; Hono resolves a
// promise returned from onError exactly as it does from a handler.
app.onError(async (err: any, c: any) => {
  const path = (() => { try { return new URL(c.req.url).pathname; } catch { return c.req.path ?? '?'; } })();
  if (err?.name === 'ZodError') {
    // All 400-class responses now share the same shape: {error, code, ...}.
    // The top-level `error` is a human-readable rendering of the FIRST issue
    // ("disk_gb: Number must be less than or equal to 100") rather than a
    // generic "invalid request body" — one choke point covers every .parse()
    // route. `issues` keeps the full per-field zod detail for programmatic use.
    const first = err.issues?.[0];
    const field = first?.path?.length ? first.path.join('.') : '';
    const msg = first ? (field ? `${field}: ${first.message}` : first.message) : 'invalid request body';
    return c.json({ error: msg, code: 'bad_request', issues: err.issues ?? null }, 400);
  }
  // Bun / SyntaxError from c.req.json() on bad payload — caller's bug, not ours.
  const m = String(err?.message || err);
  if (err?.name === 'SyntaxError' || m.startsWith('JSON Parse error') || m.startsWith('Unexpected token')) {
    return c.json({ error: 'invalid JSON body', detail: m.slice(0, 200), code: 'bad_request' }, 400);
  }
  // Auth concurrency shed. MUST be checked before the auth branch below: an
  // overloaded CP is not an unauthorized caller, and answering 401 would log
  // users out and make host agents discard credentials during a load spike.
  //
  // BRAKED. This refusal used to be answered in about a millisecond, and a
  // client refused in a millisecond retries in a millisecond — so the refusal
  // rate was set by how fast this process could refuse, which is very fast.
  // Driven at concurrency 64 the generator reached 10,331 rps against 23,452
  // shed 503s while the cgroup went 0.23 -> 5.45 GB in four seconds and was
  // OOM-killed. Concurrency 48 — a total wedge, zero successes — did not OOM,
  // because nothing was churning. The faster it shed, the faster it died.
  // sheddingBrake.ts holds the refusal for a jittered interval (bounded, so the
  // brake cannot become the memory problem itself) and hands back a Retry-After
  // spread over a window rather than a constant every client honours in the
  // same millisecond. The semaphore slot is already released here; nothing is
  // held while the brake runs.
  if (err instanceof AuthOverloadedError || err?.name === 'AuthOverloadedError') {
    await brakeShed();
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({ error: 'overloaded, retry', code: 'overloaded' }, 503);
  }
  // THE CREDENTIAL COULD NOT BE CHECKED, which is not the same statement as
  // "the credential is bad" — and answering 401 for it logs dashboard users out
  // and makes host agents discard credentials, exactly as the overload branch
  // above says. Same placement and same reason: BEFORE the auth branch.
  //
  // The session resolver raises this; the API-key path has no catch at all, so
  // its infrastructure errors arrive as raw database errors and are handled by
  // the classes below. Both end at 503 with a Retry-After, never at 401.
  if (err instanceof AuthUnavailableError || err?.name === 'AuthUnavailableError') {
    const cause = (err as AuthUnavailableError).cause as any;
    console.warn(`[server] ${c.req.method} ${path} auth could not reach the database ` +
      `(${cause?.code ?? String(cause?.message ?? cause).slice(0, 64)}) → 503, not 401`);
    try { captureException(cause ?? err, { method: c.req.method, path, authUnavailable: true }); }
    catch { /* enrichment must never mask the original error */ }
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({
      error: 'could not verify your credentials right now — the database is unavailable, retry',
      code: 'auth_unavailable',
    }, 503);
  }
  const isAuth = m === 'auth';
  if (isAuth) return c.json({ error: 'unauthorized', code: 'unauthorized' }, 401);
  // Transient DB pooler drop — PlanetScale/PSBouncer reaps a pooled connection
  // the client still believed was live, so an in-flight query rejects with
  // `write CONNECTION_ENDED|CLOSED <host>:6432`. NOT a server bug: the next query
  // opens a fresh connection. Return a retryable 503 (host pollers + SDKs retry)
  // and log quietly, instead of a 500 "unhandled" that pages Sentry on every
  // idle-conn reap (was the top prod-error source on /internal/hosts/…/commands/poll).
  // CONNECT_TIMEOUT joined the list 2026-07-29: a PlanetScale pooler episode
  // (Jul 28 18:44–00:10) surfaced 7 unhandled 500s on the host poll route as
  // `write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432` — same transient
  // class (fresh connection succeeds on retry), same correct answer: 503.
  if (['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT'].includes(err?.code)
      || /\b(CONNECTION_ENDED|CONNECTION_CLOSED|CONNECTION_DESTROYED|CONNECT_TIMEOUT)\b/.test(m)) {
    console.warn(`[server] ${c.req.method} ${path} transient DB connection drop (${err?.code ?? m.slice(0, 48)}) → 503`);
    return c.json({ error: 'database connection reset, retry', code: 'unavailable' }, 503);
  }
  // Read-only database. Server-side Postgres error (SQLSTATE 25006), returned
  // when the connected node is a standby in recovery or has
  // `default_transaction_read_only = on`. The application cannot cause it and
  // cannot fix it by retrying THIS request, but it is transient infrastructure
  // state, not a code bug — so it belongs with the class above rather than in
  // the "unhandled 500 + page Sentry" bucket, where on 2026-07-27 it produced
  // 150+ identical generic exceptions that named neither the cause nor the fix.
  // Callers (host pollers, SDKs) already retry 503. Runbook: OPS.md, and
  // GET /health/deep reports the condition directly.
  //
  // SQLSTATE-first, and the message fallback is ANCHORED. An unanchored
  // substring match is a trap here: the phrase can appear inside an error the
  // application really did cause — a 22P02 echoing caller-supplied input, a
  // build log, a misconfigured env value — and silently downgrade a genuine
  // bug to "transient infra, retry", stripping the actionable message from both
  // the response and the log. Proven live during review with a bad
  // PT_ADMIN_ORG_ID whose name embedded the phrase.
  //
  // And it still reports. Skipping captureException here would blind the exact
  // class of incident #431 was FOUND by: that write-dead pooled connection
  // surfaced only because request-path errors reached Sentry as unhandled 500s.
  // /health/deep does not cover it either — the poison there was per-connection,
  // so a probe on one pooled connection reports writable. A 503 nobody sees is
  // worse than a 500 that pages. Report it, just don't dress it up as a 500.
  // One definition, shared with the background workers (see dbErrors.ts) so the
  // reconciler / seed-baker / leader / billing classify this identically.
  const readOnlyDb = isReadOnlyDbError(err);
  if (readOnlyDb) {
    console.warn(`[server] ${c.req.method} ${path} database is read-only (standby/recovery or default_transaction_read_only=on) → 503`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbReadOnly: true });
    } catch { /* enrichment must never mask the original error */ }
    return c.json({ error: 'database is read-only, retry', code: 'unavailable' }, 503);
  }
  // The rest of the "the database could not serve this" classes: connection
  // exception (08), insufficient resources (53), operator intervention (57 —
  // including a statement_timeout cancel), system error (58). None of them can
  // be produced by a wrong credential, and before this they fell through to the
  // unhandled-500 bucket, where an API-key request arriving during a pool
  // stumble was indistinguishable from a bug in a handler. Reported, not
  // swallowed — the grouping key in dbErrors.ts keeps one episode to one alert.
  if (isDatabaseUnavailableError(err)) {
    console.warn(`[server] ${c.req.method} ${path} database unavailable (SQLSTATE ${err?.code}) → 503`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbUnavailable: err?.code });
    } catch { /* enrichment must never mask the original error */ }
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({ error: 'database unavailable, retry', code: 'unavailable' }, 503);
  }
  console.error(`[server] ${c.req.method} ${path} unhandled:`, err?.stack || err);
  // Genuine 500 — the 4xx/auth/zod branches above already returned, so anything
  // reaching here is an actual server bug worth an alert.
  try {
    const auth = c.get('auth') as AuthCtx | undefined;
    captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId });
  } catch { /* enrichment must never mask the original error */ }
  return c.json({ error: m.slice(0, 500), code: 'internal' }, 500);
});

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

// Error tracking. Uses SOURCE_VERSION as the release so an error spike ties
// back to the deploy that caused it. No-op until PT_SENTRY_DSN is set.
initObservability({ release: SOURCE_VERSION });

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
    const vmlinuxBin = p.join(distDir, 'vmlinux');
    if (fs.existsSync(vmlinuxBin)) {
      fs.copyFileSync(vmlinuxBin, p.join(binStage, 'vmlinux'));
      fs.chmodSync(p.join(binStage, 'vmlinux'), 0o644);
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

// Storage-node installer, on exactly the same terms as the cache one above and
// for the same reason: this script embeds no secret, the enrollment stok is
// pasted separately at a hidden prompt and travels only over stdin, and gating
// the download would force that token into curl argv to authenticate it —
// recreating the leak class /install.sh's bootstrap-token gate exists to avoid.
// ZERO template interpolation and ZERO process.env reads on purpose: this
// handler must stay a pure byte-for-byte file serve, or it stops being provably
// secret-free. 503 while the script does not exist yet, which is the honest
// answer for a subsystem whose node-side half lands separately.
app.get('/install-storage-node.sh', async (c) => {
  const path = await import('node:path');
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  const scriptPath = path.join(repoRoot, 'infra', 'scripts', 'install-storage-node.sh');
  const file = Bun.file(scriptPath);
  if (!(await file.exists())) {
    return c.text('storage-node installer not available on this control plane', 503);
  }
  return new Response(file, { headers: { 'content-type': 'text/x-shellscript' } });
});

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

app.get('/install.sh', async (c) => {
  // AUTH FIRST — before any process.env secret is read and before cpPublicIp()
  // does its outbound fetch. This script embeds the fleet S3 access/secret pair,
  // the shared vsock-rpc token and (when set) the cluster migration SSH private
  // key; it is an authenticated artifact, not a public one.
  const denied = await denyUnlessBootstrapped(c);
  if (denied) return c.text(denied, 403);
  const apiUrl = process.env.PT_PUBLIC_API_URL
    ?? `https://${c.req.header('host') ?? 'api.platinum.dev'}`;
  const volumeHostKeys = [
    'PT_VOLUME_S3_ENDPOINT', 'PT_VOLUME_S3_REGION', 'PT_VOLUME_S3_BUCKET',
    'PT_VOLUME_S3_ACCESS_KEY', 'PT_VOLUME_S3_SECRET_KEY', 'PT_VOLUME_S3_PREFIX',
  ] as const;
  const volumeHostValues = volumeHostKeys.map((key) => [key, process.env[key] ?? ''] as const);
  const configuredVolumeHostValues = volumeHostValues.filter(([, value]) => value.length > 0);
  const volumeStorage = sharedVolumeS3Cfg(process.env);
  if (configuredVolumeHostValues.length !== 0
    && (configuredVolumeHostValues.length !== volumeHostKeys.length || !volumeStorage)) {
    return c.text('host installer unavailable: Shared Volume storage configuration is incomplete or invalid', 503);
  }
  if (cfgBool(K.SHARED_VOLUMES_ENABLED) && !volumeStorage) {
    // Once the global feature is enabled, every newly enrolled host must be
    // able to advertise the matching capability. Feature-off/self-hosted
    // installations remain valid without an unrelated object-store lane.
    return c.text('host installer unavailable: complete isolated Shared Volume storage configuration is required', 503);
  }
  if (configuredVolumeHostValues.some(([, value]) => /[\r\n\0]/.test(value))) {
    return c.text('host installer unavailable: Shared Volume storage configuration is invalid', 503);
  }
  // The values are inserted into an unquoted shell heredoc below. Backslash
  // the three expansion metacharacters so a credential can never become shell
  // syntax while still arriving byte-for-byte in the EnvironmentFile.
  const heredocLiteral = (value: string) => value
    .replaceAll('\\', '\\\\')
    .replaceAll('$', '\\$')
    .replaceAll('`', '\\`');
  const volumeHostEnv = configuredVolumeHostValues
    .map(([key, value]) => `${key}=${heredocLiteral(value)}`)
    .join('\n');
  // Split-box vsock-rpc :18048 wiring — injected ONLY when the CP runs the proxy
  // (has PT_VSOCK_PROXY_TOKEN). Single-box installs skip it entirely. Built here as
  // flat strings so the heredoc body stays one template (no nested escaping).
  const vsockToken = process.env.PT_VSOCK_PROXY_TOKEN ?? '';
  const cpIp = vsockToken ? await cpPublicIp() : '';
  // Wire :18048 only with BOTH the proxy token AND a real CP IP for the firewall. A
  // blank cpIp must NOT emit PT_CP_IP='' — that would hard-abort the whole install
  // at the vsock stage (set -e + the script's required-var check). Degrade instead
  // to "installs + registers, unschedulable until vsock is wired".
  const vsockEnabled = !!vsockToken && /^\d+\.\d+\.\d+\.\d+$/.test(cpIp);
  if (vsockToken && !vsockEnabled) {
    // A host that installs, registers, heartbeats and is then NEVER scheduled is
    // indistinguishable from a healthy idle host on every dashboard we have. The
    // only evidence was this line, in the installer's output, on the CP.
    capabilityLost('host.vsock.unwired',
      'PT_VSOCK_PROXY_TOKEN is set but the CP public IP could not be determined, so :18048 wiring was skipped. '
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
PT_VSOCK_RPC_TOKEN='${vsockToken}' PT_CP_IP='${cpIp}' PT_API_URL="\$API_URL" \\
  HOST_ID="\$HOST_ID" PT_BOOTSTRAP_TOKEN="\$TOKEN" PUBLIC_IP="\$(detect_public_ip)" \\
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
stage "6c/10 edge-proxy (Bun) on :80"
id platinum >/dev/null 2>&1 || useradd --system --shell /bin/bash --home /var/platinum --create-home platinum
bash infra/scripts/install-host-bun.sh
install -d -o platinum -g platinum "$INSTALL_DIR/apps/edge/node_modules"
chown -R platinum:platinum "$INSTALL_DIR/apps/edge"
sudo -u platinum /usr/local/bin/bun install --cwd "$INSTALL_DIR/apps/edge" --frozen-lockfile --production
umask 077
cat > /etc/platinum/edge-proxy.env <<EOF
DATABASE_URL=${heredocLiteral(edgeDbUrl)}
EDGE_HMAC_SECRET=${heredocLiteral(edgeHmac)}
${edgeHint ? `EDGE_HINT_SECRET=${heredocLiteral(edgeHint)}\n` : ''}EDGE_PORT=80
${onFailureUrl ? `PT_ONFAILURE_URL=${heredocLiteral(onFailureUrl)}\n` : ''}EOF
chmod 0600 /etc/platinum/edge-proxy.env
umask 022
# CONTROL_PLANE_URL + ADMIN_TOKEN from host.env — without them the edge cannot
# wake a stopped sandbox. Right now that bearer is the bootstrap token; the
# platinum-edge-env-sync unit re-renders it from the per-host key the agent
# adopts on its first register (post-reboot) and restarts the edge.
bash infra/scripts/render-edge-env.sh /etc/platinum/host.env /etc/platinum/edge-proxy.env
install -m 0644 \\
  infra/systemd/platinum-edge-proxy.service \\
  infra/systemd/platinum-edge-proxy-alert.service \\
  infra/systemd/platinum-edge-env-sync.service \\
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable platinum-edge-proxy platinum-edge-env-sync
systemctl restart platinum-edge-proxy
for _i in \$(seq 1 30); do
  systemctl is-active --quiet platinum-edge-proxy && ss -ltn | grep -qE ':80[[:space:]]' && break
  sleep 1
done
if ! systemctl is-active --quiet platinum-edge-proxy || ! ss -ltn | grep -qE ':80[[:space:]]'; then
  systemctl status platinum-edge-proxy --no-pager --full || true
  echo "[install] FATAL: edge-proxy is not active and listening on :80 — refusing to enable the host-agent (a registered host with a dead :80 502s every preview)" >&2
  exit 15
fi
echo "[install] edge-proxy active on :80 (loopback HTTP \$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 2 http://127.0.0.1/ || echo 000))"

` : '';
  const migrateKeyB64 = process.env.PT_MIGRATE_SSH_KEY_B64 ?? '';
  const migrateStage = migrateKeyB64 ? `# ── Host↔host migration SSH key (cold-migration / drain over rsync) ───────────
# ONE shared cluster keypair is the whole-fleet migration identity. The private
# half (below, base64) is root's OUTBOUND rsync id; its public half goes in root
# authorized_keys behind a forced command that permits ONLY \`rsync --server\`
# (restrict blocks pty/forwarding) so a leaked key can rsync sandbox bytes but
# never get a shell. Mirrors infra/scripts/host-install.sh's block.
stage "6b/10 host↔host migration SSH key (root rsync identity + rsync-only authorized_keys)"
install -d -m 0700 -o root -g root /root/.ssh
MIG_KEY=\$(printf %s '${migrateKeyB64}' | base64 -d 2>/dev/null || true)
if [ -n "\$MIG_KEY" ]; then
  umask 077
  printf '%s\\n' "\$MIG_KEY" > /root/.ssh/id_ed25519
  chmod 0600 /root/.ssh/id_ed25519; chown root:root /root/.ssh/id_ed25519
  MIG_PUB=\$(ssh-keygen -y -f /root/.ssh/id_ed25519 2>/dev/null | awk '{print \$1" "\$2}')
  if [ -n "\$MIG_PUB" ]; then
    touch /root/.ssh/authorized_keys
    grep -vF 'pt-host-migrate' /root/.ssh/authorized_keys > /root/.ssh/ak.tmp || true
    printf 'command="if [ \\\\"\${SSH_ORIGINAL_COMMAND%%%% *}\\\\" = rsync ]; then exec \$SSH_ORIGINAL_COMMAND; else echo pt-host-migrate: rsync only; exit 1; fi",restrict %s pt-host-migrate\\n' "\$MIG_PUB" >> /root/.ssh/ak.tmp
    mv /root/.ssh/ak.tmp /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys; chown root:root /root/.ssh/authorized_keys
    echo "[install] migration key installed (id_ed25519 + rsync-only authorized_keys entry)"
  else
    echo "[install] WARN could not derive public key from migration key — inbound migration rsync will fail"
  fi
  umask 022
fi

` : '';
  const installerSourceVersionB64 = Buffer.from(SOURCE_VERSION, 'utf8').toString('base64');
  const body = `#!/usr/bin/env bash
# Platinum host installer. Idempotent. Tested on Ubuntu 24.04 + 26.04 bare metal.
# Usage:  curl -fsSL -H "Authorization: Bearer <BOOTSTRAP_TOKEN>" ${apiUrl}/install.sh \\
#           | sudo bash -s -- <BOOTSTRAP_TOKEN> [API_URL] [REGION] [ZONE]
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }

TOKEN="\${1:?bootstrap token required — mint one from /v1/admin/hosts/bootstrap-tokens}"
API_URL="\${2:-${apiUrl}}"
EXPECTED_SOURCE_VERSION="\$(printf %s '${installerSourceVersionB64}' | base64 -d)"
# Region/zone via positional args — sudo strips env vars by default, so
# \`PT_REGION=foo sudo bash ...\` silently lands the host as eu-west. Passing
# them after API_URL is sudo-safe. Env vars still work if set INSIDE the
# remote shell (e.g. sudo with env_keep configured). Default is the eu-west
# PRESET (see DEFAULT_REGIONS); pass \`… <API_URL> us-east us-east-1\` for a US box.
PT_REGION="\${3:-\${PT_REGION:-eu-west}}"
PT_ZONE="\${4:-\${PT_ZONE:-\${PT_REGION}-1}}"
INSTALL_DIR="\${PT_INSTALL_DIR:-/opt/platinum}"

echo "[install] Platinum host installer"
echo "[install]   API_URL  = $API_URL"
echo "[install]   target   = $INSTALL_DIR"

# Pre-flight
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
  "region":"\${PT_REGION:-eu-west}",
  "zone":"\${PT_ZONE:-eu-west-1}",
  "publicIp":"\$(detect_public_ip)",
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
tar xzf "$BUNDLE_FILE" -C "$INSTALL_DIR"
rm -f "$BUNDLE_FILE"
echo "[install] extracted bundle to $INSTALL_DIR (\$(du -sh $INSTALL_DIR | cut -f1))"

# Record installed version (from ./VERSION shipped inside the tarball) so
# operators + the topology dashboard can detect drift between hosts.
mkdir -p /etc/platinum
cp "$INSTALL_DIR/VERSION" /etc/platinum/install-version
echo "[install] version: \$(sed -n '1p' /etc/platinum/install-version)"

# host-agent goes to /usr/local/bin — outside the XFS mount, install it now.
install -m 0755 "$INSTALL_DIR/bin/host-agent" /usr/local/bin/host-agent
echo "[install] host-agent installed at /usr/local/bin/host-agent"

cd "$INSTALL_DIR"

# Phase 1: base packages, XFS, KSM, sysctls, GRUB hardening.
# PT_HOST_ROLE=sandbox skips Postgres + Bun installation — this script
# only ever runs on sandbox hosts; the CP is provisioned separately and
# would set PT_HOST_ROLE=cp (or unset, which defaults to "all").
stage "2/10 bootstrap (apt + sysctls + XFS + GRUB)"
PT_HOST_ROLE=sandbox bash infra/01-bootstrap.sh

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
# all hosts). If the bundle didn't carry one (cold-deploy CP that hasn't
# cached vmlinux yet), fall back to get-vmlinux.sh which tries the public
# Cloud Hypervisor image mirror — but that mirror has 404'd before, and
# its fallback (copy local /boot/vmlinuz-\$(uname -r)) yields a different
# kernel version than pt-base's rootfs has modules for, which surfaces as
# vsock-timeout on every cold boot. Bundle path is the canonical one.
stage "4b/10 guest kernel (vmlinux)"
mkdir -p /var/platinum/data/templates/_kernel
if [ -s "$INSTALL_DIR/bin/vmlinux" ]; then
  install -m 0644 "$INSTALL_DIR/bin/vmlinux" /var/platinum/data/templates/_kernel/vmlinux
  echo "[install] vmlinux from bundle: \$(file /var/platinum/data/templates/_kernel/vmlinux | head -1)"
else
  echo "[install] vmlinux missing from bundle (CP hasn't cached one yet) — falling back to get-vmlinux.sh"
  bash infra/scripts/get-vmlinux.sh /var/platinum/data/templates/_kernel/vmlinux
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
${[
  // S3 credentials propagated FROM THE CP at install-time. Without these
  // the host-agent's cas materializer is off and the host can't fetch
  // chunked templates from S3 — i.e. cannot host ANY sandbox built on a
  // different host. Verified bug on the first waw-3 install: scheduler
  // placed warm-pool sandboxes on the new host, every one failed-start
  // with "template kernel missing on this host" because there was no
  // way to pull the rootfs across regions.
  // Host side is minio-go, which wants host[:port] with NO scheme ("Endpoint
  // url cannot have fully qualified paths" and the host runs with S3 off,
  // archive local-only). The CP's own client normalises either form, so an
  // operator who wrote https:// here never saw a problem on the CP.
  ['PT_S3_ENDPOINT',   process.env.PT_S3_ENDPOINT?.replace(/^https?:\/\//, '').replace(/\/+$/, '')],
  ['PT_S3_REGION',     process.env.PT_S3_REGION],
  ['PT_S3_BUCKET',     process.env.PT_S3_BUCKET],
  ['PT_S3_ACCESS_KEY', process.env.PT_S3_ACCESS_KEY],
  ['PT_S3_SECRET_KEY', process.env.PT_S3_SECRET_KEY],
  ['PT_S3_PREFIX',     process.env.PT_S3_PREFIX],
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
${volumeHostEnv}
# RW admission remains fail-closed after enrollment. Operators deliberately
# arm exactly one canary through the documented host rollout only after RO.
PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1=0
${vsockEnv}EOF
chmod 0600 /etc/platinum/host.env
umask 022

# Converge the Shared Volume runtime before this host can register on reboot.
# /install.sh used to bypass host-install.sh's pinned rclone/FUSE/AppArmor
# contract entirely, leaving newly provisioned hosts healthy for ordinary VMs
# but permanently ineligible for Shared Volumes.  This helper owns no storage
# coordinates or credentials and is shared with manual installs and upgrades.
stage "6b/10 Shared Volume runtime (pinned rclone + FUSE + AppArmor)"
PT_REPO="$INSTALL_DIR" DATA_ROOT="\${DATA_ROOT:-/var/platinum/data}" \\
  bash infra/scripts/reconcile-shared-volume-runtime.sh

${migrateStage}${edgeStage}# Authorize the control-plane deploy key (PUBLIC; the private half is the
# CP_DEPLOY_SSH_KEY GitHub Actions secret) so this host is rollable via the
# admin "roll host" button / deploy-hosts.yml the MOMENT it registers. Without
# this a one-command host installs fine but can never be rolled ("Permission
# denied (publickey)") — the gap that left the first prod hosts unrollable and
# had to be hand-patched. Idempotent; skipped if there's no ubuntu user (the
# account deploy-hosts.yml SSHes in as).
if id -u ubuntu >/dev/null 2>&1; then
  install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
  touch /home/ubuntu/.ssh/authorized_keys
  grep -qF 'BgLwl' /home/ubuntu/.ssh/authorized_keys \
    || echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBx48ifDTBm/VusrxhmdtzCvhN20yrnJ+4bGfhCBgLwl cp-deploy' >> /home/ubuntu/.ssh/authorized_keys
  chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
  chmod 0600 /home/ubuntu/.ssh/authorized_keys
fi

# Install the shipped unit. No drop-in override needed — the unit already
# points at /etc/platinum/host.env.
stage "7/10 systemd unit + enable"
install -m 0644 \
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
  # Only the production api.<domain> form maps to a dashboard origin by stripping
  # the api. host; anything else (an IP, a tunnel, a staging URL) is already the
  # origin. Unconditionally prefixing https:// printed "https://http://127.0.0.1:3002/admin".
  case "$API_URL" in
    https://api.*) PT_DASH_URL="https://\${API_URL#https://api.}" ;;
    *)             PT_DASH_URL="$API_URL" ;;
  esac
  echo "    Watch:  \$PT_DASH_URL/admin → topology"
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
let _healthProbe: { ts: number; ok: boolean; err: string } = { ts: 0, ok: false, err: '' };
const HEALTH_TTL_MS = 500;
// Caddy's on-demand TLS asks here before issuing a certificate for a preview
// hostname (infra/caddy/install-sbx-edge.sh). Loopback-only in practice; the
// answer is a 200/403 with nothing in it. See src/tlsAsk.ts.
app.get('/internal/tls-ask', tlsAsk);

app.get('/health', async (c) => {
  const now = Date.now();
  if (now - _healthProbe.ts >= HEALTH_TTL_MS) {
    try {
      await sql`select 1`;
      _healthProbe = { ts: Date.now(), ok: true, err: '' };
    } catch (e) {
      _healthProbe = { ts: Date.now(), ok: false, err: String(e) };
    }
  }
  if (!_healthProbe.ok) return c.json({ status: 'error', error: _healthProbe.err }, 500);
  return c.json({ status: 'ok', ts: new Date().toISOString() });
});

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
let _deepProbe: { ts: number; body: any; code: 200 | 503 } | null = null;
const HEALTH_DEEP_TTL_MS = 2000;
app.get('/health/deep', async (c) => {
  if (!_deepProbe || Date.now() - _deepProbe.ts >= HEALTH_DEEP_TTL_MS) {
    try {
      const [r] = await sql`
        SELECT pg_is_in_recovery() AS in_recovery,
               current_setting('transaction_read_only') AS read_only`;
      const inRecovery = r.in_recovery === true;
      const readOnly = String(r.read_only) === 'on';
      const writable = !inRecovery && !readOnly;
      _deepProbe = {
        ts: Date.now(),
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
      _deepProbe = { ts: Date.now(), code: 503, body: { status: 'error', error: String(e) } };
    }
  }
  return c.json(_deepProbe.body, _deepProbe.code);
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
  const oauthQuery = new URL(c.req.url).searchParams.toString();
  if (!oauthQuery.includes('sig=')) return c.html(renderOAuthLoginHtml('', 'Invalid or expired authorization request.'), 400);
  return c.html(renderOAuthLoginHtml(oauthQuery), 200, { 'cache-control': 'no-store' });
});
app.post('/oauth/login', async (c) => {
  const form = await c.req.parseBody();
  const oauthQuery = String(form.oauth_query ?? '');
  if (!oauthQuery.includes('sig=')) return c.html(renderOAuthLoginHtml('', 'Invalid or expired authorization request.'), 400);
  const response = await betterAuth.handler(oauthForwardRequest(c.req.raw, '/api/auth/sign-in/email', {
    email: String(form.email ?? ''),
    password: String(form.password ?? ''),
    oauth_query: oauthQuery,
  }));
  if (response.status >= 400) {
    return c.html(renderOAuthLoginHtml(oauthQuery, 'Email or password is incorrect.'), response.status as any, {
      'cache-control': 'no-store',
    });
  }
  return response;
});

app.get('/oauth/consent', async (c) => {
  const params = new URL(c.req.url).searchParams;
  const oauthQuery = params.toString();
  const clientId = params.get('client_id') ?? '';
  if (!clientId || !params.has('sig')) {
    return c.html(renderOAuthConsentHtml({
      clientId, clientName: 'Unknown client', oauthQuery: '', scopes: [],
      error: 'Invalid or expired authorization request.',
    }), 400);
  }
  try {
    const client = await (betterAuth.api as any).getOAuthClientPublic({
      headers: c.req.raw.headers,
      query: { client_id: clientId },
    });
    const scopes = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
    return c.html(renderOAuthConsentHtml({
      clientId,
      clientName: client?.client_name ?? client?.name ?? clientId,
      oauthQuery,
      scopes,
    }), 200, { 'cache-control': 'no-store' });
  } catch {
    return c.html(renderOAuthConsentHtml({
      clientId, clientName: clientId, oauthQuery, scopes: [],
      error: 'Sign in again to review this authorization request.',
    }), 401, { 'cache-control': 'no-store' });
  }
});
app.post('/oauth/consent', async (c) => {
  const form = await c.req.parseBody();
  const oauthQuery = String(form.oauth_query ?? '');
  if (!oauthQuery.includes('sig=')) return c.json({ error: 'invalid oauth query', code: 'bad_request' }, 400);
  return betterAuth.handler(oauthForwardRequest(c.req.raw, '/api/auth/oauth2/consent', {
    accept: String(form.accept ?? '') === 'true',
    oauth_query: oauthQuery,
  }));
});

// RFC 9728 protected-resource discovery for OAuth resource JWTs and the
// backwards-compatible scoped API-key bearer path.
app.get('/.well-known/oauth-protected-resource', (c) => c.json({
  resource: 'https://api.platinum.dev',
  authorization_servers: ['https://api.platinum.dev'],
  bearer_methods_supported: ['header'],
  // Was a hand-copied duplicate of OAUTH_RESOURCE_SCOPES that had to be edited
  // in lockstep with it, silently, or this document would advertise a scope the
  // authorization server refuses (or omit one it grants). One list now.
  scopes_supported: [...OAUTH_RESOURCE_SCOPES],
  resource_name: 'Platinum API',
  resource_documentation: 'https://www.platinum.dev/auth.md',
  'https://platinum.dev/authentication_methods': ['oauth2', 'api_key'],
  'https://platinum.dev/api_key_management': 'https://platinum.dev/dashboard',
}, 200, { 'cache-control': 'public, max-age=3600' }));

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
    url: 'https://api.platinum.dev/mcp',
    supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'],
    headers: [{
      name: 'Authorization',
      value: 'Bearer {api_key}',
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
  transport: { type: 'streamable-http', endpoint: 'https://api.platinum.dev/mcp' },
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
app.use('*', async (c: any, next: any) => {
  const origin = c.req.header('origin');
  if (origin && isDashboardOrigin(origin)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    c.header('Access-Control-Max-Age', '86400');
  }
  // Only short-circuit OPTIONS for OUR routes (/v1/*, /internal/*, /dashboard,
  // landing). For anything that's destined to be proxied to a sandbox preview
  // — the URL we receive on the *.sbx.<dom> hostname — we MUST let the request
  // flow through to proxySandboxRequest below, otherwise every browser CORS
  // preflight from a user's app silently 204s and the real request never goes.
  if (c.req.method === 'OPTIONS') {
    const incomingHost = c.req.header('host') ?? '';
    const isSandboxHost = matchProxyHost(incomingHost);
    if (!isSandboxHost) return new Response(null, { status: 204 });
  }
  await next();
});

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
]);
// Public GETs that vary by :id. Kept public so the login screen can render an
// invite banner ("You were invited to <org> — sign in as <email>") BEFORE the
// visitor authenticates. Returns only fields the recipient already knows.
const PUBLIC_AUTH_PATTERNS: RegExp[] = [
  /^\/v1\/auth\/orgs\/invites\/[A-Za-z0-9_-]+\/preview$/,
];
const authMiddleware = async (c: any, next: any) => {
  const path = new URL(c.req.url).pathname;
  if (PUBLIC_AUTH_PATHS.has(path)) return next();
  if (PUBLIC_AUTH_PATTERNS.some((re) => re.test(path))) return next();
  const authHeader = c.req.header('authorization');
  const auth = await authenticateRequest(authHeader, c.req.header('cookie'), c.req.raw);
  if (!auth) {
    c.header('WWW-Authenticate', 'Bearer resource_metadata="https://api.platinum.dev/.well-known/oauth-protected-resource"');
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
  // Storage nodes get their own allow-list rather than joining the cache one.
  // The two fleets hold different things and a single shared list would make
  // every route added for one of them reachable by the other.
  const storageDenial = storageConfinementDenial(auth, c.req.method, path);
  if (storageDenial) {
    console.warn(`[storage-confinement] ${storageDenial}`);
    return c.json({ error: 'forbidden', code: 'storage_credential_confined' }, 403);
  }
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
app.use('/api/auth/organization/*', async (c: any, next: any) => {
  const m = c.req.method;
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
app.all('/api/auth/*', async (c: any) => withAuthSlot('session', () => betterAuth.handler(c.req.raw)));

// Remote MCP transport — authenticated with the same scoped bearer API keys as
// REST. It intentionally lives outside /v1/* middleware because the transport
// authenticates before initialization. Its tools then call the normal /v1
// routes, where scope, spend, audit, and tenant gates are enforced.
app.all('/mcp', (c: any) => handleMcpHttp(c.req.raw));

// Stripe webhook — PUBLIC, registered BEFORE the /v1/* authMiddleware so it
// bypasses auth (Stripe authenticates via its signature, verified inside the
// handler against the raw body). Must come before the app.use below.
app.post('/v1/billing/webhook/stripe', stripeWebhookHandler);

// EXPERIMENTAL apps git push-to-deploy — PUBLIC, registered BEFORE the /v1/*
// authMiddleware (same pattern as Stripe). GitHub authenticates via the
// X-Hub-Signature-256 HMAC over the raw body, verified in the handler; 404s
// when flags.apps_enabled is off. Remove this line with the apps feature.
app.post('/v1/apps/:id/git-push', handleGitPush);
// GitHub App install redirect target — PUBLIC (GitHub calls it after a user
// installs the App; the org is carried in a signed state param, verified in the
// handler). 404s when apps / the App are unconfigured.
app.get('/v1/apps/github/callback', handleGithubCallback);

// Marketing contact form — PUBLIC (visitors aren't signed in), registered
// BEFORE the /v1/* authMiddleware like the other unauthenticated intake
// endpoints above. Abuse-bounded by its own per-IP token bucket in the route.
app.route('/v1/contact', contactRoute);

// The volumes API answers in its own closed error set; this outermost wrapper
// rewrites whatever the shared gates below answer before a volumes handler runs.
app.use('/v1/volumes', volumesApiErrorEnvelope);
app.use('/v1/volumes/*', volumesApiErrorEnvelope);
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
// credits. /v1/auth/* stays open for session/org operations. Admins exempt.
// isOverLimit() is fail-OPEN (unknown org → not blocked), so a cold cache or an
// org with no limit set is never trapped.
const SPEND_GATE_OPEN_PREFIXES = ['/v1/billing/', '/v1/auth/'];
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
  const method = c.req.method;
  const auth = c.get('auth') as AuthCtx | undefined;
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
  if (auth && auth.role !== 'admin' && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
    const d = orgMutationCheck(auth.orgId);
    if (!d.ok) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(d.retryAfterS)));
      return c.json({
        error: `too many write requests for this org (${d.ratePerS}/s sustained) — retry shortly`,
        code: 'rate_limited',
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
  if (method !== 'GET' && method !== 'HEAD' && auth && auth.role !== 'admin') {
    const p = new URL(c.req.url).pathname;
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
  if (!tombstoneAllows(path) && await isOrgTombstoned(auth.orgId)) {
    return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  }
  // (Suspension was already resolved above, before the DELETE early-return.)
  if (SPEND_GATE_OPEN_PREFIXES.some((p) => path.startsWith(p))) return next();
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
  if (!auth || auth.role === 'admin' || !Array.isArray(auth.scopes) || auth.scopes.includes('*')) return next();
  // A host key's scopes are the literal ['host:*'], which no /v1 resource maps
  // to. Its allowlist is hostConfinement (above): a /v1 route that reached
  // this point with a host credential is one confinement admitted — today only
  // the host edge's auto-resume — so the resource-scope check does not apply.
  // Measured on dev 2026-09-05: with the route allowlisted, the edge's wake
  // was still 403'd here and every request to a stopped sandbox ended 404.
  if (auth.role === 'host') return next();
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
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
  if (resource && scopeAllows(auth.scopes, resource, action)) {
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
  if (auth?.role !== 'admin' && auth?.role !== 'host' && auth?.role !== 'cache' && auth?.role !== 'storage') {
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
  console.log('[admin-gate] IP allowlist active for /_admin/* + /internal/admin/* (PT_ADMIN_IP_ALLOWLIST set)');
} else {
  console.log('[admin-gate] IP allowlist NOT set (PT_ADMIN_IP_ALLOWLIST empty) — relying on role check only');
}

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
// Cross-region routing. Sits in FRONT of the sandbox routes so a request that
// landed on the wrong control plane is forwarded before any handler tries to
// dial a host it is not allowed to reach (invmAgent.ts refuses cross-region
// dials by design). No-op in a single-region fleet: decideProxy() returns
// 'local' whenever myDatacenters() is null.
app.use('/v1/sandboxes/:id/*', async (c, next) => {
  const id = c.req.param('id');
  if (!id || !id.startsWith('sbx_')) return next();
  if (!isProxyableRequest(c.req.raw)) return next();   // WS: served locally, fails legibly
  const d = await decideProxy(id, c.req.header(PROXY_HEADER) === '1');
  if (d.kind === 'local') return next();
  if (d.kind === 'loop') {
    // Second hop and we still do not own it — a stale region map or a mis-tagged
    // host. Bouncing it back would loop two control planes until one fell over.
    return c.json({
      error: `sandbox ${id} routed here as region '${d.region}', which this control plane does not serve`,
      code: 'cross_region_loop',
    }, 502);
  }
  return forwardToRegion(c, d.origin);
});
app.route('/v1/sandboxes', sandboxesRoute);
// Git-repo template builds are the apps build primitive (from-git powers apps'
// git source; nothing else uses it). Gate that single route on flags.apps_enabled
// — same global switch as the /v1/apps namespace — so it 404s (invisible) when
// apps is off. The rest of /v1/templates stays open. MUST precede the route.
app.use('/v1/templates/from-git', (c: any, next: any) => cfgBool(K.APPS_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/v1/templates', templatesRoute);
app.route('/v1/workers', workersRoute);
// Persistent volumes (flags.volumes_enabled). When the master flag is OFF the
// whole namespace 404s — invisible, not fingerprintable, no volumes code runs.
// The gate MUST precede the route registration so it wins.
app.use('/v1/volumes', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/volumes/*', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
// The volumes API answers first; the older routes it does not define (limits,
// availability, by-name, attach/detach, barriers, restore, …) stay reachable.
app.route('/v1/volumes', volumesApiRoute);
app.route('/v1/volumes', volumesRoute);
// Development-only Git workspaces are a separate default-off JuiceFS surface.
// The route itself additionally requires the per-org grant, so the global gate
// merely keeps it invisible with the rest of volumes when the master is off.
app.use('/v1/git-workspaces', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/git-workspaces/*', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/git-projects', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/git-projects/*', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/v1', juicefsGitWorkspacesRoute);
app.use('/v1/volume-operations', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/volume-operations/*', (c: any, next: any) => cfgBool(K.VOLUMES_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/v1/volume-operations', juicefsVolumeOperationsRoute);
// Org secrets — a TOP-LEVEL namespace on purpose, never a subtree of
// /v1/sandboxes. sandboxesRoute is mounted by four dispatch planes and two of
// them (the apps rollout loopback and the apps route loopback) run no scope
// gate at all, so bind/unbind living under it would be reachable with no
// `secrets:use` check. requiredScope() (scopes.ts) already grades
// /v1/secrets/bindings as `use` on this exact path. No feature flag: the
// router 503s as a whole until a keyring (PT_SECRETS_ACTIVE_KID +
// PT_SECRETS_KEY_<KID>) is configured, which is a louder and more debuggable
// "off" than a 404 for a credential surface.
app.route('/v1/secrets', secretsRoute);
// EXPERIMENTAL on-demand apps (flags.apps_enabled). When the master flag is OFF
// the whole namespace 404s BEFORE any apps handler/service/DB query runs —
// feature invisible, not fingerprintable. Sits after authMiddleware +
// auditSafetyNet, so apps inherit auth/audit/billing for free. Delete these two
// lines + the import + the apps/ module + api/apps.ts + the migration to remove.
app.use('/v1/apps', (c: any, next: any) => cfgBool(K.APPS_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/v1/apps/*', (c: any, next: any) => cfgBool(K.APPS_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.route('/v1/apps', appsRoute);
app.route('/v1/webhooks', webhooksRoute);
app.route('/v1/billing', billingRoute);  // prepaid credits + Stripe checkout + usage roll-up
app.route('/v1/admin', clusterRoute);   // super-admin only — host fleet management
app.route('/v1/admin', cacheNodesAdminRoute); // super-admin only — cache fleet enrollment/lifecycle
app.route('/v1/admin', storageNodesAdminRoute); // super-admin only — storage fleet enrollment/lifecycle
app.route('/v1/admin', juicefsRecoveryAdminRoute);
// super-admin only — discharge a Shared Volume delete parked for manual recovery.
app.route('/v1/admin', juicefsRecoveryResolveRoute);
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
app.route('/api/e2b', e2bControlPlane);

app.use('/api/daytona/sandbox',   (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/sandbox/*', (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/toolbox/*', (c: any, next: any) => cfgBool(K.COMPAT_DAYTONA_ENABLED) ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404));
app.use('/api/daytona/*', compatTombstoneGate('daytona'));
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

// Identity probe — UI uses this to know what the current token is allowed
// to do (admin vs org), pick which buttons to render, etc.
app.get('/v1/me', (c) => {
  const auth = c.get('auth');
  return c.json({ orgId: auth.orgId, role: auth.role, userId: auth.userId, orgRole: auth.orgRole });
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
               AND (cpu_total * ${ratio} - cpu_allocated) >= 1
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
  return c.json(visible);
});

// Cluster GPU capacity summary — used by the dashboard to show users what's
// available before they pick gpus>0. Cheap, single row; requires auth like the rest of /v1.
app.get('/v1/gpu/capacity', async (c) => {
  const { sql: sqlExpr } = await import('drizzle-orm');
  const r = await db.execute(sqlExpr`
    SELECT COALESCE(SUM(gpu_total),0)::int       AS gpu_total,
           COALESCE(SUM(gpu_allocated),0)::int   AS gpu_allocated,
           COUNT(*) FILTER (WHERE gpu_total > 0)::int AS gpu_hosts
      FROM hosts
     WHERE state = 'ready'
  `);
  const row = (r as any[])[0] ?? { gpu_total: 0, gpu_allocated: 0, gpu_hosts: 0 };
  // GPU *units* free/total is a legit sizing signal; the host COUNT (gpu_hosts)
  // is fleet topology and is deliberately not returned to clients.
  return c.json({
    gpuTotal: row.gpu_total, gpuAllocated: row.gpu_allocated,
    gpuFree: Math.max(row.gpu_total - row.gpu_allocated, 0),
  });
});

// Fleet-wide capacity for ALL resources, not just GPU. Used by the spawn-modal
// so users see "12 GiB free RAM of 256 GiB · 28 CPU free of 240" before they
// pick a shape. Returns BOTH the ticket-aware free pool (cpu_total uses the
// overcommit multiplier) AND the max-per-sandbox cap on each host — that cap
// is what scheduler.refusePlacement compares to, so a user who knows the
// largest single-host slot can size accordingly.
// Registered sandbox runtimes (base layer — see src/runtimes.ts). Lets SDKs/UI
// discover which execution backends exist and which are bootable today.
app.get('/v1/runtimes', (c) => c.json({ runtimes: listRuntimes() }));


app.get('/v1/capacity', async (c) => {
  const { sql: sqlExpr } = await import('drizzle-orm');
  const r = await db.execute(sqlExpr`
    SELECT
      COUNT(*) FILTER (WHERE state='ready')::int  AS hosts,
      COALESCE(SUM(cpu_total),0)::int             AS cpu_total,
      COALESCE(SUM(cpu_allocated),0)::int         AS cpu_alloc,
      COALESCE(SUM(ram_total_mb),0)::bigint       AS ram_total_mb,
      COALESCE(SUM(ram_allocated_mb),0)::bigint   AS ram_alloc_mb,
      COALESCE(SUM(disk_total_gb),0)::int         AS disk_total_gb,
      COALESCE(SUM(disk_allocated_gb),0)::int     AS disk_alloc_gb,
      COALESCE(SUM(gpu_total),0)::int             AS gpu_total,
      COALESCE(SUM(gpu_allocated),0)::int         AS gpu_alloc,
      COUNT(*) FILTER (WHERE state='ready' AND gpu_total > 0)::int AS gpu_hosts,
      -- Largest single-host headroom per resource — what the scheduler will
      -- actually fit. Sum-based "free" is misleading when capacity is split
      -- across hosts (5 + 5 = "10 free" but no single host fits cpu=10).
      COALESCE(MAX(cpu_total - cpu_allocated) FILTER (WHERE state='ready'),0)::int     AS cpu_max_one_host,
      COALESCE(MAX(ram_total_mb - ram_allocated_mb) FILTER (WHERE state='ready'),0)::bigint AS ram_max_one_host_mb,
      COALESCE(MAX(disk_total_gb - disk_allocated_gb) FILTER (WHERE state='ready'),0)::int  AS disk_max_one_host_gb,
      COALESCE(MAX(gpu_total - gpu_allocated) FILTER (WHERE state='ready'),0)::int   AS gpu_max_one_host
    FROM hosts
  `);
  const row = (r as any[])[0] ?? {};
  const toN = (v: any) => Number(v ?? 0);
  // Aggregate free/total + max-single-host slot are legit sizing signals. The
  // explicit fleet host COUNT (row.hosts / gpu_hosts) is topology we don't hand
  // to customers — operators read it from /internal/admin/capacity.json.
  return c.json({
    cpu:  { total: toN(row.cpu_total),  free: Math.max(toN(row.cpu_total)  - toN(row.cpu_alloc),  0), maxOneHost: toN(row.cpu_max_one_host) },
    ramMb:{ total: toN(row.ram_total_mb), free: Math.max(toN(row.ram_total_mb) - toN(row.ram_alloc_mb), 0), maxOneHost: toN(row.ram_max_one_host_mb) },
    diskGb:{ total: toN(row.disk_total_gb), free: Math.max(toN(row.disk_total_gb) - toN(row.disk_alloc_gb), 0), maxOneHost: toN(row.disk_max_one_host_gb) },
    gpu:  { total: toN(row.gpu_total), free: Math.max(toN(row.gpu_total) - toN(row.gpu_alloc), 0), maxOneHost: toN(row.gpu_max_one_host) },
  });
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
    billingEvents,
    volumes: volumesT,
    sharedVolumeQuotaReservations: sharedVolumeReservationsT,
    sharedVolumeRwCapabilities: sharedVolumeCapabilitiesT,
    sharedVolumeRwOperations: sharedVolumeOperationsT,
    sharedVolumeRwMultipartUploads: sharedVolumeUploadsT,
    sharedVolumeUsageReconciliation: sharedVolumeReconciliationT,
    volumeSnapshots: volumeSnapshotsT,
    juicefsVolumeOperations: juicefsVolumeOperationsT,
    juicefsUsageEvidenceSamples: juicefsUsageEvidenceSamplesT,
    juicefsUsageEvidenceOutbox: juicefsUsageEvidenceOutboxT,
  } = await import('./db/schema');
  const { sql: sqlExpr } = await import('drizzle-orm');
  const hRows = await db.execute(sqlExpr`
    SELECT
      (SELECT count(*)::int FROM ${hostsT} WHERE last_heartbeat > NOW() - INTERVAL '60 seconds') AS hosts_healthy,
      (SELECT count(*)::int FROM ${hostsT}) AS hosts_total,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'running' AND deleted_at IS NULL) AS sandboxes_running,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'stopped' AND deleted_at IS NULL) AS sandboxes_stopped,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'archived' AND deleted_at IS NULL) AS sandboxes_archived,
      (SELECT count(*)::int FROM ${sbxT} WHERE state = 'failed-start' AND deleted_at IS NULL) AS sandboxes_failed,
      -- Cells, separately. aec_sandboxes counts every runtime together, so a
      -- fleet could go from zero cells to hundreds without a single series
      -- moving — there is nothing to build a dashboard on.
      (SELECT count(*)::int FROM ${sbxT}
        WHERE runtime = 'cell' AND state = 'running' AND deleted_at IS NULL) AS cells_running,
      -- The durability one. An org with exactly ONE running cell on a host has
      -- no peer, so its durable writes ride the BUCKET (~90 ms, surviving only
      -- object storage) instead of the fleet (~4 ms, surviving a lost microVM).
      -- Same predicate as peerGroups.ts, which drops these groups, and as
      -- cellPairingWatch.ts, which alerts on them: the alert says WHEN, this
      -- says HOW MANY, and a dashboard needs the second.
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
          GROUP BY host_id, org_id HAVING count(*) = 1
       ) unpaired) AS cells_unpaired,
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'pending') AS commands_pending,
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'in_progress') AS commands_in_progress,
      (SELECT count(*)::int FROM ${hcT} WHERE status = 'failed') AS commands_failed,
      (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int, 0)
         FROM ${hcT} WHERE status = 'in_progress') AS commands_oldest_in_progress_age_s,
      -- Storage rows hold GiB-SECONDS against a per-GiB-HOUR price, so their µ$ is
      -- quantity*price/3600. Omitting the divisor (as this did) overstates storage
      -- revenue by 3600x the moment flags.bill_storage is on, and this gauge is what
      -- an operator watches to decide whether metering looks sane. Same CASE every
      -- reader in billing.ts applies.
      (SELECT COALESCE(SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                                ELSE quantity * unit_price_micros END), 0)::bigint
         FROM ${usageWindow(Date.now() - 3600_000)} usage_events) AS billing_micros_last_hour,
      (SELECT COALESCE(SUM(usage_bytes), 0)::bigint
         FROM ${volumesT} WHERE driver = 'object_fuse' AND deleted_at IS NULL) AS shared_volume_used_bytes,
      (SELECT COALESCE(SUM(bytes), 0)::bigint
         FROM ${sharedVolumeReservationsT}
        WHERE durable AND state IN ('active', 'ambiguous')) AS shared_volume_reserved_bytes,
      (SELECT count(*)::int FROM ${sharedVolumeCapabilitiesT}
        WHERE state IN ('open', 'closing')) AS shared_volume_gateway_capabilities,
      (SELECT count(*)::int FROM ${sharedVolumeOperationsT}
        WHERE state = 'ambiguous') AS shared_volume_gateway_ambiguous_operations,
      (SELECT COALESCE(SUM(drift_bytes), 0)::bigint
         FROM ${sharedVolumeReconciliationT}) AS shared_volume_reconciliation_drift_bytes,
      (SELECT COALESCE(MAX(ABS(drift_bytes)), 0)::bigint
         FROM ${sharedVolumeReconciliationT}) AS shared_volume_reconciliation_max_abs_drift_bytes,
      (SELECT COALESCE(SUM(usage_bytes), 0)::bigint FROM ${volumesT}
        WHERE driver = 'juicefs' AND deleted_at IS NULL) AS juicefs_logical_bytes,
      (SELECT COALESCE(SUM(usage_inodes), 0)::bigint FROM ${volumesT}
        WHERE driver = 'juicefs' AND deleted_at IS NULL) AS juicefs_logical_inodes,
      (SELECT COALESCE(SUM(usage_drift_bytes), 0)::bigint FROM ${volumesT}
        WHERE driver = 'juicefs' AND deleted_at IS NULL) AS juicefs_usage_drift_bytes,
      (SELECT COALESCE(SUM(quota_drift_bytes), 0)::bigint FROM ${volumesT}
        WHERE driver = 'juicefs' AND deleted_at IS NULL) AS juicefs_quota_drift_bytes,
      (SELECT count(*)::int FROM ${volumeSnapshotsT}
        WHERE driver = 'juicefs' AND state = 'ready' AND deleted_at IS NULL) AS juicefs_snapshots_ready,
      (SELECT count(*)::int FROM ${juicefsVolumeOperationsT}
        WHERE state = 'uncertain') AS juicefs_operations_uncertain,
      -- Observe-only evidence. These are neither pricing nor wallet/credit
      -- counters and intentionally exclude S3 allocation, cache and rootfs.
      (SELECT count(*)::int FROM ${juicefsUsageEvidenceSamplesT}) AS juicefs_billing_evidence_samples,
      (SELECT count(*)::int FROM ${juicefsUsageEvidenceOutboxT} WHERE state = 'pending') AS juicefs_billing_evidence_outbox_pending,
      (SELECT count(*)::int FROM ${juicefsUsageEvidenceOutboxT} WHERE state = 'delivered') AS juicefs_billing_evidence_outbox_delivered,
      (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MAX(observed_at)))::int, -1)
         FROM ${juicefsUsageEvidenceSamplesT}) AS juicefs_billing_evidence_last_observed_age_s
  `);
  const m = (hRows as any[])[0] ?? {};
  const sharedVolumeGatewayCounters = sharedVolumeWriteGatewayMetricSnapshot();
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
  const orgGate = spendGateDiagnostics();
  const userGate = userSpendGateDiagnostics();
  // ledgerGuardReport() serves a CACHE. Nothing refreshes it on its own — the
  // probe is driven by ledgerDedupReady, which only the Stripe money path calls,
  // so on a quiet control plane the gauge would report the state at boot for
  // ever and an index that stopped enforcing at 03:00 would still read healthy.
  // Awaiting the predicate here re-probes on its own 60s TTL: at most one
  // catalogue query per minute regardless of scrape interval.
  await ledgerDedupReady().catch(() => {});
  const guard = ledgerGuardReport();
  const bhm = await readBillingHealth(db);
  const sampler = billingSamplerCounters();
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

  // Per-host live CPU% + load1 + capacity ratios. One line per host gives the
  // operator the only signal that distinguishes "sold a lot of tickets" from
  // "passengers are actually flying" — without it the scheduler-refusal at
  // PT_HOST_CPU_REFUSE_PCT is invisible until you check the DB.
  const regionLines = await regionHealthLines();
  const perHost = await db.execute(sqlExpr`
    SELECT id, public_ip, state, cpu_total, cpu_allocated, ram_total_mb, ram_allocated_mb, metadata,
           COALESCE((metadata->>'cpu_used_pct')::float, -1) AS cpu_used_pct,
           COALESCE((metadata->>'mem_used_pct')::float, -1) AS mem_used_pct,
           COALESCE((metadata->>'load1')::float, -1)        AS load1,
           extract(epoch from now() - last_heartbeat)::int  AS hb_age_s
      FROM ${hostsT}
     WHERE state <> 'lost'
  `);
  const sharedVolumeMultipartRows = await db.execute(sqlExpr`
    SELECT state, count(*)::int AS count
      FROM ${sharedVolumeUploadsT}
     GROUP BY state
     ORDER BY state
  `);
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
  const gatewayHostLines: string[] = [
    `# HELP platinum_shared_volume_gateway_host_requests_total Host-local Shared Volume gateway requests since agent start`,
    `# TYPE platinum_shared_volume_gateway_host_requests_total counter`,
    `# HELP platinum_shared_volume_gateway_host_errors_total Host-local Shared Volume gateway server/provider errors since agent start`,
    `# TYPE platinum_shared_volume_gateway_host_errors_total counter`,
    `# HELP platinum_shared_volume_gateway_host_rejected_writes_total Host-local Shared Volume gateway rejected mutations since agent start`,
    `# TYPE platinum_shared_volume_gateway_host_rejected_writes_total counter`,
    `# HELP platinum_shared_volume_gateway_host_latency_micros_total Host-local Shared Volume gateway request latency in microseconds since agent start`,
    `# TYPE platinum_shared_volume_gateway_host_latency_micros_total counter`,
    `# HELP platinum_shared_volume_gateway_host_active_uploads Current durable virtual multipart uploads on the host`,
    `# TYPE platinum_shared_volume_gateway_host_active_uploads gauge`,
    `# HELP platinum_shared_volume_gateway_host_spool_bytes Current durable virtual multipart spool bytes on the host`,
    `# TYPE platinum_shared_volume_gateway_host_spool_bytes gauge`,
    `# HELP platinum_shared_volume_gateway_host_cache_bytes Current attachment cache filesystem bytes on the host`,
    `# TYPE platinum_shared_volume_gateway_host_cache_bytes gauge`,
    `# HELP platinum_shared_volume_gateway_host_metrics_age_s Seconds since the host-agent gateway metrics sample`,
    `# TYPE platinum_shared_volume_gateway_host_metrics_age_s gauge`,
  ];
  const juicefsHostLines: string[] = [
    `# HELP platinum_juicefs_host_mount_healthy JuiceFS host-only mount health; -1 = unavailable or stale.`,
    `# TYPE platinum_juicefs_host_mount_healthy gauge`,
    `# HELP platinum_juicefs_host_active_attachments Current JuiceFS virtio-fs attachments on this host; -1 = unavailable or stale.`,
    `# TYPE platinum_juicefs_host_active_attachments gauge`,
    `# HELP platinum_juicefs_host_cache_free_bytes Free bytes at the bounded JuiceFS SSD cache; -1 = unavailable or stale.`,
    `# TYPE platinum_juicefs_host_cache_free_bytes gauge`,
    `# HELP platinum_juicefs_host_cache_pressure JuiceFS cache free-space floor breached; -1 = unavailable or stale.`,
    `# TYPE platinum_juicefs_host_cache_pressure gauge`,
    `# HELP platinum_juicefs_host_commands_total Aggregate JuiceFS host command completions since host-agent start.`,
    `# TYPE platinum_juicefs_host_commands_total counter`,
    `# HELP platinum_juicefs_host_command_errors_total Aggregate JuiceFS host command failures since host-agent start.`,
    `# TYPE platinum_juicefs_host_command_errors_total counter`,
    `# HELP platinum_juicefs_host_command_latency_micros_total Aggregate JuiceFS command latency in microseconds since host-agent start.`,
    `# TYPE platinum_juicefs_host_command_latency_micros_total counter`,
    `# HELP platinum_juicefs_host_metadata_operations_total Aggregate JuiceFS metadata operations since host-agent start.`,
    `# TYPE platinum_juicefs_host_metadata_operations_total counter`,
    `# HELP platinum_juicefs_client_fuse_ops_total Guest-driven JuiceFS FUSE operations on this host; -1 = not measured.`,
    `# TYPE platinum_juicefs_client_fuse_ops_total counter`,
    `# HELP platinum_juicefs_client_meta_ops_total Guest-driven JuiceFS metadata operations on this host; -1 = not measured.`,
    `# TYPE platinum_juicefs_client_meta_ops_total counter`,
    `# HELP platinum_juicefs_client_object_requests_total Guest-driven JuiceFS object-store requests on this host; -1 = not measured.`,
    `# TYPE platinum_juicefs_client_object_requests_total counter`,
    `# HELP platinum_juicefs_host_metadata_errors_total Aggregate JuiceFS metadata operation errors since host-agent start.`,
    `# TYPE platinum_juicefs_host_metadata_errors_total counter`,
    `# HELP platinum_juicefs_host_metadata_latency_micros_total Aggregate JuiceFS metadata latency in microseconds since host-agent start.`,
    `# TYPE platinum_juicefs_host_metadata_latency_micros_total counter`,
    `# HELP platinum_juicefs_host_object_store_errors_total Aggregate JuiceFS object-store errors since host-agent start.`,
    `# TYPE platinum_juicefs_host_object_store_errors_total counter`,
    `# HELP platinum_juicefs_host_recovery_failures_total Aggregate JuiceFS recovery failures since host-agent start.`,
    `# TYPE platinum_juicefs_host_recovery_failures_total counter`,
    `# HELP platinum_juicefs_host_attach_operations_total Aggregate JuiceFS attachment operations since host-agent start.`,
    `# TYPE platinum_juicefs_host_attach_operations_total counter`,
    `# HELP platinum_juicefs_host_detach_operations_total Aggregate JuiceFS detachment operations since host-agent start.`,
    `# TYPE platinum_juicefs_host_detach_operations_total counter`,
    `# HELP platinum_juicefs_host_snapshot_operations_total Aggregate JuiceFS checkpoint/restore operations since host-agent start.`,
    `# TYPE platinum_juicefs_host_snapshot_operations_total counter`,
    `# HELP platinum_juicefs_host_git_operations_total Aggregate JuiceFS Git operations since host-agent start.`,
    `# TYPE platinum_juicefs_host_git_operations_total counter`,
    `# HELP platinum_juicefs_host_quota_reconciliations_total Aggregate JuiceFS quota reconciliation samples since host-agent start.`,
    `# TYPE platinum_juicefs_host_quota_reconciliations_total counter`,
    `# HELP platinum_juicefs_host_quota_drift_total Aggregate JuiceFS quota-drift samples since host-agent start.`,
    `# TYPE platinum_juicefs_host_quota_drift_total counter`,
    `# HELP platinum_juicefs_host_metrics_age_s Age of the JuiceFS heartbeat snapshot; -1 = unavailable.`,
    `# TYPE platinum_juicefs_host_metrics_age_s gauge`,
    `# HELP platinum_juicefs_host_active_clients Current host-global JuiceFS clients; -1 = unavailable until v2.`,
    `# TYPE platinum_juicefs_host_active_clients gauge`,
    `# HELP platinum_juicefs_host_cache_used_bytes Current bounded SSD cache use; -1 = unavailable until v2.`,
    `# TYPE platinum_juicefs_host_cache_used_bytes gauge`,
    `# HELP platinum_juicefs_host_cache_configured_bytes Configured bounded SSD cache ceiling; -1 = unavailable until v2.`,
    `# TYPE platinum_juicefs_host_cache_configured_bytes gauge`,
    `# HELP platinum_juicefs_host_metadata_db_healthy Direct metadata DB probe state; -1 = unavailable until v2.`,
    `# TYPE platinum_juicefs_host_metadata_db_healthy gauge`,
    `# HELP platinum_juicefs_host_object_store_healthy Direct object-store probe state; -1 = unavailable until v2.`,
    `# TYPE platinum_juicefs_host_object_store_healthy gauge`,
    `# HELP platinum_juicefs_host_mount_recovery_attempts_total Supervised JuiceFS mount recovery attempts.`,
    `# TYPE platinum_juicefs_host_mount_recovery_attempts_total counter`,
    `# HELP platinum_juicefs_host_mount_recovery_successes_total Supervised JuiceFS mount recovery successes.`,
    `# TYPE platinum_juicefs_host_mount_recovery_successes_total counter`,
    `# HELP platinum_juicefs_host_lifecycle_latency_micros_total Host lifecycle latency by a fixed non-tenant operation kind.`,
    `# TYPE platinum_juicefs_host_lifecycle_latency_micros_total counter`,
    `# HELP platinum_juicefs_host_lifecycle_failures_total Host lifecycle failures by a fixed non-tenant operation kind.`,
    `# TYPE platinum_juicefs_host_lifecycle_failures_total counter`,
  ];
  const boundedMetric = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return 0;
    return value;
  };
  for (const r of perHost as any[]) {
    const lbl = `{host_id="${r.id}",ip="${r.public_ip}"}`;
    hostLines.push(`aec_host_cpu_used_pct${lbl} ${r.cpu_used_pct}`);
    memLines.push(`aec_host_mem_used_pct${lbl} ${r.mem_used_pct}`);
    const ratio = r.cpu_total > 0 ? (r.cpu_allocated / r.cpu_total).toFixed(3) : '0';
    allocLines.push(`aec_host_cpu_alloc_ratio${lbl} ${ratio}`);
    loadLines.push(`aec_host_load1${lbl} ${r.load1}`);
    hbLines.push(`aec_host_heartbeat_age_s${lbl} ${r.hb_age_s ?? -1}`);
    const gateway = r.metadata?.sharedVolumeGatewayMetrics;
    const gatewayRequests = boundedMetric(gateway?.requests);
    const gatewayErrors = boundedMetric(gateway?.errors);
    const gatewayRejected = boundedMetric(gateway?.rejectedWrites);
    const gatewayLatency = boundedMetric(gateway?.latencyMicros);
    const gatewayActive = boundedMetric(gateway?.activeUploads);
    const gatewaySpool = boundedMetric(gateway?.spoolBytes);
    const gatewayCache = boundedMetric(gateway?.cacheBytes);
    const gatewayAt = typeof r.metadata?.sharedVolumeGatewayMetricsAt === 'string' ? Date.parse(r.metadata.sharedVolumeGatewayMetricsAt) : NaN;
    const gatewayAge = Number.isFinite(gatewayAt) ? Math.max(0, Math.floor((Date.now() - gatewayAt) / 1000)) : -1;
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_requests_total${lbl} ${gatewayRequests}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_errors_total${lbl} ${gatewayErrors}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_rejected_writes_total${lbl} ${gatewayRejected}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_latency_micros_total${lbl} ${gatewayLatency}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_active_uploads${lbl} ${gatewayActive}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_spool_bytes${lbl} ${gatewaySpool}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_cache_bytes${lbl} ${gatewayCache}`);
    gatewayHostLines.push(`platinum_shared_volume_gateway_host_metrics_age_s${lbl} ${gatewayAge}`);
    // Strict host ingestion has already allowlisted this object, but metrics is
    // also a security boundary: validate once more before turning it into a
    // public series. No tenant, path, filename, endpoint or URL becomes a
    // label; host_id is a bounded fleet identity.
    const parsedJuicefs = JuicefsHeartbeatMetrics.safeParse(r.metadata?.juicefsMetrics);
    const juicefs = parsedJuicefs.success ? parsedJuicefs.data : null;
    const juicefsAt = typeof r.metadata?.juicefsMetricsAt === 'string' ? Date.parse(r.metadata.juicefsMetricsAt) : NaN;
    const juicefsAge = Number.isFinite(juicefsAt) ? Math.max(0, Math.floor((Date.now() - juicefsAt) / 1000)) : -1;
    const juicefsFresh = juicefs !== null && juicefsAge >= 0 && juicefsAge <= 60;
    const juicefsInt = (value: unknown) => juicefsFresh && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1;
    // v3 is v2 plus the trash block, so every v2 series must keep reporting for
    // a v3 host. `=== 2` here would have silently turned 20 host series to -1
    // the moment the fleet rolled.
    const juicefsV2 = juicefs?.version === 2 || juicefs?.version === 3 ? juicefs : null;
    const juicefsV3 = juicefs?.version === 3 ? juicefs : null;
    const juicefsV2Int = (value: unknown) => juicefsFresh && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1;
    const jlbl = `{host_id="${r.id}"}`;
    juicefsHostLines.push(`platinum_juicefs_host_mount_healthy${jlbl} ${juicefsFresh && typeof juicefs.mountHealthy === 'boolean' ? (juicefs.mountHealthy ? 1 : 0) : -1}`);
    juicefsHostLines.push(`platinum_juicefs_host_active_attachments${jlbl} ${juicefsInt(juicefs?.activeAttachments)}`);
    juicefsHostLines.push(`platinum_juicefs_host_cache_free_bytes${jlbl} ${juicefsInt(juicefs?.cacheFreeBytes)}`);
    juicefsHostLines.push(`platinum_juicefs_host_cache_pressure${jlbl} ${juicefsFresh && typeof juicefs.cachePressure === 'boolean' ? (juicefs.cachePressure ? 1 : 0) : -1}`);
    juicefsHostLines.push(`platinum_juicefs_host_commands_total${jlbl} ${juicefsInt(juicefs?.commands)}`);
    juicefsHostLines.push(`platinum_juicefs_host_command_errors_total${jlbl} ${juicefsInt(juicefs?.commandErrors)}`);
    juicefsHostLines.push(`platinum_juicefs_host_command_latency_micros_total${jlbl} ${juicefsInt(juicefs?.commandLatencyMicros)}`);
    juicefsHostLines.push(`platinum_juicefs_host_metadata_operations_total${jlbl} ${juicefsInt(juicefs?.metadataOps)}`);
    // `metadata_operations_total` above is the AGENT's own control calls, which
    // move with fleet management and not with tenant I/O: a filesystem serving
    // a heavy guest and one serving nobody produced the same line. These three
    // are read off the client's metrics page and are the ones that answer "is
    // anything actually using this filesystem". -1 is the host telling us its
    // scrape found no reading, which is not the same claim as zero ops.
    juicefsHostLines.push(`platinum_juicefs_client_fuse_ops_total${jlbl} ${juicefsInt(juicefs?.clientFuseOps)}`);
    juicefsHostLines.push(`platinum_juicefs_client_meta_ops_total${jlbl} ${juicefsInt(juicefs?.clientMetaOps)}`);
    juicefsHostLines.push(`platinum_juicefs_client_object_requests_total${jlbl} ${juicefsInt(juicefs?.clientObjectRequests)}`);
    juicefsHostLines.push(`platinum_juicefs_host_metadata_errors_total${jlbl} ${juicefsInt(juicefs?.metadataErrors)}`);
    juicefsHostLines.push(`platinum_juicefs_host_metadata_latency_micros_total${jlbl} ${juicefsInt(juicefs?.metadataLatencyMicros)}`);
    juicefsHostLines.push(`platinum_juicefs_host_object_store_errors_total${jlbl} ${juicefsInt(juicefs?.objectStoreErrors)}`);
    juicefsHostLines.push(`platinum_juicefs_host_recovery_failures_total${jlbl} ${juicefsInt(juicefs?.recoveryFailures)}`);
    juicefsHostLines.push(`platinum_juicefs_host_attach_operations_total${jlbl} ${juicefsInt(juicefs?.attachOps)}`);
    juicefsHostLines.push(`platinum_juicefs_host_detach_operations_total${jlbl} ${juicefsInt(juicefs?.detachOps)}`);
    juicefsHostLines.push(`platinum_juicefs_host_snapshot_operations_total${jlbl} ${juicefsInt(juicefs?.snapshotOps)}`);
    juicefsHostLines.push(`platinum_juicefs_host_git_operations_total${jlbl} ${juicefsInt(juicefs?.gitOps)}`);
    juicefsHostLines.push(`platinum_juicefs_host_quota_reconciliations_total${jlbl} ${juicefsInt(juicefs?.quotaReconciliations)}`);
    juicefsHostLines.push(`platinum_juicefs_host_quota_drift_total${jlbl} ${juicefsInt(juicefs?.quotaDrift)}`);
    juicefsHostLines.push(`platinum_juicefs_host_active_clients${jlbl} ${juicefsV2Int(juicefsV2?.activeClients)}`);
    juicefsHostLines.push(`platinum_juicefs_host_cache_used_bytes${jlbl} ${juicefsV2Int(juicefsV2?.cacheUsedBytes)}`);
    juicefsHostLines.push(`platinum_juicefs_host_cache_configured_bytes${jlbl} ${juicefsV2Int(juicefsV2?.cacheConfiguredBytes)}`);
    juicefsHostLines.push(`platinum_juicefs_host_metadata_db_healthy${jlbl} ${juicefsV2 ? (juicefsFresh ? (juicefsV2.metadataDbHealthy ? 1 : 0) : -1) : -1}`);
    juicefsHostLines.push(`platinum_juicefs_host_object_store_healthy${jlbl} ${juicefsV2 ? (juicefsFresh ? (juicefsV2.objectStoreHealthy ? 1 : 0) : -1) : -1}`);
    juicefsHostLines.push(`platinum_juicefs_host_mount_recovery_attempts_total${jlbl} ${juicefsV2Int(juicefsV2?.mountRecoveryAttempts)}`);
    juicefsHostLines.push(`platinum_juicefs_host_mount_recovery_successes_total${jlbl} ${juicefsV2Int(juicefsV2?.mountRecoverySuccesses)}`);
    for (const [kind, latency, failures] of [
      ['attach', juicefsV2?.attachLatencyMicros, juicefsV2?.attachFailures],
      ['detach', juicefsV2?.detachLatencyMicros, juicefsV2?.detachFailures],
      ['snapshot', juicefsV2?.snapshotLatencyMicros, juicefsV2?.snapshotFailures],
      ['git', juicefsV2?.gitLatencyMicros, juicefsV2?.gitFailures],
    ] as const) {
      const kindLabel = `{host_id="${r.id}",kind="${kind}"}`;
      juicefsHostLines.push(`platinum_juicefs_host_lifecycle_latency_micros_total${kindLabel} ${juicefsV2Int(latency)}`);
      juicefsHostLines.push(`platinum_juicefs_host_lifecycle_failures_total${kindLabel} ${juicefsV2Int(failures)}`);
    }
    // JuiceFS Trash: bytes a tenant deleted that are still occupying object
    // storage, outside every volume quota, until the retention expires. -1 is
    // "not measured", which is a different and much more interesting state than
    // zero. No label names an org, a volume, or a path: the figure is
    // filesystem-wide by design, not by omission.
    //
    // The series say `filesystem`, not `host`, on purpose, even though they
    // carry host_id. `.trash` is ONE tree shared by every host that mounts the
    // filesystem, so every host reports the SAME number from its own vantage
    // point: `sum()` over these multiplies the reservoir by the fleet size.
    // `max()` is the reading, and a spread between hosts is a measurement
    // disagreement worth investigating, not more bytes.
    const juicefsTrashOk = juicefsFresh && juicefsV3 !== null && juicefsV3.trashMeasured;
    const juicefsTrashInt = (value: unknown) => juicefsTrashOk && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1;
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_measured${jlbl} ${juicefsFresh && juicefsV3 ? (juicefsV3.trashMeasured ? 1 : 0) : -1}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_bytes${jlbl} ${juicefsTrashInt(juicefsV3?.trashBytes)}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_inodes${jlbl} ${juicefsTrashInt(juicefsV3?.trashInodes)}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_buckets${jlbl} ${juicefsTrashInt(juicefsV3?.trashBuckets)}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_oldest_bucket_age_hours${jlbl} ${juicefsTrashInt(juicefsV3?.trashOldestBucketAgeHours)}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_retention_days_declared${jlbl} ${juicefsFresh && juicefsV3 ? juicefsV3.trashRetentionDaysDeclared : -1}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_retention_days_observed${jlbl} ${juicefsFresh && juicefsV3 && typeof juicefsV3.trashRetentionDaysObserved === 'number' ? juicefsV3.trashRetentionDaysObserved : -1}`);
    juicefsHostLines.push(`platinum_juicefs_filesystem_trash_observation_age_ms${jlbl} ${juicefsFresh && juicefsV3 ? juicefsV3.trashObservationAgeMillis : -1}`);
    juicefsHostLines.push(`platinum_juicefs_host_metrics_age_s${jlbl} ${juicefsAge}`);
  }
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
    `# HELP aec_billing_micros_last_hour Total billed micros across all orgs in the last hour`,
    `# TYPE aec_billing_micros_last_hour counter`,
    `aec_billing_micros_last_hour ${m.billing_micros_last_hour ?? 0}`,
    // ── billing settlement, admission and accounting health ────────────────
    `# HELP platinum_billing_oldest_unsettled_compute_s Age of the oldest unsettled compute watermark on a live sandbox with a billable cpu/ram shape. MAX_SAMPLE_SECS caps what ONE cycle bills, but the watermark now advances only to the instant billed, so a backlog drains at ~15x wall-clock instead of being forgiven. A climb is deferred revenue and a settlement-latency problem; only platinum_billing_forgiven_secs_total is revenue actually written off.`,
    `# TYPE platinum_billing_oldest_unsettled_compute_s gauge`,
    `platinum_billing_oldest_unsettled_compute_s ${Number(bhm.oldest_unsettled_compute_s ?? 0)}`,
    `# HELP platinum_billing_oldest_unsettled_storage_s Age of the oldest unsettled STORAGE watermark, including sandboxes in 'stopped' — whose rootfs still accrues while the compute gauge above cannot see them at all.`,
    `# TYPE platinum_billing_oldest_unsettled_storage_s gauge`,
    `platinum_billing_oldest_unsettled_storage_s ${Number(bhm.oldest_unsettled_storage_s ?? 0)}`,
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
    `# HELP platinum_shared_volume_used_bytes Logical bytes currently accounted to live Shared Volumes`,
    `# TYPE platinum_shared_volume_used_bytes gauge`,
    `platinum_shared_volume_used_bytes ${m.shared_volume_used_bytes ?? 0}`,
    `# HELP platinum_shared_volume_gateway_reserved_bytes Durable bytes held by active or ambiguous mounted-write reservations`,
    `# TYPE platinum_shared_volume_gateway_reserved_bytes gauge`,
    `platinum_shared_volume_gateway_reserved_bytes ${m.shared_volume_reserved_bytes ?? 0}`,
    `# HELP platinum_shared_volume_gateway_capabilities Open or closing mounted-write capabilities`,
    `# TYPE platinum_shared_volume_gateway_capabilities gauge`,
    `platinum_shared_volume_gateway_capabilities ${m.shared_volume_gateway_capabilities ?? 0}`,
    `# HELP platinum_shared_volume_gateway_ambiguous_operations Mounted-write operations awaiting provider evidence`,
    `# TYPE platinum_shared_volume_gateway_ambiguous_operations gauge`,
    `platinum_shared_volume_gateway_ambiguous_operations ${m.shared_volume_gateway_ambiguous_operations ?? 0}`,
    `# HELP platinum_shared_volume_gateway_events_total Control-plane mounted-write gateway events since process start`,
    `# TYPE platinum_shared_volume_gateway_events_total counter`,
    `platinum_shared_volume_gateway_events_total{event="reservation"} ${sharedVolumeGatewayCounters.reservations}`,
    `platinum_shared_volume_gateway_events_total{event="commit"} ${sharedVolumeGatewayCounters.commits}`,
    `platinum_shared_volume_gateway_events_total{event="abort"} ${sharedVolumeGatewayCounters.aborts}`,
    `platinum_shared_volume_gateway_events_total{event="ambiguous"} ${sharedVolumeGatewayCounters.ambiguous}`,
    `# HELP platinum_shared_volume_gateway_rejected_writes_total Mounted-write admission rejections by bounded policy reason since process start`,
    `# TYPE platinum_shared_volume_gateway_rejected_writes_total counter`,
    ...Object.entries(sharedVolumeGatewayCounters.rejected).map(([reason, count]) => `platinum_shared_volume_gateway_rejected_writes_total{reason="${reason}"} ${count}`),
    `# HELP platinum_shared_volume_gateway_multipart_uploads Durable virtual multipart uploads by state`,
    `# TYPE platinum_shared_volume_gateway_multipart_uploads gauge`,
    ...(sharedVolumeMultipartRows as any[]).map((row) => `platinum_shared_volume_gateway_multipart_uploads{state="${row.state}"} ${row.count}`),
    `# HELP platinum_shared_volume_reconciliation_drift_bytes Signed aggregate provider minus accounted Shared Volume bytes`,
    `# TYPE platinum_shared_volume_reconciliation_drift_bytes gauge`,
    `platinum_shared_volume_reconciliation_drift_bytes ${m.shared_volume_reconciliation_drift_bytes ?? 0}`,
    `# HELP platinum_shared_volume_reconciliation_max_abs_drift_bytes Largest absolute per-organization Shared Volume reconciliation drift`,
    `# TYPE platinum_shared_volume_reconciliation_max_abs_drift_bytes gauge`,
    `platinum_shared_volume_reconciliation_max_abs_drift_bytes ${m.shared_volume_reconciliation_max_abs_drift_bytes ?? 0}`,
    `# HELP platinum_juicefs_logical_bytes Logical JuiceFS live bytes reconciled by directory quota; not cache or object allocation.`,
    `# TYPE platinum_juicefs_logical_bytes gauge`,
    `platinum_juicefs_logical_bytes ${m.juicefs_logical_bytes ?? 0}`,
    `# HELP platinum_juicefs_logical_inodes Logical JuiceFS live inode count reconciled by directory quota.`,
    `# TYPE platinum_juicefs_logical_inodes gauge`,
    `platinum_juicefs_logical_inodes ${m.juicefs_logical_inodes ?? 0}`,
    `# HELP platinum_juicefs_usage_drift_bytes Signed JuiceFS observed logical usage minus recorded usage.`,
    `# TYPE platinum_juicefs_usage_drift_bytes gauge`,
    `platinum_juicefs_usage_drift_bytes ${m.juicefs_usage_drift_bytes ?? 0}`,
    `# HELP platinum_juicefs_quota_drift_bytes Signed JuiceFS observed hard quota minus desired hard quota.`,
    `# TYPE platinum_juicefs_quota_drift_bytes gauge`,
    `platinum_juicefs_quota_drift_bytes ${m.juicefs_quota_drift_bytes ?? 0}`,
    `# HELP platinum_juicefs_snapshots_ready Ready immutable JuiceFS checkpoint count.`,
    `# TYPE platinum_juicefs_snapshots_ready gauge`,
    `platinum_juicefs_snapshots_ready ${m.juicefs_snapshots_ready ?? 0}`,
    `# HELP platinum_juicefs_operations_uncertain Durable JuiceFS operations awaiting positive completion evidence.`,
    `# TYPE platinum_juicefs_operations_uncertain gauge`,
    `platinum_juicefs_operations_uncertain ${m.juicefs_operations_uncertain ?? 0}`,
    `# HELP platinum_juicefs_billing_evidence_samples Observe-only verified JuiceFS logical-usage samples; never wallet settlement or physical allocation.`,
    `# TYPE platinum_juicefs_billing_evidence_samples gauge`,
    `platinum_juicefs_billing_evidence_samples ${m.juicefs_billing_evidence_samples ?? 0}`,
    `# HELP platinum_juicefs_billing_evidence_outbox_pending Durable observe-only JuiceFS evidence awaiting local outbox convergence.`,
    `# TYPE platinum_juicefs_billing_evidence_outbox_pending gauge`,
    `platinum_juicefs_billing_evidence_outbox_pending ${m.juicefs_billing_evidence_outbox_pending ?? 0}`,
    `# HELP platinum_juicefs_billing_evidence_outbox_delivered Durable observe-only JuiceFS evidence delivered to the internal audit projection.`,
    `# TYPE platinum_juicefs_billing_evidence_outbox_delivered gauge`,
    `platinum_juicefs_billing_evidence_outbox_delivered ${m.juicefs_billing_evidence_outbox_delivered ?? 0}`,
    `# HELP platinum_juicefs_billing_evidence_last_observed_age_s Age of the newest verified observe-only JuiceFS sample; -1 = unavailable.`,
    `# TYPE platinum_juicefs_billing_evidence_last_observed_age_s gauge`,
    `platinum_juicefs_billing_evidence_last_observed_age_s ${m.juicefs_billing_evidence_last_observed_age_s ?? -1}`,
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
    ...hostLines,
    ...memLines,
    ...allocLines,
    ...loadLines,
    ...hbLines,
    ...gatewayHostLines,
    ...juicefsHostLines,
    ``,
  ];
  return c.text(lines.join('\n'), 200, { 'content-type': 'text/plain; version=0.0.4' });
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
  return c.json({ manifests: await liveManifestKeys(hostId) });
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
app.route('/internal/hosts', hostsRoute);
app.route('/internal/cache-nodes', cacheNodesInternalRoute);
app.route('/internal/storage-nodes', storageNodesInternalRoute);
app.route('/internal/admin', adminRoute);
app.route('/internal/admin', providersRoute);
app.route('/internal/admin/promotions', promotionsAdminRoute);
app.route('/internal/admin/tiers', tierAdminRoute);
// Payments + operator-issued refunds. Mounted at the same prefix as adminRoute
// (Hono falls through to the next router when the first does not match), so the
// org-scoped levers here read as /internal/admin/orgs/:id/… alongside the
// credit adjustment adminRoute already owns.
app.route('/internal/admin', paymentsAdminRoute);

// The browser-facing UI (landing, /dashboard, /_admin, /docs, /llms.txt) lives
// on platinum.dev — Vercel, served from apps/web (Next.js). The control plane
// serves the API + raw artifacts (openapi.json, /docs/*.md, og image) only.

// Root → API manifest. (UI is on platinum.dev / Vercel, not the API host.)
app.get('/', (c) => c.json({
  name: 'Platinum',
  description: 'Hardware-isolated sandboxes for AI agents — microVM per sandbox, 14 ms warm-start.',
  version: '0.1',
  // This is the per-process manifest used by the CP deployment and host-roll
  // gates. It is deliberately non-secret and avoids treating a branch name or
  // an environment-file value as proof of what this listener is serving.
  sourceVersion: SOURCE_VERSION,
  routes: {
    health: '/health', openapi: '/openapi.json',
    metrics: '/metrics', sandboxes: '/v1/sandboxes', dashboard: 'https://platinum.dev/dashboard',
  },
  docs: 'https://github.com/kortix-ai/platinum',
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
  ...(cfgBool(K.VOLUMES_ENABLED) ? [] : ['/v1/volumes']),
  // The Local endpoints remain available under the master gate. Direct file
  // operations exist only for Shared and JuiceFS volumes and disappear from the
  // generated contract when both rollout gates are off.
  ...(!cfgBool(K.SHARED_VOLUMES_ENABLED) && !cfgBool(K.JUICEFS_VOLUMES_ENABLED) && cfgBool(K.VOLUMES_ENABLED)
    ? ['/v1/volumes/{id}/files']
    : []),
  // JuiceFS uses a separate global gate. Its operation namespace and the
  // reconciliation mutation must not be advertised merely because legacy
  // object-FUSE Shared Volumes are enabled.
  ...(!cfgBool(K.JUICEFS_VOLUMES_ENABLED) && cfgBool(K.VOLUMES_ENABLED)
    ? ['/v1/volume-operations', '/v1/volumes/{id}/usage/reconcile']
    : []),
  // Git workspaces require the independent organization/capability feature.
  // Keep the complete namespace invisible when it is globally dark-launched,
  // even though regular JuiceFS volumes can remain discoverable.
  ...(!cfgBool(K.JUICEFS_GIT_WORKSPACES_ENABLED)
    ? ['/v1/git-projects', '/v1/git-workspaces', '/v1/volumes/{id}/git']
    : []),
  // from-git is gated on the same apps flag (see the /v1/templates/from-git use()
  // above) — hide the single op from the spec + generated SDKs when apps is off.
  ...(cfgBool(K.APPS_ENABLED) ? [] : ['/v1/apps', '/v1/templates/from-git']),
  // marketing contact-form intake — a website implementation detail, not a
  // platform API; keep it out of the spec + generated SDKs permanently.
  '/v1/contact',
];
app.get('/openapi.json', async (c) => {
  if (bootOpenApiJSON !== null) {
    return new Response(bootOpenApiJSON, { headers: { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' } });
  }
  const f = Bun.file(OPENAPI_PATH);
  if (await f.exists()) return new Response(await f.text(), { headers: { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' } });
  return c.json(generateOpenApi(app, hiddenApiPrefixes(), { sharedVolumes: cfgBool(K.SHARED_VOLUMES_ENABLED), juicefsVolumes: cfgBool(K.JUICEFS_VOLUMES_ENABLED), juicefsGitWorkspaces: cfgBool(K.JUICEFS_GIT_WORKSPACES_ENABLED) }), 200, { 'cache-control': 'public, max-age=60' });
});

// Cover image referenced from landing OG / twitter cards. Lives at the repo
// root; serve it through the same dual-cwd trick as the docs handler so it
// works whether bun is launched from apps/api or the repo root.
// Both /pt-cover.png (canonical) + /aec-cover.png (legacy, kept while
// any external link / cached OG card still references the old name) hit
// the same handler so we don't have to chase every place the image is
// embedded in third-party content.
const serveCover = async (c: any) => {
  for (const base of ['../../', './', '../']) {
    const file = Bun.file(`${base}pt-cover.png`);
    if (await file.exists()) return new Response(file, { headers: {
      'content-type': 'image/png',
      'cache-control': 'public, max-age=86400',
    }});
  }
  return c.notFound();
};
app.get('/pt-cover.png',  serveCover);
app.get('/aec-cover.png', serveCover);  // legacy alias — kept for cached OG cards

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
if (import.meta.main) await preflightDB();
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
startRequestMeter();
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
// Refuse to boot with flags.billing_enforced=true while the gate + trial-credit
// path aren't wired — flipping that flag today would silently allow unbounded
// negative balances and 402 every new signup. See src/billingGuard.ts.
if (import.meta.main) { guardBillingEnforcement(); void assertLedgerDedupIndex(); }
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
regionLeader.runAsLeader(() => {
  startSeedBaker();
  startReconciler();
  startHostReachabilityProbe();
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
  // Keeps `deletion_error` truthful about deletes parked for manual recovery.
  // Leader-only: it is a fleet-wide sweep over one table, not per-process work.
  startJuicefsParkedVolumeNotices();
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
// The vsock trust bundle must exist before the first host publishes its cert
// (vsockCa.ts) — a fresh control plane without it left every host unschedulable.
ensureVsockCaFile();
// NOT a leader singleton, deliberately. The spend-limit gate is read from an
// in-process cache, so every process that serves requests has to maintain its
// own copy or it fails open on limits the leader is enforcing. This pass writes
// nothing and sends nothing — the emails and dedup state stay with the sampler
// above. See startSpendLimitRefresher.
startSpendLimitRefresher(() => globalLeader.isLeader(), dbControl);
// Leader-only: a cache node that stopped heartbeating breaks nothing (hosts
// fall through to object storage) and therefore tells nobody, which is how a
// node stays down for days. See cacheNodeStaleWatch.ts.
startCacheNodeStaleWatch(() => globalLeader.isLeader());
// Same watch for the storage fleet. A storage node holds no authoritative
// bytes, so losing one costs read latency rather than data — but a node that
// went quiet is still being counted on for placement until something notices.
// See storageNodeStaleWatch.ts.
startStorageNodeStaleWatch(() => globalLeader.isLeader());

// Leader-only: the JuiceFS object bucket is unreadable without its metadata, so
// a metadata backup that quietly stopped turns a healthy-looking filesystem
// into unrecoverable data. Every pass re-reads the backup prefix rather than a
// stored verdict, so a fixed backup stops paging at the next tick instead of
// after a backoff. See juicefsMetaBackupFreshness.ts.
startJuicefsMetaBackupWatch(() => globalLeader.isLeader());
// A cell with no peer is on BUCKET acks — ~90 ms per durable write, surviving
// only the bucket — and nothing else says so: the sandbox is running, its
// health check passes, and requests are served. See cellPairingWatch.ts.
startCellPairingWatch(() => globalLeader.isLeader());

/**
 * `req` with its headers replaced, for the app to handle. Built from the parts,
 * never as `new Request(req, { headers })`: Bun (1.4.2) reads the whole body of
 * a Request rebuilt that way into memory as fast as the client sends it,
 * whatever the handler consumes, so an upload forwarded to a slower upstream
 * held the entire file in the control plane. Handing over `req.body` itself
 * keeps the socket's backpressure: bytes are read only as the handler reads.
 */
function withRequestHeaders(req: Request, headers: Headers): Request {
  const bodyless = req.method === 'GET' || req.method === 'HEAD';
  return new Request(req.url, {
    method: req.method,
    headers,
    body: bodyless ? null : req.body,
    signal: req.signal,
    // @ts-ignore streamed request body (fetch spec; Bun's RequestInit lacks it)
    duplex: 'half',
  });
}

const server = Bun.serve({
  port,
  // SO_REUSEPORT: lets a new CP instance bind this same port alongside the old
  // one during a blue-green deploy, so the port is never left unserved (proven:
  // zero refused requests across the handoff). Harmless with a single instance.
  reusePort: true,
  // Default is 10 s — that was killing the panel's audit / billing requests while
  // they waited on a Postgres connection during reconciler churn. 60 s gives the
  // pool room to recover under a hot panel.
  // Second consumer, added later: this value is also the sandbox preview
  // proxy's effective upstream deadline. Bun aborts req.signal at
  // idleTimeout + 1s and sandboxProxy.ts tears the upstream socket down on
  // that abort. Once a proxied body is open the timer is suspended and
  // sandboxProxy.ts bounds the body itself (ProxyIdleControl), using this
  // value for a silent upstream. Retuning this number moves that bound too.
  // Third: fileUploadSpool.ts keeps its receive idle limit below this so a
  // stalled upload gets its 408 before Bun closes the socket, and file
  // downloads suspend it per request (responseStream.ts).
  idleTimeout: SERVER_IDLE_TIMEOUT_S,
  // Hard cap on request body size. Bun's built-in default is 128 MiB; we set it
  // explicitly so it is documented and tunable (PT_MAX_REQUEST_BODY_BYTES). This
  // is the transport backstop — streamed routes reject oversize earlier on the
  // Content-Length header to return a clean 413 (see limits.ts / shareDispatch).
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  async fetch(req, srv) {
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
    // Stamp the *real* TCP peer IP on the request and strip any client-supplied
    // value of the same header. clientIp() trusts this header inside handlers.
    const peerIP = srv.requestIP(req)?.address ?? '';
    const headers = new Headers(req.headers);
    headers.delete('x-pt-peer-ip');
    if (peerIP) headers.set('x-pt-peer-ip', peerIP);
    const reqWithPeer = withRequestHeaders(req, headers);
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
        (!!sandboxDomainConfigured() && matchProxyHost(incomingHost)) ||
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
        const mappedReq = withRequestHeaders(reqWithPeer, mappedHeaders);
        // Mirror the preview block's split EXACTLY:
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          // srv.upgrade() needs the ORIGINAL Request — reconstructed ones lose
          // Bun's internal socket reference (verified elsewhere: passing a
          // rebuilt Request returns false, passing req works). Header parsing
          // inside resolveSandboxWebSocketUpgrade uses mappedReq so it sees the
          // rewritten Host (and the stamped x-pt-peer-ip).
          const r = await resolveSandboxWebSocketUpgrade(mappedReq);
          if (r.kind === 'response') return r.response;
          // Bun's type for `data` is too narrow vs runtime — same `as any` cast
          // the preview/terminal upgrades use. Runtime accepts arbitrary object.
          const ok = srv.upgrade(req, { data: r.data as any });
          return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
        }
        // Pass the ORIGINAL req.signal: reconstructed Requests lose Bun internals
        // (see the notes above), and the signal is what bounds the upstream forward.
        return proxySandboxRequest(mappedReq, req.signal, () => suspendServerIdleTimeout(srv, req));
      }
    }

    // Sandbox preview-URL gateway. When PT_SBX_DOMAIN is set and the Host
    // header matches `<port>-<shortid>.<PT_SBX_DOMAIN>`, fan out to the
    // sandbox host that currently owns the sandbox (lookup via Postgres).
    // Falls through to the regular API on a non-matching Host.
    if (sandboxDomainConfigured()) {
      const incomingHost = req.headers.get('host') ?? '';
      if (matchProxyHost(incomingHost)) {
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
          const r = await resolveSandboxWebSocketUpgrade(reqWithPeer);
          if (r.kind === 'response') return r.response;
          // Bun's type for `data` is too narrow vs runtime — same `as any` cast
          // the terminal upgrade below uses. Runtime accepts arbitrary object.
          const ok = srv.upgrade(req, { data: r.data as any });
          return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
        }
        // Pass the ORIGINAL req.signal: reconstructed Requests lose Bun internals
        // (see the notes above), and the signal is what bounds the upstream forward.
        return proxySandboxRequest(reqWithPeer, req.signal, () => suspendServerIdleTimeout(srv, req));
      }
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
      try {
        auth = await authenticateRequest(
          req.headers.get('authorization') ?? undefined,
          req.headers.get('cookie') ?? undefined,
          req,
        ) ?? (url.searchParams.get('token') ? await authenticate(url.searchParams.get('token')!) : null);
      } catch (e: any) {
        if (e instanceof AuthOverloadedError || e?.name === 'AuthOverloadedError') {
          return new Response('overloaded', { status: 503, headers: { 'retry-after': '1' } });
        }
        throw e;
      }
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
      // Sandbox ownership check — org callers can only terminal into their own
      // sandboxes. Admin bypasses (sees every org).
      const ok = srv.upgrade(req, { data: { sandboxId, authRole: auth.role, authOrgId: auth.orgId } as any });
      return ok ? (undefined as any) : new Response('upgrade failed', { status: 500 });
    }
    return app.fetch(reqWithPeer, srv);
  },
  websocket: {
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
      // Buffer keystrokes that arrive before the in-VM TCP socket is ready.
      // Without this, the user types as soon as they see "connected" (WS handshake
      // done) but our Bun.connect to 10.42.x.x is still in-flight — keystrokes
      // get dropped silently. Buffer & flush on socket open.
      (ws.data as any).pendingWrites = [];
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
        // /resize and /volumes all answered 501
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
                    try { wsRef.send(merged); } catch {}
                    return;
                  }
                  if (merged.length < 4 + len) { st.ackBuf = merged; return; }
                  st.ackStripped = true; st.ackBuf = null;
                  (ws.data as any) = st;
                  const tail = merged.subarray(4 + len);
                  if (tail.length) try { wsRef.send(tail); } catch {}
                  return;
                }
                wsRef.send(data);
              } catch {}
            },
            close() { try { wsRef.close(1000, 'remote closed'); } catch {} },
            error(_s, err) { try { wsRef.close(1011, String(err)); } catch {} },
            open(s) {
              const req =
                `GET /v1/vsock-rpc-pty/${encodeURIComponent(sandboxId)} HTTP/1.1\r\n` +
                `Host: ${proxyHost}:${VSOCK_PROXY_PORT}\r\n` +
                `Authorization: Bearer ${VSOCK_PROXY_TOKEN}\r\n` +
                `Upgrade: aec-pty\r\n` +
                `Connection: Upgrade\r\n` +
                `\r\n`;
              s.write(new TextEncoder().encode(req));
            },
          },
        });
        (ws.data as any).sock = sock;
        // Drain any keystrokes that came in while we were connecting.
        const pending = (ws.data as any).pendingWrites as Uint8Array[];
        for (const b of pending) sock.write(b);
        (ws.data as any).pendingWrites = null;
      } catch (e) {
        try { ws.close(1011, String(e)); } catch {}
      }
    },
    message(ws, message) {
      if ((ws.data as any)?.kind === 'sandbox-proxy') {
        forwardSandboxProxyMessage(ws as any, message);
        return;
      }
      // Terminal keystrokes keep the idle clock fresh so an interactive
      // session isn't auto-stopped under the user. Throttled 30s.
      touchActivity((ws.data as any).sandboxId);
      const bytes = typeof message === 'string'
        ? new TextEncoder().encode(message)
        : (message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message as any));
      const sock = (ws.data as any).sock;
      if (sock) {
        try { sock.write(bytes); } catch {}
      } else {
        // Connect not finished yet — queue.
        const pending = (ws.data as any).pendingWrites as Uint8Array[] | null;
        if (pending) pending.push(bytes);
      }
    },
    close(ws, code, reason) {
      liveWS.delete(ws);
      // Paired with the keepalive interval started in open(). Must run for EVERY
      // kind (including the early-return sandbox-proxy path) — a surviving timer
      // pins its ws forever and leaks one interval per closed connection.
      const ka = (ws.data as any)?.keepAlive;
      if (ka) { clearInterval(ka); (ws.data as any).keepAlive = null; }
      if ((ws.data as any)?.kind === 'sandbox-proxy') {
        closeSandboxProxyUpstream(ws as any, code, reason);
        return;
      }
      try { (ws.data as any).sock?.end(); } catch {}
    },
  },
});

// Generate + write the OpenAPI spec once at boot (i.e. on every deploy), so
// GET /openapi.json serves a static, always-fresh file instead of computing it
// per request. All routes are registered by this point.
if (import.meta.main) {
  try {
    const { writeFileSync } = await import('node:fs');
    bootOpenApiJSON = JSON.stringify(generateOpenApi(app, hiddenApiPrefixes(), { sharedVolumes: cfgBool(K.SHARED_VOLUMES_ENABLED), juicefsVolumes: cfgBool(K.JUICEFS_VOLUMES_ENABLED), juicefsGitWorkspaces: cfgBool(K.JUICEFS_GIT_WORKSPACES_ENABLED) }), null, 2);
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
          sharedVolumesEnabled: cfgBool(K.SHARED_VOLUMES_ENABLED),
          // Echoed so a prober — cp-swap.sh, or this process itself below — can
          // tell WHICH instance answered, not merely that something did.
          instanceId: HEALTH_INSTANCE_ID,
          pid: process.pid,
        };
        try { await sql`select 1`; }
        catch { return Response.json({ status: 'db_unreachable', ...version }, { status: 503 }); }
        return Response.json({ status: shuttingDown ? 'draining' : 'ok', ...version });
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
  shuttingDown = true;
  drainDeadline = Date.now() + DRAIN_TIMEOUT_MS;
  // Release held-open command polls immediately, or the swap sits behind up to
  // MAX_POLL_WAIT_MS of long-polling requests per host. Agents fall back to their own
  // poll interval for the few seconds the drain takes.
  drainWaiters();
  console.log(`[control-plane] ${signal} received — draining (inFlight=${inFlight}, liveWS=${liveWS.size}, deadline=${DRAIN_TIMEOUT_MS}ms)`);
  // Close live WebSockets with 1012 (Service Restart) so clients reconnect.
  // Under reusePort blue-green overlap they land on the already-live new
  // instance, so a terminal/preview session blips for <1s instead of being
  // abruptly reset and waiting on a cold start.
  for (const ws of liveWS) { try { ws.close(1012, 'server restarting'); } catch {} }
  // (the listener was already closed at the top of this function — ordering note there)
  const deadline = drainDeadline;
  while (Date.now() < deadline && inFlight > 0) {
    await Bun.sleep(100);
  }
  if (inFlight > 0) {
    console.warn(`[control-plane] drain timed out with inFlight=${inFlight} — forcing exit`);
  } else {
    console.log(`[control-plane] drain complete`);
  }
  // Flush the audit buffer AFTER the drain (in-flight requests keep enqueueing
  // rows until they finish) and BEFORE the pool closes. Without this, every
  // blue-green swap drops up to ~2s / 100 rows of audit tail.
  try { stopAuditFlush(); await flushAudit(); } catch {}
  // Stop metering admission, join any running flush, and drain with a hard deadline.
  // Remaining memory is explicitly reported; SIGKILL/outages are not crash-durable.
  await drainRequestUsage(5_000);
  // Shadow delivery drains after native settlement, never before: an abandoned
  // export lease is reclaimed by the next worker, but unsettled usage is money.
  try { await drainUsageExport(5_000); } catch {}
  // Flush buffered error events before the pool/process goes away, same reason
  // as the audit flush above — don't drop the tail on a blue-green swap.
  try { await flushSentry(); } catch {}
  // Hand off leadership before closing the pool so a standby CP takes over the
  // singleton loops in ~one renew tick instead of waiting out the lease TTL.
  try { await releaseLeadership(); } catch {}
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
