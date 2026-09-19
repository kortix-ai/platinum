// The dashboard names storage the way the product does: a volume is either
// Shared or Local. Which engine backs a Shared Volume is an operational detail
// of the fleet, not a property a tenant chose, cares about, or can act on — so
// it never reaches this UI. The admin panel is the surface that still names
// engines, because an operator debugging a host needs the real one.
//
// Two leaks are closed here, and they leak by different routes:
//   1. the TYPE badge, which read the *driver* column and printed it verbatim;
//   2. server error codes, which are namespaced by engine (`juicefs_*`) and
//      were rendered raw — a delete failure showed `juicefs_host_command_failed`
//      in the volumes table.

/** The only two kinds the product exposes. */
export type VolumeKind = 'shared' | 'local';

// Rows arrive straight from the API with every column the route returns, so the
// shape stays open: only `type` is read here, and naming it alone would make a
// caller passing a whole volume fail the excess-property check.
type VolumeLike = { type?: unknown; [key: string]: unknown } | null | undefined;

/**
 * The badge label. Driven by `type`, never by `driver`: every Shared Volume
 * reads "shared" whichever engine is behind it, which is the whole point.
 * Anything that is not explicitly shared is local — a row that arrives without
 * a type is a legacy local row, and mislabelling one as shared would offer it
 * actions (detach-many, checkpoints) that its backing storage cannot perform.
 */
export function volumeKindLabel(volume: VolumeLike): VolumeKind {
  return (volume && typeof volume === 'object' && (volume as { type?: unknown }).type === 'shared')
    ? 'shared'
    : 'local';
}

// Codes a tenant can actually provoke, in the words of the thing they did.
// Anything absent falls through to the generic line below rather than being
// humanised from its identifier: `juicefs_host_command_failed` de-prefixed and
// spaced still says "host command failed", which is engine trivia to a tenant
// and tells them nothing about what to do next.
const STORAGE_ERROR_COPY: Record<string, string> = {
  juicefs_attachment_not_attached: 'That mount is no longer attached. Refresh and try again.',
  juicefs_bootstrap_busy: 'Shared storage is still starting up. Try again shortly.',
  juicefs_bootstrap_configuration_unavailable: 'Shared storage is not configured. Contact your operator.',
  juicefs_bootstrap_host_unavailable: 'No host can serve Shared Volumes right now. Try again shortly.',
  juicefs_bootstrap_identity_mismatch: 'Shared storage is not configured. Contact your operator.',
  juicefs_checkpoint_busy: 'Another checkpoint is already running on this volume.',
  juicefs_checkpoint_git_mutation_active: 'A branch operation is running on this volume. Wait for it to finish.',
  juicefs_checkpoint_lifecycle_active: 'This volume is busy. Wait for its current operation to finish.',
  juicefs_checkpoint_rw_detach_required: 'Detach the read/write mount before checkpointing this volume.',
  juicefs_checkpoint_volume_unavailable: 'This volume is not available to checkpoint right now.',
  juicefs_completion_receipt_uncertain: 'The result of that operation is not confirmed yet. Refresh in a moment.',
  juicefs_configuration_unavailable: 'Shared storage is not configured. Contact your operator.',
  juicefs_direct_file_api_unavailable: 'File operations are not available on Shared Volumes. Use a sandbox mount.',
  juicefs_emergency_write_lock: 'Shared storage is read-only while our team checks it. Your data is preserved.',
  juicefs_filesystem_recovery_active: 'Shared storage needs attention. Your data is preserved, and Local Volumes are unaffected.',
  juicefs_host_command_failed: 'The host could not complete that operation. Try again, or contact your operator if it repeats.',
  juicefs_host_incompatible: 'No host can serve this volume right now. Try again shortly.',
  juicefs_resize_growth_disabled: 'This volume cannot be resized.',
  juicefs_resize_in_progress: 'A resize is already running on this volume.',
  juicefs_resize_usage_reconcile_active: 'Usage is being recounted. Try the resize again shortly.',
  juicefs_resize_volume_busy: 'This volume is busy. Wait for its current operation to finish.',
  juicefs_snapshot_delete_active: 'That checkpoint is being deleted.',
  juicefs_snapshot_host_incompatible: 'No host can serve this checkpoint right now. Try again shortly.',
  juicefs_snapshot_not_ready: 'That checkpoint is not ready yet.',
  juicefs_snapshot_restore_active: 'A restore is already running from this checkpoint.',
  juicefs_storage_mismatch: 'This volume was created against different storage and cannot be reached. Contact your operator.',
  juicefs_usage_lifecycle_active: 'This volume is busy. Wait for its current operation to finish.',
  juicefs_usage_reconcile_in_progress: 'Usage is being recounted. Try again shortly.',
  juicefs_usage_volume_busy: 'This volume is busy. Wait for its current operation to finish.',
  juicefs_volume_lifecycle_busy: 'This volume is busy. Wait for its current operation to finish.',
  juicefs_volume_max_count: 'You have reached your Shared Volume limit. Delete a volume you no longer need, or ask us to raise the limit.',
  // Same cap, different advice. Deleting another volume is the obvious move and
  // the one that cannot help here: the slots are held by deletes that are
  // already waiting on us, so the honest instruction is to wait or escalate.
  juicefs_volume_max_count_manual_recovery: 'You have reached your Shared Volume limit, and some of those volumes are held by a delete that needs our attention. We have been alerted; contact support if it persists.',
  juicefs_volume_not_empty: 'This volume still has data. Empty it before deleting.',
  juicefs_volume_not_found: 'That volume no longer exists. Refresh the list.',
  juicefs_write_locked: 'This volume is read-only right now. Your data is preserved.',
  // Product-level codes, not engine codes: these two arrive on a volume's
  // `deletion_error` and describe a state a tenant has to act on, so they are
  // named for the product and mapped here rather than collapsing to the
  // generic line the way an unmapped engine code does.
  //
  // Before this existed, a delete parked for manual recovery read as
  // `{"state":"deleting","deletion_error":null}` for ever — a spinner with no
  // error, which says "nothing is wrong" about a volume that needs a human.
  volume_delete_awaiting_recovery: 'This delete needs our attention before it can finish. Your data is preserved, and our team has been alerted.',
  volume_delete_abandoned: 'We could not complete this delete and have returned the volume to service. Your data is intact — delete it again when you are ready.',
};

const GENERIC_STORAGE_FAILURE = 'Shared storage could not complete that operation. Try again shortly.';

// Matches an engine-namespaced error code, which is the machine-readable
// contract and must keep flowing to callers on `err.body` — only the human
// string is rewritten.
const ENGINE_CODE = /^juicefs_[a-z0-9_]+$/;
// Free prose from a server (or a thrown client Error) that happens to name the
// engine. Rewritten in place so the rest of the sentence survives. Kept as two
// literals rather than one shared `/g` regex: `.test()` on a global regex
// advances `lastIndex`, so a single shared instance answers differently on
// consecutive calls.
const ENGINE_WORD_TEST = /juicefs/i;
const ENGINE_WORD_ALL = /juicefs/gi;

/**
 * The one funnel every server- or client-originated storage message passes
 * through before a user reads it. Unmapped engine codes collapse to one
 * generic line rather than being shown, so a code added later cannot leak by
 * default — the failure mode is a vaguer message, never a leaked engine name.
 */
export function userFacingStorageError(raw: unknown): string {
  if (typeof raw !== 'string') return raw == null ? '' : String(raw);
  const text = raw.trim();
  if (!text) return '';
  const mapped = STORAGE_ERROR_COPY[text];
  if (mapped) return mapped;
  if (ENGINE_CODE.test(text)) return GENERIC_STORAGE_FAILURE;
  if (!ENGINE_WORD_TEST.test(text)) return text;
  // Lower case is right in every position but the first, so substitute in lower
  // case and re-capitalise only a sentence that now opens with the phrase.
  const rewritten = text.replace(ENGINE_WORD_ALL, 'shared storage');
  return ENGINE_WORD_TEST.test(text.slice(0, 7))
    ? rewritten.charAt(0).toUpperCase() + rewritten.slice(1)
    : rewritten;
}
