/** Shared, database-free accounting for new JuiceFS attachment admissions. */
export type JuicefsAttachLimitInput = {
  volumeId: string;
  mode: 'ro' | 'rw';
  /**
   * The export identity this entry will occupy, when the caller already knows
   * it. A batch that mints brand-new sandboxes (clone/fork) leaves these unset
   * and nothing can match, so its accounting is unchanged.
   */
  sandboxId?: string;
  mountPath?: string;
};

/** One live read-write export, addressed the way the unique index addresses it. */
export type JuicefsLiveRwAttachment = {
  volumeId: string;
  sandboxId: string;
  mountPath: string;
};

/** `volume_attachments_active_volume_sandbox_mount_uq`, as a map key. */
function exportIdentity(volumeId: string, sandboxId: string, mountPath: string): string {
  return `${volumeId}\u0000${sandboxId}\u0000${mountPath}`;
}

/**
 * Live RW exports per volume, MINUS the ones this batch merely re-states.
 *
 * A retry of the same attach -- same volume, same sandbox, same mount path --
 * is the commonest shape there is: a dropped response, a client reconnect, a
 * restarted orchestrator. It describes the export that already exists, not an
 * additional one, so counting the caller's own row against them reports a
 * second concurrent writer to an organization that has exactly one. The
 * restore path already declines to double-charge a re-stated export; this is
 * the same accounting, for the identity the live unique index uses.
 *
 * Nothing else is forgiven: a different sandbox, or the same sandbox at a
 * different mount path, is a genuinely new writer and still counts.
 */
export function existingJuicefsRwAttachmentsByVolume(
  live: readonly JuicefsLiveRwAttachment[],
  attachments: readonly JuicefsAttachLimitInput[],
): ReadonlyMap<string, number> {
  const restated = new Set<string>();
  for (const attachment of attachments) {
    if (attachment.mode !== 'rw' || !attachment.sandboxId || !attachment.mountPath) continue;
    restated.add(exportIdentity(attachment.volumeId, attachment.sandboxId, attachment.mountPath));
  }
  const existingByVolume = new Map<string, number>();
  for (const row of live) {
    if (restated.has(exportIdentity(row.volumeId, row.sandboxId, row.mountPath))) continue;
    existingByVolume.set(row.volumeId, (existingByVolume.get(row.volumeId) ?? 0) + 1);
  }
  return existingByVolume;
}

/** Count only new RW exports, preserving every entry for the same volume. */
export function incomingJuicefsRwAttachmentsByVolume(
  attachments: readonly JuicefsAttachLimitInput[],
): ReadonlyMap<string, number> {
  const incomingByVolume = new Map<string, number>();
  for (const attachment of attachments) {
    if (attachment.mode === 'rw') {
      incomingByVolume.set(attachment.volumeId, (incomingByVolume.get(attachment.volumeId) ?? 0) + 1);
    }
  }
  return incomingByVolume;
}

/**
 * How many live RW exports one JuiceFS volume may actually carry.
 *
 * `juicefsVolumeMaxRwAttachments` is a CAPACITY number. It was also, silently,
 * the only thing deciding whether a volume may have concurrent writers — and
 * concurrent writers are not a capacity question, they are a semantics
 * question. A JuiceFS volume re-exported into a guest over virtio-fs provides
 * neither atomic `O_APPEND` (each client derives the append offset from its own
 * cached `i_size`, so two writers land on the same bytes) nor guest-visible
 * advisory locks (`flock`/`fcntl` are correct on the host JuiceFS mount and are
 * dropped at the virtio-fs boundary). So a second writer has no mechanism —
 * not one — with which to coordinate with the first.
 *
 * A second writer is therefore admitted only when the organization has been
 * granted `juicefsVolumeAllowConcurrentWriters` explicitly. Without it the
 * effective ceiling is one, whatever the capacity number says.
 */
export function juicefsEffectiveRwAttachmentCap(limits: {
  juicefsVolumeMaxRwAttachments: number;
  allowConcurrentWriters: boolean;
}): number {
  if (limits.allowConcurrentWriters) return limits.juicefsVolumeMaxRwAttachments;
  return Math.min(limits.juicefsVolumeMaxRwAttachments, 1);
}

/** Return the first volume whose current plus pending RW exports exceed cap. */
export function juicefsRwAttachmentCapExceededVolume(
  existingByVolume: ReadonlyMap<string, number>,
  incomingByVolume: ReadonlyMap<string, number>,
  cap: number,
): string | null {
  for (const [volumeId, incoming] of incomingByVolume) {
    if ((existingByVolume.get(volumeId) ?? 0) + incoming > cap) return volumeId;
  }
  return null;
}

/**
 * The organization-wide policy that decides whether a JuiceFS read-write
 * export can exist at all, and how many of them one volume may carry.
 *
 * Structural, not a copy of `JuicefsVolumeLimits`: anything that can answer
 * these four fields can be asked the questions below, so the admission guard
 * and the public consistency block ask the SAME function rather than each
 * spelling the rule out for itself.
 */
export type JuicefsRwAdmissionLimits = {
  juicefsVolumeMaxRwAttachments: number;
  juicefsVolumeMaxMountedPerSandbox: number;
  allowRwMount: boolean;
  allowConcurrentWriters: boolean;
};

/**
 * Whether ANY read-write export is admissible for this organization.
 *
 * `allowRwMount` already folds in the emergency write lock, the deployment
 * flag and the tier/override grant (see juicefsVolumeLimits), so this is the
 * whole of the `juicefs_rw_mount_disabled` precondition — including the
 * capacity number, because a zero there disables the operation rather than
 * meaning "unlimited".
 */
export function juicefsRwMountAdmissible(limits: Pick<JuicefsRwAdmissionLimits, 'allowRwMount' | 'juicefsVolumeMaxRwAttachments'>): boolean {
  return limits.allowRwMount && limits.juicefsVolumeMaxRwAttachments > 0;
}

/** Whether a sandbox may hold a JuiceFS mount at all; zero is disabled. */
export function juicefsSandboxMountsAdmissible(limits: Pick<JuicefsRwAdmissionLimits, 'juicefsVolumeMaxMountedPerSandbox'>): boolean {
  return limits.juicefsVolumeMaxMountedPerSandbox > 0;
}

/**
 * Whether a SECOND live read-write export of one volume could be admitted.
 *
 * The grant is necessary and NOT sufficient. `juicefsVolumeMaxRwAttachments`
 * is an independent per-volume ceiling, and an organization that holds
 * `juicefsVolumeAllowConcurrentWriters` with a ceiling of one still has its
 * second attach refused — with `juicefs_rw_attachment_limit` rather than with
 * `juicefs_concurrent_writers_unsupported`, but refused. Reading only the
 * grant advertised `multi-writer` to exactly that organization.
 *
 * So the answer is the effective ceiling, which is where the grant and the
 * capacity number are already combined, behind the two preconditions that
 * disable read-write mounts outright.
 */
export function juicefsConcurrentRwWritersAdmissible(limits: JuicefsRwAdmissionLimits): boolean {
  if (!juicefsRwMountAdmissible(limits)) return false;
  if (!juicefsSandboxMountsAdmissible(limits)) return false;
  return juicefsEffectiveRwAttachmentCap(limits) > 1;
}
