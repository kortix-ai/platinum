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
