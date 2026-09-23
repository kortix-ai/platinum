// Internal host-agent endpoints.
// The host agent uses these to register, heartbeat, and poll/complete commands.

import { vsockCaPath } from '../vsockCa';
import { Hono } from 'hono';
import { notifyCommand, notifySandbox } from '../sandboxEvents';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { CAN_PIN_TEMPLATE_HOST } from '../templateHostPin';
import { hosts, hosts as hostsTable, hostCommands, sandboxes, volumes, volumeAttachments, juicefsVolumeOperations, localVolumeQuotaReservations, auditEvents, apiKeys, orgSuspensions, orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../db/schema';
import { eq, and, or, sql, ne, isNull, inArray, gt, lt } from 'drizzle-orm';
import { ulid } from 'ulid';
import { releaseCapacity } from '../scheduler';
import { snapRefsFreshForCurrentStop } from '../migration';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { isKnownDatacenter, isPublicRegion } from '../regions';
import { BUILD_MAX_ATTEMPTS, isBuildOp, isTerminalBuildFailure, isTenantBuildFault, isGuestIpConflict, buildLogsForCompletion, isBenignCommandFailure, isDeferredDeleteFailure, isSelfHealingCaptureRefusal, isDataDiskHeadroomDeferral, isVanishedJailResume } from '../buildRetry';
import { BUILD_PRODUCING_OPS_SQL } from '../buildOps';
import { desiredSnapshotNames, BUILDER_ORG_ID } from '../seedBaker';
import { sha256Hex, b32 } from '../crypto';
import { canonicalJson, sha256hex } from '../idempotency';
import type { AuthCtx } from '../auth';
import { cgroupIsolationCordon } from './cgroupIsolation';
import { CasTierTotalsBody, ingestHostCasTierTotals } from '../hostCasTierStats';
import { volumeAttachmentConflictError } from './volumeAttachmentConflicts';
import { getAdminOrgId } from '../auth';
import { audit } from '../audit';
import { recordHostEvent } from '../hostEvents';
import { rateAllow } from '../rateLimit';
import { peerGroupsForHost } from '../peerGroups';
import { RUNNER_KINDS } from '../runtimes';
import { brakeShed, spreadRetryAfterSeconds } from '../sheddingBrake';
import {
  advertTimeAcceptable, anchorsForHost, decodeSealingPubkey, sealingAdvertTuple,
  sealingKidFor, verifyAdvertSignature, advertSeqAcceptable, advertSeqPlausible,
  ADVERT_MAX_SEQ_AHEAD_MS, SEALING_SOAK_MS, sealingUsableAt,
} from '../orgSecrets/sealing';
import { captureMessage } from '../observability';
import { sealLeaseItems } from '../orgSecrets/seal';
import {
  hostLeaseGate, leaseAuditMetadata, planLease, epochFeed, LEASE_MAX_IDS, LEASE_MIN_IDS,
  SECRETS_EPOCH_FEED_MAX, leaseAcknowledgements,
  type BindingRow as LeaseBindingRow, type SandboxRow as LeaseSandboxRow,
  type SecretRow as LeaseSecretRow,
} from '../orgSecrets/lease';
import { egressPayload } from './network';
import { waitForWork, waitsDisabled, wakeHost } from '../commandWake';
import { claimHostCommands } from '../hostCommandClaim';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { collectJuicefsRecoveryAbsenceCompletion } from '../juicefsRecoveryAbsenceCollector';
import { JUICEFS_RECOVERY_ABSENCE_COMMAND_OP } from '../juicefsRecoveryAbsenceEvidence';
import {
  dispatchPendingSharedVolumeAttachments,
  rearmAttachedSharedVolumeAttachments,
  SHARED_ATTACHMENT_REPLAY_ERROR,
} from '../sharedVolumeAttachmentDispatch';
const JuicefsTransportClosureHeartbeat = z.object({
  bootId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  agentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  currentRootHostId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  sourcePreviousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  sourceRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  sourceAgentGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  // Backward-compatible aliases are historical source fields only; the live
  // executing witness remains boot/agent/currentRoot/mount/filesystem below.
  previousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  rootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  // Optional for rollout compatibility; omission is stored as NULL and makes
  // the closure ineligible, rather than rejecting the host's ordinary beat.
  localMountGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/).optional(),
  filesystemUuid: z.string().uuid().optional(),
  activeFence: z.boolean().optional(),
  closureId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
  fleetDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  state: z.enum(['active', 'proved', 'released']).optional(),
}).strict().superRefine((value, ctx) => {
  // Never silently pick one spelling of incident authority.  During rollout we
  // accept the old names only when they say exactly the same historical tuple.
  if (value.sourcePreviousRootGeneration !== undefined && value.previousRootGeneration !== undefined
    && value.sourcePreviousRootGeneration !== value.previousRootGeneration) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'conflicting source previous root generation' });
  }
  if (value.sourceRootGeneration !== undefined && value.rootGeneration !== undefined
    && value.sourceRootGeneration !== value.rootGeneration) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'conflicting source root generation' });
  }
});
import { certifyJuicefsFilesystemRecoveryHeartbeatIntake, juicefsFilesystemRecoveryHeartbeatIntakeToken, recordJuicefsFilesystemRecoveryIncident, recordJuicefsGitQuotaRecoverySignals, recordJuicefsQuotaRecoverySignals, recordJuicefsRootRecoverySignals, sealJuicefsFilesystemRecoveryRound, type JuicefsFilesystemRecoveryHeartbeatIntake, type JuicefsFilesystemRecoveryIncident, type JuicefsGitQuotaRecoverySignal, type JuicefsQuotaRecoverySignal, type JuicefsRootRecoverySignal } from '../juicefsQuotaRecovery';

import { keyringConfigured, openSecret } from '../orgSecrets/crypto';
import { regionalCacheConfigForHost } from '../cacheTopology';
import { cfgNumber, K } from '../config';
import { selectPeerReplicaTargets, type PeerReplicaCandidate } from '../peerReplicaPolicy';
import {
  abortSharedVolumeGatewayMutation, activateSharedVolumeWriteGateway, closeSharedVolumeWriteGateway,
  commitSharedVolumeGatewayMutation, openSharedVolumeWriteGateway,
  recoverSharedVolumeGatewayMutation, reserveSharedVolumeGatewayMutation,
} from '../sharedVolumeWriteGateway';

// Ceiling on how long the CP will hold a command poll open. 25 s sits under the common
// 30 s proxy/idle timeouts in front of us (Caddy, the host agent's own client) so a wait
// always ends in a normal empty response rather than a timeout the agent has to treat as
// an error. It is also the worst-case delivery delay if a wakeup is ever missed — e.g. a
// command enqueued by the other blue-green colour during a swap.
const MAX_POLL_WAIT_MS = 25_000;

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
  metadata: z.record(z.unknown()).default({}),
  gpuTotal: z.number().int().default(0),
  // Snapshot-compatibility family — host-agent-computed string that
  // hashes (cpu_vendor, microarch, region) into a stable group. See
  // hosts/host-agent/internal/family/. CP refuses cross-family
  // migrations up front so we never start a fetch_snap to a target
  // whose CPUID can't satisfy CH's bitwise-subset check. Empty for
  // host-agents older than this column — those keep no-cross-host-
  // migration legacy behaviour.
  family: z.string().max(64).optional(),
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
  // Shared Volume host runtime wire version and the SHA-256 identity of its
  // endpoint/region/bucket/prefix. The fingerprint contains no credential.
  // Both fields are replace-on-register: absent means old/rolled-back agent.
  sharedVolumeV: z.number().int().min(0).max(1_000_000).optional(),
  sharedVolumeConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  sharedVolumeWriteGatewayV: z.number().int().min(0).max(1_000_000).optional(),
  sharedVolumeWriteGatewayFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  // JuiceFS is deliberately not folded into the object-FUSE capability. All
  // values are non-secret; absent on a re-register means v0/null.
  juicefsVolumeV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  juicefsGitV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsSnapshotV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsTransportClosureV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsUsageBatchV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsFileGatewayV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsTransportClosure: JuicefsTransportClosureHeartbeat.nullable().optional(),
  juicefsQuotaHandoffV: z.union([z.literal(0), z.literal(1)]).optional(),
  // A validated root-only Development carrier can be reported before JuiceFS
  // is formatted/mounted. It is a formatter-selection signal only, never a
  // scheduler/mount capability.
  juicefsBootstrapV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsBootstrapConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  // Redacted, host-computed storage namespace identity for Development audit
  // correlation only. No endpoint, bucket, prefix, project ID, or credential
  // is accepted on this API boundary.
  juicefsStorageIdentityHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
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
  have: z.record(z.number().int().nonnegative())
    // Bounded for the same reason sandboxIds is: an unbounded map is free CP
    // memory and free JSON parsing for an authenticated machine credential.
    .refine((h) => Object.keys(h).length <= LEASE_MAX_IDS, { message: `have may name at most ${LEASE_MAX_IDS} sandboxes` })
    .optional(),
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
// The host marshals its JuiceFS counters with `omitempty`, so a counter that is
// still ZERO is absent from the wire entirely — which is the state of every
// freshly installed host, and of any host whose mount is not currently healthy
// (activeClients is 0 then by construction). Requiring these outright rejected
// the WHOLE heartbeat with a 400, not merely the metrics block: the host then
// stopped beating, aged out to `lost`, and lost every unrelated capability and
// all scheduling with it. Absent therefore has to mean zero.
const HeartbeatCounterOrZero = HeartbeatCounter.optional().default(0);
// Aggregate host-local RW gateway telemetry. Counters are process-lifetime;
// gauges are sampled from attachment roots. It intentionally has no tenant,
// object, endpoint, credential, header, or file-content fields.
const SharedVolumeGatewayMetrics = z.object({
  requests: HeartbeatCounter,
  readRequests: HeartbeatCounter,
  writeRequests: HeartbeatCounter,
  errors: HeartbeatCounter,
  rejectedWrites: HeartbeatCounter,
  latencyMicros: HeartbeatCounter,
  activeUploads: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  spoolBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cacheBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

// JuiceFS telemetry is intentionally an allowlisted, host-global snapshot.
// It is not a generic `metrics` map: accepting an arbitrary object here would
// turn host heartbeat storage and the admin panel into a path/endpoint/tenant
// data sink. Counters are process-lifetime, gauges are current host state.
// Unknown fields are rejected so a host rollout cannot quietly turn this into
// a raw-metadata side channel. A wire bump must add a reviewed parser first.
const JuicefsHeartbeatMetricsV1 = z.object({
  version: z.literal(1),
  commands: HeartbeatCounter,
  commandErrors: HeartbeatCounter,
  commandLatencyMicros: HeartbeatCounter,
  metadataOps: HeartbeatCounter,
  metadataErrors: HeartbeatCounter,
  metadataLatencyMicros: HeartbeatCounter,
  objectStoreErrors: HeartbeatCounter,
  quotaReconciliations: HeartbeatCounter,
  quotaDrift: HeartbeatCounter,
  attachOps: HeartbeatCounter,
  detachOps: HeartbeatCounter,
  snapshotOps: HeartbeatCounter,
  gitOps: HeartbeatCounter,
  recoveryFailures: HeartbeatCounter,
  activeAttachments: z.number().int().nonnegative().max(100_000),
  cacheFreeBytes: HeartbeatCounter,
  cachePressure: z.boolean(),
  mountHealthy: z.boolean(),
  // Tenant-side totals the host reads off the JuiceFS client's own metrics
  // page. `metadataOps` above counts only the agent's control calls, so a
  // filesystem under heavy guest load and one doing nothing reported the same
  // number and tenant load was invisible from here.
  //
  // Optional WITHOUT a default, unlike HeartbeatCounterOrZero: the host omits
  // these when its scrape of the local listener failed, and that is not zero
  // ops, it is no reading. Defaulting them to 0 would publish a counter reset
  // on exactly the beats the measurement was missing. Absent stays absent and
  // projects as -1, the same unavailable sentinel every neighbouring series
  // already uses.
  clientFuseOps: HeartbeatCounter.optional(),
  clientMetaOps: HeartbeatCounter.optional(),
  clientObjectRequests: HeartbeatCounter.optional(),
}).strict();

// v2 adds only bounded host-global counters/gauges and explicit dependency
// probe status. Existing v1 agents remain valid; callers must project the
// additional fields as unavailable until a v2 heartbeat is fresh. No generic
// map is accepted, so new host fields require another deliberate wire bump.
const JuicefsHeartbeatMetricsV2 = JuicefsHeartbeatMetricsV1.extend({
  version: z.literal(2),
  cacheUsedBytes: HeartbeatCounterOrZero,
  cacheConfiguredBytes: HeartbeatCounterOrZero,
  metadataDbHealthy: z.boolean(),
  metadataDbAgeMillis: HeartbeatCounterOrZero,
  objectStoreHealthy: z.boolean(),
  objectStoreAgeMillis: HeartbeatCounterOrZero,
  activeClients: z.number().int().nonnegative().max(100_000).optional().default(0),
  mountRecoveryAttempts: HeartbeatCounterOrZero,
  mountRecoverySuccesses: HeartbeatCounterOrZero,
  attachLatencyMicros: HeartbeatCounterOrZero,
  attachFailures: HeartbeatCounterOrZero,
  detachLatencyMicros: HeartbeatCounterOrZero,
  detachFailures: HeartbeatCounterOrZero,
  snapshotLatencyMicros: HeartbeatCounterOrZero,
  snapshotFailures: HeartbeatCounterOrZero,
  gitLatencyMicros: HeartbeatCounterOrZero,
  gitFailures: HeartbeatCounterOrZero,
}).strict();

// v3 adds the JuiceFS Trash reservoir. These bytes are the ones a tenant `rm`
// inside a sandbox moved OUT of its volume's directory quota and into the
// single filesystem-wide `.trash` tree — retained, still paid for in object
// storage, and until now counted by nothing. The figure is deliberately
// host-global and unattributed: JuiceFS records only
// `<parentInode>-<inode>-<name>` per trashed entry, `rm -rf` trashes the parent
// directories too, and any per-volume walk costs whatever a tenant chooses to
// make it. See hosts/host-agent/cmd/host-agent/juicefs_trash.go.
//
// trashMeasured is the honesty bit. When it is false every number below it is
// meaningless and MUST be projected as unavailable, never as zero — a silent
// zero is exactly what the old behaviour looked like, and looking like health
// is how this went unnoticed. trashPresent false with trashMeasured true is the
// real, correct zero of a filesystem running TrashDays=0.
//
// Every field stays optional-with-default for the reason documented on
// HeartbeatCounterOrZero: the host marshals with `omitempty`, and a required
// field that is legitimately zero would reject the WHOLE heartbeat, not just
// this block.
const JuicefsHeartbeatMetricsV3 = JuicefsHeartbeatMetricsV2.extend({
  version: z.literal(3),
  trashMeasured: z.boolean().optional().default(false),
  trashPresent: z.boolean().optional().default(false),
  trashRetentionDaysDeclared: z.number().int().nonnegative().max(3650).optional().default(0),
  // Absent means the host could not read the filesystem's format record. That
  // is distinct from a declared value and must stay distinguishable: a
  // declared retention that was never applied is the whole point of reporting
  // both numbers.
  trashRetentionDaysObserved: z.number().int().nonnegative().max(3650).optional(),
  trashBytes: HeartbeatCounterOrZero,
  trashInodes: HeartbeatCounterOrZero,
  trashBuckets: z.number().int().nonnegative().max(1_000_000).optional().default(0),
  trashOldestBucketAgeHours: z.number().int().nonnegative().max(1_000_000).optional(),
  trashObservationAgeMillis: HeartbeatCounterOrZero,
}).strict();

export const JuicefsHeartbeatMetrics = z.discriminatedUnion('version', [JuicefsHeartbeatMetricsV1, JuicefsHeartbeatMetricsV2, JuicefsHeartbeatMetricsV3]);
export type JuicefsHeartbeatMetric = z.infer<typeof JuicefsHeartbeatMetrics>;

// Root-client recovery is a bounded, typed lifecycle signal—not metrics or a
// raw metadata bag. Generation values are decimal strings to avoid JSON number
// precision loss; the CP validates them against the locked volume row before
// it can create a write fence.
const JuicefsQuotaRecoverySignalBody = z.object({
  volumeId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  volumeGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  quotaBytes: z.number().int().min(1024 ** 3).max(Number.MAX_SAFE_INTEGER),
  inodeQuota: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  incidentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  agentGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  previousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  rootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  // `ready` means the host has its own strict repair evidence but is still
  // fenced until CP records it and sends the exact acknowledgement.
  state: z.enum(['required', 'repairing', 'ready', 'manual_required']),
}).strict();

const JuicefsRootRecoverySignalBody = z.object({
  incidentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  previousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  rootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  agentGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  volumeId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  volumeGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  attachEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  state: z.literal('transport_required'),
}).strict();

const JuicefsGitQuotaRecoverySignalBody = z.object({
  projectId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  projectQuotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  projectInodeQuota: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  namespaceFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  incidentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  agentGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  previousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  rootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  state: z.enum(['required', 'repairing', 'ready', 'acknowledged', 'manual_required']),
}).strict();

// This envelope is independent of the bounded attachment/project inventories.
// A root loss with an unreadable or legacy inventory is still an incident: CP
// must fence the whole filesystem rather than mistaking an empty array for no
// writers. It contains opaque IDs/generations only.
const JuicefsRootRecoveryIncidentBody = z.object({
  incidentId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  previousRootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  rootGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  agentGeneration: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/),
  quotaRecoveryManifestComplete: z.boolean(),
  rootTransportRecoveryManifestComplete: z.boolean(),
  gitQuotaRecoveryManifestComplete: z.boolean(),
  quotaRecoveryCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  rootTransportRecoveryCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  gitQuotaRecoveryCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  quotaRecoveryDigest: z.string().regex(/^[0-9a-f]{64}$/),
  rootTransportRecoveryDigest: z.string().regex(/^[0-9a-f]{64}$/),
  gitQuotaRecoveryDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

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
  // Actual host CPU% over the last heartbeat interval (host-agent reads
  // /proc/stat deltas). This is the only signal that distinguishes "sold
  // a lot of tickets" (cpu_allocated) from "passengers actually flying".
  // The scheduler uses it to refuse new placements when the host is
  // genuinely saturated, regardless of overcommit math.
  cpuUsedPct: z.number().min(0).max(100).optional(),
  // Observed data-disk capacity in GiB. Local Volume admission sizes against
  // these; absent means the agent could not measure them, and admission fails
  // closed for this host rather than assuming space it cannot see.
  dataDiskFreeGb: z.number().int().min(0).max(4_000_000).optional(),
  dataDiskTotalGb: z.number().int().min(0).max(4_000_000).optional(),
  localVolumeAllocatedGb: z.number().int().min(0).max(4_000_000).optional(),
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
    runtimeReason: z.string().max(200).optional(),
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
  // Raw CPU model string ("…E5-2620 v3 @ 2.40GHz"). Stamped into
  // hosts.metadata.cpuModel and used by the migration gate as the
  // compatibility key — it pins vendor + microarch + TSC clock, all of which
  // CH's --restore requires to match (family/microarch alone is too coarse:
  // same-microarch SKUs with different clocks die at resume on SetTscKhz).
  cpuModel: z.string().max(128).optional(),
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
  snapRepushV: z.number().int().min(0).max(1000).optional(),
  // Whether the host's cloud-hypervisor skips snapshot holes on prefault
  // (infra/ch/patches/0004). False = resumed VMs end fully resident there.
  chPrefaultHoleAware: z.boolean().optional(),
  // In-place agent rolls do not re-register, so the heartbeat is also the
  // authoritative candidate-version receipt used by the host rollout gate.
  // Omission from an older agent preserves the last known version; unlike a
  // capability this field is observability, not an admission control.
  agentVersion: z.string().max(128).optional(),
  // Replace-on-every-beat Shared Volume compatibility signal. Absent means
  // version 0 / unknown config, so rollback becomes ineligible within one beat.
  sharedVolumeV: z.number().int().min(0).max(1_000_000).optional(),
  sharedVolumeConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  sharedVolumeWriteGatewayV: z.number().int().min(0).max(1_000_000).optional(),
  sharedVolumeWriteGatewayFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  juicefsVolumeV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  juicefsGitV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsSnapshotV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsTransportClosureV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsUsageBatchV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsFileGatewayV: z.number().int().min(0).max(1_000_000).optional(),
  juicefsTransportClosure: JuicefsTransportClosureHeartbeat.nullable().optional(),
  juicefsQuotaHandoffV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsBootstrapV: z.union([z.literal(0), z.literal(1)]).optional(),
  juicefsBootstrapConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  juicefsStorageIdentityHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  // Present on every current host beat (empty when no fence). Old agents may
  // omit it; that never clears an existing durable CP recovery incident.
  juicefsQuotaRecovery: z.array(JuicefsQuotaRecoverySignalBody).max(100).optional(),
  juicefsRootRecovery: z.array(JuicefsRootRecoverySignalBody).max(100).optional(),
  juicefsRootRecoveryIncident: JuicefsRootRecoveryIncidentBody.nullable().optional(),
  // Hidden Git bare repos are separately quota-repaired. A false/missing
  // manifest-complete signal forces CP's conservative all-project fallback.
  juicefsGitQuotaRecovery: z.array(JuicefsGitQuotaRecoverySignalBody).max(100).optional(),
  juicefsGitRecoveryManifestComplete: z.boolean().optional(),
  // Every current JuiceFS-capable host sends this bounded aggregate snapshot.
  // Absent is deliberately handled below as unavailable, never a stale
  // last-known-good metric.
  juicefsMetrics: JuicefsHeartbeatMetrics.optional(),
  // Sent on every heartbeat by gateway-capable agents. The handler explicitly
  // removes the metadata keys when this field is absent so an older/rolled
  // back agent cannot leave stale gateway activity looking current.
  sharedVolumeGatewayMetrics: SharedVolumeGatewayMetrics.optional(),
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
});

// The one block whose absence already means "unavailable".
//
// DELIBERATELY NOT sharedVolumeGatewayMetrics. That block's absence is the
// ROLLBACK signal — the handler clears the stored sample and its timestamp so a
// downgraded agent cannot leave stale gateway activity looking current — so
// dropping a malformed one would erase the last good sample and report a
// rollback that did not happen. hostSharedVolumeGatewayMetric.int.test.ts pins
// the opposite behaviour there on purpose: reject the beat, keep the sample.
// juicefsMetrics is the other way round; its own comment above says absent is
// handled "as unavailable, never a stale last-known-good metric", so dropping
// it loses nothing that was not already lost.
// casTierTotals is pure telemetry too: a malformed block skips that beat's
// sample, and the next well-formed cumulative beat carries everything it had.
const HEARTBEAT_TELEMETRY_KEYS = ['juicefsMetrics', 'casTierTotals'] as const;

/** One warning per key per host per interval — a 5s beat would otherwise log
 * 720 identical lines an hour, and the point is to be noticed, not buried. */
const telemetryDropLogged = new Map<string, number>();
const TELEMETRY_DROP_LOG_INTERVAL_MS = 5 * 60_000;

// The route and the executable Go-to-TS wire contract intentionally share the
// exact same strict parser. Unknown carrier keys must reject the entire beat.
//
// EXCEPT the telemetry blocks above. Requiring them outright is what took a
// whole host offline: every JuiceFS counter is absent at zero, the strict
// schema rejected the WHOLE beat with a 400, the host aged out to `lost`, and
// it lost every unrelated capability and all scheduling with it — for a
// gauge. The counters themselves now default to zero, but the blast radius
// was never the counters: ANY future shape disagreement in a block nobody
// schedules on would do the same thing again.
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

/** A carrier capability is deliberately a two-field tuple.  Accepting a
 * version without its exact non-secret identity (or a fingerprint without the
 * version) would let a partial rollout win the one formatter lease.  Absent
 * is the explicit old-host v0/null state and is always persisted as such. */
function validJuicefsBootstrapCapability(
  version: number | undefined,
  fingerprint: string | null | undefined,
): boolean {
  if ((version ?? 0) === 0) return fingerprint === undefined || fingerprint === null;
  return version === 1 && typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint);
}

const CompleteBody = z.object({
  commandId: z.string(),
  // A host may have completed a side effect but lost its own durable receipt
  // write/response boundary.  It reports retryable so the operation owner
  // queries the same host receipt; treating this as `failed` could revive a
  // detached attachment or roll back a successful delete.
  status: z.enum(['done', 'failed', 'retryable']),
  result: z.any().optional(),
  errorMessage: z.string().optional(),
  // Optional state changes the host agent reports back about a sandbox
  sandboxStateUpdate: z.object({
    sandboxId: z.string(),
    state: z.string(),
    internalIp: z.string().optional(),
    errorMessage: z.string().optional(),
    snapCaptureToken: z.string().min(1).max(80).optional(),
    // Per-attachment truth for drivers the control plane does not re-drive on a
    // plain start. JuiceFS replays entirely host-side, so without this the row
    // read `attached` whatever happened to the transport and a tenant whose
    // mount was dead had no way to learn it. Only these two states are
    // accepted: `pending` and `detaching` belong to the dispatcher and the
    // reconciler under their own epoch fence and are never written from here.
    volumeAttachments: z.array(z.object({
      attachmentId: z.string().min(1).max(80),
      attachEpoch: z.number().int().positive(),
      state: z.enum(['attached', 'failed']),
      error: z.string().max(1000).optional(),
    })).max(32).optional(),
  }).optional(),
});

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

// The absence protocol has a stricter envelope ceiling than generic host
// completions.  An over-limit envelope still has a trustworthy command binding
// (the global reader parsed it), so the collector records a bounded hash-only
// rejected disposition rather than handing the oversized result to its parser.
const JUICEFS_RECOVERY_ABSENCE_MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;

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
export async function readBoundedJsonBody(c: any): Promise<BoundedJsonBody> {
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
    return { ok: true, value: JSON.parse(text), rawBodyHash: hash.digest('hex'), byteLength: total };
  } catch (error: any) {
    return { ok: false, tooLarge: false, reason: String(error?.message ?? error) };
  }
}

// These host-self routes carry only durable authorization/accounting facts.
// S3 bytes, credentials and signed headers stay inside the loopback gateway.
const SharedVolumeRwGatewayIdentityBody = z.object({
  hostId: z.string().optional(),
  organizationId: z.string().min(1).max(160),
  volumeId: z.string().min(1).max(160),
  sandboxId: z.string().min(1).max(160),
  subpath: z.string().max(1024),
  attachmentId: z.string().min(1).max(160),
  capabilityGeneration: z.string().min(1).max(160),
  sessionId: z.string().min(1).max(160),
});
const SharedVolumeRwGatewayMutationBody = SharedVolumeRwGatewayIdentityBody.extend({
  spoolId: z.string().min(1).max(160),
  hostRequestId: z.string().min(1).max(160),
  operationId: z.string().min(1).max(160).optional(),
  reservationId: z.string().min(1).max(160).nullable().optional(),
});

type ReplayVolumeAttachment = {
  volumeId: string;
  type: 'local' | 'shared';
  // Backup completion persists the canonical driver rather than reducing all
  // Shared entries to their legacy object-FUSE default. Recovery uses this to
  // route a JuiceFS attachment through its separately fenced relocation path.
  driver: 'local' | 'object_fuse' | 'juicefs';
  mountPath: string;
  subpath: string;
  mode: 'rw' | 'ro';
};

function replayVolumeAttachmentManifest(value: unknown): ReplayVolumeAttachment[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: ReplayVolumeAttachment[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if ((row.type !== 'shared' && row.type !== 'local') || typeof row.volumeId !== 'string' || typeof row.mountPath !== 'string'
      || typeof row.subpath !== 'string' || (row.mode !== 'rw' && row.mode !== 'ro')) continue;
    // Old commands did not include a driver. Preserve their historical
    // local/object-FUSE interpretation while retaining an explicit JuiceFS
    // discriminator from new periodic backup captures.
    const driver = row.driver === 'local' || row.driver === 'object_fuse' || row.driver === 'juicefs'
      ? row.driver
      : (row.type === 'local' ? 'local' : 'object_fuse');
    if ((row.type === 'local' && driver !== 'local') || (row.type === 'shared' && driver === 'local')) continue;
    // A completion payload is host-adjacent input.  Keep this deliberately
    // conservative; the host agent repeats its stronger mount/subpath checks.
    if (!/^[A-Za-z0-9_-]+$/.test(row.volumeId) || !/^\/[^\0\n\r]{1,1023}$/.test(row.mountPath)
      || row.mountPath.includes('//') || row.mountPath.includes('/../') || row.mountPath.endsWith('/..')
      || row.subpath.startsWith('/') || row.subpath.includes('..') || row.subpath.includes('\\')) continue;
    const key = `${row.volumeId}\u0000${row.mountPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ volumeId: row.volumeId, type: row.type, driver, mountPath: row.mountPath, subpath: row.subpath, mode: row.mode });
  }
  return out;
}

function replaySharedAttachmentManifest(value: unknown): ReplayVolumeAttachment[] {
  return replayVolumeAttachmentManifest(value).filter((entry) => entry.type === 'shared');
}

/**
 * Recreate absent Shared Volume attachment rows after a same-sandbox restore.
 * The CP owns this truth: no host-local recovery file decides a tenant mount.
 * For restore-from-backup, an equal row from the old host is deliberately put
 * back to pending on the replacement host so it receives a new host-side FUSE
 * chain instead of looking deceptively attached forever.
 */
async function replaySharedAttachmentsFromManifest(
  hostId: string,
  sandboxId: string,
  manifestValue: unknown,
  forceRemount: boolean,
): Promise<string[]> {
  const desired = replaySharedAttachmentManifest(manifestValue);
  if (!desired.length) return [];
  return db.transaction(async (tx) => {
    const replayIds: string[] = [];
    const live = await tx.execute(sql`
      SELECT a.id, a.volume_id, a.mount_path, a.subpath, a.mode, a.host_id
        FROM ${volumeAttachments} a
        JOIN ${volumes} v ON v.id = a.volume_id
       WHERE a.sandbox_id = ${sandboxId}
         AND a.detached_at IS NULL
         AND v.deleted_at IS NULL
       FOR UPDATE OF a
    `) as Array<{ id: string; volume_id: string; mount_path: string; subpath: string; mode: 'rw' | 'ro'; host_id: string | null }>;
    const byMount = new Map(live.map((row) => [row.mount_path, row]));
    for (const entry of desired) {
      const current = byMount.get(entry.mountPath);
      if (current && (current.volume_id !== entry.volumeId || current.subpath !== entry.subpath || current.mode !== entry.mode)) {
        throw new Error(`volume restore attachment conflict at ${entry.mountPath}`);
      }
      if (current) {
        if (forceRemount || current.host_id !== hostId) {
          // Reuse the stable attachment id. A terminal historical command is
          // not a mount-generation fence; the dispatcher below admits a new
          // command after restore while still rejecting an unfinished one.
          await tx.update(volumeAttachments).set({
            hostId,
            state: 'pending',
            error: null,
            operationCommandId: null,
            attachedAt: null,
            updatedAt: new Date(),
          }).where(eq(volumeAttachments.id, current.id));
          replayIds.push(current.id);
        }
        continue;
      }
      // Verify the volume is still a live Shared Volume of this sandbox's org
      // before creating an active mount-path lease from historical metadata.
      const [volume] = await tx.select({ id: volumes.id }).from(volumes)
        .innerJoin(sandboxes, eq(sandboxes.id, sandboxId))
        .where(and(
          eq(volumes.id, entry.volumeId),
          eq(volumes.type, 'shared'),
          eq(volumes.orgId, sandboxes.orgId),
          isNull(volumes.deletedAt),
        )).limit(1);
      if (!volume) throw new Error(`Shared Volume ${entry.volumeId} is no longer available for restore`);
      const replayId = `vatt_${ulid()}`;
      try {
        await tx.insert(volumeAttachments).values({
          id: replayId,
          volumeId: entry.volumeId,
          sandboxId,
          hostId,
          mountPath: entry.mountPath,
          subpath: entry.subpath,
          mode: entry.mode,
          state: 'pending',
        });
      } catch (error) {
        // A live-attachment index collision here is a conflict with a row the
        // SELECT above could not see — most plainly an attachment at the same
        // mount path whose volume is soft-deleted, which the `v.deleted_at IS
        // NULL` join excludes while the index still counts it. Named as that
        // conflict rather than left as the driver's `duplicate key value
        // violates unique constraint "volume_attachments_…"`, which is an
        // internal schema identifier wherever it is rendered — the caller logs
        // `error.message` verbatim, and this function's other failure modes are
        // already plain sentences. The replay stays failed and retryable either
        // way; only what it says about itself changes.
        throw volumeAttachmentConflictError(error) ?? error;
      }
      replayIds.push(replayId);
    }
    return replayIds;
  });
}

/**
 * Dispatch create-time Shared Volume mounts only after the sandbox.create
 * completion committed its `running` state.  `volume.shared_attach` performs
 * a guest-vsock mount, so queuing it beside sandbox.create is a race: host
 * command delivery is deliberately parallel and the attach may otherwise run
 * before Cloud Hypervisor has a live guest.
 *
 * The attachment rows were admitted atomically with the sandbox row by
 * sandboxesRoute.  This function is the durable handoff: it runs from the
 * command-completion path (not an HTTP request worker), checks the committed
 * sandbox/volume state again, and creates exactly one host command per pending
 * attachment.  The command existence check is under an attachment-row lock so
 * a completion retry cannot enqueue a duplicate mount.
 */
async function enqueueCreateTimeSharedAttachments(hostId: string, sandboxId: string): Promise<number> {
  return dispatchPendingSharedVolumeAttachments({ hostId, sandboxId });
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
           (SELECT count(*)::int FROM sandboxes s
              WHERE s.template_id = t.id AND s.deleted_at IS NULL
                AND s.state IN ('running','provisioning','stopped','paused')) AS live_sbx,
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

// The directory a template's rootfs lives in, as the host names it in
// templatePresence: the path component right after `/templates/` in
// rootfs_path (`/var/platinum/data/templates/<dir>/rootfs.ext4` → `<dir>`).
// Empty when rootfs_path has no `/templates/` segment (legacy `/x/rootfs.ext4`
// fixtures), so callers can filter it out.
const templateDirFromRootfsPath = sql`split_part(split_part(rootfs_path, '/templates/', 2), '/', 1)`;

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
// So the CP remembers when each sandbox was last LISTED by its host, and when a
// host first started sending ownedSandboxes to this process. A candidate is a
// phantom only when it has been absent for PHANTOM_ABSENCE_MS of heartbeats, or
// has never been listed at all while the host has been reporting for that long
// (a VM whose process died before the CP ever saw it is still caught, one grace
// window later than before). In-memory on purpose: a CP restart forgets, and the
// first minute after boot reaps nothing — a fail-safe direction for a pass whose
// false positives kill live VMs.
export const PHANTOM_ABSENCE_MS = 60_000;
const ownedLastListedAt = new Map<string, number>();
const hostOwnedReportsSince = new Map<string, number>();
export function phantomsAfterSustainedAbsence(
  candidates: readonly string[], hostId: string, owned: readonly string[], now: number,
): string[] {
  for (const id of owned) ownedLastListedAt.set(id, now);
  if (!hostOwnedReportsSince.has(hostId)) hostOwnedReportsSince.set(hostId, now);
  const reportingSince = hostOwnedReportsSince.get(hostId)!;
  const out: string[] = [];
  for (const id of candidates) {
    const last = ownedLastListedAt.get(id);
    const absentFor = last === undefined ? now - reportingSince : now - last;
    if (absentFor >= PHANTOM_ABSENCE_MS) out.push(id);
  }
  // Bound the map: a fleet of ~30k sandboxes churning all day would otherwise
  // grow it without limit. Entries older than an hour are irrelevant to a 60 s
  // window and safe to drop; a dropped id falls back to the per-host clock.
  if (ownedLastListedAt.size > 100_000) {
    for (const [id, t] of ownedLastListedAt) if (now - t > 3_600_000) ownedLastListedAt.delete(id);
  }
  return out;
}
export function _resetPhantomTrackingForTests(): void { ownedLastListedAt.clear(); hostOwnedReportsSince.clear(); }

export const hostsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/register', async (c) => {
    const body = RegisterBody.parse(await c.req.json());
    if (!validJuicefsBootstrapCapability(body.juicefsBootstrapV, body.juicefsBootstrapConfigFingerprint)) {
      return c.json({ error: 'invalid JuiceFS bootstrap carrier capability' }, 400);
    }
    // The CP owns the observed-at timestamp. A heartbeat can refresh liveness
    // but cannot manufacture a post-roll registration generation for the
    // acceptance verifier.
    const registrationMetadata: Record<string, unknown> = { ...(body.metadata ?? {}) };
    registrationMetadata.juicefsQuotaHandoffV = body.juicefsQuotaHandoffV ?? 0;
    delete registrationMetadata.agentInstanceId;
    delete registrationMetadata.agentInstanceRegisteredAt;
    if (body.agentInstanceId) {
      registrationMetadata.agentInstanceId = body.agentInstanceId;
      registrationMetadata.agentInstanceRegisteredAt = new Date().toISOString();
    }
    const registrationMetadataUpdate = body.agentInstanceId
      ? sql`COALESCE(${hosts.metadata}, '{}'::jsonb) || ${JSON.stringify(registrationMetadata)}::jsonb`
      : sql`(COALESCE(${hosts.metadata}, '{}'::jsonb) - 'agentInstanceId' - 'agentInstanceRegisteredAt') || ${JSON.stringify(registrationMetadata)}::jsonb`;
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
      state: initialState,
      cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
      gpuTotal: body.gpuTotal,
      lastHeartbeat: new Date(),
      agentVersion: body.agentVersion,
      metadata: registrationMetadata as any,
      secretPolicyV:      body.secretsV           ?? 0,
      casTrashV:          body.casTrashV          ?? 0,
      sharedVolumeV:      body.sharedVolumeV      ?? 0,
      sharedVolumeConfigFingerprint: body.sharedVolumeConfigFingerprint ?? null,
      sharedVolumeWriteGatewayV: body.sharedVolumeWriteGatewayV ?? 0,
      sharedVolumeWriteGatewayFingerprint: body.sharedVolumeWriteGatewayFingerprint ?? null,
      juicefsVolumeV: body.juicefsVolumeV ?? 0,
      juicefsConfigFingerprint: body.juicefsConfigFingerprint ?? null,
      juicefsGitV: body.juicefsGitV ?? 0,
      juicefsSnapshotV: body.juicefsSnapshotV ?? 0,
      juicefsTransportClosureV: body.juicefsTransportClosureV ?? 0,
      juicefsUsageBatchV: body.juicefsUsageBatchV ?? 0,
      juicefsFileGatewayV: body.juicefsFileGatewayV ?? 0,
      juicefsTransportClosureBootId: body.juicefsTransportClosure?.bootId ?? null,
      juicefsTransportClosureAgentId: body.juicefsTransportClosure?.agentId ?? null,
      juicefsTransportClosureRootHostId: body.juicefsTransportClosure?.currentRootHostId ?? null,
      juicefsTransportClosurePreviousRootGeneration: body.juicefsTransportClosure?.sourcePreviousRootGeneration ?? body.juicefsTransportClosure?.previousRootGeneration ?? null,
      juicefsTransportClosureRootGeneration: body.juicefsTransportClosure?.sourceRootGeneration ?? body.juicefsTransportClosure?.rootGeneration ?? null,
      juicefsTransportClosureId: body.juicefsTransportClosure?.closureId ?? null,
      juicefsTransportClosureFleetDigest: body.juicefsTransportClosure?.fleetDigest ?? null,
      juicefsTransportClosureState: body.juicefsTransportClosure?.state ?? null,
      juicefsTransportClosureLocalMountGeneration: body.juicefsTransportClosure?.localMountGeneration ?? null,
      juicefsTransportClosureFilesystemUuid: body.juicefsTransportClosure?.filesystemUuid ?? null,
      juicefsTransportClosureActiveFence: body.juicefsTransportClosure?.activeFence ?? null,
      juicefsBootstrapV: body.juicefsBootstrapV ?? 0,
      juicefsBootstrapConfigFingerprint: body.juicefsBootstrapConfigFingerprint ?? null,
      juicefsStorageIdentityHash: body.juicefsStorageIdentityHash ?? null,
      provider:           body.provider           ?? '',
      providerInstanceId: body.providerInstanceId ?? '',
      providerRegion:     body.providerRegion     ?? '',
      providerId:         body.providerId         ?? null,
      family:             body.family             ?? '',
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
        // Same replace-on-register contract as the capability columns above.
        // The fingerprint is a non-secret hash of endpoint/region/bucket/prefix;
        // credentials are never accepted by this payload or persisted here.
        sharedVolumeV: body.sharedVolumeV ?? 0,
        sharedVolumeConfigFingerprint: body.sharedVolumeConfigFingerprint ?? null,
        sharedVolumeWriteGatewayV: body.sharedVolumeWriteGatewayV ?? 0,
        sharedVolumeWriteGatewayFingerprint: body.sharedVolumeWriteGatewayFingerprint ?? null,
        juicefsVolumeV: body.juicefsVolumeV ?? 0,
        juicefsConfigFingerprint: body.juicefsConfigFingerprint ?? null,
        juicefsGitV: body.juicefsGitV ?? 0,
        juicefsSnapshotV: body.juicefsSnapshotV ?? 0,
        juicefsTransportClosureV: body.juicefsTransportClosureV ?? 0,
        juicefsUsageBatchV: body.juicefsUsageBatchV ?? 0,
        juicefsFileGatewayV: body.juicefsFileGatewayV ?? 0,
        juicefsTransportClosureBootId: body.juicefsTransportClosure?.bootId ?? null,
        juicefsTransportClosureAgentId: body.juicefsTransportClosure?.agentId ?? null,
        juicefsTransportClosureRootHostId: body.juicefsTransportClosure?.currentRootHostId ?? null,
        juicefsTransportClosurePreviousRootGeneration: body.juicefsTransportClosure?.sourcePreviousRootGeneration ?? body.juicefsTransportClosure?.previousRootGeneration ?? null,
        juicefsTransportClosureRootGeneration: body.juicefsTransportClosure?.sourceRootGeneration ?? body.juicefsTransportClosure?.rootGeneration ?? null,
        juicefsTransportClosureId: body.juicefsTransportClosure?.closureId ?? null,
        juicefsTransportClosureFleetDigest: body.juicefsTransportClosure?.fleetDigest ?? null,
        juicefsTransportClosureState: body.juicefsTransportClosure?.state ?? null,
        juicefsTransportClosureLocalMountGeneration: body.juicefsTransportClosure?.localMountGeneration ?? null,
        juicefsTransportClosureFilesystemUuid: body.juicefsTransportClosure?.filesystemUuid ?? null,
        juicefsTransportClosureActiveFence: body.juicefsTransportClosure?.activeFence ?? null,
        juicefsBootstrapV: body.juicefsBootstrapV ?? 0,
        juicefsBootstrapConfigFingerprint: body.juicefsBootstrapConfigFingerprint ?? null,
        juicefsStorageIdentityHash: body.juicefsStorageIdentityHash ?? null,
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
      const promoted = await db.update(hosts).set({ state: 'ready' })
        .where(and(eq(hosts.id, id), sql`${hosts.state} NOT IN ('draining', 'quarantined')`))
        .returning({ id: hosts.id, state: hosts.state });
      if (promoted[0]) return c.json({ id, state: promoted[0].state });
      // Matched no row: the host is either absent or in an operator-set state.
      // This read feeds only the RESPONSE — the decision already happened
      // atomically above — so a stale value here cannot produce a wrong write.
      const [cur] = await db.select({ state: hosts.state })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (!cur) return c.json({ error: 'host not found' }, 404);
      console.log(`[hosts] ${id} self-reported ready; keeping operator-set state=${cur.state}`);
      return c.json({ id, state: cur.state, ignored: 'operator-set state preserved' });
    }
    await db.update(hosts).set({ state: body.state }).where(eq(hosts.id, id));
    return c.json({ id, state: body.state });
  })

  .post('/:id/heartbeat', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = parseHostHeartbeatBody(await c.req.json(), id);
    if (!validJuicefsBootstrapCapability(body.juicefsBootstrapV, body.juicefsBootstrapConfigFingerprint)) {
      return c.json({ error: 'invalid JuiceFS bootstrap carrier capability' }, 400);
    }
    // Detect the lost → ready transition BEFORE the UPDATE so we can record
    // a host_recovered event with the precise duration we were down. Read
    // before mutate; the timestamp comparison is on the freshly-updated row.
    const [prevStateRow] = await db.select({ state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, region: hosts.region, regionalCacheEnabled: hosts.regionalCacheEnabled })
      .from(hosts).where(eq(hosts.id, id)).limit(1);
    // Auto-revert from 'lost' on a fresh heartbeat. Reconciler step 0 flips
    // hosts.state → 'lost' after 5 min of silence; without this the operator
    // has to manually un-lost the host once it comes back. 'draining' and
    // 'quarantined' are operator-set states and stay sticky — only 'lost'
    // is automatic-and-thus-auto-revertable.
    const upd: any = {
      lastHeartbeat: new Date(),
      state: sql`CASE WHEN state = 'lost' THEN 'ready' ELSE state END`,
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

    if (body.agentVersion !== undefined) upd.agentVersion = body.agentVersion;

    // ── Shared Volume mount/config capability ────────────────────────────────
    // Dedicated columns because this signal must fall on rollback. A heartbeat
    // from an older agent omits both fields and atomically writes 0/NULL beside
    // last_heartbeat. Never put credentials or raw storage coordinates here.
    upd.sharedVolumeV = body.sharedVolumeV ?? 0;
    upd.sharedVolumeConfigFingerprint = body.sharedVolumeConfigFingerprint ?? null;
    upd.sharedVolumeWriteGatewayV = body.sharedVolumeWriteGatewayV ?? 0;
    upd.sharedVolumeWriteGatewayFingerprint = body.sharedVolumeWriteGatewayFingerprint ?? null;
    // Replace every beat so a host-agent rollback removes eligibility within
    // one heartbeat. Never add raw JuiceFS configuration to hosts.metadata.
    upd.juicefsVolumeV = body.juicefsVolumeV ?? 0;
    upd.juicefsConfigFingerprint = body.juicefsConfigFingerprint ?? null;
    upd.juicefsGitV = body.juicefsGitV ?? 0;
    upd.juicefsSnapshotV = body.juicefsSnapshotV ?? 0;
    upd.juicefsTransportClosureV = body.juicefsTransportClosureV ?? 0;
    // Replaced on every beat, never merged: rolling an agent BACK must withdraw
    // the capability on the next heartbeat, not linger until a redeploy.
    upd.juicefsUsageBatchV = body.juicefsUsageBatchV ?? 0;
    upd.juicefsFileGatewayV = body.juicefsFileGatewayV ?? 0;
    upd.juicefsTransportClosureBootId = body.juicefsTransportClosure?.bootId ?? null;
    upd.juicefsTransportClosureAgentId = body.juicefsTransportClosure?.agentId ?? null;
    upd.juicefsTransportClosureRootHostId = body.juicefsTransportClosure?.currentRootHostId ?? null;
    upd.juicefsTransportClosurePreviousRootGeneration = body.juicefsTransportClosure?.sourcePreviousRootGeneration ?? body.juicefsTransportClosure?.previousRootGeneration ?? null;
    upd.juicefsTransportClosureRootGeneration = body.juicefsTransportClosure?.sourceRootGeneration ?? body.juicefsTransportClosure?.rootGeneration ?? null;
    upd.juicefsTransportClosureId = body.juicefsTransportClosure?.closureId ?? null;
    upd.juicefsTransportClosureFleetDigest = body.juicefsTransportClosure?.fleetDigest ?? null;
    upd.juicefsTransportClosureState = body.juicefsTransportClosure?.state ?? null;
    upd.juicefsTransportClosureLocalMountGeneration = body.juicefsTransportClosure?.localMountGeneration ?? null;
    upd.juicefsTransportClosureFilesystemUuid = body.juicefsTransportClosure?.filesystemUuid ?? null;
    upd.juicefsTransportClosureActiveFence = body.juicefsTransportClosure?.activeFence ?? null;
    upd.juicefsBootstrapV = body.juicefsBootstrapV ?? 0;
    upd.juicefsBootstrapConfigFingerprint = body.juicefsBootstrapConfigFingerprint ?? null;
    upd.juicefsStorageIdentityHash = body.juicefsStorageIdentityHash ?? null;

    // Only stamp reported_at when this beat actually carried a measurement.
    // An agent that STOPS reporting must go stale (and be refused) rather than
    // keep a last-known-good free figure forever — the same failure mode the
    // cpu_used_pct `else delete` below exists to prevent.
    if (body.dataDiskFreeGb !== undefined && body.dataDiskTotalGb !== undefined) {
      upd.dataDiskFreeGb = body.dataDiskFreeGb;
      upd.dataDiskTotalGb = body.dataDiskTotalGb;
      upd.localVolumeAllocatedGb = body.localVolumeAllocatedGb ?? null;
      upd.dataDiskReportedAt = new Date();
    }

    // Live host-CPU%/load (one float each) — stashed in metadata to avoid a
    // schema migration while we shake the numbers out in prod. Move to
    // first-class columns once we wire alerting / scheduler-refusal on them.
    if (body.runnerKinds !== undefined || body.cpuUsedPct !== undefined || body.ioPressurePct !== undefined || body.memUsedPct !== undefined || body.loadAvg1 !== undefined || body.templatePresence !== undefined || body.warmedTemplates !== undefined || body.diskUsage !== undefined || body.cpuStealPct !== undefined || body.snapshotTemplates !== undefined || body.s3Configured !== undefined || body.regionalCache !== undefined || body.peering !== undefined || body.cpuModel !== undefined || body.cgroupIsolation !== undefined || body.sharedVolumeGatewayMetrics !== undefined || body.juicefsMetrics !== undefined || body.agentInstanceId !== undefined || body.snapRepushV !== undefined || body.chPrefaultHoleAware !== undefined) {
      const [cur] = await db.select({ md: hosts.metadata }).from(hosts).where(eq(hosts.id, id)).limit(1);
      const md: any = { ...(cur?.md ?? {}) };
      if (body.agentInstanceId !== undefined) md.agentInstanceId = body.agentInstanceId;
      if (body.s3Configured !== undefined) md.s3Configured = body.s3Configured;
      // Heartbeat-owned, and it must be able to go DOWN as well as up: a host
      // that stops advertising a runner has to stop attracting that runtime's
      // work. The merge below writes only what changed, so a stable value is a
      // no-op every beat.
      if (body.runnerKinds !== undefined) md.runnerKinds = body.runnerKinds;
      if (body.sharedVolumeGatewayMetrics !== undefined) {
        md.sharedVolumeGatewayMetrics = body.sharedVolumeGatewayMetrics;
        md.sharedVolumeGatewayMetricsAt = new Date().toISOString();
      }
      // Never retain a raw host object. Zod has already stripped this to the
      // bounded, field-by-field contract above; timestamp it separately so a
      // fresh heartbeat that stopped reporting JuiceFS remains unavailable.
      if (body.juicefsMetrics !== undefined) {
        md.juicefsMetrics = body.juicefsMetrics;
        md.juicefsMetricsAt = new Date().toISOString();
      }
      if (body.regionalCache !== undefined) {
        md.regionalCache = body.regionalCache;
        md.regionalCacheAt = new Date().toISOString();
      }
      // Host can re-push a stopped sandbox's memory image on request (snapRepush.ts).
      if (body.snapRepushV !== undefined) md.snapRepushV = body.snapRepushV;
      if (body.chPrefaultHoleAware !== undefined) md.chPrefaultHoleAware = body.chPrefaultHoleAware;
      if (body.peering !== undefined) {
        md.peering = body.peering;
        md.peeringAt = new Date().toISOString();
      }
      if (body.cpuModel     !== undefined) md.cpuModel     = body.cpuModel;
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
      if (body.templatePresence !== undefined) {
        md.templatePresence    = body.templatePresence;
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
      if (removed.length || Object.keys(changed).length) {
        let expr = sql`COALESCE(metadata, '{}'::jsonb)`;
        for (const k of removed) expr = sql`${expr} - ${k}::text`;
        if (Object.keys(changed).length) {
          expr = sql`${expr} || ${JSON.stringify(changed)}::jsonb`;
        }
        upd.metadata = expr;
      }
    }
    // Recovery admission needs a fresh authenticated observation, including an
    // explicit no-incident report. Omission is unknown, not healthy. Commit it
    // with this heartbeat's capability before intake takes the epoch lock.
    const recoveryIntake: JuicefsFilesystemRecoveryHeartbeatIntake = {
      rootIncidentReported: body.juicefsRootRecoveryIncident !== undefined,
      incident: body.juicefsRootRecoveryIncident ?? null,
      quotaSignals: (body.juicefsQuotaRecovery ?? []) as JuicefsQuotaRecoverySignal[],
      rootSignals: (body.juicefsRootRecovery ?? []) as JuicefsRootRecoverySignal[],
      gitSignals: (body.juicefsGitQuotaRecovery ?? []) as JuicefsGitQuotaRecoverySignal[],
      gitManifestComplete: body.juicefsGitRecoveryManifestComplete === true,
    };
    const rootObservation = {
      observedAt: new Date().toISOString(),
      reported: body.juicefsRootRecoveryIncident !== undefined,
      incident: body.juicefsRootRecoveryIncident ?? null,
    };
    upd.metadata = sql`${upd.metadata ?? sql`COALESCE(${hosts.metadata}, '{}'::jsonb)`}
      || ${JSON.stringify({ juicefsRootRecoveryObservation: rootObservation, juicefsQuotaHandoffV: body.juicefsQuotaHandoffV ?? 0,
        juicefsRecoveryIntake: { token: juicefsFilesystemRecoveryHeartbeatIntakeToken(recoveryIntake), completedToken: null } })}::jsonb`;
    await db.update(hosts).set(upd).where(eq(hosts.id, id));
    // Telemetry only: a failed tier-stats write must never fail the beat.
    if (body.casTierTotals && body.agentInstanceId) {
      await ingestHostCasTierTotals(id, body.agentInstanceId, body.casTierTotals)
        .catch((error: unknown) => console.warn(`[hosts] cas tier stats ingest failed for host ${id}: ${error instanceof Error ? error.message : 'unknown error'}`));
    }
    // Persist only the strict per-volume incident tuple. This runs after the
    // heartbeat itself commits its v0 capability, so the CP can never schedule
    // a newly-fenced host between signal receipt and writer admission lock.
    let recoveryIntakePersisted = true;
    try {
      if (body.juicefsRootRecoveryIncident) await recordJuicefsFilesystemRecoveryIncident(id, recoveryIntake.incident as JuicefsFilesystemRecoveryIncident);
      if (recoveryIntake.quotaSignals.length) await recordJuicefsQuotaRecoverySignals(id, recoveryIntake.quotaSignals);
      if (recoveryIntake.rootSignals.length) await recordJuicefsRootRecoverySignals(id, recoveryIntake.rootSignals);
      if (recoveryIntake.gitSignals.length) await recordJuicefsGitQuotaRecoverySignals(id, recoveryIntake.gitSignals, recoveryIntake.gitManifestComplete);
    } catch (error) {
      recoveryIntakePersisted = false;
      console.warn(`[juicefs] recovery heartbeat intake rejected for host ${id}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    // A successful helper call is not enough: an unaccepted child is a silent
    // no-op by design. Read back every declared identity and CAS only this
    // heartbeat's token complete before a round can use it.
    const recoveryIntakeCertified = recoveryIntakePersisted
      && await certifyJuicefsFilesystemRecoveryHeartbeatIntake(id, recoveryIntake)
        .catch((error: unknown) => { console.error(`[hosts] JuiceFS recovery intake certification failed: ${error instanceof Error ? error.message : 'unknown error'}`); return false; });
    // Root envelope and all bounded child inventories from this heartbeat are
    // now certified. Seal only this complete intake view; a root-only seal
    // could otherwise race its own quota/RO/Git declarations.
    if (recoveryIntakeCertified && (body.juicefsRootRecoveryIncident || body.juicefsQuotaRecovery?.length || body.juicefsRootRecovery?.length || body.juicefsGitQuotaRecovery?.length)) {
      await sealJuicefsFilesystemRecoveryRound()
        .catch(() => console.error('[hosts] JuiceFS recovery round seal failed'));
    }
    // Unlike ordinary diagnostic metadata, gateway telemetry must be able to
    // go DOWN on rollback. An older/rolled-back agent omits the optional
    // object, so remove the last sample and timestamp atomically. Guarding on
    // the same heartbeat-owned capability column prevents an overlapping
    // fresh v1 heartbeat from being erased after it has re-advertised v1.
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
    // the same shape as the sharedVolumeGatewayMetrics rollback below — which is
    // where the pattern came from.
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

    if (body.sharedVolumeGatewayMetrics === undefined) {
      await db.update(hosts).set({
        metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'sharedVolumeGatewayMetrics' - 'sharedVolumeGatewayMetricsAt'`,
      }).where(and(
        eq(hosts.id, id),
        eq(hosts.sharedVolumeWriteGatewayV, 0),
        // Once the rollback sample is gone, legacy heartbeats must not create
        // a second metadata UPDATE every five seconds forever.
        sql`${hosts.metadata} ? 'sharedVolumeGatewayMetrics'`,
      ));
    }
    // Same fail-closed replacement semantics as the capability columns. A
    // rollback or disabled service sends no snapshot, so clear the old sample
    // rather than making the admin health rail appear healthy indefinitely.
    if (body.juicefsMetrics === undefined) {
      await db.update(hosts).set({
        metadata: sql`COALESCE(metadata, '{}'::jsonb) - 'juicefsMetrics' - 'juicefsMetricsAt'`,
      }).where(and(
        eq(hosts.id, id),
        // The scalar was replaced by this exact heartbeat above. Keeping the
        // predicate tied to its advertised version prevents an older, delayed
        // beat from erasing a newer metric snapshot after a host-agent upgrade.
        eq(hosts.juicefsVolumeV, body.juicefsVolumeV ?? 0),
        sql`${hosts.metadata} ? 'juicefsMetrics'`,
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
    const merged = new Map<string, { disk?: any; cpu?: number; mem?: number; memLimit?: number | null; agent?: boolean; runtimeReady?: boolean | null; runtimeReason?: string | null }>();
    for (const s of body.sandboxDiskStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), disk: { totalBytes: s.totalBytes, availBytes: s.availBytes, usedPct: s.usedPct, at: statsAt } });
    for (const s of body.sandboxResStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), cpu: s.cpuUsageUsec, mem: s.memCurrentBytes, memLimit: s.memLimitBytes ?? null });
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
        sql`(${sid}, ${st.disk ? JSON.stringify(st.disk) : null}::jsonb, ${st.cpu ?? null}::bigint, ${st.mem ?? null}::bigint, ${st.memLimit ?? null}::bigint, ${st.agent ?? null}::boolean, ${st.runtimeReady ?? null}::boolean, ${st.runtimeReason ?? null}::text)`);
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
          FROM (VALUES ${sql.join(valuesSql, sql`, `)}) AS v(id, disk, cpu_usage, mem, mem_limit, agent, runtime_ready, runtime_reason)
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
        const arrLit = `{${owned.join(',')}}`;
        // failed-start is NOT live: the host already gave up on that VM (or
        // the phantom reaper marked it). Treating it as live kept a kernel-
        // panicked guest's CH+virtiofsd running for hours on a prod host.
        // The row stays for audit; only the VM gets reaped.
        const rows = await db.execute(sql`
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND host_id = ${id}
             AND deleted_at IS NULL
             AND state NOT IN ('deleted', 'failed-start')
        `);
        const live = new Set((rows as any[]).map(r => r.id));
        stale = owned.filter(sid => !live.has(sid));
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
            COALESCE(SUM(ram_mb), 0)::int  AS ram,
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
        reapSnapshots = reapDisk.filter(d => !hasSnapshotRows.has(d));
      }
    }
    // Chunk-warmer feed: which chunked templates should this host pre-fetch?
    //
    // Popularity filter: only pre-warm templates that are demonstrably USED.
    // A template counts as popular if any of:
    //   (a) at least one sandbox is currently active on it
    //       (running|provisioning|stopped|paused)
    //   (b) at least one sandbox was created from it in the last 7 days
    //       (including soft-deleted ones — recent activity counts)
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
      const [hostRow] = await db.select({ region: hosts.region, metadata: hosts.metadata })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (hostRow) {
        const md: any = hostRow.metadata ?? {};
        const presence = md?.templatePresence?.templates ?? [];
        const alreadyMaterialized = new Set<string>(
          (presence as any[]).filter(p => p.hasRootfs).map(p => p.name),
        );
        const alreadyWarmed = new Set<string>((md?.warmedTemplates as string[]) ?? []);
        const cand = await warmCandidates(hostRow.region);  // region-cached 60s (see below)
        for (const t of cand) {
          if (alreadyWarmed.has(t.id)) continue;
          // Popularity gate: skip unused templates.
          const liveSbx = Number(t.live_sbx ?? 0);
          const lastUsedMs = t.last_used ? new Date(t.last_used as any).getTime() : 0;
          const recent = lastUsedMs > Date.now() - 7 * 24 * 3600 * 1000;
          if (liveSbx === 0 && !recent) continue;
          // Pull the on-disk dir name out of rootfs_path so we can match
          // against the host's templatePresence heartbeat.
          const m = String(t.rootfs_path || '').match(/\/templates\/([^/]+)\/rootfs\.ext4$/);
          const dirName = m ? m[1] : null;
          if (dirName && alreadyMaterialized.has(dirName)) continue;
          warm.push({
            templateId:    t.id,
            manifestS3Key: t.manifest_s3_key,
            totalSizeBytes: Number(t.total_size_bytes ?? 0),
          });
          if (warm.length >= 8) break;
        }

        // Cross-host fast-resume pre-warming. For each stopped sandbox
        // in this host's region whose snap was uploaded to S3 within
        // the last 24 h, queue its rootfs + memory chunk manifests so
        // the existing casWarm goroutine pulls the chunks into this
        // host's /var/platinum/data/cas-chunks cache in the background.
        //
        // When a future cross-host /resume schedules this sandbox to
        // land here, the migration path's sandbox.fetch_snap command
        // hits the local chunk cache instead of S3 — drops kortix-class
        // 8 GiB resume from ~60 s cold to ~3-5 s warm. No host-agent
        // change needed: the warmer is namespace-agnostic; it warms
        // whatever manifest S3 key the CP hands it. Template chunks
        // and sandbox snap chunks share the global chunks/<sha>/
        // keyspace so dedup is automatic.
        //
        // Cost guardrails:
        //   - Skip the source host (it already has the chunks locally).
        //   - 24 h age cap — long-stopped sandboxes are probably
        //     abandoned; not worth the bandwidth.
        //   - Reuses the per-host 8-entry warm cap so this can't drown
        //     out the template warm path during a fresh-template burst.
        //   - Dedup via the existing warmedTemplates set: we tag each
        //     entry "snap:<sbx>:rootfs" / "snap:<sbx>:memory" so the
        //     warmer marks them done after one successful chunk-pull
        //     pass and we stop re-feeding them.
        if (warm.length < 8) {
          const alreadyWarmedAny = alreadyWarmed; // reuse local from template block
          const snapCands = await db.execute(sql`
            SELECT id,
                   snap_refs_rootfs_key, snap_refs_rootfs_size,
                   snap_refs_mem_key,    snap_refs_mem_size,
                   snap_refs_uploaded_at
              FROM ${sandboxes}
             WHERE state = 'stopped'
               AND deleted_at IS NULL
               AND host_id <> ${id}
               AND region = ${hostRow.region}
               AND snap_refs_rootfs_key IS NOT NULL
               AND snap_refs_mem_key    IS NOT NULL
               AND snap_refs_uploaded_at > NOW() - INTERVAL '24 hours'
             ORDER BY snap_refs_uploaded_at DESC
             LIMIT 16
          `) as any[];
          for (const s of snapCands) {
            // Two manifests per sandbox (rootfs + memory). Push them as
            // separate warm entries so a partial failure only blocks one.
            const rootTag = `snap:${s.id}:rootfs`;
            const memTag  = `snap:${s.id}:memory`;
            if (!alreadyWarmedAny.has(rootTag)) {
              warm.push({
                templateId:    rootTag,
                manifestS3Key: String(s.snap_refs_rootfs_key),
                totalSizeBytes: Number(s.snap_refs_rootfs_size ?? 0),
              });
              if (warm.length >= 8) break;
            }
            if (!alreadyWarmedAny.has(memTag)) {
              warm.push({
                templateId:    memTag,
                manifestS3Key: String(s.snap_refs_mem_key),
                totalSizeBytes: Number(s.snap_refs_mem_size ?? 0),
              });
              if (warm.length >= 8) break;
            }
          }
        }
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
      if (present.length) {
        const known = await db.execute(sql`
          SELECT DISTINCT CASE WHEN org_id IS NULL THEN name
                               ELSE lower(org_id) || '__' || name END AS dir
            FROM templates
          UNION
          SELECT DISTINCT ${templateDirFromRootfsPath} AS dir
            FROM templates
           WHERE ${templateDirFromRootfsPath} <> ''`);
        const keep = new Set((known as any[]).map((r: any) => r.dir));
        if (keep.size > 0) reapTemplates = present.filter(n => !keep.has(n));
      }
    } catch { reapTemplates = []; }

    // Snapshot-template keep-list. The host holds warm CH-snapshot dirs under
    // snapshot-templates/<name> (24-26 GB each: rootfs-template.ext4 +
    // memory-ranges). Only the ones the seed-baker actively wants alive
    // (static/dynamic pools + every stateful-<id> for a ready capture=stateful
    // template) are live; the rest are orphaned leftovers (retired warm pool,
    // deprecated stateful captures) that pin ~25 GB apiece forever — the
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
      if (present.length) {
        // Same two keys as the reap keep-set above: the dir a host actually
        // holds is the rootfs_path one, so a renamed template's manifest must be
        // reachable under that name too or its rootfs can never be evicted.
        const rows = await db.execute(sql`
          SELECT manifest_s3_key AS key,
                 CASE WHEN org_id IS NULL THEN name
                      ELSE lower(org_id) || '__' || name END AS dir,
                 ${templateDirFromRootfsPath} AS path_dir
            FROM templates
           WHERE state = 'ready' AND manifest_s3_key IS NOT NULL`);
        const byDir = new Map<string, string>();
        for (const r of rows as any[]) {
          if (!r.key) continue;
          if (r.dir) byDir.set(r.dir, r.key);
          if (r.path_dir) byDir.set(r.path_dir, r.key);
        }
        for (const n of present) {
          const k = byDir.get(n);
          if (k) templateManifests.push({ name: n, manifestS3Key: k });
        }
      }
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

    return c.json({
      ok: true, stale, reapDisk, reapSnapshots, reapTemplates, warm, keepSnapshots, templateManifests, peerGroups,
      // Omitted entirely (not `{}`) when we could not compute it: an empty map
      // is a POSITIVE assertion that nothing on this host has a binding, and
      // the host narrows its reconcile on it. Absent means "no opinion".
      ...(secretsEpochs === undefined ? {} : { secretsEpochs, secretsEpochsTruncated }),
      ...(regionalCacheConfig === undefined ? {} : { regionalCacheConfig }),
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
    const max = parseInt(c.req.query('max') ?? '8');

    // The claim is the ONLY thing that hands a command to a host — long-polling
    // below only decides WHEN to run it, never what it returns.
    const claim = () => claimHostCommands(id, max);

    const rows = await claim();
    if ((rows as any[]).length) return c.json(rows);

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
    if (waitMs === 0) return c.json(rows);

    // Never hold a request open while draining — the swap would sit behind it.
    if (waitsDisabled()) return c.json(rows);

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
          const woken = await waitForWork(id, waitMs, c.req.raw.signal);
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
          controller.enqueue(new TextEncoder().encode(JSON.stringify(out)));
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

  // Delivery receipt: the host-agent confirms it RECEIVED these commands.
  // Unacked commands get redelivered by the poll query above.
  .post('/:id/commands/ack', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = z.object({ ids: z.array(z.string()).max(64) }).parse(await c.req.json());
    if (body.ids.length) {
      await db.update(hostCommands).set({ ackedAt: new Date() }).where(and(
        inArray(hostCommands.id, body.ids),
        eq(hostCommands.hostId, id),
      ));
    }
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
  .post('/:id/evictable-stop-snaps', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({
      olderThanMin: z.number().int().min(5).max(60 * 24 * 30).default(180),
      limit: z.number().int().min(1).max(5000).default(500),
    }).parse(await c.req.json().catch(() => ({})));
    const rows = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${hostId} AND deleted_at IS NULL AND state = 'stopped'
         AND stopped_at IS NOT NULL
         AND stopped_at < now() - make_interval(mins => ${body.olderThanMin})
         AND snap_refs_uploaded_at IS NOT NULL
         AND (snap_refs_uploaded_at >= stopped_at OR snap_refs_capture_token = snap_capture_token)
         AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
         AND snap_refs_sidecar_key IS NOT NULL AND snap_refs_descriptor_key IS NOT NULL
         AND snap_refs_descriptor_etag IS NOT NULL AND snap_refs_bucket IS NOT NULL
         AND COALESCE(snap_refs_generation, '') <> ''
         AND COALESCE(snap_refs_mem_size, 0) > 0
       ORDER BY stopped_at ASC
       LIMIT ${body.limit}`) as any[];
    return c.json({ ids: rows.map((r) => r.id as string), olderThanMin: body.olderThanMin });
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
    const [origCmd] = await db.select().from(hostCommands)
      .where(and(eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId))).limit(1);

    // JuiceFS absence completions have their own atomic evidence transaction.
    // Keep this before the generic finished-at idempotency shortcut: the
    // collector must return the immutable first disposition for replays and
    // must never let a private host result enter host_commands.result.
    if (origCmd?.op === JUICEFS_RECOVERY_ABSENCE_COMMAND_OP) {
      const completion = await collectJuicefsRecoveryAbsenceCompletion({
        authenticatedHostId: hostId,
        commandId: body.commandId,
        status: body.status,
        result: read.byteLength > JUICEFS_RECOVERY_ABSENCE_MAX_ENVELOPE_BYTES ? undefined : body.result,
        rawResponseHash: read.rawBodyHash,
      });
      return c.json(completion);
    }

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
    if (origCmd?.finishedAt && !lateStop) {
      return c.json({ ok: true, duplicate: true });
    }
    if (lateStop) {
      console.warn(`[commands] late completion for finalized ${origCmd!.op} ${origCmd!.id} (${origCmd!.status} at ` +
        `${origCmd!.finishedAt?.toISOString()}) carries state=stopped for ${origCmd!.sandboxId} - applying if the row is still stopping`);
    }

    if (body.status === 'retryable') {
      // This status is only meaningful for the explicitly receipt-fenced
      // JuiceFS lifecycle family. Do not give generic sandbox commands a way
      // to skip their normal terminal transition.
      if (!origCmd || !origCmd.op.startsWith('volume.juicefs_')) {
        return c.json({ error: 'retryable completion is reserved for JuiceFS receipt-fenced commands' }, 400);
      }
      const [marked] = await db.update(hostCommands).set({
        status: 'retryable',
        // Host output at this point is specifically not a trustworthy durable
        // result. Store no result and a bounded taxonomy only.
        result: null,
        errorMessage: 'juicefs_completion_receipt_uncertain',
        finishedAt: new Date(),
        attempts: (origCmd.attempts ?? 0) + 1,
      }).where(and(
        eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId),
        sql`${hostCommands.finishedAt} IS NULL`,
      )).returning({ id: hostCommands.id });
      return c.json({ ok: true, retryable: true, duplicate: !marked });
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
        const { volumes } = await import('../db/schema');
        await db.update(volumes).set({ attachedTo: null, state: 'available' })
          .where(eq(volumes.attachedTo, u.sandboxId)).catch(() => {});
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent({
          hostId,
          sandboxId: u.sandboxId,
          kind: 'ch_died',
          severity: 'error',
          message: u.errorMessage ?? 'CH process exited unexpectedly',
          context: { synthetic: true },
        });
        console.warn(`[hosts] synthetic CH-death applied: ${u.sandboxId} → failed-start (host=${hostId})`);
      }
      return c.json({ ok: true, synthetic: true, applied: !!dead });
    }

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
    // bad image ref / boot-test fail / EPERM / ENOSPC). This is DELIBERATELY decoupled
    // from hostCommandPolicy.maxAttempts (kept at 1) so the reconciler's
    // visibility-timeout reaper can't re-enqueue a build that's merely PAUSED-for-boots
    // and STILL RUNNING → two builds racing one rootfs write.
    const isBuild = isBuildOp(origCmd?.op);
    const buildTerminal = isBuild && body.status === 'failed'
      && isTerminalBuildFailure(body.errorMessage, (body.result as any)?.buildLogs);
    const snapshotStartRetryRefs = body.status === 'failed'
      ? retryableSnapshotStartRefs(origCmd?.op, body.errorMessage, origCmd?.payload, body.result)
      : null;
    const effMaxAttempts = isBuild ? BUILD_MAX_ATTEMPTS
      : snapshotStartRetryRefs ? 2
      : (origCmd?.maxAttempts ?? 1);
    const attemptsAfter = (origCmd?.attempts ?? 0) + 1;
    // A benign failure means the command's subject is already gone (box
    // stopped/deleted between enqueue and execution) — there is nothing a
    // retry can do except send the host another no-op and log another failure.
    // Now that retries actually execute (the 2026-08-21 id-rotation fix), a
    // benign backup failure burned its whole budget in ~2s, tripling the
    // cmd_failed noise the benign classifier exists to suppress.
    const benignFailure = body.status === 'failed'
      && isBenignCommandFailure(origCmd?.op, body.errorMessage);
    const willRetry = body.status === 'failed' && !!origCmd
      && attemptsAfter < effMaxAttempts && !buildTerminal && !benignFailure;
    let staleSnapshotStartCompletion = false;
    let snapshotEpochMismatch: SnapshotEpochMismatch | null = null;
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
          const [latestStart] = await tx.select({ id: hostCommands.id }).from(hostCommands)
            .where(and(
              eq(hostCommands.sandboxId, origCmd.sandboxId),
              eq(hostCommands.op, 'sandbox.start'),
            )).orderBy(sql`${hostCommands.createdAt} DESC`, sql`${hostCommands.id} DESC`).limit(1);
          if (!owner || owner.deletedAt || owner.hostId !== hostId || owner.state !== 'starting' ||
              latestStart?.id !== body.commandId ||
              !snapshotStartRefsUnchanged(snapshotStartRetryRefs, owner) ||
              !snapshotRefsFreshForStop(owner)) {
            staleSnapshotStartCompletion = true;
            return false;
          }
        }
        const command = await tx.update(hostCommands).set({
          id: retryId,
          status: 'pending',
          pickedAt: null,
          ackedAt: null,   // fresh delivery cycle — the retry must be re-acked
          attempts: attemptsAfter,
          errorMessage: body.errorMessage,
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
        )).returning({ id: hostCommands.id });
        if (!command.length) return false;

        // A volume attachment/snapshot stores the command id as its operation
        // generation fence. Rotating only host_commands strands the owner on
        // the vanished id, so its reconciler can never observe the retry's
        // terminal result. Move every exact owner pointer in this transaction:
        // the old generation and new generation are never visible separately.
        await tx.update(volumeAttachments).set({
          operationCommandId: retryId,
          updatedAt: new Date(),
        }).where(eq(volumeAttachments.operationCommandId, body.commandId));
        await tx.update(volumes).set({
          snapshotOperationRunId: retryId,
        }).where(eq(volumes.snapshotOperationRunId, body.commandId));
        return true;
      });
      // A concurrent completion may have finalized or already rotated the old
      // id after our initial read. Acknowledge that stale report without waking
      // the host or moving an owner fence a second time.
      if (!rotated && !staleSnapshotStartCompletion) return c.json({ ok: true, duplicate: true });
      if (!rotated) {
        console.warn(`[hosts] declined stale snapshot-start retry ${body.commandId}: sandbox lifecycle or immutable refs changed`);
      } else {
        wakeHost(hostId);
        console.log(`[hosts] auto-retry cmd ${body.commandId} → ${retryId} op=${origCmd!.op} attempt=${attemptsAfter}/${effMaxAttempts} reason=${body.errorMessage}`);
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
            kind: isBuild ? 'build_retry' : 'cmd_retry', severity: 'warn',
            message: isBuild
              ? `${origCmd!.op}: transient build failure — retry ${attemptsAfter}/${effMaxAttempts}`
              : `${origCmd!.op}: failed — retry ${attemptsAfter}/${effMaxAttempts}: ${(body.errorMessage ?? 'no error message').slice(0, 200)}`,
            context: { commandId: retryId, retriedFrom: origCmd!.id, op: origCmd!.op, attempt: attemptsAfter, maxAttempts: effMaxAttempts, reason: (body.errorMessage ?? '').slice(0, 300),
              ...(resumedSnapshotIdentity(body.result)?.from ? { resumedFrom: resumedSnapshotIdentity(body.result)!.from } : {}) },
          });
        }
        return c.json({ ok: true, retry: true, attempts: attemptsAfter });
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
    let sandboxStateUpdateCausallyOwned = false;
    // Set inside the transaction, read after it: the committed transition (for
    // the waiters' event) and the row the completion locked (for the audit).
    let appliedStateRow: { state: string } | undefined;
    let lockedSandboxRow: typeof sandboxes.$inferSelect | undefined;
    const rebuildVolumeGraphOps = new Set([
      'sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.start',
      'sandbox.resume', 'sandbox.resize_boot', 'sandbox.unarchive',
    ]);
    await db.transaction(async (tx) => {
      // Conditional finalize: WHERE finished_at IS NULL closes the race two
      // concurrent duplicate completes could win past the early check above —
      // only the first finalizes; the loser sees 0 rows and skips all side
      // effects (capacity release, volume detach, webhooks).
      // The command finalize and the sandbox row lock are independent and go
      // out together — one round trip instead of two on every completion. The
      // lock lands EARLIER in the transaction than before (ahead of the Local
      // Volume capacity release below), which is the lifecycle order the
      // comment at the lock's use site asks for: sandbox first, then
      // attachment rows. A duplicate completion locks the row for a moment
      // and returns; the transaction ends and releases it.
      const lockSandboxId = body.sandboxStateUpdate?.sandboxId ?? null;
      const [finalized, lockedRows] = await Promise.all([
        tx.update(hostCommands).set({
          status: body.status,
          result: body.result,
          errorMessage: body.errorMessage,
          finishedAt: new Date(),
          attempts: attemptsAfter,
        }).where(and(
          eq(hostCommands.id, body.commandId),
          eq(hostCommands.hostId, hostId),
          sql`${hostCommands.finishedAt} IS NULL`,
        )).returning({ id: hostCommands.id }),
        lockSandboxId
          ? tx.select().from(sandboxes).where(eq(sandboxes.id, lockSandboxId)).limit(1).for('update')
          : Promise.resolve([] as Array<typeof sandboxes.$inferSelect>),
      ]);
      if (!finalized.length && !lateStop) { duplicateRace = true; return; }

      // Local Volume capacity is released HERE, not when the delete was
      // requested. Until the host confirms the sparse file is gone, the disk
      // is still holding those bytes, so the row keeps counting against both
      // the organization aggregate and the host's free-space admission. A
      // delete storm therefore cannot hand out capacity nothing has freed.
      if (origCmd?.op === 'volume.delete' && body.status === 'done') {
        const deletedVolumeId = (origCmd.payload as any)?.volumeId;
        if (typeof deletedVolumeId === 'string' && deletedVolumeId) {
          await tx.update(volumes).set({ deletionCompletedAt: new Date(), deletionError: null })
            .where(and(eq(volumes.id, deletedVolumeId), sql`${volumes.deletionCompletedAt} IS NULL`));
          await tx.delete(localVolumeQuotaReservations)
            .where(eq(localVolumeQuotaReservations.volumeId, deletedVolumeId));
        }
      }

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
      // back (the sandbox.snapshot insert has its own dynamic imports too). This
      // block is the only piece of pure, statically-imported, two-statement DB
      // work in that tail — replayVolumeAttachmentManifest is a local function —
      // so it is the only one that can join the transaction without dragging a
      // network call or a lazy module load inside a held row lock.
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
          // Preserve metadata only.  Volume data remains in its own backing
          // system and is never copied into sandbox backups.
          backupUpd.backupVolumeAttachmentManifest =
            replayVolumeAttachmentManifest((origCmd.payload as any)?.volumeAttachmentManifest);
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

      // Lifecycle routes take the sandbox lock before touching attachment
      // rows. Preserve that global order here too: completion used to update
      // create-time Local attachments first and then the sandbox, which could
      // deadlock against restore/clone admission (sandbox -> attachments).
      let lockedSandbox: typeof sandboxes.$inferSelect | undefined;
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
          const [latestStart] = await tx.select({ id: hostCommands.id }).from(hostCommands)
            .where(and(
              eq(hostCommands.sandboxId, body.sandboxStateUpdate.sandboxId),
              eq(hostCommands.op, 'sandbox.start'),
            )).orderBy(sql`${hostCommands.createdAt} DESC`, sql`${hostCommands.id} DESC`).limit(1);
          staleSnapshotStartCompletion = !lockedSandbox || !!lockedSandbox.deletedAt || lockedSandbox.state !== 'starting' ||
            (!!origCmd.sandboxId && origCmd.sandboxId !== body.sandboxStateUpdate.sandboxId) ||
            latestStart?.id !== body.commandId;
        }
        sandboxStateUpdatePlacementOwned = lockedSandbox?.hostId === hostId;
        sandboxStateUpdateCausallyOwned = sandboxStateUpdatePlacementOwned
          && !staleSnapshotStartCompletion
          && (origCmd?.op !== 'sandbox.stop'
            || lockedSandbox?.state === 'stopping'
            || lockedSandbox?.state === 'migrating');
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
        }).where(eq(hosts.id, hostId));
      }

      if (body.sandboxStateUpdate && sandboxStateUpdateCausallyOwned) {
        const u = body.sandboxStateUpdate;
        const upd: any = { state: u.state };
        if (u.internalIp) upd.internalIp = u.internalIp;
        if (u.errorMessage) upd.errorMessage = u.errorMessage;
        // Recoverable resize failure. A failed sandbox.resize_boot would otherwise
        // strand the sandbox in failed-start (un-startable) even though its disk +
        // stop-snap are intact on the host. Revert to the pre-resize size (stashed
        // by /resize in metadata.resize_prev) and 'stopped' so /start resumes the
        // intact snap at the old size, or the user can retry. Rewriting u.state to
        // 'stopped' here lets the existing logic below release the (new) capacity
        // and skip the volume-detach. Gated on the resize_boot op → zero effect on
        // create/start/stop/delete/archive failures.
        if (u.state === 'failed-start' && origCmd?.op === 'sandbox.resize_boot') {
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
        // The guest runs again, so the disk moves on from the stop the refs were
        // published under. Mark that epoch consumed: 'ran:<token>' never equals
        // snap_capture_token, and the snap-refs POST will not re-bind it if the
        // upload for that stop lands later. A crash converged to stopped /
        // failed-start then falls back to the stopped_at time fence, as before.
        if (u.state === 'running') upd.snapRefsCaptureToken = sql`'ran:' || ${sandboxes.snapCaptureToken}`;
        // error_message describes the latest failed transition, not permanent
        // sandbox identity. In particular /start uses a preserved duplicate-IP
        // refusal to avoid the same host on the next retry; once a start works,
        // retaining that marker would cause a later stop/start to migrate for a
        // conflict that no longer exists. host_events remains the audit history.
        if (u.state === 'running') upd.errorMessage = null;
        if (u.state === 'running' && origCmd?.op === 'sandbox.create') {
          // Local disks in sandbox.create are mounted before the host reports
          // running. Publish their attachment row and the legacy single-attach
          // projection together with that causal completion, never at request
          // admission time.
          // Two independent writes, one round trip: pipelined on the
          // transaction's connection (postgres.js), same commit either way.
          await Promise.all([
            tx.execute(sql`
              UPDATE ${volumeAttachments} a
                 SET state = 'attached',
                     attached_at = COALESCE(a.attached_at, NOW()),
                     updated_at = NOW(),
                     error = NULL
                FROM ${volumes} v
               WHERE a.volume_id = v.id
                 AND a.sandbox_id = ${u.sandboxId}
                 AND a.state = 'pending'
                 AND a.detached_at IS NULL
                 AND v.type = 'local'
            `),
            tx.update(volumes).set({ state: 'attached', attachedAt: new Date() }).where(and(
              eq(volumes.attachedTo, u.sandboxId),
              eq(volumes.type, 'local'),
            )),
          ]);
        }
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
            const { finalizeInterval, isComputeState, noteDeferredSettlement } = await import('../billingFinalize');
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
          if (sbx?.hostId) await releaseCapacity(sbx.hostId, sbx.cpu, sbx.ramMb, sbx.diskGb, sbx.gpus ?? 0, tx);
          // A deleted VM has no future replay target. An INITIAL create that
          // never ran must also release the volume leases admitted with that
          // create. A failed start/resume is different: failed-start remains a
          // recoverable lifecycle state in this API, so its desired Local and
          // Shared attachments must survive for the retry.
          const failedInitialCreate = u.state === 'failed-start' && origCmd?.op === 'sandbox.create';
          if (u.state === 'deleted' || failedInitialCreate) {
            await tx.update(volumes).set({ attachedTo: null, state: 'available' })
              .where(eq(volumes.attachedTo, u.sandboxId));
            // Every live LOCAL/OBJECT_FUSE attachment lease must become
            // terminal with the VM. Restricting this to pending rows left
            // create-time Local rows as active ghosts after failed boot/
            // deletion, permanently blocking reuse of their mount path.
            //
            // JuiceFS is deliberately excluded (driver IS DISTINCT FROM
            // 'juicefs' below): a sandbox delete never asks the host to run
            // volume.juicefs_detach, so the host keeps the attachment state
            // file, virtiofsd export, and cross-host RW marker live on the
            // shared filesystem. Tombstoning the row here would make the CP
            // believe the volume is free while the host still holds it,
            // which then makes every future DELETE /v1/volumes/:id dispatch
            // straight into a host-side "active attachment" refusal with no
            // CP row left to explain or clear it. See the JuiceFS branch
            // below for what happens to these rows instead.
            await tx.execute(sql`
              UPDATE ${volumeAttachments}
                 SET state = ${u.state === 'deleted' ? 'detached' : 'failed'},
                     error = ${u.state === 'deleted' ? null : 'initial sandbox creation failed before volume attachment completed'},
                     detached_at = NOW(),
                     updated_at = NOW()
               WHERE sandbox_id = ${u.sandboxId}
                 AND detached_at IS NULL
                 AND driver IS DISTINCT FROM 'juicefs'
                 AND (${u.state === 'deleted'} OR state = 'pending')
            `);
            if (u.state === 'deleted') {
              // Leave every live JuiceFS attachment row live (detached_at
              // stays NULL), which keeps DELETE /v1/volumes/:id's own
              // "no live attachments" check correctly refusing the volume
              // delete instead of silently permitting one whose host
              // residue is still live (see volumes.ts, the JuiceFS delete
              // route's `live` query). Pair it with a durable operation
              // that is ALREADY `uncertain` + `manual_required_at` set, so
              // the admin resolve escape hatch
              // (POST /v1/admin/juicefs/operations/:id/resolve) has
              // something to act on: `resume` re-drives a real host-side
              // detach on a fresh host, `abandon` marks the CP side
              // detached (for exactly this case: a detach whose sandbox is
              // already deleted) while stating that host residue may
              // remain.
              const orphaned = await tx.select({
                id: volumeAttachments.id,
                volumeId: volumeAttachments.volumeId,
                hostId: volumeAttachments.hostId,
                mountPath: volumeAttachments.mountPath,
                attachEpoch: volumeAttachments.attachEpoch,
                orgId: volumes.orgId,
                generation: volumes.generation,
              }).from(volumeAttachments).innerJoin(volumes, eq(volumes.id, volumeAttachments.volumeId))
                .where(and(
                  eq(volumeAttachments.sandboxId, u.sandboxId),
                  eq(volumeAttachments.driver, 'juicefs'),
                  isNull(volumeAttachments.detachedAt),
                ));
              for (const a of orphaned) {
                // Deterministic per attachment: a duplicate host report for
                // the same delete must not mint a second stranded operation.
                const idempotencyKey = `sandbox-deleted:${a.id}`;
                const request = { volumeId: a.volumeId, sandboxId: u.sandboxId, mountPath: a.mountPath };
                await tx.insert(juicefsVolumeOperations).values({
                  id: `jfop_${ulid()}`,
                  orgId: a.orgId,
                  kind: 'detach',
                  idempotencyKey,
                  requestHash: sha256hex(canonicalJson(request)),
                  expected: {
                    ...request,
                    attachmentId: a.id,
                    volumeGeneration: a.generation,
                    attachEpoch: a.attachEpoch,
                    reason: 'sandbox_deleted_without_detach',
                  },
                  volumeId: a.volumeId,
                  attachmentId: a.id,
                  hostId: a.hostId,
                  state: 'uncertain',
                  manualRequiredAt: new Date(),
                  error: 'sandbox deleted before a JuiceFS detach was ever issued; host-side attachment state may still be live',
                }).onConflictDoNothing({
                  target: [juicefsVolumeOperations.orgId, juicefsVolumeOperations.kind, juicefsVolumeOperations.idempotencyKey],
                });
              }
            }
          } else if (u.state === 'failed-start' && origCmd) {
            // `attached` described the previous CH graph.  A failed start can
            // clean up the host's partial attachment metadata before a later
            // retry succeeds, so leaving the CP row attached makes it invisible
            // to the pending-only dispatcher forever.  Stable attachment ids
            // survive; only the operation generation is rearmed.
            //
            // Fence on both the attachment and sandbox's CURRENT host. A late
            // source-host completion after relocation must not disturb the
            // target's attachment generation. Local and in-flight detach/hot-
            // attach rows are deliberately outside this Shared+attached update.
            await rearmAttachedSharedVolumeAttachments(tx, {
              sandboxId: u.sandboxId,
              hostId,
              createdBefore: origCmd.createdAt,
              error: SHARED_ATTACHMENT_REPLAY_ERROR,
            });
          }
        }
        // DESTROY(host-reports-deleted): UNSAFE, tracked. Any host-reported
        // state='deleted' becomes a tombstone here, with no RESTORABLE check.
        if (u.state === 'deleted') upd.deletedAt = new Date();
        if (u.state === 'archived' && origCmd?.op === 'sandbox.archive') {
          const r = (body.result ?? {}) as any;
          if (r.s3Bucket) upd.archiveS3Bucket = r.s3Bucket;
          if (r.s3Key)    upd.archiveS3Key    = r.s3Key;
          if (r.s3ETag)   upd.archiveS3Etag   = r.s3ETag;
          if (typeof r.sizeBytes === 'number') upd.archivedSizeBytes = r.sizeBytes;
        }
        // FMEA G2/C5 split-brain guard: a late start/resume completion must not
        // write 'running' (+ this host's IP) onto a row that has since moved to
        // another host. Scenario: a migrate whose target-start exceeded the 30s
        // waitState rolled back to the source (host_id → source), but the target
        // CH later finishes booting and posts 'running' here → two live CH for
        // one row. Guard run-transitions on the row STILL being on the reporting
        // host; if it moved, the stale completion is dropped (0 rows updated).
        // Every running transition is host-authoritative, not only start and
        // resume. A late clone/restore/restore-from-backup completion from a
        // previous placement must never resurrect that host onto a row that
        // has already moved elsewhere.
        const runGuarded = u.state === 'running';
        const stopGuarded = u.state === 'stopped' && origCmd?.op === 'sandbox.stop';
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
        const conds = [eq(sandboxes.id, u.sandboxId)];
        if (runGuarded || stopGuarded) conds.push(eq(sandboxes.hostId, hostId));
        if (stopCausalGuard) conds.push(inArray(sandboxes.state, ['stopping', 'migrating']));
        if (deletedClobberGuard) conds.push(sql`${sandboxes.deletedAt} IS NULL`);
        const updWhere = conds.length === 1 ? conds[0] : and(...conds);
        const appliedState = await tx.update(sandboxes).set(upd).where(updWhere)
          .returning({ id: sandboxes.id, orgId: sandboxes.orgId, state: sandboxes.state });
        appliedStateRow = appliedState[0];
        // The command row is still finalized above, but every effect below
        // (capacity release, billing flush, attachment replay, webhooks) belongs
        // to the state transition.  A stale stop that lost the causal guard must
        // not double-release capacity merely because its guarded UPDATE matched
        // zero rows.
        if (!appliedState.length) return;
        // PER-ATTACHMENT TRUTH FOR A DRIVER THE CONTROL PLANE DOES NOT RE-DRIVE.
        //
        // `failed` here is written with detached_at LEFT NULL, which is a new
        // meaning for that state: failed in place, still holding its mount
        // path. Every previous writer of `failed` also stamped detached_at,
        // which drops the row out of the sandbox manifest — so an attachment
        // could only ever be `failed` and invisible, and the tenant met a dead
        // mount with the API still reporting `attached`.
        //
        // Fenced three ways: to this host's own sandbox (the enclosing causal
        // guard), to the exact attach epoch the host published, and to rows
        // that are currently attached-or-failed. A `pending` or `detaching` row
        // belongs to the dispatcher and the reconciler and is never touched
        // from here, so a late start completion cannot resurrect or stomp a
        // newer attach session.
        for (const report of body.sandboxStateUpdate?.volumeAttachments ?? []) {
          await tx.update(volumeAttachments).set({
            state: report.state,
            error: report.state === 'failed' ? (report.error ?? 'the volume transport could not be republished into this guest') : null,
            updatedAt: new Date(),
          }).where(and(
            eq(volumeAttachments.id, report.attachmentId),
            eq(volumeAttachments.sandboxId, u.sandboxId),
            eq(volumeAttachments.hostId, hostId),
            eq(volumeAttachments.attachEpoch, report.attachEpoch),
            isNull(volumeAttachments.detachedAt),
            inArray(volumeAttachments.state, ['attached', 'failed']),
          ));
        }
        const rearmSharedGraph = sandboxStateUpdatePlacementOwned
          && !!origCmd
          && rebuildVolumeGraphOps.has(origCmd.op)
          && body.status === 'done'
          && body.sandboxStateUpdate?.state === 'running'
          && !!origCmd.sandboxId;
        if (rearmSharedGraph) {
          // A successful start/restore replaces the CH device graph. Commit
          // that fact and its durable Shared-mount replay work atomically: a
          // CP crash after publishing `running` must leave pending rows that
          // the reconciler can dispatch, never `attached` rows for devices the
          // new graph does not contain. The helper independently fences both
          // the sandbox and attachment to this host and excludes attachments
          // created after the lifecycle command was admitted.
          await rearmAttachedSharedVolumeAttachments(tx, {
            sandboxId: origCmd!.sandboxId!,
            hostId,
            createdBefore: origCmd!.createdAt,
            error: null,
          });
        }
        // The transition UPDATE above returned the row; the webhook fan-out
        // needs only its org. One round trip less between "host says running"
        // and "state = running" — at 14 ms to Frankfurt that is the whole
        // budget of a warm exec, and the same row was just locked and written.
        webhookSbxRow = { orgId: appliedState[0].orgId };
      }
    });
    if (duplicateRace) return c.json({ ok: true, duplicate: true });
    // The transaction above is COMMITTED. Anyone holding a request open for
    // this command (waitForCommand) or for this sandbox's state (maybeWait)
    // can re-read now instead of on their next poll tick — sandboxEvents.ts.
    notifyCommand(body.commandId);
    const changedSandboxId = body.sandboxStateUpdate?.sandboxId ?? origCmd?.sandboxId ?? null;
    if (changedSandboxId) notifySandbox(changedSandboxId, appliedStateRow);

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

    // Shared Volume handoff is intentionally after the completion transaction:
    // the host must observe a committed running row before it receives a
    // vsock-dependent attach command.  Restore paths first materialize any
    // missing metadata from their snapshot/backup manifest; clone/fork already
    // admitted pending rows alongside the child sandbox row.
    const replayVolumeOps = new Set([
      'sandbox.create', 'sandbox.clone', 'sandbox.restore', 'sandbox.restore_from_backup',
      'sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.unarchive',
    ]);
    if (origCmd && replayVolumeOps.has(origCmd.op) && body.status === 'done'
        && sandboxStateUpdatePlacementOwned
        && body.sandboxStateUpdate?.state === 'running' && origCmd.sandboxId) {
      try {
        if ((origCmd.op === 'sandbox.restore' || origCmd.op === 'sandbox.restore_from_backup')
            && (origCmd.payload as any)?.volumeAttachmentsPreAdmitted !== true) {
          // Rolling-upgrade compatibility for commands admitted by an older
          // control plane. Current restore routes create fresh pending rows in
          // the same transaction as the restore command, so replaying again
          // here would supersede that generation after the sandbox is already
          // visible as running.
          await replaySharedAttachmentsFromManifest(
            hostId,
            origCmd.sandboxId,
            (origCmd.payload as any)?.volumeAttachmentManifest,
            // Both restore implementations replace/rebuild the CH device
            // graph. A row that still says attached on the same host is desired
            // metadata, not proof that the new guest has a live virtio-fs
            // device; force it back through the attach command.
            true,
          );
        }
        await enqueueCreateTimeSharedAttachments(hostId, origCmd.sandboxId);
      } catch (error: any) {
        console.error(`[hosts] could not replay shared attachments for ${origCmd.sandboxId}: ${error?.message ?? error}`);
        // Keep desired attachment rows pending and retryable. In particular,
        // never terminalize every pending row on the sandbox here: that can
        // include Local attachments and unrelated concurrent hot-attaches.
        // The next successful lifecycle completion/reconciler pass retries
        // Shared rows that still have no command for their attachment id.
      }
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
        || (isBuildOp(origCmd.op) && isTenantBuildFault(body.errorMessage, buildLogs));
      const deferredDelete = isDeferredDeleteFailure(origCmd.op, body.errorMessage);
      recordHostEvent({
        hostId,
        sandboxId: origCmd.sandboxId,
        kind: benign || deferredDelete ? 'cmd_failed_benign' : 'cmd_failed',
        severity: benign || deferredDelete ? 'warn' : 'error',
        message: `${origCmd.op}: ${body.errorMessage ?? 'no error message'}`,
        context: { commandId: origCmd.id, op: origCmd.op, attempts: attemptsAfter, errorMessage: body.errorMessage, benign: benign || deferredDelete, deferredDelete },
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
        const { invalidateSbx } = await import('./sandboxes');
        invalidateSbx(origCmd.sandboxId);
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
        const { fireWebhook } = await import('../webhookEmitter');
        fireWebhook(webhookSbxRow.orgId, 'sandbox.state_updated', {
          sandbox_id: body.sandboxStateUpdate.sandboxId,
          state: body.sandboxStateUpdate.state,
          internal_ip: body.sandboxStateUpdate.internalIp,
        });
      } catch {}
    }

    // sandbox.backup's own result columns are written INSIDE the finalize
    // transaction above, not here — see the note there for the 2026-08-29
    // duplicate-claim window that separating the two commits opened.
    //
    // sandbox.snapshot completion: INSERT the snapshots row here, in the
    // complete handler, so the API timeout path can't lose the result.
    // The /snapshot POST handler waits up to 60-180 s for done, but kortix
    // 8 GiB snapshots can take 80-90 s. Old bug: API timed out → returned
    // 504 → never INSERTed the snapshots row → on-disk snapshot existed
    // but couldn't be restored (DB had no manifest entry). Now the row
    // appears as soon as the host-agent reports success, regardless of
    // whether the original HTTP request is still waiting.
    if (origCmd?.op === 'sandbox.snapshot' && origCmd.sandboxId && body.status === 'done') {
      const r = (body.result ?? {}) as any;
      const payload = (origCmd.payload ?? {}) as any;
      const snapId = payload.snapshotId as string | undefined;
      if (snapId) {
        const { snapshots } = await import('../db/schema');
        const { sign: sigSign } = await import('../snapshotSig');
        const manifestHash = String(r.manifestHash ?? '');
        const sizeBytes = r.sizeBytes ?? 0;
        const envelope = manifestHash
          ? sigSign({
              v: 1, sandbox_id: origCmd.sandboxId, snapshot_id: snapId,
              manifest_hash: manifestHash, size_bytes: sizeBytes,
              ts: Math.floor(Date.now() / 1000),
            })
          : null;
        // ON CONFLICT DO NOTHING: the /snapshot handler may have INSERTed
        // already if it managed to complete before timeout.
        await db.insert(snapshots).values({
          id: snapId,
          sandboxId: origCmd.sandboxId,
          manifestKey: r.path ?? `local://${origCmd.sandboxId}/${snapId}`,
          manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
          sizeBytes,
          uniqueBytes: r.sizeBytes ?? 0,
          volumeAttachmentManifest: replayVolumeAttachmentManifest(payload.volumeAttachmentManifest),
        }).onConflictDoNothing();
      }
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
        .where(and(eq(templates.id, boundTemplateId!), ne(templates.state, 'deprecated')))
        .returning({ id: templates.id });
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
          const { fireWebhook } = await import('../webhookEmitter');
          const [t] = await db.select().from(templates).where(eq(templates.id, boundTemplateId!)).limit(1);
          if (t?.orgId) fireWebhook(t.orgId, 'template.state_updated', {
            template_id: boundTemplateId, state: isDone ? 'ready' : 'failed', image: t.image,
          });
          // Stateful lifecycle: a REBUILD of a capture='stateful' template makes
          // its existing warm snapshot stale — forks would keep serving the OLD
          // rootfs (caught live 2026-06-10: a fixed template's forks still ran
          // the broken build). Drop the snapshot on every host and re-capture.
          if (isDone && t?.capture === 'stateful') {
            const { invalidateStatefulSnapshot } = await import('../seedBaker');
            void invalidateStatefulSnapshot(t.id).catch((e: any) =>
              console.warn(`[stateful] snapshot invalidation for ${t.id}: ${e?.message ?? e}`));
          }
        } catch {}
      }
    }

    return c.json({ ok: true });
  })

  // Host-local Shared Volume RW gateway. All routes are host-self bound; the
  // body cannot substitute the identity authenticated by the host credential.
  .post('/:id/shared-volume-rw/open', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = z.object({ hostId: z.string().optional(), organizationId: z.string().min(1).max(160), volumeId: z.string().min(1).max(160), sandboxId: z.string().min(1).max(160), subpath: z.string().max(1024), attachmentId: z.string().min(1).max(160), capabilityFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await openSharedVolumeWriteGateway({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway open', code: error?.code ?? 'shared_volume_gateway_open_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/activate', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayIdentityBody.parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await activateSharedVolumeWriteGateway({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway activation', code: error?.code ?? 'shared_volume_gateway_activate_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/reserve', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayMutationBody.extend({
        kind: z.enum(['put', 'copy', 'delete', 'multipart_create', 'multipart_upload_part', 'multipart_complete', 'multipart_abort']),
        objectKey: z.string().min(1).max(1024), sourceKey: z.string().min(1).max(1024).optional(),
        requestedBytes: z.number().int().nonnegative(), requestedObjectDelta: z.number().int().nonnegative(),
        virtualUploadId: z.string().min(1).max(160).optional(), partNumber: z.number().int().min(1).max(10_000).optional(), providerInflight: z.boolean().optional(),
        completionParts: z.array(z.object({ partNumber: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(256) })).min(1).max(10_000).optional(),
        existingBytes: z.number().int().nonnegative().optional(), existingObject: z.boolean().optional(),
      }).parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await reserveSharedVolumeGatewayMutation({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway reservation', code: error?.code ?? 'shared_volume_gateway_reserve_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/commit', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayMutationBody.extend({
        operationId: z.string().min(1).max(160), actualBytesDelta: z.number().int(), actualObjectDelta: z.number().int(), providerRequestId: z.string().max(512).optional(), providerEvidence: z.boolean().optional(), virtualUploadId: z.string().min(1).max(160).optional(),
      }).parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await commitSharedVolumeGatewayMutation({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway commit', code: error?.code ?? 'shared_volume_gateway_commit_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/abort', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayMutationBody.extend({ operationId: z.string().min(1).max(160), ambiguous: z.boolean().optional(), providerNotApplied: z.boolean().optional() }).parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await abortSharedVolumeGatewayMutation({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway abort', code: error?.code ?? 'shared_volume_gateway_abort_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/recover', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayIdentityBody.extend({ spoolId: z.string().min(1).max(160).optional() }).parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json({ operations: await recoverSharedVolumeGatewayMutation({ ...body, hostId }) });
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway recovery', code: error?.code ?? 'shared_volume_gateway_recover_failed' }, error?.status ?? 400); }
  })
  .post('/:id/shared-volume-rw/close', async (c) => {
    const hostId = c.req.param('id'); const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    try {
      const body = SharedVolumeRwGatewayIdentityBody.parse(await c.req.json());
      if (body.hostId && body.hostId !== hostId) return c.json({ error: 'body host id does not match authenticated host' }, 403);
      return c.json(await closeSharedVolumeWriteGateway({ ...body, hostId }));
    } catch (error: any) { return c.json({ error: error?.message ?? 'invalid gateway close', code: error?.code ?? 'shared_volume_gateway_close_failed' }, error?.status ?? 400); }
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
    }).parse(await c.req.json());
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
             build_phase = COALESCE(${body.phase ?? null}, build_phase)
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
    // JuiceFS rides this endpoint rather than a new one. A host→CP route that
    // is not in hostConfinement.ts ALLOWED 403s silently, and this route is
    // already there; its contract — "this stop/start did something to the
    // guest's memory or transport that the tenant will notice and nothing else
    // records" — is exactly what the two new causes are. The cause picks the
    // event kind, so they never land as prefault_ram_discarded.
    // snapshot-state-quarantined rides the same map for the same reason: the
    // host changed the sandbox's snapshot state underneath the tenant, and this
    // route is already allowed.
    const JUICEFS_CAUSES: Record<string, { kind: 'juicefs_memory_image_discarded' | 'juicefs_transport_poisoned' | 'snapshot_state_quarantined' | 'wedged_stop_memory_image_discarded' | 'stop_meta_recovered'; severity: 'warn' | 'error'; message: string }> = {
      'juicefs-device-unplug-unproven': {
        kind: 'juicefs_memory_image_discarded', severity: 'warn',
        message: 'guest RAM discarded on stop — the sandbox\'s JuiceFS virtio-fs device could not be proven removed from the guest before the snapshot, and a memory image that still carries one restores a mount that never answers. The disk is intact and the next start cold-boots; process state is lost',
      },
      'juicefs-guest-no-verdict': {
        kind: 'juicefs_memory_image_discarded', severity: 'warn',
        message: 'guest RAM discarded on stop — the guest gave no verdict on its JuiceFS mount, so its virtio-fs transport is already wedged and the memory image would restore the same dead mount. The disk is intact and the next start cold-boots; process state is lost',
      },
      'juicefs-transport-poisoned': {
        kind: 'juicefs_transport_poisoned', severity: 'error',
        message: 'the restored guest held a dead virtio-fs binding for its JuiceFS volume and could not be made to re-probe it. The memory image has been DISCARDED so the next start cold-boots with the disk intact; the attachment is failed in place until then',
      },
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
    const juicefs = body?.cause ? JUICEFS_CAUSES[body.cause] : undefined;
    const cause = juicefs ? body!.cause! : (body?.cause === 'unpatched-ch' ? 'unpatched-ch' : 'prefault-timeout');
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
    if (juicefs) {
      recordHostEvent({
        hostId, sandboxId: sbxId, kind: juicefs.kind, severity: juicefs.severity,
        message: detail ? `${juicefs.message} (${detail})` : juicefs.message,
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
        const [src] = await db.select({ family: hostsTable.family, region: hostsTable.region })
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
        const peers = await db.select({
          id: hostsTable.id,
          region: hostsTable.region,
          lastHeartbeat: hostsTable.lastHeartbeat,
          metadata: hostsTable.metadata,
        })
          .from(hostsTable)
          .where(and(
            eq(hostsTable.family, src.family),
            eq(hostsTable.region, src.region),
            ne(hostsTable.id, hostId),
            eq(hostsTable.state, 'ready'),
          ));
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
    if (!body || typeof body.snapVersion !== 'number') {
      return c.json({ error: 'snapVersion required' }, 400);
    }
    // Don't accept arrivals for versions older than the current sandbox
    // version — that peer warmed a stale snap (sandbox /stopped again
    // before the warm finished) and isn't a fast-resume candidate.
    const [sbx] = await db.select({ snapVersion: sandboxes.snapVersion })
      .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    if (body.snapVersion < Number(sbx.snapVersion)) {
      return c.json({ ok: true, ignored: 'stale snap_version', current: sbx.snapVersion, arrived: body.snapVersion });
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
    // cost the others their credentials.
    const orgIds = Array.from(new Set(sbxRows.map((r) => r.orgId)));
    const suspended = new Set<string>(
      orgIds.length
        ? (await db.select({ orgId: orgSuspensions.orgId }).from(orgSuspensions)
            .where(and(inArray(orgSuspensions.orgId, orgIds), gt(orgSuspensions.expiresAt, now)))).map((r) => r.orgId)
        : [],
    );

    const liveIds = Array.from(sbxMap.keys());
    const bindingRows = liveIds.length ? await db.select({
      id: sandboxSecretBindings.id, sandboxId: sandboxSecretBindings.sandboxId,
      orgId: sandboxSecretBindings.orgId, secretId: sandboxSecretBindings.secretId,
      envName: sandboxSecretBindings.envName, placeholder: sandboxSecretBindings.placeholder,
      revokedAt: sandboxSecretBindings.revokedAt,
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
        allow: s.allow ?? [], headers: s.headers ?? [], onEcho: s.onEcho, deletedAt: s.deletedAt,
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
