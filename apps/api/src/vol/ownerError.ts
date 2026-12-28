// What the owner of a volume reads when something failed on a host.
//
// A host answers a failure in the words of the part that failed (its volume
// daemon, the object store, the guest's agent), for whoever runs the host.
// That text is kept as it came (volume_mounts.error, volume_merge_jobs.error,
// the command's row): operators and the control plane's own code read it there.
// Where it goes out to the owner, ownerError puts a message in its place.
//
// A list decides, never a search for what to hide: a failure on it says what
// the owner can do or has to know. Of any other one goes out that it failed,
// and its code.

/** Texts the control plane writes on a mount or a merge job itself. */
const OURS = [
  /^its host (stopped answering|no longer holds this mount)/, /^lost: host /, /^a fast-acked commit was lost/, /^discarded by an operator \(/,
  /^no room: the sandbox already has/, /^the sub_path image of this folder is being derived/, /^volume \S+ no longer exists$/,
  /^(final commit|mount|sync|share attach|merge) failed$/, /^not merged: /, /^side commit or its base /, /^the commit its mount was given /, /^resubmitted side commit carries /,
  /^this sandbox's template is too old for Drives: /, /^volume \S+ not found$/, /^the sub_path image is still being derived; /,
  /^(exclusive|delete_with_sandbox|share "private") applies to Disks only\b/, /^a Drive (cannot be a root disk|has no commits to open at); /,
];

/** The codes of a held mount that only the control plane gives, with a text of its own (vol/mountHolds.ts). */
const OWN_HOLDS = new Set([
  'sub_path_deriving', 'sub_path_not_found', 'volume_head_missing', 'host_cannot_mount', 'volume_in_other_region', 'volume_store_mismatch',
  'volume_in_use', 'root_volume_in_use', 'volume_flushing', 'base_changed', 'volume_not_shared', 'sharedfs_writers_full',
  'ref_not_found', 'ref_expired', 'version_redacted', 'conflict', 'insufficient_scope',
]);

/** The guest's agent names the path it can not mount at: its words go out. */
const PATH = /\b(mount_path_in_use|mount_path_not_directory|mount_path_invalid): (.+)$/s;

/** What a host's text has in it, and what the owner reads then. The first that is found counts. */
const HOST: Array<[RegExp, string]> = [
  [/\btree_too_large\b/, 'tree_too_large: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover)'],
  [/\bhost_disk_full\b/, "host_disk_full: the host's disk is full; changes since the last commit are not saved until there is space on it again"],
  [/\bscratch image over budget\b/, 'the change needs more scratch space than one operation may use (scratch image over budget)'],
  [/\bquota_exceeded\b/, 'quota_exceeded: the volume is full'],
  [/\bvolume_busy\b/, 'volume_busy: there are open files preventing the operation'],
  [/\bread_only_mount\b/, 'read_only_mount: the mount is read-only'],
  [/\bguest_stat_too_old\b/, 'guest_stat_too_old: changes from other sandboxes do not arrive here: this sandbox has no stat command that gives exact file times (the one in BusyBox 1.31 and older does not); install coreutils in it, or use a newer image'],
  [/\bguest_writing_hard\b/, 'guest_writing_hard: the sandbox writes faster than its disk takes it; it is tried again'],
  [/\bcould not be frozen\b/, 'commit_failed: the guest filesystem could not be frozen for the save; it is tried again'],
  [/\bguest_busy\b/, "guest_busy: the sandbox's agent is busy with open requests; retry shortly"],
  [/\btemplate_lacks_volume_support\b|\btemplate was built before volumes were available\b/, "this sandbox's template was built before volumes were available; build a new template from any image and create the sandbox from it"],
  [/\bvolume_not_found\b|^volume \S+ was deleted\b/, "volume_not_found: the mount's volume was deleted; its writes can no longer be saved"],
  [/\bmount_fenced\b|^generation \d+ was fenced\b/, 'mount_fenced: this mount is no longer the writer: the sandbox was started elsewhere'],
  [/\bgeneration_gone\b/, 'generation_gone: the writes the last stop could not save are no longer on the host'],
  [/\bmount_gone\b/, 'mount_gone: the mount was detached, or its sandbox stopped, while the operation waited'],
  [/\bthe host restarted; uncommitted data is gone\b/, 'the host restarted; uncommitted data is gone'],
  [/\buncommitted data is gone\b/, "the volume's device could not be recovered after a restart on the host; its I/O fails in the sandbox, which keeps running; uncommitted data is gone"],
  [/: fenced, its I\/O now fails: /, 'the volume does not answer on its host: its I/O fails in the sandbox until it does'],
  [/^final commit failed; retrying\b/, 'the final commit failed; it is tried again'],
  [/^volume gateway unreachable\b/, 'the storage of the volume did not answer; it is tried again'],
];

/** `text` on one line, without control characters, and not long. */
const line = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 300);

/**
 * The owner's message for the text of a failure. `failed` is the sentence for
 * a failure that is not on the list. A message that went through already
 * comes back as it is.
 */
export function ownerError(raw: string | null | undefined, failed = 'the last operation on this mount did not complete on its host'): string | null {
  const text = raw?.trim();
  if (!text) return null;
  if (OURS.some((re) => re.test(text))) return text;
  const derive = text.match(/^(deriving the sub_path image failed: )(.*)$/s);
  if (derive) return derive[1] + (ownerError(derive[2], 'the host could not do it') ?? 'unknown error');
  const path = text.match(PATH);
  if (path) return `${path[1]}: ${line(path[2]!)}`;
  const known = HOST.find(([re, says]) => text === says || re.test(text));
  if (known) return known[1];
  const code = text.match(/^(unavailable|[a-z]+(?:_[a-z0-9]+)+)(?=:|$)/)?.[1];
  return code ? `${code}: ${failed}` : failed;
}

/** A mount's `error` for its owner. The code of a held one says when the control plane wrote it. */
export function mountOwnerError(m: { error: string | null; errorCode?: string | null }): string | null {
  if (!m.errorCode) return ownerError(m.error);
  return OWN_HOLDS.has(m.errorCode) ? m.error : ownerError(m.error, 'the host could not attach the mount');
}
