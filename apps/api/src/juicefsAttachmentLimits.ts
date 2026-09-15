/** Shared, database-free accounting for new JuiceFS attachment admissions. */
export type JuicefsAttachLimitInput = {
  volumeId: string;
  mode: 'ro' | 'rw';
};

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
