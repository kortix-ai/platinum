// Cross-host sandbox migration.
//
// Mechanism (works for sim multi-host on same physical box and for real cluster):
//   1. If sandbox is running, queue sandbox.stop on the source host. Wait for
//      state='stopped' (existing pauseAndSave path — produces stop-snap on disk).
//   2. Copy /var/platinum/data/vms/<id>/ from source.dataRoot → target.dataRoot.
//      • Same physical box: cp -a --reflink=auto (instant on XFS).
//      • Different boxes: rsync -a -e ssh source:.../vms/<id>/ target_ip:.../vms/.
//   3. UPDATE sandboxes SET host_id = target.id.
//   4. Queue sandbox.start on the target host. Wait for state='running'.
//   5. Cleanup source's vms/<id>/ dir (best-effort).
//
// State machine: running → migrating → starting → running. (Or stopped if user
// passed `keep_stopped=true`.)

import { db } from './db/client';
import { sandboxes, hosts, hostCommands, templates } from './db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { enqueueHostCommand, stageCloneBudgetS } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { publicRegionForDatacenter } from './regions';
import { requiredSecretPolicyVForSandbox } from './scheduler';
import { guestKernelCompatible } from './guestKernel';
import { finalizeInterval, isComputeState, noteDeferredSettlement } from './billingFinalize';
import { GENERAL_POOL } from './hostPools';
import { cpuFeaturesCompatReason } from './cpuFeatures';

type MigrateOpts = {
  targetHostId: string; keepStopped?: boolean;
  /** Drain, rebalance: a box that its owner started since the pass listed it is left alone. */
  onlyStopped?: boolean;
  /**
   * The start claim the caller holds on the stopped box (/resume). The move
   * takes the row over from it in one statement, so nobody can start the box
   * between the two. The claim's token stays the row's until the move ends.
   */
  claim?: { state: 'starting' | 'unarchiving'; token: string };
  /**
   * Awaited after the host pointer flips to the target and before the start
   * there (only when the box was running and keepStopped is not set). A throw
   * rolls the migration back like any other failure.
   */
  beforeStart?: (targetHostId: string) => Promise<void>;
  /**
   * The caller starts the box on the target next (/resume). The source keeps its
   * copy until the target reports it running, and a start that fails there puts
   * the box back on the source (relocationOrigin.ts), instead of this migration
   * deleting the source's directory before anything has tried to restore it.
   * Moves with no start behind them (drain, rebalance) release the source here.
   */
  keepSourceUntilRunning?: boolean;
};

// Cross-host S3 restore is safe only when every object is bound to one
// immutable generation descriptor. Legacy rows intentionally remain nullable
// during a rolling host-agent upgrade, but they must use the source-host
// transfer path: treating their mutable fixed S3 keys as a complete snapshot
// reintroduces the rootfs/RAM/sidecar mixing race the descriptor closes.
type ImmutableResumeRefs = {
  snapRefsRootfsKey?: string | null;
  snapRefsRootfsSize?: number | null;
  snapRefsMemKey?: string | null;
  snapRefsMemSize?: number | null;
  snapRefsSidecarKey?: string | null;
  snapRefsSidecarSize?: number | null;
  snapRefsBucket?: string | null;
  snapRefsDescriptorKey?: string | null;
  snapRefsDescriptorEtag?: string | null;
  snapRefsGeneration?: string | null;
  /** The generation whose memory image archiveMemoryDrop.ts dropped (hasDiskOnlyImmutableResumeRefs). */
  snapRefsMemDroppedGen?: string | null;
};

/**
 * The S3 refs describe the CURRENT stop, so a start or relocation may hand them
 * to a host. A stop's upload is asynchronous: a start issued before it lands
 * still sees the previous generation's refs next to the new stop's capture
 * token, and those must not ride along (the host would resume the older
 * generation, a silent rollback to before the last stop).
 *
 * Identity first: the refs POST records the stop epoch it published under
 * (snap_refs_capture_token), and a matching snap_capture_token means these are
 * that stop's refs no matter how often stopped_at was restamped since. The
 * reconciler restamps stopped_at when it converges a start that never ran,
 * which on the time predicate alone voided the snapshot of every such box.
 * Once the guest runs again the column reads 'ran:<token>' and never matches.
 *
 * Time is the fallback for rows the column cannot vouch for (older hosts post
 * no token; refs published before the column existed): the upload landed at or
 * after the stop.
 */
export function snapRefsFreshForCurrentStop(row: {
  snapRefsUploadedAt: Date | null;
  stoppedAt: Date | null;
  snapRefsCaptureToken?: string | null;
  snapCaptureToken?: string | null;
}): boolean {
  if (row.snapRefsCaptureToken && row.snapCaptureToken && row.snapRefsCaptureToken === row.snapCaptureToken) return true;
  return !!(row.snapRefsUploadedAt && (!row.stoppedAt || row.snapRefsUploadedAt >= row.stoppedAt));
}

export function hasCompleteImmutableResumeRefs(refs: ImmutableResumeRefs): boolean {
  const generation = refs.snapRefsGeneration ?? '';
  if (!/^\d{10,16}-[0-9a-f]{32}$/.test(generation)) return false;
  const generationPath = `/generations/${generation}/`;
  const keys = [
    refs.snapRefsRootfsKey,
    refs.snapRefsMemKey,
    refs.snapRefsSidecarKey,
    refs.snapRefsDescriptorKey,
  ];
  if (keys.some((key) => typeof key !== 'string' || !key.includes(generationPath))) return false;
  if (!refs.snapRefsDescriptorKey!.endsWith('/resume-v2.json')) return false;
  if (!refs.snapRefsBucket || !refs.snapRefsDescriptorEtag) return false;

  const boundedPositiveInt = (value: number | null | undefined, max: number) =>
    Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= max;
  return boundedPositiveInt(refs.snapRefsRootfsSize, 256 * 1024 ** 3)
    && boundedPositiveInt(refs.snapRefsMemSize, 64 * 1024 ** 3)
    && boundedPositiveInt(refs.snapRefsSidecarSize, 16 * 1024 ** 2);
}

/**
 * A DISK-ONLY generation: complete immutable refs whose memory image was
 * dropped ON PURPOSE (archiveMemoryDrop.ts, flags.archive_drop_memory), so a
 * restore rebuilds the rootfs and the stop metadata and cold-boots the disk.
 *
 * Explicit, not "complete minus memory": the drop records the generation it
 * dropped from (snap_refs_mem_dropped_gen), and the shape holds only while that
 * equals snap_refs_generation with the memory pointer absent. Refs that merely
 * lack a memory key stay INCOMPLETE and restore from nothing but a tarball. A
 * later stop's refs name a new generation and void the shape with no write.
 * Everything a cold boot reads — descriptor with etag, rootfs, sidecar, bucket,
 * all under one generation, bounded sizes — is checked exactly as
 * hasCompleteImmutableResumeRefs checks it; host-agent's
 * validateDiskOnlyResumeRefsEnvelope is the same rule at the host boundary.
 *
 * Not a memory resume: every caller that needs RAM (migrate, relocation, the
 * start's snapRefs, the wedged-VMM exit) keeps asking hasCompleteImmutableResumeRefs,
 * which this shape fails.
 */
export function hasDiskOnlyImmutableResumeRefs(refs: ImmutableResumeRefs): boolean {
  const generation = refs.snapRefsGeneration ?? '';
  if (!/^\d{10,16}-[0-9a-f]{32}$/.test(generation)) return false;
  if (refs.snapRefsMemDroppedGen !== generation) return false;
  if ((refs.snapRefsMemKey ?? '') !== '') return false;
  if (Number(refs.snapRefsMemSize ?? 0) !== 0) return false;
  const generationPath = `/generations/${generation}/`;
  const keys = [refs.snapRefsRootfsKey, refs.snapRefsSidecarKey, refs.snapRefsDescriptorKey];
  if (keys.some((key) => typeof key !== 'string' || !key.includes(generationPath))) return false;
  if (!refs.snapRefsDescriptorKey!.endsWith('/resume-v2.json')) return false;
  if (!refs.snapRefsBucket || !refs.snapRefsDescriptorEtag) return false;
  const boundedPositiveInt = (value: number | null | undefined, max: number) =>
    Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= max;
  return boundedPositiveInt(refs.snapRefsRootfsSize, 256 * 1024 ** 3)
    && boundedPositiveInt(refs.snapRefsSidecarSize, 16 * 1024 ** 2);
}

/** Either shape a refs restore can rebuild an archived box from: a memory resume, or a disk-only cold boot. */
export function hasRestorableImmutableResumeRefs(refs: ImmutableResumeRefs): boolean {
  return hasCompleteImmutableResumeRefs(refs) || hasDiskOnlyImmutableResumeRefs(refs);
}

/**
 * The agent-facing snapRefs payload for a row, or null when the refs must not
 * be handed to a host.
 *
 * Both gates, never one: COMPLETE (the immutable v2 envelope — every key under
 * one generation, a descriptor with its etag, bounded sizes) and CURRENT for
 * this stop. A host given a stale set resumes the previous generation, which is
 * a silent rollback to before the last stop; given an incomplete one it can mix
 * rootfs, RAM and sidecar from different pauses, the race the descriptor exists
 * to close.
 *
 * Extracted so the migrate fast path and sandbox.unarchive cannot drift: an
 * unarchive that hands over refs the migrate gate would have refused is the
 * same bug, reached from a different door.
 */
export function snapRefsPayloadFor(row: ImmutableResumeRefs & {
  snapRefsUploadedAt: Date | null;
  stoppedAt: Date | null;
  snapRefsCaptureToken?: string | null;
  snapCaptureToken?: string | null;
}): Record<string, unknown> | null {
  if (!hasCompleteImmutableResumeRefs(row)) return null;
  if (!snapRefsFreshForCurrentStop(row)) return null;
  return {
    rootfsManifestKey: row.snapRefsRootfsKey, rootfsSizeBytes: row.snapRefsRootfsSize ?? 0,
    memManifestKey: row.snapRefsMemKey, memSizeBytes: row.snapRefsMemSize ?? 0,
    sidecarS3Key: row.snapRefsSidecarKey ?? '', sidecarSizeBytes: row.snapRefsSidecarSize ?? 0,
    s3Bucket: row.snapRefsBucket ?? '', descriptorKey: row.snapRefsDescriptorKey ?? '',
    descriptorETag: row.snapRefsDescriptorEtag ?? '', generation: row.snapRefsGeneration ?? '',
    captureToken: row.snapCaptureToken ?? '',
  };
}

/**
 * The snapRefs a sandbox.unarchive carries: the memory resume when the refs are
 * complete (snapRefsPayloadFor), else the DISK-ONLY generation when the memory
 * image was dropped (hasDiskOnlyImmutableResumeRefs), else null and the host
 * restores the tarball.
 *
 * The disk-only payload has no memory pointer at all and says so with
 * diskOnly: true. The host (unarchive_disk_only.go) then materializes the rootfs
 * and the stop metadata as a disk-only stop, and the start cold-boots it. The
 * same freshness gate applies: a disk-only set from a previous stop would be a
 * silent rollback of the disk.
 *
 * Only an unarchive may carry it. A sandbox.start, a migrate or a relocation
 * needs a memory image and keeps asking snapRefsPayloadFor.
 */
export function unarchiveSnapRefsPayloadFor(row: ImmutableResumeRefs & {
  snapRefsUploadedAt: Date | null;
  stoppedAt: Date | null;
  snapRefsCaptureToken?: string | null;
  snapCaptureToken?: string | null;
}): Record<string, unknown> | null {
  const full = snapRefsPayloadFor(row);
  if (full) return full;
  if (!hasDiskOnlyImmutableResumeRefs(row)) return null;
  if (!snapRefsFreshForCurrentStop(row)) return null;
  return {
    rootfsManifestKey: row.snapRefsRootfsKey, rootfsSizeBytes: row.snapRefsRootfsSize ?? 0,
    sidecarS3Key: row.snapRefsSidecarKey ?? '', sidecarSizeBytes: row.snapRefsSidecarSize ?? 0,
    s3Bucket: row.snapRefsBucket ?? '', descriptorKey: row.snapRefsDescriptorKey ?? '',
    descriptorETag: row.snapRefsDescriptorEtag ?? '', generation: row.snapRefsGeneration ?? '',
    captureToken: row.snapCaptureToken ?? '',
    diskOnly: true,
  };
}

/**
 * The whole sandbox.unarchive payload for a row: the tarball key, the refs
 * (unarchiveSnapRefsPayloadFor), and for a disk-only restore the box's shape,
 * which the host uses only where the archived stop-meta predates it.
 */
export function unarchivePayloadFor(id: string, row: Parameters<typeof unarchiveSnapRefsPayloadFor>[0] & {
  archiveS3Key?: string | null; cpu?: number | null; ramMb?: number | null; vsockCid?: number | null;
}): Record<string, unknown> {
  const snapRefs = unarchiveSnapRefsPayloadFor(row);
  return {
    sandboxId: id, s3Key: row.archiveS3Key ?? undefined,
    ...(snapRefs ? { snapRefs } : {}),
    ...(snapRefs?.diskOnly ? {
      ...(row.cpu ? { cpu: row.cpu } : {}),
      ...(row.ramMb ? { ramMb: row.ramMb } : {}),
      ...(row.vsockCid ? { vsockCid: row.vsockCid } : {}),
    } : {}),
  };
}

// Minimal host shape the compatibility check needs.
// `pool` is optional so a caller that only knows the snapshot fields still
// type-checks; absent reads as 'general' (src/hostPools.ts).
export type CompatHost = { id: string; family: string | null; region: string | null; metadata: unknown; pool?: string | null };

// Migration compatibility predicate — the single source of truth for "will CH
// restore a snapshot from `src` on `tgt`?". Returns null if compatible, else a
// human-readable refusal reason. Used by the migrate gate AND by drain target
// selection so they never disagree.
//
// CH's --restore needs the destination to satisfy what the snapshot baked in:
//   1. CPUID subset check at VCPU init  — fails across vendors/microarchs.
//   2. KVM_SET_TSC_KHZ to the source TSC — failed (EINVAL) across different TSC
//      clocks on TSC-scaling-less CPUs (Haswell).
//   3. PCI/MMIO BAR layout               — failed across different host
//      physical-address widths (DeviceManager AllocateBars).
//   4. complete guest memory at snapshot — an ondemand-restored VM's pages must
//      be faulted in before it can be re-snapshotted.
// Constraints 2–4 are the EVC layer, now shipped fleet-wide: the CH
// SetTscKhz-EINVAL patch (0002) + clocksource=kvm-clock (2); max_phys_bits=39
// pin (3); the CH background-prefault patch (0003) + snapshot-safety gate (4).
// 2026-06-14: verified an E5-2620v3 @2.40GHz/46-bit VM live-migrates to an
// E3-1231v3 @3.40GHz/39-bit host and back, time correct, data intact.
//
// With EVC handling 2–4, the ONLY remaining hard requirement is (1): same CPU
// VENDOR + MICROARCH. So we key on microarch — derived from family
// (lower(<vendor>-<microarch>-<region>)) by stripping the host's KNOWN region
// suffix (region can contain a hyphen, e.g. "fr-par", so strip by region, never
// split on '-'). This ALLOWS same-microarch cross-DC / cross-clock pairs (e.g.
// intel-haswell-fr-par ↔ intel-haswell-waw-3) and still REFUSES a real
// vendor/microarch mismatch (intel↔amd) that CH's CPUID check would reject.
//
// An EMPTY family means "this host has not been classified", NOT "this host is
// compatible with everything", and the two readings are not close: family exists
// precisely because waw-3 Haswell → pt-h1 Epyc failed at first VCPU init with
// CpuidCheckCompatibility (2026-05-28, schema.ts hosts.family), and BEFORE the
// column existed both of those hosts were exactly this case. Treating '' as a
// wildcard hands that restore back — after a 130 s S3 fetch, as a host_command
// failure, which pages. So an unknown microarch on EITHER side is refused, and
// unknown-vs-unknown is refused too: two unclassified hosts are no more provably
// same-silicon than a Haswell and an Epyc are. The scheduler's placement filter
// already reads '' the same way ("exclude rather than match every empty-family
// host", scheduler.ts tryAllocateOnAnyHost), so the two gates now agree.
//
// This is fail-CLOSED and self-clearing, not a wedge: every caller degrades to
// "wait" rather than "do something unsafe" (a drain with no compatible target
// just waits — reconciler FMEA G7b; rebalance reports no move; /migrate refuses
// up front with the reason below), and the host-agent stamps family on every
// heartbeat, which the CP adopts whenever the stored value is empty
// (api/hosts.ts). An un-upgraded fleet therefore classifies itself within one
// beat of the agent rollout, with no operator action and no migration attempted
// on silicon nobody has identified. A single-host fleet is unaffected: it has no
// migration targets at all.
//
// NOTE: the EVC config (kvm-clock, max_phys_bits) is baked at COLD-BOOT, so a
// VM booted before that rollout isn't portable. We don't gate on that here —
// migrateSandbox's non-destructive rollback makes a failed attempt a no-op, and
// ephemeral sandboxes cycle onto the new config quickly.
/**
 * Why this sandbox cannot be shipped to another host, or null if it can.
 *
 * REFUSE EARLY instead of dispatching a doomed transfer. S3 CAS is the only
 * cross-host transport on this fleet; the rsync fallback needs host→host ssh,
 * which is not permitted, so the host-agent answers "cross-host rsync
 * unavailable on this fleet". Without this guard the CP enqueued the command
 * anyway, sat on a 10-minute deadline, and then failed — and because the
 * failure arrives as a host_command error it ALSO PAGED, for a request that
 * could never have succeeded. (Observed on prod 2026-08-04, five times.)
 *
 * A sandbox arrives here without fresh refs for one of two honest reasons, and
 * neither is an incident:
 *   - its stop-snapshot has not finished uploading. That upload is
 *     ASYNCHRONOUS — 'stopped' lands first, and the refs appeared ~34s later
 *     for a small box, measured on prod. Retrying later simply works.
 *   - it is a warm-fork / disk-only VM that never had a snapshot at all. It can
 *     never move as-is; archiving it to S3 frees the host AND lets it start
 *     anywhere, which is the actual evacuation path for such a box.
 *
 * Same-box moves are deliberately exempt: they pass targetHost:'' and never ssh,
 * so a local relocation works with no snapshot at all.
 */
export function crossHostTransferRefusal(opts: {
  sameBox: boolean;
  haveRootfsKey: boolean;
  haveMemKey: boolean;
  refsFresh: boolean;
  sandboxId: string;
}): string | null {
  if (opts.sameBox) return null;
  if (opts.haveRootfsKey && opts.haveMemKey && opts.refsFresh) return null;

  // Name the specific missing piece — "stale" and "never existed" have
  // different operator actions, and a generic message would hide which it is.
  const why = !opts.haveRootfsKey || !opts.haveMemKey
    ? `rootfs_key=${opts.haveRootfsKey ? 'set' : 'MISSING'}, mem_key=${opts.haveMemKey ? 'set' : 'MISSING'}`
    : 'snapshot is STALE (uploaded before the sandbox last stopped)';
  return (
    `sandbox ${opts.sandboxId} has no usable cross-host snapshot, so it cannot move between hosts (${why}). `
    + `A stopped sandbox uploads its snapshot asynchronously — retry once snap_refs_uploaded_at is set. `
    + `A disk-only/warm-fork VM never gets one: archive it to S3 instead, which frees the host and lets it `
    + `start on any host.`
  );
}

export function migrationCompatReason(src: CompatHost, tgt: CompatHost): string | null {
  const microarch = (h: CompatHost): string => {
    // trim() so a whitespace-only family lands in the UNKNOWN bucket below
    // rather than becoming a label that happens to equal another host's
    // whitespace — " " must not be a microarch that two hosts "share".
    const fam = (h.family ?? '').trim().toLowerCase();
    const reg = (h.region ?? '').trim().toLowerCase();
    return reg && fam.endsWith(`-${reg}`) ? fam.slice(0, -(reg.length + 1)) : fam;
  };
  const a = microarch(src);
  const b = microarch(tgt);
  // Unknown silicon on either side — see the block comment above for why this is
  // a refusal and not a wildcard. Name WHICH side is unclassified: "upgrade the
  // agent on the target" and "upgrade it on the source" are different actions,
  // and the raw family values are quoted because the empty-after-strip case
  // (family == its own region suffix) is otherwise invisible in a log.
  if (!a || !b) {
    const which = !a && !b
      ? `neither source ${src.id} nor target ${tgt.id} has`
      : !a ? `source ${src.id} has` : `target ${tgt.id} has`;
    return `unclassified-host migration refused: ${which} a snapshot-compat family, so CH's CPUID ` +
      `subset check cannot be cleared in advance (src family='${src.family ?? ''}' region='${src.region ?? ''}', ` +
      `tgt family='${tgt.family ?? ''}' region='${tgt.region ?? ''}'). An empty family means "not yet ` +
      `classified", not "compatible with everything" — read as a wildcard it re-permits the Haswell→Epyc ` +
      `restore that fails at first VCPU init. An agent too old to report a family backfills it on its ` +
      `next heartbeat once upgraded, but a current agent reports one only for CPUs its table classifies ` +
      `(hosts/host-agent/internal/family): a host whose CPU model is not in it cannot move sandboxes ` +
      `to or from other hosts until the model is added there.`;
  }
  if (a !== b) {
    return `cross-microarch migration refused: source ${src.id} microarch=${a} (family=${src.family}) ` +
      `but target ${tgt.id} microarch=${b} (family=${tgt.family}). CH /restore fails the CPUID subset ` +
      `check across microarchs/vendors — the EVC layer covers TSC + phys-bits WITHIN a microarch, not ` +
      `CPUID. Pick a ${a} target.`;
  }
  // Same microarch is necessary, not sufficient: the kernel decides which of
  // the CPU's features KVM offers a guest (cpuFeatures.ts; rig 2026-11-02, two
  // EPYC 4245P hosts on different kernels, RDSEED on one only).
  const cpu = cpuFeaturesCompatReason(src, tgt);
  if (cpu) return `cross-kernel migration refused: ${cpu}`;
  // Host-pool fence (src/hostPools.ts). A drain, a rebalance or an operator
  // migrate moves a sandbox WITHOUT going through schedule(), so this is the
  // only place those paths learn that a dedicated pool is reserved: evacuating
  // a general host onto a fast one would hand the reserved capacity to boxes
  // that never asked for it, and the reverse would silently drop a pooled box
  // out of its pool. Same pool only; a drain with no same-pool target waits.
  const pa = (src.pool ?? '') || GENERAL_POOL;
  const pb = (tgt.pool ?? '') || GENERAL_POOL;
  if (pa !== pb) {
    return `cross-pool migration refused: source ${src.id} is in host pool '${pa}' but target ${tgt.id} ` +
      `is in '${pb}'. Dedicated pools are reserved for the sandboxes that ask for them. Pick a '${pa}' target, ` +
      `or move the host between pools (PATCH /v1/admin/hosts/:id/pool).`;
  }
  return null;
}

/**
 * A DELETE tombstoned the row while this migration held it. DELETE never waits
 * for or refuses an in-flight state — it stamps deleted_at, moves the row to
 * 'stopping' and sends sandbox.delete to whichever host the row names — so the
 * migration is the side that must yield: it stops at its next write, never
 * starts the box anywhere, and leaves the tombstone exactly as DELETE wrote it.
 */
class MigrationAbortedByDelete extends Error {
  constructor(sandboxId: string) {
    super(`sandbox ${sandboxId} was deleted during migration; migration abandoned`);
    this.name = 'MigrationAbortedByDelete';
  }
}

export async function migrateSandbox(sandboxId: string, opts: MigrateOpts): Promise<{ ok: true; targetHostId: string; finalState: string }> {
  const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  if (!sbx || sbx.deletedAt) throw new Error('sandbox not found');
  if (sbx.gpus) throw new Error("a sandbox with a GPU cannot be migrated: a GPU's state cannot be saved or copied");
  if (sbx.hostId === opts.targetHostId) throw new Error('already on target host');
  const from = opts.claim ? [opts.claim.state] : opts.onlyStopped ? ['stopped'] : ['running', 'stopped'];
  if (!from.includes(sbx.state)) throw new Error(`sandbox in ${sbx.state}, can't migrate`);

  const [src] = await db.select().from(hosts).where(eq(hosts.id, sbx.hostId!)).limit(1);
  const [tgt] = await db.select().from(hosts).where(eq(hosts.id, opts.targetHostId)).limit(1);
  if (!src) throw new Error('source host row missing');
  if (!tgt) throw new Error('target host not found');
  const minSecretPolicyV = await requiredSecretPolicyVForSandbox(sandboxId);
  if (Number(tgt.secretPolicyV ?? 0) < minSecretPolicyV) {
    throw new Error(
      `target host ${tgt.id} cannot carry this sandbox's org secrets `
      + `(requires secret_policy_v >= ${minSecretPolicyV}, advertises ${tgt.secretPolicyV ?? 0})`,
    );
  }
  // Cross-region gate. The stop-snap rootfs + memory CAS refs live in the
  // region-local S3 bucket (PT_S3_* is per-CP/region), so a target in another
  // PUBLIC region could never fetch them — the restore would 404 on a foreign
  // bucket, stranding a half-migrated row. Refuse loudly instead. Compare PUBLIC
  // regions, not raw DC codes: two DCs in one region (nl-ams + fr-par ∈ eu-west)
  // share the bucket and MUST stay migratable. Single-region fleets never trip
  // this. publicRegionForDatacenter() maps a mapped DC up to its region and
  // returns the raw code for an UNMAPPED DC — so two different unmapped DCs
  // resolve to different strings and ARE refused (safe default: can't prove they
  // share a bucket). A NULL region (hosts.region is NOT NULL, so only defensive)
  // skips the guard; the microarch gate below still runs.
  {
    const srcReg = publicRegionForDatacenter(src.region);
    const tgtReg = publicRegionForDatacenter(tgt.region);
    if (srcReg && tgtReg && srcReg !== tgtReg) {
      throw new Error(
        `cross-region migration refused: source ${src.id} is in region '${srcReg}' but target ` +
        `${tgt.id} is in '${tgtReg}'. The S3 CAS snapshot is region-local and can't be fetched ` +
        `cross-region. Pick a target in '${srcReg}'.`,
      );
    }
  }
  // Snapshot-compatibility gate (see migrationCompatReason for the full rationale).
  {
    const reason = migrationCompatReason(src, tgt);
    if (reason) throw new Error(reason);
  }
  // Guest-kernel gate, the one schedule() applies (guestKernel.ts): the rootfs
  // carries its template's guest-kernel modules and boots on no other kernel.
  if (sbx.templateId) {
    const [t] = await db.select({ guestKernel: templates.guestKernel })
      .from(templates).where(eq(templates.id, sbx.templateId)).limit(1);
    if (!guestKernelCompatible(t?.guestKernel, tgt.guestKernel)) {
      throw new Error(
        `guest-kernel migration refused: this sandbox's template was built for guest kernel ${t?.guestKernel} ` +
        `but target ${tgt.id} boots ${tgt.guestKernel}. Pick a target with guest kernel ${t?.guestKernel}.`,
      );
    }
  }
  const srcRoot = (src.metadata as any)?.dataRoot ?? '/var/platinum/data';
  const tgtRoot = (tgt.metadata as any)?.dataRoot ?? '/var/platinum/data';
  if (Date.now() - tgt.lastHeartbeat.getTime() > 30000) throw new Error('target host unhealthy (heartbeat stale)');

  console.log(`[migrate] ${sandboxId}: ${src.id} (${srcRoot}) → ${tgt.id} (${tgtRoot})`);
  const startedRunning = sbx.state === 'running';
  // Only a stopped move whose start the caller makes: a running migration
  // starts the box itself and waits for it before Step 5 releases the source.
  const keepSource = opts.keepSourceUntilRunning === true && !(startedRunning && !opts.keepStopped);
  // The row's relocation origin before the flip, which a rollback restores.
  let prevOrigin: string | null = null;
  // The source's own error_message, put back by a rollback (the flip clears it).
  let prevError: string | null = null;
  // Hoisted out of the try below so the post-migration summary log can read them.
  let fastPathOk = false;
  let fetchMs = 0;
  let fetchResult: any = null;
  let cleanupCaptureToken = sbx.snapCaptureToken ?? '';

  // Wrap the byte-moving steps: any failure after we flip to a transient state
  // ('migrating'/'starting') would otherwise strand the row there forever — no
  // reconciler path repairs a stuck migration. On failure we roll the sandbox
  // back to the SOURCE (its data + stop-snap there are untouched — Step 5
  // cleanup only runs on success) so a migration that can't complete is a
  // no-op, not a brick. `flipped` tracks whether host_id already points at the
  // target so the catch knows to undo it.
  //
  // Atomic claim — serialize concurrent migrations of the same sandbox. The
  // state gate near the top loads a snapshot; two callers can both pass it, then
  // race Step 1's stop + rollback and strand the sandbox in failed-start
  // (fault-injection found this 2026-06-14). Flip running|stopped → 'migrating'
  // in ONE conditional UPDATE; if it matches 0 rows, another migration already
  // claimed it (or it left a migratable state) → refuse. The winner owns the
  // migration; the catch below restores state on any later failure.
  // Only from the state read above, or from the caller's own claim: a box that
  // was started since must not be moved as the stopped one it was.
  // Stamp migratingSince so a stuck-'migrating' reaper (reconciler, FMEA G4) can
  // converge rows orphaned by a CP death mid-migrate. No explicit clear needed:
  // success/rollback both move state off 'migrating', and the reaper only acts
  // on rows STILL 'migrating' past a generous deadline; the next migrate's claim
  // overwrites it.
  const claim = await db.execute(sql`
    WITH prev AS (SELECT state FROM ${sandboxes} WHERE id=${sandboxId})
    UPDATE ${sandboxes} SET state='migrating', ${opts.claim ? sql`` : sql`lifecycle_claimed_at = NOW(),`}
           metadata = jsonb_set(coalesce(${sandboxes.metadata}, '{}'::jsonb), '{migratingSince}', to_jsonb(${Math.floor(Date.now() / 1000)}::bigint))
     WHERE id=${sandboxId} AND state = ${sbx.state} AND deleted_at IS NULL
       ${opts.claim ? sql`AND extract(epoch from lifecycle_claimed_at)::text = ${opts.claim.token}` : sql``}
    RETURNING id, now() AS claimed_at, (SELECT state FROM prev) AS prev_state,
              extract(epoch from lifecycle_claimed_at)::text AS token`);
  const claimed = (claim as any[])[0];
  if (!claimed) throw new Error('migration already in progress (or sandbox no longer in a migratable state)');
  // FLUSH COMPUTE AT THE CLAIM, using the state the claim overwrote.
  //
  // 'migrating' is not a compute state, so the moment this UPDATE lands the
  // sampler stops billing cpu+ram — and the stop that Step 1 enqueues does not
  // recover it either: the host's completion handler derives computeUntil from
  // the state it reads, which by then is 'migrating', so it settles storage only.
  // Everything a running box did since its last 60 s sample was forfeited, and
  // forfeited permanently, because the start on the target re-stamps started_at.
  //
  // Settling here rather than enqueueing the stop first is the smaller change:
  // the claim is one atomic UPDATE that exists precisely to serialize concurrent
  // migrations, and moving the stop in front of it would reopen that race for
  // the sake of a handoff the stop path cannot express anyway. The cost is that
  // the seconds between this claim and the host actually halting the guest go
  // unbilled — an under-bill of a few seconds, which is the right direction.
  //
  // NO INTERVAL IS BILLED TWICE — but not because storage is left alone here.
  // It is not: finalizeInterval settles BOTH halves whenever bill_storage is on,
  // so this call advances storage_billed_through to the claim instant as well
  // (the flush log below reads `compute=Ns storage=Ns`, not storage=0s). What
  // makes the double-bill impossible is the shared anchor: the stop completion
  // that Step 1 drives settles from the watermark this call just advanced, so it
  // can only ever charge for the seconds AFTER the claim.
  //
  // computeUntil:true is still the only judgement call here. Storage would be
  // settled to the same instant by any flush; compute would not, because the
  // state the completion handler re-reads by then says 'migrating'.
  if (isComputeState(claimed.prev_state)) {
    try {
      const flush = await finalizeInterval({
        spec: { sandboxId, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
                cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
        endAt: new Date(claimed.claimed_at),
        computeUntil: true,
        terminal: false,
      });
      // A deferral settles NOTHING and the migration proceeds anyway, so the
      // residual is owed with nothing coming back for it — and the start on the
      // target re-stamps started_at, which puts it out of reach for good. Say so
      // and count it (shared with every other flush site).
      if (flush.deferred) {
        noteDeferredSettlement(sandboxId, 'migrate claim');
      } else if (flush.billed) {
        console.log(`[billing] migrate claim flush ${sandboxId}: compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                    `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
      }
    } catch (e: any) {
      // Never fatal to the migration: a box wedged mid-migrate costs far more
      // than the residual. The savepoint left the interval claimable, but
      // nothing else will come for it.
      console.error(`[billing] migrate claim flush FAILED for ${sandboxId} — residual unbilled: ${e?.message ?? e}`);
    }
  }
  let flipped = false;
  // Whether this migration may have put bytes on the target (fetch or transfer
  // enqueued). A DELETE before the flip reaches only the source, so the target's
  // copy is this migration's to clean up.
  let targetTouched = false;
  // EVERY ROW WRITE AFTER THE CLAIM IS CONDITIONAL ON deleted_at IS NULL, and
  // for a stopped box on the row still being this move's (its claim's stamp: any
  // other claim writes its own). The 900 s reaper puts a slow move back on
  // 'stopped' without a stamp: the move goes on until somebody takes the box.
  //
  // The claim serializes migrations against each other, not against DELETE,
  // which accepts any state and tombstones the row in one UPDATE. Each write
  // below used to be unconditional: it overwrote the tombstone's 'stopping'
  // with 'migrating', flipped host_id to the target, set 'starting' and queued
  // sandbox.start there — a destroyed sandbox booted on a host its delete never
  // went to — or, on any failure after that, rolled host_id back and restarted
  // it on the source. A write that matches nothing means the delete won, or the
  // other claim: the catch below tells the two apart.
  const live = and(eq(sandboxes.id, sandboxId), isNull(sandboxes.deletedAt), ...(startedRunning ? [] : [
    inArray(sandboxes.state, ['migrating', 'stopped']),
    sql`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text = ${claimed.token}`,
  ]));
  const taken = () => new Error(`sandbox ${sandboxId} was deleted or taken by another operation during its move`);
  const writeLive = async (set: Partial<typeof sandboxes.$inferInsert>): Promise<void> => {
    const r = await db.update(sandboxes).set(set).where(live).returning({ id: sandboxes.id });
    if (!r.length) throw taken();
  };
  const assertLive = async (): Promise<void> => {
    const [r] = await db.select({ id: sandboxes.id }).from(sandboxes).where(live).limit(1);
    if (!r) throw taken();
  };
  try {
  // Step 1: stop on source if needed.
  if (startedRunning) {
    await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.stop',
      payload: { sandboxId },
    });
    await writeLive({ state: 'migrating' });
    if (!await waitState(sandboxId, 'stopped', 30000)) throw new Error('stop on source did not complete');
  } else {
    // Stopped → cross-host transfer/fetch. The target host writes
    // partial files to its jail during the transfer; if state stays
    // 'stopped' and host_id still points at source, the target's
    // heartbeat will report the half-filled dir in diskJailDirs and
    // the CP's reap-query will tell the target to RemoveAll mid-write
    // (the query only spares host_id=this_host OR state='migrating').
    // Flip to migrating BEFORE the transfer so the reap-query keeps
    // the dir; restored to 'stopped' (or 'starting') below.
    await writeLive({ state: 'migrating' });
  }

  // Step 2: get the sandbox's bytes onto the target host.
  //
  // Fast path (CAS): if the source host already uploaded S3 refs after
  // the last pause (sbx.snapRefs*Key columns populated, set via the
  // /internal/hosts/:id/sandboxes/:sbxId/snap-refs endpoint), the
  // target pulls rootfs + memory chunks from S3 in parallel. The
  // per-host /var/platinum/data/cas-chunks cache means any chunk already
  // on the target (zero pages, template-shared chunks, prior tenants)
  // is free — typical kortix-computer cross-host pull moves ~1-2 GB
  // over the wire vs. 17-25 GB for a full rsync.
  //
  // Slow path (rsync): everything else — sandbox built before the S3
  // upload feature, S3 upload still in flight, or PT_STOP_SNAP_S3
  // disabled on the source. The source host streams the bytes over
  // ssh to the target via the existing sandbox.transfer command.
  //
  // We always prefer fast path when refs exist AND the target host is
  // S3-capable. If fast path fails (S3 outage, target lacks S3 config),
  // we fall back to rsync rather than fail migration.
  // Freshness guard (defense in depth behind the host's snap-refs clear):
  // refs are only trustworthy if their upload belongs to the stop that put
  // the sandbox in its CURRENT stopped state. A disk-only stop (warm fork,
  // or the snapshot-safety gate's degrade) produces no upload, so refs from
  // a PRIOR full stop would point at stale RAM — restoring them cross-host
  // resurrects pre-stop memory. uploaded_at >= stopped_at iff the upload
  // happened for (or after) this stop; the async uploader always lands
  // after the stop transition, so legitimately-fresh refs pass. When in
  // doubt we fall back to rsync — slower, never wrong.
  // `sbx` was loaded ONCE at the top, BEFORE Step 1's stop. A running-migrate's
  // stop kicks an ASYNC snap→S3 upload that only lands ~tens of seconds later
  // (it POSTs snap-refs which sets snap_refs_uploaded_at). Reading the stale
  // top-of-function row here ALWAYS missed that upload → the fast path's refs
  // looked absent/stale → we fell to rsync, or raced a half-present transfer
  // and threw "transfer did not complete" (the first-attempt-fails-then-retry
  // bug, 2026-06-14). Re-read and POLL the row after the stop until the refs
  // belonging to THIS stop are fresh (uploaded_at >= stopped_at) or a deadline,
  // so the fast path is chosen on real, current refs. A stopped-migrate (no new
  // upload kicked) settles on the first read. If the upload never lands in time
  // (very large VM / slow WAN) we fall through to rsync — slower, never wrong.
  // Re-read the FULL row (not just the freshness fields): the fast-path fetch
  // payload below pulls rootfs/mem/sidecar keys + sizes, and those must be the
  // refs from THIS stop too — using the stale top-of-function `sbx` here would
  // make the decision fresh but fetch the PRIOR snapshot's chunks.
  // How long to wait for THIS stop's async S3 upload to land before we decide
  // fast-vs-rsync. Only wait when the SOURCE can actually produce S3 refs — a
  // non-S3 host never will, so don't burn time, fall straight through. The
  // upload is slow even for a tiny VM (measured ~45s for a 512 MiB VM — it's
  // dominated by per-chunk S3 existence checks at object-store RTT, not bytes),
  // and scales to minutes for multi-GB memory; wait generously on a
  // running-migrate (we just kicked the upload). A stopped-migrate's refs are
  // normally already settled — it exits on the first read — but allow a short
  // grace for an upload still in flight from a very recent stop. Cross-DC rsync
  // is NOT a usable fallback (no host↔host ssh between DCs), so on this fleet
  // the fast path has to win: the deadline must comfortably cover the upload.
  //
  // AND, ON A RUNNING-MIGRATE, THE CLONE THAT NOW PRECEDES THAT UPLOAD. The host
  // takes the uploader's reflink behind the stop rather than inside it
  // (snapupload_stage.go), so the stop we just awaited returns before the clone
  // starts and this window has to cover both. Without the extra grace the change
  // silently ate 26 s of the 240 s at p50 — and up to 102 s at the worst measured
  // clone — off the budget for the upload itself, whose only fallback here is
  // crossHostTransferRefusal throwing. Same per-row rate the CP budgets a start's
  // fence wait with, from the same measurement. A stopped-migrate is untouched: no
  // stop was kicked, so there is no clone of ours in flight, and lengthening its
  // grace would only slow every drain of a box that has no refs at all.
  const srcS3Capable = !!(src.metadata as any)?.s3Configured;
  let cur = sbx;
  {
    const cloneGraceMs = startedRunning ? stageCloneBudgetS(sbx.diskGb) * 1000 : 0;
    // A stopped row whose current upload is already fresh but descriptor-less
    // came from a legacy publisher. No new stop/upload was started in this
    // call, so waiting 30 seconds cannot make a descriptor appear; fall through
    // immediately to the source-host transfer. A running migration (or stale
    // refs after a new stop) still waits for the new immutable upload.
    const currentLegacyRefs = !startedRunning
      && snapRefsFreshForCurrentStop(sbx)
      && !!(sbx.snapRefsRootfsKey && sbx.snapRefsMemKey)
      && !hasCompleteImmutableResumeRefs(sbx);
    const deadline = Date.now() + (!srcS3Capable || currentLegacyRefs
      ? 0 : (startedRunning ? 240000 : 30000) + cloneGraceMs);
    for (;;) {
      const [r] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
      if (r?.deletedAt) throw new MigrationAbortedByDelete(sandboxId);
      if (r) cur = r;
      const ok = snapRefsFreshForCurrentStop(cur) && hasCompleteImmutableResumeRefs(cur);
      if (ok || Date.now() >= deadline) break;
      await Bun.sleep(250);
    }
  }
  cleanupCaptureToken = cur.snapCaptureToken ?? '';
  const refsFresh = snapRefsFreshForCurrentStop(cur);
  const haveS3Refs = hasCompleteImmutableResumeRefs(cur) && refsFresh;
  const tgtS3Capable = !!(tgt.metadata as any)?.s3Configured;
  if (haveS3Refs && tgtS3Capable) {
    targetTouched = true;
    const fetchCmd = await enqueueHostCommand({
      hostId: tgt.id, sandboxId, op: 'sandbox.fetch_snap',
      payload: {
        sandboxId,
        refs: {
          rootfsManifestKey: cur.snapRefsRootfsKey,
          rootfsSizeBytes:   cur.snapRefsRootfsSize ?? 0,
          memManifestKey:    cur.snapRefsMemKey,
          memSizeBytes:      cur.snapRefsMemSize ?? 0,
          sidecarS3Key:      cur.snapRefsSidecarKey ?? '',
		  sidecarSizeBytes:  cur.snapRefsSidecarSize ?? 0,
          s3Bucket:          cur.snapRefsBucket ?? '',
          descriptorKey:     cur.snapRefsDescriptorKey ?? '',
          descriptorETag:    cur.snapRefsDescriptorEtag ?? '',
          generation:        cur.snapRefsGeneration ?? '',
          captureToken:      cur.snapCaptureToken ?? '',
        },
      },
    });
    // 10 min cap: dominated by S3 GET throughput on the target, parallel
    // chunk fetches at default parallelism=16 — a fully cold 8 GiB pull
    // is ~30-60 s in a tight DC, way under the cap. The cap exists for
    // unhealthy target hosts where the cmd never gets picked up.
    const tFetch = Date.now();
    fastPathOk = await waitCommand(fetchCmd, 600000);
    fetchMs = Date.now() - tFetch;
    if (!fastPathOk) {
      // Name the host's reason: without it a fetch that fails the same way on
      // every retry is indistinguishable from a transient one.
      const [f] = await db.execute(sql`SELECT error_message FROM ${hostCommands} WHERE id = ${fetchCmd} LIMIT 1`) as any[];
      console.warn(`[migrate] ${sandboxId}: S3 fast path failed (cmd=${fetchCmd} after=${fetchMs}ms: ${f?.error_message ?? 'no result'}), falling back to rsync`);
    } else {
      // Pull the fetch_snap result for the warm-vs-cold breakdown.
      // Used in the summary log line below + future Grafana panels.
      const r = await db.execute(sql`SELECT result FROM ${hostCommands} WHERE id = ${fetchCmd} LIMIT 1`);
      const row = (r as any[])[0];
      fetchResult = row?.result ?? null;
    }
  }
  if (!fastPathOk) {
    // Same-box vs cross-box decision for rsync source. Bug we hit:
    // null === null is true, so two distinct hosts both lacking
    // internalIp would have been classified as same-box. Only equate
    // when both sides actually have an internal IP set.
    const sameBox =
      src.publicIp === tgt.publicIp ||
      (!!src.internalIp && !!tgt.internalIp && src.internalIp === tgt.internalIp);

    const refusal = crossHostTransferRefusal({
      sameBox,
      haveRootfsKey: !!cur.snapRefsRootfsKey,
      haveMemKey: !!cur.snapRefsMemKey,
      refsFresh,
      sandboxId,
    });
    if (refusal) throw new Error(refusal);

    // The fetch can take minutes; a delete in that window must not be answered
    // with a second, slower copy of a sandbox nobody wants.
    await assertLive();
    targetTouched = true;
    const xferCmd = await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.transfer',
      payload: {
        sandboxId,
        targetPath: `${tgtRoot}/vms`,
        targetHost: sameBox ? '' : tgt.publicIp,
      },
    });
    // 10 min: a 16 GB rootfs over a 200 Mbps inter-host link sits around 11
    // min uncompressed, but rsync skips empty/sparse blocks so it's normally
    // ~3 min for kortix-computer. 60s was the original default and immediately
    // tripped on any sandbox bigger than ~1 GB.
    if (!await waitCommand(xferCmd, 600000)) throw new Error('transfer to target did not complete');
  }

  // Step 3: revalidate immediately before the irreversible placement flip.
  // Heartbeats can withdraw a capability after target selection (for example
  // when anti-spoof enforcement drops), and a binding can be added while the
  // bytes are in flight. Either event must abort back to the source instead of
  // booting a sandbox whose credential transform cannot be enforced.
  const requiredNow = await requiredSecretPolicyVForSandbox(sandboxId);
  const [targetNow] = await db.select({ secretPolicyV: hosts.secretPolicyV })
    .from(hosts).where(eq(hosts.id, tgt.id)).limit(1);
  if (Number(targetNow?.secretPolicyV ?? 0) < requiredNow) {
    throw new Error(
      `target host ${tgt.id} is unavailable for migration because it lost required secrets capability `
      + `(requires secret_policy_v >= ${requiredNow}, advertises ${targetNow?.secretPolicyV ?? 0})`,
    );
  }

  // Flip the host pointer, refusing if the sandbox moved underneath us — or was
  // deleted. DELETE's UPDATE takes the same row lock, so the two serialize:
  // either the tombstone is visible here and the row stays on the source, where
  // the delete went, or the delete runs after this commit and goes to the target.
  await db.transaction(async (tx) => {
    const [locked] = await tx.select({ hostId: sandboxes.hostId, origin: sandboxes.relocationOriginHostId, error: sandboxes.errorMessage })
      .from(sandboxes).where(live).limit(1).for('update');
    if (!locked) throw taken();
    if (locked.hostId !== src.id) throw new Error('sandbox host changed before migration handoff');
    prevOrigin = locked.origin ?? null;
    prevError = locked.error ?? null;
    // A clean error on the target, as every other host move writes: error_message
    // is the SOURCE's last refusal, and /start reads a guest-IP refusal there as
    // the current host's (refusedHereBefore). Kept across a stopped box's
    // rebalance, the next start would leave the target for no reason, back to
    // the host that refused it if it is the only peer.
    await tx.update(sandboxes).set({
      hostId: tgt.id, errorMessage: null,
      ...(keepSource ? { relocationOriginHostId: sql`COALESCE(${sandboxes.relocationOriginHostId}, ${src.id})` } : {}),
    }).where(eq(sandboxes.id, sandboxId));
  });
  flipped = true;

  // Step 4: start on target if it was running before. If the sandbox
  // entered migration in state='stopped' (we forced 'migrating' for
  // the duration), restore 'stopped' now so callers don't see a
  // permanently-stuck 'migrating' row.
  if (startedRunning && !opts.keepStopped) {
    if (opts.beforeStart) await opts.beforeStart(tgt.id);
    // 'starting' and the start command commit together, under the row lock the
    // guarded UPDATE takes. A DELETE either lands first (nothing matches, no
    // start is queued) or waits for this commit and queues its sandbox.delete
    // BEHIND the start — the order an ordinary delete-during-start has. Two
    // statements let a delete fall between them and boot the box after it.
    const queued = await db.transaction(async (tx) => {
      const r = await tx.update(sandboxes).set({ state: 'starting', lifecycleClaimedAt: sql`NOW()` })
        .where(live).returning({ id: sandboxes.id });
      if (!r.length) return false;
      // FMEA G5 (security): the target VM gets a FRESH TAP, which defaults to
      // ALLOW-all egress. A sandbox with a locked-down policy must NOT silently
      // regain open egress across a host move. enqueueHostCommand splices the
      // stored policy into every fresh-TAP op (hostCommandPolicy.ts), so it is
      // carried IN this start command rather than sent after it: the host applies
      // it to the TAP before cloud-hypervisor runs and the migrated guest never
      // has a moment of unfiltered egress. A follow-up command would leave exactly
      // that window open — and the ROLLBACK start below, which had no such
      // follow-up at all, brought the sandbox back on the source wide open.
      await enqueueHostCommand({
        hostId: tgt.id, sandboxId, op: 'sandbox.start',
        // runtime/orgId: the TARGET host has never held this sandbox, so it has no
        // storage identity for it and no marker to recover one from. Cell
        // credentials are derived per HOST, so without these the guest arrives
        // holding the SOURCE host's credential and the target's gateway answers
        // 403 to every storage request. This is the cross-host path those fields
        // exist for.
        payload: { sandboxId, runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker ?? undefined,
          ...(fastPathOk ? { snapRefs: {
            rootfsManifestKey: cur.snapRefsRootfsKey, rootfsSizeBytes: cur.snapRefsRootfsSize ?? 0,
            memManifestKey: cur.snapRefsMemKey, memSizeBytes: cur.snapRefsMemSize ?? 0,
            sidecarS3Key: cur.snapRefsSidecarKey ?? '', sidecarSizeBytes: cur.snapRefsSidecarSize ?? 0,
            s3Bucket: cur.snapRefsBucket ?? '', descriptorKey: cur.snapRefsDescriptorKey ?? '',
            descriptorETag: cur.snapRefsDescriptorEtag ?? '', generation: cur.snapRefsGeneration ?? '',
            captureToken: cur.snapCaptureToken ?? '',
          } } : {}) },
      }, tx);
      return true;
    });
    if (!queued) throw new MigrationAbortedByDelete(sandboxId);
    wakeHost(tgt.id);   // enqueueHostCommand does not wake from inside a transaction
    if (!await waitState(sandboxId, 'running', 30000)) throw new Error('start on target did not complete');
  } else if (!startedRunning) {
    await writeLive({ state: 'stopped' });
  }
  } catch (e) {
    // DELETED MID-MIGRATION: no rollback. The tombstone owns the row; moving
    // host_id back would point the delete's completion at the wrong host, and
    // the rollback start below would boot a sandbox its owner destroyed. What is
    // left is the copy the delete could not see: DELETE sent sandbox.delete to
    // the host the row named, which the locked flip makes the source before the
    // flip and the target after it. The other side gets the same guarded
    // delete_dir a successful migration sends its source; the heartbeat jaildir
    // reaper (which keeps nothing of a tombstoned row on a host it is not
    // assigned to) is the backstop if that is skipped.
    let deleted = e instanceof MigrationAbortedByDelete;
    if (!deleted) {
      const [now] = await db.select({ deletedAt: sandboxes.deletedAt }).from(sandboxes)
        .where(eq(sandboxes.id, sandboxId)).limit(1).catch(() => []);
      deleted = !!now?.deletedAt;
    }
    if (deleted) {
      const other = flipped ? src.id : targetTouched ? tgt.id : null;
      if (other) {
        await enqueueHostCommand({
          hostId: other, sandboxId, op: 'sandbox.delete_dir',
          payload: { sandboxId, notAfterMs: Date.now(), expectedCaptureToken: cleanupCaptureToken },
        }).catch((ce: any) => console.warn(`[migrate] ${sandboxId}: cleanup on ${other} not queued: ${ce?.message ?? ce}`));
      }
      console.warn(`[migrate] ${sandboxId}: deleted during migration ${src.id} → ${tgt.id} (flipped=${flipped}); `
        + `abandoned without rollback${other ? `, cleanup queued on ${other}` : ''}: ${(e as any)?.message}`);
      throw e instanceof MigrationAbortedByDelete ? e : new MigrationAbortedByDelete(sandboxId);
    }
    // Non-destructive rollback. If we already flipped host_id to the target,
    // point it back at the source — the source's VM dir + stop-snap are intact
    // (Step 5 cleanup is below the try, success-only), so the sandbox is fully
    // recoverable THERE, never on the half-migrated target (where e.g. a TSC/
    // CPUID-incompatible host just failed to resume it). If it was running,
    // restart it on the source so the migration is a true no-op; only if that
    // ALSO fails do we settle on 'stopped' (still /start-recoverable).
    // Each rollback write is guarded too: a delete can also land DURING it.
    if (flipped) {
      await db.transaction(async (tx) => {
        // Back as it was before the flip, an earlier move's origin included.
        await tx.update(sandboxes).set({ hostId: src.id, errorMessage: prevError, ...(keepSource ? { relocationOriginHostId: prevOrigin } : {}) }).where(live);
      }).catch(() => {});
      console.warn(`[migrate] ${sandboxId}: rolled host_id back to source ${src.id} after failure: ${(e as any)?.message}`);
    }
    let recovered = false;
    if (startedRunning && !opts.keepStopped) {
      try {
        // Same one-transaction shape as the target start above, for the same reason.
        const queued = await db.transaction(async (tx) => {
          const r = await tx.update(sandboxes).set({ state: 'starting', lifecycleClaimedAt: sql`NOW()` })
            .where(live).returning({ id: sandboxes.id });
          if (!r.length) return false;
          // The ROLLBACK start, back on the source. It needs them for the same
          // reason: if the agent restarted between the stop and this, the identity
          // is gone from memory and only these two fields bring it back.
          await enqueueHostCommand({ hostId: src.id, sandboxId, op: 'sandbox.start',
            payload: { sandboxId, runtime: sbx.runtime, orgId: sbx.orgId, worker: sbx.worker ?? undefined } }, tx);
          return true;
        });
        if (queued) wakeHost(src.id);
        recovered = queued && await waitState(sandboxId, 'running', 30000);
      } catch { recovered = false; }
    }
    if (!recovered) {
      await db.update(sandboxes).set({ state: 'stopped' }).where(live).catch(() => {});
    } else {
      console.log(`[migrate] ${sandboxId}: recovered running on source ${src.id} after failed migration`);
    }
    throw e;
  }

  // Step 5: cleanup source's dir (best-effort). Queued on source host-agent
  // because it has the file perms; result not awaited. Not for a move whose
  // start is still to come (keepSourceUntilRunning): the source's copy is the
  // fallback until the target runs the box, and releasing it is the start
  // completion's job (relocationOrigin.ts).
  if (!keepSource) {
    // FMEA G3/C4: host_commands are at-least-once; a redelivered delete_dir could
    // RemoveAll a dir that the sandbox has since ROUND-TRIPPED back to (A→B→A) and
    // re-materialized → data loss. Stamp the moment we scheduled the cleanup; the
    // host-agent skips the delete if the dir's rootfs was (re)written after it.
    await enqueueHostCommand({
      hostId: src.id, sandboxId, op: 'sandbox.delete_dir',
      payload: {
        sandboxId,
        notAfterMs: Date.now(),
        // A delayed at-least-once cleanup may arrive after A -> B -> A and a
        // second stop. The source agent deletes only if its durable local marker
        // still names this exact stopped incarnation.
        expectedCaptureToken: cleanupCaptureToken,
      },
    });
  }

  const [final] = await db.select().from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);

  // FAA observability: single summary line per migration. Operator + future
  // metrics scraper can answer "is the fast path actually winning?" without
  // join-grepping host-agent + CP logs. Keys: via=fast|rsync, fetch_ms,
  // and the per-object byte breakdown for warm-vs-cold cache analysis
  // (chunks-from-S3 vs chunks-from-local-cache; the host-agent's
  // sandbox.fetch_snap result carries these).
  const fr = (fetchResult ?? {}) as any;
  const via = fastPathOk ? 'fast' : 'rsync';
  console.log(
    `[migrate] ${sandboxId}: ${src.id} → ${tgt.id} via=${via} fetch_ms=${fetchMs} ` +
    `rootfs_bytes=${fr.rootfsBytes ?? 0} mem_bytes=${fr.memBytes ?? 0} final=${final!.state}`,
  );
  return { ok: true, targetHostId: tgt.id, finalState: final!.state };
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row?.status === 'done') return true;
    if (row?.status === 'failed') return false;
    await Bun.sleep(25);
  }
  return false;
}

async function waitState(sandboxId: string, target: 'running' | 'stopped', timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state, deleted_at FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return false;
    // A tombstone never reaches 'running' or 'stopped' (the host's completion is
    // dropped for it), so waiting out the deadline only delays the abort.
    if (row.deleted_at) return false;
    if (row.state === target) return true;
    if (row.state === 'failed-start') return false;
    await Bun.sleep(50);
  }
  return false;
}
