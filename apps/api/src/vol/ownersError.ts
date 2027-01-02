// What the owner of a mount reads as its error.
//
// volume_mounts.error holds what the host reported, word for word: rules look
// for a reason in it (mounts.ts SAVE_STUCK, rootVolume.ts, boxRestart.ts), and
// operators read it. It was not written for the owner. A save that fails ends
// in the error of whatever failed on the host, with the address of the object
// store, the key it was writing or a path of the host in it.

/**
 * A guest that cannot be frozen for a save (vold commit.go: a freeze that
 * timed out, a thaw that never answered): the box is not answering. A restart
 * saves the disk from the host as it stands (crash-consistent) and boots again;
 * PTXP boxes do it by themselves after a while (boxRestart.ts).
 */
export const FREEZE_RE = /could not be frozen|freeze|thaw/i;
/**
 * The guest writes faster than its device takes them, so vold does not freeze
 * it for a save (#2615: a freeze then stalled every writer for minutes,
 * 2026-11-04). The box answers; saving catches up when the burst ends.
 */
export const WRITING_HARD_RE = /writing[_ ]hard|writes faster than its device/i;

/** An address, a connection, a request with its key, its answer, the hash of a stored block, a path of the host. */
const INTERNALS = new RegExp([
  String.raw`:\/\/`,
  String.raw`\b(?:dial|read|write|lookup) (?:tcp|udp|unix)\b`, String.raw`\blookup \S+ on `,
  String.raw`\b(?:get|head|put|post|patch|delete) "?[^\s"]+\/`, String.raw`\bstatus=\d+ body=`,
  String.raw`\b[0-9a-f]{32,}\b`,
  String.raw`\/(?:var\/platinum|mounts\/vm_|vms\/sbx_)`,
].join('|'), 'i');

/**
 * A reason that was written for whoever reads it: a refusal with a code of its
 * own (api/volumes.ts hostFailure passes on the same ones), or what the
 * sandbox itself does to hold a save up.
 */
const isReason = (text: string) => /^(?!commit_failed|volume_unavailable)[a-z]+(?:_[a-z]+)+:/.test(text)
  || FREEZE_RE.test(text) || WRITING_HARD_RE.test(text) || /scratch image over budget|VM has not ended/.test(text);

/**
 * The host's error without its internals: "<what failed>: <why>: <why that>",
 * up to the first part that names them. Null when nothing written for a
 * reader is left.
 */
function withoutInternals(error: string): string | null {
  const parts = error.split(': ');
  const at = parts.findIndex((p) => INTERNALS.test(p));
  if (at < 0) return error;
  const told = parts.slice(0, at).join(': ');
  return isReason(told) ? told : null;
}

const UNSAVED = "the last save has not reached the volume yet; it is tried again by itself, and the writes are kept on the sandbox's host";

/** The error of a mount as its owner reads it: the reason, or a plain sentence where the host gave none a reader can use. */
export function ownersMountError(m: { state: string; error: string | null }): string | null {
  const error = (m.error ?? '').trim();
  if (!error) return null;
  const told = withoutInternals(error);
  if (told !== null && (m.state !== 'unflushed' || isReason(told))) return told;
  return m.state === 'unflushed' || error.startsWith('commit_failed:') ? UNSAVED
    : "the last mount, save or pull did not complete on the sandbox's host";
}

/** The error of a merge job as the volume's owner reads it. */
export const ownersMergeError = (error: string | null): string | null =>
  (error ? withoutInternals(error) ?? 'the merge did not complete on its host' : null);
