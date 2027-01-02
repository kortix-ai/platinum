// Internal host-agent endpoints.
// The host agent uses these to register, heartbeat, and poll/complete commands.

import { vsockCaPath } from '../vsockCa';
import { Hono } from 'hono';
import { notifyCommand, notifySandbox } from '../sandboxEvents';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { db } from '../db/client';
import { pipelinedTransaction, refuseWhen, refusalDetail } from '../db/pipeline';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { CAN_PIN_TEMPLATE_HOST } from '../templateHostPin';
import { templateHotHours } from '../templateHot';
import { hosts, hosts as hostsTable, hostCapacityGivebacks, hostCommands, hostRecentReservations, sandboxes, snapshots, auditEvents, apiKeys, orgSuspensions, orgTombstones, orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../db/schema';
import { eq, and, or, sql, ne, isNull, inArray, notInArray, gt, lt, getTableColumns } from 'drizzle-orm';
import { hostLossKeptDiskSql } from '../hostLossMarks';
import { ulid } from 'ulid';
import { GUEST_RAM_SQL, releaseCapacity, releaseCapacitySql, scheduleCapacityFold } from '../scheduler';
import { HOT_PAUSE_KEPT_OPS, dropHotPauseHold, endHotPause, holdHotPauseCapacity, hotPauseFromResult, hotPausedUntilSql } from '../hotPause';
import { snapRefsFreshForCurrentStop } from '../migration';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { newestLifecycleCommand } from '../lifecycleLookup';
import { isKnownDatacenter, isPublicRegion } from '../regions';
import { claimedGuestIps, CLAIMED_IPS_VERSION } from '../claimedGuestIps';
import { redactError } from '../apps/redact';
import { NOT_SHOWN } from '../apps/log';
import { BUILD_MAX_ATTEMPTS, isBuildOp, isTerminalBuildFailure, isTenantBuildFault, isGuestIpConflict, hostRefusal, keepsFolder, NO_ROOM_HOST, buildLogsForCompletion, isBenignCommandFailure, isDeferredDeleteFailure, templateEvictDeferral, isSelfHealingCaptureRefusal, isDataDiskHeadroomDeferral, isVanishedJailResume, isTransientCasGcAbort, isVolOpOfEndedSandbox, isRequeuedMergeConflict, isOptionalMountAttach, VOL_OPS_ON_A_LIVE_MOUNT } from '../buildRetry';
import { BUILD_PRODUCING_OPS_SQL, ENDED_PAYLOAD_SQL } from '../buildOps';
import { buildToken, tokenOf } from '../buildToken';
import { desiredSnapshotNames, BUILDER_ORG_ID } from '../seedBaker';
import { orphanTemplateDirs, templateManifestsFor } from '../hostTemplateDirs';
import { sha256Hex, b32 } from '../crypto';
import type { AuthCtx } from '../auth';
import { cgroupIsolationCordon } from './cgroupIsolation';
import { CasTierTotalsBody, ingestHostCasTierTotals } from '../hostCasTierStats';
import { getAdminOrgId } from '../auth';
import { audit } from '../audit';
import { recordHostEvent } from '../hostEvents';
import { noteSnapshotRecorded } from '../snapshotRecorded';
import { recordExt4Features } from '../vol/ext4Features';
import { HOST_REPORTED_TRANSITIONS, effectiveHostState, stateOnHeartbeat, transitionHost } from '../hostState';
import {
  LAST_START_KEY, LAST_STOP_KEY, lastStartRecord, lastStopRecord, startRestoreFromResult, stopMemorySavedFromResult,
  type StartRestoreInfo,
} from '../startRestore';
import { clientIp, rateAllow } from '../rateLimit';
import { peerGroupsForHost, resetPeerGroupCache } from '../peerGroups';
import { RUNNER_KINDS } from '../runtimes';
import { brakeShed, spreadRetryAfterSeconds } from '../sheddingBrake';
import {
  advertTimeAcceptable, anchorsForHost, decodeSealingPubkey, sealingAdvertTuple,
  sealingKidFor, verifyAdvertSignature, advertSeqAcceptable, advertSeqPlausible,
  ADVERT_MAX_SEQ_AHEAD_MS, SEALING_SOAK_MS, sealingUsableAt,
} from '../orgSecrets/sealing';
import { captureMessage, captureException } from '../observability';
import { sealLeaseItems } from '../orgSecrets/seal';
import {
  hostLeaseGate, leaseAuditMetadata, planLease, epochFeed, LEASE_MAX_IDS, LEASE_MIN_IDS,
  SECRETS_EPOCH_FEED_MAX, leaseAcknowledgements,
  type BindingRow as LeaseBindingRow, type SandboxRow as LeaseSandboxRow,
  type SecretRow as LeaseSecretRow,
} from '../orgSecrets/lease';
import { KeyEvents, recordKeyEvents } from '../orgSecrets/keyFailover';
import { egressPayload } from './network';
import { armWork, markAnswered, waitsDisabled, wakeHost } from '../commandWake';
import { attachArchiveRefs } from '../archiveTarballReap';
import { attachEnvByRef } from '../hostCommandEnv';
import { pollTimingLine, pollTimingWorthLogging, type PollPhases } from '../hostPollTiming';
import { deleteSupersededTarball } from '../storageReclaim';
import { GPU_BOOT_OPS } from '../gpu';
import { hostServesGpuType } from '../gpuModels';
import { claimHostCommands, claimHostCommandsWithin, releaseLateClaim, pollClaimLimit, HOST_COMMAND_ACK_MAX } from '../hostCommandClaim';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { TcpBindingsBody, bindingsFromRows, directTcpRows } from '../directTcp';
import { touchActivity } from '../sandboxProxy';
import { bumpRequests } from '../requestMeter';
import { keyringConfigured, openSecret } from '../orgSecrets/crypto';
import { ingestL1ProbeResult, L2ProbeResultBody, nextL1Probe } from '../cacheNodeInsight';
import { regionalCacheConfigForHost } from '../cacheTopology';
import { cacheGrantPublicKeys } from '../cacheGrant';
import { VOL_GRANT_PURPOSE } from '../vol/gateway';
import { cfgBool, cfgNumber, K, execRoutePrimeAnyOrg, execRoutePrimeEnabled, completePipelinedEnabled, completePipelinedCloneEnabled, completePipelinedOrgs, snapshotWarmCaptureAnyOrg } from '../config';
import { templatePresenceSql } from '../hostTemplatePresence';
import { bootHintIsHot, takeBootHint } from '../bootOrgHint';
import { takeStopCommand } from '../stopCompletionHint';
import { completePipelinedStopEnabled, billingSinks } from '../config';
import type { ExecRoutePrime } from './sandboxes';
import { importOnce } from '../importOnce';
import { selectPeerReplicaTargets, type PeerReplicaCandidate } from '../peerReplicaPolicy';
import { guestKernelCompatible, normalizeGuestKernel } from '../guestKernel';
import { hostAppendDriveLog, hostReadDriveLog } from '../vol/driveLog';
import { hostBeginIntent, hostReleaseIntent, hostSubmitCommit, hostMountHead, hostMountWait, hostReportMount, hostCompleteMerge, hostExtendMerge, hostMetaFlushed, hostBlocksFlushed, hostReports, hostGetMeta, hostClaimChunks, hostChunksStored, onVolCommandComplete, mountLandedStatements, recordSyncedHead, carriedMountReports, applyCarriedMountReports, failVolCommandsOfDeadAgent, afterVolCommandsDiedWithAgent, VOL_SAVE_MAX } from '../vol/hostApi';
import { handLandedMount, markUnflushedOnDelete, recordSandboxGuestCaps, sandboxMountsEventProjection } from '../vol/mounts';
import { coldPayloadFromRestore, isRestoreColdFallbackFailure, RESTORE_FALLBACK_MARK, RESTORE_FALLBACK_META_KEY } from '../restoreColdFallback';
import { completePipelinedSnapshotEnabled, completeCrossProcessEnabled, capacityGivebackSetwiseEnabled } from '../config';
import { takeGatedDelete, withDeleteSlot } from '../deletePoolShare';
import { takeSnapshotCapture, type SnapshotCaptureHint } from '../snapshotCaptureHint';
import { hostReportFromStates } from '../sandboxState';
import { cacheBindingFor, guestIp } from '../runners/cacheBinding';
import { gitMirrorSource } from '../runners/caches';

/** hosts.poll_claim_deadline_ms (hostCommandClaim.ts claimHostCommandsWithin), 0 when unset or unreadable. */
function pollClaimDeadlineMs(): number {
  try { const v = cfgNumber(K.POLL_CLAIM_DEADLINE_MS); return Number.isFinite(v) && v > 0 ? v : 0; } catch { return 0; }
}
/** hosts.poll_claim_max (hostCommandClaim.ts pollClaimLimit), 0 when unset or unreadable: the host's own ?max, as before. */
function pollClaimMaxKnob(): number {
  try { const v = cfgNumber(K.POLL_CLAIM_MAX); return Number.isFinite(v) && v >= 1 ? v : 0; } catch { return 0; }
}
let lateClaims = 0, lateClaimLogAt = 0;
/** Hosts whose last first claim was late, and when: their next poll claims without a deadline. */
const lateAt = new Map<string, number>();
const LATE_REMEMBER_MS = 30_000;
/** The deadline of a poll's first claim for this host: none right after a late one, so a slow database never starves it. */
function firstClaimDeadlineMs(hostId: string): number {
  const at = lateAt.get(hostId);
  if (at !== undefined) {
    lateAt.delete(hostId);
    if (Date.now() - at < LATE_REMEMBER_MS) return 0;
  }
  return pollClaimDeadlineMs();
}
/** One line at most every 10 s, with the count since the last. */
function noteLateClaim(hostId: string): void {
  lateAt.set(hostId, Date.now());
  if (lateAt.size > 10_000) lateAt.clear();
  lateClaims++;
  const now = Date.now();
  if (now - lateClaimLogAt < 10_000) return;
  console.warn(`[poll] first claim for ${hostId} had no answer in ${pollClaimDeadlineMs()}ms: answered empty at once; what it `
    + `took is given back when it lands, and the host's next poll claims without a deadline (${lateClaims} late claim(s) since the last line)`);
  lateClaimLogAt = now; lateClaims = 0;
}

// Every sandboxes column but env_vars (~17 KB a row on prod, TOASTed). The
// command-completion path locks and reads one sandbox row per lifecycle
// completion across the fleet and never uses the environment.
const { envVars: _omitEnvVars, ...SANDBOX_NO_ENV } = getTableColumns(sandboxes);
// ./sandboxes, imported on first use (it imports this file) and once: every running report arms an exec route
// prime from it (flags.exec_route_prime, on in Prod), and an import() per report cost CPU (importOnce.ts).
const sandboxesModule = importOnce(() => import('./sandboxes'));
// The webhook emitter, imported once: every running report fires sandbox.state_updated from it.
const dbWakeModule = importOnce(() => import('../dbWake'));
const webhookEmitterModule = importOnce(() => import('../webhookEmitter'));
// flags.exec_route_prime: the running row's host address and region, for the
// transition UPDATE's RETURNING (api/sandboxes.ts ExecRoutePrime). The same
// columns vsockProxyURLFor and readHostRegion read, at the same commit.
// The outer row is named in full: drizzle writes a column interpolated into an
// UPDATE's RETURNING without its table, and inside `FROM hosts h` a bare
// "region" would be the host's.
const EXEC_ROUTE_OF_SANDBOX = sql<ExecRoutePrime['route']>`(SELECT json_build_object(
  'public_ip', h.public_ip, 'internal_ip', h.internal_ip, 'region', h.region, 'proxy_via', h.proxy_via,
  'host_alive', h.last_heartbeat > now() - interval '60 seconds',
  'host_region', COALESCE(h.region, "sandboxes"."region")) FROM "hosts" h WHERE h.id = "sandboxes"."host_id")`;
type LockedSandboxRow = Omit<typeof sandboxes.$inferSelect, 'envVars'>;
// hosts.capacity_giveback_setwise: each counter of a host and its column in host_capacity_givebacks.
const GIVEBACK_COLUMN: Record<string, string> = { cpu_allocated: 'cpu', ram_allocated_mb: 'ram_mb', disk_allocated_gb: 'disk_gb', gpu_allocated: 'gpus' };
// What the one-trip completion reads of the sandbox row it locks (completeRunningInOneTrip): its org (the
// audit row, the exec prime), its runtime (a cell resets the peer cache), and its relocation origin and stop
// epoch. The lock is the same with 4 columns as with 77, and the other 73 were built into the statement,
// sent back and parsed on every create's completion (2026-12-16, a local 100-create burst: the widest
// statement drizzle built per create, ~5% of the control plane's main-thread CPU per create).
export const ONE_TRIP_LOCKED_COLUMNS = {
  orgId: sandboxes.orgId,
  runtime: sandboxes.runtime,
  relocationOriginHostId: sandboxes.relocationOriginHostId,
  snapCaptureToken: sandboxes.snapCaptureToken,
};
type OneTripLockedRow = Pick<LockedSandboxRow, keyof typeof ONE_TRIP_LOCKED_COLUMNS>;
/** The one-trip completion's row lock (completeRunningInOneTrip): the sandbox's row, FOR UPDATE, the columns it reads. */
export function oneTripSandboxLock(tx: any, sbxId: string) {
  return tx.select(ONE_TRIP_LOCKED_COLUMNS).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1).for('update');
}

// Ceiling on how long the CP will hold a command poll open. It must stay under the common
// 30 s proxy/idle timeouts in front of us (Caddy, the host agent's own client) so a wait
// always ends in a normal empty response rather than a timeout the agent has to treat as
// an error. It is ALSO the worst-case delivery delay when a wakeup is missed — a command
// enqueued by the other blue-green colour during a swap (or by a different CP process)
// wakes only its OWN in-process long-poll waiters (commandWake.wakeLocal), so a host
// holding THIS poll elsewhere finds the row only when the poll returns.
//
// Lowered 25 s -> 8 s on 2026-10-14. That missed-wake path was the dominant sandbox.create
// PICKUP tail: prod create queue-wait p90 ~17 s / max ~22 s (≈ this window) while boot was
// 2-4 s and sandbox.start — which goes to the box's own, usually-waiting host — was ~0.
// 8 s bounds a miss to 8 s. The cost is a few more empty re-polls (~0.6/s fleet-wide,
// negligible, and the lower(id) index removed the poll claim's heavy DB cost); the host's
// idleBackoff treats an 8 s return as "the CP waited minus a hair" (threshold pollWaitMs/2
// = 10 s) and adds only a harmless 25 ms sleep. The real fix — make the wake reach the
// right waiter (cross-process / place onto an idle-waiting host) — is a follow-up; this
// bounds the user-visible damage now without a host roll.
const MAX_POLL_WAIT_MS = 8_000;

/**
 * A GPU host's devices and the state of each (host-agent gpu.go), in its registration's metadata and every heartbeat.
 * Each as PCI writes it (0000:01:00.0, 10de:2330); a list with anything else is no list, and never fails the call.
 */
const HostGpusZ = z.array(z.object({
    bdf: z.string().regex(/^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i), model: z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{4}$/i),
    state: z.enum(['free', 'assigned', 'resetting', 'quarantined']),
    why: z.string().transform((v) => sanitizeGuestText(v, 500)).optional(),
  })).max(64);

const RegisterBody = z.object({
  id: z.string().optional(),
  region: z.string(),
  zone: z.string(),
  publicIp: z.string(),
  internalIp: z.string().optional(),
  cpuTotal: z.number().int(),
  ramTotalMb: z.number().int(),
  diskTotalGb: z.number().int(),
  agentVersion: z.string().max(128),
  // Fresh for every host-agent process. This is a restart-generation proof,
  // not a scheduling capability: it lets a controlled host roll distinguish a
  // real re-register from an ordinary heartbeat on an already-current SHA.
  agentInstanceId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  gpuTotal: z.number().int().default(0),
  // Snapshot-compatibility family — host-agent-computed string that
  // hashes (cpu_vendor, microarch, region) into a stable group. See
  // hosts/host-agent/internal/family/. CP refuses cross-family
  // migrations up front so we never start a fetch_snap to a target
  // whose CPUID can't satisfy CH's bitwise-subset check. Empty for
  // host-agents older than this column — those keep no-cross-host-
  // migration legacy behaviour.
  family: z.string().max(64).optional(),
  // The guest kernel this host boots VMs with (its staged _kernel/vmlinux), e.g.
  // "6.8.0-100-generic". Placement only puts a template on a host with the guest
  // kernel it was built with (guestKernel.ts). A malformed value is dropped, not
  // a rejected register: it can only make this host "unknown", never block it.
  guestKernel: z.string().max(256).optional().catch(undefined),
  // Org-secret DELIVERY wire version this agent implements and has running.
  // Absent = an agent that predates the datapath ⇒ 0 ⇒ no credential-carrying
  // sandbox is ever placed here. A register always writes it (0 included), so a
  // ROLLED-BACK agent drops its capability the moment it restarts rather than
  // waiting for the first heartbeat. See hosts.secret_policy_v in db/schema.ts.
  secretsV: z.number().int().min(0).max(1_000_000).optional(),
  // CAS quarantine READER wire version. Absent = an agent whose materializer
  // does not look in chunks-trash/ ⇒ 0 ⇒ the S3 chunk sweep holds off. Written
  // on every register (0 included) so a rolled-back agent loses the capability
  // on restart. See hosts.cas_trash_v in db/schema.ts.
  casTrashV: z.number().int().min(0).max(1_000_000).optional(),
  unarchiveRefsV: z.number().int().min(0).max(1_000_000).optional(),
  // Provider provenance — host-agent sets these from its env when booted
  // via the unified host-install.sh. Empty for manually-deployed hosts.
  provider:           z.string().optional(),
  providerInstanceId: z.string().optional(),
  providerRegion:     z.string().optional(),
  providerId:         z.string().optional(),
  // Lifecycle phase. install.sh fires `installing` BEFORE running the
  // bootstrap stages — the host appears in the dashboard immediately
  // so the operator can see "yes, my command is being executed". Doesn't
  // consume the bootstrap token or mint a host api key (those happen
  // when host-agent later POSTs without `phase` after reboot). install.sh
  // can post `installing` repeatedly with the same token to update
  // metadata.installStage as it progresses through stages 1..10.
  // Omit for the normal host-agent register (back-compat, default flow).
  phase: z.enum(['installing']).optional(),
  // Free-form progress hint when phase='installing' — install.sh posts
  // "1/10 apt", "4/10 grub", etc. Surfaced in the dashboard so operators
  // see what step the install is on rather than just "installing for 4 min".
  installStage: z.string().max(120).optional(),
});

// ── Org-secrets bodies (design v2 §2) ──────────────────────────────────────

// `seq` and `notBefore` are not metadata: both are INSIDE the signed tuple, and
// they are the only thing standing between a captured advertisement and a
// forever-valid authorization. See orgSecrets/sealing.ts.
const SealingKeyBody = z.object({
  /** base64 of exactly 32 X25519 bytes. Canonicality + small-order are checked in the handler. */
  pub:       z.string().min(1).max(128),
  /** base64 signature over sealingAdvertTuple(), made with the host's vsock TLS key. */
  sig:       z.string().min(1).max(2048),
  /** Strictly increasing per host. Bounded to a safe integer so bigint math stays exact. */
  seq:       z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /** Unix SECONDS. Must land within ±5 min of CP time. */
  notBefore: z.number().int(),
});

const LeaseBody = z.object({
  sandboxIds: z.array(z.string().min(1).max(128)).min(LEASE_MIN_IDS).max(LEASE_MAX_IDS),
  /**
   * The epoch the host believes it already holds per sandbox. Purely a
   * bandwidth optimisation — it is consulted only AFTER the full authz chain
   * has passed for that sandbox, so asserting an epoch can never be a way to
   * skip a check.
   */
  have: z.record(z.string(), z.number().int().nonnegative())
    // Bounded for the same reason sandboxIds is: an unbounded map is free CP
    // memory and free JSON parsing for an authenticated machine credential.
    .refine((h) => Object.keys(h).length <= LEASE_MAX_IDS, { message: `have may name at most ${LEASE_MAX_IDS} sandboxes` })
    .optional(),
  /** What happened to keys with fallbacks since the last request (orgSecrets/keyFailover.ts). */
  keyEvents: KeyEvents,
});

/**
 * Batch bound on the restart-recovery policy fetch.
 *
 * Matches `egressPolicyBatchMax` in hosts/host-agent/cmd/host-agent/egress.go —
 * the host pages at exactly this size, so a smaller value here turns every
 * recovery batch on a busy host into a 400 and leaves it permanently
 * unhydrated. Larger than the lease batch on purpose: this answer carries no
 * credential and does no asymmetric crypto, and a host coming back from a
 * reboot wants its whole VM set re-armed in as few round trips as possible.
 */
const EGRESS_POLICY_MAX_IDS = 256;

const EgressPoliciesBody = z.object({
  sandboxIds: z.array(z.string().min(1).max(128)).min(1).max(EGRESS_POLICY_MAX_IDS),
});

/** Incident dials, read PER CALL so an operator never has to restart the CP to retune one. */
function envInt(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}
function envFloat(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// ── A dropped lease binding is an OUTAGE, and must sound like one ──────────
//
// planLease drops a binding whose value will not open, deliberately: a broken
// ciphertext must not fail the sandbox and must never surface a reason to a
// host. The problem was the CP-side volume. A `console.warn` was the entire
// signal for a state in which the host receives a SHORT armed set while the
// egress transform rule still carries the binding's placeholder — so every
// credentialed request from that sandbox 503s, on every host, until someone
// notices. The two ways to get there are both one operator action away:
//
//   * a key rotation that set a new PT_SECRETS_ACTIVE_KID and REMOVED the old
//     key (no rewrap walker exists — see rewrapSecret), so every row still on
//     the old kid stops opening at once, fleet-wide;
//   * a hand-edited org_secrets row whose allow/headers/on_echo no longer match
//     the AAD, which is the tamper case the AAD exists to catch.
//
// So: error level, an error-tracker event, and the KID in the message — that is
// the field that tells the two apart. Never the value, never the placeholder.
//
// Throttled per (secret, gen, kid) because the host polls this route every 15s
// and an unthrottled emergency is indistinguishable from noise by lunchtime.
// First occurrence is always immediate; the throttle only suppresses repeats.
const DROP_REPORT_INTERVAL_MS = 60_000;
const droppedBindingLastReport = new Map<string, number>();

function reportDroppedBinding(hostId: string, secretId: string, gen: number, kid: string | null, detail: string): void {
  const key = `${secretId}:${gen}:${kid ?? '-'}`;
  const now = Date.now();
  const last = droppedBindingLastReport.get(key);
  if (last !== undefined && now - last < DROP_REPORT_INTERVAL_MS) return;
  droppedBindingLastReport.set(key, now);
  // Bounded: one entry per (secret, gen, kid) actually failing. If that set is
  // ever big enough to matter, the fleet has a much louder problem than a map.
  if (droppedBindingLastReport.size > 4096) droppedBindingLastReport.clear();
  const kidPart = kid ? `kid ${kid}` : 'no envelope';
  console.error(
    `[secrets] CRITICAL: lease DROPPED a binding — secret ${secretId} gen ${gen} (${kidPart}) will not open, so ` +
    `host ${hostId} receives a short armed set while the egress transform still carries the placeholder: ` +
    `every credentialed request from every sandbox bound to this secret fails closed. ${detail}`,
  );
  captureMessage('org-secret lease dropped a binding: the stored value will not open', 'error', {
    alertKey: `secrets.lease_binding_dropped:${secretId}`,
    hostId, secretId, gen, kid: kid ?? null, detail,
  });
}

const HeartbeatCounter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

// A GUEST-controlled telemetry string, bounded and scrubbed at ingest.
//
// The in-VM runtime is root in its own VM and chooses `runtimeReason` freely;
// the host-agent forwards it here verbatim. Before it is stored in sandbox
// metadata or printed in any CP/host log line, strip the characters a value
// could use to forge log lines or smuggle terminal escapes — newlines, CR,
// NUL, the rest of C0, DEL and C1 — collapse whitespace runs, and cap the
// length. Defense in depth: React auto-escapes the dashboard render, but the
// raw string also reaches journald, the CLI, and alert predicates, which do
// not. zodGuestText TRUNCATES rather than rejects: a guest must never be able
// to 400 its host's heartbeat (sandboxAgentReady is not a salvageable
// telemetry key, so a rejected field would age the whole host to `lost` — the
// exact failure mode HEARTBEAT_TELEMETRY_KEYS exists to prevent). The cap is
// generous enough to keep a real reason code (e.g. "initial_opencode_session_
// failed") fully intact.
export function sanitizeGuestText(value: string, maxLen = 200): string {
  const scrubbed = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')   // C0 (incl. CR/LF/TAB/ESC), DEL, C1 → space
    .replace(/\s+/g, ' ')                            // collapse runs so a scrub leaves no gaps
    .trim();
  return scrubbed.length > maxLen ? scrubbed.slice(0, maxLen) : scrubbed;
}
const zodGuestText = (maxLen = 200) => z.string().transform((s) => sanitizeGuestText(s, maxLen));

const HeartbeatBody = z.object({
  // Repeated on each beat so a post-register rollback cannot retain a stale
  // generation. The registration timestamp remains CP-owned and is changed
  // only by /register, which is the acceptance restart fence.
  agentInstanceId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional(),
  cpuAllocated: z.number().int().optional(),
  ramAllocatedMb: z.number().int().optional(),
  diskAllocatedGb: z.number().int().optional(),
  // Host-agent reports the sandbox IDs it currently has CH processes for.
  // The control plane replies with the subset that should be killed off
  // (DB says the row is deleted or moved to another host). Belt-and-braces
  // for the orphan-CH leak that drives the host OOM cycle when a sandbox
  // delete races a host-agent restart.
  ownedSandboxes: z.array(z.string()).optional(),
  // Host-agent enumerates jaildirs on disk that are NOT in its in-memory
  // vms[] map (i.e. nothing is using them right now). The CP replies with
  // the subset that's safe to hard-delete: any sandbox whose DB row is gone
  // OR is state=deleted/failed-start older than 30 min. Without this, stale
  // jaildirs accumulated forever (3915 dirs / ~500 GiB on h2 at writing).
  diskJailDirs: z.array(z.string()).optional(),
  // Scratch disks this host holds (<data root>/scratch/<sandbox id>.img),
  // running or not, with st_blocks*512 (what the sparse file really holds):
  // billed by that, and reconciled against sandbox_scratch_disks (scratchDisk.ts).
  // Absent from an agent older than scratch disks; [] is a positive "none here".
  scratchDisks: z.array(z.object({
    sandboxId:      z.string().max(128),
    allocatedBytes: z.number().int().nonnegative(),
    sizeBytes:      z.number().int().nonnegative(),
  })).max(5000).optional(),
  // Actual host CPU% over the last heartbeat interval (host-agent reads
  // /proc/stat deltas). This is the only signal that distinguishes "sold
  // a lot of tickets" (cpu_allocated) from "passengers actually flying".
  // The scheduler uses it to refuse new placements when the host is
  // genuinely saturated, regardless of overcommit math.
  cpuUsedPct: z.number().min(0).max(100).optional(),
  // Observed data-disk capacity in GiB; absent means the agent could not
  // measure them.
  dataDiskFreeGb: z.number().int().min(0).max(4_000_000).optional(),
  dataDiskTotalGb: z.number().int().min(0).max(4_000_000).optional(),
  // Steal slice of cpu_used_pct, reported separately so the dashboard can
  // show "99% on this host, BUT 93 of those points are hypervisor steal
  // (noisy neighbour)" rather than letting an operator misread it as
  // "our processes are saturating the box". Scheduler still uses
  // cpuUsedPct (which includes steal) for its refuse-gate — when steal
  // is high our processes are stuck waiting anyway.
  cpuStealPct: z.number().min(0).max(100).optional(),
  loadAvg1:   z.number().min(0).optional(),
  // /proc/pressure/io "some avg10": the share of the last 10s in which at
  // least one task was stalled on I/O. The signal that was MISSING on
  // 2026-08-13, when ams-1 was cordoned as "can't boot guests" while booting
  // guests in 897 ms — it could not finish reflink clones, and the two numbers
  // the CP had both said healthy (cpu_used_pct 7.4%, load1 75.88 against a
  // 1.5 × 240-thread refuse). Optional forever: a host-agent that predates it
  // sends nothing, and absent must read as UNKNOWN, never as 0.
  ioPressurePct: z.number().min(0).max(100).optional(),
  // Host MEMORY pressure, (1 - MemAvailable/MemTotal) × 100. The counterpart to
  // cpuUsedPct, and the input to hostHealthGate's measured RAM refuse — the
  // backstop RAM lacked while CPU and disk both had one.
  //
  // MemAvailable, never MemFree/"used": measured on prod ams-1 2026-08-13, 203
  // GiB of its 377 GiB sat in reclaimable page cache, so the MemFree form reads
  // 66.1% on a host that is really at 15.9%. Counting cache as used would make
  // an idle host look nearly full — the same trap the retired per-sandbox
  // `mem_used_mb` fell into (cgroup memory.current, cache included).
  //
  // Optional, and absent from every host until the agent rolls; the gate
  // COALESCEs the missing key to 0 so an un-rolled fleet places as it does today.
  memUsedPct: z.number().min(0).max(100).optional(),
  // pt-vms.slice non-reclaimable memory (anon + shmem) as a % of its MemoryHigh. Can pass 100:
  // the slice is then above MemoryHigh and its tenants are being throttled. The agent clamps to
  // 1000 because a value outside this bound rejects the WHOLE beat.
  vmSliceMemPct: z.number().min(0).max(1000).optional(),
  // Per-host template materialization snapshot. Sent every ~30s alongside
  // diskJailDirs (same cadence — both are bounded-cost dir walks). Stashed
  // into hosts.metadata so the admin dashboard's topology view can render
  // "which hosts have which templates' rootfs files locally" without us
  // having to add a new table. Schema:
  //   { templates: [{name, hasRootfs, sizeBytes}],
  //     casChunksCount, casChunksBytes, kernelPresent }
  templatePresence: z.object({
    templates: z.array(z.object({
      name: z.string(),
      hasRootfs: z.boolean(),
      sizeBytes: z.number().int().nonnegative(),
    })),
    casChunksCount: z.number().int().nonnegative(),
    casChunksBytes: z.number().int().nonnegative(),
    kernelPresent:  z.boolean(),
  }).optional(),
  // Set of template_ids the host-agent's chunk-warmer has finished
  // pre-fetching since its last process start. The CP uses this to know
  // which chunked templates DON'T need to appear in the response's
  // `warm` list — closes the loop. After a host-agent restart this set
  // resets to empty and the warmer re-verifies (no S3 fetches, just
  // os.Stat per chunk), so the CP will briefly re-send a warm list it
  // doesn't need to. Safe + self-clearing.
  warmedTemplates: z.array(z.string()).optional(),
  // Snapshot-template inventory: which warm-pool snapshots this host has
  // built locally (meta.json present in /var/platinum/data/snapshot-templates/
  // <name>/). The CP's warmPool.provisionPoolVM uses this to avoid
  // enqueueing restore_clone on a host that doesn't have the snapshot yet,
  // which used to surface as "snapshot-template warm-base-256 missing meta"
  // failed-starts. Cheap (stat + readdir), sent every 30 s.
  snapshotTemplates: z.array(z.object({
    name: z.string(),
    // Baked with the guest page cache kept (template.snapshot keepPageCache).
    // seedBaker.ts pageCacheRebakeStep re-bakes a browser snapshot without it.
    pageCacheKept: z.boolean().optional(),
    // Captured from a guest booted with spec_rstack_overflow=microcode (host-agent guest_srso.go,
    // hostCommandPolicy.ts withGuestSrso); every restore of it inherits that SRSO mode.
    guestSrso: z.string().max(32).optional(),
  })).optional(),
  // Per-host storage breakdown for the dashboard's macOS-style storage
  // panel. Categories list is fixed by the host-agent (templates /
  // cas-chunks / vms / snapshots / volumes / builds / logs) so colour
  // assignment on the UI side is stable.
  diskUsage: z.object({
    dataRoot:      z.string(),
    fsTotalBytes:  z.number().int().nonnegative(),
    fsAvailBytes:  z.number().int().nonnegative(),
    categories:    z.array(z.object({
      name:  z.string(),
      bytes: z.number().int().nonnegative(),
      count: z.number().int().nonnegative(),
    })),
  }).optional(),
  // Source version the host was installed with (e.g. "git:abc123def456"
  // or "v0.2.0"). install.sh writes this to /etc/platinum/install-version
  // from the VERSION file shipped inside install/source.tar.gz. host-agent
  // reads it on first heartbeat. Surfaced in the topology view so we can
  // see fleet-wide drift.
  installedVersion: z.string().max(128).optional(),
  // Per-sandbox in-VM rootfs % from the guest's statfs("/"). Polled by
  // host-agent over vsock every ~30 s (PT_VM_DISK_TICKS). Without this the
  // CP is blind to "guest disk full" — every in-VM service (opencode SQLite,
  // kortix-master, log writers) starts ENOSPC-failing but the sandbox row
  // still shows state='running' green. The reconciler emits vm_disk_pressure
  // when usedPct crosses configurable thresholds, and (at critical) fires
  // the in-VM free_temp_space self-heal RPC.
  sandboxDiskStats: z.array(z.object({
    sandboxId:  z.string(),
    totalBytes: z.number().int().nonnegative(),
    availBytes: z.number().int().nonnegative(),
    usedPct:    z.number().int().min(0).max(100),
  })).optional(),
  // Per-sandbox host-side resource usage from the VM's cgroup (cgroup v2).
  // cpuUsageUsec is the cumulative CPU-µs the VM burned on the host; the CP
  // turns it into a live cpu% by delta vs the previously-stored sample.
  // memCurrentBytes is the VM's resident memory. Cheap local file reads on
  // the host — no guest RPC. Same 30s cadence as sandboxDiskStats.
  sandboxResStats: z.array(z.object({
    sandboxId:       z.string(),
    cpuUsageUsec:    z.number().int().nonnegative(),
    memCurrentBytes: z.number().int().nonnegative(),
    // memory.max for the same scope. Optional so a host-agent older than the
    // field keeps validating (it simply doesn't send it, and the CP omits the
    // derived `mem_limit_mb` for that sandbox rather than inventing one).
    memLimitBytes:   z.number().int().nonnegative().optional(),
    // What the VM can be resized to live (host-agent live_resize.go
    // liveResizeRange). Optional: older agents do not send it.
    liveResize: z.object({
      maxCpu:   z.number().int().positive(),
      minRamMb: z.number().int().positive(),
      maxRamMb: z.number().int().positive(),
    }).optional(),
  })).optional(),
  // Per-sandbox in-VM agent liveness, derived from the same 30s vsock disk RPC
  // (success == agent answered). Persisted to metadata.agent.{ready,at} so the
  // API can expose agent_ready and a guest with a wedged/dead agent stops
  // showing as a plain green 'running'. Advisory only — fail-open, never flips
  // state (the reconciler still owns the sustained-dead → failed-start call).
  //
  // ready (agent liveness) is DISTINCT from runtimeReady (the in-VM runtime's
  // own readiness). The agent's HTTP surface can stay up and answer probes while
  // the Kortix opencode runtime inside the VM has failed to initialize and can
  // never become ready — the exact blind spot that let a dead runtime masquerade
  // as agent_ready:true (Kortix incident: /kortix/health answered
  // {"reason":"initial_opencode_session_failed"} while the CP showed a healthy
  // running box). The in-VM agent now attaches the runtime's true readiness to
  // its ping reply; the host forwards it here so the CP can surface "running but
  // runtime NOT ready" WITH the reason. Tri-state on runtimeReady: absent =
  // UNKNOWN (no runtime health endpoint on this image — a plain non-Kortix
  // template; do NOT treat as not-ready), true/false = the runtime's verdict.
  // runtimeReason (e.g. "initial_opencode_session_failed") is only meaningful
  // when runtimeReady === false. All advisory — never flips state.
  sandboxAgentReady: z.array(z.object({
    sandboxId:     z.string(),
    ready:         z.boolean(),
    runtimeReady:  z.boolean().optional(),
    // Guest-controlled: scrubbed of control chars + capped at ingest (not
    // rejected — see zodGuestText) before it lands in sandbox metadata/logs.
    runtimeReason: zodGuestText(200).optional(),
  })).optional(),
  // True when the host-agent has BOTH s3Client and casMat initialized
  // (PT_S3_* env vars populated at startup). Stamped into hosts.metadata
  // so the migration path can decide whether to enqueue sandbox.fetch_snap
  // (S3 CAS pull on target) vs. fall back to sandbox.transfer (rsync from
  // source). False = legacy host or S3 unconfigured → rsync only.
  s3Configured: z.boolean().optional(),
  // Aggregate regional-cache client counters. These are intentionally
  // bounded numbers only: no endpoint, grant, object key, tenant, or hash is
  // accepted into host metadata.
  // The host's last peer-group reconciliation (l2iso): bounded counters and a
  // timestamp, so "why can't cell B reach cell A" is answerable from here.
  peering: z.object({
    groupsWanted: HeartbeatCounter, groupsResolved: HeartbeatCounter, membersSkipped: HeartbeatCounter,
    pairsAdded: HeartbeatCounter, pairsDeleted: HeartbeatCounter, ipsAdded: HeartbeatCounter, ipsDeleted: HeartbeatCounter,
    failures: HeartbeatCounter, at: z.string().max(40).optional(),
    lastError: z.string().max(300).optional(),   // the first nft failure, bounded on the host
    // Monotonic since the agent started. The fields above are the LAST cycle's,
    // zeros on a quiet beat — a grant and a withdrawal between two beats read
    // as nothing on dev (2026-09-05). Optional: an older agent sends none.
    totals: z.object({
      reconciles: HeartbeatCounter, pairsAdded: HeartbeatCounter, pairsDeleted: HeartbeatCounter,
      ipsAdded: HeartbeatCounter, ipsDeleted: HeartbeatCounter, failures: HeartbeatCounter,
    }).optional(),
  }).optional(),
  regionalCache: z.object({
    hits:          HeartbeatCounter,
    misses:        HeartbeatCounter,
    errors:        HeartbeatCounter,
    circuitSkips:  HeartbeatCounter,
    bytesRead:     HeartbeatCounter,
    fillsQueued:   HeartbeatCounter,
    fillsCoalesced: HeartbeatCounter,
    fillsStored:   HeartbeatCounter,
    fillsDropped:  HeartbeatCounter,
    fillErrors:    HeartbeatCounter,
    // Fills that were never offered because the endpoint's write window was
    // open, as opposed to fillErrors' attempted-and-failed. OPTIONAL, unlike
    // its twelve siblings: a required field here would 400 every heartbeat
    // from a host that has not been rolled yet, and a host whose heartbeats
    // 400 is a host on its way to `lost`.
    fillsSuppressed: HeartbeatCounter.optional(),
    corruptions:   HeartbeatCounter,
    slowResponses: HeartbeatCounter,
  }).optional(),
  // Per-VM cgroup isolation state, reported by the host-agent on the 30s
  // branch of its heartbeat. TRI-STATE, same discipline as runtimeReady
  // above: ABSENT = UNKNOWN (an older agent that predates this field), NOT
  // degraded. Anything that renders falsy-as-degraded would light the whole
  // fleet red during a roll.
  //   vmSlice=false  → CH runs with no MemoryMax/CPUQuota and inherits
  //                    system.slice/platinum-host-agent.service.
  //   everDegraded / uncappedVMs are sticky: scopes are assigned at spawn and
  //   never re-parented, so VMs launched in a degraded window stay uncapped.
  cgroupIsolation: z.object({
    vmSlice:      z.boolean(),
    buildSlice:   z.boolean(),
    reason:       z.string().max(200),
    everDegraded: z.boolean().optional(),
    uncappedVMs:  z.number().int().nonnegative().optional(),
  }).optional(),
  // How many entries the host sees in /dev. OPTIONAL: an un-rolled agent sends
  // nothing, and absent MUST read as unknown — never as decayed. See the
  // DEV_ENTRIES_FLOOR check below for the incident behind it.
  devEntries: z.number().int().nonnegative().optional(),
  // In-place upgrade path for `family` — host-agent stamps every
  // heartbeat so a host that registered before the column existed
  // populates hosts.family on its next tick without operator action.
  // The /register write is authoritative on bootstrap; heartbeat
  // only writes when the column is currently empty so an operator
  // override (manual UPDATE for testing) isn't clobbered.
  family: z.string().max(64).optional(),
  // See RegisterBody.guestKernel. On every beat, so a host that re-stages its
  // guest kernel stops being offered templates built for the old one within a beat.
  guestKernel: z.string().max(256).optional().catch(undefined),
  // Raw CPU model string ("…E5-2620 v3 @ 2.40GHz"). Stamped into
  // hosts.metadata.cpuModel and used by the migration gate as the
  // compatibility key — it pins vendor + microarch + TSC clock, all of which
  // CH's --restore requires to match (family/microarch alone is too coarse:
  // same-microarch SKUs with different clocks die at resume on SetTscKhz).
  cpuModel: z.string().max(128).optional(),
  // The CPUID registers cloud-hypervisor compares at restore, as this host's
  // KVM offers them, and the kernel that decides that (cpuFeatures.ts). Stamped
  // into hosts.metadata; a memory resume is held to hosts that cover its source.
  // Lenient: a malformed value is dropped, never fails the beat.
  cpuFeatures: z.record(z.string().max(32), z.number().int().min(0).max(0xffff_ffff))
    .refine((v) => Object.keys(v).length <= 64).optional().catch(undefined),
  kernelRelease: z.string().max(128).optional().catch(undefined),
  // Org-secret DELIVERY wire version this agent implements AND has running.
  // The agent reports 0 until hydrateSecretLeases has cleared boot hardening
  // and loaded a sealing identity, because until then it cannot arm anything.
  //
  // Sent on EVERY beat, not once at register, and that is deliberate: the
  // capability has to be able to go back DOWN. A host rolled back to a binary
  // without the datapath re-registers with no `secretsV` at all, and a value
  // latched at registration would keep the fleet placing credentials on it. The
  // heartbeat is the only signal that is always fresh, so it is the one that
  // owns the field — absent here means 0, and 0 is written.
  //
  // ABSENT is 0 and not UNKNOWN. Every other tri-state field in this body reads
  // absent as "an older agent, do not hold it against them"; this one is a
  // security control, and "an older agent" is precisely the host that would
  // write a literal pt_secret_… placeholder onto a tenant's outbound request.
  secretsV: z.number().int().min(0).max(1_000_000).optional(),
  // CAS quarantine READER wire version — whether this agent's materializer
  // falls back to chunks-trash/ for a chunk that is missing from chunks/.
  //
  // Same shape and same reason as secretsV: sent on every beat, absent ⇒ 0, so
  // a rollback to an agent without the fallback is visible within one beat. The
  // S3 chunk sweep will not move a byte into the quarantine while any host
  // reports less than the current version.
  casTrashV: z.number().int().min(0).max(1_000_000).optional(),
  unarchiveRefsV: z.number().int().min(0).max(1_000_000).optional(),
  // Volumes v1: data-plane capability, object-store fingerprint and L1 cache
  // use. Sent on every beat; an absent volV is 0 (hosts.vol_v in db/schema.ts).
  volV: z.number().int().min(0).max(1_000_000).optional(),
  // Lenient on purpose: a malformed value must never fail the whole beat (a
  // host that cannot beat is declared lost). It is only ever compared for equality.
  // host-agent sends null when volume S3 is unset (vol_daemon.go), so null must parse.
  volConfigFingerprint: z.string().max(128).nullish(),
  // volume.prewarm (vol/prewarm.ts): 1 once the host runs it. Sent on every
  // beat with volV; an agent that stops sending it stops being sent prewarms.
  volPrewarmV: z.number().int().min(0).max(1_000_000).optional(),
  // Volume format 2 (vol/chunks.ts): 1 once the host reads chunked blocks
  // (recipes and packs), 2 once it also writes them. Sent on every beat with
  // volV; an agent that stops sending it stops getting format 2 volumes.
  volChunkV: z.number().int().min(0).max(1_000_000).optional(),
  // Shared volumes: the host runs the shared-volume client (vol/sharedfs.ts).
  sharedfsV: z.number().int().min(0).max(1_000_000).optional(),
  // Shared-volume client health (host-agent sharedfs_health.go), read by
  // alert-cron (sharedfsHealth.ts): restarts in the last hour, volumes not
  // mounted for over a minute, acknowledged ops lost in the last 24 h,
  // metad reachable from this host.
  sharedfsHealth: z.object({
    restarts: z.number().int().min(0).max(1_000_000),
    unmounted: z.number().int().min(0).max(1_000_000),
    serving: z.number().int().min(0).max(1_000_000).optional(),
    lost: z.number().int().min(0).max(1_000_000_000),
    metadUp: z.boolean(),
    at: z.number().int().min(0),
  }).optional(),
  // volume.gateway.convert (vol/convert.ts): 1 once the host runs the format 1
  // to 2 converter. Heartbeat-owned like volPrewarmV.
  volConvertV: z.number().int().min(0).max(1_000_000).optional(),
  // volume.gateway.redact (vol/redact.ts): 1 once the host computes and
  // scrubs a redaction's units (host-agent volgw/redact.go). 0 or absent: no.
  volRedactV: z.number().int().min(0).max(1_000_000).optional(),
  // Recipes above 4096 spans (vol/denseRecipes.ts): 1 once the host reads them.
  // Heartbeat-owned: the control plane lets mounts write them only while every host has it.
  volRecipeSpansV: z.number().int().min(0).max(1_000_000).optional(),
  volL1Bytes: z.number().min(0).optional(),
  // The L1 cache's limit and the bytes in read/write overlays; placement
  // counts both as committed disk (scheduler.ts diskOverProvisionGate).
  volL1MaxBytes: z.number().min(0).optional(),
  volOverlayBytes: z.number().min(0).optional(),
  // The host's own list of mount generations holding data not yet on their
  // volume. Kept for operators and the unflushed gauge; the mount rows stay
  // driven by mount reports. Unknown, never validated: a malformed entry
  // must not fail the beat (volUnflushedList drops it), and neither may a
  // null list: a 400 here stops the whole heartbeat and ages the host out.
  volUnflushed: z.array(z.unknown()).max(10_000).nullable().optional(),
  // Every writable mount's dirty bytes, and the single-writer mounts' unsaved
  // age (ptxp-v2 P1 work RPO); vol/hostApi.ts hostVolSave. volSaveAll: the
  // list holds every mount of the host, so an absent one has nothing unsaved.
  volSave: z.array(z.unknown()).max(VOL_SAVE_MAX).nullable().optional(),
  volSaveAll: z.boolean().optional(),
  snapRepushV: z.number().int().min(0).max(1000).optional(),
  // The agent reaps the VM its beat reported and no later one, and syncs a GPU guest first
  // (host-agent staleReapWireVersion). Sent on every beat; absent = an older agent. Read off the beat, not stored.
  staleReapV: z.number().int().min(0).max(1000).optional(),
  // The agent honours sandbox.stop keepForkMemory (host stop_discard_memory.go). Sent on every
  // beat, so absent = an older agent; verify/giga browsers.pause_keeps_tabs reads it.
  forkKeepMemoryV: z.number().int().min(0).max(1000).optional(),
  // sandbox.delete keeps durable snapshots (snapshotsDurable.ts); absent = an older agent.
  durableSnapshotsV: z.number().int().min(0).max(1000).optional(),
  // Whether the host's cloud-hypervisor skips snapshot holes on prefault
  // (infra/ch/patches/0004). False = resumed VMs end fully resident there.
  chPrefaultHoleAware: z.boolean().optional(),
  // 1 once the host honours template.snapshot keepPageCache and reports which
  // snapshots kept the cache (snapshotTemplates[].pageCacheKept). Sent with volV
  // on every beat; a beat with volV and without it drops it (a rolled-back agent).
  templatePageCacheV: z.number().int().min(0).max(1_000_000).optional(),
  // Template builds run in VMs on this host: 1 when they can, 0 when not now (host-agent
  // build_vm_room.go). Only from a host set to it; register drops the key (buildVmHosts.ts).
  vmBuildV: z.number().int().min(0).max(1_000_000).optional(),
  // Whether this host forwards guest IPv6 (host-agent guestip6.go): on, the
  // uplink it leaves by, or why it is off. Observability only.
  guestIPv6: z.object({
    on: z.boolean(),
    uplink: z.string().max(32).optional(),
    reason: z.string().max(200).optional(),
  }).optional(),
  // The guest-to-host INPUT chain (host-agent guestinput.go, inet
  // platinum_filter pt_guest_in): enforce or audit, the generation tag, the
  // operator's extra host ports, settings it skipped, and why it failed if it
  // did. Observability only (the gate lives on the host). Tolerant on purpose:
  // .passthrough() keeps fields a newer agent adds, every field is optional and
  // null is accepted, and a block that still does not parse is dropped
  // (.catch) rather than failing the beat: a host that cannot beat is declared
  // lost, and this is not worth losing a host over.
  guestInput: z.object({
    mode: z.string().max(32).nullish(),
    tag: z.string().max(64).nullish(),
    extraTcp: z.array(z.string().max(16)).max(256).nullish(),
    skipped: z.array(z.string().max(256)).max(64).nullish(),
    error: z.string().max(512).nullish(),
    counters: z.record(z.string(), z.number()).nullish(),
  }).passthrough().nullable().optional().catch(undefined),
  // The per-sandbox flood guard (host-agent floodguard.go floodStatus): on or
  // off, the configured mode, and whether drop mode really drops: only for
  // sources the bridge's anti-spoof pins to one TAP (pinned); every other
  // running sandbox is log-only (logOnly), and reason says why drop is not
  // armed. Observability only, as tolerant as guestInput above.
  floodGuard: z.object({
    on: z.boolean().nullish(),
    mode: z.string().max(16).nullish(),
    pinned: z.number().nullish(),
    logOnly: z.number().nullish(),
    reason: z.string().max(512).nullish(),
    overPackets: z.number().nullish(),
    droppedPackets: z.number().nullish(),
    removePending: z.boolean().nullish(),
  }).passthrough().nullable().optional().catch(undefined),
  // In-place agent rolls do not re-register, so the heartbeat is also the
  // authoritative candidate-version receipt used by the host rollout gate.
  // Omission from an older agent preserves the last known version; unlike a
  // capability this field is observability, not an admission control.
  agentVersion: z.string().max(128).optional(),
  // The command ids the agent process holds: an in-process command this host
  // still has in progress and the list lacks died with an earlier process
  // (failVolCommandsOfDeadAgent).
  heldCommands: z.array(z.string().max(64)).max(2000).nullish(),
  // Sandboxes whose cloud-hypervisor was killed here and has not ended
  // (host-agent vm_end.go: the 6.8.0-88 UFFD-release deadlock). /start
  // relocates a listed box through its S3 stop-snap, or refuses it with
  // host_wedged_for_sandbox, instead of sending it a start this host can never
  // complete (wedgedSandbox.ts). Malformed is dropped like an absent field.
  wedgedSandboxes: z.array(z.string().max(64)).max(500).optional().catch(undefined),
  // A GPU host's schedulable GPUs now, and every device with its state
  // (host-agent gpu.go). Absent on a host without GPUs: the registered count stays.
  gpuTotal: z.number().int().min(0).max(64).optional().catch(undefined),
  gpus: HostGpusZ.optional().catch(undefined),
  // Cloud Hypervisors the agent killed (or found dying) that have not finished
  // exiting after 60 s: a task in uninterruptible I/O holds them (prod .126,
  // 2026-10-30: io_uring workers in submit_bio_wait on a ublk device whose
  // server had stopped answering; days, until vold's orphan reaper). Their box
  // is listed in wedgedSandboxes too, so a start goes elsewhere; this is the
  // detail for the alert and the admin view. Malformed is dropped.
  chStuckExits: z.array(z.object({
    sandboxId: z.string().max(64),
    pid: z.number().int().nonnegative(),
    since: z.string().max(40),
    wchan: z.string().max(64).transform((v) => sanitizeGuestText(v, 64)),
    threadsInD: z.number().int().nonnegative(),
  })).max(200).optional().catch(undefined),
  // Which executors this host can run (src/runtimes.ts RunnerKind). Drives
  // hostRunnerKindGate in the scheduler.
  //
  // VALIDATED, not merely typed. This array decides what work a host is offered,
  // so an agent that shipped a garbage or empty value must not be able to write
  // it: the enum refuses unknown kinds, and .min(1) refuses an empty array. Both
  // fall back to the field being absent, which the gate reads as microVM — the
  // same answer every host gives today. There is no path from a bad heartbeat to
  // a host that stops receiving work.
  runnerKinds: z.array(z.enum(RUNNER_KINDS)).min(1).max(8).optional(),
  // Cumulative CAS chunk-source totals (L1/L2/S3/trash + L2 request outcomes)
  // since the agent started, on the 30 s branch. Absent = an agent that
  // predates it or has S3 off: no data, never zero. See hostCasTierStats.ts.
  casTierTotals: CasTierTotalsBody.optional(),
  // Which objects of one L2 node's sample this host holds in its own chunk
  // cache, answering an l2Probe from an earlier response. See cacheNodeInsight.ts.
  l2Probe: L2ProbeResultBody.optional(),
});

// Pure telemetry blocks. A malformed one skips that beat's sample, and the
// next well-formed cumulative beat carries everything it had.
const HEARTBEAT_TELEMETRY_KEYS = ['casTierTotals', 'l2Probe'] as const;

/** One warning per key per host per interval — a 5s beat would otherwise log
 * 720 identical lines an hour, and the point is to be noticed, not buried. */
const telemetryDropLogged = new Map<string, number>();
const TELEMETRY_DROP_LOG_INTERVAL_MS = 5 * 60_000;

// The route and the executable Go-to-TS wire contract intentionally share the
// exact same strict parser. Unknown carrier keys must reject the entire beat.
//
// EXCEPT the telemetry blocks above. Requiring them outright is what took a
// whole host offline once: a counter block the host omitted at zero made the
// strict schema reject the WHOLE beat with a 400, the host aged out to `lost`,
// and it lost every unrelated capability and all scheduling with it — for a
// gauge. ANY future shape disagreement in a block nobody schedules on would do
// the same thing again.
//
// So a telemetry block that does not parse is DROPPED, not repaired and not
// tolerated. The rest of the beat is accepted, and the handler already treats
// an absent block as "unavailable" rather than as a stale last-known-good
// reading — so the operator sees telemetry go dark on that host, which is the
// honest report, instead of the host itself going dark. The block is never
// stored unvalidated, so the allowlist still holds: this cannot become a
// raw-metadata side channel.
export function parseHostHeartbeatBody(value: unknown, hostId?: string) {
  const first = HeartbeatBody.safeParse(value);
  if (first.success) return first.data;

  // Only salvage when EVERY complaint is about a telemetry block. One issue
  // anywhere else and the original error is thrown untouched.
  const dropped = new Set<string>();
  for (const issue of first.error.issues) {
    const key = issue.path[0];
    if (typeof key !== 'string' || !(HEARTBEAT_TELEMETRY_KEYS as readonly string[]).includes(key)) {
      throw first.error;
    }
    dropped.add(key);
  }

  const salvaged = { ...(value as Record<string, unknown>) };
  for (const key of dropped) delete salvaged[key];
  const second = HeartbeatBody.safeParse(salvaged);
  // Dropping a key cannot introduce a new failure, but if it somehow did, the
  // original error is the truthful one to report.
  if (!second.success) throw first.error;

  for (const key of dropped) {
    const mapKey = `${hostId ?? 'unknown'}:${key}`;
    const now = Date.now();
    const last = telemetryDropLogged.get(mapKey) ?? 0;
    if (now - last < TELEMETRY_DROP_LOG_INTERVAL_MS) continue;
    telemetryDropLogged.set(mapKey, now);
    console.warn(
      `[hosts] heartbeat from ${hostId ?? 'unknown'}: ${key} did not match the accepted shape and was dropped. ` +
        'The beat was accepted and the host stays scheduled; this telemetry reads as unavailable until the ' +
        `agent sends a shape the control plane knows. ${first.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return second.data;
}

const CompleteBody = z.object({
  commandId: z.string(),
  status: z.enum(['done', 'failed']),
  result: z.any().optional(),
  errorMessage: z.string().optional(),
  // Optional state changes the host agent reports back about a sandbox.
  // `state` stays a string so a value outside the alphabet finalizes the
  // command and is dropped (below) rather than 400 and retried for ever.
  sandboxStateUpdate: z.object({
    sandboxId: z.string(),
    state: z.string(),
    internalIp: z.string().optional(),
    errorMessage: z.string().optional(),
    snapCaptureToken: z.string().min(1).max(80).optional(),
  }).optional(),
});

/**
 * The host_commands row as POST /commands/complete reads it (the command it
 * finishes) and returns it (the finalized row its waiters are handed): every
 * column, but a volume.logapply's payload without `entries`.
 *
 * `entries` are the log rows a logapply carries to its host (vol/driveLog.ts
 * fanOutFresh), up to 256 KB. The host needs them, and gets them from the poll
 * that hands it the command. The completion does not: for a logapply it reads
 * only mountId and epoch (vol/hostApi.ts onVolCommandComplete), sandboxId when
 * a state update names a sandbox (commandSandboxId), and the op-gated payload
 * reads of the handler (builds, restore_clone, snapshot starts, optional
 * mounts) never see this op. No waiter waits on a logapply (they are enqueued
 * and forgotten). Read whole, the payload came back from the database twice
 * per completion: prod 2026-11-05, 0.46-0.58 logapply completions a second at
 * 43.9 KB of payload each, 127 bytes of it not `entries`, about 40-50 KB/s of
 * billed database egress for bytes nothing read.
 */
export const COMPLETION_COMMAND_COLUMNS = {
  ...getTableColumns(hostCommands),
  payload: sql<typeof hostCommands.$inferSelect['payload']>`CASE WHEN ${hostCommands.op} = 'volume.logapply' THEN ${hostCommands.payload} - 'entries'::text ELSE ${hostCommands.payload} END`
    .mapWith(hostCommands.payload),
};

/** The sandbox a command was issued for: its column, or (for a row enqueued
 * without one) the payload the host itself reads the id from. Both are written
 * by the control plane, never by the host. */
function commandSandboxId(cmd: { sandboxId: string | null; payload: unknown }): string | null {
  if (cmd.sandboxId) return cmd.sandboxId;
  const p = (cmd.payload as any)?.sandboxId;
  return typeof p === 'string' && p ? p : null;
}

// ── A USER SNAPSHOT'S REPORT IN ONE ROUND TRIP (hosts.complete_pipelined_snapshot) ──
//
// The ordinary completion of a done sandbox.snapshot waits four sequential round trips before POST
// /v1/sandboxes/:id/snapshot, parked on its command, hears: it reads the command, opens a transaction that
// finalizes it, inserts the snapshot's row (in that transaction, so no reader sees the command done without
// it: the 2026-11-12 note below), then COMMITs. The route that enqueued the snapshot knew everything that
// read was for (snapshotCaptureHint.ts), so for an org with the setting the completion of that very command
// goes out as ONE pipelined batch on one connection:
//
//   BEGIN
//   1. UPDATE host_commands  finalize: only this host's command, unfinished, op sandbox.snapshot, issued for
//                            the hint's sandbox with the hint's snapshot id, kind and durability (the payload
//                            the route wrote); its RETURNING sets this call's marker
//   2. INSERT snapshots      the row the ordinary path inserts, signed the same way from the same facts, only
//                            when (1) set the marker; ON CONFLICT DO NOTHING
//   3. SELECT refusal        fails the batch unless (1) finalized
//   SELECT set_config(audit token); COMMIT
//   then, on the same connection, the host.sandbox.snapshot.done audit row, only if that COMMIT did
//
// Anything that does not hold (a duplicate or late report, a command row that says otherwise, no such
// command) fails (3): nothing is kept and the ordinary path runs, one round trip later than it would have.
// After the COMMIT, what the ordinary path does after its own, in its order.

/** How often a snapshot report committed in one round trip, and how often it was handed to the ordinary path after
 *  trying. For tests and logs. */
export const snapshotOneTripCounts = { committed: 0, fellBack: 0 };

/** May this report try the one-trip path? From its body alone: a 'done' report that names no sandbox state
 *  and carries none of what the ordinary path handles on its own (mount reports, a guest's volume caps or a
 *  volume refusal, a delete's unflushed mounts). Which command it completes is checked in SQL. */
export function snapshotOneTripEligible(body: z.infer<typeof CompleteBody>): boolean {
  if (body.status !== 'done' || body.sandboxStateUpdate || body.commandId.startsWith('synthetic-')) return false;
  const r = body.result as Record<string, unknown> | null | undefined;
  if (r && typeof r === 'object') {
    if (Array.isArray(r.volMounted) || Array.isArray(r.guestCaps) || r.code === 'template_lacks_volume_support'
      || r.volumeMountFailed === true || Array.isArray(r.volUnflushed)) return false;
  }
  return true;
}

/** The one-trip snapshot report (see above). The host's answer, or null when the ordinary path must take it
 *  (nothing was kept). */
async function completeSnapshotInOneTrip(c: any, hostId: string, body: z.infer<typeof CompleteBody>, hint: SnapshotCaptureHint): Promise<Response | null> {
  if (hint.hostId !== hostId) return null;
  const r = (body.result ?? {}) as any;
  // The row the ordinary path builds from the command it reads, built from the route's facts instead. The
  // statement below writes it only when the command row says the same.
  const { sign: sigSign } = await import('../snapshotSig');
  const { snapshotMeterFields } = await import('../snapshotMetering');
  const { snapshotPlacementFields } = await import('../snapshotsDurable');
  const manifestHash = String(r.manifestHash ?? '');
  const sizeBytes = r.sizeBytes ?? 0;
  const envelope = manifestHash
    ? sigSign({
        v: 1, sandbox_id: hint.sandboxId, snapshot_id: hint.snapshotId,
        manifest_hash: manifestHash, size_bytes: sizeBytes,
        ts: Math.floor(Date.now() / 1000),
      })
    : null;
  const row = {
    id: hint.snapshotId,
    sandboxId: hint.sandboxId,
    manifestKey: r.path ?? `local://${hint.sandboxId}/${hint.snapshotId}`,
    manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
    sizeBytes,
    ...snapshotMeterFields(r, hint.kind === 'user'),
    ...snapshotPlacementFields(hostId, hint.kind === 'user' && hint.durable),
  };
  const finishedAt = new Date();
  // Set by statement 1's RETURNING only when IT finalized the command (session-level, so the audit row behind
  // the COMMIT can read it; a rollback undoes it).
  const finalized = crypto.randomUUID();
  const landed = sql`current_setting('pt.snapshot_finalized', true) = ${finalized}`;
  const auditId = `aud_${ulid()}`;
  const auditToken = crypto.randomUUID();
  const auditTail = GLOBAL_DB_IS_SEPARATE ? null : sql`INSERT INTO ${auditEvents}
      (id, org_id, api_key_id, action, resource_type, resource_id, metadata, ip, actor_type, status)
    SELECT ${auditId}, s.org_id, NULL, 'host.' || hc.op || '.' || ${body.status}::text, 'sandbox', hc.sandbox_id,
           jsonb_build_object('hostId', ${hostId}::text, 'commandId', hc.id, 'op', hc.op, 'errorMessage', ${body.errorMessage ?? null}::text),
           NULL, 'system', 'ok'
      FROM ${hostCommands} hc LEFT JOIN ${sandboxes} s ON s.id = hc.sandbox_id
     WHERE hc.id = ${body.commandId} AND ${landed}
       AND current_setting('pt.committed_audit', true) = ${auditToken}
    ON CONFLICT (id) DO NOTHING`;
  let tail: Promise<PromiseSettledResult<any>[]> | null = null;
  let answers: any[];
  try {
    answers = await pipelinedTransaction(db, async (tx) => {
      tail = auditTail ? tx.setCommitTail(auditToken, [auditTail]) : null;
      tail?.catch(() => {});
      return tx.send([
        tx.update(hostCommands).set({
          status: body.status, result: body.result, errorMessage: body.errorMessage, finishedAt,
          attempts: sql`${hostCommands.attempts} + 1`,
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
          eq(hostCommands.op, 'sandbox.snapshot'),
          eq(hostCommands.sandboxId, hint.sandboxId),
          sql`${hostCommands.payload} ->> 'snapshotId' = ${hint.snapshotId}`,
          sql`(${hostCommands.payload} ->> 'snapshotKind') IS NOT DISTINCT FROM ${hint.kind}::text`,
          sql`(COALESCE(${hostCommands.payload} -> 'durable', 'false'::jsonb) = 'true'::jsonb) = ${hint.durable}::boolean`,
        )).returning({ ...COMPLETION_COMMAND_COLUMNS, __finalized: sql<string>`set_config('pt.snapshot_finalized', ${finalized}, false)` }),
        sql`INSERT INTO ${snapshots} (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, durable, host_id)
            SELECT ${row.id}::text, ${row.sandboxId}::text, ${row.manifestKey}::text, ${row.manifestSignature}::text,
                   ${row.sizeBytes}::bigint, ${row.uniqueBytes}::bigint, ${row.kind}::text, ${row.durable}::boolean, ${row.hostId}::text
             WHERE ${landed}
            ON CONFLICT (id) DO NOTHING RETURNING id`,
        // Reads the command's row: the detail must not be a constant, or the planner folds the refusal's cast and
        // raises it whatever the condition. No such command: no row, nothing refused, nothing written (below).
        sql`SELECT ${refuseWhen(sql`coalesce(current_setting('pt.snapshot_finalized', true), '') <> ${finalized}`, sql`hc.id`)} AS refused
              FROM ${hostCommands} hc WHERE hc.id = ${body.commandId}`,
      ], { commit: true });
    });
  } catch (e) {
    if (refusalDetail(e) === null) throw e;
    snapshotOneTripCounts.fellBack++;
    return null;
  }
  const [finalizedRows, insertedRows] = answers as [any[], any[]];
  if (!finalizedRows.length) { snapshotOneTripCounts.fellBack++; return null; }
  snapshotOneTripCounts.committed++;
  const { __finalized: _finalized, ...finalizedRow } = finalizedRows[0] as typeof hostCommands.$inferSelect & { __finalized?: string };
  const inserted = insertedRows.length > 0;

  // After the COMMIT: what the ordinary path does after its own, in its order. The route waiting on this command
  // may skip its own insert of the row this commit wrote (snapshotRecorded.ts).
  noteSnapshotRecorded(body.commandId);
  notifyCommand(body.commandId, finalizedRow);
  notifySandbox(hint.sandboxId, undefined);
  // The audit row: written behind the COMMIT, or (regional control plane, or a tail that did not write it) as the
  // ordinary path writes it, under the same id, so it lands once.
  const tailReplies = tail as Promise<PromiseSettledResult<any>[]> | null;
  const tailReply = tailReplies ? (await tailReplies)[0] : undefined;
  if (!(tailReply?.status === 'fulfilled' && tailReply.value?.count === 1)) {
    const [owner] = await db.select({ orgId: sandboxes.orgId }).from(sandboxes).where(eq(sandboxes.id, hint.sandboxId)).limit(1);
    dbGlobal.insert(auditEvents).values({
      id: auditId, orgId: owner?.orgId ?? null, apiKeyId: null,
      action: `host.${finalizedRow.op}.${body.status}`, resourceType: 'sandbox', resourceId: finalizedRow.sandboxId ?? null,
      metadata: { hostId, commandId: finalizedRow.id, op: finalizedRow.op, errorMessage: body.errorMessage ?? null },
      ip: null, actorType: 'system', status: 'ok',
    }).onConflictDoNothing({ target: auditEvents.id }).catch(() => {});
  }
  // snapshot.created only when this statement wrote the row, as the ordinary path fires it.
  if (inserted) {
    const payload = finalizedRow.payload;
    import('../snapshotWebhooks').then(({ fireSnapshotCreated, snapshotViaFromPayload }) =>
      fireSnapshotCreated({ snapshotId: row.id, sandboxId: row.sandboxId, sizeBytes: row.sizeBytes, durable: row.durable === true,
        via: snapshotViaFromPayload(payload) })).catch(() => {});
  }
  return c.json({ ok: true });
}

/** The ops whose completion may report their sandbox 'deleted' (host-agent
 * main.go: the delete itself, and a template snapshot that consumes its source).
 * The template snapshot is `template.snapshot` (main.go `case "template.snapshot"`
 * reports its builder deleted). Without it the seed-baker's builder rows stayed
 * live until the orphan reaper, ~90 s, and pinned the template: the pre-prod gate
 * on 4b93f5d05 saw DELETE /v1/templates/:id answer 409 template_in_use for them. */
const DELETING_OPS = new Set(['sandbox.delete', 'sandbox.snapshot', 'template.snapshot']);

// ── A RUNNING REPORT IN ONE ROUND TRIP (hosts.complete_pipelined) ──────────────
//
// The ordinary completion below waits four sequential round trips before it can
// answer the host and wake the sandbox's waiters: it reads the command, then
// finalizes it beside the sandbox row's lock, then writes the sandbox's new
// state, then COMMITs; a start reads its newest start in between, a fifth
// (hosts.complete-one-trip.int.test.ts: 4 for a create, restore or clone, 5 for a
// start; ~14 ms each on prod). For the completion every boot ends with (a create,
// a warm-snapshot restore, a start, or a clone or create from a disk snapshot
// reporting its sandbox running) every decision in between can be made by the
// statements themselves, so they go out as ONE pipelined batch on one connection:
//
//   BEGIN
//   1. UPDATE host_commands  finalize: only this host's command, unfinished, one
//                            of the four ops, issued for the reported sandbox,
//                            and not a mounted create (its waiters' event carries
//                            the mount projection; the ordinary path builds it)
//   2. SELECT sandboxes ... FOR UPDATE   the row the ordinary path locks, in the
//                            same order (command, then sandbox): its pre-image
//                            feeds the after-commit work (org, runtime, the
//                            relocation origin, the stop epoch)
//   3. UPDATE sandboxes      the running transition, with the ordinary path's
//                            WHERE (this host, live, a state that may become
//                            running) plus what it decides in code on the locked
//                            row: the finalize of (1) landed (its RETURNING set
//                            this call's marker), for a start, the row is
//                            'starting' (or a failed-start stamped after this
//                            start was issued) and this is its newest start,
//                            and the row's org has the setting (its override,
//                            else hosts.complete_pipelined)
//   4. SELECT refusal        fails the batch unless (3) applied
//   SELECT set_config(audit token); COMMIT
//   then, on the same connection, the host.* audit row, only if that COMMIT did
//   and (1) finalized
//
// Who tries it at all: only the completion of the very command a boot this
// control plane sent for an org with the setting (bootOrgHint.ts), once. Never
// tried: any other command's report (a memory fork's clone, which no route notes,
// a restore from backup, a resize boot, a resume), a boot another control plane
// sent, a duplicate or late
// completion (the first one took the entry), a mounted create (not noted), and a
// body the ordinary path treats specially (oneTripCompletionEligible). Those pay
// nothing, as before.
//
// One shape of answer: (1)..(3) all held, committed together. A completion that
// is tried and finds a guard that does not hold (its sandbox stopped, deleted,
// moved or started again meanwhile; the command finalized by a concurrent copy)
// fails (4): the batch rolls back with nothing kept, and the completion goes on
// through the ordinary path exactly as it would have without the flag, one round
// trip later. After the COMMIT, the work the ordinary path does after its own
// runs here, in the same order.

/**
 * Should this completion try the one-trip path (hosts.complete_pipelined, per org)? Only the completion of
 * the very command a boot this control plane sent for an org with the setting (bootOrgHint.ts noted it), and
 * only once: the entry is taken here. Anything else (another op's report, a boot sent elsewhere, a duplicate
 * or late completion) is never tried, so it pays neither the batch's round trip nor its row lock.
 */
function oneTripWanted(sandboxId: string, commandId: string): { orgId: string; peer: boolean } | null {
  const hint = takeBootHint(sandboxId, commandId);
  if (!hint || !completePipelinedEnabled(hint.orgId)) return null;
  // A boot another process noted (flags.complete_cross_process): only while its org still has that setting.
  if (hint.peer && !completeCrossProcessEnabled(hint.orgId)) return null;
  // A clone's report also needs the clone setting now, not only when its boot was noted: switching it off
  // stops the clones already in flight too (hosts.complete_pipelined_clone).
  return hint.op !== 'sandbox.clone' || completePipelinedCloneEnabled(hint.orgId) ? { orgId: hint.orgId, peer: !!hint.peer } : null;
}

/** The ops whose running report may complete in one round trip. sandbox.clone: POST /:id/clone and
 *  POST /from-snapshot (restoreSnapshotAsNewSandbox), whose new sandbox is born 'resuming' on the host that
 *  holds the snapshot and is written running exactly as a create is (no op-specific column: the ordinary path's
 *  start and stop records, resize marker and archive pointers are other ops'). */
export const ONE_TRIP_COMPLETE_OPS = ['sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.clone'] as const;

/** How often a completion committed in one round trip, and how often it was handed to the ordinary path
 *  after trying (an eligible body whose batch rolled back or found no command). For tests and logs. */
export const oneTripCompletionCounts = { committed: 0, fellBack: 0 };

type CompleteBodyT = z.infer<typeof CompleteBody>;

/**
 * May this completion try the one-trip path? From its body alone, before any read: a 'done' report of a
 * sandbox running, and none of what the ordinary path handles on its own before or after its transaction:
 * carried mount reports (result.volMounted, applied before the state commits), a guest's volume caps or a
 * volume refusal (result.guestCaps / code / volumeMountFailed), a delete's unflushed mounts
 * (result.volUnflushed), a synthetic death report. Which command it completes is checked in SQL.
 */
export function oneTripCompletionEligible(body: CompleteBodyT, hotResume = false): boolean {
  const u = body.sandboxStateUpdate;
  if (body.status !== 'done' || !u || u.state !== 'running' || !u.sandboxId) return false;
  if (body.commandId.startsWith('synthetic-')) return false;
  const r = body.result as Record<string, unknown> | null | undefined;
  if (r && typeof r === 'object') {
    if (Array.isArray(r.volMounted) && r.volMounted.length > 0) return false;
    if (Array.isArray(r.guestCaps) || r.code === 'template_lacks_volume_support' || r.volumeMountFailed === true
      || Array.isArray(r.volUnflushed)) return false;
    // A hot pause's resume (hotPause.ts): the ordinary path, unless this control plane sent it as a fast hot
    // resume (hotResume: flags.hot_resume_fast, bootOrgHint.ts bootHintIsHot). This path clears the mark and
    // takes the pause's capacity hold away too (the DELETE in its batch), and books nothing, as the ordinary one.
    if (r.hotPause === true && !hotResume) return false;
  }
  return true;
}

/**
 * The one-trip completion (see above). Answers the host's response, or null when the completion must go
 * through the ordinary path (nothing was kept).
 */
async function completeRunningInOneTrip(c: any, hostId: string, body: CompleteBodyT, peerHintOrgId?: string): Promise<Response | null> {
  const u = body.sandboxStateUpdate!;
  const sbxId = u.sandboxId;
  // flags.complete_cross_process, a boot ANOTHER process sent (a peer's hint, bootOrgHint.ts): its waiter is there, so
  // the other processes hear this completion's events from a NOTIFY in its own transaction, delivered at its COMMIT
  // and only with a transition that landed, instead of a NOTIFY behind it queued on this process's request pool. Only
  // while this process sends sandbox events at all (flags.sandbox_events_db_wake). A report of a boot this process
  // sent wakes its waiter in process, and its peers as before: no transaction of it carries a NOTIFY (one that does
  // holds Postgres's notify lock through its COMMIT, one at a time across the database).
  // dbWake is loaded only here, on a peer's report: it holds the listener's client (several hosts.ts tests mock db/client).
  let peerText: string | null = null;
  let wake: Awaited<ReturnType<typeof dbWakeModule>> | null = null;
  try {
    if (peerHintOrgId && completeCrossProcessEnabled(peerHintOrgId) && cfgBool(K.SANDBOX_EVENTS_DB_WAKE)) {
      wake = await dbWakeModule();
      peerText = wake.peerEventNotifyText([`cmd:${body.commandId}`, `sbx:${sbxId}`]);
    }
  } catch { peerText = null; }
  // One instant for the finalize, so the transition and the audit row can tell that THIS completion's
  // finalize wrote the command row (as the attach's landedIf does).
  const finishedAt = new Date();
  // Set by statement 1's RETURNING only when IT finalized the command (session-level, so the audit row
  // behind the COMMIT can read it; a rollback undoes it). Two completions of one command can mint the same
  // millisecond, so the instant alone cannot say which one finalized.
  const finalized = crypto.randomUUID();
  const marker = crypto.randomUUID();
  // flags.exec_route_prime: armed before the batch, settled with what it committed (as the ordinary path).
  const settlePrime = execRoutePrimeAnyOrg() ? (await sandboxesModule()).armExecRoutePrime(sbxId) : null;
  // What a start restored: written into the same UPDATE only when the command turns out to be a start.
  const startInfo = startRestoreFromResult(body.result);
  const startRec = startInfo ? lastStartRecord(startInfo, body.commandId) : null;
  const cmdOp = sql`(SELECT hc.op FROM ${hostCommands} hc WHERE hc.id = ${body.commandId})`;
  const landed = sql`current_setting('pt.complete_finalized', true) = ${finalized}`;
  // sandbox.start's ownership (the ordinary path's staleSnapshotStartCompletion), on the locked row: still
  // 'starting', or a failed-start the reconciler stamped after this start was issued (disproved by this
  // report), and this command is the sandbox's newest start (lifecycleLookup.ts: the op a literal, for its
  // index). Milliseconds, as the ordinary path compares the two Dates.
  const startOwned = sql`(${cmdOp} <> 'sandbox.start' OR (
      (${sandboxes.state} = 'starting' OR (${sandboxes.state} = 'failed-start' AND ${sandboxes.stoppedAt} IS NOT NULL
        AND date_trunc('milliseconds', ${sandboxes.stoppedAt}) >= date_trunc('milliseconds', (SELECT hc.created_at FROM ${hostCommands} hc WHERE hc.id = ${body.commandId}))))
      AND (SELECT n.id FROM ${hostCommands} n WHERE n.sandbox_id = ${sbxId} AND n.op = 'sandbox.start'
            ORDER BY n.created_at DESC, n.id DESC LIMIT 1) = ${body.commandId}))`;
  // The org's setting, on the row: its own override, else the flag.
  const orgs = completePipelinedOrgs();
  const orgAllowed = orgs.all ? (orgs.off.length ? notInArray(sandboxes.orgId, orgs.off) : sql`true`) : sql`false`;
  const orgGate = orgs.on.length ? or(inArray(sandboxes.orgId, orgs.on), orgAllowed)! : orgAllowed;
  // The transition the ordinary path writes for a running report of these ops. Its two choices made on the
  // locked row are made here by the statement: a stop record is dropped when the row has one (dropping an
  // absent key changes nothing), and a relocation origin is cleared (null stays null).
  const dropStop = sql`CASE WHEN (${sandboxes.metadata} -> ${LAST_STOP_KEY}::text) IS NOT NULL
      THEN COALESCE(${sandboxes.metadata}, '{}'::jsonb) - ${LAST_STOP_KEY}::text ELSE ${sandboxes.metadata} END`;
  const upd: Record<string, unknown> = {
    state: 'running',
    ...(u.internalIp ? { internalIp: u.internalIp } : {}),
    startedAt: new Date(),
    metadata: startRec
      ? sql`CASE WHEN ${cmdOp} = 'sandbox.start'
          THEN jsonb_set(COALESCE(${sandboxes.metadata}, '{}'::jsonb), ${'{' + LAST_START_KEY + '}'}::text[], ${JSON.stringify(startRec)}::jsonb) - ${LAST_STOP_KEY}::text
          ELSE ${dropStop} END`
      : dropStop,
    snapRefsCaptureToken: sql`'ran:' || ${sandboxes.snapCaptureToken}`,
    stopCpuFeatures: null,
    stopKernelRelease: null,
    relocationOriginHostId: null,
    errorMessage: null,
    // Running again ends a hot pause's mark (hotPause.ts), as on the ordinary path.
    hotPausedUntil: null,
  };
  const auditId = `aud_${ulid()}`;
  const auditToken = crypto.randomUUID();
  // The audit row the ordinary path inserts after its COMMIT (to dbGlobal, the same database in the home
  // region), here behind the COMMIT on the same connection: only when that COMMIT carried the token, and
  // only for the command this completion finalized. A regional control plane keeps the ordinary insert.
  const auditTail = GLOBAL_DB_IS_SEPARATE ? null : sql`INSERT INTO ${auditEvents}
      (id, org_id, api_key_id, action, resource_type, resource_id, metadata, ip, actor_type, status)
    SELECT ${auditId}, s.org_id, NULL, 'host.' || hc.op || '.' || ${body.status}::text, 'sandbox', hc.sandbox_id,
           jsonb_build_object('hostId', ${hostId}::text, 'commandId', hc.id, 'op', hc.op, 'errorMessage', ${body.errorMessage ?? null}::text),
           NULL, 'system', 'ok'
      FROM ${hostCommands} hc LEFT JOIN ${sandboxes} s ON s.id = hc.sandbox_id
     WHERE hc.id = ${body.commandId} AND current_setting('pt.complete_finalized', true) = ${finalized}
       AND current_setting('pt.committed_audit', true) = ${auditToken}
    ON CONFLICT (id) DO NOTHING`;
  let tail: Promise<PromiseSettledResult<any>[]> | null = null;
  let answers: any[];
  try {
    answers = await pipelinedTransaction(db, async (tx) => {
      tail = auditTail ? tx.setCommitTail(auditToken, [auditTail]) : null;
      tail?.catch(() => {});
      return tx.send([
        tx.update(hostCommands).set({
          status: body.status, result: body.result, errorMessage: body.errorMessage, finishedAt,
          attempts: sql`${hostCommands.attempts} + 1`,
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
          inArray(hostCommands.op, [...ONE_TRIP_COMPLETE_OPS]),
          eq(hostCommands.sandboxId, sbxId),
          // Not a mounted create. CASE, not AND: a payload without volMounts must read false, never NULL.
          sql`NOT (${hostCommands.op} = 'sandbox.create' AND CASE WHEN jsonb_typeof(${hostCommands.payload} -> 'volMounts') = 'array'
                   THEN jsonb_array_length(${hostCommands.payload} -> 'volMounts') > 0 ELSE false END)`,
        )).returning({ ...COMPLETION_COMMAND_COLUMNS, __finalized: sql<string>`set_config('pt.complete_finalized', ${finalized}, false)` }),
        oneTripSandboxLock(tx, sbxId),
        tx.update(sandboxes).set(upd).where(and(
          eq(sandboxes.id, sbxId),
          eq(sandboxes.hostId, hostId),
          // A peer's hint names the org it was sent for: only that org's row (the payload is not taken on its word).
          ...(peerHintOrgId ? [eq(sandboxes.orgId, peerHintOrgId)] : []),
          sql`${sandboxes.deletedAt} IS NULL`,
          inArray(sandboxes.state, hostReportFromStates('running') ?? []),
          landed,
          startOwned,
          orgGate,
        )).returning({
          ...(settlePrime ? { ...SANDBOX_NO_ENV, __route: EXEC_ROUTE_OF_SANDBOX } : {}),
          id: sandboxes.id, orgId: sandboxes.orgId, state: sandboxes.state,
          pendingPolicy: sql<boolean>`coalesce(jsonb_typeof(${sandboxes.metadata}->'network'->'applied_at') = 'null', false)`,
          pooled: sql<boolean>`coalesce(${sandboxes.metadata}->>'pool' = 'true', false)`,
          // Whether the after-commit drive sync has anything to look at (vol/driveSync.ts enqueueStale
          // reads only live mounts of the sandbox): with none it is skipped, one read fewer.
          __hasMounts: sql<boolean>`EXISTS (SELECT 1 FROM volume_mounts vm WHERE vm.sandbox_id = "sandboxes"."id" AND vm.unmounted_at IS NULL)`,
          __oneTrip: sql<string>`set_config('pt.complete_one_trip', ${marker}, true)`,
        }),
        // Running again ends a hot pause, mark and hold alike (hotPause.ts), as on the ordinary path: a start
        // after the host's stop of the pause, whose end report has not landed yet, would otherwise leave the box
        // counted twice until the hold's bound. Only when this statement's transition landed.
        sql`DELETE FROM ${hostRecentReservations} WHERE host_id = ${hostId} AND sandbox_id = ${sbxId}
              AND current_setting('pt.complete_one_trip', true) = ${marker}`,
        sql`SELECT ${refuseWhen(sql`coalesce(current_setting('pt.complete_one_trip', true), '') <> ${marker}`, sql`hc.id`)} AS refused
              FROM ${hostCommands} hc WHERE hc.id = ${body.commandId}`,
        // Behind the refusal, and only when the transition landed (a command with no row reads no row for the
        // refusal to refuse on): delivered by that COMMIT, never otherwise.
        ...(peerText && wake ? [sql`SELECT pg_notify(${wake.SANDBOX_EVENT_CHANNEL}::text, ${peerText}::text) AS told
                              WHERE current_setting('pt.complete_one_trip', true) = ${marker}`] : []),
      ], { commit: true });
    });
  } catch (e) {
    settlePrime?.(undefined);
    // A full notify queue refuses the COMMIT of a transaction that notifies (54000): nothing was kept, and the ordinary
    // path, which notifies after its own commit, takes the report.
    if (refusalDetail(e) === null && !(peerText && (e as any)?.code === '54000')) throw e;
    oneTripCompletionCounts.fellBack++;
    return null;
  }
  const [finalizedRows, locked, applied] = answers as [any[], OneTripLockedRow[], any[]];
  // No such command at all (the refusal reads its row): nothing was written, the ordinary path answers it.
  if (!finalizedRows.length || !applied.length) {
    settlePrime?.(undefined);
    oneTripCompletionCounts.fellBack++;
    return null;
  }
  oneTripCompletionCounts.committed++;
  const { __finalized: _finalized, ...finalizedRow } = finalizedRows[0] as typeof hostCommands.$inferSelect & { __finalized?: string };
  const lockedSandboxRow = locked[0] as OneTripLockedRow | undefined;
  const isStart = finalizedRow.op === 'sandbox.start';
  const { __hasMounts: hasMounts, __oneTrip: _marker, ...returned } = applied[0];
  // The waiters' event carries what the ordinary path's carries; the prime gets the row it would.
  let appliedStateRow: { id: string; orgId: string; state: string; pendingPolicy: boolean; pooled: boolean };
  let primed: ExecRoutePrime | undefined;
  if (settlePrime) {
    const { __route, pendingPolicy, pooled, ...row } = returned;
    if (execRoutePrimeEnabled(lockedSandboxRow?.orgId)) primed = { row, route: __route ?? null } as ExecRoutePrime;
    appliedStateRow = { id: row.id, orgId: row.orgId, state: row.state, pendingPolicy, pooled };
  } else appliedStateRow = returned;
  settlePrime?.(primed);
  const committedLastStart = isStart && startRec ? startRec : undefined;
  const webhookSbxRow = appliedStateRow.pooled ? undefined : { orgId: appliedStateRow.orgId };
  const releasedOrigin = lockedSandboxRow?.relocationOriginHostId && lockedSandboxRow.relocationOriginHostId !== hostId
    ? { sandboxId: sbxId, origin: lockedSandboxRow.relocationOriginHostId, token: lockedSandboxRow.snapCaptureToken ?? '' }
    : null;
  let epochMismatch: SnapshotEpochMismatch | null = null;
  if (isStart && lockedSandboxRow?.snapCaptureToken) {
    const resumed = resumedSnapshotIdentity(body.result);
    if (resumed?.captureToken && resumed.captureToken !== lockedSandboxRow.snapCaptureToken) {
      epochMismatch = { reported: resumed.captureToken, expected: lockedSandboxRow.snapCaptureToken,
        generation: resumed.generation || null, resumedFrom: resumed.from || null };
    }
  }

  // After the COMMIT: what the ordinary path does after its own, in its order. The other processes heard both events
  // at that COMMIT already when its batch carried them (peerText).
  if (peerText && wake) wake.bootHintStats.eventsInCommit++;
  notifyCommand(body.commandId, finalizedRow, { peersTold: !!peerText });
  notifySandbox(sbxId, { ...appliedStateRow, ...(committedLastStart !== undefined ? { lastStart: committedLastStart } : {}) }, { peersTold: !!peerText });
  if (lockedSandboxRow?.runtime === 'cell') resetPeerGroupCache();
  if (appliedStateRow.pendingPolicy) void import('./secrets').then((m) => m.settlePendingPolicy(sbxId));
  if (hasMounts) void onVolCommandComplete(finalizedRow as any, body, { sandboxId: sbxId, state: appliedStateRow.state });
  if (epochMismatch) {
    const m = epochMismatch;
    console.error(`[hosts] snapshot epoch mismatch on ${finalizedRow.op} ${finalizedRow.id} sbx=${sbxId}: `
      + `resumed capture ${m.reported} (generation=${m.generation ?? 'unpublished'} from=${m.resumedFrom ?? 'unknown'}) `
      + `but the row's stop epoch is ${m.expected ?? 'none'}`);
    recordHostEvent({
      hostId, sandboxId: sbxId, kind: 'snapshot_epoch_mismatch', severity: 'error',
      message: `${finalizedRow.op}: resumed capture ${m.reported} but the current stop is ${m.expected ?? 'none'}`,
      context: { commandId: finalizedRow.id, ...m },
    });
  }
  if (isStart && startInfo && !startInfo.ramRestored) {
    recordHostEvent({
      hostId, sandboxId: sbxId, kind: 'start_ram_not_restored', severity: 'warn',
      message: `started by cold-booting the kept disk (restore=${startInfo.restore}): files are intact, processes and memory from before the stop are gone`,
      context: { commandId: body.commandId, restore: startInfo.restore },
    });
  }
  if (releasedOrigin) {
    const { cleanupOriginCopy } = await import('../relocationOrigin');
    await cleanupOriginCopy(releasedOrigin.sandboxId, hostId, releasedOrigin.origin, releasedOrigin.token);
  }
  // The audit row: written behind the COMMIT, or (regional control plane, or a tail that did not write it)
  // as the ordinary path writes it, under the same id, so it lands once.
  const auditRow = {
    id: auditId, orgId: lockedSandboxRow?.orgId ?? null, apiKeyId: null,
    action: `host.${finalizedRow.op}.${body.status}`, resourceType: 'sandbox', resourceId: finalizedRow.sandboxId ?? null,
    metadata: { hostId, commandId: finalizedRow.id, op: finalizedRow.op, errorMessage: body.errorMessage ?? null },
    ip: null, actorType: 'system' as const, status: 'ok' as const,
  };
  // (Assigned inside the transaction callback, which narrowing cannot see.)
  const tailReplies = tail as Promise<PromiseSettledResult<any>[]> | null;
  const tailReply = tailReplies ? (await tailReplies)[0] : undefined;
  if (!(tailReply?.status === 'fulfilled' && tailReply.value?.count === 1)) {
    dbGlobal.insert(auditEvents).values(auditRow).onConflictDoNothing({ target: auditEvents.id }).catch(() => {});
  }
  if (webhookSbxRow && webhookSbxRow.orgId !== 'org_pool_warm_internal') {
    try {
      const { fireWebhook } = await webhookEmitterModule();
      fireWebhook(webhookSbxRow.orgId, 'sandbox.state_updated', {
        sandbox_id: sbxId, state: u.state, internal_ip: u.internalIp,
      });
    } catch {}
  }
  return c.json({ ok: true });
}

// ── A STOP'S REPORT IN TWO ROUND TRIPS (hosts.complete_pipelined_stop) ─────────
//
// The ordinary completion of a stop waits ten sequential round trips before it
// can wake the stop's waiter (cp-roundtrips stop_complete_db_rt): it reads the
// command, finalizes it beside the sandbox row's lock, opens the billing
// settlement's SAVEPOINT, reads the settlement's facts, claims the interval,
// writes the segment, closes it beside the outbox rows, gives the host its
// capacity back, writes the stopped row, and COMMITs (~7 ms each from the
// us-east control plane). The report of a stop a /stop or /pause of THIS
// control plane sent for an org with the setting (stopCompletionHint.ts) goes
// out in two instead, on one connection:
//
//   BEGIN
//   1. UPDATE host_commands  finalize: only this host's command, unfinished, a
//                            sandbox.stop issued for the reported sandbox
//                            (RETURNING the row its waiters are handed)
//   2. SELECT sandboxes ... FOR UPDATE   the row the ordinary path locks, in the
//                            same order (command, then sandbox)
//   3. the billing settlement's reads (billingFinalize.ts intervalReads): its
//                            config lock, the watermark FOR UPDATE, the row's
//                            billing facts, the boundary, the open segments
//   -- one round trip. Then, on the locked row, every predicate the ordinary
//   path decides there, and the settlement's plan.
//   4. the settlement's writes (accumulators: the claim guarded on the server,
//      the segment plan, the close, the outbox), the host's capacity given
//      back, the stopped row (the ordinary path's SET and WHERE), a refusal
//      unless it applied; COMMIT
//   -- the second. After the COMMIT, what the ordinary path does after its
//   own, in its order: the waiters are woken first.
//
// Never tried: a report that is not done + stopped + its own capture token (a
// mismatched token is the ordinary path's 400), a result or command payload
// with a key this path does not know (a newer kind of stop keeps the ordinary
// path until this one learns it), a stop no route here noted. Any guard that
// does not hold rolls the WHOLE transaction back and the ordinary completion
// runs exactly as without the flag, one round trip later: no unfinished command
// (a duplicate, or a LATE stop the reconciler already timed out, which the
// ordinary path still applies by its lateStop rule: prod 2026-09-15, node-4), a
// row that moved on, a billing refusal or error. The ordinary path settles
// under a SAVEPOINT so a failed settlement cannot fail the stop; falling back
// keeps exactly that.

const billingFinalizeModule = importOnce(() => import('../billingFinalize'));
const billingGuardModule = importOnce(() => import('../billingGuard'));

/** What a stop's result may carry and still take the two-trip path (host-agent stop_memory.go). A hot pause's
 *  result (hotPause) is not one of them. */
const STOP_TWO_TRIP_RESULT_KEYS = new Set(['ok', 'memorySaved', 'stopPath', 'saved']);
/** What a /stop or /pause command's payload may carry (sandboxStopAdmission.ts). Anything else, the ordinary path:
 *  a hot pause's hotPauseSec (hotPause.ts books its room instead of giving it back, and marks the row). */
const STOP_TWO_TRIP_PAYLOAD_KEYS = new Set(['sandboxId', 'runtime', 'guestHung', 'discardMemory', 'keepForkMemory']);
/** The states a stop's report may move to stopped (the ordinary path's stopCausalGuard). */
const STOP_TWO_TRIP_FROM = ['stopping', 'migrating'];

/** How often a stop's report committed in two round trips, and how often it was handed to the ordinary path
 *  after trying. For tests and logs. */
export const stopTwoTripCounts = { committed: 0, fellBack: 0, unapplied: 0 };

/** Test seams only (hosts.complete-stop-two-trips.int.test.ts): never set outside tests. `skipRowChecks` sends
 *  the tail without the checks on the locked row, so the stopped row's own WHERE must hold the line;
 *  `skipRefusal` and `neverApply` reach the committed-but-unapplied case the refusal keeps unreachable. */
export const stopTwoTripTestSeams = { skipRowChecks: false, skipRefusal: false, neverApply: false };

/** The audit metadata a two-trip stop's host.sandbox.stop.done row carries (checks_stop_complete_pipelined.py
 *  reads it, per command, through the operator's audit read). */
export const STOP_TWO_TRIP_AUDIT = { completedIn: 'two-trip' } as const;

/** May this report try the two-trip path? From its body alone, before any read: a 'done' stop that reached
 *  'stopped' under its own capture token, with a result this path knows. Which command it completes is checked
 *  in SQL. */
export function stopTwoTripEligible(body: CompleteBodyT): boolean {
  const u = body.sandboxStateUpdate;
  if (body.status !== 'done' || !u || u.state !== 'stopped' || !u.sandboxId) return false;
  if (body.commandId.startsWith('synthetic-') || u.snapCaptureToken !== body.commandId) return false;
  const r = body.result as unknown;
  if (r === undefined || r === null) return true;
  if (typeof r !== 'object' || Array.isArray(r)) return false;
  return Object.keys(r).every((k) => STOP_TWO_TRIP_RESULT_KEYS.has(k));
}

/** The org of a stop a route here noted (taken once), when the org has the setting; else null. */
function stopTwoTripWanted(body: CompleteBodyT): string | null {
  const orgId = takeStopCommand(body.commandId, body.sandboxStateUpdate!.sandboxId);
  return orgId && completePipelinedStopEnabled(orgId) ? orgId : null;
}

/** A guard of the two-trip path that does not hold: roll back, and complete the ordinary way. */
class StopTwoTripMiss extends Error {}

/** The columns of the locked row the two-trip stop reads: the predicates, the settlement, the capacity, the
 *  after-commit work. The lock is the same with these as with the ordinary path's whole row. */
const STOP_TWO_TRIP_LOCKED = {
  id: sandboxes.id, orgId: sandboxes.orgId, createdBy: sandboxes.createdBy, hostId: sandboxes.hostId,
  state: sandboxes.state, deletedAt: sandboxes.deletedAt, cpu: sandboxes.cpu, ramMb: sandboxes.ramMb,
  diskGb: sandboxes.diskGb, gpus: sandboxes.gpus, runtime: sandboxes.runtime, hotPausedUntil: sandboxes.hotPausedUntil,
};

/**
 * What a stop that reached `stopped` writes onto its row besides its state: the CPU and kernel its memory image
 * was taken on, and the metadata.last_stop record (what it saved). Shared by the ordinary completion and
 * completeStopInTwoTrips, so both write the same. Mutates `upd`.
 */
function stopRecordInto(upd: Record<string, any>, u: { snapCaptureToken?: string }, result: unknown, commandId: string, hostId: string) {
  const stopMemorySaved = stopMemorySavedFromResult(result);
  // The CPU this stop's memory image was taken on: what a memory resume
  // elsewhere is placed by (cpuFeatures.ts), whatever this host reports
  // after a later kernel upgrade. Only a stop that captured (its token
  // is the new stop epoch); an "already stopped" reply leaves the record
  // of the capture it describes, and a disk-only stop has no image.
  if (u.snapCaptureToken) {
    upd.stopCpuFeatures = stopMemorySaved === false ? null
      : sql`(SELECT metadata->'cpuFeatures' FROM ${hosts} WHERE id = ${hostId})`;
    upd.stopKernelRelease = stopMemorySaved === false ? null
      : sql`(SELECT metadata->>'kernelRelease' FROM ${hosts} WHERE id = ${hostId})`;
  }
  const meta = upd.metadata ?? sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb)`;
  const stopRec = stopMemorySaved === null ? null : lastStopRecord(stopMemorySaved, commandId);
  upd.metadata = stopRec === null
    ? sql`(${meta}) - ${LAST_STOP_KEY}::text`
    : sql`jsonb_set(${meta}, ${'{' + LAST_STOP_KEY + '}'}::text[], ${JSON.stringify(stopRec)}::jsonb)`;
  return { stopMemorySaved, stopRec };
}

/**
 * The two-trip stop completion (see above). Answers the host's response, or null when the report must go through
 * the ordinary path (nothing was kept).
 */
async function completeStopInTwoTrips(c: any, hostId: string, body: CompleteBodyT, orgId: string): Promise<Response | null> {
  const u = body.sandboxStateUpdate!;
  const sbxId = u.sandboxId;
  const fallBack = () => { stopTwoTripCounts.fellBack++; return null; };
  const billing = await billingFinalizeModule();
  // Resolved before the transaction opens, as finalizeInterval resolves them (a statement that errors inside it
  // poisons it). Without the ledger's replay guard the ordinary path defers the settlement: it takes this report.
  let enforced: boolean;
  try {
    enforced = await billing.debitEnabledFor(orgId);
    if (enforced && !(await (await billingGuardModule()).ledgerDedupReady())) return fallBack();
  } catch { return fallBack(); }
  const finishedAt = new Date();
  const stoppedAt = new Date();
  // The ordinary path's transition for a stop's report, built the same way (stopRecordInto).
  // Not a hot pause (its payload key and result key never get here): the ordinary path's every other transition
  // ends any hot pause mark (hotPause.ts), and so does this one.
  const upd: Record<string, any> = { state: 'stopped', hotPausedUntil: null };
  if (u.internalIp) upd.internalIp = u.internalIp;
  if (u.errorMessage) upd.errorMessage = u.errorMessage;
  const { stopMemorySaved, stopRec } = stopRecordInto(upd, u, body.result, body.commandId, hostId);
  // The async S3 publisher presents this exact command id: the stop epoch (as the ordinary path).
  upd.snapCaptureToken = u.snapCaptureToken;
  upd.stoppedAt = stoppedAt;
  const marker = crypto.randomUUID();
  const cachedSinks = billingSinks();
  let done: { cmd: any; locked: any; applied: any; flush: Awaited<ReturnType<typeof billing.finalizeStopInOwnedTransaction>>['result'] };
  try {
    done = await pipelinedTransaction(db, async (tx) => {
      // 1 and 2 in order, then the settlement's reads behind them on the same connection: one flight.
      const first = tx.send([
        tx.update(hostCommands).set({
          status: body.status, result: body.result, errorMessage: body.errorMessage, finishedAt,
          attempts: sql`${hostCommands.attempts} + 1`,
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
          eq(hostCommands.op, 'sandbox.stop'),
          eq(hostCommands.sandboxId, sbxId),
        )).returning(COMPLETION_COMMAND_COLUMNS),
        tx.select(STOP_TWO_TRIP_LOCKED).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1).for('update'),
      ]);
      const reads = billing.stopIntervalReads(tx, sbxId);
      const [sent, read] = await Promise.allSettled([first, reads]);
      if (sent.status === 'rejected') throw sent.reason;
      if (read.status === 'rejected') throw read.reason;
      const [finalizedRows, lockedRows] = sent.value as [any[], any[]];
      const cmd = finalizedRows[0], locked = lockedRows[0];
      if (!cmd || !locked) throw new StopTwoTripMiss('no unfinished stop of this sandbox on this host');
      const payload = (cmd.payload ?? {}) as Record<string, unknown>;
      if (Object.keys(payload).some((k) => !STOP_TWO_TRIP_PAYLOAD_KEYS.has(k))) throw new StopTwoTripMiss('a payload this path does not know');
      // What the ordinary path decides on the same locked row (sandboxStateUpdateCausallyOwned): placement-owned
      // by this host, live, and still waiting for this stop.
      if (!stopTwoTripTestSeams.skipRowChecks && (locked.hostId !== hostId || locked.deletedAt || locked.orgId !== orgId
        || !STOP_TWO_TRIP_FROM.includes(locked.state) || !(hostReportFromStates('stopped') ?? []).includes(locked.state))) {
        throw new StopTwoTripMiss(`the row is ${locked.state} on ${locked.hostId}`);
      }
      // A row still marked by a hot pause: the ordinary path also takes that pause's capacity hold away.
      if (!stopTwoTripTestSeams.skipRowChecks && locked.hotPausedUntil) throw new StopTwoTripMiss('the row carries a hot pause mark');
      const tail = [
        // A /stop's room goes back to its host (no capacityFreed: that payload never gets here).
        releaseCapacitySql(hostId, locked.cpu, locked.ramMb, locked.diskGb, locked.gpus ?? 0),
        tx.update(sandboxes).set(upd).where(and(
          eq(sandboxes.id, sbxId),
          eq(sandboxes.hostId, hostId),
          inArray(sandboxes.state, STOP_TWO_TRIP_FROM),
          sql`${sandboxes.deletedAt} IS NULL`,
          inArray(sandboxes.state, hostReportFromStates('stopped') ?? []),
          ...(stopTwoTripTestSeams.neverApply ? [sql`false`] : []),
        )).returning({
          id: sandboxes.id, orgId: sandboxes.orgId, state: sandboxes.state,
          pendingPolicy: sql<boolean>`coalesce(jsonb_typeof(${sandboxes.metadata}->'network'->'applied_at') = 'null', false)`,
          pooled: sql<boolean>`coalesce(${sandboxes.metadata}->>'pool' = 'true', false)`,
          __stopped: sql<string>`set_config('pt.complete_stop', ${marker}, true)`,
        }),
        // The stopped row applied, or nothing this transaction did is kept: the settlement and the capacity it
        // gave back belong to that transition.
        stopTwoTripTestSeams.skipRefusal ? sql`SELECT 1 AS refused`
          : sql`SELECT ${refuseWhen(sql`coalesce(current_setting('pt.complete_stop', true), '') <> ${marker}`, sql`hc.id`)} AS refused
              FROM ${hostCommands} hc WHERE hc.id = ${body.commandId}`,
      ];
      const flush = await billing.finalizeStopInOwnedTransaction({
        spec: { sandboxId: sbxId, orgId: locked.orgId, userId: locked.createdBy ?? null,
                cpu: locked.cpu, ramMb: locked.ramMb, diskGb: locked.diskGb },
        endAt: stoppedAt,
        computeUntil: billing.isComputeState(locked.state),
      }, { tx, initial: read.value, enforced, cachedSinks, tail });
      // A settlement that sent nothing (nothing owed, deferred, a lost claim): the tail goes with our COMMIT.
      const answers = flush.tailAnswers ?? await tx.send(tail, { commit: true });
      // COMMITTED from here: whatever is found is answered here, never handed to the ordinary path.
      const applied = ((answers[answers.length - 2] as any[])[0] ?? null) as Record<string, any> | null;
      return { cmd, locked, applied, flush: flush.result };
    });
  } catch (e: any) {
    if (!(e instanceof StopTwoTripMiss) && refusalDetail(e) === null) {
      console.warn(`[hosts] two-trip stop ${body.commandId} of ${sbxId}: ${String(e?.message ?? e).slice(0, 200)}; completing it the ordinary way`);
    }
    return fallBack();
  }
  const { cmd, locked, applied, flush } = done;
  if (!applied) {
    // Unreachable while the refusal stands: committed, the settlement and the capacity given back, but no stopped
    // row. Running the ordinary path now would settle and give back a second time. Fail closed, loudly: the host
    // is answered (it must not resend into the ordinary path), the command's waiters woken, an operator paged.
    stopTwoTripCounts.unapplied++;
    console.error(`[hosts] two-trip stop ${body.commandId} of ${sbxId} COMMITTED without its stopped row: settlement and `
      + 'capacity release kept, the row not moved; not completed again');
    recordHostEvent({
      hostId, sandboxId: sbxId, kind: 'stop_two_trip_unapplied', severity: 'error',
      message: `two-trip stop ${body.commandId} committed its settlement and capacity release without the stopped row`,
      context: { commandId: body.commandId, op: cmd.op, rowState: locked.state },
    });
    notifyCommand(body.commandId, cmd);
    notifySandbox(sbxId);
    return c.json({ ok: true, applied: false });
  }
  stopTwoTripCounts.committed++;
  // The ordinary path says these inside its transaction, right after the settlement.
  if (flush.deferred) billing.noteDeferredSettlement(sbxId, 'stop');
  else if (flush.billed) {
    console.log(`[billing] stop flush ${sbxId} compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
  }
  const { __stopped: _marker, ...appliedStateRow } = applied;
  // After the COMMIT: what the ordinary path does after its own, in its order.
  notifyCommand(body.commandId, cmd);
  // flags.exec_route_prime: a report that moved the sandbox off running drops what a prime stored for it.
  if (execRoutePrimeEnabled(locked.orgId)) {
    const routes = await sandboxesModule();
    routes.dropExecRoute(sbxId);
  }
  notifySandbox(sbxId, { ...appliedStateRow, lastStop: stopRec });
  if (locked.runtime === 'cell') resetPeerGroupCache();
  // Volume mounts follow the sandbox: parked on its stop.
  void onVolCommandComplete(cmd, body, { sandboxId: sbxId, state: appliedStateRow.state });
  dbGlobal.insert(auditEvents).values({
    id: `aud_${ulid()}`, orgId: locked.orgId, apiKeyId: null,
    action: `host.${cmd.op}.${body.status}`, resourceType: 'sandbox', resourceId: cmd.sandboxId ?? null,
    metadata: { hostId, commandId: cmd.id, op: cmd.op, errorMessage: body.errorMessage ?? null, ...STOP_TWO_TRIP_AUDIT },
    ip: null, actorType: 'system', status: 'ok',
  }).catch(() => {});
  if (!appliedStateRow.pooled && appliedStateRow.orgId !== 'org_pool_warm_internal') {
    try {
      const { fireWebhook } = await webhookEmitterModule();
      fireWebhook(appliedStateRow.orgId, 'sandbox.state_updated', {
        sandbox_id: sbxId, state: u.state, internal_ip: u.internalIp, memory_saved: stopMemorySaved,
      });
    } catch {}
  }
  return c.json({ ok: true });
}

type SnapshotStartRetryRefs = {
  rootfsManifestKey: string;
  rootfsSizeBytes: number;
  memManifestKey: string;
  memSizeBytes: number;
  sidecarS3Key: string;
  sidecarSizeBytes: number;
  s3Bucket: string;
  descriptorKey: string;
  descriptorETag: string;
  generation: string;
  captureToken: string;
};

// Only failures before CH launch are safe to replay automatically. The replay
// keeps the original command payload, and its transaction below proves that
// the sandbox row still names this exact immutable stop generation before the
// command id is rotated. A generic sandbox.start failure remains one-shot.
function snapshotStartRefs(op: string | undefined, payload: unknown): SnapshotStartRetryRefs | null {
  if (op !== 'sandbox.start') return null;
  const refs = (payload as any)?.snapRefs as Partial<SnapshotStartRetryRefs> | undefined;
  const sandboxID = (payload as any)?.sandboxId;
  if (!refs || typeof sandboxID !== 'string' || !sandboxID ||
      typeof refs.generation !== 'string' || !/^\d{10,16}-[0-9a-f]{32}$/.test(refs.generation) ||
      typeof refs.captureToken !== 'string' || !refs.captureToken || refs.captureToken.length > 80) return null;
  const prefix = `/vms/${sandboxID}/generations/${refs.generation}/`;
  for (const key of [refs.rootfsManifestKey, refs.memManifestKey, refs.sidecarS3Key, refs.descriptorKey]) {
    if (typeof key !== 'string' || !key.includes(prefix)) return null;
  }
  if (!refs.descriptorKey!.endsWith('/resume-v2.json') ||
      typeof refs.s3Bucket !== 'string' || !refs.s3Bucket ||
      typeof refs.descriptorETag !== 'string' || !refs.descriptorETag) return null;
  const bounded = (value: unknown, max: number) =>
    Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= max;
  if (!bounded(refs.rootfsSizeBytes, 256 * 1024 ** 3) ||
      !bounded(refs.memSizeBytes, 64 * 1024 ** 3) ||
      !bounded(refs.sidecarSizeBytes, 16 * 1024 ** 2)) return null;
  return refs as SnapshotStartRetryRefs;
}

// A second fetch cannot fix a failure that is a property of the published
// generation itself: a missing object, a descriptor that does not match its
// pointer, or bytes that fail validation. Retrying those only repeats the
// download and delays the failed-start that restoreLostStopSnap keys on.
// Transport errors on the same objects ("descriptor GET: connection reset")
// stay retryable, so the match is on the permanent wording, not the object.
const PERMANENT_SNAPSHOT_FETCH_FAILURE =
  /NoSuchKey|not found|does not exist|no such key|invalid immutable|immutable resume|descriptor ETag mismatch|descriptor exceeds|descriptor decode|sidecar (?:size|sha256) mismatch|sidecar exceeds|sidecar tar missing|staged snapshot validation/i;

// ONLY A HOST THAT STAGES ITS RESTORE MAY BE ASKED TO RETRY IT. An agent that
// predates staged publication untars the sidecar (stop-meta.json) straight into
// the live stop-snap directory before rootfs and memory materialize, and never
// removes it on failure. Its next start sees stop-meta.json, skips the fetch and
// resumes over whatever partial rootfs.ext4 / memory-ranges the failed fetch
// left. A staging agent says so on the failed completion; an agent that does
// not keeps the one-shot behaviour (failed-start) it has always had.
function hostStagesSnapshotRestore(result: unknown): boolean {
  return (result as any)?.snapshotRestoreStaged === true;
}

export function retryableSnapshotStartRefs(
  op: string | undefined,
  errorMessage: string | undefined,
  payload: unknown,
  result?: unknown,
): SnapshotStartRetryRefs | null {
  if (!(errorMessage?.startsWith('snap fetch before start:') ||
        errorMessage?.startsWith('recover interrupted stop snapshot restore:'))) return null;
  if (!hostStagesSnapshotRestore(result)) return null;
  if (PERMANENT_SNAPSHOT_FETCH_FAILURE.test(errorMessage)) return null;
  return snapshotStartRefs(op, payload);
}

// Pure identity: the row still names exactly the generation and stop epoch the
// command was dispatched with.
function snapshotStartRefsUnchanged(refs: SnapshotStartRetryRefs, row: any): boolean {
  return row?.snapCaptureToken === refs.captureToken &&
    row.snapRefsGeneration === refs.generation &&
    row.snapRefsRootfsKey === refs.rootfsManifestKey &&
    row.snapRefsRootfsSize === refs.rootfsSizeBytes &&
    row.snapRefsMemKey === refs.memManifestKey &&
    row.snapRefsMemSize === refs.memSizeBytes &&
    row.snapRefsSidecarKey === refs.sidecarS3Key &&
    row.snapRefsSidecarSize === refs.sidecarSizeBytes &&
    row.snapRefsBucket === refs.s3Bucket &&
    row.snapRefsDescriptorKey === refs.descriptorKey &&
    row.snapRefsDescriptorEtag === refs.descriptorETag;
}

// The refs describe the current stop (snapRefsFreshForCurrentStop: published
// under the current capture token, or uploaded at or after the stop). /start and
// /resume only dispatch refs that satisfy this, so on a replay it is a no-op for
// every command this control plane enqueued, including after a reconciler
// restamp of stopped_at on a start that never ran. It still refuses to re-fetch
// an older generation for a command dispatched before refs were gated.
function snapshotRefsFreshForStop(row: any): boolean {
  return !!row && snapRefsFreshForCurrentStop(row);
}

// What the host says it actually resumed. Carried in the free-form completion
// result so an older control plane stores it as opaque JSON; older hosts omit
// it. Only well-formed short strings are read, and the values are used for
// nothing but an operator event.
type ResumedSnapshotIdentity = { captureToken: string; generation: string; from: string };
type SnapshotEpochMismatch = { reported: string; expected: string; generation: string | null; resumedFrom: string | null };
export function resumedSnapshotIdentity(result: unknown): ResumedSnapshotIdentity | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  const read = (value: unknown, pattern: RegExp) =>
    typeof value === 'string' && value.length <= 80 && pattern.test(value) ? value : '';
  const captureToken = read(r.resumedCaptureToken, /^[A-Za-z0-9_-]+$/);
  const generation = read(r.resumedGeneration, /^\d{10,16}-[0-9a-f]{32}$/);
  const from = read(r.resumedFrom, /^(?:local|fetched|legacy)$/);
  if (!captureToken && !generation && !from) return null;
  return { captureToken, generation, from };
}

/**
 * A host's JSON with its text as Postgres takes it. A build prints what it likes
 * and the host sends it as it is, but Postgres refuses a NUL (text, jsonb) and
 * half an emoji (jsonb), and with it the whole write, at every resend. A NUL
 * shows nothing in a log, so it goes; the half becomes U+FFFD. Not in a queued
 * exec's output (guestExec, vsockclient.go): its caller gets what the command
 * printed or an error, never a part of it.
 */
function parseHostJson(text: string): unknown {
  if (!/\\u(?:0000|d[89a-f])/i.test(text)) return JSON.parse(text);
  return JSON.parse(text, (key, v) => {
    if (typeof v !== 'string' || key === 'stdout' || key === 'stderr') return v;
    // A log is known as cut by its length: marked before it gets shorter.
    const said = key === 'buildLogs' ? buildLogsForCompletion(true, v) ?? v : v;
    return said.replaceAll('\0', '').toWellFormed();
  });
}

type BoundedJsonBody =
  | { ok: true; value: unknown; rawBodyHash: string; byteLength: number }
  | { ok: false; tooLarge: boolean; reason?: string };

/**
 * Read a completion request as exact bytes before parsing it.
 *
 * Bun's server-level limit is intentionally much larger than the absence
 * receipt limit, because this endpoint also carries generic host results and
 * logs.  In-process Hono tests bypass Bun, however, so this route must enforce
 * the same global stream ceiling itself.  Content-Length is only an early
 * refusal; every streamed body is counted and cancelled at the cap.
 */
async function readBoundedJsonBody(c: any): Promise<BoundedJsonBody> {
  const declared = c.req.header('content-length');
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > MAX_REQUEST_BODY_BYTES) {
      return { ok: false, tooLarge: true };
    }
  }

  const stream = c.req.raw.body as ReadableStream<Uint8Array> | null;
  const hash = createHash('sha256');
  const chunks: Uint8Array[] = [];
  const CHUNK_BYTES = 64 * 1024;
  let pending = new Uint8Array(CHUNK_BYTES);
  let pendingLength = 0;
  let total = 0;

  const append = (value: Uint8Array): void => {
    let offset = 0;
    while (offset < value.byteLength) {
      const copied = Math.min(value.byteLength - offset, CHUNK_BYTES - pendingLength);
      pending.set(value.subarray(offset, offset + copied), pendingLength);
      pendingLength += copied;
      offset += copied;
      if (pendingLength === CHUNK_BYTES) {
        chunks.push(pending);
        pending = new Uint8Array(CHUNK_BYTES);
        pendingLength = 0;
      }
    }
  };

  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_REQUEST_BODY_BYTES) {
          // A hostile/custom stream is allowed to never settle cancel(). Do
          // not await it while holding the request open; the transport is
          // already rejected and the lock is released by the finally below.
          void reader.cancel().catch(() => {});
          return { ok: false, tooLarge: true };
        }
        hash.update(value);
        append(value);
      }
    } catch (error: any) {
      return { ok: false, tooLarge: false };
    } finally {
      reader.releaseLock();
    }
  } else {
    // Some test/runtime adapters expose an already-buffered request instead of
    // a stream.  The post-read check still prevents an oversized payload from
    // reaching JSON.parse in that case.
    let bytes: ArrayBuffer;
    try {
      bytes = await c.req.raw.arrayBuffer();
    } catch (error: any) {
      return { ok: false, tooLarge: false, reason: String(error?.message ?? error) };
    }
    if (bytes.byteLength > MAX_REQUEST_BODY_BYTES) return { ok: false, tooLarge: true };
    const value = new Uint8Array(bytes);
    hash.update(value);
    append(value);
    total = value.byteLength;
  }

  if (pendingLength > 0) chunks.push(pending.subarray(0, pendingLength));

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error: any) {
    return { ok: false, tooLarge: false, reason: String(error?.message ?? error) };
  }
  try {
    return { ok: true, value: parseHostJson(text), rawBodyHash: hash.digest('hex'), byteLength: total };
  } catch (error: any) {
    return { ok: false, tooLarge: false, reason: String(error?.message ?? error) };
  }
}

/**
 * Which of `dirs` this host reports in templatePresence with its rootfs on
 * disk (hasRootfs). The test runs in the database, so only the matching names
 * come back, not the host's whole presence list (~1,100 entries, ~110 KB).
 */
async function materializedTemplateDirs(hostId: string, dirs: string[]): Promise<Set<string>> {
  const unique = [...new Set(dirs)];
  if (!unique.length) return new Set();
  const presence = templatePresenceSql(sql`h.metadata`, sql`h.template_presence`);
  const rows = await db.execute<{ name: string }>(sql`
    SELECT p->>'name' AS name
      FROM ${hosts} h,
           jsonb_array_elements(CASE WHEN jsonb_typeof(${presence}->'templates') = 'array'
                                     THEN ${presence}->'templates' ELSE '[]'::jsonb END) p
     WHERE h.id = ${hostId}
       AND p->'hasRootfs' = 'true'::jsonb
       AND p->>'name' IN (${sql.join(unique.map((d) => sql`${d}`), sql`, `)})`);
  return new Set((rows as unknown as Array<{ name: string }>).map((r) => r.name));
}

// Heartbeat template-warm candidates, cached per region for 60s. This query
// (two correlated subqueries over sandboxes per ready template) was 52% of all
// DB time because it ran on EVERY 5s heartbeat per host — yet it only depends
// on region and the set barely changes. Cache it; the cheap per-host filter
// (alreadyMaterialized/warmed) still runs every beat on the cached rows.
const warmCandCache = new Map<string, { at: number; rows: any[] }>();
async function warmCandidates(region: string | null): Promise<any[]> {
  const key = region ?? '__global__';
  const c = warmCandCache.get(key);
  if (c && Date.now() - c.at < 60_000) return c.rows;
  const rows = (await db.execute(sql`
    SELECT t.id, t.name, t.rootfs_path, t.manifest_s3_key, t.total_size_bytes,
           (SELECT max(s.created_at) FROM sandboxes s WHERE s.template_id = t.id) AS last_used
      FROM templates t
     WHERE t.state = 'ready' AND t.manifest_s3_key IS NOT NULL
       AND (t.region IS NULL OR t.region = ${region})
     ORDER BY t.created_at DESC LIMIT 64
  `)) as any[];
  warmCandCache.set(key, { at: Date.now(), rows });
  return rows;
}

// Pin a host-bound credential to the host id in the URL. A key minted for host
// A (name `host:A`) must not be able to drive /internal/hosts/B/* — otherwise a
// single compromised/leaked host key can poll another host's command queue,
// forge its sandbox state transitions, or poison its heartbeat (fleet-wide
// blast radius). Returns a 403 Response to short-circuit, or null to proceed.
//
// Fail-CLOSED: a host-self route requires the caller's OWN per-host key (minted
// name `host:<id>` → auth.hostId). A key bound to another host, the shared
// ADMIN_TOKEN (auth.hostId null), or any non-host key is rejected. This is what
// makes the host-id binding fully load-bearing now that every host authenticates
// with its own PT_HOST_KEY instead of the shared ADMIN_TOKEN — a compromised
// host can no longer forge another host's state/heartbeat/command queue, and a
// leaked ADMIN_TOKEN can't drive host-self routes at all.
//
// Safe because these routes (state/heartbeat/commands.poll/commands.complete/
// snap-refs/replica-arrived) are ONLY ever called by the host-agent itself;
// no operator or CP-internal flow hits them. The bootstrap /register route is
// NOT guarded (a fresh host has no key yet), so first-registration still works.
function hostSelfGuard(c: any, id: string): Response | null {
  const auth = c.get('auth') as AuthCtx;
  if (auth?.hostId !== id) {
    console.warn(`[host-auth] ${auth?.hostId ?? auth?.apiKeyId ?? 'unattributed'} tried to act as host ${id} (${c.req.path}) — 403`);
    return c.json({ error: 'host credential not authorized for this host id' }, 403);
  }
  return null;
}

// Shape of a client-supplied host id, enforced ONLY on the bootstrap path (the
// one place an untrusted caller names the row it wants to write). Deliberately
// permissive on charset — the live fleet contains both `host_<26 base32>` ids
// from the installers and short hand-picked ones like `h1`/`h2`, and a
// re-registering host must never be locked out by a format we tightened after
// it was named. It exists to bound the length and to keep whitespace, control
// characters, `/` and `:` out of a value that becomes part of a credential
// name, a log line and a URL path segment.
const HOST_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * May a bootstrap token (`htok_`) claim this host id?
 *
 * A bootstrap token is the weakest credential in the system by design: it rides
 * in `curl … | bash` command lines and in `?token=` query strings, which
 * hostBootstrapAuth.ts notes land in Cloudflare/Caddy/access logs. Any holder
 * also names the id it registers — RegisterBody.id is client-supplied. So a
 * leaked-but-unused token used to be enough to re-register an EXISTING host:
 * the upsert rewrites public_ip/internal_ip (repointing that host's preview and
 * app traffic at an attacker box), the register then mints a fresh `pt_live_`
 * key scoped ['host:*'] for the victim id, and that key passes /vsock-cert —
 * whose SAN-IP validation checks the cert against the very IPs the register
 * just rewrote — planting a CA:TRUE anchor in the CP's pinned trust bundle.
 *
 * Reinstall vs. hijack — the distinction this function draws:
 *
 *  - Every legitimate bootstrap register is either a brand-new id, or a host
 *    that has not finished its FIRST install. The one-command installer
 *    pre-allocates the id and POSTs phase='installing' before doing any work,
 *    so by the time the host-agent registers post-reboot the row already
 *    exists at state='installing'. A retried install sits at 'installing' or
 *    (agent registered, self-test never passed) 'verifying'.
 *
 *  - A genuine re-install of an already-registered host does NOT reach here.
 *    The host-agent prefers its persisted per-host key
 *    (/var/lib/platinum/host-api-key — loadHostKey() in main.go) over whatever
 *    ADMIN_TOKEN the freshly-rewritten host.env holds, so it re-registers as
 *    ITSELF and this path never runs. Legacy shared-ADMIN_TOKEN fleets are
 *    likewise unaffected. Both installers are idempotent for that reason and
 *    stay idempotent.
 *
 * Hence: new id → allow. Mid-install id that has never been handed a
 * credential → allow. Anything else → refuse.
 *
 * The one legitimate case this closes is "host id survived, key file did not".
 * That is a credential RE-ISSUE, and it should cost one operator action —
 * revoke the host's key (or delete the host row) — rather than being something
 * a leaked token can do on its own. The 409 body says exactly that.
 *
 * Deliberately NOT keyed on liveness (heartbeat age, state='lost'): those are
 * attacker-influenceable. A host that goes quiet for five minutes must not
 * become re-bootstrappable.
 */
async function bootstrapClaimDenied(id: string): Promise<{ status: 409 | 400; error: string } | null> {
  if (!HOST_ID_SHAPE.test(id)) {
    return { status: 400, error: 'invalid host id: expected 1-64 chars of [A-Za-z0-9._-] starting alphanumeric' };
  }
  const [existing] = await db.select({ state: hosts.state }).from(hosts).where(eq(hosts.id, id)).limit(1);
  if (!existing) return null;                       // fresh id — the normal first install
  // A minted host key means this id has already completed a bootstrap. Matched
  // on the structural api_keys.host_id binding; the legacy `host:<id>` name is
  // still consulted for keys minted before that column existed, but only when
  // the key actually carries a host scope, so an ordinary org key that happens
  // to be NAMED "host:…" cannot be used to block a real install.
  const [liveKey] = await db.select({ id: apiKeys.id }).from(apiKeys).where(and(
    isNull(apiKeys.revokedAt),
    or(
      eq(apiKeys.hostId, id),
      and(eq(apiKeys.name, `host:${id}`), sql`${apiKeys.scopes} @> '["host:*"]'::jsonb`),
    ),
  )).limit(1);
  const midInstall = existing.state === 'installing' || existing.state === 'verifying';
  if (midInstall && !liveKey) return null;
  return {
    status: 409,
    error: `host ${id} is already registered (state=${existing.state}${liveKey ? ', holds a host key' : ''}) — a bootstrap token can only register a new host or finish an in-progress install. To re-issue this host's credential, revoke its api key (or delete the host) first, then re-run the installer.`,
  };
}

/**
 * Re-point a host-agent-computed family at the region the CP considers
 * authoritative.
 *
 * family is `<vendor>-<microarch>-<region>` and gates two things: the
 * scheduler's exact-match placement filter, and migrationCompatReason (which
 * strips the trailing `-<hosts.region>` to recover the microarch). Both break
 * when the family's region suffix disagrees with hosts.region.
 *
 * They disagreed in prod. host-agent resolves `region = envOr("REGION",
 * "fr-par")`, and node-1/node-2 had no REGION in /etc/platinum/host.env — so
 * they silently classified as `amd-siena-fr-par` while sitting in nl-ams. A
 * re-register overwrites family but NOT region, so the mismatch persisted. The
 * effect: node-4 (correctly `amd-siena-nl-ams`) shared no family with the other
 * two, so it could take fresh creates but was excluded from every resume, and
 * migrations between them were refused outright — identical EPYC 8434P hosts,
 * same rack, treated as incompatible silicon.
 *
 * The agent tells us which region it used, so the suffix strip is unambiguous
 * even though microarchs contain dashes themselves (skylake-sp, icelake-sp) and
 * splitting the string would not be.
 *
 * Returns the family unchanged when there is nothing to fix or when the shape
 * isn't recognised — this normalises a known drift, it does not invent labels.
 */
export function familyForRegion(family: string, agentRegion: string, authoritativeRegion: string): string {
  if (!family || !agentRegion || !authoritativeRegion) return family;
  if (agentRegion === authoritativeRegion) return family;
  const suffix = `-${agentRegion}`;
  if (!family.endsWith(suffix)) return family;
  return `${family.slice(0, -suffix.length)}-${authoritativeRegion}`;
}

/** One row a reaper just moved out of a live state, as its own UPDATE returned it. */
type ReapedRow = {
  id: string; prev_state: string; stopped_at: string | Date;
  org_id: string; created_by: string | null;
  cpu: number; ram_mb: number; disk_gb: number; pool: string | null;
};

/**
 * Settle the interval a reaper just ended.
 *
 * A reaper moves running -> failed-start and stamps stopped_at. That is a
 * transition OUT of a compute state, exactly like a host-reported stop — but
 * nothing billed it, so everything since the last 60 s sample was dropped. And
 * dropped for good: the sampler floors the compute base at started_at, which the
 * next /start re-stamps, so no later cycle can ever reach those seconds again.
 * The storage residual went with it, because 'failed-start' is outside the
 * sampler's candidate states entirely.
 *
 * NOT terminal. A failed-start box is still resizable and restartable, so its
 * watermark has to stay open. Re-settling is harmless anyway: finalizeInterval
 * claims the interval by compare-and-swap, so a duplicate heartbeat that re-runs
 * this over an already-settled row writes nothing.
 */
async function flushReapedResidual(rows: ReapedRow[], label: string): Promise<void> {
  if (!rows.length) return;
  const { finalizeInterval, isComputeState, noteDeferredSettlement } = await import('../billingFinalize');
  for (const r of rows) {
    // Two skips with two different reasons — they are not the same set, and the
    // earlier wording claimed the sampler excluded both.
    //
    //   pool:true      Platform inventory, not customer compute. The sampler
    //                  excludes it by exactly this predicate (billing.ts
    //                  candidate query: `(s.metadata->>'pool')::text IS
    //                  DISTINCT FROM 'true'`), so its watermark has never moved
    //                  and one flush would book the whole life of the box.
    //   BUILDER_ORG_ID The sampler does NOT exclude this. `pool` is its only
    //                  exclusion, so a builder-org VM that is not marked
    //                  pool:true is sampled on the normal cadence and its
    //                  watermark does advance; skipping it here drops just the
    //                  residual since the last sample. Accepted because it is
    //                  our own internal org and no customer is billed either
    //                  way — not because the sampler already skipped it.
    if (String(r.pool ?? '') === 'true' || r.org_id === BUILDER_ORG_ID) continue;
    try {
      const flush = await finalizeInterval({
        spec: { sandboxId: r.id, orgId: r.org_id, userId: r.created_by ?? null,
                cpu: r.cpu, ramMb: r.ram_mb, diskGb: r.disk_gb },
        // The instant the transition was WRITTEN, captured by the statement that
        // wrote it. now() here would bill the gap between that write and this
        // call at running rates — the re-read over-bill finalizeInterval exists
        // to make impossible.
        endAt: new Date(r.stopped_at as any),
        // Pre-transition state, from the same statement. A row already 'stopped'
        // when the reaper reached it owes storage only; billing it compute would
        // charge cpu+ram for a guest that was not running.
        computeUntil: isComputeState(r.prev_state),
        terminal: false,
      });
      // A deferral is a LOST interval, not an empty one: nothing was metered and
      // the watermark did not move, but the reap has already happened and the
      // next start re-stamps started_at past it. Counted with every other flush
      // site rather than reading as an ordinary quiet result.
      if (flush.deferred) {
        noteDeferredSettlement(r.id, label);
      } else if (flush.billed) {
        console.log(`[billing] ${label} flush ${r.id} compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                    `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
      }
    } catch (e: any) {
      // Visible and actionable: the savepoint rolled the claim back with the
      // failure, so this is money owed that no later cycle picks up on its own.
      console.error(`[billing] ${label} flush FAILED for ${r.id} — residual unbilled: ${e?.message ?? e}`);
    }
  }
}

// ── Phantom reaper: absence must be SUSTAINED, not observed once ──────────────
//
// The phantom pass below compares the DB's 'running' rows on a host with the
// ownedSandboxes list of the heartbeat being handled. Until 2026-09-16 that was
// the whole test: a row older than 60 s that ONE heartbeat did not list was
// reaped — state flipped to failed-start, capacity released, and the host told
// to kill the VM on its next heartbeat. The error message promised "not in host
// ownedSandboxes for >60s"; nothing measured it.
//
// Prod 2026-09-16 16:46:49, node-5: four sandboxes created at 16:45:24-29,
// booted and guest-ready by 16:45:33, listed by the agent (it registers a VM in
// its map at start and heartbeats every 5 s). One heartbeat's list did not carry
// them; all four live customer VMs were reaped, the host cordoned as a suspected
// hardware reset ("4 lost in one minute"), and node-6 had lost six the same way
// that day. The agent shows no failed heartbeat and no restart — whatever
// produced that one list, one list must never be enough.
//
// So the CP remembers when each sandbox was last LISTED by its host. A candidate
// is a phantom only when it has been absent for PHANTOM_ABSENCE_MS of
// heartbeats. A sandbox the host has NEVER listed gets the same window, counted
// from the first heartbeat that left it out: prod 2026-09-23 (node-5, node-4),
// three freshly created, guest-ready VMs were reaped by ONE heartbeat that
// arrived ~70 s after their create without them, because a never-listed id was
// timed against when the host first started reporting to this process. The
// next beat would have listed each of them; the reap made every later /start
// fail on "read stop-meta". A VM whose process died before the CP ever saw it
// is still caught, one window after it was first missed. In-memory on purpose:
// a CP restart forgets, and the first minute after boot reaps nothing — a
// fail-safe direction for a pass whose false positives kill live VMs.
export const PHANTOM_ABSENCE_MS = 60_000;
const ownedLastListedAt = new Map<string, number>();
const firstMissedAt = new Map<string, number>();
export function phantomsAfterSustainedAbsence(
  candidates: readonly string[], _hostId: string, owned: readonly string[], now: number,
): string[] {
  for (const id of owned) {
    ownedLastListedAt.set(id, now);
    firstMissedAt.delete(id);
  }
  const out: string[] = [];
  for (const id of candidates) {
    const last = ownedLastListedAt.get(id);
    let since = last;
    if (since === undefined) {
      since = firstMissedAt.get(id);
      if (since === undefined) firstMissedAt.set(id, since = now);
    }
    if (now - since >= PHANTOM_ABSENCE_MS) out.push(id);
  }
  // Bound the maps: a fleet of ~30k sandboxes churning all day would otherwise
  // grow them without limit. Entries older than an hour are irrelevant to a 60 s
  // window and safe to drop; a dropped id starts a fresh window.
  for (const m of [ownedLastListedAt, firstMissedAt]) {
    if (m.size > 100_000) {
      for (const [id, t] of m) if (now - t > 3_600_000) m.delete(id);
    }
  }
  return out;
}
export function _resetPhantomTrackingForTests(): void { ownedLastListedAt.clear(); firstMissedAt.clear(); }

// ── The stale list never names a sandbox its own host is booting ──────────────
//
// Prod node-5, 2026-10-29: sandbox.start resumed sbx_01M63SFM… at 13:07:51 and
// was still remounting its volumes when the 13:08:04 beat listed it as stale.
// The agent committed the volumes and killed the VM under the start, which then
// failed with volume_mount_failed.
//
// A row leaves the live set mid-boot on more than one road: a delete accepted
// while the start runs stamps deleted_at at once and queues its sandbox.delete
// behind the start; a CH-death report or a reconciler pass flips it to
// failed-start. Each is answered by something that runs after the boot (the
// queued delete, the boot's own completion, a later beat), and none of them
// needs the VM killed while the host is still building it. So an id with a boot
// command in flight ON THIS HOST is held back and named again on the first beat
// after that command ends. Bounded by the command's own visibility timeout; a
// boot on another host (a restore_from_backup that moved it) shields nothing.
//
// A teardown in flight on this host (sandbox.delete, stop, archive) defers it
// too: that command already makes the final commit of every volume, stops the
// VM and closes the devices, which is all the reap would do. Named alongside
// it, the reap ran a second teardown in parallel: its final commits, taken
// with the guest still up when it began, then tried to freeze a guest the
// delete had already stopped (a vsock that no longer answers, ~9 s per mount)
// and held that mount's close, so the volume read as still being saved and
// refused new mounts with volume_flushing (rig 2026-11-01: 26 s, and 107 s
// with a close timed out at 30 s).
// Kept in step with the agent's own guard (vmLifecycleOps, vmTeardownOps, host-agent).
const STALE_DEFER_OPS = [
  'sandbox.create', 'sandbox.start', 'sandbox.resume', 'sandbox.restore',
  'sandbox.restore_from_backup', 'sandbox.restore_clone', 'sandbox.resize_boot', 'sandbox.clone',
  'sandbox.delete', 'sandbox.stop', 'sandbox.archive',
] as const;
const STALE_DEFER_OPS_SQL = sql.raw(`(${STALE_DEFER_OPS.map(o => `'${o}'`).join(',')})`);

// staleAmong returns the ids in `owned` that are not live rows on this host and
// have no boot command in flight on it. ONE statement, so one snapshot: a
// start's completion commits the command's 'done' and (disprovedVerdict) the
// row's revival to running in the same transaction, and a read split across two
// statements could see the row before it and the command after it, then name a
// VM the control plane now records as running. Ids are unnested rather than
// matched against sandboxes, so a row that was deleted or moved to another host
// is still answered.
//
// Nor is one with GPUs that is down and has no boot or teardown left to run here: a VM it still has is that of a boot
// nobody waits for any more, on GPUs nobody counts (orgPool.ts orgGpusHeld). A sandbox with GPUs never hot-pauses
// (sandboxStopAdmission.ts), so none is meant to be there; without GPUs a stopped one may be hot-paused. Its disk is
// kept and it can start again at any moment, so only an agent with staleReapV (reapsStoppedGpus) is told.
async function staleAmong(hostId: string, owned: string[], reapsStoppedGpus: boolean): Promise<string[]> {
  const arrLit = `{${owned.join(',')}}`;
  // failed-start is NOT live: the host already gave up on that VM (or the
  // phantom reaper marked it). Treating it as live kept a kernel-panicked
  // guest's CH+virtiofsd running for hours on a prod host. The row stays for
  // audit; only the VM gets reaped.
  const rows = await db.execute(sql`
    SELECT o.id,
           EXISTS (SELECT 1 FROM ${hostCommands} hc
                    WHERE hc.sandbox_id = o.id
                      AND hc.host_id = ${hostId}
                      AND hc.status = 'in_progress'
                      AND hc.op IN ${STALE_DEFER_OPS_SQL}) AS booting
      FROM unnest(${arrLit}::text[]) AS o(id)
     WHERE NOT EXISTS (SELECT 1 FROM ${sandboxes} s
                        WHERE s.id = o.id
                          AND s.host_id = ${hostId}
                          AND s.deleted_at IS NULL
                          AND s.state NOT IN ('deleted', 'failed-start')
                          AND NOT (${reapsStoppedGpus}::boolean AND s.gpus > 0 AND s.state IN ('stopped', 'archiving', 'archived') AND NOT EXISTS (
                            SELECT 1 FROM ${hostCommands} hc
                             WHERE hc.sandbox_id = s.id AND hc.host_id = ${hostId} AND hc.finished_at IS NULL
                               AND hc.op IN ${STALE_DEFER_OPS_SQL})))
  `) as any[];
  const booting = rows.filter(r => r.booting === true).map(r => String(r.id));
  if (booting.length) {
    console.log(`[hosts] ${hostId}: stale reap deferred for ${booting.length} sandbox(es) with a boot in flight: `
      + booting.slice(0, 5).join(','));
  }
  const stale = new Set(rows.filter(r => r.booting !== true).map(r => String(r.id)));
  return owned.filter(sid => stale.has(sid));
}

/**
 * The claimed commands this host may still run. Its agent and its cards can have changed since a boot was queued here:
 * an agent that lists no GPUs boots the sandbox without any (scheduler.ts gpuRoom), and one with other cards hands out
 * whichever it has. So a boot with GPUs is checked against the host's list again at every delivery, for being listed and
 * for its gpu_type. One that no longer fits is completed as failed, as if the host had refused it: a first boot and a
 * restore are then placed on another host by the reconciler. A claim without one asks nothing.
 */
async function withholdWrongGpuBoots(hostId: string, claimed: any[]): Promise<any[]> {
  const boots = new Map<string, string | null>();   // command id -> the gpu_type its sandbox asked for
  for (const r of claimed) {
    if (r.sandbox_gpus > 0 && GPU_BOOT_OPS.includes(r.op)) boots.set(r.id, r.sandbox_gpu_type ?? null);
    delete r.sandbox_gpus; delete r.sandbox_gpu_type;   // the claim's, not the host's
  }
  if (!boots.size) return claimed;
  const [h] = await db.select({ gpus: sql`${hosts.metadata}->'gpus'` }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  const listed = HostGpusZ.safeParse(h?.gpus);
  const wrong = claimed.filter((r) => {
    const type = boots.get(r.id);
    return boots.has(r.id) && !(listed.success && listed.data.length > 0 && (!type || hostServesGpuType(h, type)));
  });
  if (!wrong.length) return claimed;
  const asHost = new Hono<{ Variables: { auth: AuthCtx } }>();
  asHost.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId } as AuthCtx); await next(); });
  asHost.route('/', hostsRoute);
  for (const r of wrong) {
    const errorMessage = listed.success && listed.data.length > 0
      ? `gpu_type_mismatch: this host's GPUs are no longer known to be ${boots.get(r.id)}`
      : 'gpu_host_unsupported: this host no longer lists any GPU';
    const res = await asHost.request(`/${hostId}/commands/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        commandId: r.id, status: 'failed', errorMessage,
        // A restore stays 'restoring', which is what re-places it (reconcileRestoringFailures).
        ...(r.op === 'sandbox.restore_from_backup' ? {} : { sandboxStateUpdate: { sandboxId: r.sandbox_id, state: 'failed-start', errorMessage } }),
      }),
    });
    // Not delivered either way: an unfinished one is claimed, and checked, again in 3 s.
    if (!res.ok) console.warn(`[hosts] ${hostId}: refusing ${r.id} (${errorMessage}) answered ${res.status}`);
  }
  return claimed.filter((r) => !wrong.includes(r));
}
const claimRunnable = async (hostId: string, max: number) => withholdWrongGpuBoots(hostId, await claimHostCommands(hostId, max));

export const hostsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/register', async (c) => {
    const body = RegisterBody.parse(await c.req.json());
    // The certificate the CP pins for this host's previews is written only by POST /:id/edge-tls,
    // which validates it and dials it (edgeTls.ts): no registration body (installing or final)
    // sets or replaces it.
    if (body.metadata && typeof body.metadata === 'object') delete (body.metadata as Record<string, unknown>).edgeTls;
    // The CP owns the observed-at timestamp. A heartbeat can refresh liveness
    // but cannot manufacture a post-roll registration generation for the
    // acceptance verifier.
    // Its GPUs are what this agent lists now, or none: an earlier agent's list does not speak for it (scheduler.ts gpuRoom).
    const gpus = HostGpusZ.safeParse(body.metadata.gpus);
    if (gpus.success) body.metadata.gpus = gpus.data; else delete body.metadata.gpus;
    const registrationMetadata: Record<string, unknown> = { ...(body.metadata ?? {}) };
    delete registrationMetadata.agentInstanceId;
    delete registrationMetadata.agentInstanceRegisteredAt;
    if (body.agentInstanceId) {
      registrationMetadata.agentInstanceId = body.agentInstanceId;
      registrationMetadata.agentInstanceRegisteredAt = new Date().toISOString();
    }
    // cpuBurstV (host-agent cpu_burst.go), diskCloneRamV (host-agent restoreVM), railpackV (host-agent
    // build_railpack.go), ownStoreV (host-agent build_store.go), registryLoginV (host-agent registry_login.go), repoTokenV (host-agent repo_token.go),
    // siteFolderV (host-agent build_folder.go) and vmBuildV (host-agent build_vm_room.go) are capabilities that have to be able to fall:
    // an agent rolled back below one registers without it, and a merged key never falls. Dropped here, so only the
    // registering agent's own body sets them (seedBaker.ts hostCanBurst, sandboxes.ts hostBootsDiskCopyAtRam,
    // templates.ts pickHealthyBuildHost).
    const registrationMetadataUpdate = body.agentInstanceId
      ? sql`(COALESCE(${hosts.metadata}, '{}'::jsonb) - 'cpuBurstV' - 'diskCloneRamV' - 'railpackV' - 'ownStoreV' - 'registryLoginV' - 'repoTokenV' - 'siteFolderV' - 'vmBuildV' - 'gpus') || ${JSON.stringify(registrationMetadata)}::jsonb`
      : sql`(COALESCE(${hosts.metadata}, '{}'::jsonb) - 'agentInstanceId' - 'agentInstanceRegisteredAt' - 'cpuBurstV' - 'diskCloneRamV' - 'railpackV' - 'ownStoreV' - 'registryLoginV' - 'repoTokenV' - 'siteFolderV' - 'vmBuildV' - 'gpus') || ${JSON.stringify(registrationMetadata)}::jsonb`;
    const id = body.id ?? `host_${ulid()}`;
    const auth = c.get('auth');
    const bs = auth?.apiKeyId?.startsWith('bootstrap:') ? auth.apiKeyId.slice('bootstrap:'.length) : null;

    // /register was the one host route with no self-guard: it upserts a row
    // keyed by a CLIENT-SUPPLIED id, so an already-registered host could
    // re-register a DIFFERENT host's id and repoint its public_ip — moving
    // that host's preview/app traffic to an attacker-controlled address, or
    // poisoning its capacity. A bootstrap token is still allowed to name a
    // fresh id (that is what it is for) and so is a real operator; a host key
    // may only ever (re-)register itself.
    if (!bs && auth?.role === 'host' && auth.hostId !== id) {
      console.warn(`[host-auth] ${auth.hostId ?? 'unbound'} tried to register host id ${id} — 403`);
      return c.json({ error: 'host credential not authorized for this host id' }, 403);
    }
    // …and the other half: the guard above was skipped ENTIRELY when a
    // bootstrap token was presented, which left `bs` as the one credential that
    // could name any id at all. See bootstrapClaimDenied for the full chain and
    // for why a real re-install never lands here.
    if (bs) {
      const denied = await bootstrapClaimDenied(id);
      if (denied) {
        console.warn(`[host-auth] bootstrap token ${bs} refused for host id ${id} — ${denied.status}`);
        return c.json({ error: denied.error }, denied.status);
      }
    }
    // The host pool this enrollment joins (src/hostPools.ts) — read from the
    // ADMIN-MINTED bootstrap token, never from the request body: which pool a
    // host serves is a placement policy, and a host must not be able to enrol
    // itself into a reserved pool. Applied on first insert only; a re-register
    // never touches hosts.pool (PATCH /v1/admin/hosts/:id/pool owns it after).
    const enrollPool = bs
      ? ((await db.execute(sql`SELECT pool FROM host_bootstrap_tokens WHERE id = ${bs}`)) as any[])[0]?.pool ?? null
      : null;

    // ── Early-install ping ──────────────────────────────────────────────
    // install.sh fires phase='installing' BEFORE doing the heavy bootstrap
    // work, so the operator sees the host appear in the dashboard the
    // moment they paste the curl|bash command — not 5-8 minutes later
    // after the post-reboot host-agent finally registers.
    //
    // This branch does NOT consume the bootstrap token and does NOT mint
    // an api key; it just lands the row with state='installing'. The real
    // register (no `phase`) fires after reboot, transitions installing →
    // verifying, consumes the token, mints the host api key (existing
    // logic below). Re-posting `installing` updates installStage so the
    // dashboard shows "4/10 grub" etc.
    if (body.phase === 'installing') {
      if (!bs) return c.json({ error: 'phase=installing requires bootstrap token' }, 403);
      const md = {
        ...(body.metadata as any ?? {}),
        installStage: body.installStage ?? '',
        installStageAt: new Date().toISOString(),
      };
      await db.insert(hosts).values({
        id,
        region: body.region, zone: body.zone,
        publicIp: body.publicIp, internalIp: body.internalIp,
        ...(enrollPool ? { pool: enrollPool } : {}),
        state: 'installing',
        cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
        gpuTotal: body.gpuTotal,
        lastHeartbeat: new Date(),
        agentVersion: body.agentVersion,
        metadata: md as any,
        provider:           body.provider           ?? '',
        providerInstanceId: body.providerInstanceId ?? '',
        providerRegion:     body.providerRegion     ?? '',
        providerId:         body.providerId         ?? null,
      }).onConflictDoUpdate({
        target: hosts.id,
        // Re-ping during the same install: refresh heartbeat + stage hint,
        // keep specs current (a disk grow during install would be picked up).
        set: {
          publicIp:        body.publicIp,
          internalIp:      body.internalIp,
          cpuTotal:        body.cpuTotal,
          ramTotalMb:      body.ramTotalMb,
          // NEVER BELOW THE MEASURED DISK. Until 2026-09-15 the agent registered
          // its free space as its total, so every restart on a fuller disk
          // lowered this ceiling (node-1: 1,165 GB registered on a 6,940 GB
          // disk, every 20 GB create refused). The agent now sends the size;
          // this keeps an older agent, or any future regression, from
          // shrinking the ceiling below what the heartbeat has measured.
          diskTotalGb:     sql`GREATEST(EXCLUDED.disk_total_gb, COALESCE(${hosts.dataDiskTotalGb}, 0))`,
          lastHeartbeat:   new Date(),
          metadata:        md as any,
          // The re-install replaces metadata, presence included; so too the presence a flag-on
          // beat kept in its own column (hostTemplatePresence.ts). The first beat reports it again.
          templatePresence: null,
        },
      });
      return c.json({ id });
    }

    // ── Normal register (post-reboot, host-agent boot) ───────────────────
    // Bootstrap-token-authed registers are FIRST-TIME inserts from a brand-
    // new host. We park them at state='verifying' so the scheduler doesn't
    // hand them sandboxes before the host-agent finishes self-test + flips
    // itself to 'ready' via /state. ADMIN_TOKEN registers (CP-local
    // host-agent, manual provisioning) land 'ready' as before.
    const initialState = bs ? 'verifying' : 'ready';
    await db.insert(hosts).values({
      id,
      region: body.region, zone: body.zone,
      publicIp: body.publicIp, internalIp: body.internalIp,
      ...(enrollPool ? { pool: enrollPool } : {}),
      state: initialState,
      cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
      gpuTotal: body.gpuTotal,
      lastHeartbeat: new Date(),
      agentVersion: body.agentVersion,
      metadata: registrationMetadata as any,
      secretPolicyV:      body.secretsV           ?? 0,
      casTrashV:          body.casTrashV          ?? 0,
      unarchiveRefsV:     body.unarchiveRefsV     ?? 0,
      provider:           body.provider           ?? '',
      providerInstanceId: body.providerInstanceId ?? '',
      providerRegion:     body.providerRegion     ?? '',
      providerId:         body.providerId         ?? null,
      family:             body.family             ?? '',
      guestKernel:        normalizeGuestKernel(body.guestKernel),
    }).onConflictDoUpdate({
      target: hosts.id,
      set: {
        // An EMPTY address never overwrites a known one. A host that could not
        // learn its public IP at boot (PUBLIC_IP unset, one failed 5 s detection
        // call) registers with '' — and used to blank the address the row
        // already had, after which its vsock cert failed (SAN not within the
        // registered IPs) and the fleet deploy's read-back gate found 0 rows
        // for the host. Measured on the dev fleet 2026-09-05 12:30Z.
        publicIp: sql`CASE WHEN ${body.publicIp ?? ''}::text = '' THEN ${hosts.publicIp} ELSE ${body.publicIp ?? ''}::text END`,
        internalIp: sql`CASE WHEN ${body.internalIp ?? ''}::text = '' THEN ${hosts.internalIp} ELSE ${body.internalIp ?? ''}::text END`,
        cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: sql`GREATEST(EXCLUDED.disk_total_gb, COALESCE(${hosts.dataDiskTotalGb}, 0))`,
        gpuTotal: body.gpuTotal,
        // Transition installing → verifying when host-agent finally
        // registers post-reboot. Other states (ready/draining/quarantined)
        // are preserved — don't bounce a busy host back to verifying just
        // because the host-agent restarted.
        state: sql`CASE WHEN ${hosts.state} = 'installing' THEN ${initialState}::text ELSE ${hosts.state} END`,
        agentVersion: body.agentVersion,
        lastHeartbeat: new Date(),
        // MERGE metadata instead of replacing it. Heartbeats write live
        // stats (cpu_used_pct, s3Configured, …) into this JSON; a re-
        // register (every host-agent restart, i.e. every fleet deploy)
        // used to REPLACE the blob with the register payload, which has
        // no cpu_used_pct — and reserveCapacity treats a missing
        // cpu_used_pct as 100% busy (fail-closed COALESCE). Net effect:
        // a ~5 s window after every agent restart where EVERY /start and
        // create on the host 503'd "saturated" (caught live 2026-06-13 by
        // the stop/start gate's restart-survival test). jsonb || keeps
        // body keys authoritative while preserving heartbeat-owned keys.
        metadata: registrationMetadataUpdate,
        // REPLACED, never merged, and written even when absent (⇒ 0). This is
        // the one field on this row that has to be able to fall: a host rolled
        // back to a binary without the org-secret datapath re-registers on
        // restart, and anything that preserved the old value would keep the
        // scheduler placing credentials on a host that will put the literal
        // placeholder on the wire. The heartbeat refreshes it every 5 s from
        // the same field.
        secretPolicyV: body.secretsV ?? 0,
        // Same rule, same reason: REPLACED and written even when absent. An
        // agent rolled back to a binary whose materializer cannot read
        // chunks-trash/ must stop the sweep, and a preserved value would let it
        // keep moving chunks somewhere that host will never look.
        casTrashV: body.casTrashV ?? 0,
        // Same rule again: REPLACED, written even when absent. A rolled-back
        // agent that can no longer rebuild from refs must stop the tarball
        // reaper within one beat, because what it deletes is unrecoverable.
        unarchiveRefsV: body.unarchiveRefsV ?? 0,
        // REPLACED, written even when absent (⇒ NULL = unknown = compatible): a
        // re-staged guest kernel must stop matching the old one at once, and an
        // agent that cannot read its vmlinux must not keep a stale claim.
        guestKernel: normalizeGuestKernel(body.guestKernel),
        // Family only overwrites on register when the new value is
        // non-empty. A host-agent that fails to classify its CPU sends
        // '' — we don't want that to wipe a previously-stored family
        // out of the row. Empty → keep what we have.
        ...(body.family ? { family: body.family } : {}),
        ...(body.provider           ? { provider:           body.provider }           : {}),
        ...(body.providerInstanceId ? { providerInstanceId: body.providerInstanceId } : {}),
        ...(body.providerRegion     ? { providerRegion:     body.providerRegion }     : {}),
        ...(body.providerId         ? { providerId:         body.providerId }         : {}),
      },
    });
    // A host with a direct-routing name that came back on a new address: its A record follows now,
    // not at its next certificate check (directCert.ts followHostAddress). Background, never fatal;
    // one region_state read when the host has no direct name.
    if (body.publicIp) {
      void import('../directCert').then(({ followHostAddress }) => followHostAddress(id))
        .catch((e) => console.error(`[direct-cert] ${id}: address follow failed: ${(e as Error).message}`));
    }
    // Surface a host that registered into a region we don't recognise. The
    // agent defaults REGION to "fr-par" when unset, so a mis-provisioned or
    // legacy host can claim a region it isn't in — which silently mis-places
    // workloads and splits the snapshot-compat family. host-install.sh now
    // refuses to install without an explicit region; this catches everything
    // that predates it, or that registers by some other path. Logged, not
    // rejected: refusing the registration would strand a host that is otherwise
    // healthy, and the family normalisation below already contains the damage.
    if (body.region && !isKnownDatacenter(body.region) && !isPublicRegion(body.region)) {
      console.warn(
        `[hosts] ${id} registered with region='${body.region}', which is not a known datacenter ` +
        `or public region — it will not match region-scoped placement. Check PROVIDER_REGION/REGION on that host.`,
      );
    }
    // Keep the family's region suffix pinned to the row's authoritative region.
    // See familyForRegion above: the agent defaults REGION to "fr-par" when it
    // is unset, and a re-register overwrites family but not region, so a host
    // can silently classify into a region it is not in and stop sharing a
    // family with its own rack-mates. Only fires on the drift case.
    if (body.family && body.region) {
      const [cur] = await db.select({ region: hosts.region, family: hosts.family })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      const fixed = familyForRegion(body.family, body.region, cur?.region ?? '');
      if (cur && fixed !== cur.family) {
        console.warn(
          `[hosts] ${id} reported region=${body.region} family=${body.family} but its region is ` +
          `${cur.region} — storing family=${fixed} so scheduling and migration still match its rack-mates`,
        );
        await db.update(hosts).set({ family: fixed }).where(eq(hosts.id, id));
      }
      // A region DISAGREEMENT is worth surfacing even when the normalisation
      // above is a no-op, because the stored region wins and the operator may
      // be the one who is right.
      //
      // PROD 2026-08-05: .125 registered from AMS-2 as fr-par (REGION unset →
      // the agent's old default), so hosts.region was persisted as fr-par. After
      // REGION was corrected on the box, the agent re-registered reporting
      // eu-west — and this path dutifully rewrote its family BACK to
      // amd-siena-fr-par, because the stale stored region outranks the host.
      // Nothing surfaced but a console line nobody reads, and the host stayed
      // snapshot-incompatible with its own rack-mates until it was fixed by
      // hand. Correcting a host is an admin region edit; this at least makes the
      // disagreement visible instead of silently re-breaking it.
      if (cur && cur.region && body.region && cur.region !== body.region) {
        recordHostEvent({
          hostId: id,
          kind: 'host_region_mismatch',
          severity: 'warn',
          message: `host reports region=${body.region} but the CP has region=${cur.region} — family pinned to ${fixed}. ` +
                   `If the host is right, update hosts.region (the stored value wins).`,
          context: { agentRegion: body.region, storedRegion: cur.region, agentFamily: body.family, storedFamily: fixed },
          dedupeWithinMinutes: 60,
        });
      }
    }
    if (bs) {
      // Consume the bootstrap token ATOMICALLY — claim it only if still unused.
      // authenticate() checks used_at, but that read is separated from this
      // write, so N concurrent registers with the same valid htok_ could all
      // pass the check and each mint a host key (one leaked bootstrap token →
      // unbounded admin keys). The conditional UPDATE...WHERE used_at IS NULL
      // RETURNING lets exactly one register win; the losers skip minting.
      const claim = await db.execute(sql`
        UPDATE host_bootstrap_tokens SET used_at = NOW(), used_by_host_id = ${id}
         WHERE id = ${bs} AND used_at IS NULL RETURNING id`);
      if (!(claim as any[]).length) {
        // Token already consumed by a concurrent register — host is upserted,
        // but we do NOT mint a second key. The winner's response carried it.
        return c.json({ id });
      }
      // The winning claim is the enrollment: make sure the row is in the
      // token's pool even when it was first inserted by a path that did not
      // carry it (an installing-phase ping minted before the column existed).
      if (enrollPool) await db.update(hosts).set({ pool: enrollPool }).where(eq(hosts.id, id));
      // Mint a pt_live_… key scoped to this host. Same token shape the rest
      // of the CP issues, so authenticate() recognises it without any new
      // code path. Returned exactly once in the response — host-agent must
      // persist it to /var/lib/platinum/host-api-key.
      const keyId = `key_${ulid()}`;
      const pub = b32(8).toLowerCase();
      const sec = b32(32).toLowerCase();
      const token = `pt_live_${pub}_${sec}`;
      const prefix = `pt_live_${pub}`;
      const hash = await sha256Hex(token);
      await dbGlobal.insert(apiKeys).values({
        id: keyId,
        orgId: await getAdminOrgId(),
        userId: null,
        prefix, hash,
        scopes: ['host:*'],
        name: `host:${id}`,
        // The structural binding authenticate() reads to populate AuthCtx.hostId
        // (and hence everything hostSelfGuard pins). `name` is kept only so
        // existing dashboards/queries that display it are unchanged.
        hostId: id,
      });
      return c.json({ id, api_key: token });
    }
    return c.json({ id });
  })

  // Auto-trust a host's self-signed vsock-rpc cert (CA:TRUE) so the CP can
  // TLS-dial its :18048 RPC endpoint. The one-command installer POSTs the cert
  // it just generated, authed with the single-use bootstrap token (the host has
  // no per-host key yet — that's minted at /register post-reboot). Appending to
  // the CA bundle + reloadVsockProxyTLS() makes the RUNNING CP trust the host
  // LIVE: the next 30s reachability probe flips it schedulable with NO CP
  // restart. Replaces the manual "cat >> vsock-ca.pem" + restart hand-off the
  // old host-install.sh required (and the served installer skipped, leaving
  // one-command hosts registered-but-unschedulable).
  .post('/:id/vsock-cert', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const isBootstrap = auth?.apiKeyId?.startsWith('bootstrap:');
    if (!isBootstrap) { const g = hostSelfGuard(c, id); if (g) return g; } // bootstrap OR the host's own key
    else {
      // A bootstrap token may only plant a trust anchor for a host it could
      // also register — i.e. one still mid-install with no credential of its
      // own. Without this, the register-hijack chain had a second entrance:
      // even with /register locked down, a leaked token could post a CA:TRUE
      // cert for an ESTABLISHED host, and the SAN-IP check below would pass
      // for anything on that host's registered IPs.
      //
      // The install-time POST (setup-vsock-rpc.sh, stage 5c) runs while the row
      // is state='installing' — created by the installer's phase='installing'
      // announce moments earlier — so the normal path is untouched. Every
      // later publish is the host-agent's own republishVsockCert(), which
      // authenticates with the host's key and takes the hostSelfGuard branch
      // above; that is also what re-establishes trust on a re-install, so a
      // refusal here self-heals on the next agent boot.
      const denied = await bootstrapClaimDenied(id);
      if (denied) {
        console.warn(`[host-auth] bootstrap token refused vsock-cert for host id ${id} — ${denied.status}`);
        return c.json({ error: denied.error }, denied.status);
      }
    }
    const caPath = vsockCaPath();
    if (!caPath) return c.json({ error: 'CP has no PT_VSOCK_PROXY_CA configured' }, 503);
    const pem = (await c.req.text()).trim();
    // Exactly one cert per request — a multi-cert payload would smuggle extra
    // (unvalidated) trust anchors past the single CA:TRUE check below.
    if ((pem.match(/-----BEGIN CERTIFICATE-----/g) || []).length !== 1) {
      return c.json({ error: 'exactly one PEM certificate per request' }, 400);
    }
    const { X509Certificate } = await import('node:crypto');
    let x509: InstanceType<typeof X509Certificate>;
    try { x509 = new X509Certificate(pem); }
    catch { return c.json({ error: 'invalid PEM certificate' }, 400); }
    // Must be a self-signed CA:TRUE cert — a CA:FALSE cert is silently rejected by
    // Bun's TLS client ("self-signed certificate"), the ~3-week waw-3 footgun.
    if (!x509.ca) return c.json({ error: 'cert must be basicConstraints critical,CA:TRUE — the CP pins each host cert as its own trust anchor' }, 400);
    // Bind the trust anchor to the host id: its SAN IPs must all be IPs this host is
    // actually registered on. Without this, any bootstrap-token holder could plant a
    // trust anchor for an arbitrary IP.
    const [hostRow] = await db.select({ publicIp: hosts.publicIp, internalIp: hosts.internalIp })
      .from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!hostRow) return c.json({ error: 'unknown host id' }, 404);
    const allowedIps = new Set([hostRow.publicIp, hostRow.internalIp, '127.0.0.1'].filter(Boolean));
    const sanIps = (x509.subjectAltName ?? '').split(',').map((s) => s.trim())
      .filter((s) => s.startsWith('IP Address:')).map((s) => s.slice('IP Address:'.length).trim());
    if (sanIps.length === 0 || !sanIps.every((ip) => allowedIps.has(ip))) {
      return c.json({ error: `cert SAN IPs ${JSON.stringify(sanIps)} are not all within this host's registered IPs` }, 400);
    }
    const fs = await import('node:fs/promises');
    // Append EXACTLY the validated cert (re-serialized) — never raw request bytes, so
    // nothing outside the CA:TRUE + SAN-checked cert can reach the trust bundle.
    const block = x509.toString().trim();
    const existing = await fs.readFile(caPath, 'utf8').catch(() => '');
    if (!existing.includes(block)) {
      await fs.appendFile(caPath, (existing && !existing.endsWith('\n') ? '\n' : '') + block + '\n');
    }
    const { reloadVsockProxyTLS } = await import('../invmAgent');
    reloadVsockProxyTLS(); // running CP re-reads the CA on next dial → host trusted live
    return c.json({ id, trusted: true });
  })

  // Set host state (drain, quarantine, ready). Scheduler skips non-ready hosts.
  .post('/:id/state', async (c) => {
    const auth = c.get('auth');
    // 'host' too: this is a host-agent call (self-test -> ready, capability
    // probe -> quarantined). hostSelfGuard below pins it to its own id.
    if (auth.role !== 'admin' && auth.role !== 'host') return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = (await c.req.json()) as { state: string };
    if (!['ready', 'draining', 'quarantined', 'gone'].includes(body.state)) {
      return c.json({ error: 'invalid state' }, 400);
    }
    // A host may DEGRADE itself (capability probe -> quarantined) but must never
    // PROMOTE itself out of a state an operator set. host-agent posts
    // {"state":"ready"} at the end of runSelfTestAndMarkReady, which runs on
    // EVERY process start — so without this guard a reboot, a crash-loop
    // restart, or a routine fleet host-roll silently un-quarantines a box a
    // human pulled out of service. Proven live 2026-08-06 on the dev fleet:
    // quarantine -> systemctl restart platinum-host-agent -> 'ready' in 12s,
    // no operator action and no signal anywhere.
    //
    // The heartbeat path next door already preserves exactly these two states
    // (the CASE in POST /:id/heartbeat, whose comment states the invariant);
    // this sibling path is where it was missing. Answer 200 with the state that
    // actually holds rather than an error — the agent must not crash-loop just
    // because its promotion was declined.
    if (auth.role === 'host' && body.state === 'ready') {
      // ONE conditional statement, never a read followed by a write. A SELECT
      // that decides and an UPDATE that acts leave a window in between, and an
      // operator quarantine landing in that window is still clobbered by the
      // host's promotion — which is the whole bug. The predicate travels in the
      // WHERE, so the database decides and there is no window.
      //
      // The one quarantine a host may lift is its OWN: the capability probe
      // quarantines on a runtime failure (a full data disk fails its write
      // test) and posts ready once the probe passes again. Without this a
      // transient ENOSPC left the host out of rotation until a human noticed.
      //
      // The allowed starting states live in hostState.ts and are judged on the
      // EFFECTIVE state: a host that went 'lost' while quarantined is still
      // quarantined, so a self-test after a power-on cannot launder it to ready.
      // 'gone' is not a starting state either: a retired row stays retired.
      const promoted = await transitionHost(db, id, 'ready', {
        from: HOST_REPORTED_TRANSITIONS.ready,
        orSelfQuarantined: true,
        metadata: sql`COALESCE(${hosts.metadata}, '{}'::jsonb) - 'selfQuarantined'`,
      });
      if (promoted) return c.json({ id, state: promoted });
      // Matched no row: the host is either absent or in an operator-set state.
      // This read feeds only the RESPONSE — the decision already happened
      // atomically above — so a stale value here cannot produce a wrong write.
      const [cur] = await db.select({ state: hosts.state })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (!cur) return c.json({ error: 'host not found' }, 404);
      console.log(`[hosts] ${id} self-reported ready; keeping operator-set state=${cur.state}`);
      return c.json({ id, state: cur.state, ignored: 'operator-set state preserved' });
    }
    if (auth.role === 'host' && body.state === 'quarantined') {
      // Mark the quarantine as the host's own so its recovery above may lift
      // it, unless the host is already quarantined (an operator's quarantine
      // must stay the operator's). A self-quarantine must never become a way
      // out of an operator's state, so it is refused over a drain, and over
      // 'gone', which it used to overwrite and so resurrect a retired row.
      const quarantined = await transitionHost(db, id, 'quarantined', {
        from: HOST_REPORTED_TRANSITIONS.quarantined,
        metadata: sql`CASE WHEN ${effectiveHostState()} = 'quarantined' THEN ${hosts.metadata}
          ELSE COALESCE(${hosts.metadata}, '{}'::jsonb) || '{"selfQuarantined": true}'::jsonb END`,
      });
      if (quarantined) return c.json({ id, state: quarantined });
      const [cur] = await db.select({ state: hosts.state })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (!cur) return c.json({ error: 'host not found' }, 404);
      // 409, not 200: the agent marks itself quarantined on any success and
      // stops re-posting, so a declined quarantine must look declined. It
      // retries on its 30 s probe cycle, which is what we want once the
      // operator state is lifted.
      console.log(`[hosts] ${id} self-reported quarantined; keeping operator-set state=${cur.state}`);
      return c.json({ error: `host is ${cur.state}; a host may not quarantine itself from it`, state: cur.state }, 409);
    }
    // 'draining' and 'gone' are operator decisions about the machine. The
    // host's own credential used to be able to drain or retire itself here.
    if (auth.role === 'host') {
      return c.json({ error: `a host may only report ready or quarantined, not ${body.state}` }, 403);
    }
    await db.update(hosts).set({ state: body.state }).where(eq(hosts.id, id));
    return c.json({ id, state: body.state });
  })

  .post('/:id/heartbeat', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    // The address this host's authenticated heartbeat arrives from: the only one the direct
    // listeners exempt for it (directFleet.ts), never the address it reports about itself.
    void import('../directFleet').then(({ noteHostAddress }) => noteHostAddress(id, clientIp(c.req.raw.headers))).catch(() => {});
    const body = parseHostHeartbeatBody(await c.req.json(), id);
    if (body.heldCommands) void failVolCommandsOfDeadAgent(id, body.heldCommands);
    // Detect the lost → ready transition BEFORE the UPDATE so we can record
    // a host_recovered event with the precise duration we were down. Read
    // before mutate; the timestamp comparison is on the freshly-updated row.
    const [prevStateRow] = await db.select({ state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, region: hosts.region, regionalCacheEnabled: hosts.regionalCacheEnabled })
      .from(hosts).where(eq(hosts.id, id)).limit(1);
    // Auto-revert from 'lost' on a fresh heartbeat. Reconciler step 0 flips
    // hosts.state → 'lost' after 5 min of silence; without this the operator
    // has to manually un-lost the host once it comes back. 'draining' and
    // 'quarantined' are operator-set states and stay sticky — only 'lost'
    // is automatic-and-thus-auto-revertable. Sticky includes a spell in
    // 'lost': the demotion records the operator state it displaced and this
    // restores it (hostState.ts). It used to restore 'ready', so a box
    // quarantined for an RMA rejoined scheduling the moment it was powered on.
    const upd: any = {
      lastHeartbeat: new Date(),
      state: stateOnHeartbeat(),
    };
    // host_recovered event on the lost → ready transition. Fired AFTER the
    // UPDATE lands (deferred to bottom of handler) so the row is committed
    // before we log. Capturing the previous row state here so we know to
    // emit one even if the bottom of the handler is interrupted.
    const wasLost = prevStateRow?.state === 'lost';
    if (body.cpuAllocated !== undefined) upd.cpuAllocated = body.cpuAllocated;
    if (body.ramAllocatedMb !== undefined) upd.ramAllocatedMb = body.ramAllocatedMb;
    if (body.diskAllocatedGb !== undefined) upd.diskAllocatedGb = body.diskAllocatedGb;
    // Snapshot-compatibility family — heartbeat path is the in-place
    // upgrade route for hosts that registered before this column
    // existed. Only writes when the current value is empty so the
    // /register write stays authoritative on bootstrap AND an
    // operator override (manual UPDATE for testing a new taxonomy)
    // doesn't get silently overwritten by the next tick.
    //
    // Deliberately NOT "adopt whatever the host reports": the beat carries no
    // region, so it cannot run familyForRegion(), and blindly taking body.family
    // would undo that normalisation on the very next tick — re-breaking the
    // 2026-08-03 fix every 5 seconds. Region disagreement is resolved at
    // /register, where both regions are in hand.
    if (body.family && body.family !== '') {
      upd.family = sql`CASE WHEN family = '' THEN ${body.family}::text ELSE family END`;
    }
    // ── Org-secret datapath capability ───────────────────────────────────────
    //
    // hosts.secret_policy_v, written from the beat itself, on EVERY beat.
    //
    // It is a column and not a metadata key, unlike netPolicyV, for two reasons
    // that only apply to this field. First, it must be able to go DOWN: a host
    // rolled back to a binary without the datapath sends no `secretsV`, and a
    // value that only ever merges upward (which is what jsonb || and the
    // read-modify-write below both do) would keep the fleet placing credentials
    // on it. `?? 0` here is the rollback path, and it lands within one beat.
    // Second, hosts.metadata has two concurrent writers on this handler alone,
    // so a key there can be resurrected by a racing merge; a scalar column in
    // the same UPDATE as last_heartbeat cannot.
    //
    // Unconditional and outside the metadata branch below, so a beat that
    // carries nothing else still refreshes it.
    upd.secretPolicyV = body.secretsV ?? 0;

    // ── CAS quarantine reader capability ─────────────────────────────────────
    //
    // hosts.cas_trash_v, same treatment and for the same reason: a column, from
    // the beat itself, on EVERY beat, absent ⇒ 0.
    //
    // What reads it is the S3 chunk sweep, which moves chunks it believes are
    // unreferenced into chunks-trash/ rather than deleting them. That is only
    // reversible for a host that knows to look there. This field is how the
    // sweep finds out, and it has to be able to fall: a host rolled back to an
    // agent without the fallback would otherwise keep a stale `1` on its row
    // and the sweep would go on moving chunks out from under it.
    upd.casTrashV = body.casTrashV ?? 0;

    // ── Unarchive-from-refs reader capability ────────────────────────────────
    //
    // hosts.unarchive_refs_v, same treatment and the same reason, with a
    // sharper blast radius: the quarantine sweep MOVES a chunk and the tarball
    // reaper DELETES the only copy of an archived sandbox. Absent => 0 on every
    // beat, so a rollback stops the reaper rather than stranding it.
    upd.unarchiveRefsV = body.unarchiveRefsV ?? 0;

    // ── Guest kernel ─────────────────────────────────────────────────────────
    // hosts.guest_kernel, from the beat itself, on EVERY beat, absent ⇒ NULL.
    // Placement matches it against templates.guest_kernel (guestKernel.ts), so it
    // has to follow a host that re-stages its kernel, in either direction.
    upd.guestKernel = normalizeGuestKernel(body.guestKernel);

    // ── Volumes v1 capability ────────────────────────────────────────────────
    // Same discipline: columns, every beat, absent ⇒ 0 / null, so a rollback
    // stops mounts and gateway work landing here within one beat.
    upd.volV = body.volV ?? 0;
    upd.volConfigFingerprint = body.volConfigFingerprint ?? null;
    upd.volL1Bytes = body.volL1Bytes === undefined ? null : Math.floor(body.volL1Bytes);
    upd.volL1MaxBytes = body.volL1MaxBytes === undefined ? null : Math.floor(body.volL1MaxBytes);
    upd.volOverlayBytes = body.volOverlayBytes === undefined ? null : Math.floor(body.volOverlayBytes);

    if (body.agentVersion !== undefined) upd.agentVersion = body.agentVersion;
    // A GPU that could not be reset leaves what the scheduler may place on.
    if (body.gpuTotal !== undefined) upd.gpuTotal = body.gpuTotal;

    // Only stamp reported_at when this beat actually carried a measurement.
    // An agent that STOPS reporting must go stale (and be refused) rather than
    // keep a last-known-good free figure forever — the same failure mode the
    // cpu_used_pct `else delete` below exists to prevent.
    if (body.dataDiskFreeGb !== undefined && body.dataDiskTotalGb !== undefined) {
      upd.dataDiskFreeGb = body.dataDiskFreeGb;
      upd.dataDiskTotalGb = body.dataDiskTotalGb;
      upd.dataDiskReportedAt = new Date();
    }

    // The mounts' dirty bytes and the single-writer mounts' unsaved age, onto
    // their rows (dirty_bytes, root_disk.unsaved_age_s). Off the beat's
    // critical path: a slow update never fails or delays the heartbeat, and
    // one still running from an earlier beat skips this one's.
    if (Array.isArray(body.volSave)) {
      const { startHostVolSave } = await import('../vol/hostApi');
      startHostVolSave(id, body.volSave, body.volSaveAll === true);
    }

    // Live host-CPU%/load (one float each) — stashed in metadata to avoid a
    // schema migration while we shake the numbers out in prod. Move to
    // first-class columns once we wire alerting / scheduler-refusal on them.
    if (body.runnerKinds !== undefined || body.cpuUsedPct !== undefined || body.ioPressurePct !== undefined || body.memUsedPct !== undefined || body.vmSliceMemPct !== undefined || body.loadAvg1 !== undefined || body.templatePresence !== undefined || body.warmedTemplates !== undefined || body.diskUsage !== undefined || body.cpuStealPct !== undefined || body.snapshotTemplates !== undefined || body.s3Configured !== undefined || body.regionalCache !== undefined || body.peering !== undefined || body.cpuModel !== undefined || body.cpuFeatures !== undefined || body.kernelRelease !== undefined || body.cgroupIsolation !== undefined || body.agentInstanceId !== undefined || body.snapRepushV !== undefined || body.forkKeepMemoryV !== undefined || body.chPrefaultHoleAware !== undefined || body.templatePageCacheV !== undefined || body.vmBuildV !== undefined || body.volUnflushed !== undefined || body.volPrewarmV !== undefined || body.volChunkV !== undefined || body.sharedfsV !== undefined || body.sharedfsHealth !== undefined || body.volConvertV !== undefined || body.volRedactV !== undefined || body.volRecipeSpansV !== undefined || body.volV !== undefined || body.guestIPv6 !== undefined || body.guestInput !== undefined || body.floodGuard !== undefined || body.gpus !== undefined) {
      // Everything but templatePresence: ~1,100 entries, ~110 KB of JSON per
      // prod host, which this read shipped from the database on every beat
      // (~75 KB/s of PlanetScale egress across the fleet, 2026-11-05) only to
      // compare it below. Without it in `before`, a beat that carries
      // templatePresence always writes it, which costs nothing extra: the
      // stamps this handler sets on every beat (cpu_used_at, templatePresenceAt)
      // already rewrite the whole jsonb value each time. A beat that does not
      // carry it leaves the stored value alone (it is in neither `md` nor
      // `removed`).
      const [cur] = await db.select({ md: sql<Record<string, unknown> | null>`${hosts.metadata} - 'templatePresence'` })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      const md: any = { ...(cur?.md ?? {}) };
      let presenceToColumn = false;
      if (body.agentInstanceId !== undefined) md.agentInstanceId = body.agentInstanceId;
      if (body.s3Configured !== undefined) md.s3Configured = body.s3Configured;
      // Heartbeat-owned and able to go down: a rolled-back agent omits it.
      if (body.volPrewarmV !== undefined) md.volPrewarmV = body.volPrewarmV;
      else if (body.volV !== undefined) delete md.volPrewarmV;
      // A host that stops running the shared-volume client stops being sent shared mounts.
      if (body.sharedfsV !== undefined) md.sharedfsV = body.sharedfsV;
      else if (body.volV !== undefined) delete md.sharedfsV;
      if (body.sharedfsHealth !== undefined) md.sharedfsHealth = body.sharedfsHealth;
      else if (body.volV !== undefined) delete md.sharedfsHealth;
      // The same for format 2: a host rolled back to a binary that cannot
      // read chunked blocks must stop being placed format 2 volumes at once.
      if (body.volChunkV !== undefined) md.volChunkV = body.volChunkV;
      else if (body.volV !== undefined) delete md.volChunkV;
      if (body.volConvertV !== undefined) md.volConvertV = body.volConvertV;
      else if (body.volV !== undefined) delete md.volConvertV;
      if (body.volRedactV !== undefined) md.volRedactV = body.volRedactV;
      else if (body.volV !== undefined) delete md.volRedactV;
      if (body.volRecipeSpansV !== undefined) md.volRecipeSpansV = body.volRecipeSpansV;
      else if (body.volV !== undefined) delete md.volRecipeSpansV;
      // Heartbeat-owned, and it must be able to go DOWN as well as up: a host
      // that stops advertising a runner has to stop attracting that runtime's
      // work. The merge below writes only what changed, so a stable value is a
      // no-op every beat.
      if (body.runnerKinds !== undefined) md.runnerKinds = body.runnerKinds;
      if (body.regionalCache !== undefined) {
        md.regionalCache = body.regionalCache;
        md.regionalCacheAt = new Date().toISOString();
      }
      // Host can re-push a stopped sandbox's memory image on request (snapRepush.ts).
      if (body.snapRepushV !== undefined) md.snapRepushV = body.snapRepushV;
      // Able to go down like volPrewarmV: an agent rolled back past keepForkMemory omits it.
      if (body.forkKeepMemoryV !== undefined) md.forkKeepMemoryV = body.forkKeepMemoryV;
      else if (body.volV !== undefined) delete md.forkKeepMemoryV;
      // The same rule: an agent rolled back past durable snapshots omits it, and must stop getting them.
      if (body.durableSnapshotsV !== undefined) md.durableSnapshotsV = body.durableSnapshotsV;
      else if (body.volV !== undefined) delete md.durableSnapshotsV;
      if (body.chPrefaultHoleAware !== undefined) md.chPrefaultHoleAware = body.chPrefaultHoleAware;
      // Heartbeat-owned and able to go down, like volPrewarmV: the seed baker
      // re-bakes a browser snapshot lacking the page-cache mark only on a host
      // that has it (seedBaker.ts pageCacheRebakeStep).
      if (body.templatePageCacheV !== undefined) md.templatePageCacheV = body.templatePageCacheV;
      else if (body.volV !== undefined) delete md.templatePageCacheV;
      if (body.guestIPv6 !== undefined) md.guestIPv6 = body.guestIPv6;
      // Absent (an older agent) leaves the last value alone; null clears it.
      if (body.guestInput !== undefined) {
        if (body.guestInput === null) { delete md.guestInput; delete md.guestInputAt; }
        else {
          md.guestInput = body.guestInput;
          md.guestInputAt = new Date().toISOString();
        }
      }
      if (body.floodGuard !== undefined) {
        if (body.floodGuard === null) { delete md.floodGuard; delete md.floodGuardAt; }
        else {
          md.floodGuard = body.floodGuard;
          md.floodGuardAt = new Date().toISOString();
        }
      }
      if (body.volUnflushed !== undefined) {
        const { volUnflushedList } = await import('../vol/hostApi');
        md.volUnflushed = volUnflushedList(body.volUnflushed ?? [], md.volUnflushed);
      }
      if (body.peering !== undefined) {
        md.peering = body.peering;
        md.peeringAt = new Date().toISOString();
      }
      if (body.cpuModel     !== undefined) md.cpuModel     = body.cpuModel;
      if (body.cpuFeatures  !== undefined) md.cpuFeatures  = body.cpuFeatures;
      if (body.kernelRelease !== undefined) md.kernelRelease = body.kernelRelease;
      // Per-VM cgroup isolation. Recorded always; enforced only when
      // PT_REQUIRE_CGROUP_ISOLATION=1 (default off: report first, flip the CP
      // env var after a day of fleet data — flipping back needs no host touch).
      if (body.cgroupIsolation !== undefined) {
        md.cgroupIsolation   = body.cgroupIsolation;
        md.cgroupIsolationAt = new Date().toISOString();
      }
      const cgDecision = cgroupIsolationCordon(
        md, body.cgroupIsolation, process.env.PT_REQUIRE_CGROUP_ISOLATION === '1',
      );
      for (const [k, v] of Object.entries(cgDecision.patch)) md[k] = v;
      for (const k of cgDecision.strip) delete md[k];
      if (cgDecision.event) {
        const iso = body.cgroupIsolation!;
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent(cgDecision.event === 'cordon'
          ? {
              hostId: id,
              kind: 'cgroup_isolation_degraded',
              severity: 'error',
              message: `per-VM cgroup isolation unavailable (${iso.reason}): cordoned, no new placement`,
              context: { reason: iso.reason, uncappedVMs: iso.uncappedVMs ?? null },
              dedupeWithinMinutes: 60,
            }
          : {
              hostId: id,
              kind: 'host_uncordoned',
              severity: 'info',
              message: 'per-VM cgroup isolation restored: cordon cleared',
              context: { reason: 'cgroup_isolation' },
              dedupeWithinMinutes: 60,
            });
      }
      if (body.cpuUsedPct  !== undefined) md.cpu_used_pct  = Math.round(body.cpuUsedPct  * 10) / 10;
      // The key hostHealthGate READS is the key written here. Nothing in the type
      // system ties those together, which is how the load1/loadAvg1 mismatch let
      // a placement gate sit inert for months — pinned by a test in
      // hostHealthGate.test.ts for this field too.
      //
      // THE `else delete` IS THE LOAD-BEARING HALF. Every other assignment in
      // this block only ever writes, so a metric that STOPS being reported keeps
      // its last value forever, and the 30-s freshness gate does not save us: a
      // rolled-BACK agent still sends cpuUsedPct, so this branch is still
      // entered and last_heartbeat still refreshes. Without the delete, a host
      // that reported 92% during a spike and was then rolled back to diagnose
      // would sit at 92% permanently — refused by hostHealthGate, fresh
      // heartbeat, green dashboard, and no code path anywhere able to clear it.
      // The precedent is five lines up: cgDecision.strip deletes for exactly
      // this reason. A stale metric is worse than an absent one, and absent is
      // already handled — the gate COALESCEs it to 0 and places.
      if (body.memUsedPct !== undefined) md.mem_used_pct = Math.round(body.memUsedPct * 10) / 10;
      else delete md.mem_used_pct;
      // The same load-bearing delete, for the same reason: hostHealthGate refuses on this key, so a
      // value a rolled-back agent stopped sending must not refuse the host forever.
      if (body.vmSliceMemPct !== undefined) md.vm_slice_mem_pct = Math.round(body.vmSliceMemPct * 10) / 10;
      else delete md.vm_slice_mem_pct;
      // Same load-bearing delete: an agent that stops reporting (rolled back, or
      // the VMM finally exited and the list is empty) must not leave a box marked
      // wedged, i.e. unstartable here, forever.
      if (body.wedgedSandboxes?.length) md.wedgedSandboxes = [...new Set(body.wedgedSandboxes)].sort();
      else delete md.wedgedSandboxes;
      // Deleted when absent: an agent that stops listing its devices is one that cannot hand them out (scheduler.ts gpuRoom).
      if (body.gpus !== undefined) md.gpus = body.gpus;
      else delete md.gpus;
      // Same delete: a CH that finally exited leaves the list.
      {
        const prev = new Set(((md.chStuckExits as any[]) ?? []).map((e: any) => e?.pid));
        if (body.chStuckExits?.length) {
          md.chStuckExits = body.chStuckExits;
          for (const e of body.chStuckExits) {
            if (prev.has(e.pid)) continue;
            recordHostEvent({
              // Non-paging on first report: vold's orphan reaper usually frees
              // the held I/O within a minute, and alert-cron pages only once a
              // stuck exit stays past CH_STUCK_EXIT_CRIT_MIN (KRTX-6012).
              hostId: id, sandboxId: e.sandboxId, kind: 'ch_stuck_exit', severity: 'warn',
              message: `cloud-hypervisor pid ${e.pid} has not exited since ${e.since} (${e.threadsInD} threads in D, wchan ${e.wchan}); its box starts elsewhere`,
              context: e, dedupeWithinMinutes: 24 * 60,
            });
          }
        } else delete md.chStuckExits;
      }
      if (body.cpuStealPct !== undefined) md.cpu_steal_pct = Math.round(body.cpuStealPct * 10) / 10;
      if (body.loadAvg1    !== undefined) md.load1         = Math.round(body.loadAvg1    * 100) / 100;
      // Written under the name the cordon reads (reconciler.ts). The last time
      // a writer and a reader disagreed about one of these keys — md.load1 vs
      // metadata->>'loadAvg1' — the scheduler's load gate silently never fired,
      // for months, with a test pinning the wrong side.
      // Two decimals, like load1 and unlike the cpu pair: that is the precision
      // /proc/pressure/io reports, and it is the number an operator will compare
      // against a `cat` on the box during an incident.
      if (body.ioPressurePct !== undefined) md.io_pressure_pct = Math.round(body.ioPressurePct * 100) / 100;
      // Template-presence snapshot. Stamped with its own timestamp so the
      // dashboard can dim stale entries (e.g. if host stopped reporting).
      // With flags.host_template_presence_column it goes to its own column and
      // leaves metadata in this same UPDATE; without, into metadata, clearing the
      // column, so one of the two holds it (hostTemplatePresence.ts).
      if (body.templatePresence !== undefined) {
        if (cfgBool(K.HOST_TEMPLATE_PRESENCE_COLUMN)) {
          upd.templatePresence = body.templatePresence;
          presenceToColumn = true;
        } else {
          md.templatePresence = body.templatePresence;
          upd.templatePresence = null;
        }
        md.templatePresenceAt  = new Date().toISOString();
      }
      // Snapshot-template inventory (warm-pool readiness). Drives
      // provisionPoolVM's per-host eligibility check.
      if (body.snapshotTemplates !== undefined) {
        md.snapshotTemplates = body.snapshotTemplates;
      }
      // Set of templates whose chunks the host has pre-warmed since its
      // process start. Drives the cyan ◐ glyph in the topology view AND
      // is read below to decide what to put in the `warm` response field.
      if (body.warmedTemplates !== undefined) {
        md.warmedTemplates = body.warmedTemplates;
      }
      // Per-host storage breakdown for the dashboard's storage panel.
      // Same cadence as templatePresence (~30 s) so a single round-trip
      // refreshes both.
      if (body.diskUsage !== undefined) {
        md.diskUsage   = body.diskUsage;
        md.diskUsageAt = new Date().toISOString();
      }
      // Source version stamp written by install.sh. Immutable per install
      // so we only record it once (the first time it shows up); subsequent
      // heartbeats with the same value are no-ops.
      if (body.installedVersion !== undefined && body.installedVersion !== md.installedVersion) {
        md.installedVersion = body.installedVersion;
      }
      // Always record /dev population, not only when it crosses the floor.
      // Otherwise the signal is invisible until it is already an incident, and
      // there is no way to see decay coming or to confirm the plumbing works.
      if (typeof body.devEntries === 'number') md.devEntries = body.devEntries;
      md.cpu_used_at = new Date().toISOString();

      // Write ONLY WHAT THIS BEAT CHANGED, merged atomically. Never replace the
      // whole blob.
      //
      // `md` was seeded from a read taken earlier in this handler, so assigning
      // it back wholesale silently reverts every key any OTHER writer set in
      // between — and thirteen code paths write hosts.metadata with an atomic
      // `||` merge (cordons, edgeOk, proxyMisses, probation, devEntries…). With
      // a heartbeat every ~15s, a cordon had seconds to live.
      //
      // PROD 2026-08-06: .124 was cordoned for a decayed /dev, and its cordon
      // keys VANISHED — not set to false, gone — with no host_uncordoned event
      // and no reconciler log line, because nothing "cleared" it: a heartbeat
      // simply wrote back a blob that predated it. The quarantined box returned
      // itself to the schedulable pool and took 24 of the next 125 placements.
      // Every cordon-based containment shipped today rests on this being fixed.
      //
      // The same file already conceded this race for secretsV and moved that
      // value out to its own column; the rest of the blob was left behind.
      const before = (cur?.md ?? {}) as Record<string, unknown>;
      const changed: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(md)) {
        if (JSON.stringify(v) !== JSON.stringify(before[k])) changed[k] = v;
      }
      // Keys this beat deliberately REMOVED (the cgroup-isolation uncordon path
      // above strips its own keys). Those must be subtracted, not merged.
      const removed = Object.keys(before).filter((k) => !(k in md));
      // `before` never holds templatePresence (read without it): a beat that moved it to its column removes it here.
      if (presenceToColumn) removed.push('templatePresence');
      if (removed.length || Object.keys(changed).length) {
        let expr = sql`COALESCE(metadata, '{}'::jsonb)`;
        for (const k of removed) expr = sql`${expr} - ${k}::text`;
        if (Object.keys(changed).length) {
          expr = sql`${expr} || ${JSON.stringify(changed)}::jsonb`;
        }
        upd.metadata = expr;
      }
      // Falls to 0 when a VM fails there. Only a register makes the key or takes it away
      // (buildVmHosts.ts), and the row says which it was last: this beat may be of an agent
      // whose successor has registered since the read above.
      if (body.vmBuildV !== undefined && body.vmBuildV !== before.vmBuildV) {
        upd.metadata = sql`${upd.metadata ?? sql`metadata`} || CASE WHEN jsonb_exists(metadata, 'vmBuildV')
          THEN jsonb_build_object('vmBuildV', ${body.vmBuildV}::int) ELSE '{}'::jsonb END`;
      }
    } else {
      upd.metadata = sql`metadata - 'gpus'`; // a beat that lists no device (the block above drops it on every other)
    }
    await db.update(hosts).set(upd).where(eq(hosts.id, id));
    // Telemetry only: a failed tier-stats write must never fail the beat.
    if (body.casTierTotals && body.agentInstanceId) {
      await ingestHostCasTierTotals(id, body.agentInstanceId, body.casTierTotals)
        .catch((error: unknown) => console.warn(`[hosts] cas tier stats ingest failed for host ${id}: ${error instanceof Error ? error.message : 'unknown error'}`));
    }
    if (body.l2Probe) {
      await ingestL1ProbeResult(id, body.l2Probe)
        .catch((error: unknown) => console.warn(`[hosts] l2 probe ingest failed for host ${id}: ${error instanceof Error ? error.message : 'unknown error'}`));
    }
    // ROLLBACK. An agent that predates advertisedRunnerKinds() omits the field
    // entirely, and the metadata merge above only writes keys that are PRESENT —
    // so a stale `["microvm","isolate"]` would survive the rollback, the
    // scheduler would keep placing cells on a host that can no longer run one,
    // and the old agent would ignore runtime/orgId, mint no credential and start
    // no gateway. The cell boots with no storage configuration.
    //
    // My comment on the write path claimed the value "must be able to go DOWN as
    // well as up". It could only go down while the agent still SENT a shorter
    // list; it could not go away. This is the half that was missing, and it is
    // the same shape as the other heartbeat-owned rollbacks.
    //
    // A current agent sends this on every beat unconditionally, so absence means
    // exactly one thing.
    if (body.runnerKinds === undefined) {
      await db.update(hosts).set({
        metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'runnerKinds'`,
      }).where(and(
        eq(hosts.id, id),
        // Without this, a legacy heartbeat writes the same no-op UPDATE every
        // five seconds forever.
        sql`${hosts.metadata} ? 'runnerKinds'`,
      ));
    }

    // A DECAYED /dev means this host cannot be trusted with new work.
    //
    // PROD 2026-08-06, node-4: /dev fell to TEN entries while its two rack-mates
    // had 216. podman lost /dev/null mid-build ("open /dev/null: no such file or
    // directory"), a customer's template build produced no output for 45 minutes
    // and was terminalized, and systemctl failed so the host silently dropped its
    // cgroup isolation. It stayed 'ready' and kept accepting placements throughout.
    //
    // The 2026-07-22 capability guard could not catch this: it probes TAP and kvm,
    // and both of those nodes are recreated on demand — /dev/null, /dev/kvm and
    // /dev/net/tun all carried timestamps from minutes earlier, so the guard
    // passed on a host that was 95% gone. The COUNT is the signal.
    //
    // 64 sits far below any healthy host (216 measured on both good ones) and far
    // above the decayed one (10), so it cannot fire on a merely lean machine.
    // Absent = UNKNOWN and does nothing, so an un-rolled agent is never cordoned.
    //
    // cordonReason 'host_reset' on purpose: that reason is exempt from the
    // reconciler's auto-uncordon, because a decayed /dev is repaired by a REBOOT,
    // not by waiting. Device trees do not heal themselves.
    const DEV_ENTRIES_FLOOR = 64;
    if (typeof body.devEntries === 'number' && body.devEntries < DEV_ENTRIES_FLOOR) {
      const devCordoned = await db.execute(sql`
        UPDATE ${hosts}
           SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                 'cordoned', 'true', 'cordonReason', 'host_reset', 'cordonedAt', now()::text,
                 'devEntries', ${body.devEntries}::int)
         WHERE id = ${id}
           AND COALESCE(metadata->>'cordoned', '') <> 'true'
        RETURNING id`);
      if ((devCordoned as any[]).length) {
        recordHostEvent({
          hostId: id,
          kind: 'dev_decayed',
          severity: 'error',
          message: `host /dev has decayed to ${body.devEntries} entries (healthy hosts report ~216) — cordoned. ` +
                   `podman/systemctl lose /dev/null, builds stall and cgroup isolation drops. Needs a REBOOT; ` +
                   `drain the running sandboxes first.`,
          context: { devEntries: body.devEntries, floor: DEV_ENTRIES_FLOOR },
        });
      }
    }

    // A host that just came back has NOT proven it can serve anything.
    //
    // PROD 2026-08-05: .125 emitted host_recovered at 20:09:44 and the seed
    // baker placed real work on it at 20:09:51 — SEVEN seconds later — onto a
    // box whose CAS was cold and whose agent was still starting. All five
    // placements failed ('context canceled' mid-materialize) and boot-health
    // cordoned it at 20:09:58. The auto-revert above treats a single heartbeat
    // as proof of readiness, but a heartbeat only proves the agent's HTTP
    // listener is up — not that it can materialize a template or boot a guest.
    //
    // So the lost → ready edge lands CORDONED. verifyProbationHosts() clears it
    // by actually booting a sandbox there. Cordon (not state='verifying')
    // because a host lost to a mere network blip never restarts its agent and
    // so would never re-run its self-test — it would sit in 'verifying'
    // forever. A cordon keeps the host's identity and self-clears on proof.
    if (wasLost) {
      await db.execute(sql`
        UPDATE ${hosts}
           SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                 'cordoned', 'true', 'cordonReason', 'probation', 'cordonedAt', now()::text)
         WHERE id = ${id}
           AND state = 'ready'
           AND COALESCE(metadata->>'cordoned', '') <> 'true'`);
    }


    // Per-sandbox heartbeat stats → metadata, ONE write per sandbox per
    // heartbeat (disk + cgroup res merged, so we don't rewrite the row twice).
    // metadata || $jsonb is concurrency-safe vs other per-row writers. cpuPct
    // is derived inline by delta vs the stored sample; the `>= prev` guard
    // nulls it on a counter reset (VM restart → new scope → usage_usec drops).
    const statsAt = new Date().toISOString();
    const merged = new Map<string, { disk?: any; cpu?: number; mem?: number; memLimit?: number | null; lr?: { maxCpu: number; minRamMb: number; maxRamMb: number } | null; agent?: boolean; runtimeReady?: boolean | null; runtimeReason?: string | null }>();
    for (const s of body.sandboxDiskStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), disk: { totalBytes: s.totalBytes, availBytes: s.availBytes, usedPct: s.usedPct, at: statsAt } });
    for (const s of body.sandboxResStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), cpu: s.cpuUsageUsec, mem: s.memCurrentBytes, memLimit: s.memLimitBytes ?? null, lr: s.liveResize ?? null });
    for (const s of body.sandboxAgentReady ?? [])
      merged.set(s.sandboxId, {
        ...merged.get(s.sandboxId),
        agent: s.ready,
        // UNKNOWN (host/agent didn't report it) → null so the SQL below leaves
        // the prior runtimeReady value untouched rather than overwriting a real
        // verdict with a guess. false carries the reason; true clears it.
        runtimeReady:  s.runtimeReady === undefined ? null : s.runtimeReady,
        runtimeReason: s.runtimeReady === false ? (s.runtimeReason ?? null) : null,
      });
    if (merged.size) {
      const valuesSql = [...merged].map(([sid, st]) =>
        sql`(${sid}, ${st.disk ? JSON.stringify(st.disk) : null}::jsonb, ${st.cpu ?? null}::bigint, ${st.mem ?? null}::bigint, ${st.memLimit ?? null}::bigint, ${st.agent ?? null}::boolean, ${st.runtimeReady ?? null}::boolean, ${st.runtimeReason ?? null}::text, ${st.lr ? JSON.stringify(st.lr) : null}::jsonb)`);
      await db.execute(sql`
        UPDATE ${sandboxes} s
           SET metadata = COALESCE(s.metadata, '{}'::jsonb)
             || (CASE WHEN v.disk IS NOT NULL THEN jsonb_build_object('vmDisk', v.disk) ELSE '{}'::jsonb END)
             || (CASE WHEN v.agent IS NOT NULL THEN jsonb_build_object('agent', jsonb_build_object(
                   'ready', v.agent, 'at', ${statsAt}::text,
                   -- consecutive-miss counter: reset to 0 on a successful ping,
                   -- +1 on a miss. deriveAgentReady() only surfaces agent_ready
                   -- =false after >=2 misses (~60s) so one transient vsock miss
                   -- on an otherwise-healthy guest can't raise a false alarm.
                   'misses', CASE WHEN v.agent THEN 0 ELSE COALESCE((s.metadata->'agent'->>'misses')::int, 0) + 1 END,
                   -- When the guest stopped answering, NULL while it answers: the
                   -- clock of the auto-heal and of "not answering since" in ptxp
                   -- status, see boxRestart.ts. Kept across misses, dropped on an answer.
                   'unreadySince', CASE WHEN v.agent THEN NULL ELSE COALESCE(s.metadata->'agent'->>'unreadySince', ${statsAt}::text) END,
                   -- runtimeReady is the in-VM runtime's OWN readiness, distinct
                   -- from agent liveness above. NULL from the host = UNKNOWN this
                   -- beat → carry the prior verdict forward (COALESCE) rather than
                   -- clobber a real true/false with a guess. On a real verdict we
                   -- also stamp runtimeReadyAt so a stale runtime state can be
                   -- aged out downstream. runtimeReason is kept only while
                   -- runtimeReady is false; a true/absent verdict drops it.
                   'runtimeReady', COALESCE(v.runtime_ready, (s.metadata->'agent'->>'runtimeReady')::boolean),
                   'runtimeReadyAt', CASE WHEN v.runtime_ready IS NOT NULL THEN ${statsAt}::text ELSE s.metadata->'agent'->>'runtimeReadyAt' END,
                   'runtimeReason', CASE
                     WHEN v.runtime_ready = false THEN v.runtime_reason
                     WHEN v.runtime_ready IS NULL THEN CASE WHEN COALESCE((s.metadata->'agent'->>'runtimeReady')::boolean, true) = false THEN s.metadata->'agent'->>'runtimeReason' ELSE NULL END
                     ELSE NULL END
                 )) ELSE '{}'::jsonb END)
             || (CASE WHEN v.cpu_usage IS NOT NULL THEN jsonb_build_object('res', jsonb_build_object(
                   'cpuUsageUsec', v.cpu_usage, 'memCurrentBytes', v.mem, 'at', ${statsAt}::text,
                   -- From when cpuPct is the average: the report before, which is longer ago if one was missed.
                   'since', s.metadata->'res'->'at',
                   -- memLimitBytes is memory.max for the same scope, so a
                   -- consumer has a denominator from the same domain as
                   -- memCurrentBytes. COALESCE keeps the last known limit when
                   -- a pre-field host-agent omits it (the limit is static for
                   -- the life of the VM, so a carried-forward value is right).
                   -- jsonb_typeof guard, NOT a bare ::bigint cast. metadata is
                   -- caller-supplied on create (the reserved-key strip only
                   -- removes pool/maintenance/vmDisk), so a sandbox can be born
                   -- holding res.memLimitBytes = "abc". An unguarded cast makes
                   -- that abort THIS ENTIRE STATEMENT — and the statement is
                   -- one UPDATE covering every sandbox in the host batch, so a
                   -- single poisoned row would silently drop res, vmDisk and
                   -- agent.ready/agent.misses for all of its neighbours. The
                   -- agent counter feeds the phantom reaper, so losing it is
                   -- not merely cosmetic. COALESCE short-circuits, so the
                   -- fallback is only reached when v.mem_limit IS NULL — i.e.
                   -- an older host-agent — which is precisely the rollout
                   -- window. Bad input now degrades to NULL.
                   'memLimitBytes', COALESCE(
                     v.mem_limit,
                     CASE WHEN jsonb_typeof(s.metadata->'res'->'memLimitBytes') = 'number'
                          THEN (s.metadata->'res'->>'memLimitBytes')::bigint END),
                   'cpuPct', CASE
                     WHEN (s.metadata->'res'->>'cpuUsageUsec') IS NOT NULL AND (s.metadata->'res'->>'at') IS NOT NULL
                      AND s.cpu > 0 AND v.cpu_usage >= (s.metadata->'res'->>'cpuUsageUsec')::bigint
                      AND EXTRACT(EPOCH FROM (${statsAt}::timestamptz - (s.metadata->'res'->>'at')::timestamptz)) > 0
                     THEN LEAST(100, GREATEST(0, round(
                       (v.cpu_usage - (s.metadata->'res'->>'cpuUsageUsec')::bigint)::numeric
                       / (EXTRACT(EPOCH FROM (${statsAt}::timestamptz - (s.metadata->'res'->>'at')::timestamptz)) * s.cpu * 1000000) * 100, 1)))
                     ELSE NULL END
                 )) ELSE '{}'::jsonb END)
             -- The VM's live-resize range (liveResize.ts liveResizeView), stamped
             -- so a range from an earlier boot is never shown for this one.
             || (CASE WHEN v.lr IS NOT NULL THEN jsonb_build_object('liveResizeRange',
                   v.lr || jsonb_build_object('at', ${statsAt}::text, 'hostId', ${id}::text)) ELSE '{}'::jsonb END)
          FROM (VALUES ${sql.join(valuesSql, sql`, `)}) AS v(id, disk, cpu_usage, mem, mem_limit, agent, runtime_ready, runtime_reason, lr)
         WHERE s.id = v.id AND s.host_id = ${id} AND s.deleted_at IS NULL
      `).catch((e: any) => console.warn(`[heartbeat] sandbox-stats write failed: ${e?.message ?? e}`));
    }

    // host_recovered: emitted on the lost → ready edge so the operator gets
    // a paired event in the timeline (host_lost @T0 / host_recovered @T1).
    // Down-duration sits in context so dashboards can sum outage minutes.
    if (wasLost) {
      const downMs = prevStateRow?.lastHeartbeat
        ? Date.now() - new Date(prevStateRow.lastHeartbeat as any).getTime()
        : null;
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId: id,
        kind: 'host_recovered',
        severity: 'info',
        message: `host heartbeat resumed after being lost`,
        context: { downMs },
        // Dedupe within 60 min so duplicate heartbeats around the lost→ready
        // edge can't double-stamp the timeline. Also makes a reconciler-side
        // safety net (below) idempotent — if /heartbeat's fire-and-forget
        // insert silently dropped, the next reconciler cycle re-emits and
        // this NOT-EXISTS check makes the duplicate a no-op when it didn't.
        dedupeWithinMinutes: 60,
      });
    }

    // Reconcile reported CHs against the DB. Any sandbox the host says it owns
    // but the DB no longer has (or has reassigned) is "stale" — host-agent
    // should kill its CH and prune the in-memory map. Build the array as a
    // Postgres literal in-band so drizzle's sql template doesn't try to bind
    // it as a record (which fails with "cannot cast type record to text[]").
    let stale: string[] = [];
    if (body.ownedSandboxes && body.ownedSandboxes.length) {
      // Sanity-bound the input so a misbehaving agent can't pin the DB.
      // Case-INSENSITIVE id chars: manual/test VMs use lowercase suffixes
      // (sbx_a4fork) and used to be dropped by this filter — never entering
      // the stale set, so their CH processes survived on the host forever.
      const owned = body.ownedSandboxes.slice(0, 2000)
        .filter(s => /^sbx_[A-Za-z0-9_-]+$/.test(s));
      if (owned.length) {
        stale = await staleAmong(id, owned, (body.staleReapV ?? 0) >= 1);
      }
    }
    // Inverse direction: reap PHANTOMS — sandboxes the DB thinks are running
    // on THIS host but the host's owned set doesn't include. That row is a
    // ghost from a dead CH process (h1 restart with no recovery, OOM-kill,
    // orphan-sweep race, etc.) and Kortix would otherwise keep talking to a
    // listener that doesn't exist (it just hit this — 25 rows from yesterday
    // were still 'running' even though the VMs were long gone). Event-driven:
    // the heartbeat IS the signal. 60 s grace window so fresh starts (which
    // get the 'running' state set BEFORE the host's next heartbeat ticks)
    // don't get false-positive reaped. Only fires when ownedSandboxes is
    // present in the payload — old host-agents that don't send it stay
    // unaffected so a partial roll-out can't reap everything.
    let phantoms: string[] = [];
    if (body.ownedSandboxes !== undefined) {
      // SAME case-insensitive filter as the stale set above, and for the mirror-
      // image reason. Here the filter runs on the side that reads a MISSING id as
      // "the VM is gone": a lowercase-suffix sandbox (sbx_a4fork) the host DOES
      // report was stripped here, so this pass saw it as unowned and reaped a
      // live VM. Sanitising an input must never change what the input MEANS.
      const owned = (body.ownedSandboxes || []).slice(0, 2000)
        .filter(s => /^sbx_[A-Za-z0-9_-]+$/.test(s));
      const ownedLit = owned.length ? `{${owned.join(',')}}` : '{}';
      const rows = await db.execute(sql`
        SELECT id FROM ${sandboxes}
         WHERE host_id = ${id}
           AND deleted_at IS NULL
           AND state = 'running'
           AND started_at < NOW() - INTERVAL '60 seconds'
           AND NOT (id = ANY(${ownedLit}::text[]))
      `);
      phantoms = phantomsAfterSustainedAbsence((rows as any[]).map(r => r.id), id, owned, Date.now());
      if (phantoms.length) {
        const phLit = `{${phantoms.join(',')}}`;
        // Mark failed-start so capacity releases via the same path normal
        // failures take. Don't delete — preserves audit/billing trail and
        // lets the operator inspect via the dashboard.
        //
        // The pre-transition state and the stamped stopped_at come back from
        // THIS statement (the delete handler's CTE shape), because they are what
        // the residual flush below has to be told rather than re-read: re-reading
        // after the write only ever sees 'failed-start', which bills nothing.
        const reaped = await db.execute(sql`
          WITH prev AS (
            SELECT id, state FROM ${sandboxes} WHERE id = ANY(${phLit}::text[])
          )
          UPDATE ${sandboxes} s
             SET state='failed-start',
                 stopped_at=NOW(),
                 error_message='reaped: VM not in host ownedSandboxes for >60s (host=' || ${id} || ')'
            FROM prev
           WHERE s.id = prev.id
          RETURNING s.id, prev.state AS prev_state, s.stopped_at, s.org_id, s.created_by,
                    s.cpu, s.ram_mb, s.disk_gb, (s.metadata->>'pool') AS pool
        `) as any as ReapedRow[];
        // Bill what the reap just ended. Without this the phantom reaper was a
        // straight revenue hole: it is the ONLY writer of this transition, and it
        // is unrecoverable after the fact (see flushReapedResidual).
        await flushReapedResidual(reaped, 'phantom reap');
        // Release the capacity each phantom was holding.
        const sumRow = (await db.execute(sql`
          SELECT
            COALESCE(SUM(cpu), 0)::int     AS cpu,
            COALESCE(SUM(${GUEST_RAM_SQL}), 0)::int  AS ram,
            COALESCE(SUM(disk_gb), 0)::int AS disk,
            COALESCE(SUM(gpus), 0)::int    AS gpus
            FROM ${sandboxes} WHERE id = ANY(${phLit}::text[])
        `) as any[])[0];
        if (sumRow && (sumRow.cpu || sumRow.ram || sumRow.disk || sumRow.gpus)) {
          await releaseCapacity(id, Number(sumRow.cpu), Number(sumRow.ram), Number(sumRow.disk), Number(sumRow.gpus));
        }
        console.warn(`[reaper] host=${id} reaped ${phantoms.length} phantom(s): ${phantoms.slice(0, 5).join(',')}${phantoms.length > 5 ? '…' : ''}`);
        const { recordHostEvent } = await import('../hostEvents');
        for (const sbxId of phantoms) {
          recordHostEvent({
            hostId: id,
            sandboxId: sbxId,
            kind: 'phantom_reaped',
            severity: 'warn',
            message: `sandbox row was 'running' but host did not report ownership for >60s — marked failed-start`,
            context: { ownedCount: owned.length },
          });
        }
      }
    }
    // Reapable disk dirs — any jaildir on disk that's not in vms[] AND not in
    // any "we still need this" DB state. Safe-to-reap = sandbox row absent OR
    // (state in deleted/failed-start AND deleted_at > 30 min ago). Stopped/
    // archived sandboxes are LEFT (the host needs the jaildir to resume).
    let reapDisk: string[] = [];
    // Always an array (never undefined) so the host can distinguish "CP computed
    // an empty reap-set" from "CP is too old to send this" and fail closed.
    let reapSnapshots: string[] = [];
    if (body.diskJailDirs && body.diskJailDirs.length) {
      const dirs = body.diskJailDirs.slice(0, 5000)
        .filter(s => /^sbx_[A-Z0-9]+$/.test(s));
      if (dirs.length) {
        const arrLit = `{${dirs.join(',')}}`;
        // Before the keep-set: a row this returns to stopped is kept as stopped.
        await returnHostLossRows(id, dirs).catch(err =>
          console.warn(`[hosts] ${id}: host-loss walk-back failed: ${(err as Error).message}`));
        const keep = await keepableJailDirs(dirs, id);
        // BOUNDED PER HEARTBEAT, and this cap is the difference between a
        // reclaim and an outage.
        //
        // The host deletes these INLINE in its heartbeat handler. Hand it a
        // backlog and the handler does not return, the heartbeat goes silent,
        // and the control plane evacuates a host that is perfectly healthy.
        //
        // PROD 2026-08-17, caused by releasing a 1213-strong backlog of
        // orphaned warm-replica claims in one reconciler pass: .121 was handed
        // 456 directories on a single beat, went silent from 17:20:14 to
        // 17:25:38 ("host heartbeat is stale"), was declared stale, and had all
        // 41 of its running sandboxes reassigned. They came back — cold, via
        // restore_from_backup, with their guest RAM discarded.
        //
        // 324 s of silence / 456 dirs = 0.71 s per directory (multi-GB reflinked
        // rootfs + memory image; the cost is freeing extents, not the unlink).
        // The heartbeat interval is 5 s, so 5 per beat is ~3.5 s — comfortably
        // inside one interval — and still drains 60/min, which clears a
        // thousand-directory backlog in under half an hour.
        //
        // Ordering is stable (the host sends its dirs in readdir order and this
        // slices the head), so the same dirs are offered again next beat until
        // they are gone; nothing is skipped, only deferred.
        //
        // The deeper fix is for the host to reap asynchronously instead of in
        // the heartbeat path. That needs a host roll; this needs neither, takes
        // effect fleet-wide on the next beat, and bounds the damage regardless
        // of how large a backlog any future change releases.
        const reapable = dirs.filter(d => !keep.has(d));
        reapDisk = reapBatch(reapable);
        if (reapable.length > reapDisk.length) {
          console.log(`[hosts] ${id}: ${reapable.length} reapable jaildirs, offering ${reapDisk.length} `
            + `this beat (rest follow) — an unbounded batch blocks the agent's heartbeat`);
        }

        // SNAPSHOTS ARE A DIFFERENT QUESTION, and answering it with reapDisk
        // destroyed customer data. reapDisk deliberately does not keep an
        // archived sandbox (see the clause above), because its jaildir is
        // reconstructible: "a later /start re-fetches from S3". An explicit
        // snapshot is NOT reconstructible — sandbox.archive tars and removes
        // only vms/<id>, never snapshots/<id>, and a snapshot's manifest key is
        // a local:// path, so the host disk is the ONLY copy. Verified on prod
        // 2026-08-11: every archived sandbox with snapshot rows on .121 had its
        // snapshot dir already deleted while the rows survived — the API kept
        // listing them as restorable.
        //
        // The authority here is the snapshots TABLE, not sandbox state: a
        // snapshot dir is owned by its rows. Keep the dir while any row points
        // at it, whatever the sandbox is doing; reap only once the rows are
        // gone AND the jaildir verdict also says reap.
        const { snapshots: snapshotsTbl } = await import('../db/schema');
        const snapRows = await db.execute(sql`
          SELECT DISTINCT sandbox_id AS id FROM ${snapshotsTbl}
           WHERE sandbox_id = ANY(${arrLit}::text[])
        `);
        const hasSnapshotRows = new Set((snapRows as any[]).map(r => r.id));
        // Filtered BEFORE the batch, not after: a dir kept for its rows (a durable
        // snapshot of a deleted sandbox, snapshotsDurable.ts, is reapable as a
        // jaildir for as long as it lives) would otherwise hold a batch slot on
        // every beat, and five of them at the head would stop the sweep for good.
        reapSnapshots = reapBatch(reapable.filter(d => !hasSnapshotRows.has(d)));
      }
    }
    // Scratch disks (scratchDisk.ts): record what this host holds and offer it
    // the files that are no longer any sandbox's here. Only when the agent
    // reported (an older agent sends nothing and is offered nothing).
    let scratchDrop: string[] | undefined;
    if (body.scratchDisks) {
      try {
        const { reconcileScratchReport } = await import('../scratchDisk');
        scratchDrop = await reconcileScratchReport(id, body.scratchDisks, new Set(body.ownedSandboxes ?? []));
      } catch (e: any) {
        // Not swallowed: a reconcile that keeps failing leaves billing and drops
        // stale. No scratchDrop is sent (absent = no opinion), so nothing is
        // deleted on a failed pass.
        console.error(`[hosts] ${id}: scratch reconcile FAILED: ${e?.message ?? e}`);
        captureException(e, { where: 'scratch.reconcile', hostId: id });
      }
    }
    // Chunk-warmer feed: which chunked templates should this host pre-fetch?
    //
    // Popularity filter: only pre-warm templates that are demonstrably USED:
    // a sandbox was created from it within TEMPLATE_HOT_HOURS (casGC.ts), the
    // same window the host sweep keeps a template's chunks for. A wider window
    // here would warm what the sweep deletes, and the two would trade the same
    // chunks back and forth. Prod 2026-10-07: the old rule (any stopped or
    // running sandbox, or a create within 7 days) copied every Kortix Dev CI
    // template to all five hosts and kept 8.66 TiB of cold template chunks
    // across the fleet. A stopped box never needs its template's chunks; it
    // resumes from its own snapshot.
    //
    // Cold/unused chunked templates are left alone — the spawn path can
    // still materialize them on demand if anyone actually tries to use
    // them. Without this filter the warmer would proactively cache every
    // template's chunks on every host, which scales poorly past ~50
    // templates per region (we'd thrash local disk caching things nobody
    // uses). With it, hot templates remain warm-everywhere; long-tail
    // templates stay on their builder host until demand spreads.
    //
    // Further filters:
    //   - state=ready and manifest_s3_key NOT NULL (chunked)
    //   - region matches host's region OR is global (null region)
    //   - host doesn't already have the rootfs materialized locally
    //   - host hasn't reported the template as warmed in metadata
    //
    // Capped at 8 entries per heartbeat to bound the response size.
    // Skipped entirely when PT_S3_* isn't configured (nothing to warm).
    let warm: Array<{ templateId: string; manifestS3Key: string; totalSizeBytes: number }> = [];
    if (process.env.PT_S3_BUCKET) {
      // Only what this decision reads: the region and warmedTemplates here,
      // and below, of templatePresence (~110 KB per prod host), only whether
      // each remaining candidate's dir is in it. Reading the whole metadata
      // on every beat was ~90 KB/s of PlanetScale egress (2026-11-05).
      const [hostRow] = await db.select({ region: hosts.region, warmedTemplates: sql<unknown>`${hosts.metadata}->'warmedTemplates'` })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (hostRow) {
        const alreadyWarmed = new Set<string>((hostRow.warmedTemplates as string[] | null) ?? []);
        const cand = await warmCandidates(hostRow.region);  // region-cached 60s (see below)
        const eligible: Array<{ t: (typeof cand)[number]; dirName: string | null }> = [];
        for (const t of cand) {
          if (alreadyWarmed.has(t.id)) continue;
          // Popularity gate: skip unused templates.
          const lastUsedMs = t.last_used ? new Date(t.last_used as any).getTime() : 0;
          if (lastUsedMs <= Date.now() - templateHotHours() * 3600 * 1000) continue;
          // Pull the on-disk dir name out of rootfs_path so we can match
          // against the host's templatePresence heartbeat.
          const m = String(t.rootfs_path || '').match(/\/templates\/([^/]+)\/rootfs\.ext4$/);
          eligible.push({ t, dirName: m ? m[1] : null });
        }
        const alreadyMaterialized = await materializedTemplateDirs(id, eligible.map((e) => e.dirName).filter((d): d is string => !!d));
        for (const { t, dirName } of eligible) {
          if (dirName && alreadyMaterialized.has(dirName)) continue;
          warm.push({
            templateId:    t.id,
            manifestS3Key: t.manifest_s3_key,
            totalSizeBytes: Number(t.total_size_bytes ?? 0),
          });
          if (warm.length >= 8) break;
        }

        // Sandbox snapshots are fetched on the selected resume host, through
        // L2/S3. Broadcasting them here filled five hosts with ~20 TiB/day of
        // speculative chunks (mostly memory), which local GC then discarded.
      }
    }

    // Orphaned-template reaping (mirrors reapDisk for jaildirs). A template
    // dir the host holds that has NO DB row at all is unschedulable dead weight
    // — test mock-*, a renamed-away base, a purged inline build. The host's 72h
    // rootfs evictor only touches S3-backed templates, so these pin forever.
    // A live template ALWAYS has a DB row (inserted at build, before any host
    // materializes it), so "present on host but absent from DB" is a safe
    // orphan signal. Fail-closed: only reap when the keep-set is non-empty, so
    // a failed/empty query can never instruct a host to wipe live templates.
    //
    // The keep-set is keyed TWO ways, and both are load-bearing. `org__name` is
    // how a fresh build names its directory — but a template's on-disk dir is
    // whatever `rootfs_path` says, and the two drift the moment a template is
    // renamed (Kortix CI: 25 ready `kortix-ci-v14-*` rows whose rootfs_path
    // still points at `…__kortix-ci-v12-*-base/`). Keyed on name alone, this
    // told every host to delete those live dirs on every heartbeat: the next
    // spawn re-fetched 7 GB from S3 (~75 s, the tenant's "slow boots"), and on
    // a freshly added host the reap landed mid-materialize and the create died
    // `cas.materialize rename: … no such file or directory` (prod node-5/6,
    // 2026-09-15 23:20Z, four creates). A dir named by ANY live row's
    // rootfs_path is not an orphan.
    let reapTemplates: string[] = [];
    try {
      const present = (body.templatePresence?.templates ?? [])
        .map(t => t.name)
        .filter(n => n && n !== '_kernel' && n !== '..' && /^[a-zA-Z0-9._-]+$/.test(n));
      // Answered in the database for these names only, fail-closed on an
      // empty keep-set (hostTemplateDirs.ts): the keep-set never leaves it.
      if (present.length) reapTemplates = await orphanTemplateDirs(present);
    } catch { reapTemplates = []; }

    // Snapshot-template keep-list. The host holds warm CH-snapshot dirs under
    // snapshot-templates/<name> (24-26 GB each: rootfs-template.ext4 +
    // memory-ranges). Only the ones the seed-baker actively wants alive
    // (static/dynamic pools + active/recent stateful templates) are live;
    // idle stateful captures and retired pools are evictable cache. The
    // host's rootfs evictor never touched snapshot-templates/. We ship the
    // AUTHORITATIVE keep-set and the host reaps anything NOT in it that's also
    // atime-stale (>PT_TEMPLATE_EVICT_AFTER_HOURS). Fail-closed on the host:
    // an empty/absent list evicts nothing, so a query hiccup can never wipe a
    // live stateful snapshot (cold-boot from S3 is always the fallback anyway).
    let keepSnapshots: string[] = [];
    try { keepSnapshots = await desiredSnapshotNames(); } catch { keepSnapshots = []; }

    // Manifest keys for the template rootfs dirs this host holds that are
    // S3-backed + ready. Lets the host's sweepUnusedTemplateRootfs evict a
    // stale rootfs.ext4 even when its local .manifest-etag sidecar is missing
    // (older/legacy-materialized templates never wrote one, so they pinned
    // forever) — the host HEADs this key to confirm S3-backing before deleting.
    let templateManifests: Array<{ name: string; manifestS3Key: string }> = [];
    try {
      const present = (body.templatePresence?.templates ?? [])
        .filter(t => t.hasRootfs)
        .map(t => t.name)
        .filter(n => n && n !== '_kernel' && /^[a-zA-Z0-9._-]+$/.test(n));
      // Same two keys as the reap keep-set above: the dir a host actually holds
      // is the rootfs_path one, so a renamed template's manifest must be
      // reachable under that name too or its rootfs can never be evicted.
      // Only rows naming one of these dirs are read (hostTemplateDirs.ts).
      if (present.length) templateManifests = await templateManifestsFor(present);
    } catch { templateManifests = []; }

    // Org-secrets epoch feed (design v2). Per sandbox on THIS host that has at
    // least one live binding, the current sandboxes.secrets_epoch.
    //
    // Two jobs, and only the first is why it exists:
    //   1. It narrows the host's 15s lease reconcile. Without it the host asks
    //      the CP about EVERY sandbox it holds every 15s — a full authz chain
    //      and a binding lookup per sandbox, forever, on a fleet where almost
    //      nothing has a credential bound.
    //   2. It is the FASTER revocation signal. The heartbeat is a 5s loop
    //      against the lease loop's 15s, so an epoch here that disagrees with
    //      the one a lease was armed under zeroizes the credential up to 10s
    //      earlier than the lease would have.
    //
    // ADVISORY ONLY. It is never an authorization input — entitlement is
    // decided per request by the lease chain — so every failure mode here is
    // fail-OPEN by construction: omit the field and the host asks about
    // everything, which costs load and nothing else. That is why the whole
    // block is in a try/catch and why an older host-agent that ignores the
    // field is unaffected.
    //
    // Scoped to `ownedSandboxes` first (so the work is bounded by what the host
    // actually holds, not by the fleet), then to live bindings (so the common
    // no-secrets host does exactly one indexed probe and stops), then filtered
    // by host_id + deleted_at in SQL. The host filter is what keeps another
    // host's sandbox out of the answer even when this host names it, and it
    // runs BEFORE the cap so a foreign id can never displace a real one.
    let secretsEpochs: Record<string, number> | undefined;
    let secretsEpochsTruncated = false;
    if (body.ownedSandboxes !== undefined) {
      try {
        const ownedIds = (body.ownedSandboxes || []).slice(0, 2000)
          .filter(s => /^sbx_[A-Za-z0-9_-]+$/.test(s));
        secretsEpochs = {};
        if (ownedIds.length) {
          const boundRows = await db.select({ sandboxId: sandboxSecretBindings.sandboxId })
            .from(sandboxSecretBindings)
            .where(and(
              inArray(sandboxSecretBindings.sandboxId, ownedIds),
              isNull(sandboxSecretBindings.revokedAt),
            ));
          const boundIds = Array.from(new Set(boundRows.map(r => r.sandboxId)));
          if (boundIds.length) {
            const epochRows = await db.select({ id: sandboxes.id, secretsEpoch: sandboxes.secretsEpoch })
              .from(sandboxes)
              .where(and(
                eq(sandboxes.hostId, id),
                isNull(sandboxes.deletedAt),
                inArray(sandboxes.id, boundIds),
              ));
            const feed = epochFeed(
              epochRows.map(r => ({ id: r.id, secretsEpoch: Number(r.secretsEpoch ?? 0) })),
              SECRETS_EPOCH_FEED_MAX,
            );
            secretsEpochs = feed.epochs;
            secretsEpochsTruncated = feed.truncated;
          }
        }
      } catch (e: any) {
        // Fail open: no field ⇒ the host reconciles everything it holds.
        console.warn(`[secrets] heartbeat epoch feed failed for host ${id}: ${e?.message}`);
        secretsEpochs = undefined;
        secretsEpochsTruncated = false;
      }
    }

    // Topology is regional and cached for five seconds; the capability is not.
    // Every heartbeat gets a fresh, short-lived, host-and-region-bound grant.
    // Any failure yields an empty topology so S3 remains the authoritative and
    // immediately available fallback.
    let regionalCacheConfig: Awaited<ReturnType<typeof regionalCacheConfigForHost>> | undefined;
    try {
      if (prevStateRow?.region) {
        // Canary gate: hosts.regionalCacheEnabled (schema.ts — a dedicated
        // column, not metadata, for the same reason proxyReachable/casTrashV
        // are: this handler's own metadata read-modify-write, above, merges a
        // host-asserted payload upward every 5s and would clobber a CP bit).
        // OFF gets a REAL, explicit empty topology, never an omitted field —
        // zero endpoints reaches manager.ClearDynamic() on the very next 5s
        // beat; omitting the field would leave whatever client the host
        // already built running until its 45s grant expires (main.go keeps
        // it deliberately).
        regionalCacheConfig = prevStateRow.regionalCacheEnabled
          ? await regionalCacheConfigForHost(id, prevStateRow.region)
          : { version: 1, region: prevStateRow.region, endpoints: [] };
      }
    } catch (e: any) {
      console.warn(`[regional-cache] topology unavailable for host ${id}: ${e?.message ?? e}`);
    }
    // One L2 node's object sample to check against this host's L1, at most
    // once per sample. Telemetry only: any failure just skips it.
    let l2Probe: Awaited<ReturnType<typeof nextL1Probe>> = null;
    if (prevStateRow?.regionalCacheEnabled && prevStateRow.region) {
      l2Probe = await nextL1Probe(id, prevStateRow.region)
        .catch((e: any) => { console.warn(`[cache-insight] l1 probe unavailable for host ${id}: ${e?.message ?? e}`); return null; });
    }

    // Peer groups: which sandboxes on THIS host the CP authorises to talk to
    // each other on the guest bridge (infra/celld/PEERING.md). Fleet-wide read,
    // cached 10s, and empty for every host that runs no cell sandboxes — which
    // is every host today, so this adds nothing to the beat until it is used.
    //
    // Sent as a FIELD THAT IS ALWAYS PRESENT, unlike secretsEpochs next door.
    // The asymmetry is deliberate: an absent epoch feed means "no opinion" and
    // the host widens its reconcile, whereas an absent peer list must mean
    // "authorise nothing". Always sending the array leaves the agent exactly one
    // reading of the wire, and it is the fail-closed one.
    const peerGroups = await peerGroupsForHost(id);

    // Volume gateway trust roots: the public half of the grant keys the CP
    // signs X-Pt-Vol-Grant with (vol/gateway.ts). Public keys only, so there is
    // nothing to protect; sent on every beat so a key rotation reaches every
    // gateway within one beat. Omitted when no signer is configured, in which
    // case the CP cannot mint a grant either.
    let volGrantKeys: { purpose: string; active_kid: string; keys: Array<{ kid: string; public_key: string }> } | undefined;
    try {
      const keys = cacheGrantPublicKeys();
      if (keys.length) volGrantKeys = { purpose: VOL_GRANT_PURPOSE, active_kid: keys[0]!.kid, keys };
    } catch (e: any) {
      console.warn(`[vol] grant keyring unavailable for host ${id}: ${e?.message ?? e}`);
    }

    return c.json({
      ok: true, stale, reapDisk, reapSnapshots, reapTemplates, warm, keepSnapshots, templateManifests, peerGroups,
      chExitEvidence: cfgBool(K.CH_EXIT_EVIDENCE),
      serializeTemplateEviction: cfgBool(K.TEMPLATE_EVICTION_SERIALIZED),
      // flags.root_disk_direct: root disk files opened with direct I/O at each sandbox's next boot, restore or resume.
      rootDiskDirect: cfgBool(K.ROOT_DISK_DIRECT),
      // flags.net_locks_create_first: VM starts go ahead of queued TAP teardowns on the host's network locks.
      netLocksCreateFirst: cfgBool(K.NET_LOCKS_CREATE_FIRST),
      // flags.restore_attach_fast: a restore's relay firewall check reads the ruleset once, and its bridge join is native rtnetlink.
      restoreAttachFast: cfgBool(K.RESTORE_ATTACH_FAST),
      // flags.l2_bind_group_commit: queued VM starts commit their TAP bindings in one nftables transaction per round.
      l2BindGroupCommit: cfgBool(K.L2_BIND_GROUP_COMMIT),
      // flags.meter_bind_group_commit: queued VM starts create their egress meter bindings in one nftables transaction per round.
      meterBindGroupCommit: cfgBool(K.METER_BIND_GROUP_COMMIT),
      // flags.guest_tmp_no_flush: a guest's /tmp (an ephemeral loop-backed ext4) skips device flushes on fsync.
      guestTmpNoFlush: cfgBool(K.GUEST_TMP_NO_FLUSH),
      // flags.restore_net_fast_verify: a warm fork's IP verify probes for the new address and its link settle starts at the reconfigure.
      restoreNetFastVerify: cfgBool(K.RESTORE_NET_FAST_VERIFY),
      // flags.guest_kvm: the guest baseline loads the CPU's kvm module, so /dev/kvm exists where svm or vmx does.
      guestKvm: cfgBool(K.GUEST_KVM),
      // flags.snapshot_warm_capture: a user snapshot gets a memory image of its disk, and a create from it restores that.
      // The flag alone: an agent that predates warmCapture/warmRestore on the commands follows only this.
      snapshotWarmCapture: cfgBool(K.SNAPSHOT_WARM_CAPTURE),
      // The flag, or any org's snapshotWarmCapture override: the host keeps its warm builder's address claimed. Which
      // snapshot is captured and which create restores warm is each command's own field, by the snapshot's org.
      snapshotWarmCaptureAny: snapshotWarmCaptureAnyOrg(),
      // Sandbox ids whose scratch file this host should delete; absent when it
      // did not report or the reconcile failed (absent = no opinion).
      ...(scratchDrop === undefined ? {} : { scratchDrop }),
      // Omitted entirely (not `{}`) when we could not compute it: an empty map
      // is a POSITIVE assertion that nothing on this host has a binding, and
      // the host narrows its reconcile on it. Absent means "no opinion".
      ...(secretsEpochs === undefined ? {} : { secretsEpochs, secretsEpochsTruncated }),
      ...(regionalCacheConfig === undefined ? {} : { regionalCacheConfig }),
      ...(volGrantKeys === undefined ? {} : { volGrantKeys }),
      ...(l2Probe ? { l2Probe } : {}),
    });
  })

  // Long-poll-style: returns up to N pending commands for this host. Marks them in_progress.
  //
  // At-least-once delivery: marking in_progress at SEND time means a lost
  // response (TCP reset, edge blip, CP swap) strands the command — the host
  // never saw it, but the CP thinks it's executing, and the spawn hangs until
  // the visibility timeout kills it (hit live 2026-06-09). So the host ACKs
  // receipt (POST /commands/ack below), and this query RE-DELIVERS anything
  // picked >3s ago that was never acked. The host-agent dedupes by command id,
  // so a redelivery whose original DID arrive (ack lost instead) is a no-op.
  .post('/:id/commands/poll', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    // The host's ask (the agent sends ?max=4), or hosts.poll_claim_max when set (hostCommandClaim.ts pollClaimLimit).
    const max = pollClaimLimit(parseInt(c.req.query('max') ?? '8'), pollClaimMaxKnob());

    // The claim is the ONLY thing that hands a command to a host — long-polling
    // below only decides WHEN to run it, never what it returns.
    // Attach snapRefs to any sandbox.archive in the claim, so a host that can
    // verify them skips writing a tarball the CAS already holds. A command that
    // gets none behaves exactly as before. See attachArchiveRefs.
    // A start whose env went by reference gets it here, from the sandbox row
    // (hostCommandEnv.ts); one the read cannot fill is held for redelivery.
    // Each step timed: [poll-timing] (hostPollTiming.ts) prints them for every poll that hands out work.
    let phases: PollPhases = { claim: 0, archive: 0, env: 0 };
    // Only the first claim races the host's 3 s wait for an answer's headers, so only it has a deadline
    // (hostCommandClaim.ts claimHostCommandsWithin); never twice in a row for one host, so a slow database
    // still delivers on every other poll. The claim after a long-poll wait answers when it answers, as before.
    let firstLate = false;
    const claim = async (deadlineMs = 0) => {
      const t0 = performance.now();
      const { rows: claimed, late } = await claimHostCommandsWithin(id, max, deadlineMs, claimRunnable,
        (rows) => {
          // Landed with rows: due again now, and the host told. Failed: what it may have taken is due 3 s after it
          // was picked, so the host is told then.
          if (rows) void releaseLateClaim(id, rows).then((n) => { if (n) wakeHost(id); }).catch(() => {});
          else setTimeout(() => wakeHost(id), 3_100).unref?.();
        });
      if (late) { firstLate = true; noteLateClaim(id); }
      const t1 = performance.now();
      const refs = await attachArchiveRefs(claimed);
      const t2 = performance.now();
      const out = await attachEnvByRef(refs);
      phases = { claim: t1 - t0, archive: t2 - t1, env: performance.now() - t2 };
      return out;
    };
    const answer = (out: any[], waited: boolean): string => {
      const t = performance.now();
      const body = JSON.stringify(out);
      const jsonMs = performance.now() - t;
      if (out.length && pollTimingWorthLogging(out, phases, jsonMs)) console.log(pollTimingLine(id, out, phases, jsonMs, Buffer.byteLength(body), waited));
      return body;
    };

    // Listen before the first claim, so an enqueue that commits after the
    // claim's snapshot but before the wait below still wakes this poll.
    const armed = armWork(id);
    const rows = await claim(firstClaimDeadlineMs(id));
    if ((rows as any[]).length) { armed.cancel(); return c.body(answer(rows as any[], false), 200, { 'content-type': 'application/json' }); }
    // A late first claim: answer now, so the host polls again at once (on another connection), not after a wait.
    if (firstLate) { armed.cancel(); return c.json([]); }

    // LONG-POLL. Opt-in via ?wait_ms — an agent that doesn't send it behaves exactly as
    // before, so CP and host-agent can roll out in either order.
    //
    // Why this exists: the agent's 25 ms busy-loop made this endpoint 55.6% of all
    // database table-scan load and ~50 of 57 tx/s, and its cost scales with DB RTT, so a
    // US control plane on the EU database would pin most of a pooled connection per host
    // just asking "anything yet?". Holding the request open costs a socket, not a
    // connection: the DB is released the moment the claim above returns.
    //
    // Delivery gets FASTER, not slower — an enqueue wakes the waiter immediately instead
    // of waiting out the remainder of a sleep.
    const waitMs = Math.min(Math.max(parseInt(c.req.query('wait_ms') ?? '0') || 0, 0), MAX_POLL_WAIT_MS);
    if (waitMs === 0) { armed.cancel(); return c.json(rows); }

    // Never hold a request open while draining — the swap would sit behind it.
    if (waitsDisabled()) { armed.cancel(); return c.json(rows); }

    // STREAM THE RESPONSE so the HEADERS go out NOW and only the BODY waits.
    //
    // This is what makes long-polling safe. The agent's loop is sequential, so a wedged
    // keep-alive connection (edge half-closed it; the request sits "awaiting headers"
    // forever) used to freeze ALL command pickup until the client timeout — measured
    // live as a 27.7 s queue delay. The previous fix was to cut that timeout to 3 s,
    // which long-polling would otherwise force us to give back, because a held-open poll
    // and a dead socket look identical when both are silent.
    //
    // Flushing headers immediately breaks that tie: a healthy CP answers with headers in
    // milliseconds no matter how long the body takes, so the agent can keep a TIGHT
    // ResponseHeaderTimeout (wedge detected as fast as before) while allowing a long body
    // wait. Liveness is proven by the headers; the body carries the result.
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        // PRIMING BYTE. Bun does not put response headers on the wire until the stream
        // produces its first chunk — verified: without this, headers and body both
        // arrived together at 1511 ms in a 1500 ms-delay probe, which would make the
        // agent's 3 s ResponseHeaderTimeout kill every long-poll longer than 3 s.
        // A single space forces the headers out immediately and is skipped by every JSON
        // parser (Go's json.Decoder included), so the payload is unaffected.
        controller.enqueue(new TextEncoder().encode(' '));
        try {
          const woken = await armed.wait(waitMs, c.req.raw.signal);
          void woken;

          // Client gone (agent restarted, proxy dropped it, CP draining)? Do NOT claim.
          // Claiming marks rows in_progress for a receiver that no longer exists, and they
          // then sit un-acked until the 3 s redelivery window — so every dropped poll would
          // add 3 s to a command's delivery. Pinned by the disconnect test in
          // commandLongPoll.int.test.ts, which failed exactly this way without the guard.
          //
          // Otherwise claim whether we were woken or timed out: the wakeup bus is
          // in-process, so a command enqueued by the other blue-green colour never signals
          // us. The timeout IS the correctness backstop; the wakeup is only the fast path.
          const out = c.req.raw.signal?.aborted ? [] : await claim();
          // The agent asks again the moment this answer lands: count it as polling
          // from now (the claim above can take a while), not from when the wait ended.
          if (!c.req.raw.signal?.aborted) markAnswered(id);
          controller.enqueue(new TextEncoder().encode(answer(out as any[], true)));
        } catch {
          // Any failure mid-wait yields an empty batch rather than a torn body: the agent
          // treats it as "no work" and re-polls, and nothing is lost — on this path the
          // rows were never claimed.
          controller.enqueue(new TextEncoder().encode('[]'));
        } finally {
          controller.close();
        }
      },
    });
    return new Response(body, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  })

  // A host agent that just started gives back what its previous process held: acked
  // claims that process never finished (hostCommandReaper.ts releasePreviousAgentClaims).
  // Called once, before the agent's first poll.
  .post('/:id/commands/release-claims', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    // Lazy: several hosts.ts unit tests mock db/client without dbControl.
    const { releasePreviousAgentClaims } = await import('../hostCommandReaper');
    const { retried, failed } = await releasePreviousAgentClaims(id);
    // A merge failed here still holds its jobs (and the volume's FIFO): send
    // them on now, as the heartbeat's dead-agent check would have.
    await afterVolCommandsDiedWithAgent(id, failed);
    if (retried.length + failed.length) {
      console.warn(`[hosts] ${id}: the restarted agent released ${retried.length + failed.length} claim(s) its predecessor never finished: ` +
        `${retried.length} re-queued, ${failed.length} failed (${[...retried, ...failed].map((r) => r.op).join(', ')})`);
    }
    return c.json({ ok: true, retried: retried.length, failed: failed.length, ops: [...retried, ...failed].map((r) => r.op) });
  })

  // Delivery receipt: the host-agent confirms it RECEIVED these commands.
  // Unacked commands get redelivered by the poll query above.
  .post('/:id/commands/ack', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = z.object({ ids: z.array(z.string()).max(HOST_COMMAND_ACK_MAX) }).parse(await c.req.json());
    if (body.ids.length) {
      await db.update(hostCommands).set({ ackedAt: new Date() }).where(and(
        inArray(hostCommands.id, body.ids),
        eq(hostCommands.hostId, id),
      ));
    }
    return c.json({ ok: true });
  })

  // POST /internal/hosts/:id/net-usage {agentInstanceId, records: [{sandboxId, epoch, egressBytes, final?}]}
  //
  // Cumulative egress counters per (sandbox, epoch) from this host's network
  // accounting (egressMetering.ts). Answers with every record applied now or
  // earlier; the host keeps (and resends) anything not acked. A malformed record
  // is skipped rather than failing the batch, so one bad entry cannot wedge the
  // host's spool.
  .post('/:id/net-usage', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { NetUsageBody, ingestNetUsage } = await import('../egressMetering');
    const parsed = NetUsageBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid net-usage body', issues: parsed.error.issues.slice(0, 5) }, 400);
    const { acked, skipped } = await ingestNetUsage(id, parsed.data.records);
    if (skipped) console.warn(`[egress] host ${id} sent ${skipped} malformed net-usage record(s); not acked`);
    return c.json({ acked });
  })

  // POST /internal/hosts/:id/egress-flows {ask?: [sandboxId], flows?: [{sandboxId, ip, port, proto}]}
  //
  // The host's flow sampler (netflows.go): which of the asked sandboxes are
  // runner VMs (the host records no one else's flows), and the runner VMs' new
  // internet destinations for the mining-pool check (runners/egressFlows.ts).
  .post('/:id/egress-flows', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { EgressFlowsBody, ingestEgressFlows } = await import('../runners/egressFlows');
    const parsed = EgressFlowsBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid egress-flows body', issues: parsed.error.issues.slice(0, 5) }, 400);
    const { runners } = await ingestEgressFlows(id, parsed.data);
    return c.json({ runners });
  })

  // POST /internal/hosts/:id/residential-proxy {sandboxIds}
  //
  // The proxy URL, with Platinum's provider credential in it, for each
  // residential sandbox placed on this host whose org may still spend
  // (residentialProxy.ts). A sandbox left out is refused and the host fails its
  // web connections closed. The URL is built per request: never stored, never
  // logged.
  .post('/:id/residential-proxy', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = z.object({ sandboxIds: z.array(z.string().min(1).max(128)).min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid residential-proxy body' }, 400);
    const { residentialGrants } = await import('../residentialGrants');
    return c.json({ items: await residentialGrants(id, body.data.sandboxIds) });
  })

  // POST /internal/hosts/:id/cell-state {cells: [{id, ok, error?, state?}]}
  //
  // Every running cell's celld /state summary, as this host read it
  // (cellstate.go); replaces the host's previous report. See cellStates.ts.
  .post('/:id/cell-state', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { CellStateBody, ingestCellStates } = await import('../cellStates');
    const parsed = CellStateBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid cell-state body', issues: parsed.error.issues.slice(0, 5) }, 400);
    await ingestCellStates(id, parsed.data.cells);
    return c.json({ ok: true });
  })

  // POST /internal/hosts/:id/evictable-stop-snaps {olderThanMin, limit}
  //
  // Which of this host's stopped sandboxes may drop their LOCAL memory image.
  // The host cannot know that on its own: only this side knows whether the
  // push for the CURRENT stop landed (published under the current capture token,
  // or snap_refs_uploaded_at >= stopped_at for rows without one - the same
  // snapRefsFreshForCurrentStop guard /start and migration.ts apply) and
  // whether the refs are complete. Prod 2026-09-15: ~9 TB of memory images of
  // stopped sandboxes, every one already in S3, sat on three 6.8 TB disks and
  // held them at the 85 % reclaim line; see stopsnap_evict.go on the host.
  //
  // Oldest stop first, so a resume soon after a stop stays local as long as
  // possible. Completeness is the rebalancer's necessary-conditions set; the
  // resume path fetches by these same keys.
  // ── Volumes v1: host → CP (contract section 6) ────────────────────────────
  // hostSelfGuard pins the caller to its own id; the handlers then require it
  // to own the mount (volume_mounts.host_id) or be the volume's gateway
  // (volumes.gateway_host_id). Each path is on hostConfinement's allowlist.
  .post('/:id/vol/intents', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostBeginIntent(id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  .post('/:id/vol/intents/:intentId/release', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostReleaseIntent(id, c.req.param('intentId'));
    return c.json(r.body, r.status as any);
  })
  .post('/:id/vol/commits', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    // Upload time (the body read) is logged apart from the handler's own, so the
    // access log's duration is not read as control-plane work.
    const { readCommitBody, logCommitBody } = await import('../vol/commitBody');
    const body = await readCommitBody(c.req.raw);
    if (!body.ok) {
      logCommitBody(id, body, 0, body.status);
      return c.json({ error: body.error, code: 'invalid_body' }, body.status);
    }
    const t0 = performance.now();
    let status = 500;
    try {
      const r = await hostSubmitCommit(id, body.json);
      status = r.status;
      return c.json(r.body, r.status as any);
    } finally {
      logCommitBody(id, body, Math.round(performance.now() - t0), status);
    }
  })
  .get('/:id/vol/mounts/:mountId/head', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostMountHead(id, c.req.param('mountId'), { afterJob: c.req.query('afterJob'), waitMs: c.req.query('waitMs'), settled: c.req.query('settled'), from: c.req.query('from'), fromLanded: c.req.query('fromLanded') });
    return c.json(r.body, r.status as any);
  })
  // The same long-poll as a POST, for an agent helper that only posts.
  .post('/:id/vol/mounts/:mountId/head', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostMountHead(id, c.req.param('mountId'), { afterJob: c.req.query('afterJob'), waitMs: c.req.query('waitMs') });
    return c.json(r.body, r.status as any);
  })
  // The drive change log (vol/driveLog.ts): a writer appends, a reader drains.
  .post('/:id/vol/mounts/:mountId/log', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostAppendDriveLog(id, c.req.param('mountId'), await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  .get('/:id/vol/mounts/:mountId/log', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostReadDriveLog(id, c.req.param('mountId'), { after: c.req.query('after'), limit: c.req.query('limit'), applied: c.req.query('applied') });
    return c.json(r.body, r.status as any);
  })
  // The in-guest `pt-vol wait` (vol/handoff.ts).
  .get('/:id/vol/mounts/:mountId/wait', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostMountWait(id, c.req.param('mountId'), { commit: c.req.query('commit'), waitMs: c.req.query('waitMs') });
    return c.json(r.body, r.status as any);
  })
  .post('/:id/vol/mounts/:mountId/report', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostReportMount(id, c.req.param('mountId'), await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // A writer's image carries ext4 features the host does not read (vol/ext4Features.ts).
  .post('/:id/vol/mounts/:mountId/ext4-features', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await recordExt4Features(id, c.req.param('mountId'), await c.req.json().catch(() => null));
    if (r === 'bad') return c.json({ error: 'features must list ext4 feature names', code: 'bad_request' }, 400);
    if (r === 'denied') return c.json({ error: 'this host does not serve that mount', code: 'forbidden' }, 403);
    // Before the migration: answered as a route not here yet, so the host asks
    // again after its backoff rather than taking it as kept.
    if (r === 'not_stored') return c.json({ error: 'ext4 feature reports are not stored yet', code: 'not_found' }, 404);
    return c.json({}, 200);
  })
  .post('/:id/vol/merges/complete', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostCompleteMerge(id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // A running merge that is making progress asks for more time (vol/hostApi.ts hostExtendMerge).
  .post('/:id/vol/merges/:commandId/extend', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostExtendMerge(id, c.req.param('commandId'), await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // Fast commits: the inline metadata of a commit reached S3; fast-acked
  // blocks reached S3; and a reader's fallback for metadata still held in
  // Postgres (raw bytes, sha verified by the reader).
  .post('/:id/vol/commits/:commitId/meta-flushed', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostMetaFlushed(id, c.req.param('commitId'));
    return c.json(r.body, r.status as any);
  })
  // What the control plane recorded for a commit id (a retry's lookup
  // before it writes the commit's index.bin).
  .post('/:id/vol/commits/:commitId/lookup', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { hostLookupCommit } = await import('../vol/hostApi');
    const r = await hostLookupCommit(id, c.req.param('commitId'), await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // ptxp-v2 P1: the file index of a commit accepted without one landed.
  .post('/:id/vol/commits/:commitId/index', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { hostCommitIndexed } = await import('../vol/hostApi');
    const r = await hostCommitIndexed(id, c.req.param('commitId'), await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  .post('/:id/vol/blocks/flushed', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostBlocksFlushed(id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // vol_v 17: a host's flushed, meta-flushed and stored reports, batched
  // (vol/hostApi.ts hostReports). The body may come zstd, as a commit's does.
  .post('/:id/vol/reports', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { readCommitBody } = await import('../vol/commitBody');
    const body = await readCommitBody(c.req.raw);
    if (!body.ok) return c.json({ error: body.error, code: 'invalid_body' }, body.status);
    const r = await hostReports(id, body.json);
    return c.json(r.body, r.status as any);
  })
  // What a build on this host needs and its command does not say, asked for as it starts: a repository's
  // token (buildToken.ts), or the login of an image it pulls for an app (apps/imageLogin.ts).
  .post('/:id/build-login', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { buildLogin } = await import('../apps/imageLogin');
    const asked = await c.req.json().catch(() => null);
    const r = await buildToken(id, asked) ?? await buildLogin(id, asked);
    c.header('cache-control', 'no-store');
    return c.json(r.body, r.status as any);
  })
  // Where a build on this host puts the site it made of a repository (apps/siteFolder.ts).
  .post('/:id/build-folder', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { siteFolderUpload } = await import('../apps/siteFolder');
    const r = await siteFolderUpload(id, await c.req.json().catch(() => null));
    c.header('cache-control', 'no-store');
    return c.json(r.body, r.status as any);
  })
  // Shared volumes: a credential per volume this host serves an attachment
  // of, for its clients to present to metad (vol/sharedfsAccess.ts).
  .post('/:id/vol/sharedfs/credentials', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const { hostSharedfsCredentials } = await import('../vol/sharedfsAccess');
    const r = await hostSharedfsCredentials(db, id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // Format 2: the chunk catalog a commit dedups its new chunks against
  // (vol/chunks.ts), and where it stored them.
  .post('/:id/vol/chunks/claim', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostClaimChunks(id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  .post('/:id/vol/chunks/stored', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostChunksStored(id, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  .get('/:id/vol/meta/:kind/:sha', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const r = await hostGetMeta(id, c.req.param('kind'), c.req.param('sha'), { volumeId: c.req.query('volumeId'), commitId: c.req.query('commitId') });
    if ('bytes' in r) return c.body(r.bytes as any, 200, { 'content-type': 'application/octet-stream', 'x-pt-sha256': c.req.param('sha') });
    return c.json(r.body, r.status as any);
  })

  // POST /internal/hosts/:id/evictable-scratch {limit}: stopped sandboxes'
  // scratch files on this host, oldest stop first — what the host may delete
  // under disk pressure (scratchDisk.ts). Never a running sandbox's.
  .post('/:id/evictable-scratch', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({ limit: z.number().int().min(1).max(500).default(50) }).parse(await c.req.json().catch(() => ({})));
    const { evictableScratch } = await import('../scratchDisk');
    return c.json({ scratch: await evictableScratch(hostId, body.limit) });
  })
  // POST /internal/hosts/:id/scratch/evicted {sandboxIds}: the host deleted
  // these scratch files under disk pressure; they stop billing now rather than
  // at its next report.
  .post('/:id/scratch/evicted', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({ sandboxIds: z.array(z.string().max(128)).max(500) }).parse(await c.req.json().catch(() => ({ sandboxIds: [] })));
    const { markScratchEvicted } = await import('../scratchDisk');
    return c.json({ evicted: await markScratchEvicted(hostId, body.sandboxIds) });
  })

  .post('/:id/evictable-stop-snaps', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({
      olderThanMin: z.number().int().min(5).max(60 * 24 * 30).default(180),
      limit: z.number().int().min(1).max(5000).default(500),
      // The host's steady-state sweep: this side sets the lifetime
      // (stopsnap.local_ttl_min). The host only sends it while its data disk
      // has room; the disk-pressure path asks for an exact age instead.
      steady: z.boolean().optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const olderThanMin = body.steady
      ? Math.min(60 * 24, Math.max(5, Math.floor(cfgNumber(K.STOP_SNAP_LOCAL_TTL_MIN))))
      : body.olderThanMin;
    const rows = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${hostId} AND deleted_at IS NULL AND state = 'stopped'
         AND stopped_at IS NOT NULL
         AND stopped_at < now() - make_interval(mins => ${olderThanMin})
         AND snap_refs_uploaded_at IS NOT NULL
         AND (snap_refs_uploaded_at >= stopped_at OR snap_refs_capture_token = snap_capture_token)
         AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
         AND snap_refs_sidecar_key IS NOT NULL AND snap_refs_descriptor_key IS NOT NULL
         AND snap_refs_descriptor_etag IS NOT NULL AND snap_refs_bucket IS NOT NULL
         AND COALESCE(snap_refs_generation, '') <> ''
         AND COALESCE(snap_refs_mem_size, 0) > 0
       ORDER BY stopped_at ASC
       LIMIT ${body.limit}`) as any[];
    return c.json({ ids: rows.map((r) => r.id as string), olderThanMin });
  })

  .post('/:id/commands/complete', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const read = await readBoundedJsonBody(c);
    if (!read.ok) {
      if (read.tooLarge) {
        return c.json({ error: 'completion request body too large', code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES }, 413);
      }
      return c.json({ error: 'invalid completion request body' }, 400);
    }
    const parsedBody = CompleteBody.safeParse(read.value);
    if (!parsedBody.success) return c.json({ error: 'invalid completion request body' }, 400);
    const body = parsedBody.data;
    // hosts.complete_pipelined_stop: a /stop or /pause's report in two round trips (completeStopInTwoTrips).
    // Null: nothing was kept, and the ordinary path below takes it (a late stop included).
    if (stopTwoTripEligible(body)) {
      const stopOrg = stopTwoTripWanted(body);
      if (stopOrg) {
        const answered = await completeStopInTwoTrips(c, hostId, body, stopOrg);
        if (answered) return answered;
      }
    }
    // hosts.complete_pipelined: a running report of a create, restore or start in one round trip
    // (completeRunningInOneTrip). Null: nothing was kept, and the ordinary path below takes it.
    const hotResume = (body.result as any)?.hotPause === true && !!body.sandboxStateUpdate?.sandboxId
      && bootHintIsHot(body.sandboxStateUpdate.sandboxId, body.commandId);
    const oneTrip = oneTripCompletionEligible(body, hotResume) ? oneTripWanted(body.sandboxStateUpdate!.sandboxId, body.commandId) : null;
    if (oneTrip) {
      const answered = await completeRunningInOneTrip(c, hostId, body, oneTrip.peer ? oneTrip.orgId : undefined);
      if (answered) return answered;
    }
    // hosts.complete_pipelined_snapshot: the done report of a user snapshot this control plane enqueued, in one
    // round trip (completeSnapshotInOneTrip). The hint is taken by any report of its command: it is tried once.
    const snapshotHint = takeSnapshotCapture(body.commandId);
    if (snapshotHint && snapshotOneTripEligible(body) && completePipelinedSnapshotEnabled(snapshotHint.orgId)) {
      const answered = await completeSnapshotInOneTrip(c, hostId, body, snapshotHint);
      if (answered) return answered;
    }
    // Capture the original command so the audit row knows what op finished
    // and which sandbox it was for. Without this we'd lose the lineage once
    // the row is mutated below.
    //
    // Scoped to the calling host. Defence in depth rather than a hole being
    // closed: the finalize UPDATE below already carries `hostId` in its WHERE
    // and returns early when it matches nothing, so naming another host's
    // commandId never reaches the ratify block today. But this row is what the
    // ratify binding is derived from, and a binding read from a row the caller
    // could choose is one refactor away from being no binding at all. Reading it
    // scoped costs nothing and removes that dependency.
    // A logapply's carried rows stay in the database (COMPLETION_COMMAND_COLUMNS).
    const [origCmd] = await db.select(COMPLETION_COMMAND_COLUMNS).from(hostCommands)
      .where(and(eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId))).limit(1);

    // Idempotency: the host-agent retries lost completion posts, so a
    // duplicate can arrive after the command was already finalized. Applying
    // it twice would double-release capacity (releaseCapacity below) and
    // re-fire webhooks. First write wins; duplicates are acknowledged as-is.
    // A LATE STOP IS NOT A DUPLICATE. The host is telling us the VM it owns is
    // paused with a snapshot on disk. The command's own deadline is evidence
    // about the QUEUE, not about the VM.
    //
    // Prod 2026-09-15 18:20-18:50 UTC, node-4: a second stop sat on the host
    // behind the first stop's S3 push (see host-agent pause.go, snapUploadCancels).
    // The reconciler timed the command out ("in_progress past visibility_timeout,
    // host-agent crash?"), marked it failed, and re-enqueued a stop every five
    // minutes - each of which queued on the host behind the same push. When the
    // push finally failed at 18:43:25 the FIRST queued goroutine paused the VM
    // (18:43:28) and posted state=stopped under its command id, cmd_01M2K4S7...,
    // which this handler had marked failed at 18:25. `duplicate: true`, HTTP 200,
    // nothing applied. The row stayed 'stopping' with the VM paused and the
    // user's /start answering 409 until an operator UPDATEd it by hand.
    //
    // So a finalized sandbox.stop whose completion carries state=stopped is let
    // through to the transaction below. The finalize UPDATE there matches no
    // row (finished_at is set), which is fine - lateStop keeps that from being
    // read as a duplicate race - and the state update then runs through the
    // SAME ownership gate every completion uses: placement-owned by this host,
    // and causally owned only while the row is still 'stopping'/'migrating'. A
    // row the user already started again is 'running' and is left alone.
    const lateStop = !!origCmd?.finishedAt
      && origCmd.op === 'sandbox.stop'
      && body.sandboxStateUpdate?.state === 'stopped'
      && body.sandboxStateUpdate.sandboxId === origCmd.sandboxId;
    // A boot's mounted reports, carried by its completion (host vol_carry.go)
    // instead of sent one round trip each before it. The answer says they
    // were handled (applied, or rightly left alone): a host that does not
    // hear it sends them on their own, as an older control plane needs.
    const carried = carriedMountReports(origCmd?.op, body);
    const carryAck = carried.length ? { volMountedHandled: true } : {};
    if (origCmd?.finishedAt && !lateStop) {
      // A delete the CP timed out still closed its mounts: the ones it left
      // unflushed are draining, and their rows must say so before a reaper
      // ends them (guarded by host and generation, so a resend is a no-op).
      if (origCmd.op === 'sandbox.delete' && origCmd.sandboxId && Array.isArray((body.result as any)?.volUnflushed)) {
        await markUnflushedOnDelete(hostId, origCmd.sandboxId, (body.result as any).volUnflushed)
          .catch((e) => console.warn(`[commands] late ${origCmd.id} volUnflushed: ${e?.message ?? e}`));
      }
      // A resent completion of a boot that ran: its reports land now if the
      // first copy's did not (only on rows still pending). A command the
      // control plane already failed (reaped) gets none: its mounts were
      // parked, and a mounted report would bring them back.
      if (carried.length && origCmd.status === 'done') await applyCarriedMountReports(hostId, carried);
      return c.json({ ok: true, duplicate: true, ...carryAck });
    }
    if (lateStop) {
      console.warn(`[commands] late completion for finalized ${origCmd!.op} ${origCmd!.id} (${origCmd!.status} at ` +
        `${origCmd!.finishedAt?.toISOString()}) carries state=stopped for ${origCmd!.sandboxId} - applying if the row is still stopping`);
    }

	if (origCmd?.op === 'sandbox.stop' && body.sandboxStateUpdate?.snapCaptureToken
	  && (body.sandboxStateUpdate.snapCaptureToken !== body.commandId
	    || body.sandboxStateUpdate.sandboxId !== origCmd.sandboxId)) {
	  return c.json({ error: 'snapshot capture token must match its sandbox.stop command' }, 400);
	}

    // Synthetic completions. watchCHExit (host-agent) posts commandId
    // 'synthetic-death-<sbx>' when a CH process dies UNEXPECTEDLY — there is
    // no host_commands row to finalize, so the generic transaction below hits
    // its 0-rows-finalized guard and SILENTLY DROPPED the stateUpdate: the
    // dead VM's row stayed 'running' until a reaper guessed (and the ping
    // reaper's guess used to soft-delete it — the sandbox just vanished).
    // Apply the transition directly, idempotently: only a live-state row on
    // THIS host flips, so a late/duplicate notification can't clobber a row
    // that already converged (e.g. the user /stop'd in the meantime).
    if (!origCmd && body.commandId.startsWith('synthetic-death-') && body.sandboxStateUpdate?.state === 'failed-start') {
      const u = body.sandboxStateUpdate;
      // The id names the sandbox whose CH died. A report about any other one
      // is not this notification, whoever sent it.
      if (body.commandId !== `synthetic-death-${u.sandboxId}`) {
        return c.json({ error: 'synthetic death report must name its own sandbox' }, 400);
      }
      const flipped = await db.execute(sql`
        WITH prev AS (
          SELECT state FROM ${sandboxes} WHERE id = ${u.sandboxId}
        )
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               stopped_at = NOW(),
               error_message = ${u.errorMessage ?? 'host-agent: CH process exited'}
         WHERE id = ${u.sandboxId} AND host_id = ${hostId} AND deleted_at IS NULL
           AND state IN ('running', 'starting', 'resuming')
        RETURNING id, cpu, ram_mb, disk_gb, gpus, org_id, created_by, stopped_at,
                  (metadata->>'pool') AS pool, (SELECT state FROM prev) AS prev_state
      `);
      const dead = (flipped as any[])[0];
      if (dead) {
        // Same hole as the phantom reaper above, reached by a different door: a
        // CH that dies under a running guest ends a compute interval nobody
        // billed. The synthetic completion is the only report of that death, so
        // the residual is settled here or not at all.
        await flushReapedResidual([dead as ReapedRow], 'synthetic CH-death');
        await releaseCapacity(hostId, dead.cpu, dead.ram_mb, dead.disk_gb, dead.gpus ?? 0).catch(() => {});
        const { recordHostEvent } = await import('../hostEvents');
        // A clean exit status 0 means the guest powered itself off; release
        // and failed-start stay the same, but it is not a crash to page on.
        const cleanExit = body.result?.cleanExit === true;
        recordHostEvent({
          hostId,
          sandboxId: u.sandboxId,
          kind: 'ch_died',
          severity: cleanExit ? 'warn' : 'error',
          message: u.errorMessage ?? 'CH process exited unexpectedly',
          // Only this synthetic report uses chExit. Other command results,
          // old agents and malformed optional evidence keep the old context.
          context: { synthetic: true, ...(cfgBool(K.CH_EXIT_EVIDENCE) && typeof body.result?.chExit === 'string'
            ? { chExit: body.result.chExit.slice(0, 256) } : {}) },
        });
        console.warn(`[hosts] synthetic CH-death applied: ${u.sandboxId} → failed-start (host=${hostId})`);
        // A CH that died while it restored a relocated memory resume (the rig
        // case: CpuidCheckCompatibility, then SIGSYS on the way out). This report
        // lands before the start's own failure, which then reads as stale, so
        // the box goes back to the host that kept its copy here
        // (relocationOrigin.ts).
        if (dead.prev_state !== 'running') {
          const { returnToRelocationOrigin } = await import('../relocationOrigin');
          await returnToRelocationOrigin(u.sandboxId, hostId, u.errorMessage ?? 'host-agent: CH process exited')
            .catch((e: any) => console.warn(`[hosts] relocation origin of ${u.sandboxId}: ${e?.message ?? e}`));
        }
      }
      return c.json({ ok: true, synthetic: true, applied: !!dead });
    }

    // A completion reports on the sandbox its command was issued for, and on
    // nothing else. The state payload is the host's word, so it is bound here to
    // the subject the control plane wrote when it enqueued the command: a state
    // for any other sandbox is dropped and the command finalized without it.
    // 'deleted' is bound to the two ops that end their sandbox; from any other
    // op it would tombstone a row nobody asked to delete.
    if (origCmd && body.sandboxStateUpdate) {
      const u = body.sandboxStateUpdate;
      const subject = commandSandboxId(origCmd);
      // A state no host writes (sandboxState.ts HOST_REPORTED_SANDBOX_STATES)
      // would be mirrored verbatim, and every state list would misread it.
      const reason = !hostReportFromStates(u.state)
        ? `reports state ${JSON.stringify(u.state).slice(0, 40)}, which no host writes`
        : u.sandboxId !== subject
        ? `names ${u.sandboxId}, but ${origCmd.op} ${origCmd.id} was issued for ${subject ?? 'no sandbox'}`
        : u.state === 'deleted' && !DELETING_OPS.has(origCmd.op)
        ? `reports deleted from ${origCmd.op}, which does not delete a sandbox`
        : null;
      if (reason) {
        console.warn(`[hosts] dropped state=${u.state} from host ${hostId}: ${reason}`);
        recordHostEvent({
          hostId, sandboxId: subject, kind: 'state_update_refused', severity: 'warn',
          message: `completion state update refused: ${reason}`,
          context: { commandId: origCmd.id, op: origCmd.op, reportedSandboxId: u.sandboxId, state: u.state },
        });
        body.sandboxStateUpdate = undefined;
      }
    }
    // The carried reports land before the finalize below commits the boot's
    // running state, as a report sent first did: no reader, on this process
    // or another, sees the sandbox running with its mounts still pending. A
    // state update refused above carries none.
    if (carried.length && body.sandboxStateUpdate) await applyCarriedMountReports(hostId, carried);
    // Likewise a sync's head: the mount shows it before the command reads
    // done, or a drive fan-out in between sends it another (vol/hostApi.ts).
    await recordSyncedHead(origCmd, body);

    // Auto-retry on transient failures: if the agent reported 'failed' AND
    // the command has retry budget left, re-enqueue (status=pending,
    // picked_at=null, attempts+1) instead of finalizing. The host-agent's
    // poll picks it up next tick. NO state propagation in the retry path —
    // the sandbox/volume/template stays in its provisioning state until either
    // a retry succeeds or attempts is exhausted.
    //
    // Template builds get their OWN classified budget (buildRetry.ts) — the
    // 2026-07-24 incident: an 18.9% build-fail rate that was ~90% TRANSIENT
    // (registry/apt/uv/git-bake blips), permanently failing templates because every
    // build op is maxAttempts=1. We retry them HERE, on the explicit host 'failed'
    // completion (the build process has already exited → a rerun can't race a live
    // rootfs writer), UNLESS the failure is deterministic (isTerminalBuildFailure:
    // bad image ref / boot-test fail / EPERM / ENOSPC) or the tenant's own step
    // hung past the host's active-time ceiling. This is DELIBERATELY decoupled
    // from hostCommandPolicy.maxAttempts (kept at 1) so the reconciler's
    // visibility-timeout reaper can't re-enqueue a build that's merely PAUSED-for-boots
    // and STILL RUNNING → two builds racing one rootfs write.
    const isBuild = isBuildOp(origCmd?.op);
    // Said in our words before anything judges, bills or keeps it (buildRetry.ts).
    const refusal = isBuild && body.status === 'failed' ? hostRefusal(origCmd!.payload, body.errorMessage, (body.result as { buildLogs?: string } | undefined)?.buildLogs) : null;
    if (refusal) {
      const said = body.errorMessage!, r = (body.result ?? {}) as { buildLogs?: unknown };
      if (typeof r.buildLogs === 'string') r.buildLogs = r.buildLogs.replaceAll(said, refusal);
      body.errorMessage = refusal;
    }
    // An app's build can print what it was given. All of it, plain variables too,
    // stays out of what is told on from here (events, alerts, this log): nothing
    // can take it out of those later. What stays in the build's own rows is masked
    // when its log is closed, and only of secrets, as the log is (apps/platform.ts).
    const { appId, buildEnv } = (origCmd?.payload ?? {}) as { appId?: string; buildEnv?: Record<string, string> };
    const token = appId ? tokenOf(origCmd?.payload) : '';
    const toldError = body.errorMessage && appId
      ? token === null ? NOT_SHOWN.trim() : redactError(body.errorMessage, [token, ...Object.values(buildEnv ?? {})]) : body.errorMessage;
    const buildTerminal = isBuild && body.status === 'failed'
      && isTerminalBuildFailure(body.errorMessage, (body.result as any)?.buildLogs);
    const snapshotStartRetryRefs = body.status === 'failed'
      ? retryableSnapshotStartRefs(origCmd?.op, body.errorMessage, origCmd?.payload, body.result)
      : null;
    // A failed stateful-template restore is retried ONCE as a cold boot of the
    // same sandbox (restoreColdFallback.ts): the rotation below swaps the op and
    // payload. Only the first attempt of a restore_clone that carries its cold
    // payload, and only a failure the host tore down after launch.
    const restoreColdPayload = body.status === 'failed' && origCmd?.op === 'sandbox.restore_clone'
      && (origCmd.attempts ?? 0) === 0 && isRestoreColdFallbackFailure(body.errorMessage)
      ? coldPayloadFromRestore(origCmd.payload)
      : null;
    const effMaxAttempts = isBuild ? BUILD_MAX_ATTEMPTS
      : snapshotStartRetryRefs || restoreColdPayload ? 2
      : (origCmd?.maxAttempts ?? 1);
    // A host without room did not try the build. Each is asked once (afterRefusal).
    const attemptsAfter = (origCmd?.attempts ?? 0) + (refusal === NO_ROOM_HOST ? 0 : 1);
    // A benign failure means the command's subject is already gone (box
    // stopped/deleted between enqueue and execution) — there is nothing a
    // retry can do except send the host another no-op and log another failure.
    // Now that retries actually execute (the 2026-08-21 id-rotation fix), a
    // benign backup failure burned its whole budget in ~2s, tripling the
    // cmd_failed noise the benign classifier exists to suppress.
    const benignFailure = body.status === 'failed'
      && isBenignCommandFailure(origCmd?.op, body.errorMessage);
    // A build its host refused is only worth another attempt on a host that can take it.
    // It waits there for a slot, as on any host it is given.
    const taker = refusal && attemptsAfter < effMaxAttempts
      ? await import('../buildScheduler').then((m) => m.afterRefusal(origCmd!, hostId, refusal)).catch((e: any) => {
        console.warn(`[hosts] build ${body.commandId}: no host picked after a refusal (${e?.message ?? e})`);
        return null;
      }) : null;
    const willRetry = body.status === 'failed' && !!origCmd
      && attemptsAfter < effMaxAttempts && !buildTerminal && !benignFailure && (!refusal || !!taker);
    let staleSnapshotStartCompletion = false;
    // The restore's sandbox was deleted, re-placed or otherwise moved on: no
    // cold boot. The completion then finalizes like any other failure.
    let restoreFallbackDeclined = false;
    let snapshotEpochMismatch: SnapshotEpochMismatch | null = null;
    // What a sandbox.start this completion records restored (startRestore.ts).
    let startRestored: { sandboxId: string; info: StartRestoreInfo } | null = null;
    // What a sandbox.stop this completion records saved (startRestore.ts): set
    // only for a stop that reached `stopped`, null when its host did not say.
    let stopMemorySaved: boolean | null | undefined;
    if (willRetry) {
      // The retry gets a FRESH id. The host-agent dedupes deliveries by command
      // id and keeps each id for 30s AFTER completion (inflightCmds grace), and
      // its receipt-ack covers swallowed duplicates too. A retry re-queued
      // under the SAME id was therefore redelivered inside that grace window,
      // silently dropped, and acked — leaving the row in_progress+acked with
      // nobody executing it, until the 10-minute build-stall reaper failed the
      // template (prod 2026-08-21, cmd_01M0J1TMN76478RMMCCQ1ZG6NH). A new id
      // makes the retry a genuinely new delivery; a stale ack or duplicate
      // complete for the old id then matches nothing, which is the safe no-op.
      const retryId = `cmd_${ulid()}`;
      // A build's LAST attempt runs on another host. The retry re-queues here,
      // and this host has just freed a slot, so reconcileQueuedBuilds never moves
      // it: a failure this host causes (egress, registry mirror, podman state)
      // used to burn every attempt here and end as "retries exhausted". The
      // middle attempt stays to reuse this host's layer cache. Safe to move: the
      // host reported 'failed', so its build has exited, and the payload names no
      // host. A failed pick keeps the retry here.
      let movedTo: string | null = taker && taker.hostId !== hostId ? taker.hostId : null;
      const movedTemplateId = isBuild ? (origCmd!.payload as any)?.templateId : null;
      if (isBuild && !refusal && attemptsAfter === effMaxAttempts - 1 && typeof movedTemplateId === 'string') {
        try {
          const [t] = await db.execute(sql`
            SELECT t.org_id, t.name, COALESCE(t.region, h.region) AS region
              FROM templates t, hosts h
             WHERE t.id = ${movedTemplateId} AND h.id = ${hostId} AND t.state = 'building'
          `) as any[];
          if (t) {
            const { buildMoveTarget } = await import('../buildScheduler');
            movedTo = await buildMoveTarget({ orgId: t.org_id, name: t.name, region: t.region, payload: origCmd!.payload }, hostId, { sourceCanRun: true });
          }
        } catch (e: any) {
          console.warn(`[hosts] build retry ${body.commandId}: no other host picked (${e?.message ?? e}); retrying on ${hostId}`);
        }
      }
      const rotated = await db.transaction(async (tx) => {
        // Match terminal completion's command -> sandbox lock order. Two
        // contradictory completion posts can race, but neither can deadlock
        // while each holds one of these rows and waits for the other.
        const [liveCommand] = await tx.select({ id: hostCommands.id }).from(hostCommands)
          .where(and(
            eq(hostCommands.id, body.commandId),
            eq(hostCommands.hostId, hostId),
            sql`${hostCommands.finishedAt} IS NULL`,
          )).limit(1).for('update');
        if (!liveCommand) return false;
        if (snapshotStartRetryRefs && origCmd?.sandboxId) {
          // The command row stays locked through this lifecycle-owner check and
          // id rotation. restoreLostStopSnap requires failed-start, so it cannot
          // observe a backup-eligible state between the retry decision and the
          // exact command rotation. A delete, newer stop/start, placement
          // change or refs update makes this completion stale.
          const [owner] = await tx.select({
            id: sandboxes.id, hostId: sandboxes.hostId, state: sandboxes.state,
            deletedAt: sandboxes.deletedAt, stoppedAt: sandboxes.stoppedAt,
            snapCaptureToken: sandboxes.snapCaptureToken,
            snapRefsGeneration: sandboxes.snapRefsGeneration,
            snapRefsRootfsKey: sandboxes.snapRefsRootfsKey,
            snapRefsRootfsSize: sandboxes.snapRefsRootfsSize,
            snapRefsMemKey: sandboxes.snapRefsMemKey,
            snapRefsMemSize: sandboxes.snapRefsMemSize,
            snapRefsSidecarKey: sandboxes.snapRefsSidecarKey,
            snapRefsSidecarSize: sandboxes.snapRefsSidecarSize,
            snapRefsBucket: sandboxes.snapRefsBucket,
            snapRefsDescriptorKey: sandboxes.snapRefsDescriptorKey,
            snapRefsDescriptorEtag: sandboxes.snapRefsDescriptorEtag,
            snapRefsUploadedAt: sandboxes.snapRefsUploadedAt,
            snapRefsCaptureToken: sandboxes.snapRefsCaptureToken,
          }).from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1).for('update');
          const [latestStart] = await newestLifecycleCommand(tx, origCmd.sandboxId, 'sandbox.start');
          if (!owner || owner.deletedAt || owner.hostId !== hostId || owner.state !== 'starting' ||
              latestStart?.id !== body.commandId ||
              !snapshotStartRefsUnchanged(snapshotStartRetryRefs, owner) ||
              !snapshotRefsFreshForStop(owner)) {
            staleSnapshotStartCompletion = true;
            return false;
          }
        }
        if (restoreColdPayload && origCmd?.sandboxId) {
          // Same lock order as the terminal finalize (command, then sandbox).
          // Never cold-boot a sandbox the user deleted, or one that is no longer
          // this host's provisioning row: the restore's failure is then final.
          const [owner] = await tx.select({
            hostId: sandboxes.hostId, state: sandboxes.state, deletedAt: sandboxes.deletedAt,
          }).from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1).for('update');
          if (!owner || owner.deletedAt || owner.hostId !== hostId || owner.state !== 'provisioning') {
            restoreFallbackDeclined = true;
            return false;
          }
          await tx.update(sandboxes).set({
            metadata: sql`jsonb_set(COALESCE(${sandboxes.metadata}, '{}'::jsonb), ${'{' + RESTORE_FALLBACK_META_KEY + '}'}::text[], ${JSON.stringify({
              at: new Date().toISOString(), from: body.commandId, to: retryId,
              reason: String(body.errorMessage ?? '').slice(0, 300).toWellFormed(),
            })}::jsonb)`,
          }).where(eq(sandboxes.id, origCmd.sandboxId));
        }
        const command = await tx.update(hostCommands).set({
          id: retryId,
          status: 'pending',
          pickedAt: null,
          ackedAt: null,   // fresh delivery cycle — the retry must be re-acked
          attempts: attemptsAfter,
          errorMessage: restoreColdPayload
            ? `${RESTORE_FALLBACK_MARK} ${body.errorMessage ?? ''}`.trim()
            : body.errorMessage,
          ...(restoreColdPayload ? { op: 'sandbox.create', payload: restoreColdPayload } : {}),
          // The row now ends on the target, so lineage health (buildScheduler.ts)
          // reads the source's failure from here. The host ignores the field.
          ...(taker ? {
            hostId: taker.hostId,
            payload: sql`${hostCommands.payload} || ${JSON.stringify(taker.payload)}::jsonb`,
          } : movedTo ? {
            hostId: movedTo,
            payload: sql`${hostCommands.payload} || ${JSON.stringify({
              retryMovedFrom: { hostId, err: String(body.errorMessage ?? '').slice(0, 300).toWellFormed() },
            })}::jsonb`,
          } : {}),
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
        )).returning({ id: hostCommands.id });
        if (!command.length) return false;

        return true;
      });
      // A concurrent completion may have finalized or already rotated the old
      // id after our initial read. Acknowledge that stale report without waking
      // the host or moving an owner fence a second time.
      if (!rotated && !staleSnapshotStartCompletion && !restoreFallbackDeclined) return c.json({ ok: true, duplicate: true, ...carryAck });
      if (!rotated && restoreFallbackDeclined) {
        console.warn(`[hosts] declined cold-boot fallback for ${body.commandId} (${origCmd!.sandboxId}): sandbox deleted or no longer provisioning here`);
      } else if (!rotated) {
        console.warn(`[hosts] declined stale snapshot-start retry ${body.commandId}: sandbox lifecycle or immutable refs changed`);
      } else {
        if (movedTo) {
          const { followMovedBuild } = await import('../buildScheduler');
          await followMovedBuild(movedTemplateId, hostId, movedTo);
        } else {
          wakeHost(hostId);
        }
        console.log(`[hosts] auto-retry cmd ${body.commandId} → ${retryId} op=${origCmd!.op}${restoreColdPayload ? ' → sandbox.create (cold-boot fallback)' : ''}${movedTo ? ` → host ${movedTo}` : ''} attempt=${attemptsAfter}/${effMaxAttempts} reason=${toldError}`);
      // EVERY retried op leaves a row, not just builds.
      //
      // A retry that later succeeds used to be invisible to anything but the
      // process log: the command row is rewritten in place under a fresh id, so
      // the failing attempt's error_message is overwritten by the next one and
      // the only terminal row left says 'done'. host_events is the queryable
      // timeline, and until now a non-build retry wrote nothing to it at all.
      //
      // Measured 2026-08-29 while chasing the duplicate-backup collision: a
      // fleet-wide host_events query for the `Cannot stat: No such file or
      // directory` meta.json signature returned ZERO rows, for a failure that
      // demonstrably happened and was demonstrably retried. Everything the
      // investigation needed — which command, which sandbox, which host, how
      // many attempts, what the host actually said — existed only in a log line
      // on one machine, subject to journald retention.
      //
      // severity 'warn' ON PURPOSE: a retry is not an incident. Only 'error'
      // reaches Better Stack (hostEvents.shouldCapture), so this widens what an
      // operator can QUERY without adding a single page. The 2026-08-29 chain
      // that produced 1,428 pages is the standing proof that noise here is not
      // free.
      //
      // Builds keep kind 'build_retry' — saved queries, alert history and the
      // buildRetry runbook are all keyed on it, and quietly renaming it would
      // break them for a cosmetic gain.
        {
          const { recordHostEvent } = await import('../hostEvents');
          recordHostEvent({
            hostId, sandboxId: origCmd!.sandboxId,
            kind: isBuild ? 'build_retry' : restoreColdPayload ? 'restore_cold_fallback' : 'cmd_retry', severity: 'warn',
            message: isBuild
              ? `${origCmd!.op}: transient build failure — retry ${attemptsAfter}/${effMaxAttempts}${movedTo ? ` on ${movedTo}` : ''}`
              : restoreColdPayload
              ? `${origCmd!.op}: failed — cold-boot fallback (sandbox.create): ${(body.errorMessage ?? 'no error message').slice(0, 200)}`
              : `${origCmd!.op}: failed — retry ${attemptsAfter}/${effMaxAttempts}: ${(body.errorMessage ?? 'no error message').slice(0, 200)}`,
            context: { commandId: retryId, retriedFrom: origCmd!.id, op: origCmd!.op,
              ...(restoreColdPayload ? { fallbackOp: 'sandbox.create' } : {}), ...(movedTo ? { movedTo } : {}), attempt: attemptsAfter, maxAttempts: effMaxAttempts, reason: (toldError ?? '').slice(0, 300).toWellFormed(),
              ...(resumedSnapshotIdentity(body.result)?.from ? { resumedFrom: resumedSnapshotIdentity(body.result)!.from } : {}) },
          });
        }
        return c.json({ ok: true, retry: true, attempts: attemptsAfter, ...(restoreColdPayload ? { fallback: 'cold-boot' } : {}) });
      }
    }

    // Single tx: cmd finalize + sandbox state update. Without this, the
    // reconciler can observe a window where the cmd is 'done' but the
    // sandbox row hasn't transitioned yet, which trips the causal
    // reconcileProvisioningRows / reconcileSnapshotBuilderRows sweeps as
    // a false-positive orphan.
    let webhookSbxRow: { orgId: string } | undefined;
    let duplicateRace = false;
    let sandboxStateUpdatePlacementOwned = false;
    // A relocation origin this completion's running transition released (relocationOrigin.ts).
    let releasedOrigin: { sandboxId: string; origin: string; token: string } | null = null;
    let sandboxStateUpdateCausallyOwned = false;
    // Set inside the transaction, read after it: the committed transition (for
    // the waiters' event) and the row the completion locked (for the audit).
    let appliedStateRow: { state: string; createMounts?: unknown; pendingPolicy?: boolean } | undefined;
    // The metadata.last_start / last_stop record the transition UPDATE wrote, handed
    // to the waiters with the state (sandboxEvents.ts) so /start and /stop need not
    // read it back. Reset with each `upd`, so a retried transaction carries its own.
    let committedLastStart: unknown;
    let committedLastStop: unknown;
    let lockedSandboxRow: LockedSandboxRow | undefined;
    // An archive the host completed WITHOUT a tarball supersedes whatever
    // tarball an earlier archive of this sandbox left behind. Captured inside
    // the transaction, deleted after the commit (storageReclaim.ts).
    let supersededTarball: { sandboxId: string; key: string; bucket: string | null; etag: string | null } | null = null;
    // The finalized row, handed to the command's waiters (notifyCommand).
    let finalizedRow: typeof hostCommands.$inferSelect | undefined;
    // The snapshots row a done sandbox.snapshot records. It is written INSIDE
    // the finalize transaction below (see the note there); it is BUILT here,
    // before that transaction opens, because building it loads two modules
    // lazily, and no lazy module load runs while the transaction holds the
    // command row.
    let snapshotRow: typeof snapshots.$inferInsert | null = null;
    // Set inside the finalize transaction when its insert really wrote that
    // row (RETURNING gave it back), read after the commit for snapshot.created.
    let snapshotInserted = false;
    if (origCmd?.op === 'sandbox.snapshot' && origCmd.sandboxId && body.status === 'done') {
      const payload = (origCmd.payload ?? {}) as any;
      const snapId = payload.snapshotId as string | undefined;
      if (snapId) {
        const r = (body.result ?? {}) as any;
        const { sign: sigSign } = await import('../snapshotSig');
        const { snapshotMeterFields } = await import('../snapshotMetering');
        const { snapshotPlacementFields } = await import('../snapshotsDurable');
        const manifestHash = String(r.manifestHash ?? '');
        const sizeBytes = r.sizeBytes ?? 0;
        const envelope = manifestHash
          ? sigSign({
              v: 1, sandbox_id: origCmd.sandboxId, snapshot_id: snapId,
              manifest_hash: manifestHash, size_bytes: sizeBytes,
              ts: Math.floor(Date.now() / 1000),
            })
          : null;
        snapshotRow = {
          id: snapId,
          sandboxId: origCmd.sandboxId,
          manifestKey: r.path ?? `local://${origCmd.sandboxId}/${snapId}`,
          manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
          sizeBytes,
          // Only POST /:id/snapshot marks its command; a fork's source
          // snapshot runs the same op unmarked and is never billed.
          ...snapshotMeterFields(r, payload.snapshotKind === 'user'),
          // The host that took it holds it; durable as POST decided (snapshotsDurable.ts).
          ...snapshotPlacementFields(origCmd.hostId, payload.snapshotKind === 'user' && payload.durable === true),
        };
      }
    }
    // One instant for the finalize, so a statement behind it can tell that
    // this completion's finalize, not another's, wrote the row (landed below).
    const finishedAt = new Date();
    const finalize = (h: Pick<typeof db, 'update'>) => h.update(hostCommands).set({
      status: body.status,
      result: body.result,
      errorMessage: body.errorMessage,
      finishedAt,
      attempts: attemptsAfter,
      ...(isBuild ? { payload: ENDED_PAYLOAD_SQL } : {}),
    }).where(and(
      eq(hostCommands.id, body.commandId),
      eq(hostCommands.hostId, hostId),
      sql`${hostCommands.finishedAt} IS NULL`,
    )).returning(COMPLETION_COMMAND_COLUMNS);
    // A volume command's completion that carries no sandbox state writes only
    // its own row in here (its mount rows follow after, onVolCommandComplete):
    // one statement, which needs no transaction around it, and a transaction
    // costs two more round trips (BEGIN, COMMIT) before the waiter hears.
    const finalizeOnly = !!origCmd?.op.startsWith('volume.') && !body.sandboxStateUpdate && !lateStop;
    // A done attach's mount writes (vol/hostApi.ts mountLandedStatements) go
    // out with the finalize and its COMMIT, one round trip instead of three
    // before the attach waiting on this command hears: the command reads
    // done and its mount mounted in the same commit. Each write runs only
    // if this finalize wrote the row (its finished_at is this completion's).
    // Lock order is the finalize's command row, then the mount row; nothing
    // takes them the other way round (nothing that holds a mount row writes
    // an attach's command row).
    const landedIf = sql`EXISTS (SELECT 1 FROM ${hostCommands} WHERE ${and(eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId), eq(hostCommands.finishedAt, finishedAt))})`;
    const landed = finalizeOnly ? mountLandedStatements(db, origCmd, body, landedIf) : null;
    let landedAnswers: any[] | null = null;
    // flags.exec_route_prime (api/sandboxes.ts armExecRoutePrime): armed before
    // the transaction whose UPDATE may record this sandbox running, settled once
    // it has committed with what that UPDATE returned, so a lifecycle write in
    // between wins. Not armed at all while no org has the setting.
    const primeId = !finalizeOnly && body.sandboxStateUpdate?.state === 'running' && execRoutePrimeAnyOrg()
      ? body.sandboxStateUpdate.sandboxId : null;
    const settlePrime = primeId ? (await sandboxesModule()).armExecRoutePrime(primeId) : null;
    let primed: ExecRoutePrime | undefined;
    let countWriteOff: (() => void) | undefined;
    // flags.delete_pool_share: the report of a delete this process sent for an org with the setting holds one of the
    // deletes' slots with its transaction (it waits on its host's row to give the capacity back, deletePoolShare.ts).
    const deleteSlot = origCmd?.op === 'sandbox.delete' && origCmd.sandboxId && takeGatedDelete(origCmd.sandboxId);
    // hosts.capacity_giveback_setwise: the host whose given-back row this report's transaction wrote, folded after its commit.
    let foldHostAfterCommit: string | null = null;
    if (landed) {
      const [finalized, ...answers] = await pipelinedTransaction(db, async (tx: any) => {
        const again = mountLandedStatements(tx, origCmd, body, landedIf)!;
        return tx.send([finalize(tx), ...again.queries], { commit: true });
      });
      if (finalized.length) { finalizedRow = finalized[0]; landedAnswers = answers; }
      else duplicateRace = true;
    } else if (finalizeOnly) {
      const finalized = await finalize(db);
      if (finalized.length) finalizedRow = finalized[0];
      else duplicateRace = true;
    } else await withDeleteSlot(!!deleteSlot, () => db.transaction(async (tx) => {
      // Conditional finalize: WHERE finished_at IS NULL closes the race two
      // concurrent duplicate completes could win past the early check above —
      // only the first finalizes; the loser sees 0 rows and skips all side
      // effects (capacity release, webhooks).
      // The command finalize and the sandbox row lock are independent and go
      // out together — one round trip instead of two on every completion. A
      // duplicate completion locks the row for a moment and returns; the
      // transaction ends and releases it.
      snapshotInserted = false;   // a re-run transaction reports its own insert
      primed = undefined;         // and its own prime
      countWriteOff = undefined;  // and its own settlement
      const lockSandboxId = body.sandboxStateUpdate?.sandboxId ?? null;
      const [finalized, lockedRows] = await Promise.all([
        finalize(tx),
        lockSandboxId
          ? tx.select(SANDBOX_NO_ENV).from(sandboxes).where(eq(sandboxes.id, lockSandboxId)).limit(1).for('update')
          : Promise.resolve([] as LockedSandboxRow[]),
      ]);
      if (!finalized.length && !lateStop) { duplicateRace = true; return; }
      finalizedRow = finalized[0];

      // sandbox.backup completes WITHOUT a sandboxStateUpdate (the box is still
      // running) — its result lives on an orthogonal column set (backup_state /
      // last_backup_at / backup_s3_*) so the lifecycle is never disturbed.
      //
      // IT IS WRITTEN HERE, INSIDE THE FINALIZE TRANSACTION, and that placement
      // is the fix. It used to run after the transaction committed, which made
      // "this command is finished" and "this sandbox has a fresh copy" two
      // separate commits with a gap between them. claimDueBackups (reconciler.ts)
      // reads exactly those two facts: a command stops being live the instant
      // finished_at is set (LIVE_BACKUP_CMDS), while last_backup_at is still the
      // PREVIOUS backup's timestamp until this second statement lands. Any
      // reconciler cycle landing in that window sees a sandbox with no live
      // backup command and a stale last_backup_at — due, by both rules — and
      // claims it again.
      //
      // Prod node-1, 2026-08-29: two sandbox.backup commands were queued for the
      // SAME sandbox 69 seconds apart with backup_interval_min = 60. The second
      // ran into the first one's staging files on the host and died with
      // `tar: <sbx>.meta.json: Cannot stat: No such file or directory` — a full
      // duplicate rootfs tar+upload, and a paging failure, produced entirely by
      // the ordering.
      //
      // WHY THIS BLOCK AND NOTHING ELSE MOVED. Everything between the commit and
      // the old call site is deliberately post-commit: the shared-attachment
      // replay needs the host to observe a COMMITTED running row before it is
      // handed a vsock-dependent attach, and recordHostEvent / the webhook / the
      // audit insert are best-effort network side effects behind dynamic imports
      // and `.catch(() => {})` that must never be able to roll a state change
      // back. This block was the only piece of pure, statically-imported,
      // two-statement DB work in that tail, so it was the only one that could
      // join the transaction without dragging a network call or a lazy module
      // load inside a held row lock. (The sandbox.snapshot insert joined later,
      // once its lazy imports moved out ahead of the transaction: see the note
      // after this block.)
      //
      // A losing duplicate completion still skips this, exactly as it always
      // did — the old call site sat below the duplicate-race early return
      // further down the handler, and the early return at the top of this
      // callback now reaches it first instead. Same outcome by a shorter path:
      // this move does not change duplicate handling in either direction.
      //
      // LIVE_BACKUP_CMDS is deliberately untouched — see the backoff note in
      // reconciler.ts for why the claim gate stays a self-expiring fact.
      if (origCmd?.op === 'sandbox.backup' && origCmd.sandboxId) {
        const backupUpd: any = {};
        if (body.status === 'done') {
          const r = (body.result ?? {}) as any;
          backupUpd.backupState = 'completed';
          backupUpd.lastBackupAt = new Date();
          if (r.s3Bucket) backupUpd.backupS3Bucket = r.s3Bucket;
          if (r.s3Key)    backupUpd.backupS3Key    = r.s3Key;
          if (r.s3ETag)   backupUpd.backupS3Etag   = r.s3ETag;
          if (typeof r.sizeBytes === 'number') backupUpd.backupSizeBytes = r.sizeBytes;
        } else if (/not running on this host/i.test(String(body.errorMessage ?? ''))) {
          // The hourly backup racing auto-stop: interval fires the same minute the
          // sandbox stops (interval=60m, auto-stop=60m ⇒ deterministic collision).
          // Not a backup failure — the box is simply no longer running. A latched
          // 'error' here was PERMANENT (nothing re-evaluates a stopped box), so
          // sandboxes showed backup_state=error forever, some without ever having
          // had a backup. Reset to the neutral state; the reconciler re-queues the
          // backup on the next running interval.
          backupUpd.backupState = 'none';
        } else {
          backupUpd.backupState = 'error';
        }
        await tx.update(sandboxes).set(backupUpd).where(eq(sandboxes.id, origCmd.sandboxId));
      }

      // sandbox.snapshot's snapshots row is written HERE, in the same commit
      // as the command's done, for the same reason as the backup above. The
      // completion has to write the row at all because POST /:id/snapshot can
      // stop waiting (an 8 GiB snapshot takes 80-90 s) and then never writes
      // it. But it used to write it AFTER the commit, behind the webhooks and
      // the rest of the post-commit tail, and that gap let a deleted snapshot
      // come back.
      //
      // Load lane, 2026-11-12 11:19:06Z (giga snapshot.list_and_delete,
      // snap_01M77QQ5YVZ29N9Y9CYYNY1Y3Z): the commit woke POST's waiter, POST
      // wrote the row and answered 200, and the client deleted the snapshot at
      // once. DELETE removed the row and settled its bill, and the host
      // removed the blob. Then this handler reached its late insert, found no
      // row, and ON CONFLICT DO NOTHING had no conflict to stop it. The
      // snapshot came back: listed 60 s later, pointing at a blob that no
      // longer existed, and, as kind='user', billed by the snapshot storage
      // meter until someone deleted it again.
      //
      // In the transaction, no reader sees the command done without the row,
      // so a delete can only find a row that is already there, and this
      // handler writes nothing after the commit. POST's own insert stays as
      // the fallback; it runs before POST answers, so it is a no-op by the
      // time a client holding that answer can delete. The values were built
      // before the transaction opened (the lazy imports and the signature),
      // so this is one statement on `tx`. Its foreign key takes the sandbox
      // row after the command row, the order the backup above uses. A losing
      // duplicate completion returned above and writes nothing.
      //
      // RETURNING says whether this statement wrote the row: snapshot.created
      // fires after the commit only then. POST's and fork's fallback inserts
      // of the same id fire on the same condition, so one snapshot fires once.
      if (snapshotRow) {
        const inserted = await tx.insert(snapshots).values(snapshotRow).onConflictDoNothing()
          .returning({ id: snapshots.id });
        snapshotInserted = inserted.length > 0;
      }

      // Lifecycle routes take the sandbox lock before touching attachment
      // rows. Preserve that global order here too: completion used to update
      // create-time Local attachments first and then the sandbox, which could
      // deadlock against restore/clone admission (sandbox -> attachments).
      let lockedSandbox: LockedSandboxRow | undefined;
      if (body.sandboxStateUpdate?.sandboxId) {
        // The whole row, not two columns: the terminal-state branch below used
        // to SELECT this same locked row again for capacity release and the
        // billing spec — one round trip per stop/delete/failed completion for
        // data the lock already fetched. Nothing in this transaction writes
        // the sandboxes row between here and that use (the state UPDATE comes
        // after it), so the locked row is exactly what a re-read would return.
        [lockedSandbox] = lockedRows;   // taken alongside the finalize above
        lockedSandboxRow = lockedSandbox;
        // Finalize the old command, but never let its state payload cross a
        // placement generation. A late completion from source host A must not
        // mutate a sandbox now on B, release B's capacity, or alter B's mounts.
        //
        // A sandbox.start is recorded by LIFECYCLE OWNERSHIP alone: the row is
        // live, still 'starting', and this is its newest start. Every route
        // that enqueues a start claims 'starting' first, so a delete, a later
        // stop or a newer start moves one of those and fences this completion.
        // The snapshot refs are deliberately not part of it. By the time this
        // arrives the host has already resumed whatever it resumed, and a
        // refs upload landing mid-start (or refs that predate a stop whose
        // upload has not landed) says nothing about that VM. Dropping the
        // report would strand a running guest in 'starting' with no address.
        // What the host resumed is checked below and made loud instead.
        if (origCmd?.op === 'sandbox.start') {
          const [latestStart] = await newestLifecycleCommand(tx, body.sandboxStateUpdate.sandboxId, 'sandbox.start');
          // A failed-start stamped AFTER this start was issued is a control-plane
          // verdict on it, and a 'done' + running from the host disproves that
          // verdict: the VM is up. Refusing the report left the row failed-start,
          // the next heartbeat called the VM stale, and the host killed a guest
          // it had just booted (17 prod starts on 2026-09-25: the reconciler
          // judged each one inside the /start hand-off, platinum#1284). The host's
          // own failure arrives as THIS completion, so it can never match here.
          const disprovedVerdict = lockedSandbox?.state === 'failed-start'
            && body.status === 'done'
            && body.sandboxStateUpdate.state === 'running'
            && !!lockedSandbox.stoppedAt
            && lockedSandbox.stoppedAt.getTime() >= origCmd.createdAt.getTime();
          staleSnapshotStartCompletion = !lockedSandbox || !!lockedSandbox.deletedAt ||
            (lockedSandbox.state !== 'starting' && !disprovedVerdict) ||
            (!!origCmd.sandboxId && origCmd.sandboxId !== body.sandboxStateUpdate.sandboxId) ||
            latestStart?.id !== body.commandId;
        }
        sandboxStateUpdatePlacementOwned = lockedSandbox?.hostId === hostId;
        // Every predicate the transition UPDATE below carries is decided here
        // first, on the row this transaction holds locked. Capacity release and
        // the billing flush run BEFORE that UPDATE, so a gate looser than its
        // WHERE released capacity (and settled billing) for a transition that
        // then matched no row: a late failed-start or stopped onto a tombstone.
        sandboxStateUpdateCausallyOwned = sandboxStateUpdatePlacementOwned
          && !staleSnapshotStartCompletion
          && (body.sandboxStateUpdate.state === 'deleted' || !lockedSandbox?.deletedAt)
          // The transition itself (sandboxState.ts hostReportFromStates): no
          // host report moves a row out of an archive, whose image is in S3
          // and whose local bytes are gone, except the archive's own completion.
          && (hostReportFromStates(body.sandboxStateUpdate.state) ?? []).includes(lockedSandbox?.state as any)
          && (origCmd?.op !== 'sandbox.stop'
            || lockedSandbox?.state === 'stopping'
            || lockedSandbox?.state === 'migrating');
        if (origCmd?.op === 'sandbox.archive' && sandboxStateUpdateCausallyOwned) {
          const [latestArchive] = await newestLifecycleCommand(tx, origCmd.sandboxId!, 'sandbox.archive');
          // A previous archive may finish after a resume or a newer archive
          // claim. Finalize its command, but never overwrite the current state
          // or archive pointers with that older capture.
          sandboxStateUpdateCausallyOwned = lockedSandbox?.state === 'archiving'
            && latestArchive?.id === body.commandId
            && (!lockedSandbox.lifecycleClaimedAt
              || origCmd.createdAt.getTime() >= lockedSandbox.lifecycleClaimedAt.getTime());
        }
        // Epoch check on a start this completion is about to record. Same
        // stop epoch with a different or empty generation is the normal case
        // of resuming a capture whose upload has not landed, so only the token
        // is compared. A row with no token has no epoch to compare against
        // (stopped by an older host or control plane): that stays silent, as
        // before.
        if (origCmd?.op === 'sandbox.start' && sandboxStateUpdateCausallyOwned
            && body.status === 'done' && lockedSandbox?.snapCaptureToken) {
          const resumed = resumedSnapshotIdentity(body.result);
          if (resumed?.captureToken && resumed.captureToken !== lockedSandbox.snapCaptureToken) {
            snapshotEpochMismatch = {
              reported: resumed.captureToken,
              expected: lockedSandbox.snapCaptureToken,
              generation: resumed.generation || null,
              resumedFrom: resumed.from || null,
            };
          }
        }
      }

      // Bridge a successful exact materialization to placement immediately.
      // templatePresence arrives on the next heartbeat. Keeping this short-lived
      // marker on the host row avoids a host_commands scan in every sandbox
      // placement while preserving exact template-generation identity.
      const materializedTemplateId = origCmd?.op === 'template.materialize'
        && body.status === 'done'
        && typeof (origCmd.payload as any)?.templateId === 'string'
        ? (origCmd.payload as any).templateId as string
        : null;
      if (materializedTemplateId) {
        await tx.update(hosts).set({
          metadata: sql`jsonb_set(
            COALESCE(${hosts.metadata}, '{}'::jsonb),
            '{recentMaterializations}',
            COALESCE((
              SELECT jsonb_object_agg(recent.key, recent.value)
                FROM (
                  SELECT entry.key, entry.value
                    FROM jsonb_each(
                      CASE
                        WHEN jsonb_typeof(
                          COALESCE(${hosts.metadata}, '{}'::jsonb)->'recentMaterializations'
                        ) = 'object'
                        THEN COALESCE(${hosts.metadata}, '{}'::jsonb)->'recentMaterializations'
                        ELSE '{}'::jsonb
                      END
                    ) entry
                   WHERE CASE
                     WHEN jsonb_typeof(entry.value) = 'number'
                     THEN (entry.value #>> '{}')::bigint
                     ELSE 0
                   END > (extract(epoch from clock_timestamp()) * 1000 - 60000)::bigint
                   ORDER BY CASE
                     WHEN jsonb_typeof(entry.value) = 'number'
                     THEN (entry.value #>> '{}')::bigint
                     ELSE 0
                   END DESC
                   LIMIT 31
                ) recent
            ), '{}'::jsonb) || jsonb_build_object(
              ${materializedTemplateId}::text,
              (extract(epoch from clock_timestamp()) * 1000)::bigint
            ),
            true
          )`,
        }).where(and(
          eq(hosts.id, hostId),
          // Locality is advisory: legacy non-object metadata must not roll back
          // a completed command or be replaced (it may contain cordon data).
          sql`(${hosts.metadata} IS NULL OR jsonb_typeof(${hosts.metadata}) = 'object')`,
        ));
      }

      if (body.sandboxStateUpdate && sandboxStateUpdateCausallyOwned) {
        const u = body.sandboxStateUpdate;
        const upd: any = { state: u.state };
        committedLastStart = undefined;
        committedLastStop = undefined;
        // A hot pause (hotPause.ts): the host paused the VM in place for this
        // window, and only a stop that asked for one counts as one. It marks the
        // row and keeps the host booked below; every other transition ends any
        // such mark (a resume, a delete, a move) and takes its hold away.
        // Not on the late path: a pause completion the control plane had already timed out lands after the host's
        // end report was answered for good, and its mark and hold would stay for the hold's whole bound.
        const hot = u.state === 'stopped' && origCmd?.op === 'sandbox.stop' && !lateStop ? hotPauseFromResult(body.result, origCmd.payload) : null;
        // A boot of a hot-paused box (a start, a resize, an in-place restore) that could not go on, and whose stop
        // then rolled back on the host: the VM is paused in place again. The box goes back to stopped and stays
        // hot: its mark and its hold stay, and its room is not given back below (hotPause.ts HOT_PAUSE_KEPT_OPS).
        const keptHot = u.state === 'stopped' && !!origCmd && HOT_PAUSE_KEPT_OPS.has(origCmd.op)
          && (body.result as any)?.hotPauseKept === true && !!lockedSandbox?.hotPausedUntil;
        if (!keptHot) upd.hotPausedUntil = hot ? hotPausedUntilSql(hot.windowS) : null;
        if (!hot && !keptHot && lockedSandbox?.hotPausedUntil && lockedSandbox.hostId) await dropHotPauseHold(tx, lockedSandbox.hostId, lockedSandbox.id);
        if (u.internalIp) upd.internalIp = u.internalIp;
        if (u.errorMessage) upd.errorMessage = u.errorMessage;
        // Recoverable resize failure. A failed sandbox.resize_boot would otherwise
        // strand the sandbox in failed-start (un-startable) even though its disk +
        // stop-snap are intact on the host. Revert to the pre-resize size (stashed
        // by /resize in metadata.resize_prev) and 'stopped' so /start resumes the
        // intact snap at the old size, or the user can retry. Rewriting u.state to
        // 'stopped' here lets the existing logic below release the (new)
        // capacity. Gated on the resize_boot op → zero effect on
        // create/start/stop/delete/archive failures.
        // A resize that came back with its hot pause kept is reverted the same way: the paused VM is the old size.
        if ((u.state === 'failed-start' || keptHot) && origCmd?.op === 'sandbox.resize_boot') {
          const [pre] = await tx.select().from(sandboxes).where(eq(sandboxes.id, u.sandboxId)).limit(1);
          const prev = (pre?.metadata as any)?.resize_prev;
          if (prev && typeof prev.cpu === 'number') {
            u.state = 'stopped';
            upd.state = 'stopped';
            upd.cpu = prev.cpu; upd.ramMb = prev.ramMb; upd.diskGb = prev.diskGb;
            upd.errorMessage = `resize failed; reverted to ${prev.cpu}c/${prev.ramMb}m: ${(u.errorMessage ?? '').slice(0, 300)}`;
            upd.metadata = sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb) - 'resize_prev'`;
          }
        }
        // Clear the resize marker on a successful resize boot too (housekeeping).
        if (u.state === 'running' && origCmd?.op === 'sandbox.resize_boot') {
          upd.metadata = sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb) - 'resize_prev'`;
        }
        if (u.state === 'running' && !upd.startedAt) upd.startedAt = new Date();
        // What this start restored, memory or the disk only, kept on the row in the
        // same write that makes it running so /start's answer can carry it.
        if (u.state === 'running' && origCmd?.op === 'sandbox.start') {
          const info = startRestoreFromResult(body.result);
          if (info) {
            startRestored = { sandboxId: u.sandboxId, info };
            const rec = lastStartRecord(info, body.commandId);
            committedLastStart = rec;
            upd.metadata = sql`jsonb_set(COALESCE(${sandboxes.metadata}, '{}'::jsonb), ${'{' + LAST_START_KEY + '}'}::text[], ${JSON.stringify(rec)}::jsonb)`;
          }
        }
        // What this stop saved, memory or the disk only, kept on the row in the
        // same write that makes it stopped so GET and the stop's own answer carry
        // it. A host that does not say (an older agent) leaves no record, which
        // reads as unknown: never as disk-only, and never as an earlier stop's.
        if (u.state === 'stopped' && origCmd?.op === 'sandbox.stop') {
          const rec = stopRecordInto(upd, u, body.result, body.commandId, hostId);
          stopMemorySaved = rec.stopMemorySaved;
          committedLastStop = rec.stopRec;
        }
        // Running again ends the stop that record describes.
        if (u.state === 'running' && (lockedSandbox?.metadata as any)?.[LAST_STOP_KEY] !== undefined) {
          upd.metadata = sql`(${upd.metadata ?? sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb)`}) - ${LAST_STOP_KEY}::text`;
        }
        // The guest runs again, so the disk moves on from the stop the refs were
        // published under. Mark that epoch consumed: 'ran:<token>' never equals
        // snap_capture_token, and the snap-refs POST will not re-bind it if the
        // upload for that stop lands later. A crash converged to stopped /
        // failed-start then falls back to the stopped_at time fence, as before.
        if (u.state === 'running') upd.snapRefsCaptureToken = sql`'ran:' || ${sandboxes.snapCaptureToken}`;
        // ...and the record of the CPU that stop's image needs goes with it: a
        // box that runs again (a cold restore elsewhere included) has no image
        // until its next stop records one. Kept, it judged the next start by an
        // image already used and forced a relocation with no refs to move it.
        if (u.state === 'running') { upd.stopCpuFeatures = null; upd.stopKernelRelease = null; }
        // Running anywhere, by any op (a start, a resize boot, a restore), ends a
        // relocation's claim on the host it left: that copy is released after
        // the commit (relocationOrigin.ts). So does the box going away.
        if (u.state === 'running' && lockedSandbox?.relocationOriginHostId) {
          upd.relocationOriginHostId = null;
          if (lockedSandbox.relocationOriginHostId !== hostId) {
            releasedOrigin = { sandboxId: u.sandboxId, origin: lockedSandbox.relocationOriginHostId, token: lockedSandbox.snapCaptureToken ?? '' };
          }
        }
        if ((u.state === 'deleted' || u.state === 'archived') && lockedSandbox?.relocationOriginHostId) upd.relocationOriginHostId = null;
        // error_message describes the latest failed transition, not permanent
        // sandbox identity. In particular /start uses a preserved duplicate-IP
        // refusal to avoid the same host on the next retry; once a start works,
        // retaining that marker would cause a later stop/start to migrate for a
        // conflict that no longer exists. host_events remains the audit history.
        if (u.state === 'running') upd.errorMessage = null;
        if (u.state === 'stopped' && origCmd?.op === 'sandbox.stop' && u.snapCaptureToken) {
          // The async S3 publisher presents this exact command id. It is the
          // stop epoch: a late upload from an earlier stop cannot replace the
          // immutable generation pointer created by the current one.
          upd.snapCaptureToken = u.snapCaptureToken;
        }
        // Any terminal state must release capacity. Missing 'failed-start' here was the
        // root cause of the 503 "no capacity" errors under burst load — failed creates
        // kept their cpu/ram allocation forever.
        if (u.state === 'stopped' || u.state === 'deleted' || u.state === 'failed-start') {
          const stoppedAt = new Date();
          // A HOST-REPORTED FAILED START MUST NOT RESTAMP stopped_at. That column
          // is the freshness fence for the sandbox's off-host memory image, and
          // moving it forward VOIDS the snapshot.
          //
          // refsFresh (snapRefsFreshForCurrentStop, migration.ts: used by
          // api/sandboxes.ts §start and §resume and by crossHostTransferRefusal)
          // reads it to answer one question: does the S3 stop-snap still describe
          // this box? Identity answers first now (refs published under the current
          // capture token, and the guest has not run since), so this stamp only
          // decides for rows without that binding: older hosts, pre-column refs. The upload happens once, seconds after a real stop. Stamping
          // NOW() on a failed-start makes the answer permanently NO — nothing ever
          // moves snap_refs_uploaded_at forward again for a stopped box.
          //
          // 2026-08-14, prod: three sandbox.start commands were refused by their
          // host for a duplicate guest IP (10.42.1.148, 10.42.2.135, 10.42.1.5 —
          // the resume never began, no VM ran, the stop-snap was untouched). All
          // three came through here and came out with the snapshot marked stale.
          // That disarms the exact recovery #645 added for this refusal: /start's
          // re-placement answers 503 relocation_snapshot_unavailable instead of
          // moving the box, /resume's auto-migrate drops off the S3 fast path into
          // an rsync this fleet has no host↔host ssh for, and the box cannot start
          // on its own host either because the address really is taken. Every
          // route closed — which is why all three sat 'stopped' and none recovered.
          //
          // Measured on prod the same day: of 745 stopped rows carrying S3
          // snapshot refs, 6 read stale, and 6 of 6 got that way from a failed
          // start finishing within 5 s of the stamp. Not one from a genuinely late
          // upload — the case the fence exists to catch.
          //
          // COALESCE rather than "never stamp on failed-start": a cold boot that
          // never ran has no stopped_at at all, and reconcileFailedColdBoots'
          // 10-minute window (reconciler.ts) is keyed on the stamp this puts
          // there. Only a box that ALREADY stopped keeps its own time — which is
          // the truth: it has been stopped since then, and the snapshot it is
          // holding is that stop's.
          //
          // SCOPE, stated because this is WIDER THAN THE CASE THAT MOTIVATED IT.
          // The COALESCE fires for every failed-start /commands/complete reports,
          // not only the refusals — including a start that got far enough to RUN
          // the guest before it died, for which the old stopped_at is not the truth
          // and would hold a fence the run has already outdated. Measured on prod
          // 2026-08-14 across every failed sandbox.start inside host_commands' 7-day
          // window (82): 74 are the guest-IP refusal and 6 are "read stop-meta: no
          // such file" — both refuse before the resume begins, so nothing ran. The
          // remaining 2 are "[reconcile: in_progress past visibility_timeout,
          // host-agent crash?]", which the CP writes precisely BECAUSE the host
          // never reported: whether those guests ran is unknowable from here, and
          // they are the whole residual. The one still live,
          // sbx_01KZRN1GBGA21MMBRQE30T9EE0, is not stale anyway — its host
          // re-uploaded snap refs at 18:53:31, 14 min AFTER the 18:39:05 stamp, so
          // the fence moved forward on its own. One sample, not a proof; the reason
          // it holds is that a start which gets far enough to run the guest also
          // gets far enough for the stop path to re-snapshot it. Should a crash ever
          // land between those two, the fix belongs on that path — §snap-refs
          // already has the `cleared: true` arm for exactly "these pointers now
          // describe stale RAM" — and not in re-voiding the 80 starts that
          // demonstrably moved nothing.
          //
          // KNOWN DOWNSTREAM, and deliberately not re-solved here: reconciler.ts's
          // failed-start retention keys on COALESCE(deleted_at, stopped_at,
          // created_at), so preserving an OLD stopped_at also hands that purge an
          // older clock than NOW() would have. The 24 h TTL cannot reach these rows
          // at all — it requires NEVER_HELD_DATA_SQL, and a box that has stopped
          // before carries both started_at and snap_refs_rootfs_key. The
          // retained-with-data bound (30 d / 200 rows) can. Exposure measured the
          // same day: 753 live stopped rows, none older than 30 days, oldest stop
          // 7 d 19 h — because 752 of them carry auto_archive_days 2 or 7 and
          // archive long before, and exactly ONE has the never-auto-archive opt-out
          // (its clock is also 7 d 19 h). Fleet-wide there is 1 failed-start row and
          // 0 past the bound. So the exposure today is zero rows through a one-row
          // channel; it becomes real only if a box sits stopped past 30 days and
          // then fails a start, which is a retention question, not a snapshot one.
          upd.stoppedAt = u.state === 'failed-start'
            ? sql`COALESCE(${sandboxes.stoppedAt}, NOW())`
            : stoppedAt;
          const sbx = lockedSandbox && lockedSandbox.id === u.sandboxId ? lockedSandbox : undefined;
          // RESIDUAL FLUSH. This is the single place every stop funnels through
          // (user /stop, /pause, auto-stop, the negative-balance reaper, drain), so
          // the interval is closed out here rather than at six separate claim sites.
          //
          // Without it, everything since the last 60s sample was simply lost: the
          // compute base is floored at started_at, which is re-stamped on the next
          // transition to running, so the pre-stop remainder could never be billed.
          // That also made a stop/start loop timed just under the tick approach a
          // $0 compute bill, and the tick phase is discoverable through
          // GET /v1/sandboxes/:id/usage.
          //
          // Compute only for a real running -> stopped transition. 'deleted' was
          // already closed out by the delete handler (the watermark's finalized_at
          // makes this a no-op), and a 'failed-start' box is not terminal — it can
          // still be resized or restarted.
          if (u.state === 'stopped' && sbx) {
            const { finalizeInterval, isComputeState, noteDeferredSettlement, noteWriteOff } = await import('../billingFinalize');
            // AWAITED, and settled inside THIS transaction. Fire-and-forget was a
            // straight revenue hole: the residual was metered by a promise nobody
            // waited on, whose result nobody read, and which charged nothing at
            // all. The debit now commits with the state transition, under a
            // SAVEPOINT so a billing failure rolls back only the billing — a stop
            // that cannot be charged must still complete, or the box wedges in
            // 'stopping' and accrues compute forever.
            try {
              const flush = await finalizeInterval({
                spec: { sandboxId: sbx.id, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
                        cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
                endAt: stoppedAt,
                // Pre-transition state, read BEFORE the UPDATE. A failed
                // sandbox.resize_boot is rewritten from 'failed-start' to 'stopped'
                // upstream, and /resize only accepts an already-stopped box, so an
                // unconditional true billed phantom cpu+ram for a box never running.
                computeUntil: isComputeState(sbx.state),
                terminal: false,
                tx,
              });
              countWriteOff = () => noteWriteOff(flush);
              // The stop commits either way — it must, or the box wedges in
              // 'stopping' — so a deferral here is the residual of every stop on
              // the fleet going unbilled while the guard is broken. It said
              // nothing at all before.
              if (flush.deferred) {
                noteDeferredSettlement(sbx.id, 'stop');
              } else if (flush.billed) {
                console.log(`[billing] stop flush ${sbx.id} compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                            `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
              }
            } catch (e: any) {
              // Visible and actionable: the interval was NOT claimed (the
              // savepoint rolled the watermark back with it), so this is money
              // owed that no later cycle will pick up on its own.
              console.error(`[billing] stop flush FAILED for ${sbx.id} — residual unbilled: ${e?.message ?? e}`);
            }
          }
          // Not twice: a sandbox deleted after its stop gave its room back at the stop, and it can be another's by now.
          const freed = (origCmd?.payload as any)?.capacityFreed === true;
          // A hot-paused VM still holds its RAM: its room stays booked until the
          // host reports its stop ran (hotPause.ts endHotPause), and a hold keeps
          // the recomputes from taking it back before then.
          if (sbx?.hostId && !freed && hot) await holdHotPauseCapacity(tx, sbx.hostId, sbx, hot.windowS);
          // A kept hot pause keeps its room; a resize's own booking at the new size (/resize reserved it) goes.
          // hosts.capacity_giveback_setwise: a delete's report of an org with the setting writes its give-back as a row,
          // folded into the host's counters per host after the commit (scheduler.ts foldCapacityGivebacksSql), instead
          // of an UPDATE of the host's row that every report of a burst waits for in turn. The row holds what that UPDATE
          // would take off now: the sandbox's room, or less when the host has less booked than it once the rows not
          // folded yet are counted (GREATEST(... - room, 0) floors there), read without locking the row. No host row,
          // no row, as the UPDATE would change nothing. The command's finalize above makes this once per command.
          else if (sbx?.hostId && !freed && origCmd?.op === 'sandbox.delete' && capacityGivebackSetwiseEnabled(sbx.orgId)) {
            const left = (col: string, own: number) => sql`LEAST(${own}::int, GREATEST(h.${sql.raw(col)}
              - COALESCE((SELECT sum(g.${sql.raw(GIVEBACK_COLUMN[col]!)}) FROM ${hostCapacityGivebacks} g WHERE g.host_id = h.id), 0), 0))`;
            await tx.execute(sql`
              INSERT INTO ${hostCapacityGivebacks} (command_id, host_id, cpu, ram_mb, disk_gb, gpus)
              SELECT ${origCmd.id}, h.id, ${left('cpu_allocated', sbx.cpu)}, ${left('ram_allocated_mb', sbx.ramMb)},
                     ${left('disk_allocated_gb', sbx.diskGb)}, ${left('gpu_allocated', sbx.gpus ?? 0)}
                FROM ${hostsTable} h WHERE h.id = ${sbx.hostId}
              ON CONFLICT (command_id) DO NOTHING`);
            foldHostAfterCommit = sbx.hostId;
          }
          else if (sbx?.hostId && !freed && (!keptHot || origCmd?.op === 'sandbox.resize_boot')) await releaseCapacity(sbx.hostId, sbx.cpu, sbx.ramMb, sbx.diskGb, sbx.gpus ?? 0, tx);
        }
        // DESTROY(host-reports-deleted): UNSAFE, tracked. A host-reported
        // state='deleted' becomes a tombstone here, with no RESTORABLE check. It
        // is bound to a sandbox.delete / sandbox.snapshot command for this same
        // sandbox, on the host it is placed on (checked above), so it ratifies a
        // control-plane decision; it does not re-check that decision.
        if (u.state === 'deleted') upd.deletedAt = new Date();
        if (u.state === 'archived' && origCmd?.op === 'sandbox.archive') {
          const r = (body.result ?? {}) as any;
          if (r.s3Bucket) upd.archiveS3Bucket = r.s3Bucket;
          if (r.s3Key)    upd.archiveS3Key    = r.s3Key;
          if (r.s3ETag)   upd.archiveS3Etag   = r.s3ETag;
          if (typeof r.sizeBytes === 'number') upd.archivedSizeBytes = r.sizeBytes;
          // The archive's age for the memory drop (archiveMemoryDrop.ts), which
          // reads GREATEST(archived_at, stopped_at). Same UPDATE as the state.
          upd.archivedAt = new Date();
          if (r.tarballSkipped) {
            // The host verified this sandbox's snap_refs and wrote no tarball.
            // CLEAR the pointers rather than merely omitting them: a sandbox
            // archived WITH a tarball, unarchived, then archived again without
            // one would otherwise keep the OLD key — a pointer at an object from
            // a previous generation, which unarchive would fall back to and
            // restore as a silent rollback.
            //
            // Written into the same upd object as everything above, so state and
            // the cleared pointers still land in ONE tx.update. #2 in
            // sandbox-lifecycle-drift.test.ts is the guard on that.
            upd.archiveS3Bucket = null;
            upd.archiveS3Key = null;
            upd.archiveS3Etag = null;
            upd.archivedSizeBytes = 0;
            // The OLD object is not ours to keep paying for: nothing points at it
            // once the pointer is cleared, and no scanner lists archives/. Record
            // it here; it is deleted after the commit, and only if this UPDATE
            // actually applied (it is dropped below when the UPDATE matches no row).
            if (lockedSandboxRow?.id === u.sandboxId && lockedSandboxRow.archiveS3Key) {
              supersededTarball = {
                sandboxId: u.sandboxId, key: lockedSandboxRow.archiveS3Key,
                bucket: lockedSandboxRow.archiveS3Bucket ?? null, etag: lockedSandboxRow.archiveS3Etag ?? null,
              };
            }
          }
        }
        // FMEA G2/C5 split-brain guard: a late start/resume completion must not
        // write 'running' (+ this host's IP) onto a row that has since moved to
        // another host. Scenario: a migrate whose target-start exceeded the 30s
        // waitState rolled back to the source (host_id → source), but the target
        // CH later finishes booting and posts 'running' here → two live CH for
        // one row. Guard run-transitions on the row STILL being on the reporting
        // host; if it moved, the stale completion is dropped (0 rows updated).
        // Every transition is host-authoritative, not only start and resume. A
        // late clone/restore/restore-from-backup completion from a previous
        // placement must never resurrect that host onto a row that has already
        // moved elsewhere, and a failed-start, archived or deleted from it must
        // not end the box its new host is running. So host_id = the reporting
        // host bounds every transition below. A migration moves host_id to the
        // target before the target's start is enqueued (migration.ts), so the
        // target's 'running' still lands.
        // A stop completion is causal only while the row is still waiting for a
        // stop (or a migration's source-stop).  In production two stop commands
        // raced: the first completed and wrote `stopped`; 68 seconds later the
        // duplicate failed and its stateUpdate=`running` resurrected the row even
        // though the host no longer owned a VM.  Host placement alone cannot
        // distinguish those generations because both commands target the same
        // host.  Once another path has converged or advanced the row, finalize
        // the old command for audit but drop its stale state payload.
        const stopCausalGuard = origCmd?.op === 'sandbox.stop';
        // Deleted-clobber guard: once deleted_at is stamped the row is a tombstone
        // (DELETE sets deleted_at NOW, before the host's async completions land).
        // A late NON-'deleted' completion — e.g. a 'stopped' from a stop cmd that
        // raced the delete, or a straggling 'running' — must NOT resurrect it to a
        // live, billable, startable state. This was a prod drift source: DELETE on a
        // running box enqueued stop+delete; the stop completion arrived AFTER the
        // delete and wrote state='stopped' onto the deleted_at-set row → a
        // 'stopped'+deleted zombie that the auto-stop/reconciler then targeted.
        // 'deleted' itself is always allowed (it's the terminal the tombstone wants).
        const deletedClobberGuard = u.state !== 'deleted';
        const conds = [eq(sandboxes.id, u.sandboxId), eq(sandboxes.hostId, hostId)];
        if (stopCausalGuard) conds.push(inArray(sandboxes.state, ['stopping', 'migrating']));
        if (deletedClobberGuard) conds.push(sql`${sandboxes.deletedAt} IS NULL`);
        // Mirrors the transition check in sandboxStateUpdateCausallyOwned.
        conds.push(inArray(sandboxes.state, hostReportFromStates(u.state) ?? []));
        const updWhere = conds.length === 1 ? conds[0] : and(...conds);
        // The org's first exec needs this row and its host: returned by this
        // statement, stored after COMMIT (flags.exec_route_prime).
        const prime = !!settlePrime && u.state === 'running' && execRoutePrimeEnabled(lockedSandboxRow?.orgId);
        const appliedState = await tx.update(sandboxes).set(upd).where(updWhere)
          .returning({ ...(prime ? { ...SANDBOX_NO_ENV, __route: EXEC_ROUTE_OF_SANDBOX } : {}),
            id: sandboxes.id, orgId: sandboxes.orgId, state: sandboxes.state,
            // A policy stored while the box was stopped (POST /:id/network,
            // applied_at: null) is settled once it is running: below, after COMMIT.
            pendingPolicy: sql<boolean>`coalesce(jsonb_typeof(${sandboxes.metadata}->'network'->'applied_at') = 'null', false)`,
            // A warm-pool browser's sandbox (metadata.pool, browsers/warmPool.ts) is no caller's yet:
            // its org hears nothing of it until a create claims it.
            pooled: sql<boolean>`coalesce(${sandboxes.metadata}->>'pool' = 'true', false)`,
            // Carried host mount reports were applied before this transaction.
            // Reuse its snapshot and flight, never the preboot command payload.
            ...(origCmd?.op === 'sandbox.create' && Array.isArray((origCmd.payload as any)?.volMounts)
              && (origCmd.payload as any).volMounts.length
              ? { createMounts: sandboxMountsEventProjection(u.sandboxId) } : {}),
          });
        appliedStateRow = appliedState[0];
        if (prime && appliedState[0]) {
          // The waiters' event carries what it always did; the row goes to the prime.
          const { __route, pendingPolicy, pooled, createMounts, ...row } = appliedState[0] as any;
          primed = { row, route: __route ?? null };
          appliedStateRow = { id: row.id, orgId: row.orgId, state: row.state, pendingPolicy, pooled,
            ...(createMounts !== undefined ? { createMounts } : {}) } as typeof appliedStateRow;
        }
        if (!appliedState.length) supersededTarball = null;
        // The command row is still finalized above, but every effect below
        // (capacity release, billing flush, attachment replay, webhooks) belongs
        // to the state transition.  A stale stop that lost the causal guard must
        // not double-release capacity merely because its guarded UPDATE matched
        // zero rows.
        if (!appliedState.length) return;
        // The transition UPDATE above returned the row; the webhook fan-out
        // needs only its org. One round trip less between "host says running"
        // and "state = running" — at 14 ms to Frankfurt that is the whole
        // budget of a warm exec, and the same row was just locked and written.
        webhookSbxRow = appliedState[0].pooled ? undefined : { orgId: appliedState[0].orgId };
      }
    }), 'report').then(
      // Committed: the prime may store, what the stop wrote off counts. Rolled back (or no slot came): neither.
      (v) => { settlePrime?.(primed); countWriteOff?.(); if (foldHostAfterCommit) scheduleCapacityFold(foldHostAfterCommit); return v; },
      (e) => { settlePrime?.(undefined); throw e; },
    );
    // A branch above that never ran the transaction settles with nothing.
    settlePrime?.(undefined);
    if (duplicateRace) return c.json({ ok: true, duplicate: true, ...carryAck });
    // (Assigned inside the transaction callback, which narrowing cannot see.)
    const superseded = supersededTarball as { sandboxId: string; key: string; bucket: string | null; etag: string | null } | null;
    if (superseded) void deleteSupersededTarball(superseded);
    // A hot attach's completion is its mount's mounted report (the host
    // sends no other): the row is mounted before the attach waiting on this
    // command re-reads it, or the caller is answered a pending mount. A
    // conversion's completion flips the volume's format the same way: an
    // admin convert that waited on it read vol_format 1 before the flip.
    const volFirst = origCmd?.op === 'volume.mount' || origCmd?.op === 'volume.gateway.convert' || origCmd?.op === 'volume.gateway.redact' || !!landedAnswers;
    if (landed && landedAnswers) {
      await landed.after(landedAnswers);
      // The mount row this commit wrote goes to the attach with the command row.
      const mount = landed.mount(landedAnswers);
      if (mount && finalizedRow) handLandedMount(finalizedRow, mount);
    } else if (volFirst) await onVolCommandComplete(origCmd, body, null);
    // The transaction above is COMMITTED. Anyone holding a request open for
    // this command (waitForCommand) or for this sandbox's state (maybeWait)
    // can re-read now instead of on their next poll tick — sandboxEvents.ts.
    // A snapshot's row went in with that commit: POST /:id/snapshot waiting on
    // it here need not insert it again (snapshotRecorded.ts).
    if (snapshotRow && finalizedRow) noteSnapshotRecorded(body.commandId);
    notifyCommand(body.commandId, finalizedRow);
    const changedSandboxId = body.sandboxStateUpdate?.sandboxId ?? origCmd?.sandboxId ?? null;
    // flags.exec_route_prime: a report that moved the sandbox off running drops
    // what an earlier prime stored for it (its row, its host address).
    if (changedSandboxId && appliedStateRow && appliedStateRow.state !== 'running'
      && execRoutePrimeEnabled(lockedSandboxRow?.orgId)) {
      (await sandboxesModule()).dropExecRoute(changedSandboxId);
    }
    if (changedSandboxId) {
      notifySandbox(changedSandboxId, appliedStateRow && {
        ...appliedStateRow,
        ...(committedLastStart !== undefined ? { lastStart: committedLastStart } : {}),
        ...(committedLastStop !== undefined ? { lastStop: committedLastStop } : {}),
      });
    }
    // A cell that just came up (or went away) changes its host's peer group,
    // and the group is read from a 10 s fleet-wide cache. Left alone, a
    // restarted cell waits out the cache AND the next beat before its peers may
    // reach it again — measured 10-15 s on dev, all of it with the ensemble
    // acking through the bucket instead. Dropping the cache here makes the next
    // beat this process answers carry the new group. Per-process, like
    // notifySandbox: a beat that lands on another control plane still sees the
    // change within PEER_GROUP_CACHE_MS, so this only ever shortens the wait.
    if (appliedStateRow && lockedSandboxRow?.runtime === 'cell') resetPeerGroupCache();
    // The boot that carried a pending policy is confirmed (or a late completion
    // of an older boot landed): re-push the stored policy and stamp applied_at.
    // Off the completion path; a pending row is rare and the push is idempotent.
    if (appliedStateRow?.state === 'running' && appliedStateRow.pendingPolicy && changedSandboxId) {
      void import('./secrets').then((m) => m.settlePendingPolicy(changedSandboxId));
    }
    // Volume mounts follow the sandbox (parked on stop, ended on delete), and
    // volume.* commands update their rows. After the commit, never blocking it.
    // A boot op's result may carry the guest's caps (template volume support);
    // a delete's, the mounts its host closed unflushed.
    if (!volFirst && (origCmd?.op.startsWith('volume.') || (appliedStateRow && body.sandboxStateUpdate) || Array.isArray((body.result as any)?.guestCaps)
        || (body.result as any)?.code === 'template_lacks_volume_support' || (body.result as any)?.volumeMountFailed === true
        || Array.isArray((body.result as any)?.volUnflushed))) {
      void onVolCommandComplete(origCmd, body,
        appliedStateRow && body.sandboxStateUpdate ? { sandboxId: body.sandboxStateUpdate.sandboxId, state: appliedStateRow.state } : null);
    }

    // The start was recorded above; this only makes a resumed capture that is
    // not the row's current stop epoch visible. Severity error: it means the
    // guest may be running on bytes older than its latest stop.
    // (Assigned inside the transaction callback, which narrowing cannot see.)
    const epochMismatch = snapshotEpochMismatch as SnapshotEpochMismatch | null;
    if (epochMismatch && origCmd) {
      const { recordHostEvent } = await import('../hostEvents');
      const m = epochMismatch;
      console.error(`[hosts] snapshot epoch mismatch on ${origCmd.op} ${origCmd.id} sbx=${body.sandboxStateUpdate?.sandboxId}: `
        + `resumed capture ${m.reported} (generation=${m.generation ?? 'unpublished'} from=${m.resumedFrom ?? 'unknown'}) `
        + `but the row's stop epoch is ${m.expected ?? 'none'}`);
      recordHostEvent({
        hostId, sandboxId: body.sandboxStateUpdate?.sandboxId ?? origCmd.sandboxId,
        kind: 'snapshot_epoch_mismatch', severity: 'error',
        message: `${origCmd.op}: resumed capture ${m.reported} but the current stop is ${m.expected ?? 'none'}`,
        context: { commandId: origCmd.id, ...m },
      });
    }

    // A start that cold-booted the kept disk lost the guest's processes. Queryable,
    // never paging: it is the platform working as designed, but the tenant will
    // notice, and until now nothing outside the host's journal recorded it.
    const restored = startRestored as { sandboxId: string; info: StartRestoreInfo } | null;
    if (restored && !restored.info.ramRestored) {
      recordHostEvent({
        hostId, sandboxId: restored.sandboxId, kind: 'start_ram_not_restored', severity: 'warn',
        message: `started by cold-booting the kept disk (restore=${restored.info.restore}): files are intact, processes and memory from before the stop are gone`,
        context: { commandId: body.commandId, restore: restored.info.restore },
      });
    }

    // A serialized template eviction that waited for a CAS writer before it
    // removed the dir (KRTX-4556). info: the fence working, never a page. The
    // giga check template.delete_during_materialize reads it as its proof that
    // the eviction met a writer.
    const evictDeferral = origCmd && body.status === 'done' ? templateEvictDeferral(origCmd.op, body.result) : null;
    if (origCmd && evictDeferral) {
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId, sandboxId: null, kind: 'template_evict_deferred', severity: 'info',
        message: `template.evict ${evictDeferral.name || '(unnamed)'}: waited ${evictDeferral.deferredMs} ms for a materialization writing it, then removed it`,
        context: { commandId: origCmd.id, op: origCmd.op, deferredMs: evictDeferral.deferredMs, name: evictDeferral.name },
      });
    }

    // host_events: record failed commands + sandbox failures to the
    // unified host-event timeline so operators can see "what happened
    // on host X over the last hour" in one place, tied to a sandbox
    // when applicable. Non-blocking — never delays the response.
    if (origCmd && body.status === 'failed') {
      const { recordHostEvent } = await import('../hostEvents');
      // A backup that found its sandbox already stopped/deleted is a benign race,
      // not an incident — it is still RECORDED on the timeline, just at 'warn' so
      // it never pages. Only 'error' reaches Better Stack (hostEvents.shouldCapture).
      // 25 of 26 such failures in 7 days were this race; alerting on healthy
      // behaviour is how a channel gets ignored. See isBenignCommandFailure.
      // A guest-address conflict is the same shape: recoverable placement, not a
      // defect. It is written TWICE per failed completion — here and as the
      // failed_start twin below — so classifying only one of them still pages.
      // A TENANT's own RUN step exiting non-zero is their Dockerfile, not our
      // incident. #502 downgraded the build_failed_terminal row for exactly this
      // — but /commands/complete writes TWO rows per failed completion (this one
      // and the failed_start twin below), so classifying only the third one
      // still paged. isBenignCommandFailure has no build branch and is never
      // handed buildLogs, so it cannot see `while running runtime: exit status
      // 127` on its own.
      const buildLogs = (body.result as any)?.buildLogs as string | undefined;
      // isSelfHealingCaptureRefusal is severity-only ON PURPOSE — it must not
      // join the willRetry benignFailure above, because for a torn unfrozen
      // capture the retry IS the heal. isDataDiskHeadroomDeferral likewise:
      // its retry budget is what engages the claimDueBackups backoff.
      const benign = isBenignCommandFailure(origCmd.op, body.errorMessage)
        || isGuestIpConflict(body.errorMessage)
        || isSelfHealingCaptureRefusal(origCmd.op, body.errorMessage)
        || isDataDiskHeadroomDeferral(origCmd.op, body.errorMessage)
        || isTransientCasGcAbort(origCmd.op, body.errorMessage)
        || isRequeuedMergeConflict(origCmd.op, body.errorMessage)
        || ((isBuildOp(origCmd.op) || origCmd.op === 'template.patch') && isTenantBuildFault(body.errorMessage, buildLogs))
        || isVolOpOfEndedSandbox(origCmd.op, await volOpSandbox(origCmd.op, origCmd.sandboxId))
        || isOptionalMountAttach(origCmd.op, origCmd.payload);
      const deferredDelete = isDeferredDeleteFailure(origCmd.op, body.errorMessage);
      recordHostEvent({
        hostId,
        sandboxId: origCmd.sandboxId,
        kind: benign || deferredDelete ? 'cmd_failed_benign' : 'cmd_failed',
        severity: benign || deferredDelete ? 'warn' : 'error',
        message: `${origCmd.op}: ${toldError ?? 'no error message'}`,
        context: { commandId: origCmd.id, op: origCmd.op, attempts: attemptsAfter, errorMessage: toldError, benign: benign || deferredDelete, deferredDelete },
      });
    }
    if (body.sandboxStateUpdate?.state === 'failed-start') {
      const { recordHostEvent } = await import('../hostEvents');
      // Stash the template id so the health-drain can tell a HOST defect
      // (cold-boots failing across MANY distinct templates → drain) from a
      // single bad image (failures all on one template → don't drain).
      const [fs] = origCmd?.sandboxId
        ? await db.select({ templateId: sandboxes.templateId, deletedAt: sandboxes.deletedAt })
          .from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1)
        : [undefined as any];
      // A guest-address conflict is a PLACEMENT problem, not a defect: this host
      // cannot serve this box, another one can, and the S3 stop-snap restores
      // the same memory image there. The CP cannot reliably predict it — its
      // rows disagreed with the machine on 2026-08-07 — so the host's refusal is
      // the signal, and the sandbox is left 'stopped' (not 'failed-start') so
      // the very next start re-places it with its RAM intact.
      //
      // Recorded as a warn: it feeds the timeline, never host_error_spike or
      // recurring_failure, and never pages. A page here is a false positive by
      // construction — nobody woken by it can do anything a retry does not.
      const ipConflict = isGuestIpConflict(body.sandboxStateUpdate.errorMessage);
      // Same rule for the twin: a tenant build failure must not reach Better
      // Stack as a production Error from EITHER row.
      const tenantFault = isBuildOp(origCmd?.op)
        && isTenantBuildFault(body.sandboxStateUpdate.errorMessage, (body.result as any)?.buildLogs);
      // AND THE SAME RULE THE cmd_failed ARM ABOVE ALREADY APPLIES. That arm asks
      // isBenignCommandFailure and files 'warn'; this one never asked, so ONE
      // command failure produced a benign cmd_failed AND a paging failed_start —
      // the two gates in this handler disagreeing about the same request.
      // Measured on prod 2026-09-22: a start that lost the race to its own
      // delete filed cmd_failed_benign/warn here and failed_start/error there.
      //
      // Severity, not kind: the row still says failed_start, because the boot
      // really did not happen and the timeline should say so. What changes is
      // who is woken — and, just as load-bearing, the host-drain count in
      // reconciler.ts reads `kind='failed_start' AND severity='error'`, so an
      // error row for a sandbox somebody deliberately deleted votes to cordon a
      // healthy host. That is the same reasoning start_replace_needed already
      // uses one line up.
      //
      // A resume that fails on a vanished jail path has TWO causes wearing one
      // message (see isVanishedJailResume, buildRetry.ts):
      //   - the sandbox was DELETED out from under a queued start — nobody
      //     wanted that boot, nothing is lost;
      //   - the stop never wrote stop-meta.json because push_snap was timing
      //     out. The sandbox is alive, left 'failed-start', and its owner can
      //     no longer resume it.
      // Prod 2026-09-23: twelve of these in twelve hours and NOT ONE was
      // deleted. Judging on the message alone would have silenced every one, so
      // the deleted_at check IS the point of this line — do not drop it to
      // "simplify" the condition.
      const benignStart =
        isBenignCommandFailure(origCmd?.op, body.sandboxStateUpdate.errorMessage)
        || (isVanishedJailResume(origCmd?.op, body.sandboxStateUpdate.errorMessage)
            && fs?.deletedAt != null);
      // internal_ip STAYS. Clearing it here erased the one field the re-placement
      // needs: /resume decides whether to migrate off this host with
      // `!!sbx.internalIp && ...` (ipHeldByLiveNeighbour, api/sandboxes.ts), so a
      // nulled row scores "nothing holds an address here", re-picks the host that
      // just refused, and fails again — the handler disarming the guard that
      // exists to recover from it. A stopped row is SUPPOSED to carry the address
      // its stop-snap names: 520 of 520 stopped rows on prod did on 2026-08-13,
      // and the host's own refusal message is proof the address is still this
      // box's. The next successful start overwrites it (the u.internalIp branch
      // above), and delete/archive drop the row's claim with the row.
      if (ipConflict && origCmd?.sandboxId) {
        await db.update(sandboxes)
          .set({ state: 'stopped' })
          .where(and(eq(sandboxes.id, origCmd.sandboxId), eq(sandboxes.state, 'failed-start')));
        (await sandboxesModule()).invalidateSbx(origCmd.sandboxId);
      }
      recordHostEvent({
        hostId,
        sandboxId: body.sandboxStateUpdate.sandboxId,
        kind: ipConflict ? 'start_replace_needed' : 'failed_start',
        severity: (ipConflict || tenantFault || benignStart) ? 'warn' : 'error',
        message: body.sandboxStateUpdate.errorMessage ?? 'sandbox failed to start (no detail)',
        context: { op: origCmd?.op, commandId: origCmd?.id, templateId: fs?.templateId ?? null, errorMessage: body.sandboxStateUpdate.errorMessage },
      });
    }

    // A memory resume re-placed from another host (relocationOrigin.ts): running
    // here releases the copy the origin kept; failing here puts the box back on
    // the origin, stopped, with its memory image.
    // (Assigned inside the transaction callback, which narrowing cannot see.)
    const released = releasedOrigin as { sandboxId: string; origin: string; token: string } | null;
    if (released) {
      const { cleanupOriginCopy } = await import('../relocationOrigin');
      await cleanupOriginCopy(released.sandboxId, hostId, released.origin, released.token);
    }
    if (origCmd?.op === 'sandbox.start' && origCmd.sandboxId && sandboxStateUpdateCausallyOwned
        && body.sandboxStateUpdate?.sandboxId === origCmd.sandboxId && body.sandboxStateUpdate.state === 'failed-start') {
      const { returnToRelocationOrigin } = await import('../relocationOrigin');
      await returnToRelocationOrigin(origCmd.sandboxId, hostId,
        body.sandboxStateUpdate.errorMessage ?? body.errorMessage ?? null)
        .catch((e: any) => console.warn(`[hosts] relocation origin of ${origCmd.sandboxId}: ${e?.message ?? e}`));
    }

    // Audit + webhook fire AFTER tx commits — they're best-effort side
    // effects that must not roll the state change back.
    if (origCmd && origCmd.op?.startsWith('sandbox.')) {
      // The org for the audit row: from the row this completion already
      // locked when it is the same sandbox (the common case), else one read.
      const auditOrgId: string | null = !origCmd.sandboxId ? null
        : lockedSandboxRow?.id === origCmd.sandboxId ? lockedSandboxRow.orgId
        : (await db.select({ orgId: sandboxes.orgId }).from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1))[0]?.orgId ?? null;
      dbGlobal.insert(auditEvents).values({
        id: `aud_${ulid()}`,
        orgId: auditOrgId,
        apiKeyId: null,
        action: `host.${origCmd.op}.${body.status}`,
        resourceType: 'sandbox',
        resourceId: origCmd.sandboxId ?? null,
        metadata: { hostId, commandId: origCmd.id, op: origCmd.op, errorMessage: body.errorMessage ?? null },
        ip: null,
        actorType: 'system',
        status: body.status === 'failed' ? 'error' : 'ok',
      }).catch(() => {});
    }

    if (body.sandboxStateUpdate && webhookSbxRow && webhookSbxRow.orgId !== 'org_pool_warm_internal') {
      try {
        const { fireWebhook } = await webhookEmitterModule();
        fireWebhook(webhookSbxRow.orgId, 'sandbox.state_updated', {
          sandbox_id: body.sandboxStateUpdate.sandboxId,
          state: body.sandboxStateUpdate.state,
          internal_ip: body.sandboxStateUpdate.internalIp,
          ...(stopMemorySaved !== undefined ? { memory_saved: stopMemorySaved } : {}),
        });
      } catch {}
    }

    // sandbox.backup's own result columns, and sandbox.snapshot's snapshots
    // row, are written INSIDE the finalize transaction above, not here. See
    // the notes there: the 2026-08-29 duplicate-claim window and the
    // 2026-11-12 deleted snapshot that came back, both opened by writing a
    // command's result in a second commit after its done.
    //
    // Only the webhook for that row fires here, after the commit, and only
    // when the transaction's insert wrote it. A losing duplicate completion
    // returned before the insert, so a replay fires nothing.
    if (snapshotInserted && snapshotRow && origCmd) {
      const created = {
        snapshotId: snapshotRow.id, sandboxId: snapshotRow.sandboxId, sizeBytes: snapshotRow.sizeBytes,
        durable: snapshotRow.durable === true,
      };
      const payload = origCmd.payload;
      import('../snapshotWebhooks').then(({ fireSnapshotCreated, snapshotViaFromPayload }) =>
        fireSnapshotCreated({ ...created, via: snapshotViaFromPayload(payload) })).catch(() => {});
    }
    if (origCmd?.op === 'sandbox.grow_disk' && origCmd.sandboxId) {
      const { settleDiskGrow } = await import('../diskGrow');
      await settleDiskGrow(origCmd as any, body.status, body.errorMessage, body.result)
        .catch((e: any) => console.warn(`[hosts] grow_disk settle ${origCmd.sandboxId}: ${e?.message ?? e}`));
    }
    // A live resize whose /resize request stopped waiting is settled here; one
    // still waiting settles it itself, and the token makes the second a no-op.
    if (origCmd?.op === 'sandbox.resize_live' && origCmd.sandboxId) {
      const { settleLiveResize } = await import('../liveResize');
      await settleLiveResize(origCmd as any, body.status, body.errorMessage, body.result)
        .catch((e: any) => console.warn(`[hosts] resize_live settle ${origCmd.sandboxId}: ${e?.message ?? e}`));
    }

    // Template build completion: ratify state + persist buildLogs + content_hash.
    // We don't bother with a sandboxStateUpdate-equivalent here — the cmd row's
    // status already reflects success/failure, and we look up the template via the
    // result payload's templateId.
    //
    // OP-SCOPED (2026-07-22): ratify ONLY for ops that actually produce/mutate a
    // template rootfs — build_from_*, patch, chunkify, boot_test. Several OTHER
    // template ops echo result.templateId without producing a rootfs; the worst is
    // template.build_cancel (the kill op), whose own 'done' completion would
    // otherwise fall into this block and flip the just-cancelled 'failed' row back
    // to 'ready' (isDone=true; the ne('deprecated') guard doesn't catch 'failed') —
    // wiping the cancel note + content hash, firing a spurious ready webhook, and
    // advertising a rootfs that was SIGKILLed mid-build. Gate on the source op so a
    // non-producing op can never ratify. (The killed build's OWN completion is
    // already neutralized separately: /cancel terminalizes that command, so it hits
    // the finishedAt duplicate short-circuit above before reaching here.)
    const r = (body.result ?? {}) as any;
    const ratifiesTemplate = !!origCmd && /^template\.(build_from_|patch$|chunkify$|boot_test$)/.test(origCmd.op);
    // BIND the ratified row to the template this command was issued for.
    //
    // `result` is host-supplied. Without this check its templateId alone selects
    // the row that gets manifest_s3_key / manifest_sha256 / host_id rewritten, so
    // ONE host holding ONE unfinished build command of its own — which every ready
    // host is handed routinely — could name ANY template in the fleet, including
    // another org's, and repoint it at a manifest of its choosing. Content
    // addressing does not help: materialize verifies chunk SHAs against the
    // manifest it was given, so a wholly attacker-authored image verifies
    // perfectly. Completing with status='failed' against an arbitrary id is the
    // cheaper variant — a fleet-wide template outage from one box.
    //
    // The payload is written by the control plane at enqueue time and a host can
    // never influence it, so equality with it is an authoritative binding. Every
    // op that reaches this branch carries templateId: build_from_* and patch set
    // it in api/templates.ts, chunkify in api/admin.ts. A payload without one
    // therefore means an op we do not understand, and refusing is the safe
    // reading — nothing legitimate is lost, because nothing legitimate gets here.
    // The write target is the payload's id, never the host's. Comparing the two
    // and then writing `r.templateId` would leave the host's value as the
    // selector, one refactor away from being authoritative again.
    const boundTemplateId = (origCmd?.payload as any)?.templateId as string | undefined;
    if (r.templateId && ratifiesTemplate && r.templateId !== boundTemplateId) {
      console.warn(
        `[hosts] host ${hostId} completed ${origCmd?.op} for template ${boundTemplateId ?? '(none)'} ` +
        `but tried to ratify ${r.templateId} — refused`,
      );
      recordHostEvent({
        hostId, kind: 'template_ratify_refused', severity: 'error',
        message: `completion tried to ratify a template it was not issued for`,
        context: { commandId: body.commandId, op: origCmd?.op, bound: boundTemplateId ?? null, claimed: r.templateId },
      });
      // 200, not 403. The agent's postJSON treats any status >= 300 as a failure
      // and retries; the retry then hits the finished_at short-circuit above and
      // is reported as a duplicate, so a 403 is both invisible to the operator
      // and four wasted round-trips. Refusing the ratify while acknowledging the
      // completion is the honest answer — the command really did finish.
      return c.json({ ok: true, ratified: false, reason: 'result.templateId does not match the command it completes' });
    }
    if (r.templateId && ratifiesTemplate) {
      const { templates } = await import('../db/schema');
      const isDone = body.status === 'done';
      // Best-effort SHA-256 of the produced rootfs so the template's content_hash
      // field is populated even when the build came in via the host-agent path.
      let contentHash: string | undefined;
      if (isDone && r.rootfsPath) {
        // The rootfs file is created by the template-from-docker.sh script running
        // as root, so the control-plane user usually can't open() it directly.
        // Shell out to `sha256sum` via sudo (passwordless in our deploy) — that
        // works regardless of file ownership.
        try {
          const out = Bun.spawnSync(['sudo', '-n', 'sha256sum', r.rootfsPath]).stdout.toString();
          const m = out.match(/^([0-9a-f]{64})/);
          if (m) contentHash = m[1];
        } catch {}
      }
      // Chunked-CAS manifest fields: host-agent uploads the rootfs to S3
      // as content-addressed 1 MiB chunks after a successful build, then
      // hands back the manifest key + size metadata here. We persist them
      // so any future spawn on a host that doesn't yet hold the rootfs
      // file can materialize it from S3. Legacy host-pinned templates
      // (where host-agent had no S3 configured) leave these undefined and
      // keep working via the hostId pin.
      // A FAILED template must always carry a reason — see
      // buildLogsForCompletion for why `?? body.errorMessage` was not enough.
      const updateSet: Record<string, unknown> = {
        state: isDone ? 'ready' : 'failed',
        buildLogs: buildLogsForCompletion(isDone, r.buildLogs, body.errorMessage),
        contentHash: contentHash ?? null,
      };
      if (isDone && typeof r.manifestS3Key === 'string' && r.manifestS3Key.length > 0) {
        updateSet.manifestS3Key  = r.manifestS3Key;
        // Record WHICH BUCKET the builder actually wrote to, rather than
        // leaving it NULL and letting every future reader resolve it against
        // its own PT_S3_BUCKET. That default is correct with one bucket and
        // wrong with two: a US host handed an EU-built template would resolve
        // the key against the US bucket and 404 at materialize. The host
        // reports its own bucket, so this records where the bytes landed
        // instead of where we assume they are. Older agents omit it and the
        // column stays NULL, which reads exactly as it does today.
        if (typeof r.manifestS3Bucket === 'string' && r.manifestS3Bucket.length > 0) {
          updateSet.manifestS3Bucket = r.manifestS3Bucket;
        }
        updateSet.manifestSha256 = r.manifestSha256 ?? null;
        updateSet.chunkSize      = r.chunkSize     ?? null;
        updateSet.totalSizeBytes = r.totalSizeBytes ?? null;
        updateSet.chunkCount     = r.chunkCount    ?? null;
        // The host pin is no longer needed: the template is reachable
        // from S3, so any host in the same region (or any host at all
        // for global S3) can spawn it. Clearing hostId is what flips the
        // scheduler from "must place on builder host" to "place anywhere".
        updateSet.hostId         = null;
      } else if (isDone && keepsFolder(origCmd!.payload)) {
        // Nothing was to come back: the build kept a folder of files (apps/siteFolder.ts), and made no rootfs to pin.
      } else if (isDone) {
        // NO MANIFEST CAME BACK: the chunk upload failed or S3 is not
        // configured, and the only copy of this rootfs is on the host that
        // just completed. The comment above promised such a template "keeps
        // working via the hostId pin" — but the build path never wrote a pin,
        // so the row was ready, unpinned and placeable anywhere. Measured on
        // dev 2026-09-05: kortix-ci-v11-…-base completed with every chunk PUT
        // cancelled, host_id stayed NULL, and the template later vanished with
        // a "rootfs missing on this host (not built here)" that nothing could
        // have foreseen from the row. The completing host is the pin: the
        // scheduler places on it while manifest_s3_key is NULL (sandboxes.ts).
        if (CAN_PIN_TEMPLATE_HOST) {
          updateSet.hostId = hostId;
        } else {
          // A regional control plane cannot write that pin: the catalogue is
          // global and this host is not in it (templateHostPin.ts). A ready
          // template whose only copy sits on a host the catalogue cannot name
          // is exactly the silent brick described above, so fail the build
          // with the reason instead of publishing one.
          updateSet.state = 'failed';
          updateSet.buildLogs = `${updateSet.buildLogs ?? ''}\n[ratify] the rootfs never reached object storage, and this region cannot pin a template to host ${hostId} in the global catalogue — check PT_S3_* on the host, then rebuild`;
        }
      }
      // The guest kernel this rootfs was built for: template-from-docker.sh
      // embeds the modules of the builder's staged vmlinux and nothing else, so
      // the template only boots on hosts with that guest kernel (guestKernel.ts).
      // A fresh build only — a patch inherits its source's kernel (set when its
      // row was admitted), and chunkify/boot_test re-ratify an existing build.
      // NULL when the builder's agent does not report one: no constraint.
      if (isDone && isBuildOp(origCmd?.op)) {
        const [builder] = await db.select({ guestKernel: hosts.guestKernel })
          .from(hosts).where(eq(hosts.id, hostId)).limit(1);
        updateSet.guestKernel = builder?.guestKernel ?? null;
      }
      // 'deprecated' is terminal — never ratify over it. DELETE /v1/templates/:id
      // soft-deletes a still-building row (no sandboxes reference it, so the
      // in-use check passes); an unconditional write here then RESURRECTED it:
      // state flipped back to 'ready' under the mangled __deleted_ name, the
      // org quota silently re-consumed, a template.state_updated(ready) webhook
      // fired for a template the user deleted, and (capture='stateful') the
      // warm-snapshot machinery started re-capturing for it. The guard must be
      // state<>'deprecated' rather than state='building': template.chunkify
      // completes against a 'ready' row and relies on this same write to
      // persist its manifest fields.
      // `templates` is global (db/ownership.ts) — a build's outcome is written
      // once, in the home database, and reaches every region by replication.
      const ratified = await dbGlobal.update(templates).set(updateSet)
        .where(and(eq(templates.id, boundTemplateId!), ne(templates.state, 'deprecated'),
          // An app's build that was cancelled since the finalize above is over: its
          // release may be closed, and this output would be put back as it was sent.
          isBuildOp(origCmd!.op) ? or(isNull(templates.appId), eq(templates.state, 'building')) : undefined))
        .returning({ id: templates.id, orgId: templates.orgId, createdBy: templates.createdBy });
      // Build minutes: the final attempt of a build or patch that ended ready,
      // or failed on the tenant's own input. Platform faults are forgiven, and
      // so is a build deleted mid-way (nothing ratified). buildMetering.ts.
      const billedOp = isBuildOp(origCmd?.op) || origCmd?.op === 'template.patch';
      const outcome = updateSet.state === 'ready' ? 'ready' as const
        : body.status === 'failed' && isTenantBuildFault(body.errorMessage, r.buildLogs) ? 'tenant_fault' as const : null;
      // Off the response path: the meter retries a failed write in process
      // (a lookup failure throws rather than forgive), and nothing it does can
      // fail this completion.
      if (billedOp && outcome && ratified.length && origCmd) {
        const charge = {
          commandId: origCmd.id, op: origCmd.op, templateId: boundTemplateId!,
          orgId: ratified[0].orgId ?? null, userId: ratified[0].createdBy ?? null,
          pickedAt: origCmd.pickedAt ?? null, finishedAt: new Date(), outcome,
          activeMs: (body.result as any)?.buildActiveMs,
        };
        void import('../buildMetering').then(({ meterTemplateBuild }) => meterTemplateBuild(charge))
          .catch((e: any) => console.error(`[build-billing] ${charge.commandId} not metered: ${e?.message ?? e}`));
      }
      // A build that reaches 'failed' here has already exhausted its transient-retry
      // budget OR was classified terminal (buildRetry.ts) — record it distinctly from
      // a first-blip cmd_failed so the timeline shows "we actually gave up", with the
      // attempt count. Mirrors boot_failed_terminal / restore_failed_terminal.
      if (!isDone && ratified.length && isBuildOp(origCmd?.op)) {
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent({
          hostId, sandboxId: origCmd?.sandboxId ?? null, kind: 'build_failed_terminal',
          // A tenant's own RUN step exiting non-zero is normal traffic, not an
          // incident: it must stay in the timeline but must NOT feed
          // host_error_spike / recurring_failure, which exist to catch a host
          // melting down. Ours (podman exit 125, ENOSPC, host lost) stays error.
          severity: isTenantBuildFault(body.errorMessage, (body.result as any)?.buildLogs) ? 'warn' : 'error',
          message: `${origCmd?.op}: build failed after ${attemptsAfter} attempt(s)` +
            (buildTerminal ? ' (terminal — not retried)' : ' (retries exhausted)'),
          context: { commandId: origCmd?.id, op: origCmd?.op, attempts: attemptsAfter, terminal: buildTerminal, templateId: r.templateId },
        });
      }
      if (!ratified.length) {
        // Deleted mid-build (or already hard-purged by the reconciler's
        // deprecated-row sweep). The build's on-disk/S3 artifacts are orphaned
        // here — cleanup is the disk reaper / cleanup-orphans script's job.
        console.warn(`[hosts] template ${r.templateId} build completed but the row is deprecated or purged (deleted mid-build) — not ratifying`);
      } else {
        try {
          const { fireWebhook } = await webhookEmitterModule();
          const [t] = await db.select().from(templates).where(eq(templates.id, boundTemplateId!)).limit(1);
          if (t?.orgId) fireWebhook(t.orgId, 'template.state_updated', {
            template_id: boundTemplateId, state: isDone ? 'ready' : 'failed', image: t.image,
          });
          // Stateful lifecycle: a REBUILD of a capture='stateful' template makes
          // its existing warm snapshot stale — forks would keep serving the OLD
          // rootfs (caught live 2026-06-10: a fixed template's forks still ran
          // the broken build). Drop the snapshot on every host and re-capture.
          // Root volumes: prebuild this build's seeds only at the sizes root
          // volumes were made at from the template recently, so the first
          // root_volume create after a rebuild does not wait. A template no
          // root volume is made from gets none: its first create builds it.
          if (isDone && t) {
            void import('../vol/rootVolume').then((m) => m.buildRootSeedsForTemplate(t.id)).catch((e: any) =>
              console.warn(`[rootvol] seeds for ${t.id}: ${e?.message ?? e}`));
          }
          // A NEW generation is on its builder and nowhere else, so the first
          // create on every other host fetched and assembled it inside a user's
          // session (lane 2026-10-17: 10-16 s for a 2 GB template). Warm the
          // other hosts now, before the first wave. Bounded and flag-gated in
          // templatePrewarm.ts prewarmFreshTemplates; the reconciler retries
          // the hosts that were busy.
          if (isDone && t?.manifestS3Key && (isBuildOp(origCmd?.op) || origCmd?.op === 'template.patch')) {
            void import('../templatePrewarm').then((m) => m.prewarmFreshTemplates({ templateId: t.id }))
              .catch((e: any) => console.warn(`[prewarm] publish ${t.id}: ${e?.message ?? e}`));
          }
          if (isDone && t?.capture === 'stateful') {
            const { invalidateStatefulSnapshot } = await import('../seedBaker');
            void invalidateStatefulSnapshot(t.id).catch((e: any) =>
              console.warn(`[stateful] snapshot invalidation for ${t.id}: ${e?.message ?? e}`));
          }
        } catch {}
      }
    }

    return c.json({ ok: true, ...carryAck });
  })

  // Incremental BUILD-LOG STREAM (2026-07-22). The host-agent POSTs build output
  // in ~1.5s chunks WHILE a template is building, instead of only shipping the
  // full log at /commands/complete. This is what makes the panel show live apt/pip
  // lines within seconds of a build starting, and — via build_last_output_at — lets
  // the UI tell a slow-but-alive build ("last output 3s ago") from a wedged one
  // ("no output for 4m"). Best-effort + idempotent-ish: we APPEND the chunk to
  // build_logs (tail-capped to 32 KiB so a runaway can't bloat the row), bump
  // build_last_output_at=now(), and set a coarse build_phase the host derived. We
  // only write to a row that is STILL building — a late chunk arriving after the
  // build completed (ready/failed) or was deleted must never clobber the final
  // state or resurrect a deprecated row. Host-bound bearer, same as complete.
  .post('/:id/build-logs', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({
      templateId: z.string().min(1),
      chunk:      z.string().default(''),   // newly-produced tail of build output
      phase:      z.string().max(48).optional(),
      // PROGRESS vs LIVENESS (provider-migration hardening, Phase 5). The host
      // sets progress=true when this POST reflects DEFENSIBLE work — real output,
      // measured cpu/io movement of the build process tree, or a legitimate
      // paused-for-boot freeze. A bare "still alive, nothing happening" heartbeat
      // sets progress=false. We NEVER equate a false-progress heartbeat with
      // progress: it advances only build_last_heartbeat_at (liveness), so a
      // chatty log goroutine can't keep build_last_output_at fresh over a wedged
      // child. Defaults false so an older agent that omits the field only ever
      // bumps liveness — but such agents don't send heartbeats at all, and a real
      // output chunk still counts as progress via the `|| chunk<>''` below.
      progress:   z.boolean().optional(),
    }).parse(parseHostJson(await c.req.text()));
    const { templates } = await import('../db/schema');
    // A real (non-empty) output chunk is ALWAYS progress, regardless of the flag
    // (covers agents that ship output without setting progress). An empty chunk
    // is progress only if the host explicitly said so (paused / cpu-io movement).
    const isProgress = (body.progress ?? false) || body.chunk.length > 0;

    // AUTHZ / OBSOLETE-ATTEMPT FENCE (Phase 5 LOG/HOST AUTHZ, 2026-07-23).
    // hostSelfGuard proves the :id path == caller; this proves the caller is the
    // template's CURRENT builder. Require a LIVE (pending/in_progress) PRODUCING
    // host_command on THIS host for THIS template. That single term replaces the
    // old two-armed check and closes a real hole: after a host-loss failover
    // re-enqueues the build on host B (and terminalizes host A's command), the
    // OLD host A could still POST here — the previous EXISTS arm matched ANY of
    // A's commands for the template regardless of status, so a superseded /
    // partitioned predecessor could keep stamping build_last_output_at + build_
    // phase, clobbering B's progress and resetting the stall clock. Gating on a
    // LIVE PRODUCING command means a terminalized (obsolete) attempt matches
    // nothing → 0 rows updated → 409, and it never touches current timestamps.
    // Op allow-list excludes template.build_cancel (not a producing op).
    // TIMESTAMP COUPLING INVARIANT (load-bearing for the stall reaper). Every
    // accepted POST stamps build_last_heartbeat_at = NOW() UNCONDITIONALLY, while
    // build_last_output_at is stamped to NOW() only when isProgress — so
    // output_at ≤ heartbeat_at always holds, and output_at is NEVER advanced
    // independently of heartbeat_at. reconcileStalledTemplateBuilds relies on this:
    // it fires only on (heartbeat FRESH + output STALE), which an OLD agent (never
    // posts progress=false → isProgress always true → output_at tracks heartbeat_at
    // in lockstep) can never produce. Do NOT stamp output_at without also stamping
    // heartbeat_at, or you break the old-agent false-kill protection.
    // `templates` is GLOBAL (db/ownership.ts) — build output belongs to the
    // catalogue row, which a regional control plane can only write through
    // dbGlobal. Without this a build in another region streams its logs into a
    // 500 loop ("permission denied for table templates").
    const updated = await dbGlobal.execute(sql`
      UPDATE ${templates}
         SET build_logs = RIGHT(COALESCE(build_logs, '') || ${body.chunk}, 32768),
             build_last_heartbeat_at = NOW(),
             build_last_output_at = ${isProgress ? sql`NOW()` : sql`build_last_output_at`},
             build_phase = COALESCE(${body.phase ?? null}, NULLIF(build_phase, 'queued'))
       WHERE id = ${body.templateId} AND state = 'building'
         AND EXISTS (
           SELECT 1 FROM host_commands hc
            WHERE hc.host_id = ${hostId}
              AND hc.payload->>'templateId' = ${body.templateId}
              AND hc.status IN ('pending', 'in_progress')
              AND hc.op IN ${BUILD_PRODUCING_OPS_SQL}
         )
      RETURNING id
    `);
    if (!(updated as any[]).length) {
      // Nothing matched: this host has no live producing command for this
      // template — an obsolete/superseded attempt, a finished build, or a not-
      // 'building' row. Refuse (409) and record it so a clobbering predecessor
      // is visible in the incident timeline. Deduped so a stuck old host that
      // keeps retrying can't flood the events table.
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId,
        kind: 'build_output_rejected_obsolete',
        severity: 'warn',
        message: `rejected /build-logs from ${hostId} for template ${body.templateId}: no live producing command on this host (superseded/finished attempt)`,
        context: { templateId: body.templateId, isProgress },
        dedupeWithinMinutes: 30,
      });
      return c.json({ error: 'no live build command for this template on this host', code: 'obsolete_build_attempt' }, 409);
    }
    return c.json({ ok: true });
  })

  // Cross-host fast-resume — host-agent reports S3 refs for a paused
  // sandbox's rootfs + memory dump after async upload completes. The
  // migration path reads these to skip rsync and pull the snap chunked
  // from S3 instead. Strictly best-effort on the host side: a missing
  // POST here means the sandbox's snap stays local-only and cross-host
  // /resume falls back to the existing rsync transfer (no regression).
  //
  // Auth: same internal-host bearer the heartbeat + commands/complete
  // routes use (host-bound api key with scopes ['host:*'], promoted to
  // admin role by auth.ts:138). The :id in the path is the HOST id; we
  // verify the sandbox actually belongs to that host before writing —
  // otherwise a compromised host could overwrite snap pointers for
  // sandboxes hosted elsewhere.
  // The host tore a VM down with NO stop-snapshot, so it cannot resume where it
  // left off. Reported at STOP time rather than discovered at start time.
  //
  // pauseAndSave force-tears-down in two situations — a VMM too wedged to pause,
  // and a snapshot that fails when the VM also cannot be resumed. Both are right
  // to bring the VM down, and right NOT to keep the previous snapshot (stale RAM
  // against a newer disk is the corruption snap-refs clearing exists to prevent).
  // What was wrong is that both said nothing: the CP recorded a clean 'stopped'
  // and the user found out only when /start failed with a raw
  // "read stop-meta: … no such file or directory", sometimes hours later.
  //
  // Recording it here makes recovery possible while it is still cheap.
  // restoreLostStopSnap() keys on this message, so a sandbox with a FRESH backup
  // is restored before the user ever touches it, and one whose backup is too old
  // to be safe carries an honest explanation instead of a filesystem error.
  //
  // Deliberately does NOT change state: the sandbox IS stopped, and that is the
  // truth. Only the explanation is added.
  .post('/:id/sandboxes/:sbxId/no-stop-snapshot', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | { reason?: string };
    const reason = String(body?.reason ?? 'the stop could not snapshot this VM').slice(0, 200);
    // Scoped to THIS host's own sandbox, so one host cannot annotate another's.
    await db.execute(sql`
      UPDATE ${sandboxes}
         SET error_message = ${'read stop-meta: no stop snapshot was taken — ' + reason}
       WHERE id = ${sbxId} AND host_id = ${hostId} AND deleted_at IS NULL
    `);
    const { recordHostEvent } = await import('../hostEvents');
    recordHostEvent({
      hostId, sandboxId: sbxId, kind: 'stop_without_snapshot', severity: 'warn',
      message: `sandbox stopped WITHOUT a snapshot — cannot resume: ${reason}`,
      context: { reason },
    });
    return c.json({ ok: true });
  })

  // A stop SUCCEEDED but discarded the guest's RAM: the sandbox was restored
  // on-demand (UFFD), the host could not confirm the background prefault had
  // finished before it had to snapshot, and it correctly degraded to a disk-only
  // stop rather than write a memory image that would restore a braindead guest.
  //
  // The disk is intact and the sandbox starts normally. What is gone is process
  // state — every running process in the guest, and anything held only in memory.
  // Until now that was invisible: the stop reported plain success, so a clean
  // 'stopped' row was the only trace and the user met the consequence as an
  // unexplained cold boot, with the reason sitting in one host's journal.
  //
  // Records an EVENT and touches no sandbox column, which is the whole point of
  // keeping this separate from no-stop-snapshot above. That path writes a
  // 'stop-meta' error_message because restoreLostStopSnap() keys on it to roll a
  // truly unresumable sandbox back to a backup. This sandbox IS resumable, and
  // rolling it back to a backup would destroy the disk state the degrade was
  // performed to protect — so nothing here may look like that case.
  .post('/:id/sandboxes/:sbxId/prefault-ram-discarded', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | {
      ramMb?: number; budgetS?: number; waitedS?: number; cause?: string; detail?: string;
    };
    // Other named causes ride this endpoint rather than a new one. A host→CP
    // route that is not in hostConfinement.ts ALLOWED 403s silently, and this
    // route is already there; its contract — "this stop/start did something to
    // the guest's memory or snapshot state that the tenant will notice and
    // nothing else records" — is exactly what these causes are. The cause picks
    // the event kind, so they never land as prefault_ram_discarded.
    const NAMED_CAUSES: Record<string, { kind: 'snapshot_state_quarantined' | 'wedged_stop_memory_image_discarded' | 'stop_meta_recovered'; severity: 'warn' | 'error'; message: string }> = {
      'vmm-wedged-on-stop': {
        kind: 'wedged_stop_memory_image_discarded', severity: 'warn',
        message: 'guest RAM discarded on stop — the hypervisor stopped answering mid-snapshot and was force-torn down. The disk is intact and the next start cold-boots; process state is lost',
      },
      'kept-disk-cold-booted': {
        kind: 'stop_meta_recovered', severity: 'warn',
        message: 'started by cold-booting the kept disk — an earlier stop left no stop snapshot (its hypervisor wedged before the disk-only fix). The disk is intact; process state from before that stop is lost',
      },
      'snapshot-state-quarantined': {
        kind: 'snapshot_state_quarantined', severity: 'error',
        message: 'stop snapshot state quarantined on the host — no local generation remains; the next start fetches the published one. Salvage or delete the .stop-snap-broken-* directory',
      },
    };
    const named = body?.cause ? NAMED_CAUSES[body.cause] : undefined;
    const cause = named ? body!.cause! : (body?.cause === 'unpatched-ch' ? 'unpatched-ch' : 'prefault-timeout');
    const detail = typeof body?.detail === 'string' ? body.detail.slice(0, 500) : '';
    const ramMb   = Number.isFinite(Number(body?.ramMb))   ? Number(body?.ramMb)   : 0;
    const budgetS = Number.isFinite(Number(body?.budgetS)) ? Number(body?.budgetS) : 0;
    const waitedS = Number.isFinite(Number(body?.waitedS)) ? Number(body?.waitedS) : 0;
    // Scoped to THIS host's own sandbox, so one host cannot annotate another's.
    // A row that isn't this host's produces no event rather than a 403: the stop
    // has already happened and there is nothing the host could do differently.
    const rows = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE id = ${sbxId} AND host_id = ${hostId} AND deleted_at IS NULL
       LIMIT 1
    `);
    if (!(rows as any[]).length) return c.json({ ok: true, recorded: false });
    const { recordHostEvent } = await import('../hostEvents');
    if (named) {
      recordHostEvent({
        hostId, sandboxId: sbxId, kind: named.kind, severity: named.severity,
        message: detail ? `${named.message} (${detail})` : named.message,
        context: { cause, detail },
      });
      return c.json({ ok: true, recorded: true });
    }
    recordHostEvent({
      hostId, sandboxId: sbxId, kind: 'prefault_ram_discarded', severity: 'warn',
      message: cause === 'unpatched-ch'
        ? 'guest RAM discarded on stop — this host\'s cloud-hypervisor cannot confirm a UFFD prefault, so every resumed sandbox cold-boots on its next start (disk intact, process state lost)'
        : `guest RAM discarded on stop — the UFFD prefault was unconfirmed after ${waitedS}s of a ${budgetS}s budget for ${ramMb} MB of guest RAM; the disk is intact and the next start cold-boots, but process state is lost`,
      context: { cause, ramMb, budgetS, waitedS },
    });
    return c.json({ ok: true, recorded: true });
  })

  // A hot pause ended with the box stopped (hotPause.ts; host hot_pause.go): its
  // window ran out, or the host needed the memory, restarted its agent, or got
  // another command for it, and it ran the stop the pause would have been (or
  // its VM was gone and it left a disk-only stop). The mark is cleared, the stop's
  // memory_saved recorded, and the capacity the pause kept booked given back
  // while the row is still stopped under the pause's capture.
  .post('/:id/sandboxes/:sbxId/hot-pause-ended', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | { captureToken?: unknown; memorySaved?: unknown };
    const token = body?.captureToken;
    if (typeof token !== 'string' || !/^cmd_[A-Za-z0-9_]{1,80}$/.test(token)) {
      return c.json({ error: 'captureToken (the pause\'s sandbox.stop command id) is required' }, 400);
    }
    const saved = typeof body?.memorySaved === 'boolean' ? body.memorySaved : null;
    // Scoped to THIS host's own sandbox (endHotPause matches host_id too).
    const r = await endHotPause(hostId, sbxId, token, saved);
    if (r.ended) (await sandboxesModule()).invalidateSbx(sbxId);
    return c.json({ ok: true, ...r });
  })

  // The guest addresses claimed on this host by any resumable row, including
  // archived ones the host cannot see (claimedGuestIps.ts). The agent sends the
  // hash it holds; an unchanged set costs a few bytes. Read-only.
  .post('/:id/claimed-ips', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = (await c.req.json().catch(() => null)) as null | { have?: string };
    const set = await claimedGuestIps(hostId);
    if (body?.have && body.have === set.hash) {
      return c.json({ v: CLAIMED_IPS_VERSION, hash: set.hash, count: set.count, unchanged: true });
    }
    return c.json({ v: CLAIMED_IPS_VERSION, ...set });
  })

  // The caps of a create's guest, sent after its completion (host-agent
  // volBootCapsAfterComplete). The completion used to wait for this guest RPC,
  // on every create's critical path: prod 2026-11-05 node-5, guest ready to
  // finished_at p50 53 ms for creates against 1-2 ms for stops, which carry no
  // caps. Taken only for this host's own sandbox.create of this sandbox: the one
  // boot the CP takes as evidence of a template's guest (capsEvidenceTemplate).
  .post('/:id/sandboxes/:sbxId/guest-caps', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | { commandId?: unknown; guestCaps?: unknown };
    const caps = body?.guestCaps;
    if (!body || typeof body.commandId !== 'string' || !/^cmd_[A-Za-z0-9_]{1,80}$/.test(body.commandId)
      || !Array.isArray(caps) || caps.length > 64 || caps.some((x) => typeof x !== 'string' || x.length > 64)) {
      return c.json({ error: 'commandId and guestCaps (up to 64 strings) are required' }, 400);
    }
    const [cmd] = await db.select({ op: hostCommands.op }).from(hostCommands)
      .where(and(eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId), eq(hostCommands.sandboxId, sbxId))).limit(1);
    if (!cmd || cmd.op !== 'sandbox.create') {
      return c.json({ error: 'no create of this sandbox by this host', code: 'not_a_create' }, 404);
    }
    await recordSandboxGuestCaps(sbxId, caps);
    return c.json({ ok: true });
  })

  .post('/:id/sandboxes/:sbxId/snap-refs', async (c) => {
    const auth = c.get('auth');
    // 'host' too — this is a host-agent call; hostSelfGuard pins it to its own id.
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | {
      rootfsManifestKey?: string;
      rootfsSizeBytes?: number;
      memManifestKey?: string;
      memSizeBytes?: number;
      sidecarS3Key?: string;
      sidecarSizeBytes?: number;
      s3Bucket?: string;
      descriptorKey?: string;
      descriptorETag?: string;
      generation?: string;
      captureToken?: string;
      // cleared: the host took a DISK-ONLY stop (no memory image), so any
      // pointers from a prior full stop now reference STALE RAM. Null the
      // pointer columns so migration's S3 fast path can't restore pre-stop
      // memory. This clears DB columns ONLY — the S3 objects (manifests,
      // CAS chunks) are never deleted; chunks are content-addressed and
      // shared across sandboxes/templates/orgs.
      cleared?: boolean;
    };
    if (!body) return c.json({ error: 'invalid json' }, 400);
    if (body.captureToken && !/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/.test(body.captureToken)) {
      return c.json({ error: 'invalid snapshot capture token' }, 400);
    }
    if (!body.cleared) {
      const descriptorFields = [body.descriptorKey, body.descriptorETag, body.generation]
        .filter((value) => typeof value === 'string' && value.length > 0).length;
      if (descriptorFields !== 0 && descriptorFields !== 3) {
        return c.json({ error: 'descriptorKey, descriptorETag, and generation must be supplied together' }, 400);
      }
      if (descriptorFields === 3) {
        const generationPrefix = `/generations/${body.generation}/`;
        if (!/^\d{10,16}-[0-9a-f]{32}$/.test(body.generation!)
          || !body.captureToken || !/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/.test(body.captureToken)
          || !body.s3Bucket || body.s3Bucket.length > 255
          || body.descriptorETag!.length > 200
          || !body.rootfsManifestKey?.includes(generationPrefix)
          || !body.memManifestKey?.includes(generationPrefix)
          || !body.sidecarS3Key?.includes(generationPrefix)
          || !body.descriptorKey!.includes(generationPrefix)
          || !body.descriptorKey!.endsWith('/resume-v2.json')) {
          return c.json({ error: 'invalid immutable resume descriptor identity' }, 400);
        }
        for (const size of [body.rootfsSizeBytes, body.memSizeBytes, body.sidecarSizeBytes]) {
          if (!Number.isSafeInteger(size) || Number(size) <= 0) {
            return c.json({ error: 'immutable resume descriptor requires positive safe object sizes' }, 400);
          }
        }
        if (Number(body.rootfsSizeBytes) > 256 * 1024 ** 3
          || Number(body.memSizeBytes) > 64 * 1024 ** 3
          || Number(body.sidecarSizeBytes) > 16 * 1024 ** 2) {
          return c.json({ error: 'immutable resume descriptor object size exceeds platform limit' }, 400);
        }
      }
    }
    // Verify host ownership. Cross-host write would corrupt the pointer:
    // imagine host-A's bad heartbeat sneaking a snap-ref claim onto a
    // sandbox that's actively running on host-B. The sandbox's hostId
    // is authoritative for *where the sandbox is right now*; we accept
    // the write only if the reporting host matches.
    const [sbx] = await db.select({ hostId: sandboxes.hostId, state: sandboxes.state })
      .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    if (sbx.hostId !== hostId) {
      return c.json({ error: 'sandbox not on this host', hostId: sbx.hostId, state: sbx.state }, 409);
    }
    // Manifest-ownership gate (CATASTROPHIC if missing — FMEA G1, 2026-06-14).
    // A host key is trusted to report ITS sandboxes, but a compromised/buggy
    // host could point sandbox A's snap-refs at sandbox B's manifest → A's next
    // cross-host restore would fetch B's RAM+rootfs from S3 (cross-tenant
    // disclosure; SHA-verify can't catch it — the SHAs come from the supplied
    // manifest). The host-agent always writes a sandbox's manifests under its
    // OWN key path (…/vms/<sbxId>/{rootfs,memory}.manifest), so require every
    // supplied key to contain this sandbox's id.
    if (!body.cleared) {
      const owns = (k?: string) => !k || k.includes(`/${sbxId}/`);
      if (!owns(body.rootfsManifestKey) || !owns(body.memManifestKey) || !owns(body.sidecarS3Key) || !owns(body.descriptorKey)) {
        console.warn(`[snap-refs] REJECT cross-sandbox manifest: host ${hostId} sbx ${sbxId} rootfs=${body.rootfsManifestKey} mem=${body.memManifestKey}`);
        return c.json({ error: 'snap-ref manifest key does not belong to this sandbox' }, 403);
      }
    }
    if (body.cleared) {
      // Pointer invalidation, not an upload: bump snap_version so any
      // sandbox_replicas rows registered against the stale version fall
      // out of the /resume scheduler's join, skip the H2H warm dispatch
      // (there is nothing to warm), and leave snap_refs_uploaded_at NULL
      // so the migration freshness guard also rejects the refs.
      const clearWhere = body.captureToken
        ? sql`id = ${sbxId} AND host_id = ${hostId} AND snap_capture_token = ${body.captureToken}`
        : sql`id = ${sbxId} AND host_id = ${hostId}`;
      const cleared = await db.execute(sql`
        UPDATE ${sandboxes}
           SET snap_refs_bucket      = NULL,
               snap_refs_rootfs_key  = NULL,
               snap_refs_rootfs_size = NULL,
               snap_refs_mem_key     = NULL,
               snap_refs_mem_size    = NULL,
               snap_refs_sidecar_key = NULL,
		       snap_refs_sidecar_size = NULL,
               snap_refs_descriptor_key = NULL,
               snap_refs_descriptor_etag = NULL,
               snap_refs_generation = NULL,
               snap_refs_uploaded_at = NULL,
               snap_refs_capture_token = CASE WHEN snap_refs_capture_token LIKE 'ran:%'
                                              THEN snap_refs_capture_token END,
               snap_version          = snap_version + 1
		 WHERE ${clearWhere}
		 RETURNING id
      `);
      if (!(cleared as any[]).length) {
        return c.json({ error: 'stale snapshot capture token' }, 409);
      }
      return c.json({ ok: true, cleared: true });
    }
    // Snap upload completed → bump snap_version atomically. Any prior
    // sandbox_replicas rows for THIS sandbox at the prior snap_version remain
    // but are filtered out by the /resume scheduler's current-version join.
    // We intentionally do not delete their files here: replica selection and
    // heartbeat reaping can race, and safe reclamation needs its own fenced
    // lifecycle PR. This is why replica creation defaults to disabled below.
    const publishWhere = body.captureToken
      ? sql`id = ${sbxId} AND host_id = ${hostId} AND snap_capture_token = ${body.captureToken}`
      : sql`id = ${sbxId} AND host_id = ${hostId}`;
    const [updated] = await db.execute(sql`
      UPDATE ${sandboxes}
         SET snap_refs_bucket       = ${body.s3Bucket ?? null},
             snap_refs_rootfs_key   = ${body.rootfsManifestKey ?? null},
             snap_refs_rootfs_size  = ${body.rootfsSizeBytes ?? null},
             snap_refs_mem_key      = ${body.memManifestKey ?? null},
             snap_refs_mem_size     = ${body.memSizeBytes ?? null},
             snap_refs_sidecar_key  = ${body.sidecarS3Key ?? null},
		     snap_refs_sidecar_size = ${body.sidecarSizeBytes ?? null},
             snap_refs_descriptor_key = ${body.descriptorKey ?? null},
             snap_refs_descriptor_etag = ${body.descriptorETag ?? null},
             snap_refs_generation = ${body.generation ?? null},
             snap_refs_uploaded_at  = NOW(),
             -- The stop epoch these refs describe (the WHERE already requires it
             -- to be the current one). Not re-bound once the guest has run since
             -- that stop: the rootfs moved on, so the time fence must decide.
             snap_refs_capture_token = CASE
               WHEN ${body.captureToken ?? null}::text IS NULL THEN NULL
               WHEN snap_refs_capture_token = 'ran:' || ${body.captureToken ?? null}::text THEN snap_refs_capture_token
               ELSE ${body.captureToken ?? null}::text END,
             snap_version           = snap_version + 1
	   WHERE ${publishWhere}
       RETURNING snap_version, host_id, snap_refs_bucket, snap_refs_rootfs_key, snap_refs_mem_key
    `) as any[];
    if (!updated) return c.json({ error: 'stale snapshot capture token' }, 409);
    const snapVersion = Number(updated.snap_version);

    // Phase 2 H2H dispatch: optionally pre-materialize a full stop-snapshot
    // replica on explicitly configured healthy family peers. This is rootfs +
    // memory + sidecar under the peer's vms/ tree, NOT only CAS chunks. It is
    // disabled by default because accumulated full replicas do not yet have a
    // lifecycle-safe byte ledger or automatic eviction. A future /resume can
    // avoid both the S3 fetch and the local assembly tail when operators opt in.
    // Best-effort: a failed enqueue here
    // doesn't fail the snap-refs write — the source-host /resume path
    // still works regardless of replicas. Fire-and-forget on the
    // request thread to keep the host-agent's post snappy.
    (async () => {
      try {
        // Source host family — peers in the same family are the ones
        // whose CPUID can satisfy CH /restore on this snap. Anything
        // else is wasted bytes.
        const [src] = await db.select({ family: hostsTable.family, region: hostsTable.region, pool: hostsTable.pool })
          .from(hostsTable).where(eq(hostsTable.id, hostId)).limit(1);
        if (!src || !src.family) return;
        const fanout = Math.max(0, Math.floor(cfgNumber(K.PEER_REPLICA_FANOUT)));
        if (fanout === 0) {
          console.log(
            `[snap-refs] ${sbxId} v${snapVersion}: peer full replicas disabled`
            + ` fanout=0 region=${src.region} family=${src.family}`,
          );
          return;
        }
        // And only peers that boot the template's guest kernel: a replica on any
        // other host can never be resumed there (guestKernel.ts).
        const { templates } = await import('../db/schema');
        const [tk] = await db.select({ guestKernel: templates.guestKernel })
          .from(sandboxes).innerJoin(templates, eq(templates.id, sandboxes.templateId))
          .where(eq(sandboxes.id, sbxId)).limit(1);
        const peers = (await db.select({
          id: hostsTable.id,
          region: hostsTable.region,
          lastHeartbeat: hostsTable.lastHeartbeat,
          metadata: hostsTable.metadata,
          guestKernel: hostsTable.guestKernel,
        })
          .from(hostsTable)
          .where(and(
            eq(hostsTable.family, src.family),
            eq(hostsTable.region, src.region),
            // Same host pool as the source (src/hostPools.ts): a replica is a
            // future resume target, and a general box must never be warmed
            // onto — and so resumed onto — a dedicated host.
            eq(hostsTable.pool, src.pool),
            ne(hostsTable.id, hostId),
            eq(hostsTable.state, 'ready'),
          ))).filter((p) => guestKernelCompatible(tk?.guestKernel, p.guestKernel));
        if (peers.length === 0) return; // single-host family; nothing to warm
        let expectedReplicaBytes = 0;
        for (const raw of [body.rootfsSizeBytes, body.memSizeBytes, body.sidecarSizeBytes]) {
          const n = Number(raw);
          if (Number.isSafeInteger(n) && n >= 0) expectedReplicaBytes += n;
        }
        const decision = selectPeerReplicaTargets({
          sandboxId: sbxId,
          snapVersion,
          sourceRegion: src.region,
          expectedBytes: expectedReplicaBytes,
          fanout,
          candidates: peers as PeerReplicaCandidate[],
        });
        const targets = decision.targets;
        for (const peer of targets) {
          await enqueueHostCommand({
            hostId: peer.id, sandboxId: sbxId, op: 'sandbox.warm_chunks',
            payload: {
              sandboxId:   sbxId,
              snapVersion,
              // Full SnapRefs payload so the peer can call downloadVMDirFromS3
              // and end up with rootfs.ext4 + memory-ranges + sidecar on disk
              // ready for an instant /resume. Sending only chunk manifests
              // gives us a warm CAS cache but leaves the disk-write tail on
              // /resume's critical path (165 s for kortix-8 GB).
              refs: {
                rootfsManifestKey: body.rootfsManifestKey ?? '',
                rootfsSizeBytes:   body.rootfsSizeBytes   ?? 0,
                memManifestKey:    body.memManifestKey    ?? '',
                memSizeBytes:      body.memSizeBytes      ?? 0,
                sidecarS3Key:      body.sidecarS3Key      ?? '',
                sidecarSizeBytes:  body.sidecarSizeBytes  ?? 0,
                s3Bucket:          body.s3Bucket          ?? '',
                descriptorKey:     body.descriptorKey     ?? '',
                descriptorETag:    body.descriptorETag    ?? '',
                generation:        body.generation        ?? '',
                // The stop epoch this generation was published under. The
                // peer stamps it into its local incarnation marker, so a later
                // /resume carrying the same token recognizes the replica
                // instead of re-materializing it. Older agents ignore it.
                captureToken:      body.captureToken      ?? '',
              },
            },
          });
        }
        console.log(
          `[snap-refs] ${sbxId} v${snapVersion}: full_replica_bytes=${decision.expectedBytes}`
          + ` candidates=${peers.length} eligible=${decision.eligibleCount}`
          + ` selected=${targets.length} fanout=${fanout} region=${src.region}`
          + ` family=${src.family} rejected=${JSON.stringify(decision.rejected)}`,
        );
      } catch (e: any) {
        console.warn(`[snap-refs] ${sbxId}: warm dispatch failed (best-effort): ${e?.message ?? e}`);
      }
    })();

    return c.json({ ok: true, snapVersion });
  })

  // Host-agent reports that it has fully materialized a sandbox's rootfs,
  // memory and sidecar on local disk. UPSERT into sandbox_replicas keyed by
  // (sandboxId, hostId). Despite the historical warm_chunks command name,
  // this row represents a full stop-snapshot replica, not only CAS chunks.
  // Idempotent: repeated arrivals just bump warmed_at; an older
  // snap_version arrival is ignored (peer finished warming v3 after
  // the sandbox already moved to v4 — that peer is no longer a
  // fast-resume candidate). The /resume scheduler reads this table
  // with `WHERE snap_version = sandboxes.snap_version` so the version
  // check is enforced at read time too — defence in depth.
  .post('/:id/sandboxes/:sbxId/replica-arrived', async (c) => {
    const auth = c.get('auth');
    // 'host' too — this is a host-agent call; hostSelfGuard pins it to its own id.
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | { snapVersion?: number };
    if (!body || typeof body.snapVersion !== 'number' || !Number.isSafeInteger(body.snapVersion)) {
      return c.json({ error: 'snapVersion required' }, 400);
    }
    // A replica row makes this host the WINNING /resume target for the
    // sandbox (the replica picker in sandboxes.ts takes it outright), so only
    // a host the CP actually asked to warm this sandbox at this snap_version
    // may record one: its own sandbox.warm_chunks command (the agent posts
    // this while that command is still in flight). Without it any host key —
    // one compromised host — could name any sandbox in the region (ids are
    // in the GC manifest listing) and have its next resume, RAM, disk and
    // sealed secrets sent to itself. Admin keeps the operator's override.
    if (auth.role !== 'admin') {
      const [dispatched] = await db.execute(sql`
        SELECT 1 FROM host_commands
         WHERE sandbox_id = ${sbxId} AND host_id = ${hostId}
           AND op = 'sandbox.warm_chunks'
           AND payload->>'snapVersion' = ${String(body.snapVersion)}
         LIMIT 1`) as any[];
      if (!dispatched) {
        return c.json({ error: 'no warm of this sandbox at this snap_version was sent to this host', code: 'not_dispatched' }, 409);
      }
    }
    // Don't accept arrivals for versions older than the current sandbox
    // version — that peer warmed a stale snap (sandbox /stopped again
    // before the warm finished) and isn't a fast-resume candidate. The
    // current version is not echoed back: the agent ignores the reply.
    const [sbx] = await db.select({ snapVersion: sandboxes.snapVersion })
      .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    if (body.snapVersion < Number(sbx.snapVersion)) {
      return c.json({ ok: true, ignored: 'stale snap_version' });
    }
    await db.execute(sql`
      INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version, warmed_at)
      VALUES (${sbxId}, ${hostId}, ${body.snapVersion}, NOW())
      ON CONFLICT (sandbox_id, host_id)
        DO UPDATE SET snap_version = EXCLUDED.snap_version,
                      warmed_at    = NOW()
    `);
    return c.json({ ok: true });
  })

  // ── Org secrets: sealing-key advertisement (design v2 §2) ─────────────
  //
  // The host publishes the X25519 public key every sealed credential bundle
  // will be encrypted to. Authorized by a signature over a length-prefixed
  // tuple made with the host's EXISTING vsock TLS key, verified against the
  // anchors already pinned in the CP's trust bundle whose SAN IPs identify
  // this host. No new credential is introduced by this endpoint.
  //
  // Anti-replay is the whole design (orgSecrets/sealing.ts): `seq` must
  // strictly increase and `notBefore` must sit within ±5 min. Without both, a
  // captured {pub, sig} is a forever-valid authorization AND a lever to hold
  // the host at 423 indefinitely by alternating two valid advertisements.
  //
  // MUST be listed in hostConfinement.ts ALLOWED or the global middleware
  // 403s it and the entire feature is silently dead.
  .post('/:id/sealing-key', async (c) => {
    const auth = c.get('auth');
    // HOST ONLY, not admin. A leaked ADMIN_TOKEN must not be able to name the
    // key credentials get encrypted to; hostSelfGuard would refuse it anyway
    // (admin tokens carry no hostId), but the role check says so explicitly.
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;

    // Signature verification is CPU work an authenticated-but-compromised host
    // could spin. Bounded before we parse anything.
    if (!rateAllow(`sealing-advert:${hostId}`, envFloat('PT_SEALING_ADVERT_RATE_PER_S', 0.2), envInt('PT_SEALING_ADVERT_BURST', 5))) {
      // Braked. An in-memory bucket refusal answered in a Map lookup lets a
      // runaway agent set its own retry rate against the control plane, which is
      // the amplifier sheddingBrake.ts exists to remove. A delay on a refusal a
      // host agent is ALREADY going to retry costs the fleet nothing: the work
      // this guards has not started.
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }

    const body = SealingKeyBody.parse(await c.req.json());

    let pub: Buffer;
    try { pub = decodeSealingPubkey(body.pub); }
    catch (e: any) { return c.json({ error: e?.message ?? 'invalid sealing pubkey' }, 400); }
    if (!advertTimeAcceptable(body.notBefore)) {
      return c.json({ error: 'notBefore is outside the accepted ±5 min window' }, 400);
    }
    // A CEILING on seq, refused BEFORE the row is read or the counter is
    // advanced. sealing_seq is a strictly-increasing ratchet with no upper stop,
    // so one accepted advertisement at Number.MAX_SAFE_INTEGER permanently locks
    // the host out: the real agent derives seq from time.Now().UnixMilli()
    // (~1.78e12), every subsequent advert 409s forever, the host can never
    // rotate its sealing key or re-advertise after a restart, and the only exit
    // is a hand-written UPDATE. The signature check is untouched by this and so
    // is the strict `>` comparison — this refuses only values no honest host can
    // produce. Placed before the DB read so the absurd case costs nothing.
    if (!advertSeqPlausible(body.seq)) {
      return c.json({
        error: `seq is implausibly far in the future (more than ${ADVERT_MAX_SEQ_AHEAD_MS / 86_400_000} days ahead) — it must be a unix-millis counter`,
      }, 400);
    }
    const sig = Buffer.from(body.sig, 'base64');
    if (sig.length === 0 || sig.toString('base64') !== body.sig) {
      return c.json({ error: 'sig must be canonical standard base64' }, 400);
    }

    const [host] = await db.select({
      publicIp: hosts.publicIp, internalIp: hosts.internalIp,
      sealingPubkey: hosts.sealingPubkey, sealingSeq: hosts.sealingSeq,
      sealingTrustedAt: hosts.sealingTrustedAt,
    }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host) return c.json({ error: 'unknown host id' }, 404);

    // STRICTLY increasing. Equal is a replay, not an idempotent retry: the
    // signed tuple is identical, so accepting equality re-opens the exact
    // window seq exists to close. A host that needs to re-advertise increments.
    if (!advertSeqAcceptable(body.seq, Number(host.sealingSeq ?? 0))) {
      return c.json({ error: 'seq must strictly exceed the stored sealing_seq' }, 409);
    }

    const caPath = vsockCaPath();
    if (!caPath) return c.json({ error: 'CP has no PT_VSOCK_PROXY_CA configured' }, 503);
    const fsp = await import('node:fs/promises');
    const bundlePem = await fsp.readFile(caPath, 'utf8').catch(() => '');
    const anchors = anchorsForHost(
      bundlePem,
      [host.publicIp, host.internalIp, '127.0.0.1'].filter(Boolean) as string[],
      [host.publicIp, host.internalIp].filter(Boolean) as string[],
    );
    if (anchors.length === 0) {
      return c.json({ error: 'no pinned vsock trust anchor identifies this host — publish the host cert via /vsock-cert first' }, 409);
    }
    const tuple = sealingAdvertTuple({ hostId, pub, seq: body.seq, notBefore: body.notBefore });
    if (!verifyAdvertSignature(tuple, sig, anchors)) {
      console.warn(`[sealing] host ${hostId} advertisement signature did not verify against ${anchors.length} anchor(s) — 403`);
      return c.json({ error: 'sealing advertisement signature did not verify' }, 403);
    }

    const kid = sealingKidFor(pub);
    const pubB64 = pub.toString('base64');

    // One conditional UPDATE carries both the anti-replay fence and the
    // quarantine. The seq guard is re-evaluated inside the statement so two
    // concurrent advertisements cannot both win, and both sealing_trusted_at and
    // sealing_soak_until are decided by the DB's own comparison of the stored
    // pubkey — never by the value we read a moment ago — so the quarantine
    // cannot be raced away.
    //
    // ── The soak is set ONLY by a ROTATION ────────────────────────────────
    // `sealing_pubkey IS NOT NULL AND IS DISTINCT FROM <new>` is exactly the
    // condition `rotated` reports below, evaluated against the locked row. A
    // host's FIRST key leaves sealing_soak_until NULL and can serve credentials
    // immediately: the window exists to give a human time to react to a key
    // CHANGE (deliberate rotation, or the first symptom of a stolen vsock TLS
    // key), and on a first key there is no prior key to protect and no alert to
    // beat — only a freshly installed host that cannot serve a credential for 15
    // minutes. Re-advertising the SAME key (an agent restart, higher seq) keeps
    // whatever soak is already running rather than clearing it, so a restart is
    // not a way out of a quarantine.
    //
    // Note what this does NOT do: it does not backdate sealing_trusted_at to
    // simulate "no soak". That column answers "since when is this the key we
    // seal to" and must stay true; the soak is a separate fact and is stored as
    // one. make_interval(secs => …) rather than `$n * interval '1 ms'` so the
    // parameter has an unambiguous type.
    const updated = await db.execute(sql`
      WITH prev AS (
        SELECT id, sealing_pubkey AS old_pub FROM hosts WHERE id = ${hostId} FOR UPDATE
      )
      UPDATE hosts
         SET sealing_pubkey = ${pubB64},
             sealing_kid    = ${kid},
             sealing_state  = 'trusted',
             sealing_seq    = ${body.seq},
             sealing_trusted_at = CASE
               WHEN hosts.sealing_pubkey IS DISTINCT FROM ${pubB64} OR hosts.sealing_trusted_at IS NULL
               THEN NOW() ELSE hosts.sealing_trusted_at END,
             sealing_soak_until = CASE
               WHEN hosts.sealing_pubkey IS NOT NULL AND hosts.sealing_pubkey IS DISTINCT FROM ${pubB64}
               THEN NOW() + make_interval(secs => ${SEALING_SOAK_MS / 1000})
               ELSE hosts.sealing_soak_until END
        FROM prev
       WHERE hosts.id = prev.id AND hosts.sealing_seq < ${body.seq}
      RETURNING hosts.sealing_trusted_at AS trusted_at,
                hosts.sealing_soak_until AS soak_until,
                prev.old_pub AS old_pub`);
    const rows = updated as unknown as Array<{ trusted_at: string; soak_until: string | null; old_pub: string | null }>;
    if (!rows.length) {
      return c.json({ error: 'seq must strictly exceed the stored sealing_seq' }, 409);
    }
    const trustedAt = new Date(rows[0].trusted_at);
    const soakUntil = rows[0].soak_until ? new Date(rows[0].soak_until) : null;
    // Read the PRE-UPDATE pubkey out of the same statement rather than trusting
    // the SELECT above: the row is locked for the duration, so this is the
    // actual value the CASE compared against and the alert can never disagree
    // with the quarantine it is reporting.
    const rotated = rows[0].old_pub !== null && rows[0].old_pub !== pubB64;
    const usableAt = sealingUsableAt(trustedAt, soakUntil);

    if (rotated) {
      // An error-severity event, not a warning. For an already-trusted host
      // this means the key credentials are encrypted to just changed, which is
      // either a deliberate rotation someone should be able to point at, or the
      // first observable symptom of a stolen vsock TLS key. The soak exists to
      // give this alert time to be read.
      recordHostEvent({
        hostId, kind: 'sealing_key_rotated', severity: 'error',
        message: `host ${hostId} advertised a NEW sealing pubkey — credentials quarantined for the trust soak`,
        context: { kid, seq: body.seq, quarantined_until: usableAt.toISOString() },
      });
    }
    // sync: a credential-delivery trust change must not sit in the lossy buffer.
    await audit(c, rotated ? 'host.sealing_key.rotated' : 'host.sealing_key.set', {
      resourceType: 'host', resourceId: hostId, sync: true,
      metadata: { kid, seq: body.seq, rotation: rotated, soak_until: soakUntil?.toISOString() ?? null },
    });

    return c.json({
      hostId, kid, seq: body.seq, state: 'trusted',
      trustedAt: trustedAt.toISOString(),
      // When leases will start succeeding. Lets the agent back off instead of
      // hot-looping the lease endpoint through a soak — and, on a first key,
      // tells it there is nothing to wait for.
      usableAt: usableAt.toISOString(),
      // The soak itself, so an operator reading this response can tell "no
      // quarantine" (null) from "quarantined until T" without re-deriving it
      // from two timestamps and a constant.
      soakUntil: soakUntil?.toISOString() ?? null,
    });
  })

  // ── Org secrets: sealed credential lease (design v2 §2) ───────────────
  //
  // PER-ITEM RESULTS. There is no 403 for a non-entitled sandbox id: a batch is
  // up to 64 ids, and failing the batch would strip credentials from every
  // innocent sandbox in it the moment one migrates away. Every non-entitled
  // case answers the SAME reason string — a per-case reason is a fleet-wide
  // existence and placement oracle for a machine credential that lives on
  // hardware running untrusted guests.
  //
  // The decision itself is pure and lives in orgSecrets/lease.ts; this handler
  // is the queries, the sealing, and the audit.
  //
  // MUST be listed in hostConfinement.ts ALLOWED (see above).
  .post('/:id/secrets/lease', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;

    // DELIBERATE ORDERING NOTE: design v2 lists the rate limit near the END of
    // the chain. It is applied HERE instead — after the caller is authenticated
    // and pinned to its own host id, before any DB work. A limiter placed after
    // the per-sandbox queries and the X25519 work bounds nothing, since the cost
    // it is meant to bound has already been paid. No authz check is skipped or
    // reordered by this: everything below still runs before a single byte is
    // sealed.
    if (!rateAllow(`secrets-lease:${hostId}`, envFloat('PT_SECRET_LEASE_RATE_PER_S', 2), envInt('PT_SECRET_LEASE_BURST', 10))) {
      // Braked. An in-memory bucket refusal answered in a Map lookup lets a
      // runaway agent set its own retry rate against the control plane, which is
      // the amplifier sheddingBrake.ts exists to remove. A delay on a refusal a
      // host agent is ALREADY going to retry costs the fleet nothing: the work
      // this guards has not started.
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }

    const body = LeaseBody.parse(await c.req.json());
    // No keyring ⇒ nothing can be opened. Fail closed and loudly rather than
    // returning a response full of silently-dropped bindings.
    if (!keyringConfigured()) {
      return c.json({ error: 'CP has no org-secret keyring configured (PT_SECRETS_ACTIVE_KID)' }, 503);
    }

    const now = new Date();
    const [host] = await db.select({
      id: hosts.id, state: hosts.state, lastHeartbeat: hosts.lastHeartbeat,
      sealingState: hosts.sealingState, sealingPubkey: hosts.sealingPubkey,
      sealingKid: hosts.sealingKid, sealingTrustedAt: hosts.sealingTrustedAt,
      sealingSoakUntil: hosts.sealingSoakUntil,
      // hostLeaseGate refuses to seal anything to a host that does not
      // advertise the delivery datapath. Selected here rather than defaulted in
      // the gate so a forgotten column is a type error, not a silently open
      // gate.
      secretPolicyV: hosts.secretPolicyV,
    }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
    const denial = hostLeaseGate(host, now);
    if (denial) {
      return c.json({ error: denial.error, ...(denial.code ? { code: denial.code } : {}) }, denial.status);
    }

    // ── RE-VALIDATE THE RECIPIENT KEY ON READ ────────────────────────────
    //
    // This was `Buffer.from(host.sealingPubkey, 'base64')` with no checking at
    // all, on the theory that the column is written exclusively by the
    // validating advertisement path above. That theory is exactly the one
    // orgSecrets/crypto.ts refuses to hold about the rows next to it: its whole
    // AAD design exists because the threat model is "an attacker with WRITE
    // access to Postgres and no key". A validating WRITE path says nothing
    // about what an UPDATE did afterwards, and this column is the single value
    // that decides who can read every credential this host is about to be sent.
    //
    // One statement was the whole attack:
    //   UPDATE hosts SET sealing_pubkey='<attacker pub>', sealing_state='trusted',
    //                    sealing_soak_until=NULL, sealing_seq=<n> WHERE id=…;
    // and the CP would seal every credential on that host to a key the attacker
    // holds — a guaranteed outage (the agent refuses a bundle addressed to a
    // key it does not have, so every armed sandbox fails closed) plus full
    // credential disclosure to anyone who also observes one lease response.
    //
    // Re-running decodeSealingPubkey costs one base64 round-trip, one list
    // comparison and one throwaway scalarmult per lease, and it re-imposes the
    // three properties the write path checked: canonical encoding, not a known
    // small-order point, and a live X25519 derive that does not degenerate.
    //
    // The kid cross-check is the second half. sealing_kid is sha256(pub) and is
    // written in the same statement, so a disagreement means the row is
    // internally inconsistent — a partially applied UPDATE, or a restore that
    // put two columns back from different points in time. It does not stop a
    // careful attacker (who would rewrite both), and it is not claimed to: it
    // catches the incoherent-row case cheaply, and the CP would otherwise
    // answer `kid` from one column while sealing to the other, which the agent
    // reads as "addressed to a different sealing key" for reasons no one could
    // reconstruct from the response.
    //
    // 503, not 423: this is not a state the host can wait out. It is a CP-side
    // data-integrity failure, and it is escalated as one.
    let hostPub: Buffer;
    try {
      hostPub = decodeSealingPubkey(host!.sealingPubkey!);
      const kid = sealingKidFor(hostPub);
      if (host!.sealingKid && host!.sealingKid !== kid) {
        throw new Error(`stored sealing_kid does not match sha256(sealing_pubkey) (row says ${host!.sealingKid}, key hashes to ${kid})`);
      }
    } catch (e: any) {
      const msg = `host ${hostId} has an unusable stored sealing pubkey — refusing to seal credentials to it: ${e?.message ?? e}`;
      console.error(`[secrets] ${msg}`);
      // Fingerprinted per host so this is one issue per affected host rather
      // than one per 15s poll.
      captureMessage('org-secret lease: stored host sealing pubkey failed re-validation', 'error', {
        alertKey: `secrets.sealing_pubkey_invalid:${hostId}`, hostId, detail: String(e?.message ?? e),
      });
      recordHostEvent({
        hostId, kind: 'sealing_key_rotated', severity: 'error',
        message: msg,
        // dedupe so a 15s poll does not write 5760 rows a day per host.
        context: { reason: 'stored_pubkey_failed_revalidation' }, dedupeWithinMinutes: 60,
      });
      return c.json({ error: 'host sealing key failed validation' }, 503);
    }

    const ids = Array.from(new Set(body.sandboxIds));

    // Scoped to this host in SQL as well as in sandboxEntitled. The in-code
    // check is what the unit tests exercise and what stays correct if this
    // query is ever widened; the SQL predicate means a foreign sandbox's row
    // never enters CP memory in the first place.
    const sbxRows = ids.length ? await db.select({
      id: sandboxes.id, hostId: sandboxes.hostId, orgId: sandboxes.orgId,
      state: sandboxes.state, deletedAt: sandboxes.deletedAt, secretsEpoch: sandboxes.secretsEpoch,
      secretsLeasedEpoch: sandboxes.secretsLeasedEpoch,
    }).from(sandboxes).where(and(eq(sandboxes.hostId, hostId), inArray(sandboxes.id, ids))) : [];
    // Read alongside the row rather than folded into LeaseSandboxRow: planLease
    // must not see it. The high-water mark is a REPORT of what the datapath
    // holds, and letting the planner read it would turn an observation into an
    // input to the decision it is observing.
    const leasedEpochBefore = new Map<string, number>(
      sbxRows.map((r) => [r.id, Number(r.secretsLeasedEpoch ?? 0)]),
    );
    const sbxMap = new Map<string, LeaseSandboxRow>(sbxRows.map((r) => [r.id, {
      id: r.id, hostId: r.hostId, orgId: r.orgId, state: r.state,
      deletedAt: r.deletedAt, secretsEpoch: Number(r.secretsEpoch ?? 0),
    }]));

    // Org suspension is a per-ITEM denial, not a request-level one: a host can
    // legitimately hold sandboxes from many orgs and one frozen tenant must not
    // cost the others their credentials. A soft-deleted (tombstoned) org is
    // refused the same way: its sandboxes may still be running until the
    // reconciler stops them (reapTombstonedOrgs), and they must not keep
    // receiving plaintext in the meantime. Read from the DB, never the
    // fail-open request caches: this is the fail-closed side.
    const orgIds = Array.from(new Set(sbxRows.map((r) => r.orgId)));
    const suspended = new Set<string>(
      orgIds.length
        ? [
            ...(await db.select({ orgId: orgSuspensions.orgId }).from(orgSuspensions)
              .where(and(inArray(orgSuspensions.orgId, orgIds), gt(orgSuspensions.expiresAt, now)))).map((r) => r.orgId),
            ...(await db.select({ orgId: orgTombstones.orgId }).from(orgTombstones)
              .where(inArray(orgTombstones.orgId, orgIds))).map((r) => r.orgId),
          ]
        : [],
    );

    const liveIds = Array.from(sbxMap.keys());
    const bindingRows = liveIds.length ? await db.select({
      id: sandboxSecretBindings.id, sandboxId: sandboxSecretBindings.sandboxId,
      orgId: sandboxSecretBindings.orgId, secretId: sandboxSecretBindings.secretId,
      envName: sandboxSecretBindings.envName, placeholder: sandboxSecretBindings.placeholder,
      revokedAt: sandboxSecretBindings.revokedAt,
      fallbackFor: sandboxSecretBindings.fallbackFor, fallbackRank: sandboxSecretBindings.fallbackRank,
    }).from(sandboxSecretBindings)
      .where(and(inArray(sandboxSecretBindings.sandboxId, liveIds), isNull(sandboxSecretBindings.revokedAt))) : [];
    const bindingMap = new Map<string, LeaseBindingRow[]>();
    for (const b of bindingRows) {
      const list = bindingMap.get(b.sandboxId) ?? [];
      list.push(b);
      bindingMap.set(b.sandboxId, list);
    }

    const secretIds = Array.from(new Set(bindingRows.map((b) => b.secretId)));
    const secretRows = secretIds.length ? await db.select({
      id: orgSecrets.id, orgId: orgSecrets.orgId, currentGen: orgSecrets.currentGen,
      allow: orgSecrets.allow, headers: orgSecrets.headers, onEcho: orgSecrets.onEcho,
      mode: orgSecrets.mode,
      deletedAt: orgSecrets.deletedAt, valueEnc: orgSecretVersions.valueEnc,
    }).from(orgSecrets)
      .innerJoin(orgSecretVersions, and(
        eq(orgSecretVersions.secretId, orgSecrets.id),
        eq(orgSecretVersions.gen, orgSecrets.currentGen),
        // `retired_at IS NULL` is not decoration, and its absence made the
        // column write-only — nothing in the repo read it.
        //
        // The AAD's `gen` field closes a ciphertext SPLICE: an old gen's bytes
        // pasted into the current gen's row will not authenticate. It does NOT
        // close a POINTER rollback. `UPDATE org_secrets SET current_gen = 3`
        // makes this join select the gen-3 row, and the CP then builds its ctx
        // with gen:3 from that same column — so the tag verifies perfectly and a
        // rotated-out, presumed-compromised credential is re-leased to every
        // sandbox bound to the secret. One UPDATE, no key, no forgery.
        //
        // Rotation stamps retired_at on the superseded version in the same
        // transaction that advances current_gen, so requiring it to be NULL
        // makes the two facts have to agree. A pointer rolled back to a retired
        // gen now selects nothing, the binding is dropped, and the drop is
        // reported loudly below — the fail-CLOSED direction. It also covers the
        // half-applied rotation (retire committed, pointer not advanced), where
        // serving the retired value would be equally wrong.
        isNull(orgSecretVersions.retiredAt),
      ))
      .where(inArray(orgSecrets.id, secretIds)) : [];
    const secretMap = new Map<string, LeaseSecretRow>();
    const envelopes = new Map<string, (typeof secretRows)[number]['valueEnc']>();
    for (const s of secretRows) {
      secretMap.set(s.id, {
        id: s.id, orgId: s.orgId, currentGen: s.currentGen,
        allow: s.allow ?? [], headers: s.headers ?? [], onEcho: s.onEcho, mode: s.mode, deletedAt: s.deletedAt,
      });
      envelopes.set(s.id, s.valueEnc);
    }

    const items = planLease({
      hostId, sandboxIds: ids, have: body.have ?? {},
      sandboxes: sbxMap, bindings: bindingMap, secrets: secretMap, suspendedOrgs: suspended,
      open: (secret) => {
        const env = envelopes.get(secret.id);
        // No live version row for the CURRENT gen. Either the pointer names a
        // gen that does not exist, or the row it names is retired (see the
        // join). Both are the rotation being half-applied or rolled back, and
        // both drop the binding — which is an outage for that sandbox, so it is
        // reported at the same volume as a decrypt failure.
        if (!env) {
          reportDroppedBinding(hostId, secret.id, secret.currentGen, null,
            'no live org_secret_versions row for current_gen (missing or retired)');
          return null;
        }
        try {
          return openSecret(env, {
            purpose: 'org_secret.value', orgId: secret.orgId, secretId: secret.id,
            gen: secret.currentGen, allow: secret.allow, headers: secret.headers, onEcho: secret.onEcho,
            mode: secret.mode,
          });
        } catch (e: any) {
          // NEVER log the value or the placeholder. The message from
          // openSecret is deliberately uniform and carries neither. The KID is
          // named because it is the one fact that separates the two causes an
          // operator has to act on differently: a kid the ring no longer holds
          // is a botched key rotation (put the key back), while a kid that IS
          // loaded and still fails the tag is a tampered or corrupted row.
          reportDroppedBinding(hostId, secret.id, secret.currentGen, (env as { kid?: string })?.kid ?? null,
            String(e?.message ?? e));
          return null;
        }
      },
    });

    const ttlSeconds = Math.max(30, Math.min(3600, envInt('PT_SECRET_LEASE_TTL_S', 300)));
    const notAfter = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    // FRESH EPHEMERAL PER BUNDLE — sealLeaseItems mints one inside the loop on
    // every item. It is a shared function, not four inline lines, so the
    // distinct-epk test covers the code that actually runs in production.
    const out = sealLeaseItems(items, { hostId, notAfter, ttlSeconds }, hostPub);

    // How stale a stamp may get before the next lease refreshes it. Well under
    // the dashboard's "recently vs months ago" resolution, and far above the
    // ~15s lease cadence, so the write is rare.
    const LAST_USED_STAMP_INTERVAL_MS = 5 * 60_000;
    // `last_used_at` is stamped HERE, on the one path that actually hands a
    // credential to a host, because that is the only moment the column's stated
    // meaning is true. It was declared, projected by publicSecret, documented in
    // the OpenAPI spec and rendered in the dashboard under a tooltip promising
    // "stamped when a host leases the credential" — and written by nothing, so
    // it read as a permanent dash no matter how heavily a secret was used. The
    // column is what an operator sorts by to find a credential nobody spends any
    // more and retire it, so a dead one quietly removes the rotation signal.
    //
    // THROTTLED, and it has to be: a host re-leases every sandbox roughly every
    // 15s, so an unconditional write would be a per-secret UPDATE storm on the
    // hot path for a field whose whole purpose is answering "recently, or not in
    // months". The predicate keeps it to at most one write per secret per
    // window, decided by the database rather than by a read-then-write here, so
    // concurrent hosts leasing the same secret cannot both fire. Failure is
    // swallowed: this is a UX hint, and losing it must never cost a host the
    // credentials it just asked for.
    //
    // Built with drizzle's inArray, NOT `sql\`id = any(${ids})\``. A JS array
    // does not bind to a Postgres array through the sql template — the statement
    // runs, matches nothing, and reports success, so the column stays null while
    // every log line says the lease worked. That is exactly how this shipped
    // silently in the first place.
    // `unchanged` counts, and reading the ids off the sealed payload would miss
    // it. A host that already holds the current epoch re-asserts it every cycle
    // and gets `unchanged` back with no payload, so a steady-state lease — the
    // overwhelmingly common case, and precisely the one that means "this
    // credential is in active use" — would never stamp anything. The ids come
    // from the bindings the request RESOLVED, which exist for both verdicts.
    // `denied` is excluded: nothing was handed over, so nothing was used.
    const leasedSecretIds = [...new Set(
      items.flatMap((i) => (i.status === 'denied'
        ? []
        : (bindingMap.get(i.sandboxId) ?? []).map((b) => b.secretId))),
    )];
    if (leasedSecretIds.length > 0) {
      const staleBefore = new Date(now.getTime() - LAST_USED_STAMP_INTERVAL_MS);
      await db.update(orgSecrets)
        .set({ lastUsedAt: now })
        .where(and(
          inArray(orgSecrets.id, leasedSecretIds),
          or(isNull(orgSecrets.lastUsedAt), lt(orgSecrets.lastUsedAt, staleBefore)),
        ))
        .catch((e: any) => console.warn(`[secrets] last_used_at stamp failed: ${e?.message ?? e}`));
    }

    // ── secrets_leased_epoch: what the DATAPATH holds, not what we want ──────
    //
    // sandboxes.secrets_epoch is the control plane's intent. This column is the
    // acknowledgement, and the gap between them is the only honest answer to the
    // question a developer actually has after attaching a credential — "is it
    // live yet?". GET /v1/sandboxes/:id/secrets reports both; without this it
    // could only ever say "the control plane thinks so", which is the same
    // answer it would give for a sandbox whose host died an hour ago.
    //
    // ── SENDING A BUNDLE IS NOT AN ACKNOWLEDGEMENT ──────────────────────────
    // This used to stamp on `ok`, i.e. on the CP having SEALED something. The
    // host still has to open the bundle, verify its key commitment, refuse it on
    // clock skew, prove its applied egress policy can carry every placeholder,
    // install it and drop the pre-arm connections — and it can fail, or die, at
    // any of those. The endpoint therefore reported `armed` while the credential
    // was still answering 503 (hit twice in live testing, at +5 s and +8 s).
    //
    // The acknowledgement is the host's OWN assertion that it holds an epoch —
    // `have`, built on the agent from the leases it has actually armed, carried
    // on a request authenticated by the host credential and pinned to this host
    // id. leaseAcknowledgements turns that into the per-sandbox mark, drops an
    // assertion above the epoch we planned (a set the host cannot be holding,
    // because it is being handed it in this very response), and keeps the
    // steady state honest: the tick after a bind answers `ok` and acknowledges
    // nothing, the next tick asserts the new epoch and records it.
    //
    // `denied` is excluded: the host is being told to zeroize.
    //
    // ONLY WHEN IT CHANGES. A host re-leases every sandbox it holds roughly every
    // 15s; an unconditional write would be a per-sandbox UPDATE storm on the hot
    // path for a column that moves once per bind. The JS filter means the steady
    // state issues ZERO statements, and the `<` in the WHERE keeps the mark
    // monotone (never walked backwards by a stale or reordered lease) rather
    // than trusting the read that produced the filter.
    const advanced = leaseAcknowledgements(items, body.have ?? {})
      .filter((i) => (leasedEpochBefore.get(i.sandboxId) ?? 0) < i.epoch);
    if (advanced.length > 0) {
      // Grouped by target epoch — in practice one group, because a batch that
      // moved at all almost always moved one sandbox.
      const byEpoch = new Map<number, string[]>();
      for (const i of advanced) {
        const list = byEpoch.get(i.epoch);
        if (list) list.push(i.sandboxId); else byEpoch.set(i.epoch, [i.sandboxId]);
      }
      for (const [epoch, sbxIds] of byEpoch) {
        await db.update(sandboxes)
          .set({ secretsLeasedEpoch: epoch })
          .where(and(inArray(sandboxes.id, sbxIds), lt(sandboxes.secretsLeasedEpoch, epoch)))
          // Swallowed for the same reason last_used_at is: this is a reporting
          // signal, and losing it must never cost a host the credentials it has
          // already been handed.
          .catch((e: any) => console.warn(`[secrets] leased-epoch stamp failed: ${e?.message ?? e}`));
      }
    }

    if (body.keyEvents?.length) await recordKeyEvents(body.keyEvents, bindingRows, now);

    // Binding ids and gens ONLY — never a value, a placeholder or a secret
    // name. See leaseAuditMetadata. Skipped when nothing was sealed so a
    // steady-state 30s poll does not drown the org's audit retention.
    if (items.some((i) => i.status === 'ok' && i.payload.bindings.length > 0)) {
      await audit(c, 'secrets.lease', {
        resourceType: 'host', resourceId: hostId,
        metadata: leaseAuditMetadata(hostId, items),
      });
    }

    return c.json({
      hostId, kid: host!.sealingKid, issuedAt: now.toISOString(),
      // Response-level default for the whole batch. The host reads the ITEM
      // first and falls back to these, so an item may shorten its own window
      // without the batch changing (sealLeaseItems). Both levels are emitted so
      // a host that reads only one of them still arms something: an `unchanged`
      // item with no window anywhere is a host told "your set is current" with
      // nothing to re-arm against, and its lease just expires.
      ttlSeconds, notAfter, items: out,
    });
  })

  // ── Restart recovery: canonical egress policy for a batch of sandboxes ────
  //
  // The host-agent calls this at boot (egress.go, step 1.51) to re-apply the
  // nft chain of every VM it recovered from disk. A sandbox stays UNHYDRATED
  // until it is answered for, and while unhydrated every substituting request
  // for it fails closed — so this route missing, 403ing on the confinement
  // allowlist, or answering the wrong shape does not fail loudly. It leaves
  // recovered sandboxes permanently unhydrated on a host that looks healthy.
  //
  // THREE OUTCOMES, and the host does something different for each. They are
  // not interchangeable:
  //   egress: <Wire>   apply this policy to the TAP
  //   egress: null     this sandbox has NO policy — clear whatever is there
  //   id absent        not yours / unknown — do not touch it
  // `null` and absent are the pair that matters: teardownTAP deletes the
  // per-sandbox chain, so "no policy" must be an explicit instruction to leave
  // it clear, while "we have nothing to say about this id" must leave the
  // host's own fail-closed marker in place rather than being read as "open".
  //
  // An unentitled id is OMITTED. Not an error, not a per-id reason, not a
  // status. Everything else in this feature answers one uniform denial for the
  // same reason (see orgSecrets/lease.ts): a per-id reason tells a machine
  // credential — sitting on hardware that runs untrusted guests — whether a
  // sandbox id exists elsewhere in the fleet. Omission carries the same
  // instruction with no bit attached, and a 403 on the batch would strip the
  // policy from every innocent sandbox in it.
  //
  // The `egress` value is `egressPayload()` VERBATIM: the exact fragment
  // enqueueHostCommand splices into every fresh-TAP command. Re-deriving the
  // shape here is precisely how the two drift, and a drift means recovery
  // re-applies something subtly different from what start/resume/migrate
  // applied — the failure this endpoint exists to prevent, reintroduced one
  // layer up. There is a test that compares the two byte for byte.
  //
  // MUST be listed in hostConfinement.ts ALLOWED (see the lease route).
  // DIRECT TCP BINDINGS (directTcp.ts): the tcp exposures with `direct: true`
  // of the sandboxes placed on this host, which the host's edge accepts itself.
  // The edge polls this every few seconds with the host's own key and reports
  // back activity and opened connections for those same sandboxes — the work
  // the control-plane ingress does per connection when it is in the path.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/tcp-bindings', async (c) => {
    const auth = c.get('auth');
    // A host key acts only as its own host; an admin token (legacy shared-token
    // fleets, operators) may ask for any host.
    if (auth?.role !== 'host' && auth?.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
    // `self`: the host this key is bound to. The edge polls as `self` with the
    // per-host key, so it never has to know (or mis-know) its own id; a stale
    // host-id file on a legacy host cannot send it to the wrong bindings.
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (auth.role !== 'host' || !auth.hostId) return c.json({ error: '`self` needs a per-host key; poll /internal/hosts/<host id>/tcp-bindings' }, 400);
      hostId = auth.hostId;
    } else if (auth.role === 'host') { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    if (!rateAllow(`tcp-bindings:${hostId}`, envFloat('PT_TCP_BINDINGS_RATE_PER_S', 2), envInt('PT_TCP_BINDINGS_BURST', 8))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const body = TcpBindingsBody.parse(await c.req.json().catch(() => ({})));
    const rows = await directTcpRows(db, hostId);
    // Activity and metering apply only to sandboxes this host actually holds:
    // an id the SQL did not return is ignored, whatever the body claims.
    const placed = new Map(rows.map((r) => [r.sbx_id, r]));
    for (const id of new Set(body.active)) if (placed.has(id)) touchActivity(id);
    for (const [id, n] of Object.entries(body.opened)) {
      const r = placed.get(id);
      if (!r) continue;
      for (let i = 0; i < Math.min(n, 10_000); i++) bumpRequests(r.sbx_id, r.org_id, r.user_id ?? null, r.internal_org === true);
    }
    return c.json({ bindings: bindingsFromRows(rows) });
  })
  // DIRECT ROUTING (apps/edge/src/directRouting.ts, apps/api/src/directRouting.ts): the host's
  // EDGE asks, with the host's own key, whether a direct request for one of its sandboxes is
  // admitted (direct-admit), and reports its open direct sockets, the requests it served and the
  // sandboxes it saw active (direct-sync), answered with the sockets to close. Only about
  // sandboxes placed on the caller's host: the host id comes from the key (`self`) or is pinned to
  // it, and every decision compares the sandbox's host_id with it.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/direct-admit', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (!auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // One ask per new direct connection, and per admission TTL for plain HTTP on one token.
    if (!rateAllow(`direct-admit:${hostId}`, envFloat('PT_DIRECT_ADMIT_RATE_PER_S', 100), envInt('PT_DIRECT_ADMIT_BURST', 400))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ ok: false, reason: 'rate-limited', cache_ms: 0 }, 429);
    }
    // Loaded on first use: the host routes' own imports stay as they were (directRouting.ts reads browsers).
    const { admitDirect } = await import('../directRouting');
    const r = await admitDirect(hostId, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // DIRECT ROUTING CERTIFICATE (apps/api/src/directCert.ts): the host's EDGE sends a CSR for its own
  // wildcard, made with a key that never leaves it; answered 202 while the CP orders it, then 200
  // with the certificate. Pinned to the caller's own host like the routes beside it.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/direct-cert', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (!auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // The edge asks every 30 s while an order runs, every few hours otherwise.
    if (!rateAllow(`direct-cert:${hostId}`, envFloat('PT_DIRECT_CERT_RATE_PER_S', 0.2), envInt('PT_DIRECT_CERT_BURST', 5))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(30)));
      return c.json({ reason: 'rate-limited' }, 429);
    }
    const { requestDirectCert } = await import('../directCert');
    const r = await requestDirectCert(hostId, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // THE HOST EDGE'S CONTROL-PLANE TLS CERTIFICATE (apps/edge/src/cpTls.ts, apps/api/src/edgeTls.ts):
  // the edge publishes the self-signed certificate of its EDGE_CP_TLS_PORT listener, made with a
  // key that never leaves the host; the CP dials it back on the host's public address and only then
  // pins exactly it for this host's previews (flags.edge_tls). {withdraw: true} removes it (the
  // listener is off or failed). Per-host key only: the shared admin token names no host, and a host
  // can only ever set its own row.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/edge-tls', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (!auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // The edge publishes at start and every 6 h.
    if (!rateAllow(`edge-tls:${hostId}`, envFloat('PT_EDGE_TLS_RATE_PER_S', 0.05), envInt('PT_EDGE_TLS_BURST', 5))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(60)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const { recordEdgeTls } = await import('../edgeTls');
    const { edgeListenPort } = await import('../edgePort');
    const r = await recordEdgeTls(hostId, await c.req.json().catch(() => null), edgeListenPort());
    // A trust change for this host's previews, like a sealing key: recorded before the answer.
    // The key's hash prefix only, never the certificate. A refused publish changes nothing (logged).
    if (r.audit) {
      await audit(c, r.audit.action, { resourceType: 'host', resourceId: hostId, sync: true, metadata: r.audit.metadata });
    }
    return c.json(r.body, r.status as any);
  })
  .post('/:id/direct-sync', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (!auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // Every 2 s from each host with direct traffic.
    if (!rateAllow(`direct-sync:${hostId}`, envFloat('PT_DIRECT_SYNC_RATE_PER_S', 2), envInt('PT_DIRECT_SYNC_BURST', 8))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const { syncDirect } = await import('../directRouting');
    const r = await syncDirect(hostId, await c.req.json().catch(() => null));
    return c.json(r.body, r.status as any);
  })
  // The fleet's addresses (direct-listener-rules.sh direct_fleet4): every tenant on a host egresses
  // through its one address, so the host's direct listener gives fleet addresses their own bucket
  // instead of the per-address cap. Read by infra/scripts/ensure-direct-fleet-set.sh, as root, every
  // 5 min. Only the addresses ready, draining or quarantined hosts' authenticated heartbeats came
  // from in the last 15 min (directFleet.ts), never a row's self-reported public_ip.
  .get('/:id/direct-fleet', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (!auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    if (!rateAllow(`direct-fleet:${hostId}`, envFloat('PT_DIRECT_FLEET_RATE_PER_S', 0.1), envInt('PT_DIRECT_FLEET_BURST', 3))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(10)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const { fleetAddresses } = await import('../directFleet');
    const v4 = await fleetAddresses();
    return c.json({ v4 });
  })
  // RUNNER CACHE BINDING (apps/runner-cache): the host's runner cache asks,
  // with the host's own key, which runner VM is at a guest address on this
  // host. Only ever about a sandbox placed on the caller's host: the host id
  // comes from the key (`self`) or is pinned to it, and is in the SQL.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/runner-cache/binding', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host' && auth?.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (auth.role !== 'host' || !auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else if (auth.role === 'host') { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // A cache asks once per VM per few seconds; a burst of new VMs is the most.
    if (!rateAllow(`runner-cache-binding:${hostId}`, envFloat('PT_RUNNER_CACHE_BINDING_RATE_PER_S', 50), envInt('PT_RUNNER_CACHE_BINDING_BURST', 200))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const body = await c.req.json().catch(() => ({})) as { ip?: unknown };
    const ip = guestIp(body?.ip);
    if (!ip) return c.json({ error: 'ip must be an IPv4 address' }, 400);
    const binding = await cacheBindingFor(hostId, ip);
    return binding ? c.json({ binding }) : c.json({ error: 'not a runner vm' }, 404);
  })
  // RUNNER CACHE GIT SOURCE (apps/runner-cache src/gitmirror.ts): where the
  // host's git warm cache fetches one (org, repository) from, and a token that
  // reads only that repository's contents. Only for a repository the git warm
  // cache is on for whose runner VMs ran on the asking host (runners/caches.ts
  // gitMirrorSource); anything else is 404. The token is short-lived and the
  // cache keeps it in memory.
  //
  // MUST be listed in hostConfinement.ts ALLOWED.
  .post('/:id/runner-cache/git-source', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'host' && auth?.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
    let hostId = c.req.param('id');
    if (hostId === 'self') {
      if (auth.role !== 'host' || !auth.hostId) return c.json({ error: '`self` needs a per-host key' }, 400);
      hostId = auth.hostId;
    } else if (auth.role === 'host') { const guard = hostSelfGuard(c, hostId); if (guard) return guard; }
    // A cache asks once per mirror per refresh (minutes), and caches the answer.
    if (!rateAllow(`runner-cache-git-source:${hostId}`, envFloat('PT_RUNNER_CACHE_GIT_SOURCE_RATE_PER_S', 5), envInt('PT_RUNNER_CACHE_GIT_SOURCE_BURST', 50))) {
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }
    const body = await c.req.json().catch(() => ({})) as { orgId?: unknown; repoId?: unknown };
    const orgId = typeof body?.orgId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(body.orgId) ? body.orgId : null;
    const repoId = typeof body?.repoId === 'number' && Number.isSafeInteger(body.repoId) && body.repoId > 0 ? body.repoId : null;
    if (!orgId || !repoId) return c.json({ error: 'orgId (an org id) and repoId (a GitHub repository id) are required' }, 400);
    const source = await gitMirrorSource(hostId, orgId, repoId);
    return source ? c.json(source) : c.json({ error: 'not mirrored for this host' }, 404);
  })
  .post('/:id/egress-policies', async (c) => {
    const auth = c.get('auth');
    // HOST ONLY, and pinned to its own id, in the same fail-closed order as the
    // lease route: role → (confinement allowlist, in the global middleware) →
    // hostSelfGuard → per-sandbox placement in the SQL predicate below.
    if (auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;

    // Bounded after authentication and self-pinning, before any DB work. The
    // budget is deliberately generous: the host pages a whole recovered fleet
    // through here in one burst at boot, and a 429 here delays hydration, which
    // is the state where sandboxes fail closed.
    if (!rateAllow(`egress-policies:${hostId}`, envFloat('PT_EGRESS_POLICY_RATE_PER_S', 4), envInt('PT_EGRESS_POLICY_BURST', 32))) {
      // Braked. An in-memory bucket refusal answered in a Map lookup lets a
      // runaway agent set its own retry rate against the control plane, which is
      // the amplifier sheddingBrake.ts exists to remove. A delay on a refusal a
      // host agent is ALREADY going to retry costs the fleet nothing: the work
      // this guards has not started.
      await brakeShed('ratelimit');
      c.header('Retry-After', String(spreadRetryAfterSeconds(1)));
      return c.json({ error: 'rate limited', code: 'rate_limited' }, 429);
    }

    const body = EgressPoliciesBody.parse(await c.req.json());
    const ids = Array.from(new Set(body.sandboxIds));

    // Placement and liveness are in the SQL, so a sandbox that is not this
    // host's never enters CP memory and can never be answered for by accident.
    const rows = ids.length ? await db.select({ id: sandboxes.id, metadata: sandboxes.metadata })
      .from(sandboxes)
      .where(and(
        eq(sandboxes.hostId, hostId),
        isNull(sandboxes.deletedAt),
        inArray(sandboxes.id, ids),
      )) : [];
    const byId = new Map(rows.map((r) => [r.id, r]));

    // Request order (deduped) so a host can correlate the answer positionally
    // during an incident. Ids with no row are skipped — that is the "absent"
    // outcome above.
    const policies: Array<{ sandboxId: string; egress: unknown }> = [];
    for (const sandboxId of ids) {
      const row = byId.get(sandboxId);
      if (!row) continue;
      // egressPayload returns {} for "no policy" and {egress: Wire} otherwise.
      // The `?? null` is what turns the absent key into the explicit CLEAR
      // instruction; dropping it would emit `egress: undefined`, which JSON
      // erases, and the host would read the item as "no policy field at all".
      //
      // Awaited because the Wire carries the org-secret transform rules DERIVED
      // from this sandbox's live bindings (api/network.ts). Answering the stored
      // policy alone would hand a recovering host a policy with no rule for a
      // bound credential, and it refuses to arm one its policy cannot express —
      // so every credential on the host would go dark after a restart.
      policies.push({ sandboxId, egress: (await egressPayload(sandboxId, row, db)).egress ?? null });
    }

    return c.json({ policies });
  });

/**
 * The host-loss rows a returning host still holds the disk of, back to stopped.
 *
 * The reconciler's host-loss failover (§1.5) marks a sandbox with no backup
 * failed-start "host hardware unreachable > 10 min ... disk left INTACT on that
 * host — recoverable if it returns", and tombstones nothing. Nothing walked those
 * rows back when the host did return: restorePhantomReaped needs a backup. They
 * sat in failed-start until a human noticed, or until retention destroyed them
 * (prod node-4 2026-10-29: three rows after an 18-minute kernel stall, disks
 * intact). The beat that lists a row's jaildir is the proof the disk is still
 * there, so the row goes back to stopped: the next start cold-boots the kept
 * rootfs (host-agent recoverMissingStopMeta turns a jail with no stop-meta into
 * a disk-only stop).
 *
 * BOTH host-loss marks, not one. §1.5 has two branches that leave the disk on
 * the lost host: no backup ("host hardware unreachable ...") and a backup too
 * old to trust ("backup too stale to restore ... disk left INTACT on that
 * host"). Matching only the first stranded the second (prod us-east 2026-11-19:
 * the hypervisor maintenance took the CP down 95 min, it came back and failed
 * over every running box on a healthy host; the 5 with hourly backups sat in
 * failed-start for 3 h with their disks intact until an operator walked them
 * back by hand). The stale-backup row is the one that most needs this: its kept
 * rootfs is newer than anything in S3.
 */
async function returnHostLossRows(hostId: string, dirs: string[]): Promise<string[]> {
  const marked = await db.execute(sql`
    SELECT id FROM ${sandboxes}
     WHERE host_id = ${hostId} AND state = 'failed-start' AND deleted_at IS NULL
       AND ${hostLossKeptDiskSql(sql`error_message`)}
  `) as any[];
  if (!marked.length) return [];
  const onDisk = new Set(dirs);
  const back = marked.map(r => String(r.id)).filter(sid => onDisk.has(sid));
  if (!back.length) return [];
  const rows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET state = 'stopped', error_message = NULL,
           stopped_at = CASE WHEN stopped_at IS NULL OR stopped_at < NOW() - INTERVAL '1 day'
                             THEN NOW() ELSE stopped_at END
     WHERE id = ANY(${`{${back.join(',')}}`}::text[])
       AND host_id = ${hostId} AND state = 'failed-start' AND deleted_at IS NULL
       AND ${hostLossKeptDiskSql(sql`error_message`)}
    RETURNING id
  `) as any[];
  for (const r of rows) {
    console.log(`[hosts] ${hostId}: ${r.id} back to stopped: its host returned holding the disk the host-loss failover left on it`);
    notifySandbox(String(r.id));
  }
  return rows.map(r => String(r.id));
}

/**
 * The jaildirs a host must KEEP, from the set it reported on disk.
 *
 * Extracted verbatim from the heartbeat so it can be tested against a real
 * database instead of a copy — a reap decision that a test approximates is a
 * reap decision nothing actually checks, and this query deletes multi-GB
 * directories of customer data.
 *
 * Anything the host reported that is NOT in this set is reaped.
 */
export async function keepableJailDirs(dirs: string[], id: string): Promise<Set<string>> {
  if (!dirs.length) return new Set();
  const arrLit = `{${dirs.join(',')}}`;
  const keepRows = await db.execute(sql`
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND deleted_at IS NULL
             AND (
               -- normal case: dir belongs to a sandbox assigned to this host
               (host_id = ${id} AND state NOT IN ('deleted')
                -- ...EXCEPT an 'archived' row whose master copy is in S3. Its
                -- jaildir is supposed to be gone (sandbox.archive removes it
                -- after a successful upload), so one that still exists is a
                -- leak: a restore extracted the ~40 GB dir, the boot failed,
                -- the row fell back to 'archived', and nothing ever cleaned
                -- up (3 such dirs on prod .121, 2026-07-25). Reaping is safe
                -- and self-healing — a later /start re-fetches from S3, which
                -- is exactly what an archived box does anyway. Gated on the
                -- key actually existing, so a local-only archive is untouched.
                AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL))
               -- migration in flight: keep the partial transfer alive on the
               -- receiving host. host_id flips to target only AFTER step 3 of
               -- migrateSandbox; without this clause the target's heartbeat
               -- reaps the half-rsynced jaildir mid-transfer.
               OR state = 'migrating'
               -- A memory resume re-placed onto another host: the host it left
               -- keeps its copy until the new host reports it running, so a
               -- restore that fails there can come back here
               -- (relocationOrigin.ts). Without this the first beat after the
               -- host_id flip deleted it (rig 2026-11-02).
               OR (relocation_origin_host_id = ${id} AND state NOT IN ('deleted', 'archived'))
             )
           UNION
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND host_id = ${id}
             AND state IN ('deleted', 'failed-start')
             AND deleted_at > NOW() - INTERVAL '30 minutes'
           UNION
          -- Phase 2 warm replica: protect the jail dir of any sandbox this
          -- host has registered as a replica for. Without this clause the
          -- reaper deletes the warm-cache rootfs + memory files on the next
          -- heartbeat after warm_chunks lands and the cross-host migrate
          -- fast path silently regresses to a cold S3 fetch on every resume.
          --
          -- ...BUT ONLY WHILE A RESUME IS STILL POSSIBLE. This clause carried no
          -- state filter at all, so a replica row pinned its jaildir FOREVER —
          -- through archive, through delete, through the sandbox row being gone.
          -- The owning-host clause above has excluded archived-with-S3 since
          -- 2026-07-25; this one never did, and it is the same directory.
          --
          -- MEASURED on prod 2026-08-17, and it is most of the disk:
          --
          --   .124: 1016 stop-snap memory images = 3236 GiB allocated
          --         857 of them (3.0 TiB) belong to sandboxes THIS HOST DOES NOT OWN
          --         347 archived (1260 GiB) + 24 deleted (129 GiB) — 347/347 and
          --         24/24 of those had a sandbox_replicas row on .124
          --   fleet: 1137 replica rows for archived sandboxes, 68 for deleted,
          --          pinning ~3.9 TiB against 5.4 TiB of headroom to the 85% valve
          --
          -- Reaping is safe for exactly the reason the owning-host clause gives:
          -- an archived sandbox's master copy is in S3 and /start re-fetches it,
          -- which is what an archived box does anyway. A deleted one never
          -- resumes. And the only consumer of sandbox_replicas — the cross-host
          -- resume picker in sandboxes.ts — already filters on the CURRENT
          -- snap_version, so it cannot route to a copy this removes.
          --
          -- No 30-minute forensic grace here, unlike the deleted/failed-start
          -- clause above: this is a warm COPY on a non-owning host, and the
          -- owning host's master already carries that grace.
          SELECT r.sandbox_id AS id FROM sandbox_replicas r
           JOIN ${sandboxes} s ON s.id = r.sandbox_id
           WHERE r.sandbox_id = ANY(${arrLit}::text[])
             AND r.host_id    = ${id}
             AND s.deleted_at IS NULL
             AND NOT (s.state = 'archived' AND s.archive_s3_key IS NOT NULL)
           UNION
          -- Phase 2 warm in flight: warm_chunks creates the jail dir BEFORE
          -- the replica row exists (the row only lands after a successful
          -- materialize). The 165 s disk write straddles a heartbeat tick;
          -- without this clause the reaper deletes the half-materialized
          -- rootfs.ext4.tmp mid-write — observed 2026-05-28, surfaces as
          -- "cas.materialize rename: ... no such file or directory" and a
          -- failed sandbox.warm_chunks row.
          SELECT sandbox_id AS id FROM ${hostCommands}
           WHERE sandbox_id = ANY(${arrLit}::text[])
             AND host_id    = ${id}
             AND op         = 'sandbox.warm_chunks'
             AND status     IN ('pending', 'in_progress')
           UNION
          -- Unarchive in flight: tar is writing vms/<id>/ RIGHT NOW (p50 111 s,
          -- max 1985 s on prod — several heartbeats wide). The archived-row
          -- clause above would otherwise reap a half-extracted rootfs mid-write,
          -- turning a slow restore into a corrupt one. Belt-and-braces: /start
          -- flips the row to 'unarchiving' first, so this only matters if that
          -- update is lost or rolled back.
          SELECT sandbox_id AS id FROM ${hostCommands}
           WHERE sandbox_id = ANY(${arrLit}::text[])
             AND host_id    = ${id}
             AND op         = 'sandbox.unarchive'
             AND status     IN ('pending', 'in_progress')
        `);
  return new Set((keepRows as any[]).map((r: any) => r.id));
}

/** How many jaildirs a host may be told to delete on one heartbeat.
 *
 *  Measured on prod 2026-08-17: 324 s of heartbeat silence / 456 directories =
 *  0.71 s each (multi-GB reflinked rootfs + memory image; the cost is freeing
 *  extents, not the unlink). The heartbeat interval is 5 s, so 5 per beat is
 *  ~3.5 s — inside one interval — while still draining 60/min, which clears a
 *  thousand-directory backlog in under half an hour.
 */
export const REAP_PER_HEARTBEAT = 5;

/** The bounded slice of reapable jaildirs to offer this beat.
 *
 *  Stable head-slice: the host re-reports whatever it did not delete, so the
 *  same directories come back next beat. Nothing is skipped, only deferred.
 */
export function reapBatch(reapable: string[]): string[] {
  return reapable.slice(0, REAP_PER_HEARTBEAT);
}

/** The sandbox row isVolOpOfEndedSandbox judges; undefined when the op is not one it covers. */
async function volOpSandbox(op: string, sandboxId: string | null): Promise<{ state: string; deletedAt: Date | null } | null | undefined> {
  if (!sandboxId || !VOL_OPS_ON_A_LIVE_MOUNT.has(op)) return undefined;
  try {
    const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes)
      .where(eq(sandboxes.id, sandboxId)).limit(1);
    return s ?? null;
  } catch {
    return undefined;
  }
}

