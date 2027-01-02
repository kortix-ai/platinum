// Volumes — named, versioned filesystems that outlive any sandbox.
//
// A mount is a working copy. In a `drive` volume (the default) it syncs on
// its own: writes are committed every few seconds, others' commits arrive
// within seconds, and a file two writers changed keeps both versions. In a
// `git` volume nothing moves until you commit and pull, and the last writer
// wins per file. Every commit is a version you can tag, restore or fork.
//
//   const vol = await pt.volumes.open('data');                 // get or create
//   await vol.files.write('/config.json', JSON.stringify(cfg));
//   const sbx = await pt.sandboxes.create({
//     template: 'base',
//     volumes: { '/data': vol, '/ref': other.subdir('/users/42').readOnly() },
//   });
//   await sbx.volumes.get('/data').commit();                  // durable in S3 on return
//
// File calls need no sandbox: they are served by the volume's gateway host.

import type { components } from './generated/schema.js';
import {
  PlatinumError, ValidationError, NotFoundError, CommitFailedError, RateLimitError, PlatinumTimeoutError,
  PlatinumConnectionError, ConflictError, errorFromResponse,
} from './errors.js';
// Type-only: keeps this module out of a runtime import cycle with index.ts.
import type { Platinum } from './index.js';
import { resourceIdSegment } from './resource-id.js';
import { resumableBody } from './download.js';

// ───────────────────────── wire types ─────────────────────────

/** GET /v1/volumes/{v} — the wire shape behind a {@link Volume}. */
export type SyncMode = 'drive' | 'git';
/**
 * `sharedfs` is a Drive: one live file system every mount reads and writes at once, no
 * commits. `block` is a Disk: a private copy per mount, shared by commits (history, tags,
 * fork, exclusive mounts). Fixed at create; a create without one makes `sharedfs` while a host serves Drives, `block` otherwise.
 */
export type VolumeType = 'sharedfs' | 'block';

/** What `Volume.convert` makes the volume. The names come from the API's spec (generated types). */
export type VolumeConvertTarget = NonNullable<components['schemas']['VolumeConvertRun']['to']>;
/**
 * The targets at runtime (the CLI's argument, the MCP tool's enum). Checked against the generated type both
 * ways, so a rename in the API fails the build here until this list follows it.
 */
export const VOLUME_CONVERT_TARGETS = ['shared', 'block'] as const satisfies readonly VolumeConvertTarget[];
type _AllTargets = Exclude<VolumeConvertTarget, typeof VOLUME_CONVERT_TARGETS[number]> extends never ? true : never;
const _allTargets: _AllTargets = true; void _allTargets;

/** A volume's latest conversion between a Disk and a Drive (`Volume.convert`, `Volume.conversion`). */
export type VolumeConvertRun = {
  /** vcr_…; absent when state is `none`. */
  id?: string;
  volume_id: string;
  to?: VolumeConvertTarget;
  /** none: never asked. running. done: see result. interrupted: the control plane running it stopped; convert again to resume. */
  state: 'none' | 'running' | 'done' | 'interrupted';
  /**
   * converted | already | blocked | busy | failed; null while running. busy: a sandbox held the mount; convert again
   * once it is stopped. rolled_back (to shared only): the Drive mounts could not be attached; the volume is a Disk again.
   */
  result?: 'converted' | 'already' | 'blocked' | 'busy' | 'failed' | 'rolled_back' | null;
  step?: string | null;
  detail?: string | null;
  /** Running sandboxes switched without a restart. */
  live_mounts?: number | null;
  /** How long writes under the mount path were refused while the mounts switched. */
  pause_ms?: number | null;
  started_at?: string;
  finished_at?: string | null;
  /** The volume's type now (`conversion()` only). */
  type?: VolumeType;
};

/** `convert(to, { dryRun: true })`: the checks passed; nothing started. */
export type VolumeConvertCheck = { dry_run: true; volume_id: string; to: VolumeConvertTarget; eligible: true; logical_bytes: number; file_count: number };

/**
 * A Disk's own history retention, in place of the default policy (the
 * newest 50 commits and every commit of the last 7 days, thinned to one per 10
 * minutes once older than an hour).
 * - `never_expire`: no commit ever expires or is thinned. The volume's
 *   stored-bytes budget is the larger of the operator's limit (400 GiB by
 *   default) and 4 x its size; `max_stored_bytes` (1 GiB up to that limit)
 *   only lowers it.
 * - `window`: the default rule with these numbers (`days` 1-3650, `keep_last` 1-100000).
 * A Drive takes none (400), and a Disk with one is never converted to a Drive.
 */
export type VolumeRetention =
  | { mode: 'never_expire'; max_stored_bytes?: number | null }
  | { mode: 'window'; days: number; keep_last: number };

export interface VolumeData {
  id: string;
  name: string;
  kind: 'volume' | string;
  /** Absent from older control planes, whose volumes are all Disks. */
  type?: VolumeType;
  temporary: boolean;
  head_commit_id: string;
  size_limit_bytes: number;
  logical_bytes: number;
  unique_bytes: number;
  file_count: number;
  region: string | null;
  forked_from: { volume_id: string; commit_id: string } | null;
  /** How a Disk syncs; not its type. `'drive'`: on its own, keeping both versions on a conflict (every new volume). `'git'`: an older volume that changes only on commit and pull, until it is converted. */
  sync_mode: SyncMode;
  /**
   * What an acknowledged fsync survives: 'async' (a host loss loses at most
   * the RPO) or 'fsync' (it survives losing the host, on a sandbox's root
   * disk or an exclusive mount only; every other mount runs `'commit'`). Set
   * with PATCH; applies from each mount's next start. Absent from older
   * control planes.
   */
  durability?: 'async' | 'fsync';
  /** The volume's own history retention; null: the default policy. Set at create or with `setRetention`. Absent from older control planes. */
  retention?: VolumeRetention | null;
  /**
   * GET and PATCH of one volume: what `durability` gets on the live writable
   * mounts. `'fsync'` when every one runs `'peer'`, `'async'` when any runs
   * `'commit'`, null when an `'fsync'` volume has none. Absent from an older API.
   */
  durability_effective?: 'async' | 'fsync' | null;
  /** Why `durability_effective` is not `'fsync'` for an `'fsync'` volume (`'shared_mount'`, `'not_mounted'`, ...); null otherwise. */
  durability_fallback_reason?: string | null;
  created_at: string;
  updated_at: string;
  last_commit_at: string | null;
  live_mounts: number;
  /** GET /v1/volumes/{v} only (`get()`, `refresh()`): what this volume may hold. */
  limits?: VolumeOwnLimits;
  /** GET /v1/volumes/{v} only: what it holds now, against `limits`. */
  usage?: { logical_bytes: number; free_bytes: number; stored_bytes: number; file_count: number };
  /** GET /v1/volumes/{v} only: folders sandboxes mount by sub_path, with their last measured size. */
  folders?: VolumeMountedFolder[];
  /** GET /v1/volumes/{v} only: request bytes on the file API in the answering process. */
  transfer?: VolumeTransfer;
  /** The connected bucket, when one is (list rows carry it only when connected). */
  source?: VolumeSource | null;
}

/** Where a connected bucket is. Amazon S3, Google Cloud Storage and Tigris fill the endpoint; Cloudflare R2 takes the account endpoint; `custom` takes any https S3 endpoint. */
export type VolumeSourceProvider = 'aws' | 'r2' | 'gcs' | 'tigris' | 'custom';

/** A bucket to connect: its objects under `prefix` become the volume's files. The keys are sent once and never returned. */
export interface VolumeSourceInput {
  provider: VolumeSourceProvider;
  bucket: string;
  prefix?: string;
  /** Default `us-east-1` for `aws`, `auto` otherwise. */
  region?: string;
  /** `r2`: the https account origin. `custom`: an https origin, optionally with the path its S3 API is served under. */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary credentials' session token. */
  sessionToken?: string;
}

/** One sync run: what it copied, left alone and refused. */
export interface VolumeSourceRun {
  id: string;
  direction: 'import' | 'export' | 'verify';
  state: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  created_at: string; started_at: string | null; finished_at: string | null;
  copied: number; copied_bytes: number; unchanged: number;
  /** Keys that cannot be files, and paths on one side only (deletes are never copied). */
  skipped: number;
  /** Changed in both the bucket and the volume since the last sync: neither side was written. */
  conflicts: number;
  /** Copies that failed; for a verify run, objects missing from the volume or different in size or content. */
  failed: number;
  /** Objects (and their listed bytes) of the bucket listing an import or verify has gone through. */
  scanned?: number; scanned_bytes?: number;
  /** A failed or cancelled import that `syncSource('import', { resume: true })` continues. */
  resumable?: boolean;
  /** A verify run's counts (objects, bytes, missing, size_mismatch, content_mismatch, md5_checked, sha256_checked, ...). */
  summary?: Record<string, number>;
  problems: Array<{ path: string; reason: string }>;
  error: { code: string; message: string } | null;
}

/** A connected bucket, without its keys. */
export interface VolumeSource {
  id: string;
  provider: VolumeSourceProvider;
  endpoint: string; region: string; bucket: string; prefix: string;
  state: 'importing' | 'exporting' | 'verifying' | 'ready' | 'error';
  error: { code: string; message: string } | null;
  last_import_at: string | null; last_export_at: string | null; created_at: string;
  last_run: VolumeSourceRun | null;
}

/** The wire shape of a source to connect. */
export function sourceBody(s: VolumeSourceInput): Record<string, string> {
  return {
    provider: s.provider, bucket: s.bucket,
    ...(s.prefix !== undefined ? { prefix: s.prefix } : {}),
    ...(s.region !== undefined ? { region: s.region } : {}),
    ...(s.endpoint !== undefined ? { endpoint: s.endpoint } : {}),
    access_key_id: s.accessKeyId, secret_access_key: s.secretAccessKey,
    ...(s.sessionToken !== undefined ? { session_token: s.sessionToken } : {}),
  };
}

/** The limits of one volume. */
export interface VolumeOwnLimits {
  /** The filesystem size. A write past it: 403 `quota_exceeded`, limit `bytes`. */
  size_bytes: number;
  /** Object-storage budget, history and pending uploads included. Past it: 403 `quota_exceeded`, limit `stored_bytes`. */
  stored_bytes: number;
  /** The folder-mount cap: the most a folder mounted by sub_path may hold (422 `sub_path_too_large`). */
  sub_path_max_bytes: number;
  /** One file, at most (413 `file_too_large`). */
  max_file_bytes: number;
  /** One `files.write` body, at most (413 `payload_too_large`); larger files go through `upload`. */
  single_put_max_bytes: number;
}

export interface VolumeMountedFolder {
  path: string;
  /** null: no image of it was derived yet. */
  bytes: number | null;
  commit_id: string | null;
  measured_at: string | null;
  max_bytes: number;
  mountable: boolean | null;
}

/** Request bytes on the /v1 file API, counted by the control-plane process that answered. */
export interface VolumeTransfer {
  scope: 'process';
  since: string;
  /** null = no cap. Past it: 429 `transfer_limit_exceeded`, Retry-After 1. */
  max_inflight_bytes: number | null;
  inflight_bytes: number;
  inflight_requests: number;
  bytes_in: number;
  bytes_out: number;
  requests: number;
  refused: number;
  /** Organization view only: the per-volume cap. */
  max_inflight_bytes_per_volume?: number | null;
}

/** `files.usage()`: a folder's size as a sub_path mount counts it, against the folder-mount cap. */
export interface VolumeFolderUsage {
  path: string;
  commit_id: string;
  /** null: nothing at the path. */
  type: 'dir' | 'file' | null;
  /** A lower bound when `complete` is false. */
  bytes: number;
  files: number;
  dirs: number;
  complete: boolean;
  stopped: 'cap' | 'entries' | null;
  sub_path_max_bytes: number;
  /** null: the walk stopped at its entry budget while still under the cap. */
  mountable: boolean | null;
}

export interface VolumeFileEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  /** Unix milliseconds. */
  mtime: number;
  /** Permission bits and owner. In listings only from hosts that send them. */
  mode?: number;
  uid?: number;
  gid?: number;
  /** A symlink's target. In listings only from hosts that send it. */
  symlink_target?: string | null;
}

export interface VolumeStat extends VolumeFileEntry {
  mode: number;
  uid: number;
  gid: number;
  symlink_target: string | null;
  version: string | null;
  commit_id: string;
}

export interface VolumeOverwrite { path: string; reason: 'newer_remote_replaced' | 'resurrected' | 'type_change' | string; }
export interface VolumeSkip { path: string; reason: 'delete_lost_to_newer_remote' | 'dir_kept_unseen_children' | string; }

/** The answer to every mutation: a sandbox commit, a pull, or a file call. */
export interface CommitResult {
  commit_id: string;
  outcome: 'fast' | 'merged' | 'queued' | 'noop';
  head_commit_id: string;
  /** Paths whose newer remote version this commit replaced (capped at 1000). */
  overwritten: VolumeOverwrite[];
  skipped: VolumeSkip[];
  overwritten_count: number;
  duration_ms: number;
}

/** The answer to a detach. */
export interface DetachResult {
  /** The commit it made, or null. */
  commit: CommitResult | null;
  /** What is left to do in the sandbox, when there is something: the command that opens a folder that still refuses writes. */
  note?: string;
}

export interface VolumeCommit {
  id: string;
  volume_id: string;
  seq: number | null;
  on_head: boolean;
  /** How the commit landed: `init` (a new volume), `fast`/`api`/`import` on head,
   *  `side` (a mount's commit that raced another writer; see `merge`), `merge`,
   *  `orphan` (a deleted sandbox's final commit), `fork` or `restore`. */
  kind: 'init' | 'fast' | 'api' | 'import' | 'merge' | 'side' | 'orphan' | 'fork' | 'restore' | (string & {});
  parent_id: string | null;
  base_id: string | null;
  merged_from: string[];
  author: { kind: 'sandbox' | 'api_key' | 'user' | 'system' | string; id: string | null; mount_id?: string | null };
  /** Who `author` wrote this commit for, as a REST write, upload, copy, move, removal, new folder or restore named it
   *  (`on_behalf_of`); null when none was named. Stored as the caller sent it, beside `author`, never in its place.
   *  A merge commit carries its side commits' pair when all carry the same one, else null. Null on a Drive's own
   *  commits; a volume converted from a Disk to a Drive keeps the pair on its earlier Disk commits. */
  on_behalf_of?: { kind: string; id: string; label: string } | null;
  /** Why, as the same request named it (`message`); null when none was named. */
  message?: string | null;
  created_at: string;
  logical_bytes: number;
  file_count: number;
  overwritten_count: number;
  tags: string[];
  /** When the version was redacted (`Volume.redact`): its files are deleted and every other read of it is a 410
   *  `version_redacted`; `message` is the fixed text. Null otherwise; absent from older control planes. */
  redacted_at?: string | null;
  stats?: {
    changed_paths: number; deleted_paths: number; dirty_blocks: number;
    uploaded_blocks: number; uploaded_bytes: number; duration_ms: number;
  };
}

/**
 * One redaction of a Disk's versions (`Volume.redact`). It never holds file content: `removed_paths`
 * lists the paths each redacted version added or changed.
 */
export interface VolumeRedaction {
  id: string;
  volume_id: string;
  /** `running`: the host computes or scrubs. `cleaning`: redacted; the last bucket writes are retried. `failed`: see `error`; nothing changed. */
  state: 'running' | 'cleaning' | 'done' | 'failed';
  dry_run: boolean;
  commits: string[];
  reason: string;
  requested_by: { api_key_id: string | null; user_id: string | null };
  created_at: string;
  finished_at: string | null;
  removed_paths: Array<{ commit_id: string; paths: string[] }>;
  plan: {
    versions: Array<{ commit_id: string; base_id: string | null; sub_path: string }>;
    /** Kept versions that hold the content: any `live` entry refuses the redaction; residue and clean-journal units are zeroed. */
    holders: Array<{ commit_id: string; live: Array<{ path: string | null; owner: 'file' | 'journal' | 'metadata' | string; units: number }>; residue_units: number; journal_units: number }>;
    /** The versions that get a new image with the units zeroed; every file reads as before. */
    scrub: string[];
    units: number | null;
    journal_units: number | null;
    forks: Array<{ volume_id: string; name: string; commit_id: string }>;
    blockers: Record<string, unknown> | null;
    /** The refusal a real run would get (a dry run) or got. */
    refusal: Record<string, unknown> | null;
  };
  error: Record<string, unknown> | null;
}

/** `Volume.commit()`: the barrier a reader waits on, and each mount's commit. */
export interface VolumePublish {
  /** The first head commit that holds every commit below: pass it to `waitFor`. */
  commit_id: string;
  head_commit_id: string;
  commits: Array<{ mount_id: string; sandbox_id: string; commit_id: string; outcome: CommitResult['outcome'] }>;
}

/** `Volume.waitFor()`: the mounts it waited on and whether each shows the commit. */
export interface VolumeWaitResult {
  commit_id: string;
  /** The first head commit that holds `commit_id`; null while it is still merging. */
  head_commit_id: string | null;
  applied: boolean;
  mounts: Array<{ mount_id: string; sandbox_id: string; mounted_commit_id: string | null; applied: boolean }>;
}

export interface VolumeMount {
  id: string;
  sandbox_id: string;
  volume_id: string;
  volume_name: string;
  mount_path: string;
  read_only: boolean;
  subdir: string;
  state: 'pending' | 'mounting' | 'mounted' | 'committing' | 'pulling' | 'unmounting' | 'unmounted' | 'unflushed' | 'lost' | 'failed' | string;
  generation: number;
  base_commit_id: string;
  mounted_commit_id: string;
  last_commit_id: string | null;
  last_commit_at: string | null;
  dirty_bytes: number;
  unflushed: boolean;
  /** The share mode the attach asked for (`'private'` when it named none). */
  share?: VolumeShareMode;
  /** What the mount runs: `'node'` for a Drive (shared live), `'private'` for a Disk (its own copy). */
  share_effective?: VolumeShareMode;
  /** Why a `'node'` request runs private (`'block_private'`: a Disk mount is always private); null otherwise. */
  share_fallback_reason?: string | null;
  /**
   * The volume's head holds a commit this mount did not write and does not
   * show: it sees that change only after a pull. Never true for node-shared,
   * pinned or ended mounts. Absent from an older API.
   */
  stale?: boolean;
  /** When a write through the mount survives the loss of its host. Absent from an older API. */
  durability?: VolumeDurability;
  /**
   * Why a mount of an `'fsync'` volume runs `'commit'`: `'read_only'`,
   * `'sub_path'`, `'shared_mount'` (only a root disk or an exclusive mount is
   * the volume's single writer), `'no_host'`, `'host_too_old'`,
   * `'restart_pending'` (opened before the volume asked for `'fsync'`; its
   * next start runs `'peer'`). null otherwise.
   */
  durability_fallback_reason?: string | null;
  /**
   * `false`: asked for with `required: false` (`VolumeMountSpec.optional()`):
   * the mount never fails its create or attach. While it cannot be mounted
   * the platform holds it: `state` `'pending'` (retried with backoff, see
   * `retry_at`) or `'failed'` (retried when the volume's head changes), with
   * `code` and `error`. Absent from an older API (read it as `true`).
   */
  required?: boolean;
  /** Machine code of the mount's last failure (e.g. `'sub_path_deriving'`, `'sub_path_too_large'`); null when it never failed or is mounted since. */
  code?: string | null;
  /** When the platform next tries a held `'pending'` optional mount; null otherwise. */
  retry_at?: string | null;
  /** How many times the platform has tried a held optional mount again. */
  attempts?: number;
  /** `sub_path_too_large`: the folder's size and the largest a sub_path mount may take. */
  bytes?: number | null;
  max_bytes?: number | null;
  created_at: string;
}

/**
 * `'commit'`: a write is safe once a commit carrying it is stored, not when
 * fsync returns. `'peer'`: an acknowledged fsync is already off the host (a
 * root disk or exclusive mount of an `'fsync'` volume). `'node'` is reserved.
 */
export type VolumeDurability = 'commit' | 'node' | 'peer';

/**
 * Accepted for compatibility and ignored: a Disk mount is always
 * private (its own disk) and counts toward `max_mounts_per_sandbox`, `'node'`
 * included; a Drive mount is always shared. See
 * `VolumeMount.share_effective`.
 */
export type VolumeShareMode = 'node' | 'private';

/** Accepted for compatibility and ignored (see `VolumeShareMode`). */
export type VolumeShareFallback = 'refuse' | 'private';

export interface VolumeTag { name: string; commit_id: string; created_at: string; }

/** One finding of `Volume.health()`, worst first. */
export interface VolumeHealthReason {
  /** e.g. `gateway_lock_held`, `upload_intent_stale`, `mount_stuck_unmounting`, `merge_queue_stalled`, `mount_stale`. */
  code: string;
  severity: 'stuck' | 'degraded' | 'notice';
  message: string;
  since: string | null;
  age_seconds: number | null;
  /** What it is about: an intent, a merge job, a mount, a host command. */
  ref?: Record<string, string | number | null>;
}

/** Why a volume is stuck (`GET /v1/volumes/{v}/health`). */
export interface VolumeHealth {
  volume_id: string;
  /** `stuck`: writes, commits or detaches wait on something that will not end by itself. */
  status: 'ok' | 'degraded' | 'stuck';
  /** The worst reason's code; null when ok. */
  reason: string | null;
  reasons: VolumeHealthReason[];
  checked_at: string;
  head: { commit_id: string | null; seq: number; durable_seq: number; last_commit_at: string | null; sync_mode: string };
  gateway: {
    host_id: string | null; healthy: boolean | null; probe: 'ok' | 'skipped' | 'unsupported' | 'unreachable';
    lock: {
      source: 'gateway' | 'inferred'; held: boolean; waiters: number | null;
      holder: { kind: string; id: string | null; host_id: string | null; since: string | null; age_seconds: number | null } | null;
    };
  };
  intents: { open: number; oldest_age_seconds: number | null; items: Array<Record<string, unknown>> };
  merge_queue: { depth: number; pending: number; running: number; parked: number; oldest: Record<string, unknown> | null; running_command: Record<string, unknown> | null; oldest_parked: Record<string, unknown> | null };
  mounts: { live: number; items: Array<Record<string, unknown> & { mount_id: string; state: string; stale: boolean | null; commits_behind: number | null }> };
  pending_blocks: { count: number; commits: number; oldest_age_seconds: number | null; hosts: string[]; lost: number; last_lost_at: string | null };
}

export interface VolumeLimits {
  /** null = unlimited. */
  max_volumes: number | null;
  max_bytes_per_volume: number;
  /** Organization budget for stored volume bytes, history included. null = unlimited. */
  max_stored_bytes?: number | null;
  commits_per_minute: number;
  /** Disk mounts per sandbox, each a disk in the VM, share "node" included. Drive mounts do not count. */
  max_mounts_per_sandbox: number;
  /** Mounts per sandbox of any engine. Absent from an older API. */
  max_total_mounts_per_sandbox?: number;
  /** Always false, kept for compatibility: a share "node" mount of a Disk runs private. */
  node_share?: boolean;
  /** The older name of `sub_path_max_bytes`. */
  subdir_max_bytes: number;
  used_volumes: number;
  /** Against `max_stored_bytes`. Absent from an older API. */
  used_stored_bytes?: number;
  /** The folder-mount cap (sub_path), at most `max_bytes_per_volume`. Absent from an older API. */
  sub_path_max_bytes?: number;
  /** One file, at most. Absent from an older API. */
  max_file_bytes?: number;
  /** One `files.write` body, at most. Absent from an older API. */
  single_put_max_bytes?: number;
  max_request_body_bytes?: number;
  upload?: { max_files: number; max_blocks: number; block_bytes: number; max_in_progress: number; lease_seconds: number };
  /** null = no file-API rate limit for this organization. */
  file_requests_per_second?: number | null;
  transfer?: VolumeTransfer;
}

export interface VolumePage { volumes: Volume[]; nextCursor: string | null; }
/** One page of `files.listPage()`. Pass `at: commitId` with `cursor` to keep
 *  reading the same version while others write. */
export interface VolumeFilePage { entries: VolumeFileEntry[]; nextCursor: string | null; commitId: string; }
/** One side of a `diff()` change: the entry as one commit holds it. */
export interface VolumeDiffSide { type: 'file' | 'dir' | 'symlink' | 'other'; size: number; mode: number; mtime: number; }
/** One changed path between two commits. `path` is the path in `to` (in
 *  `from` for a delete); `old_path` is set for a rename. */
export interface VolumeDiffChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string; old_path: string | null; type: 'file' | 'dir' | 'symlink' | 'other';
  before: VolumeDiffSide | null; after: VolumeDiffSide | null;
}
/** One page of `diffPage()`. */
export interface VolumeDiffPage { fromCommitId: string; toCommitId: string; changes: VolumeDiffChange[]; nextCursor: string | null; }
export interface VolumeDiffOptions {
  /** Commit id, tag or `head`. Default: the parent of `to`. */
  from?: string;
  /** Commit id, tag or `head` (default). */
  to?: string;
  /** Only changes under this directory (either side of a rename). */
  path?: string;
  limit?: number;
}
export interface VolumeHistoryPage { commits: VolumeCommit[]; nextCursor: string | null; }

/** `files.write` answer: the commit plus what landed. `version` is absent when
 *  a large write went through the upload protocol. */
export type VolumeWriteResult = CommitResult & { path: string; size: number; version?: string };

/** `files.upload` answer: the last commit, plus totals across every batch. */
export type VolumeUploadResult = CommitResult & {
  files: number;
  /** Blocks the server did not already have, and their bytes. Zero on a re-upload. */
  uploaded_blocks: number;
  uploaded_bytes: number;
  /** One commit per batch of at most 10,000 files. */
  commits: CommitResult[];
};

export interface PullResult {
  commit: CommitResult | null;
  head_commit_id: string;
  mounted_commit_id: string;
  generation: number;
}

// ───────────────────────── constants ─────────────────────────

/** Volume block size and upload chunk size: 1 MiB. */
export const VOLUME_BLOCK_SIZE = 1_048_576;
/**
 * Largest body `files.write` sends as one request; anything bigger goes
 * through the upload protocol (1 MiB blocks, each retried on its own). One
 * request has to finish inside the edge's ~100 s origin timeout, which 8 MiB
 * does down to ~100 KB/s. The server itself accepts up to 64 MiB.
 */
export const VOLUME_MAX_PUT_BYTES = 8 * 1_048_576;
const PLAN_MAX_FILES = 10_000;
const PLAN_MAX_BLOCKS = 1_000_000;
const BLOCK_PUT_CONCURRENCY = 16;
const COMMIT_RETRIES = 3;
/** Attempts per block (and per refused plan or commit call) before an upload gives up. */
const UPLOAD_RETRIES = 8;
const RETRY_WAIT_CAP_MS = 30_000;
/** How long a plan waits, in all, for one of the org's upload slots to free up. */
const PLAN_WAIT_BUDGET_MS = 10 * 60_000;
/** Blocks in flight before the link's speed is known. */
const SLOW_START_BLOCKS = 4;
/** Aim for each block to take about this long, so a slow link runs fewer at once. */
const TARGET_BLOCK_MS = 20_000;
const BLOCK_TIMEOUT_MIN_MS = 60_000;
const BLOCK_TIMEOUT_MAX_MS = 300_000;
const TEMP_HEARTBEAT_MS = 30_000;
const LONG_CALL_MS = 180_000;
/** How long `SandboxVolume.commit()` waits, in all, for a commit still running. */
const COMMIT_WAIT_BUDGET_MS = 15 * 60_000;
/** Seconds one commit request asks the server to wait before it answers 202 (the server caps it). */
const COMMIT_POLL_WAIT_S = 20;
/** One publish request: a server that does not answer 202 holds it up to 55 s. */
const PUBLISH_CALL_MS = 70_000;
/** Between two looks at a mount whose detach outlived its request. */
const DETACH_POLL_MS = 2_000;

const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const VOLUME_ID = /^vol_[0-9A-HJKMNP-TV-Z]{26}$/;
// Commit ids, tags and `head`. Tags are at most 63 characters on the server.
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

// `await using` needs the well-known symbol; older runtimes get the registered one.
const asyncDispose: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: symbol }).asyncDispose as typeof Symbol.asyncDispose
  ?? (Symbol.for('Symbol.asyncDispose') as typeof Symbol.asyncDispose);

// ───────────────────────── helpers ─────────────────────────

function bad(message: string, field: string): ValidationError {
  return new ValidationError(0, { field }, message, 'bad_request');
}

/** A volume name or id, validated for use as one URL segment. */
export function volumeSegment(nameOrId: string): string {
  const v = String(nameOrId ?? '');
  if (!VOLUME_ID.test(v) && !VOLUME_NAME.test(v)) {
    throw bad(`invalid volume name or id ${JSON.stringify(v)}: volume names are 1-63 letters, numbers, dots, dashes or underscores, starting with a letter or number`, 'volume');
  }
  return encodeURIComponent(v);
}

function refSegment(ref: string, label = 'ref'): string {
  const r = String(ref ?? '');
  if (!REF.test(r)) throw bad(`invalid ${label} ${JSON.stringify(r)}`, label);
  return encodeURIComponent(r);
}

function absPath(p: string, label = 'path'): string {
  const s = String(p ?? '');
  if (!s.startsWith('/') || s.includes('\0')) throw bad(`${label} must be an absolute path, got ${JSON.stringify(s)}`, label);
  return s;
}

/** The `{mount}` segment of an attach, which carries `mount_path` in the body instead. */
const ATTACH_SEGMENT = '_';

/** A mount's address in a sandbox route: its `vm_…` id, or its mount path
 *  (percent-encoded, which scoped API keys are refused; prefer the id). */
function mountSegment(pathOrId: string): string {
  const s = String(pathOrId ?? '');
  if (s.startsWith('vm_')) return resourceIdSegment(s, 'mount id');
  return encodeURIComponent(absPath(s, 'mount path'));
}

function octal(mode: number | string | undefined): string | undefined {
  if (mode === undefined) return undefined;
  if (typeof mode === 'string') return mode;
  return '0' + (mode & 0o7777).toString(8);
}

/** What `files.write` accepts: text (sent as UTF-8), bytes, a Blob, or a
 *  stream (read to the end first). Anything else is a TypeError rather than
 *  its `String()` form, so `write(p, 5)` or `write(p, {})` never lands "5" or
 *  "[object Object]" on the volume. */
export type VolumeWriteData = string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array>;

async function writeBody(data: unknown): Promise<Uint8Array | ArrayBuffer | Blob> {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data;
  if (typeof ReadableStream !== 'undefined' && data instanceof ReadableStream) {
    return new Uint8Array(await new Response(data as ReadableStream<Uint8Array>).arrayBuffer());
  }
  const got = data === null ? 'null' : Array.isArray(data) ? 'an array' : typeof data;
  throw new TypeError(`files.write: data must be a string, Uint8Array, ArrayBuffer, Blob or ReadableStream, got ${got}`);
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

/** Retry `commit_failed` (always retryable) a few times with backoff. */
async function withCommitRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof CommitFailedError) || !e.retryable || attempt >= COMMIT_RETRIES) throw e;
      const hinted = e.retryAfterSeconds !== undefined && Number.isFinite(e.retryAfterSeconds) ? e.retryAfterSeconds * 1000 : 0;
      await sleep(Math.max(hinted, 500 * 2 ** attempt));
    }
  }
}

// ── upload pacing and retries ──

function abortedError(): PlatinumConnectionError {
  return new PlatinumConnectionError(undefined, 'upload aborted by caller');
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortedError());
    const onAbort = () => { clearTimeout(t); reject(abortedError()); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A request the server refused without doing it (429, or a 503 with a code): safe to send again. */
function refused(e: unknown): boolean {
  return e instanceof RateLimitError || (e instanceof PlatinumError && e.status === 503 && !(e instanceof CommitFailedError));
}

/** A block PUT that may succeed if sent again: refused, timed out, cut off, or a 5xx from the API or the edge. */
function transient(e: unknown): boolean {
  if (e instanceof PlatinumTimeoutError || e instanceof PlatinumConnectionError) return true;
  return refused(e) || (e instanceof PlatinumError && [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(e.status));
}

/** The server's Retry-After (header or body), else exponential backoff with jitter. */
function retryWaitMs(e: unknown, attempt: number): number {
  const b = (e instanceof PlatinumError ? e.body : null) as Record<string, unknown> | null;
  const hinted = (e as { retryAfterSeconds?: number }).retryAfterSeconds
    ?? Number(b && typeof b === 'object' ? (b.retryAfterSeconds ?? b.retry_after ?? NaN) : NaN);
  const back = Math.min(RETRY_WAIT_CAP_MS, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
  return Number.isFinite(hinted) && hinted > 0 ? Math.min(RETRY_WAIT_CAP_MS, hinted * 1000) : back;
}

/**
 * Retry calls the server refused (429/503), for up to budgetMs in all, and
 * up to `dropped` whose connection was refused or cut (the API restarting).
 */
async function whileRefused<T>(fn: () => Promise<T>, budgetMs: number, signal?: AbortSignal, dropped = 0): Promise<T> {
  const until = Date.now() + budgetMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (signal?.aborted) throw abortedError();
      const wait = retryWaitMs(e, attempt);
      const cut = e instanceof PlatinumConnectionError && dropped-- > 0;
      if ((!refused(e) && !cut) || Date.now() + wait > until) throw e;
      await sleepFor(wait, signal);
    }
  }
}

/**
 * How many blocks go at once and how long each may take. The link's speed is
 * measured as blocks land: a slow uplink runs fewer blocks at once (each
 * should take about TARGET_BLOCK_MS), and a block's timeout follows from how
 * long it should take, so a 250 KB/s link neither times out 16 parallel
 * blocks nor waits minutes on a dead one. A timeout halves the width.
 */
class UploadPacer {
  private inFlight = 0;
  private cap: number;
  private waiters: Array<() => void> = [];
  private bytes = 0;
  private readonly t0 = Date.now();
  constructor(private readonly max: number) { this.cap = Math.min(max, SLOW_START_BLOCKS); }

  private rate(): number { return this.bytes > 0 ? this.bytes / Math.max(1, Date.now() - this.t0) : 0; } // bytes per ms

  width(): number {
    const r = this.rate();
    const bySpeed = r > 0 ? Math.floor((r * TARGET_BLOCK_MS) / VOLUME_BLOCK_SIZE) : this.cap;
    return Math.max(1, Math.min(this.max, this.cap, Math.max(1, bySpeed)));
  }

  timeoutMs(len: number): number {
    const r = this.rate();
    const expect = r > 0 ? (this.width() * len) / r : 0;
    return Math.round(Math.min(BLOCK_TIMEOUT_MAX_MS, Math.max(BLOCK_TIMEOUT_MIN_MS, 4 * expect)));
  }

  async acquire(): Promise<void> {
    while (this.inFlight >= this.width()) await new Promise<void>((r) => this.waiters.push(r));
    this.inFlight++;
  }

  release(): void {
    this.inFlight--;
    this.waiters.splice(0).forEach((w) => w());
  }

  landed(len: number): void {
    this.bytes += len;
    if (this.cap < this.max) this.cap++;
  }

  stalled(): void { this.cap = Math.max(1, Math.floor(this.cap / 2)); }
}

type NodeHash = { update(b: Uint8Array): NodeHash; digest(enc: 'hex'): string };
type NodeCrypto = { createHash(alg: string): NodeHash };
let nodeCrypto: Promise<NodeCrypto | null> | undefined;
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  nodeCrypto ??= import('node:crypto').then((m) => m as unknown as NodeCrypto).catch(() => null);
  const nc = await nodeCrypto;
  if (nc) return nc.createHash('sha256').update(bytes).digest('hex');
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
  let hex = '';
  for (const b of d) hex += b.toString(16).padStart(2, '0');
  return hex;
}

type NodeFs = typeof import('node:fs/promises');
let nodeFs: Promise<NodeFs> | undefined;
function fsp(): Promise<NodeFs> {
  nodeFs ??= import('node:fs/promises').catch(() => {
    throw new PlatinumError(0, undefined, 'local paths need a runtime with node:fs; pass bytes instead', 'unsupported_runtime');
  });
  return nodeFs;
}

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`;
}

// ───────────────────────── mount specs ─────────────────────────

/**
 * How to mount a volume: which one, which subdirectory, read-only or not.
 * Immutable — `subdir()` and `readOnly()` return new specs, so one spec can be
 * reused across sandboxes.
 *
 *     volumes: { '/home': vol.subdir(`/users/${uid}`), '/ref': vol.readOnly() }
 */
export class VolumeMountSpec {
  constructor(
    /** Volume id or name. */
    readonly volume: string,
    readonly subdirPath: string = '',
    readonly isReadOnly: boolean = false,
    /** Unset = the server default (`'private'`). */
    readonly shareMode?: VolumeShareMode,
    /** Accepted for compatibility and ignored (see `VolumeShareFallback`). */
    readonly shareFallback?: VolumeShareFallback,
    /** `false`: the mount never fails its create or attach (see `optional()`). */
    readonly isRequired: boolean = true,
  ) {}

  /** Mount only this subdirectory (created on mount if missing). `/` is the whole volume. */
  subdir(path: string): VolumeMountSpec {
    return new VolumeMountSpec(this.volume, absPath(path, 'subdir'), this.isReadOnly, this.shareMode, this.shareFallback, this.isRequired);
  }

  /** Mount read-only. Writes fail with EROFS; `pull()` still works. */
  readOnly(): VolumeMountSpec {
    return new VolumeMountSpec(this.volume, this.subdirPath, true, this.shareMode, this.shareFallback, this.isRequired);
  }

  /** Ask for a share mode (preview; see `VolumeShareMode`), and optionally what a node request does when it cannot be served. */
  share(mode: VolumeShareMode, fallback?: VolumeShareFallback): VolumeMountSpec {
    return new VolumeMountSpec(this.volume, this.subdirPath, this.isReadOnly, shareMode(mode),
      fallback === undefined ? this.shareFallback : shareFallback(fallback), this.isRequired);
  }

  /**
   * Never fail the create (or attach) for this mount. When it cannot be
   * mounted, the sandbox boots without it and the mount is held, `state`
   * `'pending'` or `'failed'` with a `code`; the platform attaches it once it
   * can. Nothing is at the mount path until then.
   */
  optional(): VolumeMountSpec {
    return new VolumeMountSpec(this.volume, this.subdirPath, this.isReadOnly, this.shareMode, this.shareFallback, false);
  }

  /** The `POST /v1/sandboxes` map value. `share`, `share_fallback` and `required` only when asked for. */
  toJSON(): { volume: string; read_only: boolean; subdir: string; share?: VolumeShareMode; share_fallback?: VolumeShareFallback; required?: false } {
    const out: { volume: string; read_only: boolean; subdir: string; share?: VolumeShareMode; share_fallback?: VolumeShareFallback; required?: false } = { volume: this.volume, read_only: this.isReadOnly, subdir: this.subdirPath };
    if (this.shareMode) out.share = this.shareMode;
    if (this.shareFallback) out.share_fallback = this.shareFallback;
    if (!this.isRequired) out.required = false;
    return out;
  }
}

function shareMode(mode: unknown): VolumeShareMode {
  if (mode !== 'node' && mode !== 'private') throw bad('share must be "node" or "private"', 'share');
  return mode;
}

function shareFallback(mode: unknown): VolumeShareFallback {
  if (mode !== 'refuse' && mode !== 'private') throw bad('share_fallback must be "refuse" or "private"', 'share_fallback');
  return mode;
}

/** Anything a mount accepts: a volume handle, a spec, or a volume name or id. */
export type VolumeMountInput = Volume | VolumeMountSpec | string;

export function toMountSpec(v: VolumeMountInput): VolumeMountSpec {
  if (v instanceof VolumeMountSpec) return v;
  if (v instanceof Volume) return new VolumeMountSpec(v.id);
  if (typeof v === 'string') { volumeSegment(v); return new VolumeMountSpec(v); }
  throw bad('a volume mount is a Volume, a volume.subdir()/readOnly() spec, or a volume name', 'volumes');
}

/** Serialize the `volumes` field of a sandbox create. The map form goes out as
 *  the 4.4 map; a legacy array is passed through untouched. */
export function serializeVolumeMounts(volumes: Record<string, VolumeMountInput> | unknown[]): unknown {
  if (Array.isArray(volumes)) return volumes;
  const out: Record<string, unknown> = {};
  for (const [path, v] of Object.entries(volumes)) out[absPath(path, 'mount path')] = toMountSpec(v).toJSON();
  return out;
}

// ───────────────────────── upload ─────────────────────────

type UploadSource =
  | { kind: 'bytes'; data: Uint8Array }
  | { kind: 'blob'; data: Blob }
  // nofollow: found by a tree walk, which never follows a symlink; opened
  // with O_NOFOLLOW so one swapped in after the walk is refused, not read.
  | { kind: 'path'; path: string; nofollow?: boolean };

/** Open a local source for reading, refusing a symlink where the walk saw a file. */
async function openSource(src: { path: string; nofollow?: boolean }) {
  const fs = await fsp();
  const nofollow = src.nofollow ? (fs.constants?.O_NOFOLLOW ?? 0) : 0;
  return nofollow ? fs.open(src.path, (fs.constants.O_RDONLY ?? 0) | nofollow) : fs.open(src.path, 'r');
}

interface PlannedFile {
  path: string;
  size: number;
  mode: number;
  mtime: number;
  source: UploadSource;
}

export interface UploadFileOptions { mode?: number; mtime?: number; }

/** Collects what one `files.upload()` sends. Local paths are read lazily. */
export class VolumeUploader {
  /** @internal */ readonly _entries: Array<Promise<PlannedFile | PlannedFile[] | string[]>> = [];
  /** @internal */ readonly _dirs: string[] = [];
  /** @internal */ readonly _removes: string[] = [];

  /**
   * Upload one file to `dst`. `src` is a local file path, or the bytes
   * themselves (Uint8Array, ArrayBuffer or Blob). To upload a string's
   * contents, encode it first: `new TextEncoder().encode(text)`.
   */
  file(src: string | Uint8Array | ArrayBuffer | Blob, dst: string, opts?: UploadFileOptions): this {
    const path = absPath(dst, 'dst');
    this._entries.push((async (): Promise<PlannedFile> => {
      const now = Date.now();
      if (typeof src === 'string') {
        const st = await (await fsp()).stat(src);
        if (!st.isFile()) throw bad(`${src} is not a regular file`, 'src');
        return { path, size: st.size, mode: opts?.mode ?? (st.mode & 0o7777), mtime: opts?.mtime ?? Math.floor(st.mtimeMs), source: { kind: 'path', path: src } };
      }
      if (typeof Blob !== 'undefined' && src instanceof Blob) {
        return { path, size: src.size, mode: opts?.mode ?? 0o644, mtime: opts?.mtime ?? now, source: { kind: 'blob', data: src } };
      }
      const data = src instanceof Uint8Array ? src : new Uint8Array(src as ArrayBuffer);
      return { path, size: data.byteLength, mode: opts?.mode ?? 0o644, mtime: opts?.mtime ?? now, source: { kind: 'bytes', data } };
    })());
    return this;
  }

  /** Upload a local directory tree to `dst`. Empty directories are kept;
   *  symlinks and special files are skipped. */
  dir(localDir: string, dst: string): this {
    const root = absPath(dst, 'dst');
    this._entries.push((async () => {
      const fs = await fsp();
      const out: PlannedFile[] = [];
      const walk = async (local: string, remote: string): Promise<void> => {
        const ents = await fs.readdir(local, { withFileTypes: true });
        if (ents.length === 0) this._dirs.push(remote);
        for (const e of ents) {
          const lp = `${local.replace(/\/+$/, '')}/${e.name}`;
          const rp = joinPath(remote, e.name);
          if (e.isDirectory()) await walk(lp, rp);
          else if (e.isFile()) {
            const st = await fs.lstat(lp);
            if (!st.isFile()) continue;
            out.push({ path: rp, size: st.size, mode: st.mode & 0o7777, mtime: Math.floor(st.mtimeMs), source: { kind: 'path', path: lp, nofollow: true } });
          }
        }
      };
      await walk(localDir, root);
      return out;
    })());
    return this;
  }

  /** Create an empty directory (and its parents) at `dst`. */
  mkdir(dst: string): this {
    this._dirs.push(absPath(dst, 'dst'));
    return this;
  }

  /**
   * Remove `path` in the same commit as the files and folders of this
   * upload. Removes run first, so removing `/a` and writing `/b` is a rename;
   * a folder is removed with its contents. A path the volume does not hold
   * refuses the whole commit (409 `path_not_found`) and nothing changes. The
   * removes go with the first 10,000 files: an upload that fits one plan is
   * one commit.
   */
  remove(path: string): this {
    this._removes.push(absPath(path, 'path'));
    return this;
  }
}

async function readSlice(src: UploadSource, offset: number, length: number): Promise<Uint8Array> {
  if (src.kind === 'bytes') return src.data.subarray(offset, offset + length);
  if (src.kind === 'blob') return new Uint8Array(await src.data.slice(offset, offset + length).arrayBuffer());
  const fh = await openSource(src);
  try {
    const buf = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    if (got !== length) throw new PlatinumError(0, { path: src.path }, `${src.path} changed size during upload`, 'bad_request');
    return buf;
  } finally {
    await fh.close();
  }
}

/** sha256 of every 1 MiB chunk, streaming (a 5 GiB file never sits in memory). */
async function hashBlocks(f: PlannedFile): Promise<string[]> {
  const out: string[] = [];
  if (f.source.kind === 'path') {
    const fh = await openSource(f.source);
    try {
      const buf = new Uint8Array(VOLUME_BLOCK_SIZE);
      for (let off = 0; off < f.size; off += VOLUME_BLOCK_SIZE) {
        const want = Math.min(VOLUME_BLOCK_SIZE, f.size - off);
        let got = 0;
        while (got < want) {
          const { bytesRead } = await fh.read(buf, got, want - got, off + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        if (got !== want) throw new PlatinumError(0, { path: f.source.path }, `${f.source.path} changed size during upload`, 'bad_request');
        out.push(await sha256Hex(buf.subarray(0, want)));
      }
    } finally {
      await fh.close();
    }
    return out;
  }
  for (let off = 0; off < f.size; off += VOLUME_BLOCK_SIZE) {
    out.push(await sha256Hex(await readSlice(f.source, off, Math.min(VOLUME_BLOCK_SIZE, f.size - off))));
  }
  return out;
}

// After a failure no new item starts, and the ones in flight finish before the
// first error is thrown, so nothing is still sending when the caller cancels.
async function pool<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = null as { e: unknown } | null;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      try { await fn(items[next++]); } catch (e) { failed ??= { e }; }
    }
  });
  await Promise.all(workers);
  if (failed) throw failed.e;
}

// ───────────────────────── Volume ─────────────────────────

export interface VolumeReadOptions {
  /** Commit id, tag, or `head` (default). */
  at?: string;
  /** Byte window: `offset` onward, `length` bytes (to EOF when omitted). */
  range?: { offset: number; length?: number };
  signal?: AbortSignal;
}

export interface VolumeUploadOptions {
  /** Default false: an existing path fails the batch with `path_exists`. */
  overwrite?: boolean;
  /** Most blocks in flight at once (default 16); fewer on a slow link. */
  concurrency?: number;
  /** Aborts the upload and cancels its plan. */
  signal?: AbortSignal;
  /**
   * A commit id: the upload lands only with that commit as its parent, on the
   * volume's head, never merged with another write. When the head is another
   * commit the upload raises a `ConflictError` with code `head_moved` and
   * nothing changes: read the head and upload again. An API that does not
   * check it raises `base_id_unsupported` and its plan is cancelled. Needs an
   * upload that fits one plan (10,000 files).
   */
  base_id?: string;
}

/** An upload plan that is still open (`files.uploads()`). */
export interface VolumeUploadInfo {
  upload_id: string;
  created_at: string;
  /** When it lapses unless more blocks arrive. */
  expires_at: string;
  /** Bytes held against the volume's stored-bytes budget: the blocks it still has to send. */
  reserved_bytes: number;
}

export interface VolumeWriteOptions {
  /** Default true. False refuses an existing path with `path_exists`. */
  overwrite?: boolean;
  /** Permission bits, e.g. 0o644. */
  mode?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A volume handle. Calls address it by id, so a rename never breaks a handle. */
export class Volume {
  private _data: VolumeData;
  private _heartbeat?: ReturnType<typeof setInterval>;

  constructor(readonly client: Platinum, data: VolumeData) {
    this._data = data;
  }

  get id(): string { return this._data.id; }
  get name(): string { return this._data.name; }
  get temporary(): boolean { return this._data.temporary; }
  get headCommitId(): string { return this._data.head_commit_id; }
  get sizeLimitBytes(): number { return this._data.size_limit_bytes; }
  get logicalBytes(): number { return this._data.logical_bytes; }
  get fileCount(): number { return this._data.file_count; }
  get syncMode(): SyncMode { return this._data.sync_mode ?? 'git'; }
  get type(): VolumeType { return this._data.type ?? 'block'; }
  get region(): string | null { return this._data.region; }
  get forkedFrom(): VolumeData['forked_from'] { return this._data.forked_from; }
  get createdAt(): string { return this._data.created_at; }
  get lastCommitAt(): string | null { return this._data.last_commit_at; }
  get liveMounts(): number { return this._data.live_mounts; }
  /** The last wire object this handle saw. */
  get data(): Readonly<VolumeData> { return this._data; }

  /** `JSON.stringify(volume)` gives the wire object (the handle's client is left out). */
  toJSON(): VolumeData { return { ...this._data }; }

  /** Keep `headCommitId` current after a call that moved the head. */
  private sawHead<T extends { head_commit_id?: string | null }>(r: T): T {
    if (r && typeof r.head_commit_id === 'string' && r.head_commit_id) this._data = { ...this._data, head_commit_id: r.head_commit_id };
    return r;
  }

  private get base(): string { return `/v1/volumes/${volumeSegment(this._data.id)}`; }

  /** Re-read the volume (head, sizes, live mounts). */
  async refresh(): Promise<this> {
    this._data = await this.client.request<VolumeData>('GET', this.base);
    return this;
  }

  async rename(newName: string): Promise<this> {
    volumeSegment(newName);
    this._data = await this.client.request<VolumeData>('PATCH', this.base, { name: newName });
    return this;
  }

  /** Delete the volume. Refused with `VolumeBusyError` while it is mounted. */
  async delete(opts?: { missingOk?: boolean }): Promise<void> {
    await this.client.request('DELETE', this.base, undefined, { query: { missing_ok: opts?.missingOk ? 'true' : undefined } });
    // Only once it is gone: a temporary volume whose delete was refused
    // (VolumeBusyError while mounted) stays alive only while it heartbeats.
    this.stopHeartbeat();
  }

  // ── mount specs ──
  /** Mount only this subdirectory. */
  subdir(path: string): VolumeMountSpec { return new VolumeMountSpec(this.id).subdir(path); }
  /** Mount read-only. */
  readOnly(): VolumeMountSpec { return new VolumeMountSpec(this.id).readOnly(); }
  /** Name a share mode (accepted and ignored; see `VolumeShareMode`). */
  share(mode: VolumeShareMode, fallback?: VolumeShareFallback): VolumeMountSpec { return new VolumeMountSpec(this.id).share(mode, fallback); }
  /** A mount of this volume that never fails its create or attach (`VolumeMountSpec.optional`). */
  optional(): VolumeMountSpec { return new VolumeMountSpec(this.id).optional(); }

  // ── versions ──
  /** Commits on this volume, newest first. */
  async history(opts?: { limit?: number; before?: string; includeSide?: boolean }): Promise<VolumeHistoryPage> {
    const r = await this.client.request<{ commits: VolumeCommit[]; next_cursor: string | null }>('GET', `${this.base}/commits`, undefined, {
      query: { limit: opts?.limit, before: opts?.before, include_side: opts?.includeSide ? 'true' : undefined },
    });
    return { commits: r.commits ?? [], nextCursor: r.next_cursor ?? null };
  }

  /** The file-level changes between two commits (all pages), compared from
   *  their indexes: added, modified, deleted and renamed paths, sorted by path. */
  async diff(opts?: VolumeDiffOptions): Promise<VolumeDiffChange[]> {
    const out: VolumeDiffChange[] = [];
    let cursor: string | undefined;
    for (;;) {
      const r = await this.diffPage({ ...opts, limit: opts?.limit, cursor });
      out.push(...r.changes);
      if (opts?.limit !== undefined && out.length >= opts.limit) return out.slice(0, opts.limit);
      if (!r.nextCursor) return out;
      cursor = r.nextCursor;
    }
  }

  /** One page of `diff()`. Every later page compares the commits the first
   *  page resolved, so a moving head never mixes two diffs. */
  async diffPage(opts?: VolumeDiffOptions & { cursor?: string }): Promise<VolumeDiffPage> {
    const r = await this.client.request<{ from_commit_id: string; to_commit_id: string; changes: VolumeDiffChange[]; next_cursor: string | null }>('GET', `${this.base}/diff`, undefined, {
      query: { from: opts?.from, to: opts?.to, path: opts?.path === undefined ? undefined : absPath(opts.path), limit: opts?.limit, cursor: opts?.cursor },
    });
    return { fromCommitId: r.from_commit_id, toCommitId: r.to_commit_id, changes: r.changes ?? [], nextCursor: r.next_cursor ?? null };
  }

  /** One commit by id, tag, or `head`, with its overwritten list. */
  async getCommit(ref: string): Promise<VolumeCommit & { overwritten?: VolumeOverwrite[] }> {
    return this.client.request('GET', `${this.base}/commits/${refSegment(ref)}`);
  }

  /** Point `name` at `commit` (default head). Moves an existing tag. */
  async tag(name: string, commit?: string): Promise<VolumeTag> {
    return this.client.request('PUT', `${this.base}/tags/${refSegment(name, 'tag')}`, commit ? { commit } : {});
  }

  async untag(name: string): Promise<void> {
    await this.client.request('DELETE', `${this.base}/tags/${refSegment(name, 'tag')}`);
  }

  async tags(): Promise<VolumeTag[]> {
    return (await this.client.request<{ tags: VolumeTag[] }>('GET', `${this.base}/tags`)).tags ?? [];
  }

  /** Make `ref` (commit id or tag) the head again, as a new `restore` commit.
   *  Nothing is lost: the replaced head stays in history. */
  async restore(ref: string): Promise<VolumeCommit> {
    const c = await this.client.request<VolumeCommit>('POST', `${this.base}/restore`, { to: ref });
    this._data = { ...this._data, head_commit_id: c.id };
    return c;
  }

  /**
   * Convert this volume between a Disk and a Drive, live and in place: the same id, name, size and mount paths;
   * running sandboxes are switched without a restart. `'shared'` makes a Disk a Drive;
   * `'block'` makes a Drive a Disk. Returns the run (`state: 'running'`): read it
   * with `conversion()`. `dryRun: true` runs the checks and starts nothing. Refusals throw with their code:
   * 409 `already_shared`, `already_block`, `not_drive_mode` (an older Disk whose sync the platform has not updated yet: detach all mounts and wait),
   * `temporary_volume`, `own_retention` (set `retention: null` first), `root_disk`, `exclusive_mount`,
   * `guest_cannot_share`, `host_cannot_share`, `too_large`, `block_head_gone`, `convert_in_progress`;
   * 503 `sharedfs_unavailable`, `volume_not_ready`.
   */
  async convert(to: VolumeConvertTarget, opts: { dryRun: true }): Promise<VolumeConvertCheck>;
  async convert(to: VolumeConvertTarget, opts?: { dryRun?: false }): Promise<VolumeConvertRun>;
  async convert(to: VolumeConvertTarget, opts?: { dryRun?: boolean }): Promise<VolumeConvertRun | VolumeConvertCheck> {
    return this.client.request('POST', `${this.base}/convert`, { to, ...(opts?.dryRun ? { dry_run: true } : {}) });
  }

  /** The latest conversion of this volume (`state: 'none'` when never asked), with the volume's `type` now. */
  async conversion(): Promise<VolumeConvertRun> {
    const r = await this.client.request<VolumeConvertRun>('GET', `${this.base}/convert`);
    if (r.type) this._data = { ...this._data, type: r.type };
    return r;
  }

  /**
   * Remove the content the versions `commits` added or changed, for good. Every other version reads as before.
   * `dryRun: true` returns the plan and changes nothing; otherwise `confirmDataLoss: true` is required.
   * Refusals throw with their code: 409 `content_still_live` (a kept version serves the content: its `holders`),
   * `content_in_fork`, `redaction_blocked`, `redaction_in_progress`, `volume_changed`, 410 `version_redacted`,
   * 422 `not_redactable`, `nothing_to_redact` (a named version changed only content its base already serves: add its
   * `added_by` to `commits`), `redaction_too_large`.
   * A redaction still running after 10 minutes comes back with `state: 'running'`: poll `redaction(id)`.
   */
  async redact(commits: string[], opts: { reason: string; dryRun?: boolean; confirmDataLoss?: boolean }): Promise<VolumeRedaction> {
    return this.client.request<VolumeRedaction>('POST', `${this.base}/redactions`, {
      commits, reason: opts.reason,
      ...(opts.dryRun ? { dry_run: true } : {}), ...(opts.confirmDataLoss ? { confirm_data_loss: true } : {}),
    });
  }

  /** A redaction of this volume by id. */
  async redaction(id: string): Promise<VolumeRedaction> {
    return this.client.request<VolumeRedaction>('GET', `${this.base}/redactions/${encodeURIComponent(id)}`);
  }

  /** A new volume starting at `at` (default head). Zero bytes are copied. */
  async fork(name: string, opts?: { at?: string }): Promise<Volume> {
    volumeSegment(name);
    const d = await this.client.request<VolumeData>('POST', `${this.base}/fork`, { name, ...(opts?.at ? { at: opts.at } : {}) });
    return new Volume(this.client, d);
  }

  // ── a connected bucket ──

  /** The connected bucket, or null when none is. */
  async source(): Promise<VolumeSource | null> {
    try {
      return await this.client.request<VolumeSource>('GET', `${this.base}/source`);
    } catch (e: any) {
      if (e?.status === 404 && e?.code === 'source_not_found') return null;
      throw e;
    }
  }

  /** Connect a bucket (tested first) and start importing its objects. */
  async connectSource(source: VolumeSourceInput): Promise<VolumeSource> {
    return this.client.request<VolumeSource>('POST', `${this.base}/source`, sourceBody(source));
  }

  /** Test the connected bucket's stored keys. */
  async testSource(): Promise<{ ok: true; objects_found: number; more: boolean }> {
    return this.client.request('POST', `${this.base}/source/test`, {});
  }

  /**
   * Start a sync run: `import` copies objects changed in the bucket into the volume, `export` copies
   * files changed in the volume into the bucket. Changed on both sides is a conflict and neither side
   * is written; deletes are never copied. `verify` compares the two (count, size, MD5 or SHA-256)
   * and writes neither. `resume` continues the last failed or cancelled import from where it
   * stopped. One run at a time (409 `source_busy`).
   */
  async syncSource(direction: 'import' | 'export' | 'verify' = 'import', opts?: { resume?: boolean }): Promise<VolumeSourceRun> {
    return this.client.request<VolumeSourceRun>('POST', `${this.base}/source/sync`, { direction, ...(opts?.resume ? { resume: true } : {}) });
  }

  /** Stop the running sync (409 `no_active_run` when none is). A cancelled import can be resumed. */
  async cancelSourceSync(): Promise<VolumeSourceRun> {
    return this.client.request<VolumeSourceRun>('POST', `${this.base}/source/cancel`, {});
  }

  /** Recent sync runs, newest first. */
  async sourceRuns(opts?: { limit?: number }): Promise<VolumeSourceRun[]> {
    return (await this.client.request<{ runs: VolumeSourceRun[] }>('GET', `${this.base}/source/runs`, undefined, { query: { limit: opts?.limit } })).runs ?? [];
  }

  /** Disconnect the bucket: syncing stops, the keys are forgotten, the files stay. */
  async disconnectSource(): Promise<void> {
    await this.client.request('DELETE', `${this.base}/source`);
  }

  /** Live mounts of this volume across every sandbox. */
  async mounts(): Promise<VolumeMount[]> {
    return (await this.client.request<{ mounts: VolumeMount[] }>('GET', `${this.base}/mounts`)).mounts ?? [];
  }

  /** Why the volume is stuck, if it is: its gateway lock, open uploads, merge
   *  queue, mounts and unflushed blocks, with a verdict. Read-only.
   *  `probe: false` skips asking the volume's gateway host. */
  async health(opts?: { probe?: boolean }): Promise<VolumeHealth> {
    return this.client.request<VolumeHealth>('GET', `${this.base}/health${opts?.probe === false ? '?probe=false' : ''}`);
  }

  // ── publish and wait (handoffs between sandboxes) ──
  /** Commit every read/write mount of this volume in a running sandbox (or
   *  only `mountId`) and wait for the merges. `commit_id` is the head that
   *  holds them all: a reader passes it to `waitFor`. A commit still running
   *  is polled until it lands, for up to `timeoutMs` (default 15 min) in all;
   *  past that a `PlatinumTimeoutError` names its `command_ids`, and the
   *  commits carry on. `commit_failed` is retried a few times first. */
  async commit(opts?: { mountId?: string; timeoutMs?: number }): Promise<VolumePublish> {
    const path = `${this.base}/commit`;
    const deadline = Date.now() + (opts?.timeoutMs ?? COMMIT_WAIT_BUDGET_MS);
    // A 202 is a commit still running: ask again by the ids it named. A retry
    // after a commit_failed starts over (the server joins commits still
    // pending on each mount).
    const r = await withCommitRetry(async () => {
      let commandIds: string[] | undefined;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new PlatinumTimeoutError({ command_ids: commandIds }, `POST ${path}: a commit is still running after the caller's timeout (commands ${commandIds?.join(', ')}); it continues on the host`);
        }
        const waitS = Math.max(1, Math.min(COMMIT_POLL_WAIT_S, Math.floor(left / 1000)));
        const body = commandIds ? { command_ids: commandIds } : opts?.mountId ? { mount_id: opts.mountId } : {};
        const res = await this.client.requestOnce<Response>('POST', path, body,
          { timeoutMs: PUBLISH_CALL_MS, rawResponse: true, headers: { prefer: `respond-async, wait=${waitS}` } });
        const out = await res.json() as VolumePublish & { command_ids?: string[] };
        if (res.status !== 202) return out;
        commandIds = out.command_ids ?? commandIds;
      }
    });
    return this.sawHead(r);
  }

  /** Wait until `mountId` (default: every mount in a running sandbox) shows a
   *  head that holds `commitId`. Throws `PlatinumTimeoutError` after
   *  `timeout` seconds (default 60). */
  async waitFor(commitId: string, opts?: { mountId?: string; timeout?: number }): Promise<VolumeWaitResult> {
    const path = opts?.mountId ? `${this.base}/mounts/${resourceIdSegment(opts.mountId, 'mount id')}/wait` : `${this.base}/wait`;
    const end = Date.now() + (opts?.timeout ?? 60) * 1000;
    for (;;) {
      const left = Math.max(0, Math.min(50, (end - Date.now()) / 1000));
      try {
        return await this.client.requestOnce<VolumeWaitResult>('GET', path, undefined, { query: { commit: commitId, timeout: left.toFixed(1) }, timeoutMs: left * 1000 + 15_000 });
      } catch (e) {
        if (!(e instanceof PlatinumError) || e.status !== 408) throw e;
        if (Date.now() >= end) throw new PlatinumTimeoutError(e.body, `${commitId} was not applied within ${opts?.timeout ?? 60} s`, 'wait_timeout');
      }
    }
  }

  // ── files (no sandbox needed) ──
  readonly files = {
    /** Entries under `path` (all pages). Every page reads the commit the
     *  first page saw, so a write landing mid-listing never shows a file
     *  twice or drops one. */
    list: async (path = '/', opts?: { recursive?: boolean; at?: string; limit?: number }): Promise<VolumeFileEntry[]> => {
      const out: VolumeFileEntry[] = [];
      let cursor: string | undefined;
      let at = opts?.at;
      for (;;) {
        const r = await this.files.listPage(path, { recursive: opts?.recursive, at, limit: opts?.limit, cursor });
        out.push(...r.entries);
        if (opts?.limit !== undefined && out.length >= opts.limit) return out.slice(0, opts.limit);
        if (!r.nextCursor) return out;
        cursor = r.nextCursor;
        at ??= r.commitId || undefined;
      }
    },

    /** One page of entries under `path`, with the cursor for the next and the
     *  commit it was read at. */
    listPage: async (path = '/', opts?: { recursive?: boolean; at?: string; limit?: number; cursor?: string }): Promise<VolumeFilePage> => {
      const r = await this.client.request<{ entries: VolumeFileEntry[]; next_cursor: string | null; commit_id?: string }>('GET', `${this.base}/files`, undefined, {
        query: { path: absPath(path), recursive: opts?.recursive ? 'true' : undefined, at: opts?.at, limit: opts?.limit, cursor: opts?.cursor },
      });
      return { entries: r.entries ?? [], nextCursor: r.next_cursor ?? null, commitId: r.commit_id ?? '' };
    },

    stat: async (path: string, opts?: { at?: string }): Promise<VolumeStat> =>
      this.client.request('GET', `${this.base}/files/stat`, undefined, { query: { path: absPath(path), at: opts?.at } }),

    /** A folder's size (its files' sizes summed, as a sub_path mount counts
     *  it) and whether a sub_path mount of it fits the folder-mount cap. */
    usage: async (path = '/', opts?: { at?: string }): Promise<VolumeFolderUsage> =>
      this.client.request('GET', `${this.base}/files/usage`, undefined, { query: { path: absPath(path), at: opts?.at } }),

    /** Stream a file's bytes. Symlinks are never followed (`not_a_file`). */
    read: async (path: string, opts?: VolumeReadOptions): Promise<ReadableStream<Uint8Array>> => {
      const res = await this.rawRead(path, opts);
      if (!res.body) return new ReadableStream({ start(c) { c.close(); } });
      return res.body;
    },

    readBytes: async (path: string, opts?: VolumeReadOptions): Promise<Uint8Array> =>
      new Uint8Array(await (await this.rawRead(path, opts)).arrayBuffer()),

    readText: async (path: string, opts?: VolumeReadOptions): Promise<string> =>
      (await this.rawRead(path, opts)).text(),

    /**
     * Write one file as one commit. Bodies over 8 MiB (VOLUME_MAX_PUT_BYTES)
     * switch to the upload protocol on their own, which also skips blocks the
     * volume already has and survives a slow or flaky link.
     */
    write: async (path: string, data: VolumeWriteData, opts?: VolumeWriteOptions): Promise<VolumeWriteResult> => {
      absPath(path);
      const bytes = await writeBody(data);
      const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes instanceof ArrayBuffer ? bytes.byteLength : (bytes as Blob).size;
      if (size > VOLUME_MAX_PUT_BYTES) {
        const r = await this.files.upload((up) => { up.file(bytes as Uint8Array | ArrayBuffer | Blob, path, { mode: opts?.mode }); },
          { overwrite: opts?.overwrite ?? true, signal: opts?.signal });
        return { ...r, path, size };
      }
      return this.sawHead(await this.client.request<VolumeWriteResult>('PUT', `${this.base}/files/content`, undefined, {
        query: { path, overwrite: opts?.overwrite === false ? 'false' : 'true', mode: octal(opts?.mode) },
        rawBody: bytes, headers: { 'content-type': 'application/octet-stream' },
        timeoutMs: opts?.timeoutMs ?? Math.max(this.client.timeoutMs, LONG_CALL_MS), signal: opts?.signal,
      }));
    },

    /**
     * Upload many files as one commit per 10,000 files, sending only the 1 MiB
     * blocks the volume's org does not already hold:
     *
     *     await vol.files.upload((up) => {
     *       up.dir('./dataset', '/dataset');
     *       up.file('./model.bin', '/models/model.bin');
     *     }, { overwrite: true });
     *
     * Without `overwrite`, an existing path fails the whole batch with `path_exists`.
     *
     * Each block is retried on its own (timeouts, dropped connections, 429
     * and 5xx), and fewer go at once on a slow link. A plan refused because
     * the org's upload slots are all taken waits for one (up to 10 minutes).
     * If the upload fails or `signal` aborts it, its plan is cancelled so it
     * holds no slot and reserves no bytes.
     */
    upload: async (fill: (up: VolumeUploader) => void | Promise<void>, opts?: VolumeUploadOptions): Promise<VolumeUploadResult> =>
      this.runUpload(fill, opts),

    /** Uploads planned on this volume that have not committed, been cancelled or lapsed. */
    uploads: async (): Promise<VolumeUploadInfo[]> =>
      (await this.client.request<{ uploads: VolumeUploadInfo[] }>('GET', `${this.base}/files/upload`)).uploads ?? [],

    /** Cancel an upload plan: frees its slot and its reserved bytes. Cancelling one that already ended is a no-op. */
    cancelUpload: async (uploadId: string): Promise<void> => {
      await this.client.request('DELETE', `${this.base}/files/upload/${resourceIdSegment(uploadId, 'upload id')}`);
    },

    /** Copy within this volume. Whole 1 MiB blocks are shared, not copied. */
    copy: async (src: string, dst: string, opts?: { recursive?: boolean; overwrite?: boolean }): Promise<CommitResult> =>
      this.sawHead(await this.client.request<CommitResult>('POST', `${this.base}/files/copy`, {
        src: absPath(src, 'src'), dst: absPath(dst, 'dst'), recursive: !!opts?.recursive, overwrite: !!opts?.overwrite,
      })),

    move: async (src: string, dst: string, opts?: { overwrite?: boolean }): Promise<CommitResult> =>
      this.sawHead(await this.client.request<CommitResult>('POST', `${this.base}/files/move`, {
        src: absPath(src, 'src'), dst: absPath(dst, 'dst'), overwrite: !!opts?.overwrite,
      })),

    remove: async (path: string, opts?: { recursive?: boolean }): Promise<CommitResult> =>
      this.sawHead(await this.client.request<CommitResult>('DELETE', `${this.base}/files`, undefined, {
        query: { path: absPath(path), recursive: opts?.recursive ? 'true' : undefined },
      })),
  };

  private async rawRead(path: string, opts?: VolumeReadOptions): Promise<Response> {
    const headers: Record<string, string> = {};
    if (opts?.range) {
      const { offset, length } = opts.range;
      if (!Number.isInteger(offset) || offset < 0 || (length !== undefined && (!Number.isInteger(length) || length < 1))) {
        throw bad('range needs an integer offset >= 0 and a positive length', 'range');
      }
      headers.range = `bytes=${offset}-${length !== undefined ? offset + length - 1 : ''}`;
    }
    const route = `${this.base}/files/content`;
    const res = await this.client.request<Response>('GET', route, undefined, {
      query: { path: absPath(path), at: opts?.at }, headers, rawResponse: true, signal: opts?.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* keep text */ }
      throw errorFromResponse('GET', route, res.status, body);
    }
    if ((opts as { _once?: boolean } | undefined)?._once) return res;
    // A broken or short body resumes from where it stopped, at the same commit.
    const base = opts?.range?.offset ?? 0;
    const body = resumableBody(res, (at, done, left) => this.rawRead(path, {
      at, range: { offset: base + done, length: left }, signal: opts?.signal, _once: true,
    } as VolumeReadOptions), `GET ${route}?path=${absPath(path)}`, opts?.signal);
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  private async runUpload(fill: (up: VolumeUploader) => void | Promise<void>, opts?: VolumeUploadOptions): Promise<VolumeUploadResult> {
    const up = new VolumeUploader();
    await fill(up);
    const files: PlannedFile[] = [];
    for (const e of await Promise.all(up._entries)) {
      if (Array.isArray(e)) files.push(...(e as PlannedFile[]));
      else files.push(e as PlannedFile);
    }
    const seen = new Set<string>();
    for (const f of files) {
      if (seen.has(f.path)) throw bad(`${f.path} appears twice in one upload`, 'dst');
      seen.add(f.path);
    }

    // Batches that fit one plan: ≤10k files, ≤1M blocks.
    const batches: PlannedFile[][] = [];
    let cur: PlannedFile[] = [];
    let curBlocks = 0;
    for (const f of files) {
      const blocks = Math.ceil(f.size / VOLUME_BLOCK_SIZE);
      if (cur.length && (cur.length >= PLAN_MAX_FILES || curBlocks + blocks > PLAN_MAX_BLOCKS)) {
        batches.push(cur); cur = []; curBlocks = 0;
      }
      cur.push(f); curBlocks += blocks;
    }
    if (cur.length || batches.length === 0) batches.push(cur);
    const baseId = opts?.base_id;
    if (baseId !== undefined) {
      if (typeof baseId !== 'string' || !baseId) throw bad('base_id must be a commit id', 'base_id');
      // A second plan would be built on the first one's commit, not on base_id.
      if (batches.length > 1) throw bad(`base_id needs an upload that is one commit: at most ${PLAN_MAX_FILES} files`, 'base_id');
    }

    const signal = opts?.signal;
    const concurrency = Math.max(1, opts?.concurrency ?? BLOCK_PUT_CONCURRENCY);
    const pacer = new UploadPacer(concurrency);
    const long = { timeoutMs: Math.max(this.client.timeoutMs, LONG_CALL_MS), signal };
    const commits: CommitResult[] = [];
    let uploadedBlocks = 0;
    let uploadedBytes = 0;
    for (let i = 0; i < batches.length; i++) {
      if (signal?.aborted) throw abortedError();
      const batch = batches[i];
      // Where each block's bytes live, so a missing sha can be read back.
      const where = new Map<string, { f: PlannedFile; off: number; len: number }>();
      const planFiles: Array<{ path: string; size: number; mode: number; mtime: number; blocks: string[] }> = [];
      await pool(batch.map((f, idx) => ({ f, idx })), 8, async ({ f, idx }) => {
        const blocks = await hashBlocks(f);
        blocks.forEach((sha, b) => {
          if (!where.has(sha)) where.set(sha, { f, off: b * VOLUME_BLOCK_SIZE, len: Math.min(VOLUME_BLOCK_SIZE, f.size - b * VOLUME_BLOCK_SIZE) });
        });
        planFiles[idx] = { path: f.path, size: f.size, mode: f.mode, mtime: f.mtime, blocks };
      });

      const putBlock = async (uploadId: string, sha: string) => {
        const w = where.get(sha);
        if (!w) throw new PlatinumError(0, { sha }, `server asked for block ${sha} that is not in this upload`, 'bad_request');
        const route = `${this.base}/files/upload/${uploadId}/blocks/${resourceIdSegment(sha, 'block sha')}`;
        for (let attempt = 0; ; attempt++) {
          await pacer.acquire();
          let err: unknown = null;
          try {
            const bytes = await readSlice(w.f.source, w.off, w.len);
            await this.client.requestOnce('PUT', route, undefined, {
              rawBody: bytes, headers: { 'content-type': 'application/octet-stream' }, timeoutMs: pacer.timeoutMs(w.len), signal,
            });
            pacer.landed(w.len);
          } catch (e) {
            err = e;
          } finally {
            pacer.release();
          }
          if (err === null) {
            uploadedBlocks++;
            uploadedBytes += w.len;
            return;
          }
          if (signal?.aborted) throw abortedError();
          if (!transient(err) || attempt + 1 >= UPLOAD_RETRIES) throw err;
          if (err instanceof PlatinumTimeoutError || err instanceof PlatinumConnectionError) pacer.stalled();
          await sleepFor(retryWaitMs(err, attempt), signal);
        }
      };
      const putBlocks = (uploadId: string, shas: string[]) => pool([...new Set(shas)], concurrency, (sha) => putBlock(uploadId, sha));

      // A gateway restart loses the plan (404): plan again; the blocks already
      // stored are not sent twice. Planning again goes on while each plan has
      // less left to send than the one before, and three times without that.
      let result: CommitResult & { files?: number } | undefined;
      let left = Infinity;
      for (let stale = 0; !result;) {
        const removes = i === 0 ? up._removes : [];
        const plan = await whileRefused(() => this.client.requestOnce<{ upload_id: string; missing: string[]; removes?: number; base_id?: string }>('POST', `${this.base}/files/upload`, {
          overwrite: !!opts?.overwrite, files: planFiles, dirs: i === 0 ? up._dirs : [], ...(removes.length ? { removes } : {}),
          ...(baseId !== undefined ? { base_id: baseId } : {}),
        }, long), PLAN_WAIT_BUDGET_MS, signal, 3);
        const uploadId = resourceIdSegment(plan.upload_id, 'upload id');
        // An API that predates removes plans the files alone: it does not
        // count the removes it took. Its plan is cancelled, never committed.
        if (removes.length && plan.removes !== removes.length) {
          await this.cancelPlan(uploadId);
          throw new ConflictError(409, { code: 'removes_unsupported', removes: removes.length },
            'this API does not take removes in an upload; nothing was planned or changed', 'removes_unsupported');
        }
        // An API that does not echo base_id did not check it, and its commit
        // could merge with another write. Its plan is cancelled, never committed.
        if (baseId !== undefined && plan.base_id !== baseId) {
          await this.cancelPlan(uploadId);
          throw new ConflictError(409, { code: 'base_id_unsupported', base_id: baseId },
            'this API does not check base_id on an upload; nothing was planned or changed', 'base_id_unsupported');
        }
        stale = (plan.missing ?? []).length < left ? 0 : stale + 1;
        left = (plan.missing ?? []).length;
        try {
          await putBlocks(uploadId, plan.missing ?? []);
          for (let attempt = 0; ; attempt++) {
            try {
              result = await withCommitRetry(() => whileRefused(() => this.client.requestOnce<CommitResult & { files?: number }>('POST',
                `${this.base}/files/upload/${uploadId}/commit`, baseId !== undefined ? { base_id: baseId } : {}, long), RETRY_WAIT_CAP_MS * UPLOAD_RETRIES, signal));
              break;
            } catch (e) {
              // A block that went missing between plan and commit (for example a
              // GC race) is named in `missing`; send those and commit again.
              const missing = e instanceof ValidationError ? (e.body as { missing?: string[] } | null)?.missing : undefined;
              if (!missing?.length || attempt >= 2) throw e;
              await putBlocks(uploadId, missing);
            }
          }
        } catch (e) {
          const lost = e instanceof NotFoundError && e.code === 'not_found';
          const released = e instanceof PlatinumError && (e.body as { upload_released?: boolean } | null)?.upload_released === true;
          // A failed or aborted upload must not hold one of the org's upload
          // slots, or its reserved bytes, until the plan lapses; a lost one is
          // closed too, so it stops being listed as open.
          if (!released) await this.cancelPlan(uploadId);
          if (!lost || signal?.aborted || stale >= 3) throw signal?.aborted ? abortedError() : e;
        }
      }
      commits.push(result!);
    }
    const last = commits[commits.length - 1];
    this._data = { ...this._data, head_commit_id: last.head_commit_id ?? this._data.head_commit_id };
    return { ...last, files: files.length, uploaded_blocks: uploadedBlocks, uploaded_bytes: uploadedBytes, commits };
  }

  /** Best effort, never with the caller's (maybe aborted) signal. */
  private async cancelPlan(uploadId: string): Promise<void> {
    await this.client.request('DELETE', `${this.base}/files/upload/${uploadId}`, undefined, { timeoutMs: 15_000 }).catch(() => {});
  }

  // ── temporary volumes ──
  /** @internal */
  _startHeartbeat(): void {
    if (this._heartbeat) return;
    this._heartbeat = setInterval(() => {
      this.client.request('POST', `${this.base}/heartbeat`).catch(() => {});
    }, TEMP_HEARTBEAT_MS);
    (this._heartbeat as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._heartbeat = undefined;
  }

  /**
   * Delete a temporary volume and stop heartbeating. Also run by `await using`.
   * A temporary volume that is still mounted is refused with VolumeBusyError
   * and keeps heartbeating: detach it, then close again.
   */
  async close(): Promise<void> {
    if (this._data.temporary) await this.delete({ missingOk: true });
    this.stopHeartbeat();
  }

  /** Leaving an `await using` scope: close, and stop the heartbeat even when
   *  the close is refused. Nothing can close this handle again, and a running
   *  heartbeat would keep the volume for the life of the process; a mounted
   *  one stays alive through its mount until it is detached. */
  async [asyncDispose](): Promise<void> {
    try { await this.close(); } finally { this.stopHeartbeat(); }
  }
}

// ───────────────────────── pt.volumes ─────────────────────────

/** `pt.volumes.list()` — await it for the first page, or iterate every volume:
 *
 *      const { volumes, nextCursor } = await pt.volumes.list({ limit: 20 });
 *      for await (const v of pt.volumes.list()) console.log(v.name);
 */
export class VolumeListing implements AsyncIterable<Volume>, PromiseLike<VolumePage> {
  constructor(private readonly fetchPage: (before?: string) => Promise<VolumePage>, private readonly before?: string) {}

  /** One page. */
  page(): Promise<VolumePage> { return this.fetchPage(this.before); }

  then<A = VolumePage, B = never>(ok?: ((v: VolumePage) => A | PromiseLike<A>) | null, fail?: ((e: unknown) => B | PromiseLike<B>) | null): Promise<A | B> {
    return this.page().then(ok, fail);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Volume> {
    let before = this.before;
    for (;;) {
      const p = await this.fetchPage(before);
      for (const v of p.volumes) yield v;
      if (!p.nextCursor || p.volumes.length === 0) return;
      before = p.nextCursor;
    }
  }
}

/** The `type` and the deprecated `sync_mode` of a create or open body, each only when given (a `sync_mode` without a `type` still asks for block). */
function typeBody(opts?: { type?: VolumeType; syncMode?: SyncMode }): Record<string, string> {
  return { ...(opts?.type ? { type: opts.type } : {}), ...(opts?.syncMode ? { sync_mode: opts.syncMode } : {}) };
}

export class Volumes {
  constructor(private readonly client: Platinum) {}

  private wrap(d: VolumeData): Volume { return new Volume(this.client, d); }

  /**
   * The volume called `name`, created if it does not exist.
   *
   * A new volume is a Drive (`sharedfs`) unless `type` is `block` (a Disk); with no `type` and no host serving Drives
   * it is a Disk. `type: 'sharedfs'` where no host serves them is a 503 `sharedfs_unavailable`.
   *
   * An existing volume opens as it is: `type` is ignored, so a volume of the other type comes back without
   * an error (check `volume.type`).
   *
   * `syncMode` is deprecated and ignored by the API (`'git'` still asks for a Disk when no `type` is given).
   *
   * `retention` is the new volume's history retention (see `create`), for a Disk: with no `type`
   * it makes the new volume a Disk, and with `type: 'sharedfs'` it is a 400. An open never changes it. It
   * compares the mode, a window's `days` and `keep_last`, and `max_stored_bytes` only when you name it:
   * another setting is a 409 `retention_mismatch` (change it with `setRetention`), and an existing Drive
   * is a 400.
   */
  async open(name: string, opts?: { type?: VolumeType; /** @deprecated Accepted and ignored by the API. */ syncMode?: SyncMode; retention?: VolumeRetention }): Promise<Volume> {
    // An id can only name an existing volume: a missing one is a 404, not a create.
    if (VOLUME_ID.test(String(name ?? ''))) return this.get(name);
    return this.wrap(await this.client.request('PUT', `/v1/volumes/${volumeSegment(name)}`, {
      ...typeBody(opts), ...(opts?.retention ? { retention: opts.retention } : {}),
    }));
  }

  /**
   * Create a volume: a Drive (`sharedfs`) unless `type` says `block` (a Disk) or no host serves Drives.
   * `syncMode` is deprecated and ignored (given without a `type`, it
   * still asks for a Disk).
   * Throws `VolumeExistsError` when the name is taken.
   * With `source`, the bucket is tested first (wrong keys create nothing), connected, and its
   * objects are imported in the background: watch `volume.source()`.
   * With `retention`, the volume keeps its history by that rule (Disks only: it asks for one).
   */
  async create(name: string, opts?: { type?: VolumeType; /** @deprecated Accepted and ignored by the API. */ syncMode?: SyncMode; source?: VolumeSourceInput; retention?: VolumeRetention }): Promise<Volume> {
    volumeSegment(name);
    return this.wrap(await this.client.request('POST', '/v1/volumes', {
      name, ...typeBody(opts), ...(opts?.source ? { source: sourceBody(opts.source) } : {}),
      ...(opts?.retention ? { retention: opts.retention } : {}),
    }));
  }

  /** Test a bucket's keys before connecting it: resolves when they may list it, throws `PlatinumError` (code `source_*`) otherwise. */
  async testSource(source: VolumeSourceInput): Promise<{ ok: true; objects_found: number; more: boolean }> {
    return this.client.request('POST', '/v1/volumes/sources/test', { source: sourceBody(source) });
  }

  /** @deprecated Accepted and ignored by the API. Returns the volume unchanged. */
  async setSyncMode(nameOrId: string, syncMode: SyncMode): Promise<Volume> {
    return this.wrap(await this.client.request('PATCH', `/v1/volumes/${volumeSegment(nameOrId)}`, { sync_mode: syncMode }));
  }

  /**
   * Change a Disk's history retention; null goes back to the default policy. It applies at the
   * next retention run (hourly): from `never_expire` to a window, that run expires the history outside it,
   * and its data is deleted 48 hours later.
   */
  async setRetention(nameOrId: string, retention: VolumeRetention | null): Promise<Volume> {
    return this.wrap(await this.client.request('PATCH', `/v1/volumes/${volumeSegment(nameOrId)}`, { retention }));
  }

  async get(nameOrId: string): Promise<Volume> {
    return this.wrap(await this.client.request('GET', `/v1/volumes/${volumeSegment(nameOrId)}`));
  }

  list(opts?: { limit?: number; before?: string; includeTemporary?: boolean }): VolumeListing {
    return new VolumeListing(async (before) => {
      const r = await this.client.request<{ volumes: VolumeData[]; next_cursor: string | null }>('GET', '/v1/volumes', undefined, {
        query: { limit: opts?.limit, before, include_temporary: opts?.includeTemporary ? 'true' : undefined },
      });
      return { volumes: (r.volumes ?? []).map((d) => this.wrap(d)), nextCursor: r.next_cursor ?? null };
    }, opts?.before);
  }

  async delete(nameOrId: string, opts?: { missingOk?: boolean }): Promise<void> {
    await this.client.request('DELETE', `/v1/volumes/${volumeSegment(nameOrId)}`, undefined,
      { query: { missing_ok: opts?.missingOk ? 'true' : undefined } });
  }

  async rename(oldName: string, newName: string): Promise<Volume> {
    volumeSegment(newName);
    return this.wrap(await this.client.request('PATCH', `/v1/volumes/${volumeSegment(oldName)}`, { name: newName }));
  }

  /**
   * A temporary volume, deleted when you are done with it (and by the server
   * 10 minutes after the last heartbeat, if your process dies first):
   *
   *     await using vol = await pt.volumes.temp();
   */
  async temp(): Promise<Volume> {
    const v = this.wrap(await this.client.request('POST', '/v1/volumes', { temporary: true }));
    v._startHeartbeat();
    return v;
  }

  /** This org's volume limits and current usage. */
  async limits(): Promise<VolumeLimits> {
    return this.client.request('GET', '/v1/volumes/limits');
  }

  /**
   * Credentials for the volume S3 API (volumes are buckets, file paths are keys).
   * With no options: this API key's own credential, every volume it may reach.
   * With `volume`: a scoped credential for that one bucket, keys under `prefix`,
   * `access` "read" (default) or "read-write", expiring after `ttlSeconds`
   * (default 3600, at most 604800), and optionally the largest object and the
   * Content-Types a write may have. It dies with this key, its expiry, or the volume.
   */
  async s3Credentials(opts?: VolumeS3CredentialOptions): Promise<VolumeS3Credentials> {
    const body: Record<string, unknown> = {};
    if (opts?.volume !== undefined) body.volume = opts.volume;
    if (opts?.prefix !== undefined) body.prefix = opts.prefix;
    if (opts?.access !== undefined) body.access = opts.access;
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
    if (opts?.maxObjectBytes !== undefined) body.max_object_bytes = opts.maxObjectBytes;
    if (opts?.contentTypes !== undefined) body.content_types = opts.contentTypes;
    return this.client.request('POST', '/v1/volumes/s3-credentials', body);
  }

  /** A volume's S3 bucket configuration: CORS rules, lifecycle rules, upload limits ({} for none). */
  async s3Config(nameOrId: string): Promise<VolumeS3Config> {
    return this.client.request('GET', `/v1/volumes/${volumeSegment(nameOrId)}/s3-config`);
  }

  /** Replace a volume's S3 bucket configuration; null or {} clears it. */
  async setS3Config(nameOrId: string, config: VolumeS3Config | null): Promise<VolumeS3Config> {
    return this.client.request('PUT', `/v1/volumes/${volumeSegment(nameOrId)}/s3-config`, config ?? {});
  }
}

export type VolumeS3CredentialOptions = {
  volume?: string; prefix?: string; access?: 'read' | 'read-write'; ttlSeconds?: number; maxObjectBytes?: number; contentTypes?: string[];
};
export type VolumeS3Credentials = {
  access_key_id: string; secret_access_key: string; endpoint: string; region: string;
  /** Scoped credentials only. */
  bucket?: string; prefix?: string; access?: 'read' | 'read-write'; expires_at?: string; max_object_bytes?: number; content_types?: string[];
};
export type VolumeS3Config = {
  cors?: Array<{ id?: string; allowed_origins: string[]; allowed_methods: string[]; allowed_headers?: string[]; expose_headers?: string[]; max_age_seconds?: number }>;
  lifecycle?: Array<{ id?: string; enabled?: boolean; prefix: string; expiration_days?: number; abort_incomplete_multipart_upload_days?: number }>;
  upload?: { max_object_bytes?: number; content_types?: string[] };
};

// ───────────────────────── sandbox mounts ─────────────────────────

/** One mount on one sandbox, addressed by mount path (or `vm_…` id). Creating
 *  the handle makes no request: `sbx.volumes.get('/data').commit()` is one call. */
export class SandboxVolume {
  constructor(private readonly client: Platinum, readonly sandboxId: string, readonly mount: string) {
    mountSegment(mount);
  }

  private get base(): string { return `/v1/sandboxes/${this.sandboxId}/volumes/${mountSegment(this.mount)}`; }

  /** The mount's state, generation, dirty bytes and last commit. */
  async info(): Promise<VolumeMount> { return this.client.request('GET', this.base); }

  /**
   * Commit this mount's changes now and wait until they are durable in S3
   * (and merged, when another writer got there first). A commit still
   * running is polled until it lands, for up to `timeoutMs` (default 15 min)
   * in all; past that a `PlatinumTimeoutError` names its `command_id`, and the
   * commit carries on. `commit_failed` is retried a few times before it is
   * thrown. A read-only mount throws `ReadOnlyMountError`.
   */
  commit(opts?: { timeoutMs?: number }): Promise<CommitResult>;
  commit(opts: { wait: false }): Promise<{ command_id: string }>;
  commit(opts?: { wait?: boolean; timeoutMs?: number }): Promise<CommitResult | { command_id: string }>;
  async commit(opts?: { wait?: boolean; timeoutMs?: number }): Promise<CommitResult | { command_id: string }> {
    const path = `${this.base}/commit`;
    if (opts?.wait === false) return withCommitRetry(() => this.client.requestOnce('POST', path, { wait: false }, { timeoutMs: LONG_CALL_MS }));
    const deadline = Date.now() + (opts?.timeoutMs ?? COMMIT_WAIT_BUDGET_MS);
    // A 202 is the commit still running: ask again by its id. A retry after a
    // commit_failed starts over without one (the server joins any commit
    // still in flight on this mount, so a resend never doubles the work).
    return withCommitRetry(async () => {
      let commandId: string | undefined;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new PlatinumTimeoutError({ command_id: commandId }, `POST ${path}: the commit is still running after the caller's timeout (command ${commandId}); it continues on the host`);
        }
        const waitS = Math.max(1, Math.min(COMMIT_POLL_WAIT_S, Math.floor(left / 1000)));
        const res = await this.client.requestOnce<Response>('POST', path, commandId ? { wait: true, command_id: commandId } : { wait: true },
          { timeoutMs: LONG_CALL_MS, rawResponse: true, headers: { prefer: `respond-async, wait=${waitS}` } });
        const body = await res.json() as CommitResult & { command_id?: string };
        if (res.status !== 202) return body;
        commandId = body.command_id ?? commandId;
      }
    });
  }

  /**
   * Commit pending changes, then switch the mount to the latest head. A pull
   * still running is polled until it lands, for up to `timeoutMs` (default
   * 15 min) in all; past that a `PlatinumTimeoutError` names its
   * `command_id`, and the pull carries on. Throws `VolumeBusyError` (with
   * `holders`) while a process holds a file open.
   */
  async pull(opts?: { timeoutMs?: number }): Promise<PullResult> {
    const path = `${this.base}/pull`;
    const deadline = Date.now() + (opts?.timeoutMs ?? COMMIT_WAIT_BUDGET_MS);
    // A 202 is the pull still running: ask again by its id. A retry after a
    // commit_failed starts over without one (the server joins a pull still
    // running on this mount).
    return withCommitRetry(async () => {
      let commandId: string | undefined;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new PlatinumTimeoutError({ command_id: commandId }, `POST ${path}: the pull is still running after the caller's timeout (command ${commandId}); it continues on the host`);
        }
        const waitS = Math.max(1, Math.min(COMMIT_POLL_WAIT_S, Math.floor(left / 1000)));
        const res = await this.client.requestOnce<Response>('POST', path, commandId ? { command_id: commandId } : {},
          { timeoutMs: LONG_CALL_MS, rawResponse: true, headers: { prefer: `respond-async, wait=${waitS}` } });
        const body = await res.json() as PullResult & { command_id?: string };
        if (res.status !== 202) return body;
        commandId = body.command_id ?? commandId;
      }
    });
  }

  /**
   * Unmount, committing first unless `commit: false`, and wait until the
   * volume is out of the sandbox. A detach still running after 20 s is
   * followed until it is over, for up to `timeoutMs` (default 15 min) in all;
   * past that a `PlatinumTimeoutError` names its `command_id` when it is
   * known, and the detach carries on. `commit` is the commit the detach made;
   * null when it made none, or for one that took longer than 20 s when that
   * cannot be told. Throws `VolumeBusyError` (with `holders`) while a process
   * holds a file open, and a `ConflictError` (`detach_interrupted`) when the
   * sandbox started again meanwhile, with the volume mounted anew. `note`, when
   * there is one, says what is left to do in the sandbox.
   */
  async detach(opts?: { commit?: boolean; timeoutMs?: number }): Promise<DetachResult> {
    const deadline = Date.now() + (opts?.timeoutMs ?? COMMIT_WAIT_BUDGET_MS);
    const commit = opts?.commit !== false;
    let commandId: string | undefined;
    const late = () => new PlatinumTimeoutError({ command_id: commandId }, `DELETE ${this.base}: the detach is still running after the caller's timeout (command ${commandId ?? 'unknown'}); it continues on the host`);
    // No request goes out past the deadline, and none waits longer than it.
    const within = async <T>(call: (timeoutMs: number) => Promise<T>): Promise<T> => {
      const left = deadline - Date.now();
      if (left <= 0) throw late();
      try {
        return await call(Math.min(LONG_CALL_MS, left));
      } catch (e) {
        throw e instanceof PlatinumTimeoutError && Date.now() >= deadline ? late() : e;
      }
    };
    const send = (base: string) => within((timeoutMs) => this.client.requestUnless<Response>(detachGoesOn, 'DELETE', base,
      { query: { commit: String(commit) }, timeoutMs, rawResponse: true }));
    const look = (base: string) => within((timeoutMs) => this.client.request<VolumeMount>('GET', base, undefined, { timeoutMs }));
    const pause = () => sleep(Math.max(0, Math.min(DETACH_POLL_MS, deadline - Date.now())));
    let first: VolumeMount | undefined;
    let since: string | undefined;
    let note: string | undefined;
    // Lost: its host does not answer, and may still hold the last writes. A
    // DELETE now would end the mount without them.
    const runs = (now: VolumeMount): boolean => {
      // A later start of the sandbox mounted it anew: that mount holds writes
      // made after this call, so it is not the caller's to end.
      if (first && now.generation !== first.generation) {
        throw new ConflictError(409, { mount: now, command_id: commandId }, `DELETE ${this.base}: the sandbox started again before the detach was over, and the volume is mounted in it; detach it again if it should go`, 'detach_interrupted');
      }
      return now.state === 'unmounting' || now.state === 'lost';
    };
    // A 202, and a 503 that says so, are the detach still running, and the
    // mount says when it is over. The DELETE is not repeated meanwhile: an older
    // API answers that one by ending the mount with its last writes still on
    // their way.
    let base = this.base;
    let sent = false;
    let refused = 0;
    try {
      for (;;) {
        try {
          const res = await send(base);
          sent = true;
          const answer = await res.json() as DetachResult & { mount: VolumeMount; command_id: string; started_at?: string };
          if (res.status !== 202 && (!first || answer.commit)) return answer;
          note = answer.note;
          if (res.status !== 202) break;
          commandId = answer.command_id;
          if (!first) { first = answer.mount; since = answer.started_at; }
        } catch (e) {
          if (!detachGoesOn(e)) throw e;
          sent = true;
          const now = await look(base);
          if (!runs(now)) {
            // No detach runs: a refusal like any other, retried as the client does.
            if (refused++ >= this.client.retries) throw e;
            await pause();
            continue;
          }
          first ??= now;
        }
        base = new SandboxVolume(this.client, this.sandboxId, first.id).base;
        do await pause(); while (runs(await look(base)));
        // Mounted again: once more, to finish it or to say why.
      }
    } catch (e) {
      // Only the mount is out. A sandbox that is gone says nothing about it.
      if (!sent || !(e instanceof NotFoundError) || e.code !== 'mount_not_found') throw e;
    }
    return { commit: commit && first ? await this.detachCommit(first, since, deadline) : null, ...(note === undefined ? {} : { note }) };
  }

  /**
   * The commit a detach that outlived its request made: this mount's newest
   * one, if it was made since the detach began (`since`; when the API did not
   * say: unless the mount already had it when the detach was under way). Null
   * when there is none, or when the time left or the key does not let it be read.
   */
  private async detachCommit(m: VolumeMount, since: string | undefined, deadline: number): Promise<CommitResult | null> {
    const read = <T>(path: string, query?: Record<string, string>) => {
      const left = deadline - Date.now();
      if (left <= 0) throw new PlatinumTimeoutError(null, `GET ${path}: no time left`);
      return this.client.request<T>('GET', `/v1/volumes/${m.volume_id}/commits${path}`, undefined, { query, timeoutMs: Math.min(LONG_CALL_MS, left) });
    };
    try {
      const { commits } = await read<{ commits: VolumeCommit[] }>('', { limit: '200', include_side: 'true' });
      const own = commits.find((x) => x.author.mount_id === m.id);
      if (!own || (since ? Date.parse(own.created_at) < Date.parse(since) : own.id === m.last_commit_id)) return null;
      // The list leaves out which paths a commit replaced or skipped.
      const c = await read<VolumeCommit & { overwritten?: VolumeOverwrite[]; skipped?: VolumeSkip[] }>(`/${own.id}`);
      return {
        commit_id: c.id, outcome: c.on_head ? 'fast' : 'queued', head_commit_id: (commits.find((x) => x.on_head) ?? c).id,
        overwritten: c.overwritten ?? [], skipped: c.skipped ?? [], overwritten_count: c.overwritten_count, duration_ms: c.stats?.duration_ms ?? 0,
      };
    } catch (e) {
      if (e instanceof PlatinumError) return null;
      throw e;
    }
  }
}

/** A detach's 503 that says the detach carries on by itself (its host is lost,
 *  or it ended half done). One without `retryable` is an error like any other. */
function detachGoesOn(e: unknown): boolean {
  return e instanceof PlatinumError && e.status === 503 && e.code === 'unavailable'
    && (e.body as { retryable?: unknown } | null)?.retryable === true;
}

/** How long attach keeps retrying a refused (429/503) or dropped request. */
const ATTACH_RETRY_BUDGET_MS = 90_000;

/** `sbx.volumes` — mount, unmount and commit volumes on a running sandbox. */
export class SandboxVolumes {
  constructor(private readonly client: Platinum, private readonly sandboxId: string) {}

  /** Mount a volume at `path`. Waits up to 30 s for the mount; a slower one
   *  comes back with `state: 'pending'`. The path travels in the body (the URL
   *  segment is a placeholder), since scoped keys are refused `%` in a path. */
  async attach(path: string, volume: VolumeMountInput, opts?: { share?: VolumeShareMode; shareFallback?: VolumeShareFallback; required?: boolean }): Promise<VolumeMount> {
    let m = toMountSpec(volume);
    if (opts?.share !== undefined) m = m.share(opts.share, opts.shareFallback);
    else if (opts?.shareFallback !== undefined) m = new VolumeMountSpec(m.volume, m.subdirPath, m.isReadOnly, m.shareMode, shareFallback(opts.shareFallback), m.isRequired);
    // required: false answers 202 with the mount held instead of an error.
    if (opts?.required === false) m = m.optional();
    const spec = m.toJSON();
    // Safe to send again: the API answers an identical attach with the mount
    // it already made (200), so a 503 or a dropped connection after the
    // mount landed is retried rather than surfaced or turned into a 409.
    return whileRefused(() => this.client.requestOnce<VolumeMount>('POST', `/v1/sandboxes/${this.sandboxId}/volumes/${ATTACH_SEGMENT}`,
      { ...spec, mount_path: absPath(path, 'mount path') }, { timeoutMs: Math.max(this.client.timeoutMs, 60_000) }), ATTACH_RETRY_BUDGET_MS, undefined, 3);
  }

  /** Unmount the volume at `path`; see `SandboxVolume.detach`. */
  async detach(path: string, opts?: { commit?: boolean; timeoutMs?: number }): Promise<DetachResult> {
    return new SandboxVolume(this.client, this.sandboxId, path).detach(opts);
  }

  async list(): Promise<VolumeMount[]> {
    return (await this.client.request<{ mounts: VolumeMount[] }>('GET', `/v1/sandboxes/${this.sandboxId}/volumes`)).mounts ?? [];
  }

  /** A handle for the mount at `path` (no request is made). */
  get(path: string): SandboxVolume {
    return new SandboxVolume(this.client, this.sandboxId, path);
  }
}
